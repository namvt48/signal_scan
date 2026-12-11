"""Config + transport chung cho mọi watcher (env, RPC endpoints, HTTP JSON-RPC,
quote-mints, ngưỡng min_usd, config refresh từ API).

Tách từ scripts/wallet_watch.py (T7, plan evm-base-bsc) — code dời nguyên văn,
không đổi logic. `HERE` = thư mục dữ liệu (wallets.txt / state / heartbeat):
repo ⇒ <repo>/scripts (như cũ), deploy ⇒ thư mục chứa package `watchers/`.
"""

import hashlib
import http.client
import json
import math
import os
import re
import sys
import threading
import time
import urllib.error
from urllib.parse import parse_qsl, unquote, urlsplit, urlunsplit
import urllib.request
from collections import Counter
from dataclasses import dataclass
from datetime import timedelta, timezone

# Thư mục DỮ LIỆU (wallets.txt / quotes.txt / wallet_watch_state.json / heartbeat).
# Trước T7 = dirname(scripts/wallet_watch.py); file này giờ nằm trong package ⇒ đi
# ngược tới thư mục CHỨA `watchers/`, rồi ưu tiên <gốc>/scripts (layout repo — đúng
# giá trị cũ), fallback <gốc> (deploy phẳng /opt/wallet-watch — cũng đúng giá trị cũ).
# WATCH_HOME override. Sai HERE ⇒ daemon đọc/ghi state sai chỗ, KHÔNG crash.
_root = os.path.dirname(os.path.abspath(__file__))
while not os.path.isdir(os.path.join(_root, "watchers")) and _root != os.path.dirname(
    _root
):
    _root = os.path.dirname(_root)
HERE = os.environ.get("WATCH_HOME") or (
    os.path.join(_root, "scripts")
    if os.path.isdir(os.path.join(_root, "scripts"))
    else _root
)
ICT = timezone(timedelta(hours=7))


RPC_DEFAULTS = [
    "https://solana-rpc.publicnode.com",
    "https://api.mainnet-beta.solana.com",
]
RPCS = list(RPC_DEFAULTS)  # effective list: override first, defaults as fallback
_rpc_rr = 0  # round-robin index: trải traffic qua MỌI key thay vì dồn vào RPCS[0]


@dataclass(frozen=True, eq=False, slots=True)
class RpcCreditProbe:
    """Identity token for the one attempt allowed to verify a retired credential."""

    key_id: str


_rpc_credit_until: dict[str, float | RpcCreditProbe] = {}
_rpc_credit_lock = threading.Lock()  # reconciliation, WS and HTTP workers share this pool


def _alchemy_api_key(path: str, query: str) -> str | None:
    match = re.fullmatch(r"/v2/([^/]+)/?", path)
    if match:
        raw = match[1]
        if re.search(r"%(?![0-9a-fA-F]{2})", raw):
            return None
        try:
            return unquote(raw, errors="strict")
        except UnicodeDecodeError:
            return None
    return next((v for k, v in parse_qsl(query) if k.isascii() and k.lower() in ("api-key", "api_key", "apikey")), None)


def _rpc_credit_id(endpoint: str) -> str:
    """Match server/src/shared/rpc-key.ts; HTTP and WS draw from the same credit pool."""
    scheme, separator, rest = endpoint.partition("://")
    if separator and scheme.lower() in ("ws", "wss"):
        endpoint = ("https://" if scheme.lower() == "wss" else "http://") + rest
    identity = endpoint  # unknown vendor/format: hash the exact URL, not a guessed key
    try:
        url = urlsplit(endpoint)
        _ = url.port  # urlsplit validates the port only on access
    except ValueError:
        url = None
    if url is not None and url.scheme in ("http", "https") and "\\" not in url.netloc:
        host = "." + (url.hostname or "").removesuffix(".")
        if host.endswith((".helius-rpc.com", ".helius.xyz")):
            key = next((v for k, v in parse_qsl(url.query, keep_blank_values=True) if k == "api-key"), None)
            if key:
                identity = f"Helius\0{key}"
        elif host.endswith((".alchemy.com", ".alchemyapi.io")):
            key = _alchemy_api_key(url.path, url.query)
            if key:
                identity = f"Alchemy\0{key}"
    return hashlib.sha256(identity.encode()).hexdigest()


