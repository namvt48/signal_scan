import asyncio
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

from watchers.fomo import feed


def http_error(status):
    return HTTPError("http://bridge/swaps", status, "test response", {}, None)


def swaps_page(rows, has_next=False):
    return json.dumps({"success": True, "responseObject": {"swaps": rows, "hasNextPage": has_next}}).encode()


class SwapsEvidenceTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.heartbeat = Path(directory.name) / "fomo.monitor"
        self.sidecar = Path(f"{self.heartbeat}.swaps.json")
        self.previous = b'{"status":"read_ok","atMs":1,"users":4}'
        self.sidecar.write_bytes(self.previous)
        self.users = [{"identity": "one"}, {"identity": "two"}]
        self.state = {"deployed_at": 1, "crawl_at": {}}
        for name, value in (
            ("HEARTBEAT", Path(directory.name) / "watchdog"),
            ("FOMO_MONITOR_HEARTBEAT", self.heartbeat),
            ("_wl", {"users": self.users}),
            ("refresh_watch_list", lambda st, force: None),
            ("save_state", lambda st: None),
            ("FOMO_EVM_FEED", False),
            ("FOMO_SWAPS_MAX_PAGES", 2),
        ):
            patcher = patch.object(feed, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_cycle(self, responses):
        with patch.object(feed, "_request_bytes_with_retry", side_effect=responses) as request:
            asyncio.run(feed._poll_loop(self.state, once=True))
        return request.call_count

    def assert_record(self, status, previous):
        record = json.loads(self.sidecar.read_bytes())
        self.assertEqual(set(record), {"status", "atMs", "users", "previous"} if previous else {"status", "atMs", "users"})
        self.assertEqual(record.get("previous"), previous)
        self.assertEqual(record["status"], status)
        self.assertEqual(record["users"], len(self.users))
        self.assertIs(type(record["atMs"]), int)
        self.assertGreater(record["atMs"], 0)

    def test_all_users_429_atomically_replaces_evidence_only_after_sweep(self):
        observed = []

        def denied(req, **kwargs):
            observed.append(self.sidecar.read_bytes())
            raise http_error(429)

        with self.sidecar.open("rb") as old_record:
            self.assertEqual(self.run_cycle(denied), 2)
            self.assertEqual(old_record.read(), self.previous)
        self.assertEqual(observed, [self.previous, self.previous])
        self.assert_record("all_429", json.loads(self.previous))
        self.assertEqual(stat.S_IMODE(self.sidecar.stat().st_mode), 0o644)
        self.assertEqual(self.state["crawl_at"], {})

    def test_first_parsed_page_publishes_even_if_next_page_fails(self):
        self.sidecar.write_bytes(b'{"status":"all_429","atMs":2,"users":2}')
        observed = []

        def respond(req, **kwargs):
            observed.append(json.loads(self.sidecar.read_bytes())["status"])
            if len(observed) == 1:
                return swaps_page([{"id": "cursor"}], has_next=True)
            if len(observed) == 2:
                raise http_error(429)
            return swaps_page([])

        with patch.object(feed.os, "replace", wraps=os.replace) as replace:
            self.assertEqual(self.run_cycle(respond), 3)
        self.assertEqual(observed, ["all_429", "read_ok", "read_ok"])
        self.assert_record("read_ok", {"status": "all_429", "atMs": 2, "users": 2})
        self.assertEqual(replace.call_count, 1)
        self.assertEqual(set(self.state["crawl_at"]), {"two"})

    def test_empty_swaps_page_recovers_without_ingest(self):
        self.sidecar.write_bytes(b'{"status":"all_429","atMs":2,"users":2}')
        self.run_cycle([http_error(429), swaps_page([])])
        self.assert_record("read_ok", {"status": "all_429", "atMs": 2, "users": 2})
        self.assertEqual(set(self.state["crawl_at"]), {"two"})

    def test_repeated_reads_retain_latest_opposite_observation_across_cycles(self):
        self.sidecar.unlink()
        with patch.object(feed.time, "time_ns", return_value=1_000_000):
            self.run_cycle([http_error(429), http_error(429)])
        self.assert_record("all_429", None)
        self.users.pop()
        with patch.object(feed.time, "time_ns", return_value=2_000_000):
            self.run_cycle([http_error(429)])
        for timestamp in (3, 4):
            with patch.object(feed.time, "time_ns", return_value=timestamp * 1_000_000):
                self.run_cycle([swaps_page([])])
            self.assert_record("read_ok", {"status": "all_429", "atMs": 2, "users": 1})
        self.run_cycle([http_error(429)])
        self.assert_record("all_429", {"status": "read_ok", "atMs": 4, "users": 1})

    def test_inconclusive_sweep_preserves_last_decisive_record(self):
        for response in (
            http_error(503), http_error(403), TimeoutError(), b"not JSON", b'{"success": false}',
            b'{"success": true, "responseObject": {}}', swaps_page([None]),
        ):
            with self.subTest(response=response):
                self.assertEqual(self.run_cycle([http_error(429), response]), 2)
                self.assertTrue(self.heartbeat.exists())
                self.assertEqual(self.sidecar.read_bytes(), self.previous)

    def test_empty_and_interrupted_cycles_do_not_publish(self):
        with patch.object(feed, "_wl", {"users": []}):
            self.assertEqual(self.run_cycle([]), 0)
        self.assertEqual(self.sidecar.read_bytes(), self.previous)
        with self.assertRaises(asyncio.CancelledError):
            self.run_cycle([http_error(429), asyncio.CancelledError()])
        self.assertEqual(self.sidecar.read_bytes(), self.previous)

    def test_failed_publication_keeps_previous_record_and_polling_continues(self):
        with self.assertLogs(feed.__name__, level="WARNING") as warnings, \
             patch.object(feed.os, "replace", side_effect=PermissionError("read only")):
            self.assertEqual(self.run_cycle([swaps_page([]), swaps_page([])]), 2)
        self.assertIn("read only", " ".join(warnings.output))
        self.assertEqual(self.sidecar.read_bytes(), self.previous)
        self.assertEqual(set(self.state["crawl_at"]), {"one", "two"})
        self.assertEqual({p.name for p in self.sidecar.parent.iterdir()}, {self.heartbeat.name, self.sidecar.name, "watchdog"})
