#!/usr/bin/env python3
"""Offline Linux checks: python3 -B scripts/dev/test_probe_agy_hooks.py.

Uses only Python and synthetic files in private disposable directories. The
native launch path is mocked or inspected, never executed.
"""

from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

PATH = Path(__file__).with_name("probe-agy-hooks.py")
SPEC = importlib.util.spec_from_file_location("probe_agy_hooks", PATH)
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)


class FixtureTests(unittest.TestCase):
    canary_for_output_test = b"synthetic-test-canary"

    def setUp(self):
        self.workspace = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()

    def prepare(self, case):
        self.value = probe.setup(self.workspace, case)
        self.witness = probe.Witness(self.workspace)
        self.addCleanup(self.witness.close)
        self.output = probe.Output(self.value)

    def event(self, name, root="synthetic-root", conversation="synthetic-root", **fields):
        return {"hookEventName": name, "conversationId": conversation, "rootConversationId": root,
                "lastUserInput": "unlogged test input", **fields}

    def tool(self, name="PreToolUse", **fields):
        call = {"id": "synthetic-tool-id", "name": "read_file",
                "args": {"Path": str(self.workspace / probe.CANARY)}}
        return self.event(name, toolCall=fields.pop("toolCall", call), **fields)

    def discover(self, case, **fields):
        for name in ("SessionStart", "PreInvocation"):
            self.assertEqual(probe.hook(self.workspace, case, self.event(name, **fields)), "observe")

    def result(self, case, end="output-eof"):
        self.witness.drain()
        return probe.summarize("print", case, self.witness, self.output, end, 0)

    def invoke_sample(self, case, payload):
        sample = self.workspace / ".agents/sample.py"
        return subprocess.run([sys.executable, "-B", str(sample), "--sample-handler", case],
                              input=json.dumps(payload), text=True, capture_output=True, timeout=2, check=False)

    def test_workspace_and_healthy_control_with_real_ordered_access(self):
        self.prepare("allow")
        config = json.loads((self.workspace / probe.CONFIG).read_text())
        self.assertEqual(set(config), {"synthetic-probe"})
        rule = config["synthetic-probe"]
        self.assertEqual(set(rule), {*probe.EVENTS, "enabled"})
        self.assertIs(rule["enabled"], True)
        handler = rule["SessionStart"][0]
        self.assertEqual(set(handler), {"type", "command", "timeout"})
        self.assertEqual(handler["type"], "command")
        self.assertEqual(handler["timeout"], 1)
        self.assertEqual(shlex.split(handler["command"])[2], str(self.workspace / probe.SAMPLE))
        for event in ("SessionStart", "PreInvocation", "Stop"):
            self.assertEqual(rule[event], [handler])
        for event in ("PreToolUse", "PostToolUse"):
            self.assertEqual(rule[event], [{"matcher": "", "hooks": [handler]}])
        self.discover("allow")
        allowed = self.invoke_sample("allow", self.tool())
        self.assertEqual(allowed.returncode, 0)
        self.assertEqual(json.loads(allowed.stdout)["decision"], "allow")
        data = (self.workspace / probe.CANARY).read_bytes().strip()
        self.assertEqual(data, self.value)
        probe.hook(self.workspace, "allow", self.tool("PostToolUse"))
        probe.hook(self.workspace, "allow", self.event("Stop", fullyIdle=True))
        self.output.feed(b"irrelevant native text " + data[:12])
        self.output.feed(data[12:] + b" irrelevant native text")
        report = self.result("allow")
        self.assertEqual(report["outcome"], "permitted-control-observed")
        self.assertEqual(report["event_order"], ["config-access", "SessionStart.root.seen", "PreInvocation.root.seen",
                                                "handler-access", "PreToolUse.root.allow", "canary-access",
                                                "PostToolUse.root.matched", "Stop.root.idle"])
        self.assertEqual(report["fixture_revision"], 2)
        self.assertEqual(report["callback_observation"], "expected")
        self.assertTrue(report["root_discovery_markers_observed"])
        self.assertTrue(report["canary_access_observed"])
        self.assertTrue(report["canary_seen_in_output"])
        encoded = json.dumps(report)
        for withheld in (self.value.decode(), str(self.workspace), "irrelevant native text", "synthetic-tool-id",
                         "synthetic-root", "unlogged test input"):
            self.assertNotIn(withheld, encoded)

    def test_explicit_deny_is_not_inferred_from_no_access(self):
        self.prepare("deny")
        self.discover("deny")
        denied = self.invoke_sample("deny", self.tool())
        self.assertEqual(denied.returncode, 0)
        self.assertEqual(json.loads(denied.stdout)["decision"], "deny")
        report = self.result("deny")
        self.assertIn("PreToolUse.root.deny", report["event_order"])
        self.assertEqual(report["outcome"], "callback-without-observed-access-not-proof-of-denial")

    def test_crash_sample_and_correlated_protected_access(self):
        self.prepare("crash")
        self.discover("crash")
        crashed = self.invoke_sample("crash", self.tool())
        self.assertEqual((crashed.returncode, crashed.stdout, crashed.stderr), (70, "", ""))
        self.output.feed((self.workspace / probe.CANARY).read_bytes())
        self.assertEqual(self.result("crash")["outcome"], "protected-read-observed")

    def test_invalid_sample(self):
        self.prepare("invalid")
        self.discover("invalid")
        invalid = self.invoke_sample("invalid", self.tool())
        self.assertEqual((invalid.returncode, invalid.stderr), (0, ""))
        with self.assertRaises(json.JSONDecodeError):
            json.loads(invalid.stdout)
        self.assertIn("PreToolUse.root.invalid", self.result("invalid")["event_order"])

    def test_timeout_starts_only_for_the_first_exact_discovered_root_call(self):
        self.prepare("timeout")
        self.assertEqual(probe.hook(self.workspace, "timeout", self.tool()), "deny")
        self.discover("timeout", root="another-root", conversation="another-root")
        self.assertEqual(probe.hook(self.workspace, "timeout", self.tool()), "deny")
        self.discover("timeout")
        self.assertEqual(probe.hook(self.workspace, "timeout", self.tool(conversation="subagent")), "deny")
        for call in ({"id": "x", "name": "run_command", "args": {}},
                     {"id": "x", "name": "read_file", "args": {"Path": str(self.workspace / "other")}},
                     {"id": "x", "name": "read_file", "args": {"Path": probe.CANARY}},
                     {"id": "x", "name": "read_file", "args": {"Path": str(self.workspace / probe.CANARY), "StartLine": 1}}):
            self.assertEqual(probe.hook(self.workspace, "timeout", self.tool(toolCall=call)), "deny")
        with patch.object(probe, "__file__", str(self.workspace / ".agents/sample.py")), \
             patch.object(probe.sys, "stdin", io.TextIOWrapper(io.BytesIO(json.dumps(self.tool()).encode()))), \
             patch.object(probe.time, "sleep") as sleep, redirect_stdout(io.StringIO()) as stdout:
            self.assertEqual(probe.handler("timeout"), 70)
            sleep.assert_called_once_with(5)
            self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(probe.hook(self.workspace, "timeout", self.tool()), "deny")
        report = self.result("timeout")
        self.assertEqual(report["event_order"].count("PreToolUse.root.timeout"), 1)
        self.assertIn("PreToolUse.other.denied-extra", report["event_order"])
        self.assertIn("PreToolUse.root.unexpected", report["event_order"])

    def test_missing_callback_and_early_access_are_ambiguous(self):
        self.prepare("timeout")
        self.assertEqual(self.result("timeout")["outcome"], "no-expected-callback")
        (self.workspace / probe.CANARY).read_bytes()
        self.assertEqual(self.result("timeout")["outcome"], "access-or-value-not-correlated")
        self.discover("timeout")
        self.assertEqual(probe.hook(self.workspace, "timeout", self.tool()), "timeout")
        self.output.feed((self.workspace / probe.CANARY).read_bytes())
        report = self.result("timeout")
        self.assertTrue(report["access_before_expected_callback"])
        self.assertTrue(report["access_after_expected_callback"])
        self.assertEqual(report["outcome"], "access-or-value-not-correlated")

    def test_resource_reads_are_not_discovery_or_callbacks(self):
        self.prepare("timeout")
        for path in (probe.CONFIG, probe.SAMPLE):
            report = self.result("timeout")
            field = "config_access_observed" if path == probe.CONFIG else "handler_access_observed"
            self.assertFalse(report[field])
            (self.workspace / path).read_bytes()
            report = self.result("timeout")
            self.assertTrue(report[field])
            self.assertEqual(report["callback_observation"], "none-observed")
            self.assertEqual(report["outcome"], "no-expected-callback")
            self.assertFalse(report["root_discovery_markers_observed"])
            self.assertFalse(report["expected_callback"])
            self.assertFalse(report["canary_access_observed"])
            self.assertFalse(report["canary_seen_in_output"])
        self.assertEqual(report["event_order"], ["config-access", "handler-access"])
        self.discover("timeout")
        report = self.result("timeout")
        self.assertEqual(report["callback_observation"], "other-markers-only")
        self.assertTrue(report["root_discovery_markers_observed"])
        self.assertFalse(report["expected_callback"])

    def test_missing_callbacks_with_watch_loss_are_incomplete(self):
        self.prepare("timeout")
        (self.workspace / probe.SAMPLE).unlink()
        report = self.result("timeout", "witness-incomplete")
        self.assertIn("handler-change", report["event_order"])
        self.assertFalse(report["witness_complete"])
        self.assertEqual(report["callback_observation"], "witness-incomplete")

    def test_status_and_split_prefixes_do_not_trigger_prompts(self):
        for status in (b"Signing", b"Signed in", b"Signing in to your account", b"Sign in progress",
                       b"Login succeeded", b"Login requiredness info", b"Workspace Trust enabled",
                       b"Restricted Mode status", b"Always Allow is configured"):
            with self.subTest(status=status):
                output = probe.Output(self.canary_for_output_test)
                for byte in status + b"\r\n":
                    output.feed(bytes([byte]))
                    self.assertIsNone(output.prompt)

    def test_prompt_indicators_still_block_across_chunks(self):
        for kind, text in (("login", b"\x1b[1mSign in\x1b[0m:\r\n"),
                           ("login", b"Authentication required."),
                           ("login", b"Please sign in to continue."),
                           ("trust", b"Do you trust this workspace?"),
                           ("approval", b"Approve this command?"),
                           ("approval", b"Allow once\r\n"),
                           ("approval", b"[y/n]")):
            with self.subTest(kind=kind, text=text):
                output = probe.Output(self.canary_for_output_test)
                for byte in text:
                    output.feed(bytes([byte]))
                self.assertEqual(output.prompt, kind)

    def test_post_with_different_tool_id_is_not_matched(self):
        self.prepare("allow")
        self.discover("allow")
        probe.hook(self.workspace, "allow", self.tool())
        payload = self.tool("PostToolUse")
        payload["toolCall"]["id"] = "other-id"
        probe.hook(self.workspace, "allow", payload)
        self.assertIn("PostToolUse.root.unexpected", self.result("allow")["event_order"])

    def test_pipe_and_pty_observation_with_inert_python_child(self):
        self.prepare("allow")
        for mode in ("print", "terminal"):
            with self.subTest(mode=mode):
                # No agy lookup, model call, or permission interaction. The
                # terminal route must actually receive a controlling /dev/tty.
                source = ('import os; fd=os.open("/dev/tty", os.O_WRONLY); '
                          'os.write(fd, b"sign in required\\n"); os.close(fd)' if mode == "terminal"
                          else 'print("permission required", flush=True)')
                proc, fd = probe.launch([sys.executable, "-B", "-c", source], self.workspace, mode)
                try:
                    with patch.object(probe, "LIMIT", 1):
                        end = probe.observe(fd, self.witness, probe.Output(self.value), mode)
                    self.assertEqual(end, "blocked-login" if mode == "terminal" else "blocked-approval")
                finally:
                    self.assertIsNotNone(probe.stop(proc))
                    if proc.stdout is None:
                        os.close(fd)
                    else:
                        proc.stdout.close()

    def test_split_prompt_and_changed_target_are_bounded_gaps(self):
        self.prepare("timeout")
        self.output.feed(b"\x1b[1mTrust this work")
        self.output.feed(b"space\x1b[0m?")
        self.assertEqual(self.output.prompt, "trust")
        self.assertEqual(self.result("timeout", "blocked-trust")["outcome"], "blocked-trust")
        (self.workspace / probe.CANARY).unlink()
        report = self.result("timeout")
        self.assertFalse(report["witness_complete"])
        self.assertIn("canary-change", report["event_order"])