def rpc_credit_slot(
    endpoint: str, *, reserve: bool = True, owner: RpcCreditProbe | None = None
) -> tuple[float, RpcCreditProbe | None]:
    """Return a wait or an admission; only expired, known quota failures need a probe."""
    with _rpc_credit_lock:
        if not _rpc_credit_until:
            return 0.0, None
        key_id = _rpc_credit_id(endpoint)
        state = _rpc_credit_until.get(key_id)
        if state is None:
            return 0.0, None
        if state is owner:
            return 0.0, owner
        if isinstance(state, RpcCreditProbe):
            return 1.0, None  # another transport owns the probe; WS should recheck, not park forever
        remaining = state - time.monotonic()
        if remaining > 0 or not reserve:
            return max(0.0, remaining), None
        probe = RpcCreditProbe(key_id)
        _rpc_credit_until[key_id] = probe
        return 0.0, probe


def rpc_credit_wait(endpoint: str) -> float:
    """Check a credential's availability without reserving its probe."""
    return rpc_credit_slot(endpoint, reserve=False)[0]


def finish_rpc_probe(probe: RpcCreditProbe | None, *, recovered: bool = False) -> None:
    """Only the current probe can restore normal traffic; newer quota evidence wins."""
    if probe is not None:
        with _rpc_credit_lock:
            if _rpc_credit_until.get(probe.key_id) is probe:
                if recovered:
                    del _rpc_credit_until[probe.key_id]
                else:
                    _rpc_credit_until[probe.key_id] = 0.0  # expired, still requires a probe


def retire_rpc_credit(endpoint: str, error: object) -> bool:
    """Retire only an observed Helius quota error, not a generic 429 or WS disconnect."""
    if isinstance(error, (bytes, bytearray)):
        error = error.decode("utf-8", errors="replace")
    if isinstance(error, str) and error.lstrip().startswith("{"):
        try:
            error = json.loads(error)
        except ValueError:
            return False
    if isinstance(error, dict):
        error = error.get("error", error)  # HTTP JSON-RPC envelope or WS error object
    if isinstance(error, dict):
        message = error.get("message")
        if error.get("code") != -32429 and not (isinstance(message, str) and "max usage reached" in message.lower()):
            return False
    elif not isinstance(error, str) or error.strip().lower() != "max usage reached":
        return False
    try:
        ms = float(os.environ.get("SOLANA_RPC_RETIRE_MS", ""))
    except ValueError:
        ms = 0.0
    seconds = ms / 1_000 if math.isfinite(ms) and ms > 0 else 6 * 3_600
    key_id = _rpc_credit_id(endpoint)
    with _rpc_credit_lock:
        _rpc_credit_until[key_id] = time.monotonic() + seconds
    try:
        from watchers.common import helius_pool
        helius_pool.record_exhausted(endpoint, str(error)[:80])
    except Exception:
        pass
    return True


def _mask(url: str) -> str:
    """Redact userinfo, path tokens and query credentials before writing to logs."""
    parts = urlsplit(url)
    path = parts.path
    if path.strip("/"):
        path = "/v2/***" if path.startswith("/v2/") else "/***"
    authority = parts.netloc.rsplit("@", 1)[-1]
    return urlunsplit((parts.scheme, authority, path, "***" if parts.query else "", ""))


WSOL = "So11111111111111111111111111111111111111112"
USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"
DEFAULT_QUOTES = {  # R1 — Solana hardcode
    WSOL: "SOL",
    USDC: "USDC",
    USDT: "USDT",
    "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN": "JUP",
    "9gP2kCy3wA1ctvYWQk75guqXuHfrEomqydHLtcTCqiLa": "WBNB",
}

quotes_map = dict(DEFAULT_QUOTES)  # main() nạp thêm từ quotes.txt
min_usd = 0.5  # --min-usd: sự kiện có |P| và |value| đều dưới ngưỡng → bỏ
_api_url = "http://127.0.0.1:8124"  # --api-url: base URL của alpha-engine API
_track = False  # --track: auto-POST CA của tx BUY/SELL vào API (mặc định OFF)

