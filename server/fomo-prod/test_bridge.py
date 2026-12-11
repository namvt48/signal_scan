import json
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

import request_guard



class IdleTokenRefreshTest(unittest.TestCase):
    def test_renews_expiring_token_without_a_proxied_request(self):
        import time
        from types import SimpleNamespace

        import bridge

        with tempfile.TemporaryDirectory() as directory:
            access = Path(directory) / "access"
            refresh = Path(directory) / "refresh"
            access.write_text("old-access")
            refresh.write_text("old-refresh")
            stop = mock.Mock()
            stop.is_set.return_value = False
            stop.wait.return_value = True
            guard = request_guard.RequestGuard(
                str(Path(directory) / "guard.json"), enabled="true", limits=(20, 100, 1000),
            )
            response = SimpleNamespace(
                status_code=200, headers={},
                json=lambda: {"token": "new-access", "refresh_token": "new-refresh"},
            )
            with mock.patch.multiple(
                bridge, TOKEN_FILE=str(access), REFRESH_FILE=str(refresh),
                PRIVY_APP_ID="test-app", REFRESH_SKEW_S=300,
                GUARD=guard, TOKENS=bridge.TokenStore(),
            ), mock.patch.object(bridge, "_jwt_expiry", return_value=int(time.time()) + 60), \
                 mock.patch.object(bridge.curl_requests, "post", return_value=response):
                bridge.maintain_token(stop)
            self.assertEqual(access.read_text(), "new-access")
            self.assertEqual(refresh.read_text(), "new-refresh")

    def test_failed_refresh_waits_for_privy_deadline_or_new_credentials(self):
        from types import SimpleNamespace

        import bridge

        credentials = ("expired-access", "old-refresh")
        responses = [
            SimpleNamespace(status_code=503, headers={}, json=lambda: {}),
            SimpleNamespace(status_code=429, headers={"retry-after": "120"}, json=lambda: {}),
            SimpleNamespace(status_code=200, headers={}, json=lambda: {"session_update_action": "clear"}),
            SimpleNamespace(status_code=200, headers={}, json=lambda: {"token": "renewed-access"}),
        ]
        now = 1000.0
        store = bridge.TokenStore()
        with mock.patch.multiple(
            bridge, TOKEN_FILE="", REFRESH_FILE="", PRIVY_APP_ID="test-app",
        ), mock.patch.object(bridge, "_read_credentials", side_effect=lambda: credentials), \
             mock.patch.object(bridge, "_jwt_expiry", return_value=0), \
             mock.patch.object(bridge.time, "monotonic", side_effect=lambda: now), \
             mock.patch.object(bridge.curl_requests, "post", side_effect=responses) as post:
            self.assertEqual(store.access_token(), "expired-access")
            now += 30
            self.assertEqual(store.access_token(), "expired-access")
            self.assertEqual(post.call_count, 1)
            now += 30
            self.assertEqual(store.access_token(), "expired-access")
            now += 119
            self.assertEqual(store.access_token(force_refresh=True), "expired-access")
            self.assertEqual(post.call_count, 2)
            now += 1
            self.assertEqual(store.access_token(), "expired-access")
            now += 3600
            self.assertEqual(store.access_token(), "expired-access")
            self.assertEqual(post.call_count, 3)
            credentials = ("expired-access", "new-refresh")
            self.assertEqual(store.access_token(), "renewed-access")


