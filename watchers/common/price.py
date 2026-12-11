"""Nguồn GIÁ duy nhất cho mọi watcher: DexScreener (mặc định) + GMGN (opt-in
QUOTE_SOURCE=gmgn), cache trong process. `get_price_usd(ca, chain)` là seam
chain-aware mà watcher EVM (T8) dùng lại.

Tách từ scripts/wallet_watch.py (T7) — dời nguyên văn.
"""

import math
import os
import statistics
import sys
import threading
import time

from watchers.common import config
from watchers.common.config import WSOL, quotes_map

_price_lock = threading.RLock()
_DEXSCREENER_HOT_TIMEOUT_S = float(os.environ.get("DEXSCREENER_HOT_TIMEOUT_S", "2.5"))
_DEXSCREENER_BATCH_MAX = 30

# ---------- metadata cache ----------

_info: dict[str, tuple[str, float]] = {}  # mint -> (symbol, price_usd)
_supply: dict[str, float | None] = {}
_sol_px = {"v": 0.0}


def sol_price() -> float | None:
    if not _sol_px["v"]:
        px = token_info(WSOL)[1]
        if px > 0 and math.isfinite(px):
            _sol_px["v"] = px
    return _sol_px["v"] or None


# GMGN token/info giờ đi QUA gateway (T16): gateway là single writer — nó giữ
# X-APIKEY và tự thêm timestamp + client_id tươi mỗi call (gateway/gmgn.ts).
# Gate giãn call phía client (từng có ở đây) đã bỏ: rate-limit là việc của
# limiter `gmgn` trong gateway, giữ thêm gate nữa chỉ nhân đôi việc chặn.
GMGN_TOKEN_INFO_PATH = "/v1/gmgn/token-info"


def _use_gmgn() -> bool:
    """Quote USD mặc định là DexScreener (như trước); GMGN chỉ khi env QUOTE_SOURCE=gmgn.
    Nguồn token/info GMGN vẫn dùng cho data chart bên server — không liên quan chỗ này."""
    return (os.environ.get("QUOTE_SOURCE") or "").strip().lower() == "gmgn"


def _gmgn_of(env):
    """(symbol, giá USD) từ envelope `token/info`; (None, 0.0) khi code≠0/thiếu field.
    Pure — unit-test offline được (schema xem server/src/providers/gmgn.ts)."""
    if not isinstance(env, dict) or env.get("code") != 0:
        return None, 0.0
    tok = env.get("data") or {}
    tok = tok.get("token") or tok
    try:
        px = float((tok.get("price") or {}).get("price") or 0.0)
    except (TypeError, ValueError):
        px = 0.0
    sym = tok.get("symbol")
    return (sym if isinstance(sym, str) and sym else None), (px if px > 0 else 0.0)


def gmgn_info(mint, chain="sol"):
    """Giá USD của `mint` qua GATEWAY (route GMGN token/info). Gateway là single
    writer: giữ X-APIKEY + thêm timestamp/client_id tươi mỗi call. None/0.0 khi
    lỗi bất kỳ (transport/401/body sai/code≠0) — caller rơi về DexScreener, không
    bao giờ raise. Rate-limit do limiter `gmgn` của gateway lo, không gate client."""
    try:
        env = config.gateway_json(
            GMGN_TOKEN_INFO_PATH, {"ca": mint, "chain": chain}, timeout=10
        )
        # _gmgn_of nằm TRONG try: một body 2xx méo (data/token không phải dict)
        # trước đây ném AttributeError RA NGOÀI ⇒ token_info (và feed loop) chết.
        # Mọi hình dạng gateway sai phải rơi về DexScreener, không bao giờ raise.
        return _gmgn_of(env)
    except Exception as ex:  # noqa: BLE001 — mọi lỗi GMGN đều phải rơi về DexScreener
        print(f"  ! gmgn: {type(ex).__name__}: {str(ex)[:60]}", file=sys.stderr)
        return None, 0.0


