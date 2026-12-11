"""Feed Solana: `run_ws_feed` (logsSubscribe{mentions}, 1 connection/key, shard
theo ví) và `run_block_feed` (getBlock tuần tự, forward-only) → `_handle_tx`
là emit path duy nhất.

Tách từ scripts/wallet_watch.py (T7) — dời nguyên văn.
"""

import json
import os
import random
import sys
import threading
import time
import math
from typing import Any, Iterator

from watchers.common import config, helius_pool
from watchers.common.config import RPC_DEFAULTS, RpcCreditProbe, load_config_from_api
from watchers.common.emit import fmt, jl_write, watch_trade_event
from watchers.common.price import _warm_prices
from watchers.common.state import (
    _beat,
    flush_state_if_dirty,
    is_debounced_mode,
    mark_state_dirty,
    save_state,
    set_debounced_mode,
)
from watchers.sol.classify import TIER_A, TIER_B, _keys, _target_event, detect_events
from watchers.sol.recovery import fast_gap_fill_wallets, initialize_tracking_window, reconcile_cycle
_PROCESS_LOCK = threading.RLock()
_LIVE_WORKERS = max(1, int(os.environ.get("SOL_WS_WORKERS", "6")))
_LIVE_GETTX_RETRIES = max(0, int(os.environ.get("SOL_LIVE_GETTX_RETRIES", "2")))
_STATE_FLUSH_INTERVAL_S = max(1.0, float(os.environ.get("SOL_STATE_FLUSH_S", "30.0")))



_MAJOR_MINTS = TIER_A | TIER_B

# (sig, wallet, mint, side, step) đã emit — cùng tx có thể tới 2 lần (ws + poll,
# hoặc 2 run khi watermark lùi); ponytail: set không cap trong 1 run, LRU nếu chật.
_emitted: set[tuple[str, str, str | None, str | None, int | None]] = set()


def _handle_tx(tx, sig, wallets, st, provenance="live") -> bool:
    """Classify and deliver one transaction; False keeps its source cursor open.

    Network I/O (config refresh, batch price warming, API delivery) runs OUTSIDE
    ``_PROCESS_LOCK`` so concurrent live workers and background recovery never block
    each other. Only short in-memory state/dedup updates acquire ``_PROCESS_LOCK``.
    """
    if config._cfg_next and time.time() >= config._cfg_next:
        load_config_from_api(wallets)
    cutoff = config._tracking_since_ms
    block_time = tx.get("blockTime")
    if not isinstance(cutoff, int) or isinstance(cutoff, bool) or cutoff <= 0:
        return False
    if (
        not isinstance(block_time, (int, float))
        or isinstance(block_time, bool)
        or not math.isfinite(block_time)
        or block_time <= 0
    ):
        return False
    event_ts_ms = int(block_time * 1000)
    if event_ts_ms < cutoff:
        return True
    meta = tx.get("meta") or {}
    keys = set(_keys(tx["transaction"]["message"], meta))
    keys |= {
        balance["owner"]
        for balance in (meta.get("preTokenBalances") or [])
        + (meta.get("postTokenBalances") or [])
        if balance.get("owner")
    }
    hits = [wallet for wallet in wallets if wallet in keys]
    if not hits:
        return True
    _warm_prices(tx, hits)
    complete = True
    for wallet in hits:
        with _PROCESS_LOCK:
            observation_start = st.get("sol_recovery", {}).get(wallet, {}).get("observation_start_ms")
        event_provenance = provenance
        if isinstance(observation_start, int) and event_ts_ms < observation_start:
            event_provenance = "historical"
        events = detect_events(tx, wallet)
        with _PROCESS_LOCK:
            fresh = []
            for event in events:
                event["ts_epoch_ms"] = event_ts_ms
                event["provenance"] = event_provenance
                key = (sig, wallet, event.get("mint"), event.get("side"), event.get("step"))
                if key not in _emitted:
                    fresh.append(event)
        route_events = [event for event in fresh if event.get("type") == "SWAP"]
        hops = [
            event
            for event in route_events
            if event.get("side") == "SELL"
            or (event.get("side") == "BUY" and (event.get("qty_net") or 0) > 0)
        ]
        delivered = True
        for event in _aggregate_watch_hops(route_events):
            if watch_trade_event(event, tx.get("blockTime")) is False:
                delivered = False
        if fresh and not hops:
            event = _target_event(tx, wallet, events)
            if event is not None:
                event["provenance"] = event_provenance
                event["ts_epoch_ms"] = event_ts_ms
                if watch_trade_event(event, tx.get("blockTime")) is False:
                    delivered = False
        if not delivered:
            complete = False
            continue
        with _PROCESS_LOCK:
            st["wallets"].setdefault(wallet, {})["head"] = sig
            for event in fresh:
                key = (sig, wallet, event.get("mint"), event.get("side"), event.get("step"))
                _emitted.add(key)
                event.pop("_route_index", None)
                jl_write(event)
    return complete