class FakeUpstreamGuardIntegrationTest(unittest.TestCase):
    @contextmanager
    def _request(self, guard, statuses, slot=None):
        import threading
        from http.server import ThreadingHTTPServer
        from types import SimpleNamespace
        from urllib.error import HTTPError
        from urllib.request import urlopen

        import bridge
        calls = []

        def fake_get(url, **kwargs):
            calls.append(url)
            response = statuses.pop(0)
            status, headers, *rest = response
            content = b'{"fake":true}'
            gates = rest
            if rest and isinstance(rest[0], bytes):
                content = rest[0]
                gates = rest[1:]
            if gates:
                entered, release = gates[0]
                entered.set()
                if not release.wait(timeout=5):
                    raise TimeoutError("test response gate timed out")
            return SimpleNamespace(status_code=status, headers=headers, content=content)

        server = ThreadingHTTPServer(("127.0.0.1", 0), bridge.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        with mock.patch.object(bridge, "GUARD", guard), \
             mock.patch.object(bridge, "TOKENS") as tokens, \
             mock.patch.object(bridge, "PACER") as pacer, \
             mock.patch.object(bridge, "SLOTS", slot if slot is not None else bridge.SLOTS), \
             mock.patch.object(bridge.curl_requests, "get", side_effect=fake_get):
            tokens.access_token.return_value = "fake-token"
            tokens.promote_backup.return_value = None
            pacer.wait.return_value = None
            try:
                def get(path):
                    try:
                        with urlopen(f"http://127.0.0.1:{server.server_port}{path}") as response:
                            return response.status, {name.lower(): value for name, value in response.headers.items()}, response.read()
                    except HTTPError as response:
                        return response.code, {name.lower(): value for name, value in response.headers.items()}, response.read()
                yield get, calls, tokens
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

    def test_403_on_one_endpoint_latches_all_endpoints_without_more_upstream_calls(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(20, 100, 1000))
            with self._request(guard, [(403, {})]) as (get, calls, tokens):
                first = get("/v2/users/example/balances")
                second = get("/trades/example")
                self.assertEqual(first[0], 403)
                self.assertEqual(second[0], 503)
                self.assertEqual(second[1]["x-fomo-guard"], "suspended")
                self.assertEqual(second[1]["x-fomo-retry-handled"], "1")
                self.assertEqual(len(calls), 1)
                self.assertEqual(tokens.access_token.call_count, 1)

    def test_queued_handler_cannot_send_after_first_handler_receives_403(self):
        import threading

        class ObservedSlot:
            def __init__(self):
                self._semaphore = threading.BoundedSemaphore(1)
                self._lock = threading.Lock()
                self._attempts = 0
                self._exits = 0
                self.second_queued = threading.Event()
                self.second_acquired = threading.Event()

            def __enter__(self):
                with self._lock:
                    self._attempts += 1
                    if self._attempts == 2:
                        self.second_queued.set()
                self._semaphore.acquire()
                with self._lock:
                    if self._attempts >= 2:
                        self.second_acquired.set()
                return self

            def __exit__(self, *_):
                self._semaphore.release()
                with self._lock:
                    self._exits += 1
                    first_exit = self._exits == 1
                if first_exit:
                    self.second_acquired.wait(timeout=2)

        from threading import Event, Thread

        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(20, 100, 1000))
            slot = ObservedSlot()
            first_entered, release_first = Event(), Event()
            statuses = [(403, {}, (first_entered, release_first)), (200, {})]
            with self._request(guard, statuses, slot) as (get, calls, _):
                results = {}
                first = Thread(target=lambda: results.setdefault(
                    "first", get("/v2/users/example/balances")))
                second = Thread(target=lambda: results.setdefault(
                    "second", get("/trades/example")))
                first.start()
                self.assertTrue(first_entered.wait(timeout=2), "first fake upstream call did not start")
                second.start()
                try:
                    self.assertTrue(slot.second_queued.wait(timeout=2), "second handler was not queued")
                finally:
                    release_first.set()
                first.join(timeout=5)
                second.join(timeout=5)
                self.assertFalse(first.is_alive())
                self.assertFalse(second.is_alive())
                self.assertEqual(results["first"][0], 403)
                self.assertEqual(results["second"][0], 503)
                self.assertEqual(results["second"][1]["x-fomo-guard"], "suspended")
                self.assertEqual(len(calls), 1)

    def test_budget_exhaustion_is_shared_and_returns_full_window_delay(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(1, 10, 100))
            with self._request(guard, [(200, {})]) as (get, calls, _):
                self.assertEqual(get("/v2/users/example/balances")[0], 200)
                status, headers, _ = get("/trades/example")
                self.assertEqual(status, 429)
                self.assertEqual(headers["x-fomo-guard"], "budget_exhausted")
                self.assertGreaterEqual(int(headers["retry-after"]), 1)
                self.assertEqual(len(calls), 1)

    def test_unlimited_quota_mode_keeps_403_suspension(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            "os.environ", {"FOMO_REQUEST_QUOTA_MODE": "unlimited"}
        ):
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(1, 1, 1))
            with self._request(guard, [(200, {}), (403, {})]) as (get, calls, _):
                self.assertEqual(get("/v2/users/example/swaps")[0], 200)
                self.assertEqual(get("/v2/users/example/balances")[0], 403)
                self.assertEqual(get("/trades/example")[0], 503)
                self.assertEqual(guard.snapshot()["state"], "suspended")
                self.assertEqual(len(calls), 2)

    def test_unlimited_quota_mode_keeps_retry_after_cooldown(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            "os.environ", {"FOMO_REQUEST_QUOTA_MODE": "unlimited"}
        ):
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(0, 0, 0))
            with self._request(guard, [(429, {"retry-after": "300"})]) as (get, calls, _):
                self.assertEqual(get("/v2/users/example/swaps")[0], 429)
                status, headers, _ = get("/trades/example")
                self.assertEqual(status, 429)
                self.assertEqual(headers["x-fomo-guard"], "cooldown")
                self.assertEqual(headers["retry-after"], "300")
                self.assertEqual(len(calls), 1)

    def test_429_without_retry_after_uses_global_cooldown_default(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(20, 100, 1000))
            with self._request(guard, [(429, {})]) as (get, calls, _):
                first = get("/v2/users/example/swaps")
                second = get("/trades/example")
                self.assertEqual(first[0], 429)
                self.assertEqual(second[0], 429)
                self.assertEqual(second[1]["x-fomo-guard"], "cooldown")
                self.assertEqual(second[1]["retry-after"], "60")
                self.assertEqual(len(calls), 1)

    def test_503_retry_after_defers_all_endpoints_without_retrying(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(20, 100, 1000))
            with self._request(guard, [(503, {"retry-after": "75"})]) as (get, calls, _):
                first = get("/v2/users/example/balances")
                second = get("/trades/example")
                self.assertEqual(first[0], 503)
                self.assertEqual(second[0], 429)
                self.assertEqual(second[1]["retry-after"], "75")
                self.assertEqual(len(calls), 1)
    def test_transient_5xx_retries_are_bounded_and_each_attempt_is_counted(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(3, 10, 100))
            with self._request(guard, [(500, {}), (502, {}), (200, {})]) as (get, calls, _):
                status, _, _ = get("/v2/users/example/swaps")
                self.assertEqual(status, 200)
                self.assertEqual(len(calls), 3)
                state = guard.snapshot()
                self.assertEqual(state["state"], "budget_exhausted")

    def test_cloudflare_html_403_triggers_cooldown_not_suspend(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(20, 100, 1000))
            cf_body = b"<!DOCTYPE html><html><title>Just a moment...</title></html>"
            with self._request(guard, [(403, {"content-type": "text/html"}, cf_body)]) as (get, calls, _):
                first = get("/v2/users/example/balances")
                second = get("/trades/example")
                self.assertEqual(first[0], 403)
                self.assertEqual(second[0], 429)
                self.assertEqual(second[1]["x-fomo-guard"], "cooldown")
                self.assertEqual(guard.snapshot()["state"], "cooldown")
                self.assertEqual(len(calls), 1)

    def test_401_forces_token_refresh_once_and_retries(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(20, 100, 1000))
            with self._request(guard, [(401, {}), (200, {})]) as (get, calls, tokens):
                tokens.access_token.side_effect = ["stale-token", "fresh-token"]
                status, _, _ = get("/v2/users/example/balances")
                self.assertEqual(status, 200)
                self.assertEqual(len(calls), 2)
                self.assertEqual(tokens.access_token.call_count, 2)
                self.assertEqual(tokens.access_token.call_args_list[1].kwargs, {"force_refresh": True})

    def test_403_promotes_backup_credentials_and_retries_once(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(20, 100, 1000))
            with self._request(guard, [(403, {}), (200, {})]) as (get, calls, tokens):
                tokens.promote_backup.return_value = "backup-token"
                status, _, _ = get("/v2/users/example/balances")
                self.assertEqual(status, 200)
                self.assertEqual(len(calls), 2)
                self.assertEqual(guard.snapshot()["state"], "ready")
                tokens.promote_backup.assert_called_once_with("upstream_403")

    def test_401_promotes_backup_when_refresh_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(20, 100, 1000))
            with self._request(guard, [(401, {}), (200, {})]) as (get, calls, tokens):
                tokens.access_token.side_effect = ["stale-token", "stale-token"]
                tokens.promote_backup.return_value = "backup-token"
                status, _, _ = get("/v2/users/example/balances")
                self.assertEqual(status, 200)
                self.assertEqual(len(calls), 2)
                tokens.promote_backup.assert_called_once_with("upstream_401")

    def test_cloudflare_html_403_does_not_promote_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(20, 100, 1000))
            cf_body = b"<!DOCTYPE html><html><title>Just a moment...</title></html>"
            with self._request(guard, [(403, {"content-type": "text/html"}, cf_body)]) as (get, calls, tokens):
                tokens.promote_backup.return_value = "backup-token"
                status, _, _ = get("/v2/users/example/balances")
                self.assertEqual(status, 403)
                self.assertEqual(len(calls), 1)
                self.assertEqual(guard.snapshot()["state"], "cooldown")
                tokens.promote_backup.assert_not_called()