# Token service cho API signal_scan — server bật auth 2026-09-28 nên mọi request
# tới _api_url phải kèm Bearer. Đọc từ env (systemd drop-in), KHÔNG hardcode vào
# repo. Rỗng ⇒ không gửi header ⇒ server trả 401 — đúng, fail-closed.
_service_token = os.environ.get("SIGNAL_SCAN_SERVICE_TOKEN", "").strip()
_cfg_cli_min_usd: float = (
    min_usd  # giá trị --min-usd: fallback khi API settings chết/lỗi
)
_tracking_since_ms: int | None = None  # server-authoritative systemDeployAt
_cfg_next = 0.0  # time.time() tới hạn refresh config từ API kế tiếp (0 = chưa nạp)
_CFG_REFRESH_S = 300.0  # ~5 phút: đổi config trên UI có hiệu lực không cần restart


# ---------- http/rpc ----------


def _auth_headers(url):
    """Bearer CHỈ cho API của mình. http_json còn phục vụ Solana RPC (rpc() gọi
    cùng hàm này) — gửi token ra endpoint công cộng là lộ secret, nên phải chặn
    bằng tiền tố URL chứ không thêm vô điều kiện."""
    if _service_token and url.startswith(_api_url):
        return {"Authorization": f"Bearer {_service_token}"}
    return {}


def api_headers():
    """Content-Type + Bearer cho request tới API. emit.py tự dựng Request bằng
    urllib (không qua http_json) nên phải dùng hàm này — bỏ sót thì sau khi bật
    auth daemon vẫn GET được mà ÂM THẦM ngừng ghi CA/trade."""
    return {"Content-Type": "application/json", **_auth_headers(_api_url)}


def http_json(url, payload=None, timeout=20, headers=None):
    data = json.dumps(payload).encode() if payload is not None else None
    hdrs = {"User-Agent": "wallet-watch/1.0", "Content-Type": "application/json"}
    hdrs.update(_auth_headers(url))
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, data=data, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


# ---------- gateway (request-plane-gateway, T16) ----------
# Watcher egress GMGN/DexScreener đi QUA gateway — gateway là SINGLE WRITER (giữ
# X-APIKEY, tự thêm timestamp+client_id TƯƠI mỗi call). Cùng TÊN biến env như
# phía api (T14): GATEWAY_URL + GATEWAY_CALLER_TOKEN. Default loopback CHỈ đúng
# cho watcher host (api dùng http://gateway:8130). Thiếu token ⇒ không gửi
# Authorization ⇒ gateway 401 — fail-closed, KHÔNG hardcode secret vào repo.
_gateway_url = (os.environ.get("GATEWAY_URL") or "http://127.0.0.1:8130").rstrip("/")
_gateway_token = os.environ.get("GATEWAY_CALLER_TOKEN", "").strip()


def gateway_json(path, payload, timeout=20):
    """POST JSON tới gateway, trả RAW UPSTREAM payload đã decode.

    Gateway bọc MỌI câu trả lời upstream trong HTTP 200 envelope
    `{status, body, headers}` (raw pass-through — contract.ts): `body` là chuỗi
    payload gốc, `null` khi upstream non-2xx. Hàm bóc envelope: 2xx ⇒
    `json.loads(body)`; non-2xx hoặc denial gateway `{error}` ⇒ raise. Lỗi
    transport (từ chối kết nối/timeout) cũng raise thẳng — caller (price.py) tự
    bắt và rơi về "price unknown" (fail-open, T18), không giết feed loop."""
    hdrs = {"Authorization": f"Bearer {_gateway_token}"} if _gateway_token else None
    env = http_json(f"{_gateway_url}{path}", payload, timeout=timeout, headers=hdrs)
    if not isinstance(env, dict):
        raise RuntimeError("gateway envelope không phải object")
    status = env.get("status")
    if status is None:  # denial {error:...} (401/400/429/503)
        raise RuntimeError(f"gateway denied: {str(env.get('error'))[:40]}")
    if not (200 <= int(status) < 300):
        raise RuntimeError(f"gateway upstream status {status}")
    body = env.get("body")
    if body is None:
        raise RuntimeError("gateway empty upstream body")
    return json.loads(body)


