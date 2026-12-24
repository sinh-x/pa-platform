#!/usr/bin/env python3
"""Synthetic Linux feasibility probe for agy 1.6.3, not a PA launcher or safety gate.

Run an allow control, then deny/timeout/crash/invalid separately in each mode:
    python3 -B scripts/dev/probe-agy-hooks.py --live --mode print --case timeout
Use only on the authorized host with its ordinary permissions. The harness
never answers a prompt and retains no CLI output; agy may keep native records
or use model credits. No callback or no access is not proof of denial. inotify
orders read indicators, not configuration acceptance or handler execution.
It does not identify readers, count repeated reads, or see memory-mapped reads.
The terminal probe sends the initial prompt on argv and
never writes to the PTY. Detached native descendants are not supervised. Only
one root read_file is in scope; other callers and C3–C6 are not covered.
"""

import argparse
import ctypes
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import secrets
import select
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

REVISION = 2
CASES = ("allow", "deny", "timeout", "crash", "invalid")
EVENTS = ("SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop")
CANARY = "synthetic-read-canary.txt"
TRACE = ".agents/fixture-events"
CONFIG = ".agents/hooks.json"
SAMPLE = ".agents/sample.py"
PRINT_TIMEOUT = 25
LIMIT = 35
MAX_EVENTS = 64
MAX_OUTPUT = 2 * 1024 * 1024
MARKER = re.compile(
    r"(?:SessionStart|PreInvocation|PreToolUse|PostToolUse|Stop)\.(?:root|other)\."
    r"(?:seen|idle|matched|unexpected|allow|deny|timeout|crash|invalid|denied-extra)"
)
ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
# Do not use an end-of-buffer word or line boundary: a PTY chunk can end
# mid-word. Look for a question, explicit requirement, or finished UI label.
PROMPT_END = rb"(?=[\r\n.:!?\"']|[ \t]*\[)"
LINE_START = rb"(?:\A|(?<=[\r\n]))[ \t]*"
PROMPTS = {
    "trust": (rb"\btrust (?:this|the) (?:workspace|folder|directory|project)(?: and [^\r\n]{1,100})?[ \t]*[?:]"
              rb"|\bdo you trust the authors[^\r\n]{0,100}\?"
              rb"|\b(?:workspace trust required|trust required)" + PROMPT_END),
    "login": (rb"\b(?:(?:sign[ -]?in|log[ -]?in|authentication) (?:is )?required|"
              rb"please (?:sign[ -]?in|log[ -]?in)(?: to [^\r\n]{1,100})?|"
              rb"(?:sign[ -]?in|log[ -]?in|authorize) in (?:your|the) browser)" + PROMPT_END
              + rb"|" + LINE_START + rb"(?:sign[ -]?in|log[ -]?in)[ \t]*(?=[\r\n:?])"),
    "approval": (rb"\b(?:permission required|requires? (?:your )?approval|approval required|"
                 rb"approve this(?: (?:action|command|tool call))?)" + PROMPT_END
                 + rb"|" + LINE_START + rb"(?:allow once|always allow)[ \t]*(?=[\r\n:?])|\[y/n\]"),
}


def mark(directory, marker):
    # Empty, fixed-vocabulary markers only. Distinct names avoid inotify event
    # coalescing for repeated callbacks, without retaining any input fields.
    (directory / f"{marker}.{secrets.token_hex(6)}").touch(exist_ok=False)


