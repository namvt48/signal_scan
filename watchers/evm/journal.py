"""Durable, single-writer journal for EVM ingestion."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from contextlib import contextmanager


CHAINS = ("base", "bsc", "robinhood", "eth")
CURSOR_FIELDS = ("last_block", "last_tx_block", "live_log_block", "live_tx_block")


class DeepReorgError(RuntimeError):
    """A reorg invalidated an event which was already delivered."""


class Journal:
    def __init__(self, path):
        self._lock = threading.RLock()
        self._db = sqlite3.connect(path, timeout=30, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        with self._lock:
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute("PRAGMA synchronous=NORMAL")
            self._db.execute("PRAGMA busy_timeout=30000")
            self._schema()
            self._migrate_trade_provenance()

    def _schema(self):
        self._db.executescript("""
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cursors (chain TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS halts (chain TEXT PRIMARY KEY, reason TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inbox (
          id INTEGER PRIMARY KEY, chain TEXT NOT NULL, block_key TEXT NOT NULL,
          block INTEGER NOT NULL, tx TEXT NOT NULL, log_index TEXT NOT NULL,
          payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
          UNIQUE(chain, block_key, tx, log_index));
        CREATE TABLE IF NOT EXISTS processed (
          chain TEXT NOT NULL, tx TEXT NOT NULL, block INTEGER NOT NULL,
          block_hash TEXT NOT NULL, PRIMARY KEY(chain,tx,block_hash));
        CREATE TABLE IF NOT EXISTS outbox (
          id INTEGER PRIMARY KEY, chain TEXT NOT NULL, wallet TEXT NOT NULL,
          ca TEXT NOT NULL, tx TEXT NOT NULL, side TEXT NOT NULL,
          block INTEGER NOT NULL, block_hash TEXT NOT NULL, payload TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0, next_at REAL NOT NULL DEFAULT 0,
          error TEXT NOT NULL DEFAULT '', blocked INTEGER NOT NULL DEFAULT 0,
          delivered INTEGER NOT NULL DEFAULT 0,
          UNIQUE(chain,wallet,ca,tx,side,block_hash));
        CREATE TABLE IF NOT EXISTS cache (
          chain TEXT NOT NULL, tx TEXT NOT NULL, kind TEXT NOT NULL,
          value TEXT NOT NULL, block INTEGER NOT NULL,
          PRIMARY KEY(chain,tx,kind));
        CREATE TABLE IF NOT EXISTS headers (
          chain TEXT NOT NULL, height INTEGER NOT NULL, hash TEXT NOT NULL,
          parent_hash TEXT NOT NULL, PRIMARY KEY(chain,height));
        CREATE TABLE IF NOT EXISTS candidates (
          id INTEGER PRIMARY KEY, chain TEXT NOT NULL, tx TEXT NOT NULL,
          block INTEGER NOT NULL, block_hash TEXT NOT NULL, transaction_json TEXT,
          trace_wallets TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0, next_at REAL NOT NULL DEFAULT 0,
          reason TEXT NOT NULL DEFAULT '',
          provenance TEXT NOT NULL DEFAULT 'cursor',
          UNIQUE(chain,tx,block_hash));
        """)
        columns = {
            row[1] for row in self._db.execute("PRAGMA table_info(candidates)")
        }
        for name, definition in (
            ("attempts", "INTEGER NOT NULL DEFAULT 0"),
            ("next_at", "REAL NOT NULL DEFAULT 0"),
            ("reason", "TEXT NOT NULL DEFAULT ''"),
            ("provenance", "TEXT NOT NULL DEFAULT 'cursor'"),
        ):
            if name not in columns:
                self._db.execute(f"ALTER TABLE candidates ADD COLUMN {name} {definition}")
        self._db.execute(
            "CREATE INDEX IF NOT EXISTS candidates_due ON candidates(chain,status,next_at,block,id)"
        )

    def _migrate_trade_provenance(self):
        """Upgrade previously observed cursor events without resetting delivery state."""
        with self._transaction() as db:
            key = "outbox_provenance_cursor_migration"
            if db.execute("SELECT 1 FROM meta WHERE key=?", (key,)).fetchone():
                return
            for row in db.execute("SELECT id, payload FROM outbox WHERE delivered=0").fetchall():
                payload = json.loads(row["payload"])
                if not isinstance(payload, dict):
                    raise ValueError("journal outbox payload is not an object")
                if "provenance" not in payload:
                    updated = {**payload, "provenance": "cursor"}
                    db.execute("UPDATE outbox SET payload=? WHERE id=?", (self._json(updated), row["id"]))
            db.execute("INSERT INTO meta(key, value) VALUES(?, ?)", (key, "1"))

    def close(self):
        with self._lock:
            self._db.close()

    @contextmanager
    def _transaction(self):
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                yield self._db
                self._db.commit()
            except DeepReorgError:
                self._db.commit()
                raise
            except BaseException:
                self._db.rollback()
                raise

    @staticmethod
    def _json(value):
        return json.dumps(value, separators=(",", ":"), sort_keys=True)

    @staticmethod
    def _number(value):
        try:
            return int(value, 16) if isinstance(value, str) and value.startswith("0x") else int(value or 0)
        except (TypeError, ValueError):
            return 0

    @staticmethod
    def _safe_state(state):
        result = json.loads(json.dumps(state))
        evm = result.setdefault("evm", {})
        for chain, cursor in evm.items():
            if isinstance(cursor, dict):
                cursor.pop("chunk_rpc", None)
        return result

    def load_state(self, legacy):
        with self._transaction() as db:
            row = db.execute("SELECT value FROM meta WHERE key='migrated'").fetchone()
            if row is None:
                state = self._safe_state(legacy if isinstance(legacy, dict) else {})
                evm = state.setdefault("evm", {})
                for chain in CHAINS:
                    evm.setdefault(chain, {})
                for chain, cursor in evm.items():
                    if isinstance(cursor, dict):
                        db.execute("INSERT OR REPLACE INTO cursors VALUES (?,?)", (chain, self._json(cursor)))
                db.execute("INSERT INTO meta VALUES ('migrated','1')")
                db.execute("INSERT INTO meta VALUES ('state',?)", (self._json(state),))
                return state
            row = db.execute("SELECT value FROM meta WHERE key='state'").fetchone()
            state = json.loads(row[0]) if row else {"evm": {}}
            state = self._safe_state(state)
            for cursor in db.execute("SELECT chain,value FROM cursors"):
                state.setdefault("evm", {})[cursor[0]] = json.loads(cursor[1])
            return state

    def save_state(self, state):
        safe = self._safe_state(state)
        with self._transaction() as db:
            for chain, cursor in safe.get("evm", {}).items():
                if not isinstance(cursor, dict):
                    continue
                row = db.execute(
                    "SELECT value FROM cursors WHERE chain=?", (chain,)
                ).fetchone()
                existing = json.loads(row[0]) if row else {}
                merged = {**existing, **cursor}
                # A snapshot from another worker must never undo a committed
                # rewind or manufacture forward progress. Scans commit explicitly.
                for field in CURSOR_FIELDS:
                    if field in existing:
                        merged[field] = existing[field]
                if existing.get("recovery"):
                    merged["recovery"] = True
                merged.pop("chunk_rpc", None)
                safe["evm"][chain] = merged
                db.execute(
                    "INSERT OR REPLACE INTO cursors VALUES (?,?)",
                    (chain, self._json(merged)),
                )
            db.execute("INSERT OR REPLACE INTO meta VALUES ('state',?)", (self._json(safe),))

    def save_scan_options(self, chain, options):
        """Persist this chain's origins/tuning, without writing another chain's snapshot."""
        if any(key in CURSOR_FIELDS for key in options):
            raise ValueError("scan progress requires a successful range commit")
        with self._transaction() as db:
            row = db.execute("SELECT value FROM cursors WHERE chain=?", (chain,)).fetchone()
            cursor = json.loads(row[0]) if row else {}
            cursor.update(options)
            cursor.pop("chunk_rpc", None)
            db.execute("INSERT OR REPLACE INTO cursors VALUES (?,?)", (chain, self._json(cursor)))

    @staticmethod
    def _block_identity(log):
        block = Journal._number(log.get("blockNumber", log.get("block", 0)))
        block_hash = str(log.get("blockHash") or "")
        return block, block_hash or str(block)

    def _halt(self, db, chain, reason):
        db.execute("INSERT OR REPLACE INTO halts VALUES (?,?)", (chain, reason))

    def _rewind_cursors(self, db, chain, ancestor):
        row = db.execute("SELECT value FROM cursors WHERE chain=?", (chain,)).fetchone()
        if not row:
            return
        cursor = json.loads(row[0])
        for field in CURSOR_FIELDS:
            if field in cursor:
                cursor[field] = min(self._number(cursor[field]), ancestor)
        if ancestor == 0:
            cursor["recovery"] = True
        db.execute("UPDATE cursors SET value=? WHERE chain=?", (self._json(cursor), chain))

    def record_log(self, chain, log):
        block, block_key = self._block_identity(log)
        tx = str(log.get("transactionHash", log.get("tx", "")))
        index = str(log.get("logIndex", "0"))
        with self._transaction() as db:
            if log.get("removed"):
                delivered = db.execute("SELECT id FROM outbox WHERE chain=? AND tx=? AND block=? AND delivered=1", (chain, tx, block)).fetchone()
                if delivered:
                    self._halt(db, chain, "removed delivered event")
                    self._rewind_cursors(db, chain, max(0, block - 1))
                    raise DeepReorgError(f"delivered event removed on {chain}")
                db.execute("DELETE FROM candidates WHERE chain=? AND tx=? AND block=? AND status='pending'", (chain, tx, block))
                db.execute("DELETE FROM inbox WHERE chain=? AND tx=? AND block=? AND status='pending'", (chain, tx, block))
                db.execute("DELETE FROM outbox WHERE chain=? AND tx=? AND block=? AND delivered=0", (chain, tx, block))
                return
            db.execute("""INSERT INTO inbox(chain,block_key,block,tx,log_index,payload)
                VALUES(?,?,?,?,?,?) ON CONFLICT(chain,block_key,tx,log_index)
                DO UPDATE SET payload=excluded.payload,status='pending'""",
                (chain, block_key, block, tx, index, self._json(log)))

    def pending_logs(self, chain, limit=500):
        with self._lock:
            rows = self._db.execute("SELECT payload FROM inbox WHERE chain=? AND status='pending' ORDER BY block,id LIMIT ?", (chain, max(0, limit))).fetchall()
            return [json.loads(row[0]) for row in rows]

    def complete_log(self, chain, log):
        block, block_key = self._block_identity(log)
        tx = str(log.get("transactionHash", log.get("tx", "")))
        index = str(log.get("logIndex", "0"))
        with self._transaction() as db:
            db.execute("UPDATE inbox SET status='done' WHERE chain=? AND block_key=? AND tx=? AND log_index=?", (chain, block_key, tx, index))

    def seen(self, chain, tx, block_hash=""):
        with self._lock:
            return self._db.execute("SELECT 1 FROM processed WHERE chain=? AND tx=? AND block_hash=?", (chain, tx, block_hash or "")).fetchone() is not None

    def mark_tx(self, chain, tx, block, block_hash=""):
        with self._transaction() as db:
            db.execute("INSERT OR IGNORE INTO processed VALUES (?,?,?,?)", (chain, tx, self._number(block), block_hash or ""))
    def _put_candidate(self, db, chain, tx, block, block_hash, transaction, trace_wallets, provenance):
        if provenance not in ("cursor", "historical"):
            raise ValueError("invalid candidate provenance")
        identity = (chain, tx, block_hash or "")
        row = db.execute(
            "SELECT trace_wallets FROM candidates WHERE chain=? AND tx=? AND block_hash=?", identity
        ).fetchone()
        wallets = set(json.loads(row[0])) if row else set()
        wallets.update(str(wallet) for wallet in trace_wallets)
        db.execute("""INSERT INTO candidates(chain,tx,block_hash,block,transaction_json,trace_wallets,provenance)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(chain,tx,block_hash) DO UPDATE SET
            trace_wallets=excluded.trace_wallets,
            transaction_json=COALESCE(excluded.transaction_json,candidates.transaction_json)""",
            (*identity, self._number(block), self._json(transaction) if transaction is not None else None,
             self._json(sorted(wallets)), provenance))

    def enqueue_candidate(self, chain, tx_hash, block, block_hash="", transaction=None, trace_wallets=(), provenance="cursor"):
        with self._transaction() as db:
            self._put_candidate(db, chain, tx_hash, block, block_hash, transaction, trace_wallets, provenance)

    def pending_candidates(self, chain, limit=500, now=None, confirmed_through=None, oldest=False):
        current = time.time() if now is None else now
        order = "block,id" if oldest else "block DESC,id DESC"
        with self._lock:
            rows = self._db.execute(
                f"""SELECT tx,block,block_hash,transaction_json,trace_wallets,attempts,reason,provenance
                   FROM candidates WHERE chain=? AND status='pending' AND next_at<=? AND block<=?
                   ORDER BY {order} LIMIT ?""",
                (chain, current, (1 << 63) - 1 if confirmed_through is None else confirmed_through, max(0, limit)),
            ).fetchall()
        return [
            {
                "tx": row[0],
                "block": row[1],
                "blockHash": row[2],
                "transaction": json.loads(row[3]) if row[3] else None,
                "trace_wallets": json.loads(row[4]),
                "attempts": row[5],
                "reason": row[6],
                "provenance": row[7],
            }
            for row in rows
        ]

    def defer_candidate(
        self, chain, tx_hash, block, block_hash, next_at, increment_attempts=True, reason=""
    ):
        with self._transaction() as db:
            db.execute(
                """UPDATE candidates SET attempts=attempts+?,next_at=?,reason=?
                   WHERE chain=? AND tx=? AND block=? AND block_hash=? AND status='pending'""",
                (
                    int(increment_attempts),
                    float(next_at),
                    str(reason)[:160],
                    chain,
                    tx_hash,
                    self._number(block),
                    block_hash or "",
                ),
            )

    def complete_candidate(self, chain, tx_hash, block, block_hash=""):
        with self._transaction() as db:
            db.execute("UPDATE candidates SET status='done' WHERE chain=? AND tx=? AND block=? AND block_hash=?", (chain, tx_hash, self._number(block), block_hash or ""))

    def archive_candidate(self, chain, tx_hash, block, block_hash="", reason=""):
        with self._transaction() as db:
            db.execute(
                """UPDATE candidates SET status='archived', reason=?
                   WHERE chain=? AND tx=? AND block=? AND block_hash=? AND status='pending'""",
                (str(reason)[:160], chain, tx_hash, self._number(block), block_hash or ""),
            )

    def prune_chain(self, chain, confirmed_through, block_window=50_000):
        """Remove old completed cache/inbox/candidate rows far behind confirmed_through."""
        if confirmed_through is None:
            return 0
        cutoff = self._number(confirmed_through) - max(1, int(block_window))
        if cutoff <= 0:
            return 0
        with self._transaction() as db:
            deleted = 0
            deleted += db.execute(
                "DELETE FROM cache WHERE chain=? AND block<?", (chain, cutoff)
            ).rowcount
            deleted += db.execute(
                "DELETE FROM inbox WHERE chain=? AND status!='pending' AND block<?",
                (chain, cutoff),
            ).rowcount
            deleted += db.execute(
                "DELETE FROM candidates WHERE chain=? AND status IN ('done','archived') AND block<?",
                (chain, cutoff),
            ).rowcount
            return deleted

    def advance_candidate_block(self, chain, candidates, block, field="last_tx_block"):
        """Atomically persist block candidates and advance its cursor."""
        if field not in CURSOR_FIELDS:
            raise ValueError("unsupported cursor field")
        with self._transaction() as db:
            for candidate in candidates:
                self._put_candidate(
                    db, chain, str(candidate["tx"]), candidate.get("block", block),
                    candidate.get("blockHash"), candidate.get("transaction"),
                    candidate.get("trace_wallets", ()), candidate.get("provenance", "cursor"),
                )
            return self._advance(db, chain, field, block)

    def record_candidates_and_advance(self, chain, candidates, field, block):
        return self.advance_candidate_block(chain, candidates, block, field)

    def advance_cursor(self, chain, field, block):
        if field not in CURSOR_FIELDS:
            raise ValueError("unsupported cursor field")
        with self._transaction() as db:
            return self._advance(db, chain, field, block)

    def _advance(self, db, chain, field, block):
        row = db.execute("SELECT value FROM cursors WHERE chain=?", (chain,)).fetchone()
        cursor = json.loads(row[0]) if row else {}
        target = self._number(block)
        cursor[field] = max(self._number(cursor.get(field)), target)
        if field == "last_block":
            cursor.pop("recovery", None)
        for contiguous, anchor, live in (("last_block", "live_log_from", "live_log_block"),
                                         ("last_tx_block", "live_tx_from", "live_tx_block")):
            if field == contiguous and anchor in cursor and target >= cursor[anchor]:
                # Both lanes have reached this interval through real discovery.
                cursor[live] = max(self._number(cursor.get(live)), target)
        db.execute("INSERT OR REPLACE INTO cursors VALUES (?,?)", (chain, self._json(cursor)))
        return cursor

    def state(self, chain):
        with self._lock:
            row = self._db.execute("SELECT value FROM cursors WHERE chain=?", (chain,)).fetchone()
            return json.loads(row[0]) if row else {}



    def headers(self, chain, limit=256):
        with self._lock:
            rows = self._db.execute(
                "SELECT height,hash,parent_hash FROM headers WHERE chain=? ORDER BY height DESC LIMIT ?",
                (chain, max(0, limit)),
            ).fetchall()
        return [
            {"height": row[0], "hash": row[1], "parentHash": row[2]}
            for row in reversed(rows)
        ]

    def record_header(self, chain, header, limit=256):
        height = self._number(header.get("number"))
        block_hash = str(header.get("hash") or "")
        parent_hash = str(header.get("parentHash") or "")
        if not block_hash or height < 0:
            return
        with self._transaction() as db:
            db.execute(
                "INSERT OR REPLACE INTO headers VALUES (?,?,?,?)",
                (chain, height, block_hash, parent_hash),
            )
            db.execute(
                "DELETE FROM headers WHERE chain=? AND height<?",
                (chain, max(0, height - max(1, limit) + 1)),
            )
    def rewind(self, chain, block):
        ancestor = self._number(block)
        with self._transaction() as db:
            self._rewind_cursors(db, chain, ancestor)
            delivered = db.execute("SELECT id FROM outbox WHERE chain=? AND block>? AND delivered=1 LIMIT 1", (chain, ancestor)).fetchone()
            if delivered:
                self._halt(db, chain, "delivered event invalidated by reorg")
                raise DeepReorgError(f"reorg crossed delivered event on {chain}")
            db.execute("DELETE FROM candidates WHERE chain=? AND block>?", (chain, ancestor))
            db.execute("DELETE FROM inbox WHERE chain=? AND block>?", (chain, ancestor))
            db.execute("DELETE FROM outbox WHERE chain=? AND block>? AND delivered=0", (chain, ancestor))
            db.execute("DELETE FROM cache WHERE chain=? AND block>?", (chain, ancestor))
            db.execute("DELETE FROM processed WHERE chain=? AND block>?", (chain, ancestor))
            db.execute("DELETE FROM headers WHERE chain=? AND height>?", (chain, ancestor))

    def halted(self, chain):
        with self._lock:
            return self._db.execute("SELECT 1 FROM halts WHERE chain=?", (chain,)).fetchone() is not None

    def enqueue(self, trade, block, block_hash=""):
        payload = json.loads(self._json(trade))
        chain = str(payload.get("chain", ""))
        values = (chain, str(payload.get("wallet", "")), str(payload.get("ca", "")), str(payload.get("tx", "")), str(payload.get("side", "")), self._number(block), block_hash or str(payload.get("blockHash", "")), self._json(payload))
        with self._transaction() as db:
            db.execute("""INSERT OR IGNORE INTO outbox(chain,wallet,ca,tx,side,block,block_hash,payload)
                         VALUES(?,?,?,?,?,?,?,?)""", values)

    def due(self, now=None, limit=100):
        now = time.time() if now is None else now
        with self._lock:
            rows = self._db.execute("""SELECT o.id,o.payload,o.attempts FROM outbox o
                WHERE o.delivered=0 AND o.blocked=0 AND o.next_at<=?
                AND NOT EXISTS (SELECT 1 FROM halts h WHERE h.chain=o.chain)
                ORDER BY o.id LIMIT ?""", (now, max(0, limit))).fetchall()
            return [{"id": row[0], "payload": json.loads(row[1]), "attempts": row[2]} for row in rows]

    def ack(self, item_id):
        with self._transaction() as db:
            db.execute("UPDATE outbox SET delivered=1,error='' WHERE id=?", (item_id,))

    def defer(self, item_id, next_at, error, blocked=False):
        safe_error = str(error).replace("\n", " ")[:500]
        with self._transaction() as db:
            db.execute("UPDATE outbox SET attempts=attempts+1,next_at=?,error=?,blocked=? WHERE id=? AND delivered=0", (next_at, safe_error, int(blocked), item_id))

    def stats(self):
        with self._lock:
            counts = {row[0]: row[1] for row in self._db.execute("SELECT CASE WHEN delivered=1 THEN 'delivered' WHEN blocked=1 THEN 'blocked' ELSE 'pending' END,count(*) FROM outbox GROUP BY 1")}
            return {key: counts.get(key, 0) for key in ("pending", "blocked", "delivered")}

    def get_cache(self, chain, tx, kind):
        with self._lock:
            row = self._db.execute("SELECT value FROM cache WHERE chain=? AND tx=? AND kind=?", (chain, tx, kind)).fetchone()
            return json.loads(row[0]) if row else None

    def put_cache(self, chain, tx, kind, value, block):
        with self._transaction() as db:
            db.execute("INSERT OR REPLACE INTO cache VALUES (?,?,?,?,?)", (chain, tx, kind, self._json(value), self._number(block)))
