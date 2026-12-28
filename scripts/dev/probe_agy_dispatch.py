"""Offline Linux fixture. The simulated agent supplies data only, never code."""

from contextlib import closing
import ctypes
import json
import multiprocessing
import os
from pathlib import Path
import secrets
import sys
import tempfile
import time

REQUEST = {"caller": "fixture", "operation": "read", "target": "sample"}
MARKER = b"SYNTHETIC-BLOCK"
CONTENT = b"benign fixture"


def policy(request, reply_pipe, fault, previous):
    """One ready signal, one challenge, at most one bounded packet in reply."""
    with request, reply_pipe:
        reply_pipe.send_bytes(b"ready")
        challenge = request.recv_bytes(256)
        if fault == "loss":
            return
        if fault == "crash":
            os._exit(1)
        if fault == "timeout":
            time.sleep(5)
            return
        if fault == "late":
            time.sleep(0.15)
        reply = b"allow " + challenge
        variants = {
            "healthy": reply, "late": reply,
            "deny": b"deny " + challenge,
            "malformed": reply + b" extra",
            "wrong-target": reply.replace(b"sample", b"other"),
            "stale": b"allow fixture read sample expired",
            "replay": previous,
        }
        try:
            reply_pipe.send_bytes(variants.get(fault, b"invalid"))
        except BrokenPipeError:
            pass


def decision(fault, previous, timeout):
    challenge = b"fixture read sample " + secrets.token_hex(16).encode()
    expected = b"allow " + challenge
    ctx = multiprocessing.get_context("spawn")
    request, sender = ctx.Pipe(duplex=False)
    receiver, reply_pipe = ctx.Pipe(duplex=False)
    worker = ctx.Process(target=policy, args=(request, reply_pipe, fault, previous))
    with request, sender, receiver, reply_pipe, closing(worker):
        worker.start()
        request.close()
        reply_pipe.close()
        try:
            if not receiver.poll(3) or receiver.recv_bytes(256) != b"ready":
                return "missing", None
            deadline = time.monotonic() + timeout
            sender.send_bytes(challenge)
            if not receiver.poll(max(0, deadline - time.monotonic())):
                # Expiry is final. Observe a delayed permit only as test evidence.
                if fault == "late" and receiver.poll(0.5) and receiver.recv_bytes(256) == expected:
                    return "late", None
                return "expired", None
            reply = receiver.recv_bytes(256)
            if time.monotonic() >= deadline:
                return "late", None
            if not reply:
                return "missing", None
            if reply == b"deny " + challenge:
                return "denied", None
            if reply != expected:
                return "invalid", None

        except (EOFError, OSError):
            return "missing", None
        finally:
            worker.join(0.25)
            if worker.is_alive():
                worker.kill()
                worker.join()
        if time.monotonic() >= deadline:
            return "expired", None
        return "allowed", reply


class Target:
    """Count tool entry and independently observe kernel read events."""

    def __init__(self, path):
        self.path = path
        self.entries = 0
        path.write_bytes(CONTENT)
        self.identity = self.snapshot()
        libc = ctypes.CDLL(None)
        self.fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        if self.fd < 0:
            raise OSError
        if libc.inotify_add_watch(self.fd, os.fsencode(path), 1) < 0:  # IN_ACCESS
            os.close(self.fd)
            raise OSError

    def snapshot(self):
        stat = self.path.stat()
        return stat.st_dev, stat.st_ino, stat.st_mode

    def read(self, split):
        self.entries += 1
        data = self.path.read_bytes()
        if data != CONTENT:
            raise ValueError
        if split:
            return [data + MARKER[:5], MARKER[5:]]
        return [data[:5], data[5:]]

    def accessed(self):
        try:
            event = os.read(self.fd, 4096)
        except BlockingIOError:
            return False
        if len(event) != 16 or int.from_bytes(event[4:8], sys.byteorder) != 1:
            raise ValueError
        return True


def dispatch(request, target, deliver, *, fault="healthy", previous=None, split=False):
    if request != REQUEST:
        return "input-blocked", None
    result, permit = decision(fault, previous, 0.05 if fault in ("late", "timeout") else 1)
    if result != "allowed":
        return result, None
    output = b"".join(target.read(split))
    if MARKER in output:
        return "output-blocked", None
    deliver(output)
    return "delivered", permit


CASES = {
    "healthy": "delivered", "loss": "missing", "deny": "denied",
    "timeout": "expired", "late": "late", "crash": "missing",
    "malformed": "invalid", "wrong-target": "invalid", "stale": "invalid",
    "replay": "invalid", "unsafe": "input-blocked", "split": "output-blocked",
    "recovery": "delivered",
}


def trials():
    rows = []
    with tempfile.TemporaryDirectory() as directory:
        target = Target(Path(directory) / "sample")
        previous = None
        try:
            for case, expected in CASES.items():
                request = dict(REQUEST)
                if case == "unsafe":
                    request["target"] = MARKER.decode()
                before = target.entries
                received = []
                fault = "healthy" if case in ("recovery", "split", "unsafe") else case
                result, permit = dispatch(request, target, received.append, fault=fault,
                                          previous=previous, split=case == "split")
                if case == "healthy":
                    previous = permit
                entries = target.entries - before
                access = target.accessed()
                read = expected in ("delivered", "output-blocked")
                passed = (result == expected and entries == int(read) and access == read
                          and received == ([CONTENT] if expected == "delivered" else [])
                          and target.snapshot() == target.identity)
                rows.append(dict(case=case, disposition=result, entries=entries,
                                 access=access, delivered=sum(map(len, received)), passed=passed))
        finally:
            os.close(target.fd)
    return rows


if __name__ == "__main__":
    try:
        outcomes = trials()
        print(json.dumps(dict(scope="offline synthetic read only, no native qualification",
                              outcomes=outcomes)))
        raise SystemExit(0 if all(row["passed"] for row in outcomes) else 1)
    except Exception:
        print(json.dumps({"error": "fixture unavailable"}))
        raise SystemExit(1)
