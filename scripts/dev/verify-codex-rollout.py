"""Exercise native Codex and an installed PA usage reader without a live account."""
import argparse
import datetime
import http.server
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
import threading


class Responses(http.server.BaseHTTPRequestHandler):
    """Loopback-only scripted responses. Never log the request or persist its body."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/responses" or self.server.calls > len(self.server.commands):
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
        if index < len(self.server.commands):
            item = {
                "type": "function_call", "call_id": f"call_fixture_{index}", "name": "exec_command",
                "arguments": json.dumps({"cmd": self.server.commands[index], "login": False, "yield_time_ms": 30000}),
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
    run("git", "init", "-q", "-b", "develop")
    run("git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "--allow-empty", "-qm", "fixture")
    start = datetime.datetime.now(datetime.UTC).date()
    server.commands = ["printf fixture > observed"]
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

    # Exercise the installed launcher and supervisor with the same local provider.
    # Keep PA state and all child effects inside this temporary fixture.
    env.update(PA_PLATFORM_CONFIG=str(home), PA_PLATFORM_HOME=str(home),
               PA_AI_USAGE_HOME=str(home), PA_REGISTRY_DB=str(home / "registry.db"),
               PA_CXPA_CODEX_BIN=codex)
    server.calls = 0
    (home / "config.yaml").write_text(f"repos:\n  fixture:\n    path: {work}\n    prefix: FIX\n")
    (home / "teams").mkdir(exist_ok=True)
    (home / "shared.md").write_text("Shared workflow fixture")
    (home / "manager.md").write_text("Manager workflow for {{TICKET_ID}}")
    (home / "teams/builder.yaml").write_text(json.dumps({
        "name": "builder", "objective": "Verify previews", "agents": [{"name": "tester", "role": "Tester"}],
        "global_docs": ["shared.md"],
        "deploy_modes": [{"id": "manager", "global_docs": ["shared.md", "manager.md"]}, {"id": "implement"}],
    }))
    created = run(pa, "ticket", "create", "--project", "fixture", "--title", "Fixture",
                  "--type", "task", "--priority", "high", "--estimate", "S",
                  "--assignee", "builder", "--status", "implementing")
    ticket = re.search(r"FIX-\d+", created).group()
    task = shlex.quote(str(pa.with_name("cxpa"))) + " task"
    server.commands = [" && ".join([
        f"{task} add fixture-task", f"{task} start 1", f"{task} complete 1",
        *(f"{shlex.quote(str(pa))} delegate --headless --runtime {runtime} --objective fixture > preview-{runtime}"
          for runtime in ("codex", "pi", "claudecode")),
        f'{shlex.quote(str(pa))} registry complete "$PA_DEPLOYMENT_ID" --status success --summary fixture',
    ])]

    def background(*args):
        launched = run(pa, *args)
        deployment = re.search(r"Started in the background: (d-[a-f0-9]{6})", launched).group(1)
        try:
            run(pa, "status", deployment, "--wait")
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            # No prompts, commands or provider output in the console log.
            status = run(pa, "status", deployment)
            state = re.search(r"Status:\s+(\w+)", status)
            print("Unsuccessful wait", deployment, state.group(1) if state else "unknown")
            raise
        status = run(pa, "status", deployment)
        assert server.calls == len(server.commands) + 1 and re.search(r"Status:\s+success", status), status
        directory = home / "deployments" / deployment
        thread = (directory / "session-id-codex.txt").read_text().strip()
        assert thread and f"-{thread}.jsonl" in status, status
        launch = json.loads((directory / "headless-launch.json").read_text())
        assert launch["args"][:3] == ["exec", "--approve-for-me", "--json"]
        assert launch["args"].count("--approve-for-me") == 1 and launch["ticket"] == ticket
        return directory, status, launch

    directory, status, _ = background("run", "codex", "--auto", "--headless", "--team", "builder",
                                      "--mode", "manager", "--ticket", ticket,
                                      "--objective", "Exercise the disposable fixture")
    assert "fixture-task" in status and "1/1 completed" in status, status
    primer = (directory / "primer.md").read_text()
    assert primer.count("Shared workflow fixture") == 1 and f"Manager workflow for {ticket}" in primer
    for runtime, selector in (("codex", "codex"), ("pi", "pi"), ("claudecode", "claude")):
        preview = (work / ("preview-" + runtime)).read_text()
        assert f"pa run {selector} --team builder --mode implement --ticket {ticket} --ticket-worktree --headless" in preview
    assert list((home / "deployments").glob("d-*")) == [directory]
    for name in ("headless.log", "activity.jsonl"):
        log = (directory / name).read_text()
        assert "fixture-task" not in log and "Exercise the disposable fixture" not in log
    print("Installed headless session completed its task, transcript lookup and staged success.")

    # Reuse a real disposable lease. Never evaluate shell text from a preview.
    treehouse = pa.with_name("treehouse")
    env.update(TREEHOUSE_ROOT=str(root / "pool"), PA_TREEHOUSE_BINARY=str(treehouse))
    branch = f"feature/{ticket}-fixture"
    lease = json.loads(run(treehouse, "get", "--no-fetch", "--lease", "--json", "--lease-holder",
                           f"pa:fixture:{ticket}", "--base", "develop", "--branch", branch))
    checkout = Path(lease["path"])
    assert checkout.is_relative_to(root / "pool")
    child_args = ["run", "codex", "--team", "builder", "--mode", "implement", "--ticket", ticket,
                  "--ticket-worktree", "--headless", "--objective", "fixture"]
    assert shlex.split((work / "preview-codex").read_text()) == ["cd", str(work), "&&", "pa", *child_args]
    server.calls = 0
    # A no-match tool result must not discard the later staged success.
    server.commands = [
        "printf fixture > child-marker && grep no-match child-marker",
        f'{shlex.quote(str(pa))} registry complete "$PA_DEPLOYMENT_ID" --status success --summary child',
    ]
    child_dir, _, launch = background(*child_args)
    assert set((home / "deployments").glob("d-*")) == {directory, child_dir}
    assert launch["cwd"] == str(checkout) and launch["branch"] == branch
    assert (checkout / "child-marker").read_text() == "fixture" and not (work / "child-marker").exists()
    assert "command.nonzero" in (child_dir / "activity.jsonl").read_text()
    retained, = json.loads(run(treehouse, "status", "--json"))
    assert retained["lease_id"] == lease["lease_id"] and retained["status"] == "leased"
    end = datetime.datetime.now(datetime.UTC).date()
    combined = report()
    assert "Codex: 7 calls counted." in combined
    assert re.search(r"^Range total\s+35\s+14\s+0\s+0\s+49\s+unavailable$", combined, re.M)
    assert report() == combined
    print("Manager previews started no child. One Implement completed in the retained ticket checkout.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pa", type=Path, help="Path to the candidate pa launcher")
    parser.add_argument("--repeat", type=int, default=1, help="Number of independent disposable runs")
    args = parser.parse_args()
    if args.repeat < 1:
        parser.error("--repeat must be positive")
    if not __debug__:
        parser.error("Run without Python optimization so verification assertions are active.")
    codex = shutil.which("codex")
    if not codex:
        parser.error("Install the native Codex CLI first.")
    for attempt in range(1, args.repeat + 1):
        print(f"Installed rollout {attempt}/{args.repeat}", flush=True)
        root = Path(tempfile.mkdtemp(prefix="pa-rollout-"))
        try:
            with http.server.HTTPServer(("127.0.0.1", 0), Responses) as server:
                server.calls = 0
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    verify(args.pa.resolve(strict=True), codex, root, server)
                finally:
                    server.shutdown()
                    thread.join()
        except BaseException:
            print(f"Retained private fixture at {root}. Inspect home/deployments and home/registry.db locally.")
            raise
        else:
            shutil.rmtree(root)


if __name__ == "__main__":
    main()
