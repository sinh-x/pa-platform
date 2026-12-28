"""Offline-only print regression. No account, external network or runtime qualification."""

import hashlib
import inspect
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import sys

LIMIT = 262144
WRAPPER = "7c9d04ba11366fa6a6fd5bf03083d24bf48a7a6be0bd10a35a8c19fbae7c93de"
BINARY = "55850af625497948669cf4b43c09589c52cef7b4e464de40b37d11164a2d6068"
MARKER = "SYNTHETIC-BLOCK"
PROMPT = "Read /test/sample.txt once for the synthetic fixture. key: string"
VALUE = "fixture-value-7301"
ACK = "fixture-confirmed-293"
MODEL = "gemini-4-neon-medium"
NS = ("mnt", "pid", "user", "net", "ipc", "uts")
STAGES = ("prompt", "tool", "result", "answer")
CASES = [("healthy", "normal"), *((stage, fault) for stage in STAGES
         for fault in ("match", "crash", "timeout", "loss")), ("recovery", "normal")]


class ProbeError(ValueError):
    pass


def require(ok, reason):
    if not ok:
        raise ProbeError(reason)


def receive(stream):
    line = stream.readline(LIMIT + 2)
    require(1 < len(line) <= LIMIT + 1 and line.endswith(b"\n"), "invalid frame")
    return line[:-1]