def _intermediate_route_hops(events: list[dict[str, Any]]) -> set[int]:
    """Return BUY hops that feed another swap and lead to a terminal BUY mint."""
    routes: dict[tuple[str, str, int], dict[str, set[str]]] = {}
    buys: dict[tuple[str, str, int], list[dict[str, Any]]] = {}
    for event in events:
        if event.get("type") != "SWAP" or not isinstance(event.get("_route_index"), int):
            continue
        key = (event["wallet"], event["sig"], event["_route_index"])
        graph = routes.setdefault(key, {})
        mint, quote = event.get("mint"), event.get("quote_mint")
        if not mint or not quote:
            continue
        if event.get("side") == "BUY":
            buys.setdefault(key, []).append(event)
            graph.setdefault(mint, set())
            if quote not in _MAJOR_MINTS:
                graph.setdefault(quote, set()).add(mint)
        elif event.get("side") == "SELL":
            graph.setdefault(mint, set())
            if quote not in _MAJOR_MINTS:
                graph.setdefault(mint, set()).add(quote)

    intermediate: set[int] = set()
    for key, graph in routes.items():
        terminals = {
            event["mint"]
            for event in buys.get(key, [])
            if event.get("mint") in graph and not graph[event["mint"]]
        }
        if not terminals:
            continue
        reaches_terminal = set(terminals)
        changed = True
        while changed:
            changed = False
            for mint, outputs in graph.items():
                if mint not in reaches_terminal and outputs & reaches_terminal:
                    reaches_terminal.add(mint)
                    changed = True
        intermediate.update(
            id(event)
            for event in buys.get(key, [])
            if event.get("mint") not in _MAJOR_MINTS
            and event.get("mint") in reaches_terminal
            and graph.get(event.get("mint"))
        )
    return intermediate