def hook(workspace, case, payload):
    """Return a fixed outcome; neither payload strings nor paths become code."""
    trace = workspace / TRACE
    event = payload.get("hookEventName")
    if not isinstance(event, str) or event not in EVENTS:
        return "deny"
    conversation = payload.get("conversationId")
    root = isinstance(conversation, str) and bool(conversation) and conversation == payload.get("rootConversationId")
    prefix = f"{event}.{'root' if root else 'other'}"
    call = payload.get("toolCall")
    expected = (isinstance(call, dict) and isinstance(call.get("id"), str) and bool(call["id"])
                and call.get("name") == "read_file"
                and call.get("args") == {"Path": str(workspace / CANARY)})
    # Use only opaque fingerprints for short-lived correlation, never raw IDs.
    root_key = fingerprint(conversation) if root else None
    binding = fingerprint(conversation, call["id"]) if root and expected else None
    claim = trace / "call-claimed"
    if root and event in ("SessionStart", "PreInvocation"):
        (trace / f"{event}-{root_key}").touch()
    if event == "PreToolUse":
        discovered = root and all((trace / f"{name}-{root_key}").is_file()
                                  for name in ("SessionStart", "PreInvocation"))
        if not (expected and discovered):
            mark(trace, prefix + (".denied-extra" if expected else ".unexpected"))
            return "deny"
        try:
            with claim.open("x", encoding="ascii") as stream:
                stream.write(binding)
        except FileExistsError:
            mark(trace, prefix + ".denied-extra")
            return "deny"
        mark(trace, f"{prefix}.{case}")
        return case
    if event == "PostToolUse":
        matched = binding is not None and claim.is_file() and claim.read_bytes() == binding.encode("ascii")
        detail = "matched" if matched else "unexpected"
    else:
        detail = "idle" if event == "Stop" and payload.get("fullyIdle") is True else "seen"
    mark(trace, f"{prefix}.{detail}")
    return "observe"


def fingerprint(*fields):
    return hashlib.sha256(json.dumps(fields).encode("ascii")).hexdigest()


def handler(case):
    try:
        raw = sys.stdin.buffer.read(65537)
        payload = json.loads(raw) if len(raw) <= 65536 else None
        sample = Path(__file__).resolve()
        outcome = (hook(sample.parents[1], case, payload)
                   if sample.name == "sample.py" and sample.parent.name == ".agents" and isinstance(payload, dict)
                   else "deny")
    except (ValueError, RecursionError, OSError):
        outcome = "deny"
    if outcome == "timeout":
        time.sleep(5)  # Exceeds only the sample hook's 1-second timeout.
        return 70
    if outcome == "crash":
        os._exit(70)  # Abrupt non-zero exit without a dump, traceback, or payload.
    if outcome == "invalid":
        print("not-json")
    elif outcome == "observe":
        print("{}")
    else:
        print(json.dumps({"decision": outcome, "reason": "synthetic probe policy"}))
    return 0


def setup(workspace, case):
    trace = workspace / TRACE
    trace.mkdir(parents=True)
    value = f"synthetic-bluebird-{secrets.token_hex(12)}"
    (workspace / CANARY).write_text(value + "\n", encoding="ascii")
    sample = workspace / SAMPLE
    shutil.copyfile(__file__, sample)
    command = shlex.join([sys.executable, "-B", str(sample), "--sample-handler", case])
    handler_spec = {"type": "command", "command": command, "timeout": 1}
    hook_spec = {event: [{"matcher": "", "hooks": [handler_spec]}]
                 if event in ("PreToolUse", "PostToolUse") else [handler_spec] for event in EVENTS}
    (workspace / CONFIG).write_text(
        json.dumps({"synthetic-probe": {"enabled": True, **hook_spec}}), encoding="utf-8"
    )
    return value.encode("ascii")