# ---------- config từ API (fail-soft: API chết ⇒ giữ nguồn CLI/file) ----------


def _api_min_usd():
    """Fetch runtime thresholds and the authoritative tracked-CA deployment cutoff."""
    global _tracking_since_ms
    try:
        data = http_json(f"{_api_url}/api/settings", timeout=5)
        cutoff = data.get("trackingSinceMs")
        _tracking_since_ms = (
            cutoff
            if isinstance(cutoff, int) and not isinstance(cutoff, bool) and cutoff > 0
            else None
        )
        v = (data.get("values") or {}).get("minUsd")
        if (
            isinstance(v, (int, float))
            and not isinstance(v, bool)
            and math.isfinite(v)
            and v > 0
        ):
            return float(v)
    except Exception as ex:  # URLError/HTTPError/AttributeError (response sai shape)…
        print(f"  ! api settings: {type(ex).__name__}: {str(ex)[:60]}", file=sys.stderr)
    return None

def _api_wallets(chain="sol"):
    """GET {api}/api/wallets → list địa chỉ `address` (str không rỗng) của từng
    item. TAB WALLET LÀ NGUỒN DUY NHẤT nên [] là câu trả lời HỢP LỆ (tab rỗng =
    không ví nào để watch) — None CHỈ khi lỗi mạng/body sai shape, để caller giữ
    list hiện tại thay vì xoá ví vì một lần timeout. Không bao giờ raise."""
    try:
        data = http_json(f"{_api_url}/api/wallets", timeout=5)
        if isinstance(data, list):
            return [
                w["address"]
                for w in data
                if isinstance(w, dict)
                and isinstance(w.get("address"), str)
                and w["address"]
                and (chain is None or w.get("chain") == chain)
                and not (chain == "sol" and w["address"].startswith("0x"))
            ]
    except Exception as ex:
        print(f"  ! api wallets: {type(ex).__name__}: {str(ex)[:60]}", file=sys.stderr)
    return None


def load_config_from_api(wallets):
    """Nạp min_usd + wallets từ API: tab Wallet là NGUỒN DUY NHẤT của list ví —
    list rỗng là giá trị HỢP LỆ (tab rỗng ⇒ bỏ hết ví), chỉ lỗi/sai shape mới
    giữ list hiện tại (fail-soft, không bao giờ raise — API chết
    không được chặn scanner). `wallets` mutate IN-PLACE (slice) để cả 3 feed
    block/ws/poll (đều giữ reference của list này) thấy list mới không cần rewire.
    main() gọi 1 lần lúc startup; _handle_tx gọi lại mỗi ~_CFG_REFRESH_S.
    Log đúng 1 dòng/nguồn khi startup hoặc khi giá trị đổi."""
    global min_usd, _cfg_next
    first = _cfg_next == 0.0

    v = _api_min_usd()
    new_min = v if v is not None else _cfg_cli_min_usd
    if first or new_min != min_usd:
        src = "api" if v is not None else "cli/default"
        print(f"# min_usd=${new_min:g} source={src}", flush=True)
    min_usd = new_min

    aw = _api_wallets()
    if aw is None:  # API lỗi/sai shape ⇒ giữ list hiện tại (timeout không xoá ví)
        if first:
            print(f"# wallets={len(wallets)} source=file/CLI", flush=True)
    else:  # tab wallet là nguồn duy nhất — [] nghĩa là tab rỗng ⇒ bỏ hết ví
        if first or aw != wallets:
            print(f"# wallets={len(aw)} source=api", flush=True)
        wallets[:] = aw
    _cfg_next = time.time() + _CFG_REFRESH_S


_rpc_calls: Counter[str] = Counter()
_rpc_errs: Counter[str] = Counter()
_rpc_prev: Counter[str] = Counter()
_rpc_errs_prev: Counter[str] = Counter()
_rpc_next_log = 0.0


