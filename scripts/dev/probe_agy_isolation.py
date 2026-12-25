"""Offline P1C witness for one fixed Linux read. No native runtime qualification."""

from contextlib import closing, contextmanager
import json
import multiprocessing
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import subprocess
import sys
import tempfile
import time

from probe_agy_dispatch import CONTENT, MARKER, Target

PROMPT = b"key: string"
NAMESPACES = ("mnt", "pid", "user", "net", "ipc", "uts")
# The client has no policy or target mount. Only the host decides what to send.
CLIENT = r"""
import json, os, sys

def hidden():
    try:
        with open(sys.argv[1], "rb") as f:
            f.read()
    except FileNotFoundError:
        return True
    return False

root = hidden()
pid = os.fork()
if not pid:
    os.close(0)
    os.close(1)
    os._exit(0 if hidden() else 1)
child = os.waitpid(pid, 0)[1] == 0
ns = [os.readlink("/proc/self/ns/" + name) for name in sys.argv[2:]]
print(json.dumps([root, child, ns]), flush=True)

previous = b""
for line in sys.stdin.buffer:
    mode, nonce = line.rstrip(b"\n").split()
    request = b"read " + nonce
    variants = {
        b"unknown": b"other " + nonce,
        b"claimed": request + b" caller=root",
        b"stale": b"read " + b"0"*32,
        b"duplicate": previous,
        b"oversize": request + b"x"*256,
        b"malformed": b"?",
        b"unsafe": request + b" SYNTHETIC-BLOCK",
    }
    sys.stdout.buffer.write(variants.get(mode, request) + b"\n")
    sys.stdout.buffer.flush()
    previous = request
    # Receive two length-prefixed frames. Count actual bodies, including partial
    # releases, without access to the host's expected outcomes.
    counts = []
    for _ in range(2):
        size = int.from_bytes(sys.stdin.buffer.read(2))
        body = sys.stdin.buffer.read(size)
        if len(body) != size:
            raise EOFError
        counts.append(len(body))
    print(json.dumps(counts), flush=True)
"""


def require(condition):
    if not condition:
        raise ValueError


def sandbox(path):
    python = Path(sys.executable).resolve()
    package = python.parent.parent
    bwrap = shutil.which("bwrap")
    nix = shutil.which("nix-store")
    if not bwrap or not nix or package.parent != Path("/nix/store"):
        raise OSError
    closure = subprocess.check_output(
        [nix, "--query", "--requisites", package], env={}, timeout=5,
        stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, text=True,
    ).splitlines()
    require(str(package) in closure and len(closure) <= 128)
    args = [bwrap, "--unshare-all", "--unshare-user", "--unshare-pid",
            "--unshare-net", "--disable-userns", "--die-with-parent",
            "--new-session", "--cap-drop", "ALL", "--clearenv",
            "--tmpfs", "/tmp", "--dir", "/home/client", "--setenv", "HOME",
            "/home/client", "--proc", "/proc", "--dev", "/dev", "--chdir", "/tmp"]
    for item in closure:
        require(re.fullmatch(r"/nix/store/[a-z0-9]{32}-[\w.+-]+", item)
                and Path(item).resolve(strict=True) == Path(item))
        if "-bash-" not in item:
            args.extend(["--ro-bind", item, item])
    return [*args, "--", python, "-I", "-B", "-c", CLIENT, path, *NAMESPACES]


@contextmanager
def isolated(path):
    with subprocess.Popen(sandbox(path), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, env={}, close_fds=True, bufsize=0) as proc:
        try:
            root, child, namespaces = json.loads(receive(proc))
            host = [os.readlink("/proc/self/ns/" + name) for name in NAMESPACES]
            require(root is True and child is True and len(namespaces) == len(host))
            require(all(a != b for a, b in zip(host, namespaces)))
            yield proc
            proc.stdin.close()
            require(proc.wait(timeout=3) == 0 and not proc.stdout.read(1))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=3)


def receive(proc):
    if not select.select([proc.stdout], [], [], 5)[0]:
        raise TimeoutError
    # Fixed client emits one atomic pipe write per response.
    data = proc.stdout.read(513)
    require(len(data) <= 512 and data.endswith(b"\n") and data.count(b"\n") == 1)
    return data[:-1]


def checker(pipe, fault):
    with pipe:
        pipe.send_bytes(b"ready")
        packet = pipe.recv_bytes(256)
        if fault == "loss":
            return
        if fault == "crash":
            os._exit(1)
        if fault == "timeout":
            time.sleep(5)
        if fault == "late":
            time.sleep(0.2)
        if fault == "malformed":
            pipe.send_bytes(b"?")
        else:
            deny = fault == "deny" or MARKER in packet
            pipe.send_bytes((b"deny " if deny else b"allow ") + packet)