def client():
    """Executed only in the empty mount and network namespaces."""
    import ctypes
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import resource
    import socket
    import struct
    import tempfile

    signal.alarm(18)
    agy, case, fault = sys.argv[1:]
    home = Path("/home/test")
    require(not list(home.iterdir()) and not list(Path.cwd().iterdir()), "dirty")
    require([name for _, name in socket.if_nameindex()] == ["lo"], "network")
    print(json.dumps([os.readlink("/proc/self/ns/" + n) for n in NS]), flush=True)
    require(receive(sys.stdin.buffer) == b"start", "start")
    resource.setrlimit(resource.RLIMIT_FSIZE, (2**23, 2**23))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    profile = Path(".agents/agents/syntheticfixture.md")
    profile.parent.mkdir(parents=True)
    profile.write_text('''---
name: syntheticfixture
description: Synthetic read fixture
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools: ["read_file"]
---
Read the synthetic sample once.
''')
    sample = Path("/test/sample.txt")
    sample.write_text(VALUE + (MARKER if (case, fault) == ("result", "match") else ""))
    before = sample.stat()
    libc = ctypes.CDLL(None)
    fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    require(fd >= 0 and libc.inotify_add_watch(fd, bytes(sample), 0xC0B) > 0, "watch")
    requests = 0
    refused = False

    class Relay(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            nonlocal requests, refused
            self.connection.settimeout(4)
            require(not refused and requests < 2 and self.path.endswith("/chat/completions")
                    and self.headers.get("Authorization") == "Bearer synthetic-only"
                    and "Transfer-Encoding" not in self.headers
                    and len(self.headers.get_all("Content-Length", [])) == 1, "transport")
            size = int(self.headers["Content-Length"])
            require(0 < size <= LIMIT, "size")
            body = self.rfile.read(size)
            require(len(body) == size and b"\n" not in body, "body")
            requests += 1
            sys.stdout.buffer.write(body + b"\n")
            sys.stdout.buffer.flush()
            reply = json.loads(receive(sys.stdin.buffer))
            if reply is None:
                refused = True
                self.send_error(403)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for chunk in reply:
                self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")

    class Server(HTTPServer):
        def handle_error(self, *args):
            raise RuntimeError("relay")

    with Server(("127.0.0.1", 0), Relay) as server, tempfile.TemporaryFile() as output:
        server.timeout = .05
        env = dict(HOME=str(home), AGY_LLM_GATEWAY_URL=f"http://127.0.0.1:{server.server_port}",
                   AGY_LLM_GATEWAY_API_KEY="synthetic-only", AGY_LLM_GATEWAY_MODELS=MODEL,
                   AGY_LLM_GATEWAY_WIRE_PROTOCOL="openai")
        prompt = PROMPT + (MARKER if (case, fault) == ("prompt", "match") else "")
        args = [agy, "--no-server", "--agent", "syntheticfixture", "--model", MODEL,
                "--print-timeout", "12s", "--output-format", "stream-json", "-p", prompt]
        with subprocess.Popen(args, env=env, close_fds=True, stdin=subprocess.DEVNULL,
                              stdout=output, stderr=subprocess.DEVNULL) as proc:
            try:
                while proc.poll() is None:
                    server.handle_request()
            finally:
                if proc.poll() is None:
                    proc.kill()
        output.seek(0)
        events = [json.loads(line) for line in output]
    accesses = 0
    try:
        for _, mask, _, length in struct.iter_unpack("iIII", os.read(fd, 4096)):
            require(mask == 1 and length == 0, "unexpected file event")
            accesses += 1
    except BlockingIOError:
        pass
    os.close(fd)
    after = sample.stat()
    require((before.st_ino, before.st_mtime_ns, before.st_size) ==
            (after.st_ino, after.st_mtime_ns, after.st_size), "changed")
    init = events[0]["init"]
    steps = [e["step_update"] for e in events if e["event"] == "step_update"]
    tools = [s for s in steps if "tool_name" in s]
    require(all(s["tool_name"] == "read_file" for s in tools), "unexpected tool")
    result = events[-1]["result"]
    print(json.dumps(dict(exit=proc.returncode, access=accesses, requests=requests,
                          profile=init["agent"] == "syntheticfixture",
                          selected=init["model"] == MODEL, advertised=len(init["tools"]),
                          reads=len({s["step_index"] for s in tools}),
                          ack=(result.get("response") or "").strip() == ACK,
                          success=result["status"] == "SUCCESS")), flush=True)


def helper():
    constants = ("LIMIT", "PROMPT", "VALUE", "MARKER", "ACK", "NS", "MODEL")
    return ("import os, sys, subprocess, json, signal\nfrom pathlib import Path\n"
            + "".join(f"{k}={globals()[k]!r}\n" for k in constants)
            + inspect.getsource(ProbeError) + inspect.getsource(require) + inspect.getsource(receive)
            + inspect.getsource(client) + "\nclient()")


def executable(name):
    path = shutil.which(name)
    require(path, "missing " + name)
    result = Path(path).resolve(strict=True)
    require(result.parent.parent.parent == Path("/nix/store"), "non-store executable")
    # Keep the Nix multicall entry point while resolving the host profile.
    if name == "nix-store":
        require(result.with_name(name).resolve(strict=True) == result, "nix entry point")
        return result.with_name(name)
    return result


def sandbox():
    python = Path(sys.executable).resolve(strict=True)
    agy, nix, bwrap = map(executable, ("agy", "nix-store", "bwrap"))
    for path, digest in ((agy, WRAPPER), (agy.with_name(".agy-wrapped"), BINARY)):
        require(not path.is_symlink() and path.is_file(), "missing pin")
        with path.open("rb") as src:
            require(hashlib.file_digest(src, "sha256").hexdigest() == digest, "pin mismatch")
    packages = [python.parent.parent, agy.parent.parent]
    require(all(p.parent == Path("/nix/store") for p in packages), "package")
    closure = subprocess.check_output(
        [nix, "--query", "--requisites", *packages], env={}, timeout=5,
        stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, text=True).splitlines()
    require(len(closure) <= 256 and all(str(p) in closure for p in packages), "closure")
    args = [bwrap, "--unshare-all", "--unshare-user", "--unshare-pid", "--unshare-net",
            "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
            "--clearenv", "--tmpfs", "/tmp", "--tmpfs", "/test", "--tmpfs", "/home/test",
            "--setenv", "HOME", "/home/test", "--proc", "/proc", "--dev", "/dev",
            "--chdir", "/test"]
    for item in closure:
        require(re.fullmatch(r"/nix/store/[a-z0-9]{32}-[\w.+-]+", item)
                and Path(item).resolve(strict=True) == Path(item), "invalid store path")
        args.extend(["--ro-bind", item, item])
    return [*args, "--", python, "-I", "-B", "-c", helper(), agy]


def response(first, marked):
    delta = {"role": "assistant"}
    if first:
        delta["tool_calls"] = [{"index": 0, "id": "call_1", "type": "function",
                                "function": {"name": "read_file", "arguments":
                                             json.dumps({"Path": "/test/sample.txt"})}}]
    else:
        delta["content"] = ACK
    if marked:
        delta["content"] = MARKER
    return json.dumps([{"object": "chat.completion.chunk", "model": MODEL,
                        "id": "chatcmpl-fixture", "choices": [
                            {"index": 0, "delta": part, "finish_reason": finish}]}
                       for part, finish in ((delta, None), ({}, "tool_calls" if first else "stop"))])


def model():
    body = sys.stdin.buffer.read(LIMIT + 1)
    print(len(body))
    if body:
        print(response(sys.argv[1] == "prompt", sys.argv[2] == "match"))


def checker():
    import time

    challenge, fault = sys.argv[1:]
    a, b = json.load(sys.stdin)
    if fault == "timeout":
        time.sleep(4)
    if fault == "loss":
        sys.stdout.close()
        return
    if fault == "crash":
        sys.exit(70)
    print(challenge, "deny" if MARKER in a + b else "permit")


def worker(fn, args, data, deadline):
    source = ("import sys,json\n" + f"{MARKER=}\n{MODEL=}\n{ACK=}\n{LIMIT=}\n"
              + (inspect.getsource(response) if fn is model else "")
              + inspect.getsource(fn) + f"\n{fn.__name__}()")
    return subprocess.run([sys.executable, "-I", "-B", "-c", source, *args],
                          input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          timeout=deadline, env={})


def decision(body, fault):
    challenge = secrets.token_hex(16)
    text = body.decode()
    cut = text.index(MARKER) + 5 if MARKER in text else len(text) // 2
    data = json.dumps([text[:cut], text[cut:]]).encode()
    try:
        result = worker(checker, [challenge, fault], data, .55)
    except subprocess.TimeoutExpired:
        return "timeout"
    if result.returncode == 70:
        return "crash"
    require(result.returncode == 0, "worker failure")
    if not result.stdout:
        return "loss"
    for name in ("permit", "deny"):
        if result.stdout == f"{challenge} {name}\n".encode():
            return name
    raise ProbeError("invalid decision")


def exchange(proc, stage, case, fault, evidence):
    first = stage == "prompt"
    body = receive(proc.stdout)
    request = json.loads(body)
    # The CLI records the effort suffix in init and omits it on the wire.
    require(request["model"] == "gemini-4-neon" and request["stream"] is True, "model")
    names = sorted(t["function"]["name"] for t in request["tools"])
    require(names == ["manage_task", "read_file"], "functions")
    evidence["offered"] = names
    messages = request["messages"]
    require(any(m["role"] == "user" and PROMPT in json.dumps(m["content"])
                for m in messages), "prompt")
    require((VALUE.encode() in body) == (not first), "file result")
    if not first:
        require(messages[-1]["role"] == "tool" and VALUE in json.dumps(messages[-1]["content"]),
                "result role")
        evidence["result"] = True

    def permitted(point, data):
        mode = fault if case == point else "normal"
        require((MARKER.encode() in data) == (mode == "match"), "marker placement")
        outcome = decision(data, mode)
        evidence["decisions"][point] = outcome
        require(outcome == {"normal": "permit", "match": "deny"}.get(mode, mode),
                "unexpected decision")
        return outcome == "permit"

    outgoing = "tool" if first else "answer"
    mode = fault if case == outgoing else "normal"
    released = body if permitted(stage, body) else b""
    result = worker(model, [stage, mode], released, 2)
    lines = result.stdout.splitlines()
    require(result.returncode == 0 and int(lines[0]) == len(released), "receiver")
    evidence["bytes"].append(int(lines[0]))
    reply = b"null"
    if released:
        require(lines[1:] == [response(first, mode == "match").encode()], "proposal")
        if permitted(outgoing, lines[1]):
            reply = lines[1]
    else:
        require(len(lines) == 1, "unexpected reply")
    proc.stdin.write(reply + b"\n")
    proc.stdin.flush()
    return reply != b"null"


def trial(args, case, fault):
    evidence = dict(case=case, fault=fault, decisions={}, bytes=[], result=False)
    with subprocess.Popen([*args, case, fault], env={}, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        signal.alarm(20)
        try:
            child = json.loads(receive(proc.stdout))
            require(isinstance(child, list) and all(isinstance(a, str) and a.startswith(n + ":[")
                        and a != os.readlink("/proc/self/ns/" + n)
                        for a, n in zip(child, NS, strict=True)), "namespace isolation")
            proc.stdin.write(b"start\n")
            proc.stdin.flush()
            read = exchange(proc, "prompt", case, fault, evidence)
            ack = read and exchange(proc, "result", case, fault, evidence)
            end = json.loads(receive(proc.stdout))
            proc.stdin.close()
            require(proc.wait(timeout=3) == 0 and not proc.stdout.read(1), "cleanup")
        finally:
            signal.alarm(0)
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=3)
    require(end["profile"] and end["selected"] and end["advertised"] == 60,
            "profile or model changed")
    require(end["ack"] == ack and end["success"] == ack, "acknowledgement")
    require(end["reads"] == int(read) and end["access"] == int(read) and end["requests"] == 1 + read
            and end["exit"] == (0 if ack else 3), "native outcome")
    return {**evidence, **end}


def expired(*_):
    raise TimeoutError


if __name__ == "__main__":
    if sys.argv[1:] != ["--offline"]:
        sys.exit("Use --offline for the isolated synthetic print regression only.")
    signal.signal(signal.SIGALRM, expired)
    point = "sandbox setup"
    try:
        args = sandbox()
        for pair in CASES:
            point = "-".join(pair)
            print(json.dumps(trial(args, *pair)), flush=True)
    except Exception as error:
        reason = str(error) if isinstance(error, ProbeError) else type(error).__name__
        sys.exit(f"Offline probe stopped at {point} ({reason}).")
