import hashlib
import json
import os
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from watchers.sol_lf.store import BudgetExceeded, LEASE_SECONDS, LeaseLost, Store


class ShadowStoreTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'shadow.db'
        self.source = Path(directory.name) / 'source #1?.db'
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute('CREATE TABLE tracked_cas (address TEXT, chain TEXT, status TEXT, UNIQUE(address,chain))')
        self.store = self.open_store()

    def open_store(self):
        store = Store(str(self.path))
        self.addCleanup(store.close)
        return store

    def source_exec(self, sql, *params):
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute(sql, params)

    def test_reconcile_counts_all_sol_preserves_pause_and_ignores_other_chains(self):
        for row in [('A', 'sol', 'active'), ('B', 'sol', 'queued'), ('C', 'sol', 'inactive'), ('D', 'eth', 'active')]:
            self.source_exec('INSERT INTO tracked_cas VALUES (?,?,?)', *row)
        before = self.source.read_bytes()
        self.store.admit('manual')
        self.assertEqual(self.store.reconcile(str(self.source)), 3)
        self.assertEqual(self.store.reconcile(str(self.source)), 0)
        self.assertEqual(self.source.read_bytes(), before)
        self.assertIsNone(self.store.show('D'))
        self.assertEqual(self.store.show('C')['status'], 'paused')
        self.assertEqual(self.store.show('C')['reason'], 'inactive')
        self.store.admit('C')
        self.assertIsNone(self.store.claim(1, 'C'))
        for mint in ['A', 'B', 'manual']:
            self.assertEqual(self.store.claim(1, mint).mint, mint)

    def test_reconcile_revokes_on_inactive_or_removal_and_resumes_checkpoint(self):
        self.source_exec("INSERT INTO tracked_cas VALUES ('A','sol','active')")
        self.store.reconcile(str(self.source))
        first = self.store.claim(1, 'A')
        first.state['cursor'] = {'before': 'sig', 'slots': [4, 7]}
        self.store.charge(first, ['history'], 'getBlock', 'request')
        other = self.open_store()
        for sql, expected in [("UPDATE tracked_cas SET status='inactive'", 'inactive'),
                              ('DELETE FROM tracked_cas', 'removed')]:
            self.source_exec(sql)
            other.reconcile(str(self.source))
            self.assertEqual(other.show('A')['reason'], expected)
            self.assertIsNone(self.store.claim(2, 'A'))
            with self.assertRaises(LeaseLost):
                self.store.charge(first, ['history'], 'getBlock', 'late')
        self.source_exec("INSERT INTO tracked_cas VALUES ('A','sol','queued')")
        self.assertEqual(other.reconcile(str(self.source)), 0)
        resumed = other.claim(3, 'A')
        self.assertEqual(resumed.state, first.state)
        self.assertEqual(resumed.counts, {'history': 1})
        self.assertNotEqual(resumed.token, first.token)
        with self.assertRaises(LeaseLost):
            self.store.finish(first, 'blocked', 'stale', None)

    def test_rejects_source_as_state_without_modifying_even_journal_mode(self):
        before = self.source.read_bytes()
        with self.assertRaises(ValueError):
            Store(str(self.source))
        self.assertEqual(self.source.read_bytes(), before)
        alias = self.path.with_name('alias.db')
        os.link(self.path, alias)
        with self.assertRaises(ValueError):
            self.store.reconcile(str(alias))

    def test_debit_survives_restart_without_advancing_uncommitted_cursor(self):
        self.store.admit('A')
        lease = self.store.claim(1)
        lease.state['before'] = 'sig-1'
        key = 'https://archive.invalid/?auth=sample-secret'
        self.store.charge(lease, ['history'], 'getTransaction', key)
        lease.state['before'] = 'uncheckpointed'
        self.store.close()
        other = self.open_store()
        self.assertIsNone(other.claim(LEASE_SECONDS))
        resumed = other.claim(LEASE_SECONDS + 1)
        self.assertNotEqual(lease.token, resumed.token)
        self.assertEqual(resumed.state['before'], 'sig-1')
        other.charge(resumed, ['history'], 'getTransaction', key)  # Retry or cache hit still costs one.
        with self.assertRaises(LeaseLost):
            other.checkpoint(lease)
        resumed.state['before'] = 'sig-2'
        other.checkpoint(resumed)
        result = other.show('A')
        self.assertEqual(result['state']['before'], 'sig-2')
        self.assertEqual(result['counts'], {'history': 2})
        self.assertEqual([e['key_hash'] for e in result['ledger']], [hashlib.sha256(key.encode()).hexdigest()] * 2)
        self.assertNotIn('sample-secret', json.dumps(result))

    def test_expiration_fences_even_without_a_replacement_and_debit_renews(self):
        self.store.admit('A')
        with patch('watchers.sol_lf.store.time.monotonic', return_value=0) as clock:
            lease = self.store.claim(10)
            clock.return_value = LEASE_SECONDS - 1
            self.store.charge(lease, ['discovery'], 'GET', 'same')
            self.assertIsNone(self.store.claim(10 + LEASE_SECONDS + 1))
            clock.return_value = 2 * LEASE_SECONDS
            with self.assertRaises(LeaseLost):
                self.store.checkpoint(lease)
            self.assertEqual(self.store.show('A')['counts'], {'discovery': 1})

    def test_unserializable_checkpoint_rolls_back_debit_and_cursor(self):
        self.store.admit('A')
        lease = self.store.claim(1)
        lease.state['cursor'] = 'first'
        self.store.checkpoint(lease)
        lease.state.update(cursor='second', invalid=object())
        with self.assertRaises(TypeError):
            self.store.charge(lease, ['history'], 'getBlock', 'request')
        row = self.store.show('A')
        self.assertEqual(row['state'], {'cursor': 'first'})
        self.assertEqual(row['ledger'], [])

    def test_fast_history_cap_closes_fast_discovery_too(self):
        self.store.admit('A')
        lease = self.store.claim(1)
        for _ in range(24):
            self.store.charge(lease, ['history'], 'getBlock', 'same')
        with self.assertRaises(BudgetExceeded):
            self.store.charge(lease, ['discovery'], 'GET', 'same')
        self.store.finish(lease, 'backfill', 'budget_exhausted', 2)
        resumed = self.store.claim(2)
        self.store.charge(resumed, ['discovery'], 'GET', 'same')
        self.assertEqual(self.store.show('A')['ledger'][-1]['phase'], 'backfill')

    def test_partial_subtotal_and_all_budgets_carry_to_backfill(self):
        self.store.admit('A')
        lease = self.store.claim(1)
        ledger_counts = lease.counts  # Job holds this reference across calls.
        for _ in range(5):
            self.store.charge(lease, ['discovery', 'page'], 'GET', 'same')
        with self.assertRaises(BudgetExceeded):
            self.store.charge(lease, ['discovery', 'page'], 'GET', 'same')
        self.assertEqual(ledger_counts, {'discovery': 5, 'page': 5})
        self.store.charge(lease, ['discovery'], 'GET', 'same')
        with self.assertRaises(BudgetExceeded):
            self.store.charge(lease, ['discovery'], 'GET', 'same')
        for _ in range(24):
            self.store.charge(lease, ['history'], 'getBlock', 'same')
        with self.assertRaises(BudgetExceeded):
            self.store.charge(lease, ['history'], 'getBlock', 'same')
        lease.state.update(origin={'cutoff': 123}, result={'subtotal_raw': '1'}, candidates=['unresolved-pool'])
        self.store.finish(lease, 'partial_pending', 'budget_exhausted', 2)
        self.store.admit('A')
        other = self.open_store()
        self.assertIsNone(other.claim(1))
        resumed = other.claim(2)
        self.assertEqual(resumed.phase, 'backfill')
        self.assertEqual(resumed.state, lease.state)
        for _ in range(10):
            other.charge(resumed, ['discovery', 'page'], 'GET', 'same')
        with self.assertRaises(BudgetExceeded):
            other.charge(resumed, ['discovery', 'page'], 'GET', 'same')
        for _ in range(2):
            other.charge(resumed, ['discovery'], 'GET', 'same')
        with self.assertRaises(BudgetExceeded):
            other.charge(resumed, ['discovery'], 'GET', 'same')
        for _ in range(72):
            other.charge(resumed, ['history'], 'getBlock', 'same')
        with self.assertRaises(BudgetExceeded):
            other.charge(resumed, ['history'], 'getBlock', 'same')
        other.finish(resumed, 'partial_pending', 'budget_exhausted', 3)
        row = other.show('A')
        self.assertEqual(row['counts'], {'history': 96, 'discovery': 18, 'page': 15})
        self.assertEqual(row['status'], 'partial_pending')
        self.assertEqual(row['result'], {'subtotal_raw': '1'})
        self.assertIsNone(row['next_at'])
        self.assertIsNone(other.claim(4))

    def test_waiting_stays_fast_and_queue_alternates_under_new_admissions(self):
        self.store.admit('launch')
        self.store.finish(self.store.claim(1), 'waiting_cutoff', None, 10)
        self.assertIsNone(self.store.claim(9))
        due = self.store.claim(10)
        self.assertEqual(due.phase, 'fast')
        self.store.finish(due, 'backfill', 'history_gap', 11)
        self.store.admit('new')
        self.assertEqual(self.store.claim(11).mint, 'launch')
        self.assertEqual(self.store.claim(11).mint, 'new')

    def test_terminal_block_and_stalled_requeues_remain_visible(self):
        self.store.admit('terminal')
        self.store.finish(self.store.claim(1), 'blocked', 'unsupported_program', None)
        self.store.admit('terminal')
        self.assertIsNone(self.store.claim(2, 'terminal'))
        self.assertEqual(self.store.show('terminal')['reason'], 'unsupported_program')
        self.store.admit('stalled')
        for now in range(1, 20):
            lease = self.store.claim(now, 'stalled')
            if lease is None:
                break
            self.store.finish(lease, 'blocked', 'history_gap', now + 1)
        self.assertIsNone(self.store.show('stalled')['next_at'])
        self.assertEqual(self.store.show('stalled')['reason'], 'history_gap')