class PersistentGuardBehaviorTest(unittest.TestCase):
    def test_suspension_persists_and_reset_retains_quota_history(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "guard.json")
            guard = request_guard.RequestGuard(path, enabled="true", limits=(1, 2, 3))
            guard.authorize()
            guard.suspend()
            restarted = request_guard.RequestGuard(path, enabled="true", limits=(1, 2, 3))
            with self.assertRaises(request_guard.GuardError) as blocked:
                restarted.authorize()
            self.assertEqual(blocked.exception.state, "suspended")
            restarted.reset()
            with self.assertRaises(request_guard.GuardError) as limited:
                restarted.authorize()
            self.assertEqual(limited.exception.state, "budget_exhausted")

    def test_disabled_zero_quota_and_corrupt_state_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "guard.json")
            for guard in (request_guard.RequestGuard(path, enabled="false", limits=(1, 1, 1)),
                          request_guard.RequestGuard(path, enabled="true", limits=(0, 1, 1))):
                with self.assertRaises(request_guard.GuardError) as blocked:
                    guard.authorize()
                self.assertEqual(blocked.exception.state, "paused")
            Path(path).write_text("not-json")
            with self.assertRaises(request_guard.GuardError) as corrupt:
                request_guard.RequestGuard(path, enabled="true", limits=(1, 1, 1)).authorize()
            self.assertEqual(corrupt.exception.state, "state_error")

    def test_unlimited_mode_still_requires_enablement_and_valid_state(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            "os.environ", {"FOMO_REQUEST_QUOTA_MODE": "unlimited"}
        ):
            path = str(Path(directory) / "guard.json")
            guard = request_guard.RequestGuard(path, enabled="false", limits=(0, 0, 0))
            with self.assertRaises(request_guard.GuardError) as paused:
                guard.authorize()
            self.assertEqual(paused.exception.state, "paused")
            Path(path).write_text("not-json")
            with self.assertRaises(request_guard.GuardError) as corrupt:
                request_guard.RequestGuard(path, enabled="true", limits=(0, 0, 0)).authorize()
            self.assertEqual(corrupt.exception.state, "state_error")

    def test_unlimited_quota_mode_bypasses_caps_but_preserves_suspension(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            "os.environ", {"FOMO_REQUEST_QUOTA_MODE": "unlimited"}
        ):
            path = str(Path(directory) / "guard.json")
            initial_windows = {"minute": {"start": 120, "count": 1}}
            Path(path).write_text(json.dumps({
                "version": 1, "suspended": False, "cooldown_until": 0,
                "windows": initial_windows,
            }))
            guard = request_guard.RequestGuard(
                path, enabled="true", limits=(1, 1, 1), clock=lambda: 120
            )
            for _ in range(5):
                guard.authorize()
            state = json.loads(Path(path).read_text())
            self.assertEqual(state["windows"], initial_windows)

            state["suspended"] = True
            Path(path).write_text(json.dumps(state))
            restarted = request_guard.RequestGuard(
                path, enabled="true", limits=(1, 1, 1), clock=lambda: 120
            )
            with self.assertRaises(request_guard.GuardError) as blocked:
                restarted.authorize()
            self.assertEqual(blocked.exception.state, "suspended")

    def test_failed_suspension_persistence_still_blocks_this_process(self):
        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(10, 10, 10))
            with mock.patch.object(guard, "_save", side_effect=OSError("disk unavailable")):
                guard.suspend()
                with self.assertRaises(request_guard.GuardError) as blocked:
                    guard.check()
            self.assertEqual(blocked.exception.state, "suspended")

    def test_concurrent_reservations_cannot_overspend_shared_budget(self):
        from concurrent.futures import ThreadPoolExecutor

        with tempfile.TemporaryDirectory() as directory:
            guard = request_guard.RequestGuard(str(Path(directory) / "guard.json"),
                                               enabled="true", limits=(5, 20, 100))

            def reserve():
                try:
                    guard.authorize()
                    return True
                except request_guard.GuardError as exc:
                    if exc.state == "budget_exhausted":
                        return False
                    raise

            with ThreadPoolExecutor(max_workers=12) as workers:
                results = list(workers.map(lambda _: reserve(), range(20)))
            self.assertEqual(sum(results), 5)

    def test_retry_after_accepts_seconds_and_http_date(self):
        from email.utils import formatdate
        import bridge
        self.assertEqual(bridge._retry_after("120"), 120)
        deadline = 2_000_000_000
        with unittest.mock.patch.object(bridge.time, "time", return_value=deadline - 10):
            self.assertEqual(bridge._retry_after(formatdate(deadline, usegmt=True)), 10)

    def test_token_store_promote_backup_moves_files_and_clears_backup(self):
        import bridge
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            primary_access = root / "access_token"
            primary_refresh = root / "refresh_token"
            backup_access = root / "backup" / "access_token"
            backup_refresh = root / "backup" / "refresh_token"
            backup_access.parent.mkdir(parents=True, exist_ok=True)
            primary_access.write_text("old-access")
            primary_refresh.write_text("old-refresh")
            backup_access.write_text("new-access")
            backup_refresh.write_text("new-refresh")

            store = bridge.TokenStore()
            with mock.patch.object(bridge, "TOKEN_FILE", str(primary_access)), \
                 mock.patch.object(bridge, "REFRESH_FILE", str(primary_refresh)), \
                 mock.patch.object(bridge, "BACKUP_TOKEN_FILE", str(backup_access)), \
                 mock.patch.object(bridge, "BACKUP_REFRESH_FILE", str(backup_refresh)):
                self.assertTrue(store.has_backup())
                promoted = store.promote_backup("test")
                self.assertEqual(promoted, "new-access")
                self.assertEqual(primary_access.read_text(), "new-access")
                self.assertEqual(primary_refresh.read_text(), "new-refresh")
                self.assertEqual(backup_access.read_text(), "")
                self.assertEqual(backup_refresh.read_text(), "")
                self.assertFalse(store.has_backup())
                status = store.failover_status()
                self.assertEqual(status["failoverCount"], 1)
                self.assertEqual(status["lastFailoverReason"], "test")
                self.assertIsNotNone(status["lastFailoverAt"])
                self.assertIsNone(store.promote_backup("second_attempt"))


if __name__ == "__main__":
    unittest.main()
