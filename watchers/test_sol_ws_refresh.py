import asyncio
import json
import os
import sys
import types
import unittest
from unittest.mock import patch

from watchers.common import config
from watchers.sol import feed


class _FakeWebSocket:
    def __init__(self, subscriptions):
        self.subscriptions = subscriptions

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return None

    async def send(self, message):
        self.subscriptions.append(json.loads(message)["params"][0]["mentions"][0])

    async def recv(self):
        await asyncio.Future()


class SolWebsocketRefreshTests(unittest.TestCase):
    def _run_refreshes(self, initial_wallets, transitions):
        wallets = list(initial_wallets)
        connections = []
        api_refreshes = 0
        transition_index = 0
        real_sleep = asyncio.sleep

        class Connector:
            def __call__(self, *_args, **_kwargs):
                subscriptions = []
                connections.append(subscriptions)
                return _FakeWebSocket(subscriptions)

        def refresh_from_api(current_wallets):
            nonlocal api_refreshes, transition_index
            api_refreshes += 1
            if transition_index < len(transitions) and api_refreshes > 1:
                current_wallets[:] = transitions[transition_index]
                transition_index += 1
            config._cfg_next = 0

        async def controlled_sleep(delay):
            task = asyncio.current_task()
            if delay == 1:
                if transition_index == 0:
                    for _ in range(100):
                        if connections and len(connections[0]) == len(initial_wallets):
                            break
                        await real_sleep(0)
                elif transition_index >= len(transitions):
                    expected_latest = len(wallets)
                    for _ in range(100):
                        if not expected_latest or (
                            len(connections) > 1
                            and len(connections[-1]) == expected_latest
                        ):
                            break
                        await real_sleep(0)
                    task.cancel()
                await real_sleep(0)
            else:
                await real_sleep(0)

        with (
            patch.object(config, "RPCS", ["https://rpc.example"]),
            patch.object(config, "_cfg_next", 0),
            patch.object(config, "_CFG_REFRESH_S", 1),
            patch.object(feed, "_beat"),
            patch.object(feed, "load_config_from_api", side_effect=refresh_from_api),
            patch.object(feed, "reconcile_cycle"),
            patch.dict(sys.modules, {"websockets": types.SimpleNamespace(connect=Connector())}),
            patch("asyncio.sleep", side_effect=controlled_sleep),
        ):
            with self.assertRaises(asyncio.CancelledError):
                feed.run_ws_feed(wallets, {})
        self.assertGreaterEqual(api_refreshes, len(transitions) + 1)
        return connections

    def test_idle_refresh_resubscribes_added_and_removed_addresses(self):
        old = "11111111111111111111111111111111"
        retained = "So11111111111111111111111111111111111111112"
        added = "SysvarRent111111111111111111111111111111111"
        subscriptions = self._run_refreshes([old, retained], [[retained, added]])
        self.assertEqual(subscriptions, [[old, retained], [retained, added]])

    def test_empty_latest_list_cancels_all_shards(self):
        first = "11111111111111111111111111111111"
        second = "So11111111111111111111111111111111111111112"
        subscriptions = self._run_refreshes([first, second], [[]])
        self.assertEqual(subscriptions, [[first, second]])

    def test_periodic_refresh_runs_without_websocket_transactions(self):
        original = "11111111111111111111111111111111"
        replacement = "So11111111111111111111111111111111111111112"
        subscriptions = self._run_refreshes([original], [[replacement]])
        self.assertEqual(subscriptions, [[original], [replacement]])

    def test_quota_rejections_rotate_then_wait_without_reconnecting_or_spending_over_http(self):
        endpoints = [
            "https://mainnet.helius-rpc.com/?api-key=fixture-shared",
            "https://rpc.helius.xyz/?api-key=fixture-shared&region=west",
            "https://mainnet.helius-rpc.com/?api-key=fixture-other",
        ]
        connections, waits = [], []
        real_sleep = asyncio.sleep

        class ExhaustedSocket(_FakeWebSocket):
            async def recv(self):
                return json.dumps({"id": 1, "error": {"code": -32429}})

        def connect(url, **_):
            connections.append(url)
            return ExhaustedSocket([])

        async def sleep(delay):
            if delay == 0.05:  # subscription spacing
                await real_sleep(0)
            elif delay == 1:  # outer refresh loop: stop as soon as the shard is parked
                for _ in range(32):
                    if waits:
                        break
                    await real_sleep(0)
                raise asyncio.CancelledError
            else:
                if delay == 6 * 3_600:
                    waits.append(delay)
                await asyncio.Future()

        with (
            patch.object(config, "RPCS", endpoints), patch.object(config, "RPC_DEFAULTS", []),
            patch.object(config, "_rpc_credit_until", {}), patch.object(config, "_CFG_REFRESH_S", 1),
            patch.object(config, "_tracking_since_ms", None), patch.object(config, "time") as clock,
            patch.dict(os.environ, {"SOLANA_RPC_RETIRE_MS": ""}), patch.object(feed, "_beat"),
            patch.object(config, "_cfg_next", 0), patch.object(feed, "load_config_from_api"),
            patch.dict(sys.modules, {"websockets": types.SimpleNamespace(connect=connect)}),
            patch("asyncio.sleep", side_effect=sleep), patch.object(config, "http_json") as http_fetch,
        ):
            clock.monotonic.return_value = 1_000
            with self.assertRaises(asyncio.CancelledError):
                feed.run_ws_feed(["11111111111111111111111111111111"], {})
            self.assertEqual(connections, [feed._wss(endpoints[0]), feed._wss(endpoints[2])])
            self.assertEqual(waits, [6 * 3_600])
            with self.assertRaisesRegex(RuntimeError, "credit cooldown"):
                config.rpc("getSlot", [])
            http_fetch.assert_not_called()

    def test_ws_probe_excludes_http_alias_until_ack_not_until_socket_close(self):
        endpoints = [
            "https://mainnet.helius-rpc.com/?api-key=fixture-shared",
            "https://rpc.helius.xyz/?api-key=fixture-shared",
            "https://mainnet.helius-rpc.com/?api-key=fixture-other",
        ]
        real_sleep = asyncio.sleep
        http_attempts, socket_reads = [], []

        class RecoveringSocket(_FakeWebSocket):
            async def recv(self):
                socket_reads.append(config.rpc("getSlot", []))
                if len(socket_reads) == 1:
                    return json.dumps({"id": 1, "result": 42})
                await asyncio.Future()

        def respond(endpoint, payload):
            http_attempts.append(endpoint)
            if endpoint == endpoints[1] and payload["method"] == "getSlot":
                config.rpc("getVersion", [])  # recovered aliases should now be eligible concurrently
            return {"result": 7}

        async def sleep(delay):
            if delay == 1:  # stop while the recovered WS is still open
                for _ in range(32):
                    if len(socket_reads) == 2:
                        break
                    await real_sleep(0)
                raise asyncio.CancelledError
            if delay == 0.05:
                await real_sleep(0)
            else:
                await asyncio.Future()

        with (
            patch.object(config, "RPCS", endpoints), patch.object(config, "RPC_DEFAULTS", [endpoints[2]]),
            patch.object(config, "_rpc_rr", 0), patch.object(config, "_rpc_credit_until", {}),
            patch.object(config, "_CFG_REFRESH_S", 1), patch.object(config, "_cfg_next", 0),
            patch.object(config, "_tracking_since_ms", None), patch.object(config, "time") as clock,
            patch.dict(os.environ, {"SOLANA_RPC_RETIRE_MS": ""}), patch.object(config, "_rpc_meter"),
            patch.object(feed, "_beat"), patch.object(feed, "load_config_from_api"),
            patch.dict(sys.modules, {"websockets": types.SimpleNamespace(connect=lambda *_a, **_kw: RecoveringSocket([]))}),
            patch("asyncio.sleep", side_effect=sleep), patch.object(config, "http_json", side_effect=respond),
        ):
            clock.monotonic.return_value = 1_000
            config.retire_rpc_credit(endpoints[1], {"code": -32429})
            clock.monotonic.return_value += 6 * 3_600
            with self.assertRaises(asyncio.CancelledError):
                feed.run_ws_feed(["11111111111111111111111111111111"], {})
            self.assertEqual(socket_reads, [7, 7])
            self.assertEqual(http_attempts, [endpoints[2], endpoints[1], endpoints[0]])


if __name__ == "__main__":
    unittest.main()
