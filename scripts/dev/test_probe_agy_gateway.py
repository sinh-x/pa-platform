import io
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import probe_agy_gateway as probe


class GatewayTests(unittest.TestCase):
    def test_missing(self):
        with patch.object(probe.shutil, "which", return_value=None):
            self.assertRaises(ValueError, probe.sandbox)

    def test_pin(self):
        with patch.object(probe, "executable", return_value=probe.Path(__file__).resolve()):
            self.assertRaisesRegex(ValueError, "pin mismatch", probe.sandbox)

    def test_frames(self):
        for data in (b"", b"\n", b"partial", b"x" * (probe.LIMIT + 1) + b"\n"):
            self.assertRaises(ValueError, probe.receive, io.BytesIO(data))

    def test_bad_transport_never_reaches_worker(self):
        for data in (b"{}", b"{bad}\n", b'{"model":"unexpected"}\n'):
            proc = SimpleNamespace(stdout=io.BytesIO(data), stdin=io.BytesIO())
            with patch.object(probe, "worker") as worker:
                self.assertRaises(ValueError, probe.exchange, proc, "prompt", "healthy",
                                  "normal", {})
                worker.assert_not_called()
                self.assertEqual(proc.stdin.getvalue(), b"")

    def test_refusal_forwards_no_prompt(self):
        request = {"model": "gemini-4-neon", "stream": True,
                   "tools": [{"function": {"name": name}} for name in ("manage_task", "read_file")],
                   "messages": [{"role": "user", "content": probe.PROMPT + probe.MARKER}]}
        proc = SimpleNamespace(stdout=io.BytesIO(json.dumps(request).encode() + b"\n"),
                               stdin=io.BytesIO())
        evidence = {"decisions": {}, "bytes": []}
        self.assertFalse(probe.exchange(proc, "prompt", "prompt", "match", evidence))
        self.assertEqual(evidence["bytes"], [0])
        self.assertEqual(proc.stdin.getvalue(), b"null\n")

    def test_checker(self):
        self.assertEqual(probe.decision(b"key: string", "normal"), "permit")
        self.assertEqual(probe.decision(probe.MARKER.encode(), "match"), "deny")
        for fault in ("loss", "crash", "timeout"):
            self.assertEqual(probe.decision(b"ok", fault), fault)

    def test_invalid_permit(self):
        with patch.object(probe, "worker") as worker:
            worker.return_value.returncode = 0
            worker.return_value.stdout = b"stale permit\n"
            self.assertRaises(ValueError, probe.decision, b"ok", "normal")


if __name__ == "__main__":
    unittest.main()
