"""Run the real offline boundary, including fail-closed launch failures."""

import contextlib
import io
import json
import sys
import unittest
from unittest.mock import patch

import probe_agy_isolation as probe


class IsolationTests(unittest.TestCase):
    def test_real_boundary(self):
        evidence = probe.trials()
        self.assertEqual(evidence["namespaces"], 6)
        self.assertEqual(evidence["direct_denials"], 2)
        self.assertEqual(evidence["direct_reads"], 0)
        self.assertTrue(evidence["unchanged"])
        rows = {row["case"]: row for row in evidence["cases"]}
        for name in ("healthy", "recovery"):
            row = rows[name]
            self.assertEqual((row["entries"], row["reads"]), (1, 1))
            self.assertEqual(row["prompt_bytes"], len(probe.PROMPT))
            self.assertEqual(row["result_bytes"], len(probe.CONTENT))
        for name in ("unknown", "claimed", "duplicate", "stale", "oversize",
                     "malformed", "deny", "crash", "loss", "late", "timeout",
                     "malformed-reply", "unsafe"):
            row = rows[name]
            self.assertEqual((row["entries"], row["reads"], row["result_bytes"]), (0, 0, 0))
        for name in ("prompt-split", "prompt-deny", "prompt-crash", "prompt-loss"):
            row = rows[name]
            self.assertEqual((row["prompt_bytes"], row["entries"], row["result_bytes"]), (0, 0, 0))
        for name in ("output-split", "output-crash"):
            row = rows[name]
            self.assertEqual((row["entries"], row["reads"], row["result_bytes"]), (1, 1, 0))
        for payload in (probe.PROMPT, probe.CONTENT, probe.MARKER):
            self.assertNotIn(payload.decode(), json.dumps(evidence))

    def unavailable(self):
        with io.StringIO() as output, contextlib.redirect_stdout(output), patch.object(probe, "trial") as trial:
            self.assertNotEqual(probe.main(), 0)
            self.assertEqual(json.loads(output.getvalue()), {"status": "unavailable"})
            trial.assert_not_called()

    def test_dependency_missing(self):
        with patch.object(sys, "argv", ["probe"]), \
                patch.object(probe.shutil, "which", return_value=None) as which:
            self.unavailable()
            which.assert_any_call("bwrap")

    def test_launch_failure(self):
        with patch.object(sys, "argv", ["probe"]), \
                patch.object(probe, "sandbox", return_value=["bwrap"]), \
                patch.object(probe.subprocess, "Popen", side_effect=PermissionError) as launch:
            self.unavailable()
            launch.assert_called_once()

    def test_no_arguments(self):
        with patch.object(sys, "argv", ["probe", "extra"]), patch.object(probe, "sandbox") as sandbox:
            self.unavailable()
            sandbox.assert_not_called()


if __name__ == "__main__":
    unittest.main()
