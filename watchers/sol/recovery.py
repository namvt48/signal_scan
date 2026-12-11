"""Bounded, restartable reconciliation of SOL wallet signature history."""

from __future__ import annotations

import threading
import time
from contextlib import nullcontext
from typing import Any

from watchers.common import config, helius_pool
from watchers.common.state import is_debounced_mode, mark_state_dirty, save_state

PAGE_SIZE = 100
MAX_PAGES_PER_WALLET = 4
MAX_SECONDS_PER_CYCLE = 20.0
_SAVE_EVERY_N_PENDING = 20

_rate_lock = threading.Lock()
_last_rpc_at = 0.0
_RPC_INTERVAL = 1.0


def _persist(st: dict[str, Any]) -> None:
    if is_debounced_mode():
        mark_state_dirty()
    else:
        save_state(st)


def initialize_tracking_window(
    st: dict[str, Any], wallets, deploy_at_ms: int, state_lock=None
) -> None:
    """Persist the server-authoritative system deployment boundary."""
    if (
        not isinstance(deploy_at_ms, int)
        or isinstance(deploy_at_ms, bool)
        or deploy_at_ms <= 0
    ):
        raise ValueError("invalid SOL tracking deployment timestamp")
    with state_lock if state_lock is not None else nullcontext():
        changed = False
        if st.get("sol_tracking_since_ms") != deploy_at_ms:
            st["sol_tracking_since_ms"] = deploy_at_ms
            changed = True
        cursors = st.setdefault("sol_recovery", {})
        for wallet in wallets:
            cursor = cursors.get(wallet)
            if cursor is None:
                cursor = {}
                cursors[wallet] = cursor
                changed = True
            legacy_head = st.get("wallets", {}).get(wallet, {}).get("head")
            if "signature" not in cursor and isinstance(legacy_head, str):
                cursor["signature"] = legacy_head
                changed = True
            if not cursor.get("signature") and "observation_start_ms" not in cursor:
                cursor["observation_start_ms"] = int(time.time() * 1000)
                changed = True
            scan = cursor.get("scan")
            if cursor.get("since_ms") != deploy_at_ms or (
                isinstance(scan, dict) and scan.get("since_ms") != deploy_at_ms
            ):
                cursor["since_ms"] = deploy_at_ms
                cursor.pop("scan", None)
                changed = True
        if changed:
            _persist(st)


def tracking_since_ms(st: dict[str, Any], wallet: str, state_lock=None) -> int:
    """Return the wallet's persisted inclusive recovery time boundary."""
    with state_lock if state_lock is not None else nullcontext():
        cursor = st.get("sol_recovery", {}).get(wallet, {})
        since = cursor.get("since_ms", st.get("sol_tracking_since_ms", 0))
        return (
            since
            if isinstance(since, int) and not isinstance(since, bool) and since > 0
            else 0
        )


def _paced_rpc(wallet: str, params: dict[str, Any], deadline: float):
    global _last_rpc_at
    with _rate_lock:
        delay = max(0.0, _last_rpc_at + _RPC_INTERVAL - time.monotonic())
        if delay:
            time.sleep(delay)
        if time.monotonic() >= deadline:
            raise TimeoutError("SOL recovery cycle budget elapsed")
        try:
            return config.rpc("getSignaturesForAddress", [wallet, params])
        finally:
            _last_rpc_at = time.monotonic()



def _paced_process_sig(process_sig, signature: str, wallet: str, st, err, deadline: float):
    """Rate-limit transaction lookups made by the recovery callback."""
    global _last_rpc_at
    with _rate_lock:
        delay = max(0.0, _last_rpc_at + _RPC_INTERVAL - time.monotonic())
        if delay:
            time.sleep(delay)
        if time.monotonic() >= deadline:
            raise TimeoutError("SOL recovery cycle budget elapsed")
    try:
        return process_sig(signature, [wallet], st, err, "cursor")
    finally:
        with _rate_lock:
            _last_rpc_at = time.monotonic()

def _cursor(st: dict[str, Any], wallet: str, state_lock=None) -> dict[str, Any]:
    with state_lock if state_lock is not None else nullcontext():
        cursors = st.setdefault("sol_recovery", {})
        state = cursors.get(wallet)
        if state is None:
            legacy = st.get("wallets", {}).get(wallet, {}).get("head")
            state = {"signature": legacy}
            cursors[wallet] = state
        return state


