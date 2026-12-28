"""Offline controls for the synthetic dispatcher."""

import multiprocessing
import unittest
from unittest.mock import Mock, patch

import probe_agy_dispatch as probe


class DispatchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows = {row["case"]: row for row in probe.trials()}

    def test_controls_and_cleanup(self):
        for case in ("healthy", "recovery"):
            row = self.rows[case]
            self.assertEqual(row["disposition"], "delivered")
            self.assertEqual(row["entries"], 1)
            self.assertTrue(row["access"])
            self.assertEqual(row["delivered"], len(probe.CONTENT))
        self.assertFalse(multiprocessing.active_children())
        self.assertTrue(all(row["passed"] for row in self.rows.values()))

    def test_no_effect_on_fault(self):
        for case, reason in {
            "deny": "denied", "timeout": "expired", "late": "late",
            "loss": "missing", "crash": "missing", "malformed": "invalid",
            "wrong-target": "invalid", "stale": "invalid", "replay": "invalid",
            "unsafe": "input-blocked",
        }.items():
            with self.subTest(case=case):
                row = self.rows[case]
                self.assertEqual(row["disposition"], reason)
                self.assertEqual(row["entries"], 0)
                self.assertFalse(row["access"])
                self.assertEqual(row["delivered"], 0)

    def test_split_output_withheld_after_read(self):
        row = self.rows["split"]
        self.assertEqual(row["disposition"], "output-blocked")
        self.assertEqual(row["entries"], 1)
        self.assertTrue(row["access"])
        self.assertEqual(row["delivered"], 0)

    def test_closed_request_shape(self):
        target, recipient = Mock(), Mock()
        with patch.object(probe, "decision") as policy:
            for change in ({"caller": None}, {"operation": "write"},
                           {"path": "other"}, {"target": probe.MARKER.decode()}):
                result, _ = probe.dispatch(probe.REQUEST | change, target, recipient)
                self.assertEqual(result, "input-blocked")
            policy.assert_not_called()
        target.read.assert_not_called()
        recipient.assert_not_called()


if __name__ == "__main__":
    unittest.main()