_INFO_RETRY_S = 60.0  # TTL retry cho lookup THẤT BẠI (plan §5.3, T2)
_INFO_TTL_S = 3600.0  # giá THÀNH CÔNG cũng hết hạn sau 1h (trước: vĩnh viễn)
_info_miss: dict[str, float] = {}  # mint -> time.time() lần fetch fail cuối
_info_at: dict[str, float] = {}  # mint -> time.time() lần fetch THÀNH CÔNG cuối


def _price_from_pairs(pairs, mint):
    """(symbol, price_usd) của ĐÚNG `mint`, suy từ DexScreener pairs.

    Mỗi pair được quy về giá CỦA CHÍNH `mint`: mint là baseToken ⇒ priceUsd; mint
    là quoteToken ⇒ priceUsd / priceNative. Bản cũ đọc thẳng `pair.priceUsd` kể cả
    khi mint nằm phía QUOTE — mà priceUsd là giá BASE, nên nó cache giá của một
    token KHÁC dưới khoá của mint. Sự cố 2026-09-24: _info[MET] = $1731.82 (giá
    token base của pool, đúng ra MET = $0.3311) ⇒ mọi leg quote-MET phồng ~5230×
    ⇒ dashboard hiện "-$16.298M" cho ví thật lỗ ~$3K.

    Lấy MEDIAN qua các pool (bỏ pool giá 0) thay vì một pool max-liquidity: một
    pool bị thao túng / mis-index không kéo được giá, và kết quả không phụ thuộc
    thứ hạng pool của DexScreener. Pure — unit-test offline được."""
    pxs: list[float] = []
    sym = None
    # EVM CA từ log là lowercase, DexScreener trả checksummed ⇒ phải lower() 2 vế;
    # bỏ đi là mọi giá EVM về 0.0 (Sol base58 nguyên văn nên không đổi hành vi).
    m = mint.lower()
    for p in pairs or []:
        b = p.get("baseToken") or {}
        q = p.get("quoteToken") or {}
        try:
            pu = float(p.get("priceUsd") or 0.0)
            pn = float(p.get("priceNative") or 0.0)
        except (TypeError, ValueError):
            continue
        if (b.get("address") or "").lower() == m:
            px, s = pu, b.get("symbol")
        elif (q.get("address") or "").lower() == m:
            px, s = (pu / pn if (pu > 0 and pn > 0) else 0.0), q.get("symbol")
        else:
            continue
        if px > 0 and math.isfinite(px):
            pxs.append(px)
            if not sym and s:
                sym = s
    if not pxs:
        return sym, 0.0
    return sym, statistics.median(pxs)


def _is_cached(key: str, now: float) -> bool:
    if key not in _info:
        return False
    if key not in _info_at and key not in _info_miss:
        return True  # seed (test/fixture) — hit vĩnh viễn
    if key in _info_miss and now - _info_miss[key] < _INFO_RETRY_S:
        return True
    if key in _info_at and key not in _info_miss and now - _info_at[key] < _INFO_TTL_S:
        return True
    return False


def token_info(mint, chain="sol", timeout: float | None = None):
    """Return cached (symbol, price), retaining good values across failed refreshes."""
    # Sol keeps the legacy bare-mint key; EVM addresses are chain-specific.
    key = mint if chain == "sol" else f"{chain}:{mint}"
    now = time.time()
    with _price_lock:
        if _is_cached(key, now):
            return _info[key]
    sym, px = None, 0.0
    if _use_gmgn():
        sym, px = gmgn_info(mint, chain)
    if not px:
        try:
            d = config.gateway_json(
                "/v1/dexscreener",
                {"endpoint": "tokens", "params": {"addresses": mint}},
                timeout=timeout if timeout is not None else _DEXSCREENER_HOT_TIMEOUT_S,
            )
            sym, px = _price_from_pairs(d.get("pairs") or [], mint)
        except Exception:
            pass
    with _price_lock:
        if sym and isinstance(px, (int, float)) and math.isfinite(px) and px > 0:
            _info[key] = (sym, px)
            _info_at[key] = now
            _info_miss.pop(key, None)
        else:
            if key not in _info or _info[key][1] <= 0:
                _info[key] = (sym or mint[:6] + "…", 0.0)
            _info_miss[key] = now
        return _info[key]