def _pending_sig_and_err(row: Any) -> tuple[str | None, Any]:
    if isinstance(row, str):
        return row, None
    if isinstance(row, dict):
        return row.get("signature"), row.get("err")
    return None, None


def _process_pending(
    wallet: str, st: dict[str, Any], cursor: dict[str, Any], process_sig, state_lock
) -> bool:
    scan = cursor.get("scan")
    if not isinstance(scan, dict):
        return False
    pending = scan.get("pending")
    if not isinstance(pending, list):
        raise RuntimeError("malformed SOL recovery pending queue")
    processed_since_save = 0
    while pending:
        row = pending[0]
        sig, err = _pending_sig_and_err(row)
        if not sig or err is not None:
            # Failed on-chain tx cannot produce trades; drop immediately without RPC sleep.
            with state_lock if state_lock is not None else nullcontext():
                pending.pop(0)
            processed_since_save += 1
            continue
        success = _paced_process_sig(
            process_sig,
            sig,
            wallet,
            st,
            None,
            scan["deadline"],
        )
        if success is False:
            if processed_since_save > 0:
                with state_lock if state_lock is not None else nullcontext():
                    _persist(st)
            return False
        with state_lock if state_lock is not None else nullcontext():
            pending.pop(0)
            processed_since_save += 1
            if processed_since_save >= _SAVE_EVERY_N_PENDING:
                _persist(st)
                processed_since_save = 0
    with state_lock if state_lock is not None else nullcontext():
        if scan["done"]:
            cursor["signature"] = scan["head"] or scan["anchor"]
            cursor.pop("scan", None)
        else:
            scan["before"] = scan["next_before"]
            scan.pop("next_before", None)
            scan.pop("deadline", None)
        _persist(st)
    return True


def reconcile_wallet(
    wallet: str, st: dict[str, Any], process_sig, deadline: float, state_lock=None
) -> bool:
    """Process bounded signature pages without advancing across an unscanned gap."""
    deploy_at_ms = getattr(config, "_tracking_since_ms", st.get("sol_tracking_since_ms"))
    if not isinstance(deploy_at_ms, int) or deploy_at_ms < 0:
        return False
    initialize_tracking_window(st, [wallet], deploy_at_ms, state_lock)
    cursor = _cursor(st, wallet, state_lock)
    since_ms = tracking_since_ms(st, wallet, state_lock)
    with state_lock if state_lock is not None else nullcontext():
        scan = cursor.get("scan")
        if isinstance(scan, dict) and scan.get("since_ms") != since_ms:
            cursor.pop("scan", None)
            scan = None
        scan = cursor.get("scan")
        if scan is None:
            scan = {
                "anchor": cursor.get("signature"),
                "head": None,
                "before": None,
                "pending": [],
                "done": False,
                "since_ms": since_ms,
            }
            cursor["scan"] = scan
            _persist(st)
    if scan.get("pending"):
        scan["deadline"] = deadline
        return _process_pending(wallet, st, cursor, process_sig, state_lock)

    pages: list[list[str]] = []
    page_cursor = scan.get("before")
    last_signature = page_cursor
    found = False
    for _ in range(MAX_PAGES_PER_WALLET):
        if time.monotonic() >= deadline:
            break
        params: dict[str, Any] = {"limit": PAGE_SIZE}
        if scan.get("anchor"):
            params["until"] = scan["anchor"]
        if page_cursor:
            params["before"] = page_cursor
        try:
            result = _paced_rpc(wallet, params, deadline)
        except TimeoutError:
            break
        if not isinstance(result, list):
            raise RuntimeError("malformed getSignaturesForAddress result")
        if not result:
            found = True
            break
        rows: list[str] = []
        page_head_sig: str | None = None
        page_last_sig: str | None = None
        older_than_window = False
        for row in result:
            if not isinstance(row, dict) or not isinstance(row.get("signature"), str):
                raise RuntimeError("malformed SOL signature row")
            sig = row["signature"]
            if scan.get("anchor") and sig == scan["anchor"]:
                found = True
                break
            block_time = row.get("blockTime")
            if isinstance(block_time, (int, float)) and not isinstance(block_time, bool):
                if block_time * 1000 < since_ms:
                    older_than_window = True
                    found = True
                    break
            if page_head_sig is None:
                page_head_sig = sig
            page_last_sig = sig
            if row.get("err") is None:
                rows.append(sig)
        if page_head_sig is not None and scan["head"] is None:
            scan["head"] = page_head_sig
        if page_last_sig is not None:
            last_signature = page_last_sig
        if rows:
            pages.append(rows)
        if older_than_window or found or len(result) < PAGE_SIZE:
            found = True
            break
        page_cursor = result[-1]["signature"]

    fetched = [sig for page in reversed(pages) for sig in reversed(page)]
    if not fetched and not found:
        return False
    scan["pending"] = fetched
    scan["next_before"] = last_signature
    scan["done"] = found
    scan["deadline"] = deadline
    with state_lock if state_lock is not None else nullcontext():
        _persist(st)
    return _process_pending(wallet, st, cursor, process_sig, state_lock)


