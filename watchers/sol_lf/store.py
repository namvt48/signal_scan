"""SQLite admission, leases and pre-dispatch accounting for Solana LF shadow measurements."""
from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
import time
import uuid
from collections import Counter
from collections.abc import Iterator, Sequence
from contextlib import closing, contextmanager
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path

RULE_VERSION = 'sol-lf-v1'
LEASE_SECONDS = 300
MAX_UNCHARGED_CLAIMS = 6
_BUDGETS = {'fast': {'history': 24, 'discovery': 6, 'page': 5},
            'backfill': {'history': 96, 'discovery': 18, 'page': 15}}
# SQLite application_id ('SLF1') prevents a misconfigured worker from writing
# tables or even switching journal modes on the dashboard or another database.
_APPLICATION_ID = 0x534C4631
_SCHEMA = (
    '''CREATE TABLE jobs (
        id INTEGER PRIMARY KEY, mint TEXT NOT NULL, rule_version TEXT NOT NULL,
        phase TEXT NOT NULL DEFAULT 'fast', status TEXT NOT NULL DEFAULT 'queued', reason TEXT,
        state TEXT NOT NULL DEFAULT '{}', next_at INTEGER DEFAULT 0, admitted_at INTEGER NOT NULL,
        source_status TEXT, pause_reason TEXT, token TEXT, expires INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0, uncharged_claims INTEGER NOT NULL DEFAULT 0,
        UNIQUE(mint, rule_version))''',
    '''CREATE INDEX jobs_due ON jobs(rule_version, phase, next_at)
       WHERE pause_reason IS NULL AND next_at IS NOT NULL''',
    '''CREATE TABLE debits (
        id INTEGER PRIMARY KEY, job INTEGER NOT NULL REFERENCES jobs(id),
        phase TEXT NOT NULL, at INTEGER NOT NULL, method TEXT NOT NULL, key_hash TEXT NOT NULL,
        source TEXT NOT NULL,
        history INTEGER NOT NULL, discovery INTEGER NOT NULL, page INTEGER NOT NULL)''',
    'CREATE INDEX debit_job ON debits(job)',
    'CREATE TABLE scheduler (id INTEGER PRIMARY KEY CHECK(id=1), next_phase TEXT NOT NULL)',
    "INSERT INTO scheduler VALUES (1,'fast')",
)


class BudgetExceeded(RuntimeError):
    """This dispatch was not authorized or debited under the current phase cap."""


class LeaseLost(RuntimeError):
    """The caller no longer owns this measurement; it must stop, not finish it."""


class AlreadyStored(RuntimeError):
    """An authoritative LF arrived while the worker was measuring this mint."""

    def __init__(self, snapshot: dict) -> None:
        super().__init__('lf_already_stored')
        self.snapshot = snapshot


@dataclass(frozen=True)
class Lease:
    mint: str
    phase: str
    state: dict
    counts: Counter[str]
    token: str
    attempts: int
    _job: int = field(repr=False)
    _epoch: int = field(repr=False)
    _started: float = field(repr=False)

    def _now(self) -> int:
        return self._epoch + int(time.monotonic() - self._started)


def _encode(state: dict) -> str:
    return json.dumps(state, separators=(',', ':'), allow_nan=False)


