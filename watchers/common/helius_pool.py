"""Smart Helius / Solana RPC key pool with persistent health, hot-reload, and Active+Standby failover.

Design goals:
- Zero-downtime hot-reload: drop new Helius API keys or full RPC URLs (1 per line)
  into ``helius_keys.txt`` (or ``SOLANA_RPC_KEYS_FILE``). The watcher detects file
  changes via mtime/size every few seconds and folds them into the pool without
  restarting.
- Active + Hot Standby sharding: size WS shards to ``min(healthy_keys, ceil(wallets / MAX_WALLETS_PER_SHARD))``
  so we never cram multiple WS shards onto one key when other keys are exhausted.
  Extra healthy keys stay in STANDBY and take over a failed shard in <1s.
- Persistent health state (``helius_pool_state.json``): remembers EXHAUSTED
  (``max usage reached`` / ``-32429``), INVALID (``401``/``403``), DEGRADED, and
  EWMA latency across restarts. Stores ONLY hashed ``key_id`` + last-4 label
  (never raw API keys).
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import tempfile
import threading
import time
import urllib.error
from typing import Any
from urllib.parse import parse_qsl, urlsplit

from watchers.common import config

HELIUS_RPC_TEMPLATE = "https://mainnet.helius-rpc.com/?api-key={key}"
_RAW_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")

MAX_WALLETS_PER_SHARD = max(1, int(os.environ.get("SOL_MAX_WALLETS_PER_SHARD", "60")))
COOLING_SECONDS = float(os.environ.get("SOL_RPC_COOLING_S", "45"))
DEGRADED_SECONDS = float(os.environ.get("SOL_RPC_DEGRADED_S", "300"))
DEGRADED_DROP_THRESHOLD = 3
DEGRADED_DROP_WINDOW_S = 120.0
INVALID_SECONDS = 365 * 24 * 3600.0  # effectively permanent until key changes/removed

_pool_lock = threading.RLock()
_pool_records: dict[str, dict[str, Any]] = {}
_pool_loaded = False
_keys_file_sig: tuple[str, float, int] | None = None
_env_base_endpoints: list[str] | None = None
_last_summary_log_at = 0.0


def keys_file_path() -> str:
    env_path = (os.environ.get("SOLANA_RPC_KEYS_FILE") or "").strip()
    if env_path:
        return env_path
    return os.path.join(config.HERE, "helius_keys.txt")


def pool_state_path() -> str:
    env_path = (os.environ.get("SOLANA_RPC_POOL_STATE") or "").strip()
    if env_path:
        return env_path
    return os.path.join(config.HERE, "helius_pool_state.json")


def normalize_endpoint_entry(raw: str) -> str | None:
    """Normalize either a raw Helius API key or a full HTTP(S)/WS(S) RPC URL."""
    line = raw.strip()
    if not line or line.startswith("#"):
        return None
    # Allow inline comments after whitespace: "<key> # acc-01"
    if " #" in line:
        line = line.split(" #", 1)[0].strip()
    if not line:
        return None
    if line.startswith(("http://", "https://")):
        return line
    if line.startswith(("ws://", "wss://")):
        return ("https://" if line.startswith("wss://") else "http://") + line.split("://", 1)[1]
    if _RAW_KEY_RE.match(line):
        return HELIUS_RPC_TEMPLATE.format(key=line)
    return None


def endpoint_label(endpoint: str) -> str:
    """Return a safe non-secret identifier like 'helius:...a9f2' or host name."""
    try:
        parts = urlsplit(endpoint)
        host = (parts.hostname or "").lower()
        for k, v in parse_qsl(parts.query, keep_blank_values=True):
            if k.lower() in ("api-key", "api_key", "apikey") and v:
                return f"{host.split('.')[0]}:...{v[-4:]}"
        if parts.path and parts.path.strip("/"):
            seg = parts.path.strip("/").split("/")[-1]
            if len(seg) >= 6:
                return f"{host.split('.')[0]}:...{seg[-4:]}"
        return host or "rpc"
    except Exception:
        return "rpc"


def _default_exhausted_cooldown_s() -> float:
    try:
        ms = float(os.environ.get("SOLANA_RPC_RETIRE_MS", ""))
    except ValueError:
        ms = 0.0
    if math.isfinite(ms) and ms > 0:
        return ms / 1000.0
    return 6 * 3600.0


def _ensure_loaded() -> None:
    global _pool_loaded
    if _pool_loaded:
        return
    _pool_loaded = True
    path = pool_state_path()
    try:
        with open(path) as f:
            data = json.load(f)
    except Exception:
        return
    if not isinstance(data, dict):
        return
    now_wall = time.time()
    now_mono = time.monotonic()
    entries = data.get("keys")
    if not isinstance(entries, dict):
        return
    for key_id, rec in entries.items():
        if not isinstance(rec, dict):
            continue
        _pool_records[key_id] = dict(rec)
        # Re-hydrate still-active EXHAUSTED cooldowns into config._rpc_credit_until
        if rec.get("status") == "EXHAUSTED":
            until_wall = rec.get("until_wall")
            if isinstance(until_wall, (int, float)) and until_wall > now_wall:
                remaining = until_wall - now_wall
                with config._rpc_credit_lock:
                    if key_id not in config._rpc_credit_until:
                        config._rpc_credit_until[key_id] = now_mono + remaining


def _save_pool_state() -> None:
    path = pool_state_path()
    directory = os.path.dirname(os.path.abspath(path))
    if not os.path.isdir(directory):
        return
    payload = {
        "updated_at": int(time.time()),
        "keys": {
            kid: {
                "label": rec.get("label"),
                "status": rec.get("status"),
                "until_wall": rec.get("until_wall"),
                "ewma_rtt_ms": round(rec["ewma_rtt_ms"], 1) if isinstance(rec.get("ewma_rtt_ms"), (int, float)) else None,
                "ok_count": rec.get("ok_count", 0),
                "err_count": rec.get("err_count", 0),
                "last_error": rec.get("last_error"),
                "last_ok_wall": rec.get("last_ok_wall"),
            }
            for kid, rec in _pool_records.items()
        },
    }
    try:
        fd, tmp = tempfile.mkstemp(prefix=os.path.basename(path) + ".", suffix=".tmp", dir=directory)
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(payload, f, separators=(",", ":"))
            os.replace(tmp, path)
        finally:
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
    except OSError:
        pass


def _rec(endpoint: str) -> tuple[str, dict[str, Any]]:
    _ensure_loaded()
    kid = config._rpc_credit_id(endpoint)
    rec = _pool_records.get(kid)
    if rec is None:
        rec = {
            "label": endpoint_label(endpoint),
            "status": "HEALTHY",
            "until_wall": 0.0,
            "ewma_rtt_ms": None,
            "ok_count": 0,
            "err_count": 0,
            "ws_drop_times": [],
            "last_error": None,
            "last_ok_wall": 0.0,
        }
        _pool_records[kid] = rec
    else:
        if not rec.get("label"):
            rec["label"] = endpoint_label(endpoint)
        rec.setdefault("ws_drop_times", [])
    return kid, rec


def key_status(endpoint: str) -> str:
    """Return current effective status: HEALTHY, COOLING, DEGRADED, EXHAUSTED, or INVALID."""
    with _pool_lock:
        _ensure_loaded()
        kid = config._rpc_credit_id(endpoint)
        # config._rpc_credit_until is authoritative for quota exhaustion
        if config.rpc_credit_wait(endpoint) > 0:
            return "EXHAUSTED"
        rec = _pool_records.get(kid)
        if not rec:
            return "HEALTHY"
        st = rec.get("status", "HEALTHY")
        until_wall = rec.get("until_wall") or 0.0
        now_wall = time.time()
        if st == "INVALID":
            return "INVALID"
        if st in ("COOLING", "DEGRADED", "EXHAUSTED"):
            if until_wall > now_wall:
                return st
            # Cooldown expired -> eligible again
            rec["status"] = "HEALTHY"
            rec["until_wall"] = 0.0
        return "HEALTHY"


def is_endpoint_eligible(endpoint: str) -> bool:
    return key_status(endpoint) == "HEALTHY"


def record_success(endpoint: str, rtt_ms: float | None = None) -> None:
    with _pool_lock:
        _, rec = _rec(endpoint)
        prev = rec.get("status")
        rec["status"] = "HEALTHY"
        rec["until_wall"] = 0.0
        rec["ok_count"] = int(rec.get("ok_count", 0)) + 1
        rec["last_ok_wall"] = time.time()
        rec["last_error"] = None
        if isinstance(rtt_ms, (int, float)) and math.isfinite(rtt_ms) and rtt_ms > 0:
            old = rec.get("ewma_rtt_ms")
            rec["ewma_rtt_ms"] = rtt_ms if old is None else (0.7 * old + 0.3 * rtt_ms)
        if prev != "HEALTHY":
            _save_pool_state()


def record_exhausted(endpoint: str, reason: str = "max usage reached") -> None:
    with _pool_lock:
        _, rec = _rec(endpoint)
        cooldown = _default_exhausted_cooldown_s()
        rec["status"] = "EXHAUSTED"
        rec["until_wall"] = time.time() + cooldown
        rec["err_count"] = int(rec.get("err_count", 0)) + 1
        rec["last_error"] = str(reason)[:80]
        _save_pool_state()


def record_invalid(endpoint: str, reason: str = "HTTP 401/403") -> None:
    with _pool_lock:
        _, rec = _rec(endpoint)
        rec["status"] = "INVALID"
        rec["until_wall"] = time.time() + INVALID_SECONDS
        rec["err_count"] = int(rec.get("err_count", 0)) + 1
        rec["last_error"] = str(reason)[:80]
        _save_pool_state()


def record_rate_limited(endpoint: str, reason: str = "HTTP 429 rate limit") -> None:
    """Temporary RPS/WS rate limit (NOT quota exhaustion): short cooldown."""
    with _pool_lock:
        _, rec = _rec(endpoint)
        if rec.get("status") in ("EXHAUSTED", "INVALID"):
            return
        rec["status"] = "COOLING"
        rec["until_wall"] = time.time() + COOLING_SECONDS
        rec["err_count"] = int(rec.get("err_count", 0)) + 1
        rec["last_error"] = str(reason)[:80]


def record_ws_drop(endpoint: str, reason: str = "") -> bool:
    """Track WS drop frequency; returns True if the key transitioned to DEGRADED."""
    with _pool_lock:
        _, rec = _rec(endpoint)
        if rec.get("status") in ("EXHAUSTED", "INVALID"):
            return False
        now = time.time()
        drops = [t for t in rec.get("ws_drop_times", []) if now - t <= DEGRADED_DROP_WINDOW_S]
        drops.append(now)
        rec["ws_drop_times"] = drops
        rec["err_count"] = int(rec.get("err_count", 0)) + 1
        rec["last_error"] = str(reason)[:80]
        if len(drops) >= DEGRADED_DROP_THRESHOLD:
            rec["status"] = "DEGRADED"
            rec["until_wall"] = now + DEGRADED_SECONDS
            rec["ws_drop_times"] = []
            _save_pool_state()
            return True
        return False


def dedupe_endpoints(endpoints: list[str]) -> list[str]:
    """Deduplicate endpoints by credential identity while preserving order."""
    seen: set[str] = set()
    out: list[str] = []
    for ep in endpoints:
        kid = config._rpc_credit_id(ep)
        if kid in seen:
            continue
        seen.add(kid)
        out.append(ep)
    return out


def load_keys_file(path: str | None = None) -> list[str]:
    target = path or keys_file_path()
    try:
        with open(target) as f:
            lines = f.readlines()
    except OSError:
        return []
    out: list[str] = []
    for line in lines:
        ep = normalize_endpoint_entry(line)
        if ep:
            out.append(ep)
    return dedupe_endpoints(out)


def reload_endpoints(force: bool = False) -> bool:
    """Hot-reload Helius keys from ``helius_keys.txt`` into ``config.RPCS``.

    Returns True when ``config.RPCS`` changed. Zero-cost stat check when unchanged.
    """
    global _keys_file_sig, _env_base_endpoints
    path = keys_file_path()
    try:
        st = os.stat(path)
        sig = (path, st.st_mtime, st.st_size)
    except OSError:
        sig = (path, 0.0, -1)

    with _pool_lock:
        _ensure_loaded()
        if not force and _keys_file_sig == sig:
            return False
        _keys_file_sig = sig
        if _env_base_endpoints is None:
            _env_base_endpoints = [u for u in config.RPCS if u not in config.RPC_DEFAULTS]
        file_eps = load_keys_file(path) if sig[2] >= 0 else []
        if not file_eps:
            return False
        # File keys first (user-managed pool), then any extra env keys, then defaults
        merged_primary = dedupe_endpoints(file_eps + list(_env_base_endpoints))
        new_rpcs = merged_primary + [d for d in config.RPC_DEFAULTS if d not in merged_primary]
        if new_rpcs == config.RPCS:
            return False
        old_set = {config._rpc_credit_id(u) for u in config.RPCS if u not in config.RPC_DEFAULTS}
        new_set = {config._rpc_credit_id(u) for u in merged_primary}
        added = len(new_set - old_set)
        removed = len(old_set - new_set)
        config.RPCS[:] = new_rpcs
        print(
            f"# helius-pool hot-reload: total={len(merged_primary)} (+{added}/-{removed}) from {os.path.basename(path)}",
            flush=True,
        )
        return True


def _health_sort_key(endpoint: str) -> tuple[int, float]:
    with _pool_lock:
        _ensure_loaded()
        rec = _pool_records.get(config._rpc_credit_id(endpoint)) or {}
        rtt = rec.get("ewma_rtt_ms")
        rtt_val = float(rtt) if isinstance(rtt, (int, float)) else 250.0
        drops = len(rec.get("ws_drop_times") or [])
        return (drops, rtt_val)


def target_shard_count(wallet_count: int, max_wallets_per_shard: int | None = None) -> int:
    cap = max_wallets_per_shard or MAX_WALLETS_PER_SHARD
    if wallet_count <= 0:
        return 0
    return max(1, math.ceil(wallet_count / max(1, cap)))


def select_active_endpoints(
    endpoints: list[str],
    wallet_count: int,
    current_active: list[str] | None = None,
    max_wallets_per_shard: int | None = None,
) -> tuple[list[str], list[str]]:
    """Choose ``(active, standby)`` endpoints from ``endpoints``.

    - Deduplicates aliases of the same credential.
    - Never returns more active shards than healthy keys (prevents piling 4 shards onto 1 key).
    - Keeps currently active healthy keys sticky to avoid unnecessary WS churn when
      standby keys are added.
    """
    unique = dedupe_endpoints(endpoints)
    healthy = [ep for ep in unique if is_endpoint_eligible(ep)]
    desired = target_shard_count(wallet_count, max_wallets_per_shard)
    if not healthy:
        # All keys exhausted/cooling: fall back to unique list capped at desired so WS waits cleanly
        cap = min(len(unique), max(1, desired)) if unique else 0
        return unique[:cap], []

    n_active = min(len(healthy), max(1, desired))
    healthy_by_id = {config._rpc_credit_id(ep): ep for ep in healthy}
    chosen: list[str] = []
    chosen_ids: set[str] = set()

    # Preserve already-active healthy keys first (zero-disruption stickiness)
    for ep in current_active or []:
        kid = config._rpc_credit_id(ep)
        if kid in healthy_by_id and kid not in chosen_ids and len(chosen) < n_active:
            chosen.append(healthy_by_id[kid])
            chosen_ids.add(kid)

    # Fill remaining slots with fastest / cleanest standby keys
    remaining = [ep for ep in healthy if config._rpc_credit_id(ep) not in chosen_ids]
    remaining.sort(key=_health_sort_key)
    for ep in remaining:
        if len(chosen) >= n_active:
            break
        chosen.append(ep)
        chosen_ids.add(config._rpc_credit_id(ep))

    standby = [ep for ep in remaining if config._rpc_credit_id(ep) not in chosen_ids]
    return chosen, standby


def pick_standby(endpoints: list[str], exclude: set[str] | None = None) -> str | None:
    """Pick the best healthy key not in ``exclude`` (by credential id) for instant shard failover."""
    excluded_ids = {config._rpc_credit_id(ep) for ep in (exclude or set())}
    candidates = [
        ep
        for ep in dedupe_endpoints(endpoints)
        if config._rpc_credit_id(ep) not in excluded_ids and is_endpoint_eligible(ep)
    ]
    if not candidates:
        return None
    candidates.sort(key=_health_sort_key)
    return candidates[0]


def rank_http_endpoints(endpoints: list[str], preferred: str | None = None) -> list[str]:
    """Order endpoints for HTTP RPC: preferred (if healthy) -> healthy by RTT -> rest."""
    healthy: list[str] = []
    other: list[str] = []
    pref_id = config._rpc_credit_id(preferred) if preferred else None
    pref_ep = None

    for ep in endpoints:
        if pref_id and config._rpc_credit_id(ep) == pref_id and is_endpoint_eligible(ep):
            if pref_ep is None:
                pref_ep = ep
            continue
        if is_endpoint_eligible(ep):
            healthy.append(ep)
        else:
            other.append(ep)

    healthy.sort(key=_health_sort_key)
    result: list[str] = []
    if pref_ep is not None:
        result.append(pref_ep)
    result.extend(healthy)
    result.extend(other)
    return result


def pool_summary(endpoints: list[str], wallet_count: int = 0) -> dict[str, Any]:
    unique = dedupe_endpoints(endpoints)
    counts = {"HEALTHY": 0, "COOLING": 0, "DEGRADED": 0, "EXHAUSTED": 0, "INVALID": 0}
    for ep in unique:
        st = key_status(ep)
        counts[st] = counts.get(st, 0) + 1
    desired = target_shard_count(wallet_count) if wallet_count > 0 else len(unique)
    active = min(counts["HEALTHY"], desired) if wallet_count > 0 else counts["HEALTHY"]
    standby = max(0, counts["HEALTHY"] - active)
    return {
        "total": len(unique),
        "healthy": counts["HEALTHY"],
        "active": active,
        "standby": standby,
        "target_shards": desired,
        "cooling": counts["COOLING"],
        "degraded": counts["DEGRADED"],
        "exhausted": counts["EXHAUSTED"],
        "invalid": counts["INVALID"],
    }


def should_throttle_backfill(endpoints: list[str], wallet_count: int = 0) -> bool:
    """Protect realtime credits: throttle historical backfill when zero standby keys remain."""
    prim = [u for u in endpoints if u not in config.RPC_DEFAULTS]
    if not prim:
        return False
    summary = pool_summary(prim, wallet_count)
    return summary["standby"] == 0 and summary["healthy"] <= max(2, summary["target_shards"] // 2)


def maybe_log_pool_status(endpoints: list[str], wallet_count: int, min_interval_s: float = 300.0) -> None:
    global _last_summary_log_at
    now = time.monotonic()
    if now - _last_summary_log_at < min_interval_s:
        return
    _last_summary_log_at = now
    s = pool_summary(endpoints, wallet_count)
    warn = " [LOW STANDBY!]" if s["standby"] <= 1 else ""
    print(
        f"# helius-pool total={s['total']} active={s['active']}/{s['target_shards']} "
        f"standby={s['standby']} exhausted={s['exhausted']} cooling={s['cooling']} "
        f"degraded={s['degraded']} invalid={s['invalid']}{warn}",
        flush=True,
    )


def _cli_main() -> None:
    """CLI inspector: ``python -m watchers.common.helius_pool [--probe]``."""
    probe = "--probe" in sys.argv[1:]
    # Load rpc.env if SOLANA_RPC_URL is not in env
    env_urls = os.environ.get("SOLANA_RPC_URL", "")
    if not env_urls:
        rpc_env = os.path.join(config.HERE, "rpc.env")
        if os.path.isfile(rpc_env):
            with open(rpc_env) as f:
                for line in f:
                    if line.startswith("SOLANA_RPC_URL="):
                        env_urls = line.split("=", 1)[1].strip().strip('"').strip("'")
    env_eps = [u.strip() for u in env_urls.split(",") if u.strip()]
    file_eps = load_keys_file()
    endpoints = dedupe_endpoints(file_eps + env_eps)
    _ensure_loaded()
    print(f"Keys file : {keys_file_path()} ({len(file_eps)} keys)")
    print(f"State file: {pool_state_path()}")
    print(f"Total unique endpoints: {len(endpoints)}")
    if not endpoints:
        return
    for idx, ep in enumerate(endpoints):
        lbl = endpoint_label(ep)
        st = key_status(ep)
        kid = config._rpc_credit_id(ep)
        rec = _pool_records.get(kid) or {}
        rtt = rec.get("ewma_rtt_ms")
        rtt_str = f"{rtt:.1f}ms" if isinstance(rtt, (int, float)) else "-"
        extra = ""
        if probe:
            t0 = time.perf_counter()
            try:
                out = config.http_json(ep, {"jsonrpc": "2.0", "id": 1, "method": "getSlot", "params": [{"commitment": "confirmed"}]}, timeout=6)
                dt = (time.perf_counter() - t0) * 1000
                if "error" in out:
                    if config.retire_rpc_credit(ep, out["error"]):
                        record_exhausted(ep, str(out["error"]))
                    extra = f" | PROBE ERR: {str(out['error'])[:50]}"
                else:
                    record_success(ep, dt)
                    extra = f" | PROBE OK ({dt:.1f}ms, slot={out.get('result')})"
            except urllib.error.HTTPError as ex:
                dt = (time.perf_counter() - t0) * 1000
                body = ex.read(200).decode("utf-8", errors="replace").strip()
                if ex.code in (401, 403):
                    record_invalid(ep, f"HTTP {ex.code}")
                elif ex.code == 429 and config.retire_rpc_credit(ep, body):
                    record_exhausted(ep, body)
                elif ex.code == 429:
                    record_rate_limited(ep, body)
                extra = f" | PROBE HTTP {ex.code} ({dt:.1f}ms): {body[:50]}"
            except Exception as ex:
                extra = f" | PROBE FAIL: {type(ex).__name__}: {str(ex)[:50]}"
            st = key_status(ep)
        print(f"  #{idx:<2d} {lbl:<18} status={st:<10} rtt={rtt_str:<8} err={rec.get('last_error') or '-'}{extra}")


if __name__ == "__main__":
    _cli_main()
