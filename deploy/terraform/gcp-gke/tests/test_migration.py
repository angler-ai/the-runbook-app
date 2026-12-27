"""Exercise the polling loop with simulated time and Job conditions."""

import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "migration", Path(__file__).parents[1] / "wait-for-migration.py"
)
migration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migration)


class MigrationTest(unittest.TestCase):
    def poll(self, statuses, expected, elapsed, timeout=1200):
        now = 0

        def sleep(seconds):
            nonlocal now
            now += seconds

        with patch.object(migration.ssl, "SSLContext"), \
             patch.object(migration, "read_status", side_effect=statuses) as read, \
             patch.object(migration.time, "monotonic", side_effect=lambda: now), \
             patch.object(migration.time, "sleep", side_effect=sleep):
            result = migration.wait({"ca": "fixture", "timeout": str(timeout)})
            self.assertEqual((result, now, read.call_count), (expected, elapsed, len(statuses)))

    def test_terminal_failure_stops_at_first_poll(self):
        failed = {"conditions": [{"type": "Failed", "status": "True"}]}
        for timeout in (1200, 2100):
            with self.subTest(timeout=timeout):
                self.poll([failed], "Failed", 0, timeout)
                self.poll([{}, failed], "Failed", 2, timeout)

    def test_retry_can_still_succeed(self):
        self.poll([
            {"failed": 1},
            {"active": 1, "failed": 1, "conditions": [{"type": "Failed", "status": "False"}]},
            {"failed": 1, "conditions": [{"type": "SuccessCriteriaMet", "status": "True"}]},
            {"failed": 1, "conditions": [
                {"type": "SuccessCriteriaMet", "status": "True"},
                {"type": "Complete", "status": "True"},
            ]},
        ], "Complete", 6)

    def test_deadline_failure_even_without_a_failed_pod(self):
        self.poll([TimeoutError(), {"conditions": [
            {"type": "FailureTarget", "status": "True"},
            {"type": "Failed", "status": "True", "reason": "DeadlineExceeded"},
        ]}], "Failed", 2)

    def test_wait_is_bounded_without_a_terminal_condition(self):
        self.poll([{}, {}, {}], "Timeout", 5, timeout=5)
