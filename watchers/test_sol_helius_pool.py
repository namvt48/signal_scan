"""Unit tests for Smart Helius Key Pool, debounced state flushing, batch price warming, and live fast-path."""

from __future__ import annotations

import os
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from watchers.common import config, helius_pool, price, state
from watchers.sol import feed, recovery


class HeliusPoolTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.keys_file = os.path.join(self.tmp.name, "helius_keys.txt")
        self.state_file = os.path.join(self.tmp.name, "helius_pool_state.json")
        self.env_patch = patch.dict(
            os.environ,
            {
                "SOLANA_RPC_KEYS_FILE": self.keys_file,
                "SOLANA_RPC_POOL_STATE": self.state_file,
                "SOLANA_RPC_RETIRE_MS": "",
            },
        )
        self.env_patch.start()
        self.orig_records = dict(helius_pool._pool_records)
        self.orig_loaded = helius_pool._pool_loaded
        self.orig_sig = helius_pool._keys_file_sig
        self.orig_env_base = helius_pool._env_base_endpoints
        helius_pool._pool_records.clear()
        helius_pool._pool_loaded = True
        helius_pool._keys_file_sig = None
        helius_pool._env_base_endpoints = None

    def tearDown(self):
        helius_pool._pool_records.clear()
        helius_pool._pool_records.update(self.orig_records)
        helius_pool._pool_loaded = self.orig_loaded
        helius_pool._keys_file_sig = self.orig_sig
        helius_pool._env_base_endpoints = self.orig_env_base
        self.env_patch.stop()
        self.tmp.cleanup()

    def test_normalize_endpoint_entry(self):
        self.assertEqual(
            helius_pool.normalize_endpoint_entry("12345678-1234-1234-1234-123456789abc # acc1"),
            "https://mainnet.helius-rpc.com/?api-key=12345678-1234-1234-1234-123456789abc",
        )
        self.assertEqual(
            helius_pool.normalize_endpoint_entry("https://mainnet.helius-rpc.com/?api-key=abc1234567890123"),
            "https://mainnet.helius-rpc.com/?api-key=abc1234567890123",
        )
        self.assertIsNone(helius_pool.normalize_endpoint_entry("# comment line"))
        self.assertIsNone(helius_pool.normalize_endpoint_entry("   "))

    def test_hot_reload_from_keys_file_merges_and_deduplicates(self):
        env_ep = "https://mainnet.helius-rpc.com/?api-key=aaaa1111bbbb2222"
        with open(self.keys_file, "w") as f:
            f.write("# Helius keys\n")
            f.write("aaaa1111bbbb2222  # duplicate of env\n")
            f.write("cccc3333dddd4444  # new standby\n")

        with patch.object(config, "RPCS", [env_ep] + list(config.RPC_DEFAULTS)):
            self.assertTrue(helius_pool.reload_endpoints())
            self.assertFalse(helius_pool.reload_endpoints())  # unchanged mtime/size -> no-op
            prim = [u for u in config.RPCS if u not in config.RPC_DEFAULTS]
            self.assertEqual(len(prim), 2)
            self.assertIn("https://mainnet.helius-rpc.com/?api-key=cccc3333dddd4444", prim)

    def test_active_standby_selection_never_overallocates_dead_keys(self):
        eps = [f"https://mainnet.helius-rpc.com/?api-key=key000000000000{i}" for i in range(6)]
        with patch.object(config, "_rpc_credit_until", {}):
            # 4 exhausted, 2 healthy -> only 2 active shards, 0 standby (NOT 6 shards!)
            for dead in eps[:4]:
                config.retire_rpc_credit(dead, {"code": -32429})
            active, standby = helius_pool.select_active_endpoints(eps, wallet_count=450)
            self.assertEqual(active, eps[4:])
            self.assertEqual(standby, [])
            self.assertTrue(helius_pool.should_throttle_backfill(eps, wallet_count=450))

            # Plug in 8 more healthy keys -> 8 active (ceil(450/60)) + 2 standby, keeping eps[4:] sticky!
            more = [f"https://mainnet.helius-rpc.com/?api-key=new000000000000{i}" for i in range(8)]
            active2, standby2 = helius_pool.select_active_endpoints(
                eps + more, wallet_count=450, current_active=active
            )
            self.assertEqual(len(active2), 8)
            self.assertEqual(len(standby2), 2)
            self.assertEqual(active2[:2], eps[4:])  # sticky preservation
            self.assertFalse(helius_pool.should_throttle_backfill(eps + more, wallet_count=450))

    def test_pick_standby_prefers_lowest_rtt_healthy_key(self):
        k1 = "https://mainnet.helius-rpc.com/?api-key=slow000000000001"
        k2 = "https://mainnet.helius-rpc.com/?api-key=fast000000000002"
        k3 = "https://mainnet.helius-rpc.com/?api-key=bad0000000000003"
        with patch.object(config, "_rpc_credit_until", {}):
            helius_pool.record_success(k1, 180.0)
            helius_pool.record_success(k2, 35.0)
            helius_pool.record_invalid(k3, "HTTP 401")
            self.assertEqual(helius_pool.pick_standby([k1, k2, k3]), k2)
            self.assertEqual(helius_pool.pick_standby([k1, k2, k3], exclude={k2}), k1)