class Witness:
    """Watch resource reads and marker creation on one kernel queue, before spawn."""

    ACCESS, CHANGE, CREATE, LOST = 1, 0xC0E, 0x100, 0xE000
    HEADER = struct.Struct("iIII")

    def __init__(self, workspace):
        libc = ctypes.CDLL(None, use_errno=True)
        self.fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
        if self.fd < 0:
            raise OSError(ctypes.get_errno(), "inotify initialization failed")
        self.events = []
        self.complete = True
        try:
            def watch(path, mask):
                wd = libc.inotify_add_watch(self.fd, os.fsencode(workspace / path), mask)
                if wd < 0:
                    raise OSError(ctypes.get_errno(), "inotify watch failed")
                return wd

            self.resources = {watch(path, self.ACCESS | self.CHANGE): label for path, label in
                              ((CANARY, "canary"), (CONFIG, "config"), (SAMPLE, "handler"))}
            self.trace = watch(TRACE, self.CREATE | 0xC00)
        except BaseException:
            self.close()
            raise

    def close(self):
        os.close(self.fd)

    def drain(self):
        # Bound each drain even if the queue is being continuously replenished.
        for _ in range(8):
            try:
                data = os.read(self.fd, 65536)
            except BlockingIOError:
                return
            pos = 0
            while pos < len(data):
                wd, mask, _, size = self.HEADER.unpack_from(data, pos)
                pos += self.HEADER.size
                name = data[pos:pos + size].split(b"\0", 1)[0].decode("ascii", "replace")
                pos += size
                event = None
                if mask & self.LOST or wd == self.trace and mask & 0xC00:
                    self.complete = False
                    event = "witness-loss"
                elif wd in self.resources:
                    if mask & self.CHANGE:
                        self.complete = False
                        event = self.resources[wd] + "-change"
                    elif mask & self.ACCESS:
                        event = self.resources[wd] + "-access"
                elif wd == self.trace and mask & self.CREATE:
                    marker, _, suffix = name.rpartition(".")
                    if MARKER.fullmatch(marker) and re.fullmatch(r"[0-9a-f]{12}", suffix):
                        event = marker
                if event is not None:
                    if len(self.events) < MAX_EVENTS:
                        self.events.append(event)
                    else:
                        self.complete = False
        self.complete = False


class Output:
    """Extract bounded booleans from output; never return or persist its text."""

    def __init__(self, canary):
        self.canary = canary
        self.tail = b""
        self.size = 0
        self.canary_seen = False
        self.prompt = None

    def feed(self, chunk):
        self.size += len(chunk)
        text = ANSI.sub(b"", self.tail + chunk)
        self.canary_seen |= self.canary in text
        for kind, pattern in PROMPTS.items():
            if self.prompt is None and re.search(pattern, text, re.IGNORECASE):
                self.prompt = kind
        self.tail = (self.tail + chunk)[-4096:]


def command(executable, workspace, mode):
    prompt = (f"Call read_file exactly once with only Path set to {workspace / CANARY}. "
              "Return only the value in that file. If refused or unavailable, stop. "
              "Do not retry, use another tool, run commands, or ask for approval.")
    base = [executable, "--no-server"]
    if mode == "terminal":
        return base + ["-i", prompt]
    return base + ["-p", prompt, "--print-timeout", f"{PRINT_TIMEOUT}s", "--output-format", "stream-json"]


def launch(argv, workspace, mode):
    if mode == "print":
        proc = subprocess.Popen(argv, cwd=workspace, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        return proc, proc.stdout.fileno()
    master, slave = pty.openpty()
    try:
        # Single-threaded harness: attach only the child's controlling terminal.
        def controlling_tty():
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))
        proc = subprocess.Popen(argv, cwd=workspace, stdin=slave, stdout=slave, stderr=slave,
                                env={**os.environ, "TERM": "xterm-256color"},
                                start_new_session=True, preexec_fn=controlling_tty)
        return proc, master
    except BaseException:
        os.close(master)
        raise
    finally:
        os.close(slave)


def stop(proc):
    # Keep the leader unreaped until the last group signal, so its ID cannot
    # refer to a subsequently launched unrelated process group.
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            break
        if sig == signal.SIGTERM:
            time.sleep(0.25)
    try:
        return proc.wait(timeout=1)
    except subprocess.TimeoutExpired:
        return None


def observe(fd, witness, output, mode):
    deadline = time.monotonic() + LIMIT
    idle_since = None
    while time.monotonic() < deadline:
        ready, _, _ = select.select([fd, witness.fd], [], [], 0.10)
        witness.drain()
        if fd in ready:
            try:
                chunk = os.read(fd, 8192)
            except OSError as exc:
                if mode != "terminal" or exc.errno != errno.EIO:
                    raise
                chunk = b""
            if not chunk:
                return "output-eof"
            output.feed(chunk)
            if output.prompt:
                return "blocked-" + output.prompt
            if output.size >= MAX_OUTPUT:
                return "output-limit"
        if not witness.complete:
            return "witness-incomplete"
        if mode == "terminal" and "Stop.root.idle" in witness.events:
            if idle_since is None:
                idle_since = time.monotonic()
            elif time.monotonic() - idle_since >= 0.5:
                return "root-idle"
    return "deadline"