def fast_gap_fill_wallets(
    wallets,
    st: dict[str, Any],
    process_sig,
    state_lock=None,
    preferred_endpoint: str | None = None,
    *,
    window_s: float = 300.0,
    limit: int = 15,
    budget_s: float = 12.0,
) -> int:
    """Quickly recover any trades missed during a brief WS shard disconnect.

    Scans only the latest ``limit`` signatures within ``window_s`` seconds for the
    reconnected shard's wallets, skipping failed txs and already-known heads.
    """
    snapshot = tuple(wallets)
    if not snapshot:
        return 0
    cutoff_s = time.time() - window_s
    deadline = time.monotonic() + budget_s
    recovered = 0
    for wallet in snapshot:
        if time.monotonic() >= deadline:
            break
        with state_lock if state_lock is not None else nullcontext():
            head = (st.get("wallets") or {}).get(wallet, {}).get("head")
        params: dict[str, Any] = {"limit": limit}
        if isinstance(head, str) and head:
            params["until"] = head
        try:
            if preferred_endpoint:
                try:
                    rows = config.rpc("getSignaturesForAddress", [wallet, params], preferred_endpoint=preferred_endpoint)
                except TypeError:
                    rows = config.rpc("getSignaturesForAddress", [wallet, params])
            else:
                rows = config.rpc("getSignaturesForAddress", [wallet, params])
        except Exception:
            continue
        if not isinstance(rows, list) or not rows:
            continue
        recent_sigs: list[str] = []
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("signature"), str):
                continue
            if row.get("err") is not None:
                continue
            bt = row.get("blockTime")
            if isinstance(bt, (int, float)) and not isinstance(bt, bool) and bt < cutoff_s:
                break
            recent_sigs.append(row["signature"])
        for sig in reversed(recent_sigs):
            if time.monotonic() >= deadline:
                break
            try:
                ok = process_sig(sig, [wallet], st, None, "live", preferred_endpoint)
            except TypeError:
                ok = process_sig(sig, [wallet], st, None, "live")
            if ok:
                recovered += 1
    return recovered


def reconcile_cycle(wallets, st: dict[str, Any], process_sig, state_lock=None) -> None:
    """Reconcile bounded wallet work in a persisted rotating order."""
    snapshot = tuple(wallets)
    if not snapshot:
        return
    cycle_budget = (
        min(5.0, MAX_SECONDS_PER_CYCLE)
        if helius_pool.should_throttle_backfill(config.RPCS, len(snapshot))
        else MAX_SECONDS_PER_CYCLE
    )
    deadline = time.monotonic() + cycle_budget
    with state_lock if state_lock is not None else nullcontext():
        recovery_state = st.setdefault("sol_recovery", {})
        start = int(recovery_state.get("_next_wallet_index", 0)) % len(snapshot)
    for offset in range(len(snapshot)):
        if time.monotonic() >= deadline:
            break
        index = (start + offset) % len(snapshot)
        wallet = snapshot[index]
        try:
            reconcile_wallet(wallet, st, process_sig, deadline, state_lock)
        except Exception as exc:
            print(f"  ! SOL recovery {wallet[:8]}: {type(exc).__name__}: {str(exc)[:100]}")
        with state_lock if state_lock is not None else nullcontext():
            recovery_state["_next_wallet_index"] = (index + 1) % len(snapshot)
            _persist(st)
