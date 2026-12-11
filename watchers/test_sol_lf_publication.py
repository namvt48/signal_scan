"""Market-owner publication, private job recovery and no-dispatch integration tests."""
import io
import json
import os
import sqlite3
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from watchers.sol_lf import worker
from watchers.sol_lf.__main__ import main
from watchers.sol_lf.settings import Settings
from watchers.sol_lf.store import Store
from watchers.sol_lf.transport import Transport

MINT = 'So11111111111111111111111111111111111111112'


def initialize_market(path):
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript('''CREATE TABLE token_state(ca TEXT, chain TEXT, genesis_bal REAL,
            sol_lf_json TEXT, price REAL, PRIMARY KEY(ca,chain));
            CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
            INSERT INTO settings VALUES ('solLfCacheReadyV1','1');''')


def sample_result(units):
    return dict(totalUnits=units, poolUnits=units, mayhemUnits=None, pending=[], coverage='partial',
                proofs=[{'sig': 'last-before-cutoff', 'slot': 28, 'vault': 'vault', 'raw': '0'}])


class PublicationTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.market, self.source, self.state = (root / name for name in ('market #1.db', 'tracked.db', 'lf.db'))
        initialize_market(self.market)
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute('CREATE TABLE tracked_cas(address TEXT, chain TEXT, status TEXT)')
            db.execute("INSERT INTO tracked_cas VALUES (?, 'sol', 'active')", (MINT,))
        self.env = {'SOL_LF_SOURCE_DB': str(self.source), 'MARKET_DB_PATH': str(self.market),
                    'SOL_LF_STATE_DB': str(self.state)}
        self.cfg = Settings.from_env(self.env)

    def market_row(self):
        with closing(sqlite3.connect(self.market)) as db:
            return db.execute("SELECT genesis_bal,sol_lf_json,price FROM token_state WHERE ca=? AND chain='sol'",
                              (MINT,)).fetchone()

    def seed_market(self, amount, price=17):
        with closing(sqlite3.connect(self.market)) as db, db:
            db.execute("INSERT INTO token_state(ca,chain,genesis_bal,price) VALUES (?,'sol',?,?)", (MINT, amount, price))

    def cli(self, cmd, env=None):
        out = io.StringIO()
        with patch.dict(os.environ, self.env if env is None else env, clear=True), redirect_stdout(out):
            code = main([cmd, MINT])
        return code, json.loads(out.getvalue())

    def test_existing_nansen_zero_stops_worker_and_is_cached_for_standalone_cli(self):
        self.seed_market(0)
        before = self.source.read_bytes()
        with closing(Store(str(self.state), market=self.market)) as store, patch.object(
                Transport, 'fetch', side_effect=AssertionError('unexpected network')):
            self.assertEqual(store.reconcile(str(self.source)), 1)
            self.assertTrue(worker.process_one(store, Transport(self.cfg)))
            self.assertIsNone(store.claim(10**10))
            self.assertEqual(store.show(MINT)['ledger'], [])
            for env in (self.env, {'SOL_LF_STATE_DB': str(self.state), 'SOL_LF_SOURCE_DB': str(self.source)}):
                code, snapshot = self.cli('calculate', env)
                self.assertEqual((code, snapshot['status'], snapshot['totalUnits']), (0, 'stored_lf', '0'))
                self.assertIsNone(snapshot['origin'])
                self.assertIsNone(snapshot['evidence'])
        self.assertEqual(self.market_row(), (0, None, 17))
        self.assertEqual(self.source.read_bytes(), before)

    def test_verified_shadow_zero_recovered_after_restart_even_if_paused(self):
        self.seed_market(None)
        with closing(Store(str(self.state))) as offline:
            offline.reconcile(str(self.source))
            lease = offline.claim(1)
            lease.state.update(cutoff=10800, origin={'time': 3600}, result=sample_result('0.000000000'))
            offline.finish(lease, 'verified_subtotal', None, None)
            with closing(sqlite3.connect(self.source)) as tracked, tracked:
                tracked.execute("UPDATE tracked_cas SET status='inactive'")
            offline.reconcile(str(self.source))
        with closing(Store(str(self.state), market=self.market)) as store, patch.object(
                Transport, 'fetch', side_effect=AssertionError('unexpected network')):
            self.assertTrue(worker.process_one(store, Transport(self.cfg)))
            self.assertFalse(worker.process_one(store, Transport(self.cfg)))
            self.assertEqual(store.show(MINT)['status'], 'paused')
            code, snapshot = self.cli('calculate')
        self.assertEqual((code, snapshot['status'], snapshot['reason'], snapshot['retryAt']),
                         (0, 'verified_subtotal', None, None))
        self.assertEqual((snapshot['evidence'], snapshot['cutoffExclusiveUTCSeconds']),
                         (sample_result('0.000000000'), 10800))
        value, proof_json, price = self.market_row()
        self.assertEqual((value, json.loads(proof_json), price), (0, snapshot, 17))

    def test_competing_writer_wins_without_losing_worker_proof_or_tagging_nansen(self):
        def measure(job, launch):
            self.seed_market(37.5)  # Commits while the final on-chain proof is in flight.
            return sample_result('0.000000000')

        with closing(Store(str(self.state), market=self.market)) as store, patch.object(
                worker.origin, 'discover', return_value={'time': 3600}), patch.object(worker.reserve, 'measure', measure):
            store.admit(MINT)
            worker.process_one(store, Transport(self.cfg))
            row = store.show(MINT)
        self.assertEqual(self.market_row(), (37.5, None, 17))
        self.assertEqual(worker.public_result(row)['totalUnits'], '37.5')
        self.assertEqual(worker.public_result(row)['source'], 'market.genesis_bal')
        self.assertEqual(row['state']['result'], sample_result('0.000000000'))

    def test_first_known_value_prevents_next_provider_debit(self):
        def discover(job):
            self.seed_market(2.5)
            return job.rpc('getBlockTime', [100])

        with closing(Store(str(self.state), market=self.market)) as store, patch.object(
                Transport, 'fetch', side_effect=AssertionError('unexpected network')), patch.object(worker.origin, 'discover', discover):
            store.admit(MINT)
            worker.process_one(store, Transport(self.cfg), MINT)
            row = store.show(MINT)
        self.assertEqual(row['ledger'], [])
        self.assertEqual((row['status'], worker.public_result(row)['totalUnits']), ('stored_lf', '2.5'))

    def test_unknown_then_numeric_partial_remains_unpublished_until_existing_value_arrives(self):
        unknown = dict(totalUnits=None, pending=['origin_only_zero'], coverage='unknown')
        partial = dict(totalUnits='0.000000003', pending=['vault:destination'], coverage='partial')
        with closing(Store(str(self.state), market=self.market)) as store, patch.object(
                worker.origin, 'discover', return_value={'time': 3600}), patch.object(
                worker.reserve, 'measure', side_effect=[unknown, partial]):
            store.admit(MINT)
            worker.process_one(store, Transport(self.cfg), MINT)
            self.assertIsNone(self.market_row())
            self.assertEqual(store.show(MINT)['status'], 'backfill')
            worker.process_one(store, Transport(self.cfg), MINT)
            self.assertEqual(store.show(MINT)['status'], 'partial_pending')
            self.assertIsNone(self.market_row())
            self.seed_market(81)
            code, snapshot = self.cli('calculate')
            self.assertEqual((code, float(snapshot['totalUnits'])), (0, 81))
            self.assertIsNone(store.claim(10**10))

    def test_unready_or_inaccessible_explicit_market_never_queries_or_creates_a_market(self):
        missing = self.state.with_name('missing.db')
        with closing(sqlite3.connect(self.market)) as db, db:
            db.execute("UPDATE settings SET value='0' WHERE key='solLfCacheReadyV1'")
        with patch.object(Transport, 'fetch', side_effect=AssertionError('unexpected network')):
            with self.assertRaisesRegex(RuntimeError, 'solLfCacheReadyV1'):
                self.cli('calculate')
            with self.assertRaises(sqlite3.OperationalError):
                self.cli('calculate', dict(self.env, SOL_LF_MARKET_DB=str(missing)))
            with self.assertRaisesRegex(ValueError, 'different files'):
                self.cli('calculate', dict(self.env, SOL_LF_MARKET_DB=str(self.state)))
        self.assertFalse(missing.exists())