def warm_prices_batch(mints: list[str], chain: str = "sol", timeout: float | None = None) -> None:
    """Warm multiple uncached mints in a single batched DexScreener call (low latency)."""
    if not mints:
        return
    if _use_gmgn():
        for m in mints:
            try:
                token_info(m, chain=chain, timeout=timeout)
            except Exception:
                pass
        return
    now = time.time()
    uncached: list[str] = []
    seen_m: set[str] = set()
    with _price_lock:
        for m in mints:
            if not m or m in seen_m:
                continue
            seen_m.add(m)
            key = m if chain == "sol" else f"{chain}:{m}"
            if not _is_cached(key, now):
                uncached.append(m)
    if not uncached:
        return
    req_timeout = timeout if timeout is not None else _DEXSCREENER_HOT_TIMEOUT_S
    for i in range(0, len(uncached), _DEXSCREENER_BATCH_MAX):
        chunk = uncached[i : i + _DEXSCREENER_BATCH_MAX]
        pairs = []
        try:
            d = config.gateway_json(
                "/v1/dexscreener",
                {"endpoint": "tokens", "params": {"addresses": ",".join(chunk)}},
                timeout=req_timeout,
            )
            pairs = d.get("pairs") or []
        except Exception:
            pairs = []
        now_done = time.time()
        with _price_lock:
            for m in chunk:
                key = m if chain == "sol" else f"{chain}:{m}"
                sym, px = _price_from_pairs(pairs, m)
                if sym and isinstance(px, (int, float)) and math.isfinite(px) and px > 0:
                    _info[key] = (sym, px)
                    _info_at[key] = now_done
                    _info_miss.pop(key, None)
                else:
                    if key not in _info or _info[key][1] <= 0:
                        _info[key] = (sym or m[:6] + "…", 0.0)
                    _info_miss[key] = now_done


def get_price_usd(ca: str, chain: str = "sol") -> float | None:
    """Seam GIÁ chain-aware — nguồn giá DUY NHẤT cho mọi watcher (T8 EVM gọi lại y
    nguyên). DexScreener primary (endpoint chain-blind, nhận CA trần), GMGN khi
    QUOTE_SOURCE=gmgn. None = KHÔNG định giá được (caller hiểu là "chưa biết", không
    phải 0)."""
    return token_info(ca, chain)[1] or None


def _warm_prices(tx, target_wallets=None) -> None:
    """Warm `_info` cho các mint trong tx TRƯỚC detect_swaps bằng 1 batch call nhanh."""
    meta = tx.get("meta") or {}
    rows = (meta.get("preTokenBalances") or []) + (meta.get("postTokenBalances") or [])
    wallet_set = set(target_wallets) if target_wallets else None
    mints: list[str] = []
    if wallet_set:
        for b in rows:
            m = b.get("mint")
            if m and m not in quotes_map and b.get("owner") in wallet_set:
                mints.append(m)
    if not mints:
        for b in rows:
            m = b.get("mint")
            if m and m not in quotes_map:
                mints.append(m)
    # Include WSOL in the same batch check if its cache expired
    mints.append(WSOL)
    try:
        warm_prices_batch(mints, chain="sol", timeout=_DEXSCREENER_HOT_TIMEOUT_S)
    except Exception:
        pass
    try:
        px = token_info(WSOL, timeout=_DEXSCREENER_HOT_TIMEOUT_S)[1]
        if px > 0 and math.isfinite(px):
            _sol_px["v"] = px
    except Exception:
        pass
