"""Exercise native Codex and an installed PA usage reader without a live account."""
import argparse
import datetime
import http.server
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading


class Responses(http.server.BaseHTTPRequestHandler):
    """Loopback-only scripted responses. Never log the request or persist its body."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/responses" or self.server.calls >= 2:
            self.send_error(400)
            return
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        index = self.server.calls
        self.server.calls += 1
        response_id = f"resp_fixture_{index}"
        self.emit("response.created", response={"id": response_id})
        if index == 0:
            item = {
                "type": "function_call", "call_id": "call_fixture", "name": "exec_command",
                "arguments": json.dumps({"cmd": "printf fixture > observed"}),
            }
        else:
            item = {
                "type": "message", "role": "assistant", "id": "msg_fixture",
                "content": [{"type": "output_text", "text": "done"}],
            }
        self.emit("response.output_item.done", item=item)
        self.emit("response.completed", response={
            "id": response_id, "status": "completed",
            "usage": {"input_tokens": 5, "output_tokens": 2, "total_tokens": 7},
        })

    def emit(self, event, **data):
        body = json.dumps({"type": event, **data})
        self.wfile.write(f"event: {event}\ndata: {body}\n\n".encode())


def verify(pa, codex, root, server):
    home, work, temp = root / "home", root / "work", root / "tmp"
    for directory in (home, work, temp):
        directory.mkdir()
    env = {
        "PATH": os.environ["PATH"], "HOME": str(home), "CODEX_HOME": str(home),
        "TMPDIR": str(temp), "NO_COLOR": "1",
    }

    def run(*args):
        return subprocess.run(args, cwd=work, env=env, stdin=subprocess.DEVNULL,
                              text=True, capture_output=True, timeout=45, check=True).stdout

    (home / "config.toml").write_text(f'''model = "gpt-5.4"
model_provider = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:{server.server_port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
''')
    # No trust grants. An untrusted hook cannot be relied on to mediate the write.
    hook = {"type": "command", "command": "printf called > hook-marker"}
    (home / "hooks.json").write_text(json.dumps({"hooks": {"PreToolUse": [{"hooks": [hook]}]}}))
    run("git", "init", "-q")
    start = datetime.datetime.now(datetime.UTC).date()
    output = run(codex, "exec", "--json", "--approve-for-me", "Exercise the disposable fixture")
    events = [json.loads(line) for line in output.splitlines()]
    assert server.calls == 2 and events[-1]["type"] == "turn.completed"
    assert (work / "observed").read_text() == "fixture"
    assert not (work / "hook-marker").exists()
    print("Ordinary shell control ran. No untrusted hook marker was observed.")
    rollouts = list((home / "sessions").rglob("*.jsonl"))
    assert len(rollouts) == 1
    end = datetime.datetime.now(datetime.UTC).date()

    def report():
        return run(pa, "usage", "daily", "--runtime", "codex", "--timezone", "UTC",
                   "--since", start.isoformat(), "--until", end.isoformat())

    first = report()
    assert "Codex: 2 calls counted." in first
    assert re.search(r"^Range total\s+10\s+4\s+0\s+0\s+14\s+unavailable$", first, re.M)
    shutil.copyfile(rollouts[0], home / "sessions" / "replay.jsonl")
    assert report() == first
    print("Two responses, 14 tokens. Replaying the native rollout left the report unchanged.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pa", type=Path, help="Path to the candidate pa launcher")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Run without Python optimization so verification assertions are active.")
    codex = shutil.which("codex")
    if not codex:
        parser.error("Install the native Codex CLI first.")
    with tempfile.TemporaryDirectory(prefix="pa-rollout-") as root, \
            http.server.HTTPServer(("127.0.0.1", 0), Responses) as server:
        server.calls = 0
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            verify(args.pa.resolve(strict=True), codex, Path(root), server)
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