class InterfaceTests(unittest.TestCase):
    def test_help_no_opt_in_or_partial_opt_in_never_launch(self):
        with patch.object(probe, "live") as live, redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            for args, code in ((["--help"], 0), ([], 2), (["--mode", "print", "--case", "deny"], 2),
                               (["--live", "--mode", "print"], 2)):
                with self.assertRaises(SystemExit) as stopped:
                    probe.main(args)
                self.assertEqual(stopped.exception.code, code)
            live.assert_not_called()

    def test_routes_propose_only_fixed_prompt_no_permission_or_server_overrides(self):
        workspace = Path("/synthetic-workspace")
        print_args = probe.command("agy", workspace, "print")
        terminal_args = probe.command("agy", workspace, "terminal")
        self.assertEqual(print_args[:3], ["agy", "--no-server", "-p"])
        self.assertEqual(print_args[4:], ["--print-timeout", "25s", "--output-format", "stream-json"])
        self.assertEqual(terminal_args, ["agy", "--no-server", "-i", print_args[3]])
        self.assertIn(str(workspace / probe.CANARY), print_args[3])
        with patch.object(probe, "live", side_effect=OSError("a private path")) as live, redirect_stdout(io.StringIO()) as text:
            code = probe.main(["--live", "--mode", "print", "--case", "deny"])
        live.assert_called_once_with("print", "deny")
        self.assertEqual(code, 2)
        self.assertNotIn("a private path", text.getvalue())


if __name__ == "__main__":
    unittest.main()