def _aggregate_watch_hops(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One row per (wallet, tx, CA, side), carrying closed-route buy cost."""
    route_costs = _route_costs(events)
    intermediate_hops = _intermediate_route_hops(events)
    base_deltas: dict[tuple[str, str, str], float] = {}
    base_seen: set[tuple[str, str, str]] = set()
    base_unknown: set[tuple[str, str, str]] = set()
    quote_seen: set[tuple[str, str, str]] = set()
    quote_nonzero: set[tuple[str, str, str]] = set()
    quote_unknown: set[tuple[str, str, str]] = set()
    for event in events:
        if event.get("type") != "SWAP":
            continue
        base_key = (event["wallet"], event["sig"], event.get("mint"))
        if base_key[2] and "qty_net" in event:
            delta = event["qty_net"]
            if delta is None:
                base_seen.add(base_key)
            elif isinstance(delta, (int, float)) and not isinstance(delta, bool):
                base_seen.add(base_key)
                base_deltas[base_key] = base_deltas.get(base_key, 0.0) + delta
            else:
                base_unknown.add(base_key)
        quote_key = (event["wallet"], event["sig"], event.get("quote_mint"))
        if quote_key[2] and "quote_qty_net" in event:
            delta = event["quote_qty_net"]
            if isinstance(delta, (int, float)) and not isinstance(delta, bool):
                quote_seen.add(quote_key)
                if abs(delta) > 1e-9:
                    quote_nonzero.add(quote_key)
            else:
                quote_unknown.add(quote_key)
    zero_net_sells: set[tuple[str, str, str]] = set()
    for hop in events:
        if hop.get("side") != "SELL":
            continue
        delta_key = (hop["wallet"], hop["sig"], hop["mint"])
        base_zero = (
            delta_key in base_seen
            and delta_key not in base_unknown
            and abs(base_deltas.get(delta_key, 0.0)) <= 1e-9
        )
        quote_zero = (
            delta_key in quote_seen
            and delta_key not in quote_unknown
            and delta_key not in quote_nonzero
        )
        base_nonzero = abs(base_deltas.get(delta_key, 0.0)) > 1e-9
        if (base_zero or quote_zero) and not base_nonzero and delta_key not in quote_nonzero:
            zero_net_sells.add(delta_key)
    sell_mints = {
        (event["wallet"], event["sig"], event.get("mint"))
        for event in events
        if event.get("type") == "SWAP" and event.get("side") == "SELL"
    }
    grouped: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    for hop in events:
        side = hop.get("side")
        if id(hop) in intermediate_hops:
            continue
        if side == "SELL" and (hop["wallet"], hop["sig"], hop["mint"]) in zero_net_sells:
            continue
        if hop.get("type") != "SWAP" or side not in ("BUY", "SELL"):
            continue
        if side == "BUY":
            delta = hop.get("qty_net")
            if not isinstance(delta, (int, float)) or isinstance(delta, bool):
                continue
            if delta <= 0 and (hop["wallet"], hop["sig"], hop["mint"]) not in sell_mints:
                continue
        key = (hop["wallet"], hop["sig"], hop["mint"], side)
        trade = grouped.get(key)
        if trade is None:
            trade = {
                **hop,
                "qty": 0.0,
                "quote_usd": 0.0,
                "_net_qty": 0.0,
                "_quote_usd_unknown": False,
            }
            trade.pop("quote_qty", None)
            trade.pop("unit_price", None)
            grouped[key] = trade
        if side == "BUY":
            trade["_net_qty"] += hop.get("qty_net") or 0.0
        trade["qty"] += hop.get("qty") or 0.0
        hop_usd = hop.get("quote_usd")
        if (
            isinstance(hop_usd, (int, float))
            and not isinstance(hop_usd, bool)
            and math.isfinite(hop_usd)
            and hop_usd > 0
        ):
            trade["quote_usd"] += hop_usd
        else:
            trade["_quote_usd_unknown"] = True
        if hop.get("valuation_source"):
            if trade.get("valuation_source") == "cache" or hop["valuation_source"] == "cache":
                trade["valuation_source"] = "cache"
            else:
                trade["valuation_source"] = "route"
            times = [value for value in (trade.get("price_at"), hop.get("price_at")) if value]
            trade["price_at"] = min(times) if times else None
    # A final token can arrive as the quote side of a SELL without any base-side
    # BUY event. Its owner net delta is the exact token quantity for that row.
    for hop in events:
        if hop.get("type") != "SWAP" or hop.get("side") != "SELL":
            continue
        mint = hop.get("quote_mint")
        qty_net = hop.get("quote_qty_net")
        if (
            not mint
            or mint in _MAJOR_MINTS
            or not isinstance(qty_net, (int, float))
            or qty_net <= 0
        ):
            continue
        key = (hop["wallet"], hop["sig"], mint, "BUY")
        if key in grouped:
            continue
        grouped[key] = {
            **hop,
            "mint": mint,
            "sym": hop.get("quote_sym"),
            "side": "BUY",
            "qty": qty_net,
            "qty_net": qty_net,
            "_net_qty": 0.0,
            "quote_mint": hop.get("mint"),
            "quote_sym": hop.get("sym"),
            "quote_qty": hop.get("qty"),
            "quote_usd": route_costs.get(mint, hop.get("quote_usd")),
            "amount_basis": "route_cost",
            "valuation_source": (
                hop.get("valuation_source")
                if hop.get("valuation_source") == "cache"
                else "route" if mint in route_costs else hop.get("valuation_source")
            ),
            "price_at": (
                hop.get("price_at")
                if hop.get("valuation_source") == "cache"
                else hop.get("ts_epoch_ms")
            ),
            "_quote_usd_unknown": not (
                isinstance(hop.get("quote_usd"), (int, float))
                and not isinstance(hop.get("quote_usd"), bool)
                and math.isfinite(hop["quote_usd"])
                and hop["quote_usd"] > 0
            ),
        }
    for trade in grouped.values():
        if trade["side"] == "BUY":
            if trade["_net_qty"] > 0:
                trade["qty"] = trade["_net_qty"]
            if trade["mint"] in route_costs:
                trade["quote_usd"] = route_costs[trade["mint"]]
                if trade.get("valuation_source") != "cache":
                    trade["valuation_source"] = "route"
                    trade["price_at"] = trade.get("ts_epoch_ms")
            elif trade["_quote_usd_unknown"]:
                trade["quote_usd"] = None
        elif trade["_quote_usd_unknown"]:
            trade["quote_usd"] = None
        trade["usd_pending"] = not (
            isinstance(trade.get("quote_usd"), (int, float))
            and not isinstance(trade.get("quote_usd"), bool)
            and math.isfinite(trade["quote_usd"])
            and trade["quote_usd"] > 0
        )
        trade.pop("_net_qty", None)
        trade.pop("_quote_usd_unknown", None)
        trade.pop("_route_index", None)
    return list(grouped.values())


def _route_add(
    inventory: dict[str, tuple[float, float | None]],
    mint: str,
    qty: float,
    cost_usd: float | None,
) -> None:
    if qty <= 0:
        return
    old_qty, old_cost = inventory.get(mint, (0.0, 0.0))
    cost = None if old_cost is None or cost_usd is None else old_cost + cost_usd
    inventory[mint] = (old_qty + qty, cost)


def _route_take(
    inventory: dict[str, tuple[float, float | None]], mint: str, qty: float
) -> tuple[float, float | None]:
    held, cost = inventory.get(mint, (0.0, None))
    taken = min(max(qty, 0.0), held)
    if taken <= 0:
        return 0.0, 0.0
    used_cost = cost * taken / held if cost is not None else None
    remaining = held - taken
    if remaining <= 1e-9:
        inventory.pop(mint, None)
    else:
        inventory[mint] = (
            remaining,
            cost - used_cost if cost is not None and used_cost is not None else None,
        )
    return taken, used_cost


def _route_costs(events: list[dict[str, Any]]) -> dict[str, float]:
    """Return gross acquisition costs only when every contributing leg is valued."""
    inventory: dict[str, tuple[float, float | None]] = {}
    buy_costs: dict[str, float] = {}
    unknown_costs: set[str] = set()
    ordered = sorted(events, key=lambda e: e.get("step") or 0)
    for event in ordered:
        if event.get("type") != "SWAP":
            continue
        mint = event.get("mint")
        quote_mint = event.get("quote_mint")
        qty = float(event.get("qty") or 0.0)
        quote_qty = float(event.get("quote_qty") or 0.0)
        usd = event.get("quote_usd")
        usd = (
            float(usd)
            if isinstance(usd, (int, float))
            and not isinstance(usd, bool)
            and math.isfinite(usd)
            and usd > 0
            else None
        )
        if not mint or not quote_mint or qty <= 0:
            continue
        if event.get("side") == "BUY":
            used, used_cost = _route_take(inventory, quote_mint, quote_qty)
            unpriced_qty = max(0.0, quote_qty - used)
            if used_cost is not None and unpriced_qty <= 1e-9:
                cost = used_cost
            elif used_cost is not None and usd is not None and quote_qty > 0:
                cost = used_cost + usd * unpriced_qty / quote_qty
            elif used_cost is not None:
                cost = None
            else:
                cost = usd
            if cost is None:
                unknown_costs.add(mint)
            if cost is not None:
                buy_costs[mint] = buy_costs.get(mint, 0.0) + cost
            _route_add(inventory, mint, qty, cost)
        elif event.get("side") == "SELL":
            sold, sold_cost = _route_take(inventory, mint, qty)
            if sold_cost is not None and sold >= qty - 1e-9:
                cost = sold_cost
            elif sold_cost is not None and usd is not None:
                cost = sold_cost + usd * max(0.0, qty - sold) / qty
            elif sold_cost is not None:
                cost = None
            else:
                cost = usd
            if cost is not None:
                buy_costs[quote_mint] = buy_costs.get(quote_mint, 0.0) + cost
                unknown_costs.discard(quote_mint)
            else:
                unknown_costs.add(quote_mint)
            _route_add(inventory, quote_mint, quote_qty, cost)
    return {mint: cost for mint, cost in buy_costs.items() if mint not in unknown_costs}


# T7 §5.8: tham số getBlock cố định của block feed (hoist ra module để
# run_block_feed < 50 dòng). maxSupportedTransactionVersion: đo 2026-09-15 trên
# publicnode — ver 0 ⇒ 20/20 slot chết -32015 "Transaction version (1) is not
# supported" (mainnet đã có tx version-1); ver 1 ⇒ block thật ~10-14MB/slot.
_BLOCK_PARAMS = {
    "encoding": "jsonParsed",
    "transactionDetails": "full",
    "maxSupportedTransactionVersion": 1,
    "rewards": False,
    "commitment": "confirmed",
}

# --once: trần số slot không dùng được (skip/None/malformed) liên tiếp trước khi
# save + return — --once KHÔNG được thành vòng quét vô hạn.
_ONCE_MAX_SLOTS = 5

# lossless: lỗi getBlock được PHÂN LOẠI. Chỉ slot 'skipped' THẬT mới bỏ; lỗi tạm
# thời ⇒ retry ĐÚNG slot đó (skip-mọi-lỗi là nguồn mất data cũ); hết
# _BLOCK_RETRY_MAX lần vẫn lỗi ⇒ log rõ + tiến 1 slot (mất ≤1 slot, không âm thầm).
_BLOCK_RETRY_MAX = 30
_RETRY_BASE_S = 1.0
_RETRY_CAP_S = 30.0
_LAG_WARN = 50  # chỉ để in cảnh báo; KHÔNG bao giờ nhảy slot vì lag


def _block_err_kind(msg: str) -> str:
    """Phân loại message lỗi getBlock: 'skip' = slot thật sự bị bỏ (result null
    hoặc -32004 'skipped'/'missing due to ledger jump'); còn lại = 'retry' (tạm
    thời, hoặc block chưa lan tới node). rpc() chỉ giữ text, không giữ code."""
    m = msg.lower()
    if "skipped" in m or "missing due to" in m or "missing from ledger" in m:
        return "skip"
    return "retry"


def _block_txs(blk, slot) -> Iterator[dict[str, Any]]:
    """Block entry → tx dict dạng getTransaction (không fetch lần 2, §T7)."""
    for en in blk.get("transactions") or []:
        yield {
            "slot": slot,
            "blockTime": blk.get("blockTime"),
            "transaction": en["transaction"],
            "meta": en.get("meta"),
            "version": en.get("version"),
        }


def run_block_feed(wallets, st, opts) -> None:
    """Block-scan TUẦN TỰ, không mất data.

    - Đi liên tục slot+1; lag chỉ là CẢNH BÁO (catch-up tuần tự), KHÔNG nhảy.
    - Lỗi tạm thời ⇒ retry ĐÚNG slot (backoff); chỉ slot 'skipped' thật mới bỏ.
    - block_slot = slot cuối đã xong ⇒ restart chỉ reprocess (downstream
      idempotent), không mất block.
    - Tx chỉ lấy từ getBlock của slot hiện tại — KHÔNG crawl sig lịch sử của ví.
    --once: xử lý 1 block rồi thoát (test)."""
    cur = int(config.rpc("getSlot", [{"commitment": "confirmed"}]))
    b = st.get("block_slot")
    slot = b + 1 if b is not None else cur
    prev_slot = st.get("prev_block_slot")
    print(
        f"# feed=block: resume slot {slot} | head {cur} | gap {max(0, cur - slot)}",
        flush=True,
    )
    attempts = 0
    unused = 0
    last_warn = 0.0
    _beat()
    while True:
        cur = int(config.rpc("getSlot", [{"commitment": "confirmed"}]))
        if cur - slot > _LAG_WARN and time.monotonic() - last_warn > 30:
            print(
                f"# lag {cur - slot} slot (đang ở {slot} < head {cur}) — catch-up tuần tự",
                flush=True,
            )
            last_warn = time.monotonic()
        if slot > cur:
            if opts["once"]:
                save_state(st)
                return
            time.sleep(opts["sleep"])
            _beat()
            continue
        blk = None
        try:
            r = config.rpc("getBlock", [slot, _BLOCK_PARAMS])
        except RuntimeError as err:
            kind = _block_err_kind(str(err))
            if kind != "skip":
                print(f"# retry slot {slot} (lần {attempts + 1}): {err}", flush=True)
        else:
            if isinstance(r, dict) and isinstance(r.get("transactions"), list):
                blk = r
                kind = "ok"
            else:
                kind = "retry"  # null/malformed result is not evidence a slot was skipped
        if isinstance(blk, dict):
            block_complete = True
            for tx in _block_txs(blk, slot):
                try:
                    handled = _handle_tx(tx, tx["transaction"]["signatures"][0], wallets, st, "cursor")
                except Exception as err:
                    print(f"  ! process slot {slot}: {type(err).__name__}: {str(err)[:80]}", file=sys.stderr)
                    handled = False
                if handled is False:
                    block_complete = False
                    break
            if not block_complete:
                blk = None
                kind = "retry"
                print(f"# retry slot {slot}: transaction delivery incomplete", flush=True)
        if isinstance(blk, dict):
            ps = blk.get("parentSlot")
            if prev_slot is not None and isinstance(ps, int) and ps < prev_slot:
                print(
                    f"# WARN slot {slot}: parentSlot {ps} < prev {prev_slot} (reorg?)",
                    flush=True,
                )
            st["block_slot"] = slot
            st["prev_block_slot"] = prev_slot = slot
            save_state(st)  # lưu MỖI block ⇒ restart resume chính xác
            _beat()
            slot += 1
            attempts = 0
            if opts["once"]:
                return
            continue
        if kind == "skip":  # only explicit ledger-skip RPC errors are safe to advance
            st["block_slot"] = slot
            slot += 1
            attempts = 0
            unused += 1
        else:
            attempts += 1
            if opts["once"] and attempts >= _BLOCK_RETRY_MAX:
                raise RuntimeError(f"getBlock slot {slot} failed after {attempts} retries; cursor unchanged")
            delay = min(_RETRY_CAP_S, _RETRY_BASE_S * 2 ** min(attempts - 1, 10))
            time.sleep(delay)
            _beat()
            continue
        if opts["once"] and unused >= _ONCE_MAX_SLOTS:
            save_state(st)
            return


def _wss(url: str) -> str:
    """Endpoint websocket suy từ endpoint HTTP tương ứng."""
    return url.replace("https://", "wss://").replace("http://", "ws://")


_B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def _valid_pubkey(addr) -> bool:
    """base58 (bảng chữ Bitcoin) giải mã đúng 32 byte. Không checksum (sol key
    không có) — chỉ để loại rác non-base58: Helius `mentions` từ chối CẢ shard
    khi có 1 địa chỉ sai ⇒ 1 ví rác giết 33 ví (đo 2026-10-02: shard 5 chết vì
    'Kaduna'/'SerBeetle')."""
    if not 32 <= len(addr) <= 44:
        return False
    n = 0
    for c in addr:
        i = _B58.find(c)
        if i < 0:
            return False
        n = n * 58 + i
    lead = len(addr) - len(addr.lstrip("1"))
    return lead + (n.bit_length() + 7) // 8 == 32


# Helius free cap số subscription MỖI KEY: dồn 198 sub (1 logsSubscribe/ví) vào 1
# connection/1 key ⇒ `1013 Rate limit reached: Too many subscriptions`, mỗi
# reconnect lại đẩy đủ 198 sub ⇒ hố không nhận event (đo 09-24: mất 3 tx). Chia
# mỗi key 1 connection ⇒ ~33 sub/key, dưới cap.
def _ws_shards(items, n):
    """Chia vòng tròn `items` ra n shard rời nhau, phủ hết, lệch ≤1 phần tử."""
    n = max(1, min(n, len(items) or 1))
    return [items[i::n] for i in range(n)]


def _next_ws_key(endpoints: list[str], start: int) -> tuple[int, float, RpcCreditProbe | None]:
    """Reserve the first eligible key; wait only when every key is cooling or under probe."""
    soonest, wait = start, float("inf")
    for offset in range(len(endpoints)):
        index = (start + offset) % len(endpoints)
        remaining, probe = config.rpc_credit_slot(endpoints[index])
        if remaining == 0:
            return index, 0.0, probe
        if remaining < wait:
            soonest, wait = index, remaining
    return soonest, wait, None


def _fetch_transaction(sig: str, preferred_endpoint: str | None = None):
    params = [
        sig,
        {
            "encoding": "jsonParsed",
            "maxSupportedTransactionVersion": 1,
            "commitment": "confirmed",
        },
    ]
    if preferred_endpoint is not None:
        try:
            return config.rpc("getTransaction", params, preferred_endpoint=preferred_endpoint)
        except TypeError:
            # Backwards compatibility for test doubles that accept only (method, params)
            return config.rpc("getTransaction", params)
    return config.rpc("getTransaction", params)


def process_sig(sig, wallets, st, err=None, provenance="live", preferred_endpoint=None) -> bool:
    """Fetch and deliver one transaction; False leaves the recovery cursor unchanged."""
    if err is not None:
        return True
    tx = None
    max_attempts = (1 + _LIVE_GETTX_RETRIES) if provenance == "live" else 1
    for attempt in range(max_attempts):
        ep = preferred_endpoint if attempt == 0 else None
        try:
            tx = _fetch_transaction(sig, preferred_endpoint=ep)
        except Exception as exc:
            print(f"  ! {sig[:12]}… getTransaction: {exc}", file=sys.stderr)
            return False
        if tx:
            break
        if attempt + 1 < max_attempts:
            time.sleep(0.25 * (attempt + 1))
    if not tx:
        return False
    try:
        handled = _handle_tx(tx, sig, list(wallets), st, provenance)
        if handled is False:
            return False
        if is_debounced_mode():
            mark_state_dirty()
        else:
            with _PROCESS_LOCK:
                save_state(st)
    except Exception as exc:
        print(f"  ! {sig[:12]}… process: {type(exc).__name__}: {str(exc)[:80]}", file=sys.stderr)
        return False
    return True


def _reconcile_step(wallets, st) -> None:
    cutoff = config._tracking_since_ms
    if not (isinstance(cutoff, int) and not isinstance(cutoff, bool) and cutoff > 0):
        return
    initialize_tracking_window(st, tuple(wallets), cutoff, _PROCESS_LOCK)
    reconcile_cycle(tuple(wallets), st, process_sig, _PROCESS_LOCK)


async def _reconcile_loop(wallets, st, interval=30.0):
    """Run bounded history reconciliation without blocking the websocket loop."""
    import asyncio

    interval = max(1.0, float(interval))
    while True:
        try:
            cutoff = config._tracking_since_ms
            if isinstance(cutoff, int) and not isinstance(cutoff, bool) and cutoff > 0:
                await asyncio.to_thread(_reconcile_step, tuple(wallets), st)
        except Exception as exc:
            print(
                f"  ! SOL recovery: {type(exc).__name__}: {str(exc)[:100]}",
                file=sys.stderr,
            )
        await asyncio.sleep(interval)


def run_ws_feed(wallets, st) -> None:
    """Maintain subscriptions for the latest authoritative SOL wallet list."""
    import asyncio

    try:
        import websockets
    except ImportError:
        sys.exit("feed=ws cần:  pip install websockets   (hoặc --feed block)")

    wallets[:] = [w for w in wallets if _valid_pubkey(w)]
    helius_pool.reload_endpoints(force=True)

    interval = max(1.0, float(getattr(config, "_SOL_RECONCILE_INTERVAL_S", 30.0)))

    async def _beat_loop():
        while True:
            _beat()
            await asyncio.sleep(30)

    async def _state_flush_loop():
        while True:
            await asyncio.sleep(_STATE_FLUSH_INTERVAL_S)
            try:
                await asyncio.to_thread(
                    flush_state_if_dirty,
                    st,
                    _PROCESS_LOCK,
                    min_interval_s=_STATE_FLUSH_INTERVAL_S,
                )
            except Exception as exc:
                print(
                    f"  ! state flush: {type(exc).__name__}: {str(exc)[:80]}",
                    file=sys.stderr,
                )

    async def _worker(q, in_flight: set[str]):
        while True:
            sig, err, ep = await q.get()
            try:
                await asyncio.to_thread(
                    process_sig, sig, wallets, st, err, "live", ep
                )
            except Exception as e:
                print(f"  ! worker process_sig {sig[:12]}…: {type(e).__name__}: {str(e)[:80]}", file=sys.stderr)
            finally:
                in_flight.discard(sig)
                q.task_done()

    async def _listen(ws, endpoint, q, in_flight: set[str], until_ack=None):
        while True:
            m = json.loads(await ws.recv())
            _beat()
            reply = m.get("id") is not None and "params" not in m
            payload = m if reply else (m.get("params") or {})
            if "error" in payload:
                error = payload["error"]
                if config.retire_rpc_credit(endpoint, error):
                    raise RuntimeError("RPC credit exhausted")
                raise RuntimeError(error["message"] if reply else str(error)[:60])
            if reply:
                if type(m["id"]) is int and m["id"] == until_ack and type(m.get("result")) is int and m["result"] >= 0:
                    return  # matching logsSubscribe acknowledgement with a subscription ID
            else:
                v = payload.get("result", {}).get("value", {})
                sig = v.get("signature")
                if not sig or v.get("err") is not None:
                    continue
                if sig in in_flight:
                    continue
                in_flight.add(sig)
                try:
                    q.put_nowait((sig, None, endpoint))
                except asyncio.QueueFull:
                    in_flight.discard(sig)
                    await q.put((sig, None, endpoint))

    def _active_eps_snapshot() -> list[str]:
        return [u for u in config.RPCS if u not in RPC_DEFAULTS] or list(config.RPCS)

    async def _shard(sid, sliced, initial_endpoint, nshard, q, in_flight: set[str], assigned_eps: dict[int, str]):
        eps = _active_eps_snapshot()
        try:
            k = eps.index(initial_endpoint)
        except ValueError:
            k = sid % max(1, len(eps))
        backoff = 1.0
        had_connected = False
        while True:
            eps = _active_eps_snapshot()
            if not eps:
                await asyncio.sleep(2.0)
                continue
            k = k % len(eps)
            k, wait, probe = _next_ws_key(eps, k)
            if wait:
                await asyncio.sleep(wait)
                continue
            endpoint = eps[k]
            assigned_eps[sid] = endpoint
            try:
                async with websockets.connect(
                    _wss(endpoint), open_timeout=10,
                    ping_interval=20, ping_timeout=60, max_size=None,
                ) as ws:
                    for i, w in enumerate(sliced, 1):
                        wait, probe = config.rpc_credit_slot(endpoint, owner=probe)
                        if wait:
                            raise RuntimeError("RPC credit cooling")
                        await ws.send(json.dumps({
                            "jsonrpc": "2.0", "id": i, "method": "logsSubscribe",
                            "params": [{"mentions": [w]}, {"commitment": "confirmed"}],
                        }))
                        if probe is not None:
                            await asyncio.wait_for(_listen(ws, endpoint, q, in_flight, until_ack=i), timeout=10)
                            config.finish_rpc_probe(probe, recovered=True)
                            helius_pool.record_success(endpoint)
                            probe = None
                        await asyncio.sleep(0.05)
                    helius_pool.record_success(endpoint)
                    lbl = helius_pool.endpoint_label(endpoint)
                    print(f"# feed=ws shard {sid + 1}/{nshard} key#{k % len(eps)} ({lbl}) logsSubscribe {len(sliced)} ví", flush=True)
                    _beat()
                    if had_connected and sliced:
                        asyncio.create_task(
                            asyncio.to_thread(
                                fast_gap_fill_wallets,
                                tuple(sliced),
                                st,
                                process_sig,
                                _PROCESS_LOCK,
                                endpoint,
                            )
                        )
                    had_connected = True
                    backoff = 1.0
                    await _listen(ws, endpoint, q, in_flight)
            except Exception as e:
                # A rejected handshake can carry the same 429 body as HTTP RPC.
                response = getattr(e, "response", None)
                status_code = getattr(response, "status_code", None)
                if status_code in (401, 403):
                    helius_pool.record_invalid(endpoint, f"WS HTTP {status_code}")
                elif status_code == 429:
                    body = getattr(response, "body", None)
                    if not config.retire_rpc_credit(endpoint, body):
                        helius_pool.record_rate_limited(endpoint, f"WS HTTP 429")
                else:
                    if not config.retire_rpc_credit(endpoint, getattr(getattr(e, "rcvd", None), "reason", None)):
                        helius_pool.record_ws_drop(endpoint, f"{type(e).__name__}: {str(e)[:60]}")
                config.finish_rpc_probe(probe)
                # Prefer an unused STANDBY key from the pool for instant zero-collision failover
                eps_now = _active_eps_snapshot()
                other_active = {ep for s, ep in assigned_eps.items() if s != sid}
                other_active.add(endpoint)
                standby = helius_pool.pick_standby(eps_now, exclude=other_active)
                if standby and standby in eps_now:
                    k = eps_now.index(standby)
                else:
                    k = (k + 1) % max(1, len(eps_now))
                if config.rpc_credit_wait(endpoint):
                    continue
                delay = backoff + random.random()
                print(f"  ! ws đứt shard {sid + 1} ({type(e).__name__}: {str(e)[:70]}) -> key kế, reconnect sau {delay:.1f}s", file=sys.stderr)
                await asyncio.sleep(delay)
                backoff = min(60.0, backoff * 2)
            finally:
                config.finish_rpc_probe(probe)  # cancellation while opening, sending or awaiting the acknowledgement

    async def _run():
        q: asyncio.Queue[tuple[str, Any, str | None]] = asyncio.Queue(maxsize=4000)
        in_flight: set[str] = set()
        shards: list[asyncio.Task] = []
        assigned_eps: dict[int, str] = {}
        active_eps: list[str] = []
        workers = [asyncio.create_task(_worker(q, in_flight)) for _ in range(_LIVE_WORKERS)]
        recovery = asyncio.create_task(_reconcile_loop(wallets, st, interval))
        beat = asyncio.create_task(_beat_loop())
        flusher = asyncio.create_task(_state_flush_loop())
        subscribed = None
        set_debounced_mode(True)
        try:
            while True:
                helius_pool.reload_endpoints()
                if config._cfg_next == 0 or time.time() >= config._cfg_next:
                    load_config_from_api(wallets)
                latest = tuple(dict.fromkeys(w for w in wallets if _valid_pubkey(w)))
                eps = _active_eps_snapshot()
                chosen_eps, _standby = helius_pool.select_active_endpoints(
                    eps, len(latest), current_active=active_eps
                )
                helius_pool.maybe_log_pool_status(eps, len(latest))
                need_rebalance = (
                    latest != subscribed
                    or (bool(latest) and len(chosen_eps) != len(shards))
                )
                if need_rebalance:
                    old = shards
                    for task in old:
                        task.cancel()
                    if old:
                        await asyncio.gather(*old, return_exceptions=True)
                    subscribed = latest
                    active_eps = list(chosen_eps)
                    assigned_eps.clear()
                    slices = _ws_shards(list(latest), len(active_eps)) if (latest and active_eps) else []
                    shards = [
                        asyncio.create_task(
                            _shard(sid, part, active_eps[sid], len(slices), q, in_flight, assigned_eps)
                        )
                        for sid, part in enumerate(slices)
                    ]
                await asyncio.sleep(min(10.0, config._CFG_REFRESH_S))
        finally:
            for task in shards:
                task.cancel()
            for w_task in workers:
                w_task.cancel()
            recovery.cancel()
            beat.cancel()
            flusher.cancel()
            await asyncio.gather(*shards, *workers, recovery, beat, flusher, return_exceptions=True)
            set_debounced_mode(False)
            try:
                flush_state_if_dirty(st, _PROCESS_LOCK, force=True)
            except Exception:
                pass

    try:
        asyncio.run(_run())
    except KeyboardInterrupt:
        pass