class Store:
    """One connection per serial worker. Concurrent workers fence writes in SQLite."""

    def __init__(self, path: str, *, market: Path | None = None, optional_market: bool = False) -> None:
        self._path = Path(path).expanduser().resolve()
        self._market: sqlite3.Connection | None = None
        if market is not None:
            market = market.expanduser().resolve()
            if market == self._path or (self._path.exists() and market.exists() and market.samefile(self._path)):
                raise ValueError('LF market and state must be different files')
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(self._path, timeout=10, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        try:
            if market is not None:
                self._market = self._open_market(market, optional_market)
            with self._transaction():
                app_id = self._db.execute('PRAGMA application_id').fetchone()[0]
                if app_id != _APPLICATION_ID:
                    if app_id or self._db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone():
                        raise ValueError('LF state path is not a dedicated shadow database')
                    for statement in _SCHEMA:
                        self._db.execute(statement)
                    self._db.execute(f'PRAGMA application_id={_APPLICATION_ID}')
                if not self._db.execute("SELECT 1 FROM pragma_table_info('jobs') WHERE name='accepted_json'").fetchone():
                    self._db.execute('ALTER TABLE jobs ADD COLUMN accepted_json TEXT')
                self._db.execute('''CREATE INDEX IF NOT EXISTS jobs_unpublished ON jobs(rule_version,mint)
                    WHERE status='verified_subtotal' AND accepted_json IS NULL''')
            if self._db.execute('PRAGMA journal_mode=WAL').fetchone()[0] != 'wal':
                raise RuntimeError('LF state database requires WAL')
            self._db.execute('PRAGMA synchronous=FULL')
            self._db.execute('PRAGMA foreign_keys=ON')
            self._db.execute('CREATE TEMP TABLE inventory(mint TEXT PRIMARY KEY, status TEXT NOT NULL)')
        except BaseException:
            self.close()
            raise

    def close(self) -> None:
        self._db.close()
        if self._market is not None:
            self._market.close()

    @staticmethod
    def _open_market(path: Path, optional: bool) -> sqlite3.Connection | None:
        # A standalone CLI can operate without a market. Never create one, migrate
        # its schema or silently ignore a missing column in an initialized market.
        if optional:
            if not path.exists():
                return None
            with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as probe:
                if not probe.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='token_state'").fetchone():
                    return None
        db = sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=10)
        try:
            db.execute('SELECT ca,chain,genesis_bal,sol_lf_json FROM token_state LIMIT 0')
            with db:
                db.execute('BEGIN IMMEDIATE')
                if not db.execute("SELECT 1 FROM settings WHERE key='solLfCacheReadyV1' AND value='1'").fetchone():
                    raise RuntimeError('market owner has not completed Solana LF cache restoration (solLfCacheReadyV1)')
        except BaseException:
            db.close()
            raise
        return db

    def market_result(self, mint: str) -> dict | None:
        if self._market is None:
            return None
        row = self._market.execute("""SELECT genesis_bal,sol_lf_json FROM token_state
            WHERE ca=? AND chain='sol' AND genesis_bal IS NOT NULL""", (mint,)).fetchone()
        if row is None:
            return None
        amount, snapshot = row
        if snapshot is not None:
            result = json.loads(snapshot)
            if (result['chain'] != 'sol' or result['mint'] != mint or result['status'] != 'verified_subtotal'
                    or float(result['totalUnits']) != amount):
                raise ValueError('stored Solana LF snapshot does not match the authoritative market row')
            return result
        return dict(chain='sol', mint=mint, rule=None, status='stored_lf', source='market.genesis_bal',
                    totalUnits=format(Decimal(str(amount)), 'f') if amount else '0', poolUnits=None,
                    mayhemUnits=None, coverage='unknown', pending=[], evidence=None, origin=None,
                    cutoffExclusiveUTCSeconds=None, phase=None, reason=None, retryAt=None, counts={})

    def unpublished_mint(self, mint: str | None = None) -> str | None:
        if self._market is None:
            return None
        scope = '' if mint is None else ' AND mint=?'
        args = (RULE_VERSION,) if mint is None else (RULE_VERSION, mint)
        row = self._db.execute('''SELECT mint FROM jobs WHERE rule_version=? AND status='verified_subtotal'
            AND accepted_json IS NULL''' + scope + ' LIMIT 1', args).fetchone()
        return row['mint'] if row is not None else None

    def publish(self, snapshot: dict) -> None:
        """Commit numeric display and exact proof together. Never replace the first committed LF."""
        if self._market is None:
            return
        units = snapshot['totalUnits']
        if (snapshot['status'] != 'verified_subtotal' or not isinstance(units, str) or
                not re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', units) or not math.isfinite(float(units)) or
                snapshot['evidence']['pending'] != []):
            raise ValueError('cannot publish an incomplete or nonnumeric Solana LF')
        with self._market:
            written = self._market.execute('''INSERT INTO token_state(ca,chain,genesis_bal,sol_lf_json) VALUES (?,'sol',?,?)
                ON CONFLICT(ca,chain) DO UPDATE SET genesis_bal=excluded.genesis_bal,sol_lf_json=excluded.sol_lf_json
                WHERE token_state.genesis_bal IS NULL''', (snapshot['mint'], float(units), _encode(snapshot))).rowcount
            winner = snapshot if written else self.market_result(snapshot['mint'])
        self.remember(winner)

    def remember(self, snapshot: dict) -> None:
        """Stop even a sleeping backfill, retaining its private checkpoints and debits."""
        encoded = _encode(snapshot)
        self._db.execute('''UPDATE jobs SET accepted_json=?,status=?,reason=NULL,next_at=NULL,token=NULL,expires=NULL
            WHERE mint=? AND rule_version=? AND accepted_json IS NOT ?''',
            (encoded, snapshot['status'], snapshot['mint'], RULE_VERSION, encoded))

    @contextmanager
    def _transaction(self, *, write: bool = True) -> Iterator[None]:
        with self._db:
            self._db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
            yield

    def admit(self, mint: str) -> None:
        """Explicit admission never overrides an existing pause, result or checkpoint."""
        self._db.execute('''INSERT INTO jobs(mint, rule_version, admitted_at) VALUES(?,?,?)
            ON CONFLICT(mint, rule_version) DO NOTHING''', (mint, RULE_VERSION, int(time.time())))

    def reconcile(self, source_path: str) -> int:
        """Account for every tracked SOL row, returning the number first admitted this cycle."""
        source = Path(source_path).expanduser().resolve(strict=True)
        if self._path.samefile(source):
            raise ValueError('LF source and state must be different files')
        with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as src, self._transaction():
            rows = src.execute("SELECT address,status FROM tracked_cas WHERE chain='sol'")
            self._db.execute('DELETE FROM inventory')
            self._db.executemany('INSERT INTO inventory VALUES(?,?)', rows)
            inserted = self._db.execute('''INSERT INTO jobs(mint,rule_version,admitted_at,source_status,pause_reason)
                SELECT mint,?,?,status,CASE WHEN status='inactive' THEN 'inactive' END FROM inventory WHERE true
                ON CONFLICT(mint,rule_version) DO NOTHING''', (RULE_VERSION, int(time.time()))).rowcount
            # Keep the old job status/deadline under the eligibility overlay. Invalidate
            # any in-flight token before the worker can debit another provider request.
            self._db.execute('''UPDATE jobs AS j SET source_status=i.status,
                pause_reason=CASE WHEN i.status='inactive' THEN 'inactive' END,
                token=CASE WHEN i.status!='inactive' THEN token END,
                expires=CASE WHEN i.status!='inactive' THEN expires END
                FROM inventory AS i WHERE j.mint=i.mint AND j.rule_version=?
                AND (j.source_status IS NOT i.status OR j.pause_reason='removed')''', (RULE_VERSION,))
            self._db.execute('''UPDATE jobs SET pause_reason='removed', token=NULL, expires=NULL
                WHERE rule_version=? AND source_status IS NOT NULL AND pause_reason IS NOT 'removed'
                AND NOT EXISTS (SELECT 1 FROM inventory WHERE mint=jobs.mint)''', (RULE_VERSION,))
            return inserted

    def _counts(self, job: int) -> Counter[str]:
        row = self._db.execute('''SELECT SUM(history) AS history,SUM(discovery) AS discovery,SUM(page) AS page
                                  FROM debits WHERE job=?''', (job,)).fetchone()
        return Counter({kind: row[kind] for kind in row.keys() if row[kind]})

    def claim(self, now: int, mint: str | None = None) -> Lease | None:
        """Claim the oldest due job from alternating lanes, or one named mint."""
        with self._transaction():
            # Covers repeated crashes even if finish() is never reached.
            self._db.execute('''UPDATE jobs SET next_at=NULL, token=NULL, expires=NULL,
                status=CASE WHEN status='partial_pending' OR json_extract(state,'$.result.totalUnits') IS NOT NULL
                  OR json_extract(state,'$.reserve.result.totalUnits') IS NOT NULL THEN 'partial_pending' ELSE 'blocked' END,
                reason=COALESCE(reason,'retry_limit') WHERE rule_version=? AND next_at IS NOT NULL
                AND uncharged_claims>=? AND expires<=?''', (RULE_VERSION, MAX_UNCHARGED_CLAIMS, now))
            args = {'rule': RULE_VERSION, 'now': now, 'mint': mint}
            scope = ' AND mint=:mint' if mint is not None else ''
            row = self._db.execute('''SELECT id,mint,phase,state,attempts FROM jobs WHERE rule_version=:rule
                AND pause_reason IS NULL AND next_at<=:now AND (expires IS NULL OR expires<=:now)''' + scope + '''
                ORDER BY phase!=(SELECT next_phase FROM scheduler WHERE id=1),
                CASE WHEN next_at=0 THEN admitted_at ELSE next_at END, id LIMIT 1''', args).fetchone()
            if row is None:
                return None
            token = uuid.uuid4().hex
            self._db.execute('''UPDATE jobs SET token=?,expires=?,attempts=attempts+1,
                                uncharged_claims=uncharged_claims+1 WHERE id=?''',
                             (token, now + LEASE_SECONDS, row['id']))
            if mint is None:
                following = 'backfill' if row['phase'] == 'fast' else 'fast'
                self._db.execute('UPDATE scheduler SET next_phase=? WHERE id=1', (following,))
            return Lease(row['mint'], row['phase'], json.loads(row['state']), self._counts(row['id']),
                         token, row['attempts'] + 1, row['id'], now, time.monotonic())

    def _owner(self, lease: Lease, now: int) -> sqlite3.Row:
        row = self._db.execute('''SELECT phase,uncharged_claims FROM jobs WHERE id=? AND token=?
                                  AND expires>? AND pause_reason IS NULL''', (lease._job, lease.token, now)).fetchone()
        if row is None:
            raise LeaseLost('lease_lost')
        return row

    def charge(self, lease: Lease, kinds: Sequence[str], method: str, key: str, source: str = 'wire_attempt') -> None:
        """Atomically commit the checkpoint and one request attempt BEFORE cache or transport."""
        if source not in ('wire_attempt', 'cache', 'cooldown'):
            raise ValueError('invalid debit source')
        if (not kinds or len(set(kinds)) != len(kinds) or set(kinds) - _BUDGETS['fast'].keys()
                or ('history' in kinds) == ('discovery' in kinds)):
            raise ValueError('expected one request class, optionally plus page')
        if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,63}', method):
            raise ValueError('expected method name, not endpoint')
        known = self.market_result(lease.mint)
        if known is not None:
            raise AlreadyStored(known)
        digest = key if re.fullmatch('[a-f0-9]{64}', key) else hashlib.sha256(key.encode()).hexdigest()
        with self._transaction():
            now = lease._now()
            phase = self._owner(lease, now)['phase']
            counts = self._counts(lease._job)
            if counts['history'] >= _BUDGETS[phase]['history'] or any(counts[k] >= _BUDGETS[phase][k] for k in kinds):
                raise BudgetExceeded('budget_exhausted')
            self._db.execute('''INSERT INTO debits(job,phase,at,method,key_hash,source,history,discovery,page)
                                VALUES(?,?,?,?,?,?,?,?,?)''', (lease._job, phase, now, method, digest, source,
                                'history' in kinds, 'discovery' in kinds, 'page' in kinds))
            self._db.execute('UPDATE jobs SET state=?,expires=?,uncharged_claims=0 WHERE id=?',
                             (_encode(lease.state), now + LEASE_SECONDS, lease._job))
        counts.update(kinds)
        lease.counts.clear()
        lease.counts.update(counts)

    def checkpoint(self, lease: Lease) -> None:
        """Persist cursor and corresponding evidence together; never overwrite durable debits."""
        with self._transaction():
            now = lease._now()
            self._owner(lease, now)
            self._db.execute('UPDATE jobs SET state=?,expires=? WHERE id=?',
                             (_encode(lease.state), now + LEASE_SECONDS, lease._job))

    def finish(self, lease: Lease, status: str, reason: str | None, next_at: int | None) -> None:
        """Release ownership. A null deadline is terminal; waiting for cutoff preserves the phase."""
        if status not in {'partial_pending', 'blocked', 'waiting_cutoff', 'backfill', 'verified_subtotal'}:
            raise ValueError('unknown LF outcome')
        if status in {'waiting_cutoff', 'backfill'} and next_at is None:
            raise ValueError('resumable outcome requires next_at')
        with self._transaction():
            row = self._owner(lease, lease._now())
            phase = row['phase']
            if status == 'verified_subtotal':
                next_at = None
            elif next_at is not None and (
                row['uncharged_claims'] >= MAX_UNCHARGED_CLAIMS or
                (phase == 'backfill' and (reason == 'budget_exhausted' or
                                          self._counts(lease._job)['history'] >= _BUDGETS[phase]['history']))
            ):
                next_at = None
                reason = reason or 'retry_limit'
                if status != 'partial_pending':
                    status = 'blocked'
            elif next_at is not None and status != 'waiting_cutoff':
                phase = 'backfill'
            self._db.execute('''UPDATE jobs SET state=?,status=?,reason=?,next_at=?,phase=?,token=NULL,expires=NULL
                                WHERE id=?''', (_encode(lease.state), status, reason, next_at, phase, lease._job))

    def show(self, mint: str) -> dict | None:
        """Read a consistent CLI snapshot without disclosing the active worker's fencing token."""
        with self._transaction(write=False):
            row = self._db.execute('SELECT * FROM jobs WHERE mint=? AND rule_version=?',
                                   (mint, RULE_VERSION)).fetchone()
            if row is None:
                return None
            ledger = self._db.execute('''SELECT at,phase,method,key_hash,source,history,discovery,page FROM debits
                                         WHERE job=? ORDER BY id''', (row['id'],))
            status = 'paused' if row['pause_reason'] else ('running' if row['token'] else row['status'])
            state = json.loads(row['state'])
            return dict(chain='sol', mint=mint, rule_version=RULE_VERSION, phase=row['phase'], status=status,
                        reason=row['pause_reason'] or row['reason'], work_status=row['status'], state=state,
                        result=state.get('result'), next_at=row['next_at'], attempts=row['attempts'],
                        lease_until=row['expires'], source_status=row['source_status'], admitted_at=row['admitted_at'],
                        accepted=json.loads(row['accepted_json']) if row['accepted_json'] is not None else None,
                        counts=dict(self._counts(row['id'])), ledger=[dict(entry) for entry in ledger])