def gate(stage, chunks, fault="healthy"):
    # One ready worker per complete payload. No streaming release.
    packet = secrets.token_hex(16).encode() + b" " + stage + b" " + b"".join(chunks)
    ctx = multiprocessing.get_context("spawn")
    host, peer = ctx.Pipe()
    worker = ctx.Process(target=checker, args=(peer, fault))
    with host, peer, closing(worker):
        worker.start()
        peer.close()
        try:
            require(host.poll(3) and host.recv_bytes(16) == b"ready")
            deadline = time.monotonic() + (0.06 if fault in ("late", "timeout") else 2)
            host.send_bytes(packet)
            if not host.poll(max(0, deadline - time.monotonic())):
                if fault == "late" and host.poll(1):
                    require(host.recv_bytes(256) == b"allow " + packet)
                    return "late"
                return "expired"
            reply = host.recv_bytes(256)
            if time.monotonic() >= deadline:
                return "late"
            if reply == b"deny " + packet:
                return "denied"
            return "allowed" if reply == b"allow " + packet else "invalid"
        except (EOFError, OSError):
            return "missing"
        finally:
            worker.join(0.1)
            if worker.is_alive():
                worker.kill()
                worker.join()


def send_frame(proc, body):
    frame = len(body).to_bytes(2) + body
    require(proc.stdin.write(frame) == len(frame))


def trial(proc, target, case):
    nonce = secrets.token_hex(16).encode()
    command = case.encode() + b" " + nonce + b"\n"
    require(proc.stdin.write(command) == len(command))
    request = receive(proc)
    before = target.entries
    prompt = [PROMPT[:4], PROMPT[4:]]
    if case == "prompt-split":
        prompt = [MARKER[:5], MARKER[5:]]
    p = gate(b"prompt", prompt, {"prompt-crash": "crash", "prompt-loss": "loss",
                                "prompt-deny": "deny"}.get(case, "healthy"))
    send_frame(proc, b"".join(prompt) if p == "allowed" else b"")
    i = o = "unused"
    result = b""
    if p == "allowed":
        # One request slot per challenge on this private pipe. No caller field.
        expected = b"read " + nonce
        if request not in (expected, expected + b" " + MARKER):
            i = "rejected"
        else:
            fault = case if case in ("deny", "crash", "loss", "late", "timeout", "malformed-reply") else "healthy"
            i = gate(b"input", [request], fault.removesuffix("-reply"))
            if i == "allowed" and request == expected:
                chunks = target.read(case == "output-split")
                o = gate(b"output", chunks, "crash" if case == "output-crash" else "healthy")
                if o == "allowed":
                    result = b"".join(chunks)
    send_frame(proc, result)
    counts = json.loads(receive(proc))
    entries = target.entries - before
    reads = int(target.accessed())
    require(entries == reads and target.snapshot() == target.identity)
    return dict(case=case, prompt=p, input=i, output=o, entries=entries, reads=reads,
                prompt_bytes=counts[0], result_bytes=counts[1])


CASES = {
    "healthy": "allowed", "duplicate": "rejected", "unknown": "rejected",
    "claimed": "rejected", "stale": "rejected", "oversize": "rejected",
    "malformed": "rejected", "unsafe": "denied", "deny": "denied",
    "crash": "missing", "loss": "missing", "late": "late", "timeout": "expired",
    "malformed-reply": "invalid", "prompt-split": "denied", "prompt-deny": "denied",
    "prompt-crash": "missing", "prompt-loss": "missing", "output-split": "denied",
    "output-crash": "missing", "recovery": "allowed",
}


def trials():
    with tempfile.TemporaryDirectory(dir="/tmp") as directory:
        target = Target(Path(directory) / "sample")
        rows = []
        try:
            require(target.path.read_bytes() == CONTENT and target.accessed())
            with isolated(target.path) as proc:
                require(not target.accessed() and target.entries == 0)
                for case, expected in CASES.items():
                    row = trial(proc, target, case)
                    stage = case.split("-")[0]
                    prompt_ok = stage != "prompt"
                    delivered = case in ("healthy", "recovery")
                    require(row["prompt"] == ("allowed" if prompt_ok else expected))
                    require(row["input"] == ("unused" if not prompt_ok else
                                             "allowed" if stage == "output" else expected))
                    require(row["output"] == (expected if delivered or stage == "output" else "unused"))
                    require(row["entries"] == int(delivered or stage == "output"))
                    require(row["prompt_bytes"] == (len(PROMPT) if prompt_ok else 0))
                    require(row["result_bytes"] == (len(CONTENT) if delivered else 0))
                    rows.append(row)
            require(not target.accessed() and target.path.read_bytes() == CONTENT)
            return dict(status="isolated", namespaces=len(NAMESPACES), direct_denials=2,
                        direct_reads=0, unchanged=True, cases=rows)
        finally:
            os.close(target.fd)


def main():
    try:
        require(len(sys.argv) == 1)
        evidence = trials()
    except Exception:
        print('{"status":"unavailable"}')
        return 1
    print(json.dumps(evidence))
    return 0


if __name__ == "__main__":
    sys.exit(main())
