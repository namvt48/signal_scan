"""Durability and reorg tests for the EVM journal."""

import tempfile
import unittest
from pathlib import Path

from watchers.evm.journal import DeepReorgError, Journal


class JournalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.temp.name) / "journal.sqlite")
        self.journal = Journal(self.path)

    def tearDown(self):
        self.journal.close()
        self.temp.cleanup()

    def test_wal_reopen_replay_and_outbox_persistence(self):
        log = {"blockNumber": "0x10", "blockHash": "hash", "transactionHash": "tx", "logIndex": "0x1"}
        self.journal.record_log("base", log)
        self.journal.record_log("base", log)
        self.assertEqual(self.journal.pending_logs("base"), [log])
        self.journal.enqueue({"chain": "base", "wallet": "w", "ca": "c", "tx": "t", "side": "buy"}, 16, "hash")
        self.journal.enqueue({"chain": "base", "wallet": "w", "ca": "c", "tx": "t", "side": "buy"}, 16, "hash")
        self.journal.close()
        self.journal = Journal(self.path)
        self.assertEqual(self.journal.pending_logs("base"), [log])
        self.assertEqual(len(self.journal.due(now=0)), 1)
        self.assertEqual(self.journal.stats(), {"pending": 1, "blocked": 0, "delivered": 0})

    def test_cursor_migration_and_sanitization(self):
        state = {"evm": {"base": {"last_block": 90, "last_tx_block": 80, "chunk_span": 12, "chunk_rpc": "https://user:secret@host/key"}}}
        loaded = self.journal.load_state(state)
        self.assertEqual(loaded["evm"]["base"]["last_block"], 90)
        self.assertNotIn("chunk_rpc", loaded["evm"]["base"])
        self.journal.advance_cursor("base", "last_block", 95)
        self.journal.advance_cursor("base", "last_block", 20)
        self.assertEqual(self.journal.state("base")["last_block"], 95)
        self.journal.save_state(state)
        self.journal.close()
        self.journal = Journal(self.path)
        self.assertEqual(self.journal.load_state({})["evm"]["base"]["last_block"], 95)
        self.assertNotIn("secret", Path(self.path).read_bytes().decode("latin1", errors="ignore"))

    def test_removed_log_cancels_pending_log_candidate_and_outbox(self):
        log = {"blockNumber": "0x20", "blockHash": "hash", "transactionHash": "tx", "logIndex": "0x0"}
        self.journal.record_log("bsc", log)
        self.journal.enqueue_candidate("bsc", "tx", 32, "hash", trace_wallets=["w"])
        self.journal.enqueue({"chain": "bsc", "wallet": "w", "ca": "c", "tx": "tx", "side": "buy"}, 32, "hash")
        self.journal.record_log("bsc", {**log, "removed": True})
        self.assertEqual(self.journal.pending_logs("bsc"), [])
        self.assertEqual(self.journal.pending_candidates("bsc"), [])
        self.assertEqual(self.journal.due(now=0), [])

    def test_candidate_merge_and_completion(self):
        self.journal.enqueue_candidate("base", "tx", 4, "h", transaction={"to": "x"}, trace_wallets=["a"])
        self.journal.enqueue_candidate("base", "tx", 4, "h", trace_wallets=["b"])
        candidate = self.journal.pending_candidates("base")[0]
        self.assertEqual(candidate["trace_wallets"], ["a", "b"])
        self.assertEqual(candidate["transaction"], {"to": "x"})
        self.journal.complete_candidate("base", "tx", 4, "h")
        self.assertEqual(self.journal.pending_candidates("base"), [])

    def test_candidate_block_and_cursor_commit_atomically(self):
        self.journal.advance_candidate_block(
            "base",
            [{"tx": "tx", "blockHash": "hash", "trace_wallets": ["wallet"]}],
            25,
        )
        self.assertEqual(self.journal.state("base")["last_tx_block"], 25)
        self.assertEqual(self.journal.pending_candidates("base")[0]["tx"], "tx")

    def test_candidate_insert_failure_rolls_back_cursor_and_rows(self):
        for field in ("last_tx_block", "live_tx_block"):
            with self.subTest(field=field), self.assertRaises(KeyError):
                self.journal.advance_candidate_block("base", [{"tx": "first"}, {}], 25, field)
            self.assertEqual(self.journal.state("base"), {})
            self.assertEqual(self.journal.pending_candidates("base"), [])

    def test_delivered_event_deep_reorg_persistently_halts(self):
        self.journal.enqueue({"chain": "robinhood", "wallet": "w", "ca": "c", "tx": "tx", "side": "sell"}, 40, "h")
        item = self.journal.due(now=0)[0]
        self.journal.ack(item["id"])
        snapshot = {"evm": {"robinhood": {"last_block": 50, "last_tx_block": 45,
                                         "live_log_block": 95, "live_tx_block": 96}}}
        self.journal.save_state(snapshot)
        with self.assertRaises(DeepReorgError):
            self.journal.rewind("robinhood", 30)
        self.assertTrue(self.journal.halted("robinhood"))
        self.journal.save_state(snapshot)  # stale worker cannot undo the rewind
        self.assertEqual(self.journal.due(now=0), [])
        self.journal.close()
        self.journal = Journal(self.path)
        self.assertTrue(self.journal.halted("robinhood"))
        self.assertEqual(self.journal.state("robinhood"), dict.fromkeys(snapshot["evm"]["robinhood"], 30))



    def test_header_ring_rewinds_with_reorg_cursor(self):
        for height in range(10, 14):
            self.journal.record_header(
                "base",
                {
                    "number": hex(height),
                    "hash": f"hash-{height}",
                    "parentHash": f"hash-{height - 1}",
                },
            )
        self.journal.rewind("base", 11)
        headers = self.journal.headers("base")
        self.assertEqual([item["height"] for item in headers], [10, 11])
        self.journal.record_header(
            "base",
            {"number": "0xc", "hash": "fork-12", "parentHash": "hash-11"},
        )
        self.assertEqual(self.journal.headers("base")[-1]["hash"], "fork-12")

    def test_zero_ancestor_replays_from_genesis_until_cursor_commits(self):
        self.journal.save_state(
            {"evm": {"base": {"last_block": 100, "last_tx_block": 100}}}
        )
        self.journal.rewind("base", 0)
        self.assertTrue(self.journal.state("base")["recovery"])
        self.journal.advance_cursor("base", "last_block", 1)
        self.assertNotIn("recovery", self.journal.state("base"))


    def test_failed_candidate_has_persisted_retry_deadline(self):
        self.journal.enqueue_candidate("base", "tx", 20, "hash")
        self.journal.defer_candidate("base", "tx", 20, "hash", 100)
        self.assertEqual(self.journal.pending_candidates("base", now=99), [])
        item = self.journal.pending_candidates("base", now=100)[0]
        self.assertEqual(item["attempts"], 1)

    def test_newer_candidates_precede_old_retries_when_both_are_due(self):
        self.journal.enqueue_candidate("base", "old", 10, "hash")
        self.journal.defer_candidate("base", "old", 10, "hash", 100)
        self.journal.enqueue_candidate("base", "new", 20, "hash")

        due = self.journal.pending_candidates("base", now=100)

        self.assertEqual([item["tx"] for item in due], ["new", "old"])

    def test_soft_defer_preserves_attempts_and_pending_status(self):
        self.journal.enqueue_candidate("base", "tx", 20, "hash")
        self.journal.defer_candidate(
            "base", "tx", 20, "hash", 100, increment_attempts=False
        )
        self.assertEqual(self.journal.pending_candidates("base", now=99), [])
        item = self.journal.pending_candidates("base", now=100)[0]
        self.assertEqual(item["attempts"], 0)

    def test_rewind_reprocesses_completed_candidate_on_canonical_replacement(self):
        initial = {"last_block": 10, "last_tx_block": 9, "live_log_block": 45, "live_tx_block": 44}
        self.journal.save_state({"evm": {"base": initial}})
        self.journal.enqueue_candidate("base", "tx", 44, "old-hash")
        self.journal.mark_tx("base", "tx", 44, "old-hash")
        self.journal.complete_candidate("base", "tx", 44, "old-hash")
        self.journal.rewind("base", 42)
        self.assertEqual(self.journal.state("base"), {**initial, "live_log_block": 42, "live_tx_block": 42})
        self.assertFalse(self.journal.seen("base", "tx", "old-hash"))
        self.journal.enqueue_candidate("base", "tx", 44, "old-hash")  # same tx included again
        (candidate,) = self.journal.pending_candidates("base")
        self.assertEqual(candidate["tx"], "tx")


    def test_removed_delivered_live_log_halts_and_rewinds_both_recent_lanes(self):
        initial = {"last_block": 3, "last_tx_block": 5, "live_log_block": 31, "live_tx_block": 32}
        self.journal.save_state({"evm": {"base": initial}})
        self.journal.enqueue({"chain": "base", "wallet": "w", "ca": "c", "tx": "t", "side": "buy"}, 30, "h")
        self.journal.ack(self.journal.due(now=0)[0]["id"])
        with self.assertRaises(DeepReorgError):
            self.journal.record_log("base", {"blockNumber": "0x1e", "blockHash": "h", "transactionHash": "t", "removed": True})
        self.assertTrue(self.journal.halted("base"))
        self.assertEqual(self.journal.state("base"), {**initial, "live_log_block": 29, "live_tx_block": 29})


if __name__ == "__main__":
    unittest.main()