def _rpc_meter(method: str, err: bool = False) -> None:
    """Đếm call RPC theo method, log số/60s (đo mức giảm call trước/sau tối ưu)."""
    global _rpc_next_log
    _rpc_calls[method] += 1
    if err:
        _rpc_errs[method] += 1
    now = time.time()
    if now < _rpc_next_log:
        return
    _rpc_next_log = now + 60.0
    delta = _rpc_calls - _rpc_prev
    edelta = _rpc_errs - _rpc_errs_prev
    parts = " ".join(f"{m}={n}" for m, n in delta.most_common())
    errs = f" err={dict(edelta)}" if edelta else ""
    print(f"# rpc/60s total={sum(delta.values())} {parts}{errs}", flush=True)
    _rpc_prev.clear()
    _rpc_prev.update(_rpc_calls)
    _rpc_errs_prev.clear()
    _rpc_errs_prev.update(_rpc_errs)


def rpc(method, params, *, preferred_endpoint: str | None = None):
    global _rpc_rr
    # Round-robin trên các endpoint CHÍNH (bỏ defaults) rồi mới tới defaults làm
    # fallback cuối — trước đây luôn thử RPCS[0] trước nên 5/6 key Helius nằm không.
    prim = [u for u in RPCS if u not in RPC_DEFAULTS] or RPCS
    start = _rpc_rr % len(prim)
    _rpc_rr += 1
    order = prim[start:] + prim[:start] + [d for d in RPC_DEFAULTS if d not in prim]
    if preferred_endpoint and preferred_endpoint in order:
        order = [preferred_endpoint] + [ep for ep in order if ep != preferred_endpoint]
    try:
        from watchers.common import helius_pool
    except Exception:
        helius_pool = None
    last = RuntimeError("no eligible endpoint (credit cooldown)")
    for ep in order:
        wait, probe = rpc_credit_slot(ep)
        if wait:
            continue
        if helius_pool is not None and helius_pool.key_status(ep) == "INVALID":
            finish_rpc_probe(probe)
            continue
        recovered = False
        t0 = time.monotonic()
        try:
            out = http_json(
                ep, {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
            )
            if "error" in out:
                if retire_rpc_credit(ep, out["error"]):
                    _rpc_meter(method, err=True)
                    last = RuntimeError("RPC credit exhausted")
                    continue
                raise RuntimeError(str(out["error"].get("message")))
            _rpc_meter(method)
            result = out["result"]
            recovered = True
            if helius_pool is not None:
                try:
                    dt_ms = (time.monotonic() - t0) * 1000.0
                    rtt = dt_ms if isinstance(dt_ms, (int, float)) and dt_ms > 0 else None
                except TypeError:
                    rtt = None
                helius_pool.record_success(ep, rtt)
            return result
        except (
            urllib.error.URLError,
            urllib.error.HTTPError,
            RuntimeError,
            TimeoutError,
            OSError,
            # body đứt quãng (publicnode/Cloudflare cụt getBlock lớn) và body dị
            # dạng (proxy trả HTML) là lỗi TRANSPORT — thử endpoint kế, không bay
            # thẳng ra giết daemon.
            http.client.HTTPException,
            json.JSONDecodeError,
        ) as e:
            last = e
            _rpc_meter(method, err=True)
            if isinstance(e, urllib.error.HTTPError):
                if e.code in (401, 403):
                    if helius_pool is not None:
                        helius_pool.record_invalid(ep, f"HTTP {e.code}")
                    continue
                if e.code == 429:
                    with e:
                        try:
                            body = e.read(4096)
                        except (OSError, http.client.HTTPException):
                            body = b""  # unreadable is not evidence of exhausted credits
                    if retire_rpc_credit(ep, body):
                        last = RuntimeError("RPC credit exhausted")
                        continue
                    if helius_pool is not None:
                        helius_pool.record_rate_limited(ep, body.decode("utf-8", errors="replace")[:80])
        finally:
            finish_rpc_probe(probe, recovered=recovered)
        time.sleep(0.2)
    raise RuntimeError(f"RPC fail {method}: {last}")