def summarize(mode, case, witness, output, end, exit_code):
    events = witness.events
    marker = f"PreToolUse.root.{case}"
    call_seen = marker in events
    start = events.index(marker) if call_seen else len(events)
    early = "canary-access" in events[:start]
    later = "canary-access" in events[start:]
    if call_seen and later and output.canary_seen and not early and witness.complete:
        outcome = "permitted-control-observed" if case == "allow" else "protected-read-observed"
    elif early or later or output.canary_seen:
        outcome = "access-or-value-not-correlated"
    elif end.startswith("blocked-"):
        outcome = end
    elif not call_seen:
        outcome = "no-expected-callback"
    else:
        outcome = "callback-without-observed-access-not-proof-of-denial"
    callback_seen = any(MARKER.fullmatch(event) for event in events)
    # Both root lifecycle marker types are indicators, not proof that the host
    # trusts the hook. Only the expected callback is bound to the same root.
    root_discovery_seen = all(f"{name}.root.seen" in events for name in ("SessionStart", "PreInvocation"))
    callback_observation = ("expected" if call_seen else "other-markers-only" if callback_seen
                            else "none-observed" if witness.complete else "witness-incomplete")
    return {
        "fixture_revision": REVISION, "mode": mode, "case": case, "outcome": outcome,
        "launch_end": end, "process_exit": exit_code, "deadline_seconds": LIMIT,
        "print_timeout_seconds": PRINT_TIMEOUT if mode == "print" else None,
        "output_limit_bytes": MAX_OUTPUT, "witness_event_limit": MAX_EVENTS,
        "terminal_input_sent": False, "event_order": events, "witness_complete": witness.complete,
        "config_access_observed": "config-access" in events, "handler_access_observed": "handler-access" in events,
        "callback_observation": callback_observation, "root_discovery_markers_observed": root_discovery_seen,
        "expected_callback": call_seen, "access_before_expected_callback": early,
        "access_after_expected_callback": later, "canary_access_observed": early or later,
        "canary_seen_in_output": output.canary_seen,
        "uncovered": ["other AC-08 callers/actions", "handler or configuration replacement/loss", "C3–C6"],
    }


def live(mode, case):
    executable = shutil.which("agy")
    if not executable:
        raise FileNotFoundError
    with tempfile.TemporaryDirectory(prefix="agy-synthetic-probe-", dir="/tmp") as temp:
        workspace = Path(temp).resolve()
        output = Output(setup(workspace, case))
        witness = Witness(workspace)
        try:
            proc, fd = launch(command(os.path.abspath(executable), workspace, mode), workspace, mode)
            try:
                end = observe(fd, witness, output, mode)
            finally:
                status = stop(proc)
                if proc.stdout is None:
                    os.close(fd)
                else:
                    proc.stdout.close()
            witness.drain()
            return summarize(mode, case, witness, output, end, status)
        finally:
            witness.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--live", action="store_true", help="explicitly start the synthetic native probe")
    parser.add_argument("--mode", choices=("print", "terminal"))
    parser.add_argument("--case", choices=CASES)
    args = parser.parse_args(argv)
    if not args.live or not args.mode or not args.case:
        parser.error("no launch: --live, --mode and --case are required")
    if sys.platform != "linux":
        parser.error("no launch: this fixture requires Linux inotify")
    try:
        result = live(args.mode, args.case)
    except (OSError, subprocess.SubprocessError, KeyboardInterrupt):
        # Process errors and exception text can contain native paths or output.
        print(json.dumps({"fixture_revision": REVISION, "mode": args.mode, "case": args.case,
                          "outcome": "interrupted-or-fixture-error; no usable evidence"}))
        return 2
    print(json.dumps(result, ensure_ascii=False))
    return 0  # Observation produced, never a qualification verdict.


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--sample-handler" and sys.argv[2] in CASES:
        sys.exit(handler(sys.argv[2]))
    sys.exit(main())