class StateAndHotPathTests(unittest.TestCase):
    def test_debounced_state_flush_coalesces_writes(self):
        with tempfile.TemporaryDirectory() as td:
            st_path = os.path.join(td, "state.json")
            st = {"wallets": {"w1": {"head": "sig1"}}}
            with patch.object(state, "STATE_PATH", st_path), patch.object(state, "_last_flush_mono", 0.0), patch.object(state, "_state_dirty", False):
                state.set_debounced_mode(True)
                try:
                    state.request_state_save(st)
                    self.assertTrue(state.flush_state_if_dirty(st, min_interval_s=10.0))
                    # Immediately marking dirty again should NOT flush before min_interval_s
                    state.request_state_save(st)
                    self.assertFalse(state.flush_state_if_dirty(st, min_interval_s=10.0))
                    # Force flush persists immediately
                    self.assertTrue(state.flush_state_if_dirty(st, force=True))
                finally:
                    state.set_debounced_mode(False)

    def test_warm_prices_batch_single_gateway_call(self):
        calls = []

        def fake_gw(path, payload, timeout=20):
            calls.append((path, payload, timeout))
            return {
                "pairs": [
                    {"baseToken": {"address": "MINT_A", "symbol": "AAA"}, "quoteToken": {"address": config.WSOL, "symbol": "SOL"}, "priceUsd": "1.25", "priceNative": "0.01"},
                    {"baseToken": {"address": "MINT_B", "symbol": "BBB"}, "quoteToken": {"address": config.WSOL, "symbol": "SOL"}, "priceUsd": "2.50", "priceNative": "0.02"},
                ]
            }

        with (
            patch.object(price, "_info", {}),
            patch.object(price, "_info_at", {}),
            patch.object(price, "_info_miss", {}),
            patch.object(price, "_use_gmgn", return_value=False),
            patch.object(config, "gateway_json", side_effect=fake_gw),
        ):
            price.warm_prices_batch(["MINT_A", "MINT_B", "MINT_A"], timeout=2.5)
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][1]["params"]["addresses"], "MINT_A,MINT_B")
            self.assertEqual(calls[0][2], 2.5)
            self.assertEqual(price._info["MINT_A"], ("AAA", 1.25))
            self.assertEqual(price._info["MINT_B"], ("BBB", 2.50))

    def test_process_sig_live_micro_retries_null_tx(self):
        attempts = []

        def fake_rpc(method, params, preferred_endpoint=None):
            attempts.append(preferred_endpoint)
            if len(attempts) == 1:
                return None
            return {"blockTime": int(time.time()), "transaction": {"message": {}}, "meta": {}}

        with (
            patch.object(config, "rpc", side_effect=fake_rpc),
            patch.object(feed, "_handle_tx", return_value=True),
            patch.object(feed, "save_state"),
            patch.object(feed, "time") as mock_time,
        ):
            mock_time.sleep.return_value = None
            ok = feed.process_sig(
                "sig1234567890", ["w1"], {"wallets": {}}, None, "live", "https://ep1"
            )
            self.assertTrue(ok)
            self.assertEqual(attempts, ["https://ep1", None])

    def test_fast_gap_fill_skips_failed_and_old_txs(self):
        now = int(time.time())
        seen = []

        def fake_rpc(_method, _params, preferred_endpoint=None):
            return [
                {"signature": "sig-new-ok", "err": None, "blockTime": now - 10},
                {"signature": "sig-new-fail", "err": {"InstructionError": [0, "Custom"]}, "blockTime": now - 20},
                {"signature": "sig-old-ok", "err": None, "blockTime": now - 600},
            ]

        def fake_process(sig, wallets, _st, _err, prov, _ep=None):
            seen.append((wallets[0], sig, prov))
            return True

        with patch.object(config, "rpc", side_effect=fake_rpc):
            count = recovery.fast_gap_fill_wallets(
                ["w1"], {"wallets": {}}, fake_process, threading.RLock(), window_s=300.0
            )
        self.assertEqual(count, 1)
        self.assertEqual(seen, [("w1", "sig-new-ok", "live")])
