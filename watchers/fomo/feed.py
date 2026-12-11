"""Feed FOMO: poll prod-api.fomo.family swaps through the local bridge.

The public browser API is the free source of truth. This watcher no longer opens
the paid firehose; it asks `server/fomo-prod/bridge.py` for each watched user's
recent swaps, detects swaps that moved USD into or out of a token, and POSTs the
same idempotent `/api/fomo-watch/trades` body the old socket watcher used.

Polling trades freshness for latency (-~1 minute) but keeps the alert contract:
  swap id -> eventId = "fomo-swap:<id>"
  buy  = outTokenAddress is the token and inTokenAddress is a quote asset
  sell = inTokenAddress is the token and outTokenAddress is a quote asset
  ts -> createdAt (epoch ms)
  tradeUsd -> USD spent/received on the quote leg when the API reports it
  userId/trader -> from the watch list; token/price are optional

Both routes are chain-agnostic: a fill from per-user `/swaps` or from
`/feed/token` (and its `/trades/{tradeId}` detail) uses the same
`fomo-swap:<swap id>` event id, so an EVM fill seen on both is ingested once.
Observed `/swaps` responses have been Solana-only, but no code path assumes
that; any supported `networkId` is mapped normally.

Each user's crawl window starts at the previous successful poll. A poll pages
backwards from the newest swap (`lastSwapIdV2`) only until that wall-clock
bound, then emits every buy and sell inside the window; an inactive user costs
one page instead of walking a stale swap cursor. The first window is the
watcher deploy time (or first sight, for a user added later), so deploying this
watcher does not replay existing swaps as alerts. The bound advances only after
a complete read and ingest; a failed request or POST retries the same window
next cycle. The same walk emits every fill in the window, so a new CA needs no
second crawl; Buy $ / Sell $ are complete for the fills this watcher has seen.

State/heartbeat use FOMO-specific files (`fomo_state.json` / `fomo_heartbeat`)
so a second daemon cannot mask this watcher's liveness.
"""

import asyncio
import base64
import http.client
import itertools
import json
import logging
import math
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any, Literal

from watchers.common import config
from watchers.common.config import _CFG_REFRESH_S, HERE, api_headers

FOMO_PROD_URL = os.environ.get("FOMO_PROD_URL", "http://127.0.0.1:8131").rstrip("/")
FOMO_POLL_INTERVAL_S = max(10, int(os.environ.get("FOMO_POLL_INTERVAL_S", "60")))
FOMO_TIER_POLLING = os.environ.get("FOMO_TIER_POLLING", "off").strip().lower() in ("1", "on", "true", "yes")
FOMO_HOT_WINDOW_S = max(60, int(os.environ.get("FOMO_HOT_WINDOW_S", "86400")))
FOMO_WARM_WINDOW_S = max(FOMO_HOT_WINDOW_S, int(os.environ.get("FOMO_WARM_WINDOW_S", str(7 * 86400))))
FOMO_HOT_INTERVAL_S = max(60, int(os.environ.get("FOMO_HOT_INTERVAL_S", "600")))
FOMO_WARM_INTERVAL_S = max(FOMO_HOT_INTERVAL_S, int(os.environ.get("FOMO_WARM_INTERVAL_S", "1800")))
FOMO_COLD_INTERVAL_S = max(FOMO_WARM_INTERVAL_S, int(os.environ.get("FOMO_COLD_INTERVAL_S", "7200")))
FOMO_CONSECUTIVE_429_LIMIT = max(0, int(os.environ.get("FOMO_CONSECUTIVE_429_LIMIT", "5")))
FOMO_SWAPS_LIMIT = min(100, max(1, int(os.environ.get("FOMO_SWAPS_LIMIT", "100"))))
FOMO_SWAPS_MAX_PAGES = min(200, max(1, int(os.environ.get("FOMO_SWAPS_MAX_PAGES", "50"))))
FOMO_EVM_FEED = os.environ.get("FOMO_EVM_FEED", "on").strip().lower() not in ("0", "off", "false", "no")
FOMO_EVM_FEED_LIMIT = min(100, max(1, int(os.environ.get("FOMO_EVM_FEED_LIMIT", "100"))))
FOMO_EVM_BOOTSTRAP_LOOKBACK_S = max(0, int(os.environ.get("FOMO_EVM_BOOTSTRAP_LOOKBACK_S", "900")))
FOMO_TRACKED_CAS_REFRESH_S = max(30, int(os.environ.get("FOMO_TRACKED_CAS_REFRESH_S", "300")))
FOMO_MONITOR_HEARTBEAT = Path("/root/signal-scan-monitor/heartbeats/fomo")

# Network ids used by prod-api.fomo.family.
_CHAIN_BY_NETWORK = {
    1399811149: "sol",
    8453: "base",
    56: "bsc",
    4663: "robinhood",
    1: "eth",
}
_NETWORK_BY_CHAIN = {chain: nid for nid, chain in _CHAIN_BY_NETWORK.items() if chain != "sol"}

# A swap into one of these assets is a sell, not a buy. EVM addresses are
# compared case-insensitively. These are wrapped-native plus USD/EUR pegs,
# verified on-chain (symbol/decimals) 2026-10-23; Robinhood's canonical
# WETH/USDG are from https://docs.robinhood.com/chain/contracts/ (the
# 0x4200…0006 predeploy has no code on Robinhood, so it is not listed here).
_QUOTE_ASSETS: dict[str, set[str]] = {
    "sol": {
        "So11111111111111111111111111111111111111112",  # WSOL
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",  # USDC
        "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",  # USDT
        "EjmyN6qEC1Tf1JxiG1ae7UTJhUxSwk1TCWNWqxWV4J6o",  # DAI
        "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo",  # PYUSD
        "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA",  # USDS
        "DEkqHyPN7GMRJ5cArtQFAWefqbZb33Hyf6s5iCwjEonT",  # USDe
        "9zNQRsGLjNKwCUU5Gq5LR8beUCPzQMVMqKAi3SSZh54u",  # FDUSD
        "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB",  # USD1
        "ousd2mJsPEckLHcSCDxyKD7NDGARZcfLbDZkKiatYHB",  # OUSD
    },
    "base": {
        "0x4200000000000000000000000000000000000006",  # WETH
        "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",  # USDC
        "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca",  # USDbC
        "0x50c5725949a6f0c72e6c4a641f24049a917db0cb",  # DAI
        "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2",  # USDT
        "0x820c137fa70c8691f0e44dc420a5e53c168921dc",  # USDS
        "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34",  # USDe
        "0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2",  # sUSDe
        "0x417ac0e078398c154edfadd9ef675d30be60af93",  # crvUSD
        "0x368181499736d0c0cc614dbb145e2ec1ac86b8c6",  # LUSD
        "0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42",  # EURC
        "0xb2000000000000000000002feb517dfec7415344",  # OUSD
        "0x03569cc076654f82679c4ba2124d64774781b01d",  # BOLD
        "0x00000000efe302beaa2b3e6e1b18d08d69a9012a",  # AUSD
        "0xd993935e13851dd7517af10687ec7e5022127228",  # apxUSD
        "0x26c358f7c5fedb20a6ddef108cd91efb6b8da0cb",  # USDSM
    },
    "bsc": {
        "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",  # WBNB
        "0x55d398326f99059ff775485246999027b3197955",  # USDT
        "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d",  # USDC
        "0xe9e7cea3dedca5984780bafc599bd69add087d56",  # BUSD
        "0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3",  # DAI
        "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409",  # FDUSD
        "0x40af3827f39d0eacbf4a168f8d4ee67c121d11c9",  # TUSD
        "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d",  # USD1
        "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34",  # USDe
        "0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2",  # sUSDe
        "0x45e51bc23d592eb2dba86da3985299f7895d66ba",  # USDD
        "0x90c97f71e18723b0cf0dfa30ee176ab653e89f40",  # FRAX
        "0xe2fb3f127f5450dee44afe054385d74c392bdef4",  # crvUSD
        "0x0782b6d8c4551b9760e74c0545a9bcd90bdc41e5",  # lisUSD
        "0x4268b8f0b87b6eae5d897996e6b845ddbd99adf3",  # axlUSDC
        "0x12f31b73d812c6bb0d735a218c086d44d5fe5f89",  # EURA
        "0x23e8a70534308a4aaf76fb8c32ec13d17a3bd89e",  # lUSD
        "0x07663837218a003e66310a01596af4bf4e44623d",  # rUSD
        "0x323665443cef804a3b5206103304bd4872ea4253",  # USDV
        "0x524bc91dc82d6b90ef29f76a3ecaabafffd490bc",  # wxUSDT
        "0xf3527ef8de265eaa3716fb312c12847bfba66cef",  # USDX
        "0x7788a3538c5fc7f9c7c8a74eac4c898fc8d87d92",  # sUSDX
        "0x9356086146be5158e98ad827e21b5cf944699894",  # USDa
        "0x73a325103935b0b5e7aa3aca6dba74ad22f82b03",  # sUSDa
        "0xf81ac2e1a0373dde1bce01e2fe694a9b7e3bfcb9",  # XUSD
        "0x5a110fc00474038f6c02e89c707d638602ea44b5",  # USDF
        "0x917af46b3c3c6e1bb7286b9f59637fb7c65851fb",  # asUSDF
        "0xaf44a1e76f56ee12adbb7ba8acd3cbd474888122",  # DUSD
        "0x64748ea3e31d0b7916f0ff91b017b9f404ded8ef",  # cUSDO
        "0xb4818bb69478730ef4e33cc068dd94278e2766cb",  # satUSD
        "0x4f2760b32720f013e900dc92f65480137391199b",  # sUSD1+
        "0xb3b02e4a9fb2bd28cc2ff97b0ab3f6b3ec1ee9d2",  # USDf
        "0x5519a479da8ce3af7f373c16f14870bbeafda265",  # bnbUSD
        "0xd896bf804c01c4c0fa5c42bf6a4b15c465009481",  # SCUSD1
        "0xdd73ea766b80417c0607a3f08e34a0c415d89d56",  # WEUSD
        "0x4772d2e014f9fc3a820c444e3313968e9a5c8121",  # yUSD
        "0x392004bee213f1ff580c867359c246924f21e6ad",  # USDD
        "0x8ba9da757d1d66c58b1ae7e2ed6c04087348a82d",  # sUSDD
        "0xea953ea6634d55dac6697c436b1e81a679db5882",  # USDu
        "0x385c279445581a186a4182a5503094ebb652ec71",  # sUSDu
        "0x61a10e8556bed032ea176330e7f17d6a12a10000",  # UUSD
        "0x0bb150dfa86ea5d7742f07fefcd8e8eda81d64ef",  # USDat
        "0x9cd57d3685e6868cacaa8bdcaaf52cbdebf4fa25",  # sUSDat
        "0xa14556f13516c53ff035858ffd21e1625e7eadfd",  # apyUSD
        "0x6b3788fd6604bbf03c5378d24e57bb334baad4af",  # apxUSD
    },
    "robinhood": {
        "0x0bd7d308f8e1639fab988df18a8011f41eacad73",  # WETH (canonical)
        "0x5fc5360d0400a0fd4f2af552add042d716f1d168",  # USDG (canonical)
        "0xdb81a12de6c0aebeddf2d85d531dd50cac7366ef",  # USDG (18-dec deployment)
        "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34",  # USDe
    },
    "eth": {
        "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",  # WETH
        "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",  # USDC
        "0xdac17f958d2ee523a2206206994597c13d831ec7",  # USDT
        "0x6b175474e89094c44da98b954eedeac495271d0f",  # DAI
        "0xdc035d45d973e3ec169d2276ddab16f1e407384f",  # USDS
        "0x4c9edd5852cd905f086c759e8383e09bff1e68b3",  # USDe
        "0x9d39a5de30e57443bff2a8307a4256c8797a3497",  # sUSDe
        "0x6c3ea9036406852006290770bedfcaba0e23a0e8",  # PYUSD
        "0x8292bb45bf1ee4d140127049757c2e0ff06317ed",  # RLUSD
        "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409",  # FDUSD
        "0x0000000000085d4780b73119b644ae5ecd22b376",  # TUSD
        "0x4f8e5de400de08b164e7421b3ee387f461becd1a",  # USDD
        "0x853d955acef822db058eb8505911ed77f175b99e",  # FRAX
        "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e",  # crvUSD
        "0x5f98805a4e8be255a32880fdec7f6728c6568ba0",  # LUSD
        "0x40d16fc0246ad3160ccc09b8d0d3a2cd28ae6c2f",  # GHO
        "0x865377367054516e17014ccded1e7d814edc9ce4",  # DOLA
        "0x8e870d67f660d95d5be530380d0ec0bd388289e1",  # USDP
        "0x9f6f3991d525015a6f8caf062c83b62fd3ac4436",  # OUSD
        "0x4fabb145d64652a948d72533023f6e7a623c7c53",  # BUSD
        "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c",  # EURC
        "0x1a7e4e63778b4f12a199c062f3efdd288afcbce8",  # EURA (ex-agEUR)
        "0x056fd409e1d7a124bd7017459dfea2f387b6d5cd",  # GUSD
        "0x99d8a9c45b2eca8864373a26d1459e3dff1e17f3",  # MIM
        "0x57ab1ec28d129707052df4df418d58a2d46d5f51",  # sUSD
        "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d",  # USD1
        "0x00000000efe302beaa2b3e6e1b18d08d69a9012a",  # AUSD
        "0x98a878b1cd98131b271883b390f68d2c90674665",  # apxUSD
        "0x888883b5f5d21fb10dfeb70e8f9722b9fb0e5e51",  # EUROP
        "0x8df723295214ea6f21026eeeb4382d475f146f9f",  # EURQ
        "0x50753cfaf86c094925bf976f218d043f8791e408",  # EURR
        "0xe2f2a5c287993345a840db3b0845fbc70f5935a5",  # mUSD
        "0xc83e27f270cce0a3a3a29521173a83f402c1768b",  # USDQ
        "0x7b43e3875440b44613dc3bc08e7763e6da63c8f8",  # USDR
        "0xe343167631d89b6ffc58b88d6b7fb0228795491d",  # USDG
        "0x399b29975cbe313c56269cd5097f5ae097fa2741",  # USDSM
    },
}
_SEEN_MAX = 4096

_HTTP_MAX_ATTEMPTS = 3
_PROD_TIMEOUT_S = max(5, int(os.environ.get("FOMO_PROD_TIMEOUT_S", "40")))
_INGEST_TIMEOUT_S = 5
_RETRYABLE_HTTP = {429, 500, 502, 503, 504}

# Process start is the deploy-time proxy for the first crawl window after a
# fresh or migrated state. It is only used when `deployed_at` is absent.
_PROCESS_STARTED_MS = int(time.time() * 1000)
_deploy_window_ms: int | None = None

DIAGNOSTIC_LOG_PATH = Path(HERE) / "logs" / "fomo-poll.jsonl"
_DIAGNOSTIC_MAX_BYTES = 16 * 1024 * 1024
_DIAGNOSTIC_BACKUPS = 10
_DIAGNOSTIC_SEQUENCE = itertools.count(1)
_DIAGNOSTIC_LOGGER = logging.getLogger("watchers.fomo.diagnostics")
_DIAGNOSTIC_SECRETS: tuple[bytes, ...] = ()
_SENSITIVE_JSON_FIELD = re.compile(
    r'(?i)("(?:api[_-]?key|key|access[_-]?token|service[_-]?token|'
    r'authorization|secret|password|credential)"\s*:\s*)"(?:\\.|[^"\\])*"'
)
_SENSITIVE_QUERY_VALUE = re.compile(
    r'(?i)([?&](?:api[_-]?key|key|access[_-]?token|service[_-]?token|token)=)'
    r'[^&\s"\\]+'
)


class _StrictRotatingFileHandler(RotatingFileHandler):
    """Disable diagnostics without interrupting alert processing on I/O failure."""

    def handleError(self, record: logging.LogRecord) -> None:
        error = sys.exc_info()[1]
        _disable_diagnostics(type(error).__name__ if error else "LogWriteError")

    def doRollover(self) -> None:
        super().doRollover()
        for index in range(self.backupCount + 1):
            path = self.baseFilename if index == 0 else f"{self.baseFilename}.{index}"
            if os.path.exists(path):
                os.chmod(path, 0o600)


_DIAGNOSTIC_WARNING_EMITTED = False


def _warn_diagnostics_unavailable(error_type: str) -> None:
    global _DIAGNOSTIC_WARNING_EMITTED
    if _DIAGNOSTIC_WARNING_EMITTED:
        return
    _DIAGNOSTIC_WARNING_EMITTED = True
    try:
        print(
            f"! fomo diagnostics disabled ({error_type}); trade processing continues",
            file=sys.stderr,
            flush=True,
        )
    except Exception:
        pass


def _disable_diagnostics(error_type: str) -> None:
    for handler in _DIAGNOSTIC_LOGGER.handlers[:]:
        _DIAGNOSTIC_LOGGER.removeHandler(handler)
        try:
            handler.close()
        except Exception:
            pass
    _warn_diagnostics_unavailable(error_type)


def configure_diagnostics(
    path: str | os.PathLike[str] | None = None,
    *,
    secret_values: tuple[str, ...] | list[str] = (),
) -> None:
    """Write timestamped JSONL diagnostics; disable them if setup fails."""
    global _DIAGNOSTIC_SECRETS, _DIAGNOSTIC_WARNING_EMITTED
    _DIAGNOSTIC_SECRETS = tuple(
        secret.encode("utf-8") for secret in secret_values if secret
    )
    _DIAGNOSTIC_WARNING_EMITTED = False
    target = Path(path) if path is not None else Path(DIAGNOSTIC_LOG_PATH)
    handler: _StrictRotatingFileHandler | None = None
    for old_handler in _DIAGNOSTIC_LOGGER.handlers[:]:
        _DIAGNOSTIC_LOGGER.removeHandler(old_handler)
        try:
            old_handler.close()
        except Exception as error:
            _warn_diagnostics_unavailable(type(error).__name__)
    try:
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(target.parent, 0o700)
        handler = _StrictRotatingFileHandler(
            target,
            maxBytes=_DIAGNOSTIC_MAX_BYTES,
            backupCount=_DIAGNOSTIC_BACKUPS,
            encoding="utf-8",
        )
        os.chmod(target, 0o600)
        handler.setFormatter(logging.Formatter("%(message)s"))
        _DIAGNOSTIC_LOGGER.setLevel(logging.INFO)
        _DIAGNOSTIC_LOGGER.propagate = False
        _DIAGNOSTIC_LOGGER.addHandler(handler)
    except Exception as error:
        if handler is not None:
            try:
                handler.close()
            except Exception:
                pass
        _disable_diagnostics(type(error).__name__)


def close_diagnostics() -> None:
    global _DIAGNOSTIC_SECRETS
    for handler in _DIAGNOSTIC_LOGGER.handlers[:]:
        _DIAGNOSTIC_LOGGER.removeHandler(handler)
        try:
            handler.close()
        except Exception as error:
            _warn_diagnostics_unavailable(type(error).__name__)
    _DIAGNOSTIC_SECRETS = ()


def _diagnostic(event: str, *, cycle_id: str | None = None, **fields: Any) -> None:
    if not _DIAGNOSTIC_LOGGER.handlers:
        return
    try:
        row = {
            "timestamp": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace(
                "+00:00", "Z"
            ),
            "event": event,
        }
        if cycle_id is not None:
            row["cycle_id"] = cycle_id
        row.update(fields)
        _DIAGNOSTIC_LOGGER.info(
            json.dumps(row, ensure_ascii=False, separators=(",", ":"))
        )
    except Exception as error:
        _disable_diagnostics(type(error).__name__)


def _diagnostic_payload(raw: Any) -> dict[str, str]:
    """Preserve text or binary responses while masking credential-like values."""
    if isinstance(raw, bytes):
        payload = raw
        for secret in _DIAGNOSTIC_SECRETS:
            payload = payload.replace(secret, b"***")
        payload = re.sub(
            rb'(?i)("(?:api[_-]?key|key|access[_-]?token|service[_-]?token|'
            rb'authorization|secret|password|credential)"\s*:\s*)"(?:\\.|[^"\\])*"',
            rb'\1"***"',
            payload,
        )
        payload = re.sub(
            rb"(?i)([?&](?:api[_-]?key|key|access[_-]?token|service[_-]?token|token)=)"
            rb'[^&\s"\\]+',
            rb"\1***",
            payload,
        )
        return {"encoding": "base64", "data": base64.b64encode(payload).decode("ascii")}
    if isinstance(raw, str):
        payload = raw
        for secret in _DIAGNOSTIC_SECRETS:
            payload = payload.replace(secret.decode("utf-8", "ignore"), "***")
        payload = _SENSITIVE_JSON_FIELD.sub(r'\1"***"', payload)
        payload = _SENSITIVE_QUERY_VALUE.sub(r"\1***", payload)
        return {"encoding": "text", "data": payload}
    return {"encoding": "repr", "data": repr(raw)}


def _new_cycle_id() -> str:
    return f"{time.time_ns()}-{next(_DIAGNOSTIC_SEQUENCE)}"


def _retry_after_seconds(value: str | None) -> float | None:
    if not value:
        return None
    try:
        seconds = float(value)
        return seconds if seconds >= 0 else None
    except ValueError:
        try:
            from email.utils import parsedate_to_datetime
            from datetime import datetime, timezone

            date = parsedate_to_datetime(value)
            if date.tzinfo is None:
                date = date.replace(tzinfo=timezone.utc)
            return max(0.0, (date - datetime.now(timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return None


def _request_bytes_with_retry(
    req: urllib.request.Request,
    on_attempt: Any = None,
    *,
    timeout: float = _INGEST_TIMEOUT_S,
) -> bytes:
    """Read a complete response inside each bounded HTTP/transport attempt."""
    # Bridge GET retries belong to the bridge, not this consumer. Keep the
    # existing bounded retries only for local idempotent ingest POSTs.
    max_attempts = _HTTP_MAX_ATTEMPTS if req.get_method() == "POST" else 1
    for attempt in range(1, max_attempts + 1):
        started = time.monotonic()
        try:
            with urllib.request.urlopen(req, timeout=timeout) as response:
                data = response.read()
                if on_attempt is not None:
                    on_attempt(
                        attempt=attempt,
                        outcome="acknowledged",
                        status_code=getattr(response, "status", 200),
                        duration_ms=round((time.monotonic() - started) * 1000, 3),
                        response=_diagnostic_payload(data),
                    )
                return data
        except urllib.error.HTTPError as ex:
            if on_attempt is not None:
                on_attempt(
                    attempt=attempt,
                    outcome="http_error",
                    status_code=ex.code,
                    duration_ms=round((time.monotonic() - started) * 1000, 3),
                )
            if ex.code not in _RETRYABLE_HTTP or attempt == max_attempts:
                raise
            delay = min(0.5 * (2 ** (attempt - 1)), 2.0)
            retry_after = _retry_after_seconds(ex.headers.get("Retry-After"))
            if retry_after is not None:
                delay = max(delay, retry_after)
        except (
            urllib.error.URLError,
            TimeoutError,
            http.client.IncompleteRead,
        ) as ex:
            if on_attempt is not None:
                on_attempt(
                    attempt=attempt,
                    outcome="transport_error",
                    error_type=type(ex).__name__,
                    duration_ms=round((time.monotonic() - started) * 1000, 3),
                )
            if attempt == max_attempts:
                raise
            delay = min(0.5 * (2 ** (attempt - 1)), 2.0)
        time.sleep(delay)
    raise RuntimeError("unreachable retry state")


STATE_PATH = os.path.join(HERE, "fomo_state.json")
HEARTBEAT = os.path.join(HERE, "fomo_heartbeat")

# eventId emitted — replay/restart can show the same swap again; clear-all at cap.
_seen: set[str] = set()
# Watch list loaded from GET /api/fomo-users; refreshed every ~300s so UI changes
# take effect without a restart.
_wl: dict[str, Any] = {"users": [], "next": 0.0, "skipped": 0}
# EVM activity is exposed per token by /feed/token. Per-user /swaps is handled
# chain-agnostically too, so an EVM fill that appears there is ingested
# normally; both routes share the `fomo-swap:<id>` event id, so a fill seen on
# both is ingested once. Refresh the tracked EVM CAs from the API so the feed
# pass follows the dashboard state.
_evm: dict[str, Any] = {"cas": [], "next": 0.0}


def _beat() -> None:
    for path in (HEARTBEAT, FOMO_MONITOR_HEARTBEAT):
        try:
            open(path, "w").close()
        except OSError:
            pass


def _last_opposite_swaps_evidence(path: Path, status: str) -> dict[str, Any] | None:
    try:
        with path.open("rb") as stream:
            raw = stream.read(513)  # Our two flat observations fit in 512 bytes.
        if len(raw) > 512:
            raise ValueError("oversized swaps evidence")
        record = json.loads(raw)
    except FileNotFoundError:
        return None
    except ValueError as error:
        logging.getLogger(__name__).warning("Ignoring unreadable FOMO swaps history: %s", error)
        return None

    if not isinstance(record, dict):
        return None
    candidate = record.get("previous") if record.get("status") == status else record
    opposite = "all_429" if status == "read_ok" else "read_ok"
    if not isinstance(candidate, dict) or candidate.get("status") != opposite:
        return None
    at_ms, users = candidate.get("atMs"), candidate.get("users")
    if type(at_ms) is not int or at_ms <= 0 or type(users) is not int or users <= 0:
        return None
    return {"status": opposite, "atMs": at_ms, "users": users}


def _publish_swaps_evidence(status: Literal["all_429", "read_ok"], users: int) -> None:
    destination = Path(f"{FOMO_MONITOR_HEARTBEAT}.swaps.json")
    temporary: Path | None = None
    try:
        record: dict[str, Any] = {"status": status, "atMs": time.time_ns() // 1_000_000, "users": users}
        previous = _last_opposite_swaps_evidence(destination, status)
        if previous is not None:
            record["previous"] = previous
        with tempfile.NamedTemporaryFile(mode="w", dir=destination.parent, delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(record, stream)
            os.fchmod(stream.fileno(), 0o644)  # Readable from the monitor's read-only mount.
        os.replace(temporary, destination)
    except OSError as error:
        logging.getLogger(__name__).warning("Cannot publish FOMO swaps evidence: %s", error)
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError as cleanup_error:
                logging.getLogger(__name__).warning("Cannot remove temporary FOMO swaps evidence: %s", cleanup_error)


@dataclass
class _SwapsCycleEvidence:
    users: int
    first_page_429s: int = 0
    consecutive_429s: int = 0
    read_seen: bool = False
    bridge_unavailable: bool = False
    rate_limited_abort: bool = False

    def page_read(self) -> None:
        self.consecutive_429s = 0
        if not self.read_seen:
            self.read_seen = True
            _publish_swaps_evidence("read_ok", self.users)


def _canonical_event_id(value: str) -> str:
    """Map legacy event ids to the one swap-id namespace.

    The feed used to write `fomo-feed:<swap id>`; it now shares
    `fomo-swap:<swap id>` with /swaps. Very old state files may also hold the
    bare swap id. Normalize all three forms so a cutover cannot replay a fill.
    """
    prefix = "fomo-feed:"
    if value.startswith(prefix):
        return f"fomo-swap:{value[len(prefix):]}"
    if value.startswith("fomo-swap:"):
        return value
    return f"fomo-swap:{value}"


def load_state() -> dict[str, Any]:
    """{emitted, last_ts, seen[], deployed_at, crawl_at{}, first_seen_at{}} —
    corrupt/missing file => empty state."""
    global _seen, _deploy_window_ms
    try:
        st = json.load(open(STATE_PATH))
        if not isinstance(st, dict):
            st = {}
    except Exception:
        st = {}
    # Canonicalize event ids written before /swaps and the feed shared one
    # namespace. Without this, `fomo-feed:<swap id>` would look unseen when the
    # feed re-reads its cursor item or expands a trade's older fills.
    _seen = {_canonical_event_id(e) for e in (st.get("seen") or []) if isinstance(e, str)}
    # A missing deploy stamp means this is the first run of the window crawler
    # (fresh install or upgrade): anchor the first window here instead of
    # replaying history the old swap cursor pointed at.
    if _num(st.get("deployed_at")) is None:
        st["deployed_at"] = _PROCESS_STARTED_MS
        _deploy_window_ms = _PROCESS_STARTED_MS
    st.pop("cursors", None)
    st.pop("backfills", None)
    for key in ("crawl_at", "first_seen_at"):
        if not isinstance(st.get(key), dict):
            st[key] = {}
    return st


def save_state(st: dict[str, Any]) -> None:
    """Atomic state write, bounded dedupe set, private mode."""
    st = {**st, "seen": list(_seen)[-_SEEN_MAX:]}
    directory = os.path.dirname(STATE_PATH) or "."
    os.makedirs(directory, exist_ok=True)
    temporary_path = ""
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=directory, delete=False
        ) as temporary:
            json.dump(st, temporary)
            temporary.flush()
            os.fsync(temporary.fileno())
            temporary_path = temporary.name
        os.chmod(temporary_path, 0o600)
        os.replace(temporary_path, STATE_PATH)
    except OSError as error:
        print(f"  ! fomo state: {type(error).__name__}", file=sys.stderr)
        try:
            if temporary_path:
                os.unlink(temporary_path)
        except OSError:
            pass


def refresh_watch_list(st: dict[str, Any], force: bool = False) -> None:
    """GET {api}/api/fomo-users → identities. Fail-soft: keep the previous list.

    An identity's first sight anchors its first crawl window. When this process
    just initialized `deployed_at`, every user on the initial list starts at
    deploy time instead of at a slightly later refresh timestamp.
    """
    global _deploy_window_ms
    if not force and time.time() < _wl["next"]:
        return
    _wl["next"] = time.time() + _CFG_REFRESH_S
    try:
        req = urllib.request.Request(
            f"{config._api_url}/api/fomo-users", headers=api_headers()
        )
        data = json.loads(_request_bytes_with_retry(req))
        users: list[dict[str, str]] = []
        seen: set[str] = set()
        skipped = 0
        for entry in data if isinstance(data, list) else []:
            if not isinstance(entry, dict):
                continue
            uid = entry.get("userId") if isinstance(entry.get("userId"), str) else ""
            handle = entry.get("handle") if isinstance(entry.get("handle"), str) else ""
            # prod /swaps and /balances reject handles with HTTP 400; polling a
            # handle-only row every cycle would only log noise.
            if not uid:
                skipped += 1
                continue
            if uid in seen:
                continue
            seen.add(uid)
            users.append({"identity": uid, "userId": uid, "handle": handle})
        first_seen = st.setdefault("first_seen_at", {})
        seed_ms = (
            _deploy_window_ms
            if _deploy_window_ms is not None
            else int(time.time() * 1000)
        )
        added = False
        for user in users:
            if user["identity"] not in first_seen:
                first_seen[user["identity"]] = seed_ms
                added = True
        if added:
            save_state(st)
        if users != _wl["users"] or skipped != _wl.get("skipped"):
            suffix = f", skipped {skipped} without userId" if skipped else ""
            print(f"# fomo watch list: {len(users)} user(s){suffix}", flush=True)
        _wl["users"] = users
        _wl["skipped"] = skipped
        _deploy_window_ms = None
    except Exception as ex:
        print(f"  ! fomo-users: {type(ex).__name__}: {str(ex)[:60]}", file=sys.stderr)


def refresh_evm_cas(force: bool = False) -> None:
    """GET {api}/api/tracked-cas → active EVM CAs. Fail-soft: keep the old list."""
    if not FOMO_EVM_FEED:
        return
    if not force and time.time() < _evm["next"]:
        return
    _evm["next"] = time.time() + FOMO_TRACKED_CAS_REFRESH_S
    try:
        req = urllib.request.Request(
            f"{config._api_url}/api/tracked-cas", headers=api_headers()
        )
        data = json.loads(_request_bytes_with_retry(req))
        rows: list[dict[str, str]] = []
        seen: set[str] = set()
        for entry in data if isinstance(data, list) else []:
            if not isinstance(entry, dict):
                continue
            chain = entry.get("chain")
            address = entry.get("address")
            if chain not in _NETWORK_BY_CHAIN or not isinstance(address, str) or not address:
                continue
            if entry.get("status") == "inactive":
                continue
            key = f"{chain}:{address}"
            if key in seen:
                continue
            seen.add(key)
            rows.append({"chain": chain, "address": address})
        if rows != _evm["cas"]:
            print(f"# fomo EVM feed: {len(rows)} tracked CA(s)", flush=True)
        _evm["cas"] = rows
    except Exception as ex:
        print(f"  ! fomo tracked-cas: {type(ex).__name__}: {str(ex)[:60]}", file=sys.stderr)


def _str(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _num(value: Any) -> float | None:
    if isinstance(value, str) and value.strip():
        try:
            value = float(value)
        except ValueError:
            return None
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return float(value)
    return None


def _ms(value: Any) -> int | None:
    number = _num(value)
    if number is not None:
        milliseconds = number * 1000 if number < 10_000_000_000 else number
        return int(milliseconds) if milliseconds > 0 else None
    if isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        milliseconds = int(parsed.timestamp() * 1000)
        return milliseconds if milliseconds > 0 else None
    return None


def _chain(network_id: Any) -> str | None:
    number = _num(network_id)
    return _CHAIN_BY_NETWORK.get(int(number)) if number is not None else None


def _is_quote_asset(chain: str, address: str) -> bool:
    assets = _QUOTE_ASSETS.get(chain)
    if not assets:
        return False
    return address in assets or (chain != "sol" and address.lower() in assets)


def _swap_body(
    swap: dict[str, Any],
    user: dict[str, str],
) -> tuple[dict[str, Any] | None, str | None]:
    """Map one prod swap to the fomo-watch body, or the exact skip reason."""
    swap_id = _str(swap.get("id"))
    if swap_id is None:
        return None, "missing_swap_id"
    at = _ms(swap.get("createdAt"))
    if at is None:
        return None, "invalid_timestamp"
    token_in = _str(swap.get("inTokenAddress"))
    token_out = _str(swap.get("outTokenAddress"))
    if token_in is None or token_out is None:
        return None, "missing_token_address"

    fallback_network = swap.get("networkId")
    in_network = swap.get("inNetworkId") or fallback_network
    out_network = swap.get("outNetworkId") or fallback_network
    in_chain = _chain(in_network)
    out_chain = _chain(out_network)
    if in_chain is None or out_chain is None:
        return None, "unsupported_chain"

    in_quote = _is_quote_asset(in_chain, token_in)
    out_quote = _is_quote_asset(out_chain, token_out)
    if in_quote == out_quote:
        return None, "unclassified_pair"

    if in_quote:
        kind, chain, ca = "buy", out_chain, token_out
        usd = _num(swap.get("humanUsdAmountIn"))
        amount = _num(swap.get("outHumanAmount"))
    else:
        kind, chain, ca = "sell", in_chain, token_in
        usd = _num(swap.get("humanUsdAmountOut"))
        amount = _num(swap.get("inHumanAmount"))

    body: dict[str, Any] = {
        "eventId": f"fomo-swap:{swap_id}",
        "type": kind,
        "tokenAddress": ca,
        "chain": chain,
        "ts": at,
    }
    if user.get("userId"):
        body["userId"] = user["userId"]
    if user.get("handle"):
        body["trader"] = user["handle"]
    if usd is not None and usd > 0:
        body["tradeUsd"] = usd
        if amount is not None and amount > 0:
            price = usd / amount
            if math.isfinite(price) and price > 0:
                body["price"] = price
    return body, None


def _feed_body(
    item: dict[str, Any],
    chain: str,
    ca: str,
) -> tuple[dict[str, Any] | None, str | None]:
    """Map one /feed/token item to the fomo-watch body, or the skip reason."""
    kind = item.get("type")
    if kind not in ("swap_buy", "swap_sell"):
        return None, "not_swap"
    feed_id = _str(item.get("id"))
    if feed_id is None:
        return None, "missing_feed_id"
    at = _ms(item.get("createdAt"))
    if at is None:
        return None, "invalid_timestamp"
    user_id = _str(item.get("userId"))
    if user_id is None:
        return None, "missing_user_id"
    usd = _num(item.get("usdAmount"))
    price = _num(item.get("price"))
    body: dict[str, Any] = {
        "eventId": f"fomo-swap:{feed_id}",
        "type": "buy" if kind == "swap_buy" else "sell",
        "tokenAddress": ca,
        "chain": chain,
        "ts": at,
        "userId": user_id,
    }
    handle = _str(item.get("userHandle"))
    if handle:
        body["trader"] = handle
    if usd is not None and usd > 0:
        body["tradeUsd"] = usd
        # A buy's size is also its entry size for the tracked-CA gate.
        if kind == "swap_buy":
            body["usdValue"] = usd
    if price is not None and price > 0:
        body["price"] = price
    return body, None


def _trade_swap_body(
    swap: dict[str, Any],
    item: dict[str, Any],
    chain: str,
    ca: str,
) -> tuple[dict[str, Any] | None, str | None]:
    """Map one swap inside a FOMO trade detail to an EVM feed body.

    The trade detail returns every fill that built the position, including the
    buy before a sell. A feed item's id is the swap id, so every fill uses the
    same `fomo-swap:<id>` event id as the per-user /swaps route; a fill seen on
    both routes is ingested once.
    """
    swap_id = _str(swap.get("id"))
    if swap_id is None:
        return None, "missing_swap_id"
    user = {"userId": _str(item.get("userId")) or "", "handle": _str(item.get("userHandle")) or ""}
    body, reason = _swap_body(swap, user)
    if body is None:
        return None, reason
    if body["chain"] != chain or not _same_token(body["tokenAddress"], ca, chain):
        return None, "other_token"
    body["provenance"] = "historical"
    body["eventId"] = f"fomo-swap:{swap_id}"
    if body["type"] == "buy" and "tradeUsd" in body:
        body["usdValue"] = body["tradeUsd"]
    return body, None


def _fetch_trade_swaps(trade_id: str, cycle_id: str) -> list[dict[str, Any]] | None:
    """GET /trades/{tradeId} through the bridge; return its full swap list."""
    url = f"{FOMO_PROD_URL}/trades/{urllib.parse.quote(trade_id, safe='')}"
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    try:
        data = _request_bytes_with_retry(req, timeout=_PROD_TIMEOUT_S)
        payload = json.loads(data)
    except Exception as ex:
        _diagnostic(
            "evm_trade_failure",
            cycle_id=cycle_id,
            trade_id=trade_id,
            error_type=type(ex).__name__,
        )
        return None
    if not isinstance(payload, dict) or payload.get("success") is not True:
        _diagnostic(
            "evm_trade_failure",
            cycle_id=cycle_id,
            trade_id=trade_id,
            error_type="invalid_envelope",
        )
        return None
    response = payload.get("responseObject")
    swaps = response.get("swaps") if isinstance(response, dict) else None
    if not isinstance(swaps, list):
        _diagnostic(
            "evm_trade_failure",
            cycle_id=cycle_id,
            trade_id=trade_id,
            error_type="invalid_payload",
        )
        return None
    return [swap for swap in swaps if isinstance(swap, dict)]


def _fetch_token_feed(
    chain: str,
    ca: str,
    cycle_id: str,
) -> list[dict[str, Any]] | None:
    network_id = _NETWORK_BY_CHAIN.get(chain)
    if network_id is None:
        return None
    url = (
        f"{FOMO_PROD_URL}/feed/token?tokenAddress={urllib.parse.quote(ca, safe='')}"
        f"&networkId={network_id}&limit={FOMO_EVM_FEED_LIMIT}"
    )
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    try:
        data = _request_bytes_with_retry(req, timeout=_PROD_TIMEOUT_S)
        payload = json.loads(data)
    except Exception as ex:
        _diagnostic(
            "evm_feed_failure",
            cycle_id=cycle_id,
            chain=chain,
            ca=ca,
            error_type=type(ex).__name__,
            status_code=getattr(ex, "code", None),
        )
        return None
    if not isinstance(payload, dict) or payload.get("success") is not True:
        _diagnostic("evm_feed_failure", cycle_id=cycle_id, chain=chain, ca=ca, error_type="invalid_envelope")
        return None
    response = payload.get("responseObject")
    items = response.get("items") if isinstance(response, dict) else None
    if not isinstance(items, list):
        _diagnostic("evm_feed_failure", cycle_id=cycle_id, chain=chain, ca=ca, error_type="invalid_payload")
        return None
    return [item for item in items if isinstance(item, dict)]


def _poll_evm_ca(
    row: dict[str, str],
    watched: set[str],
    st: dict[str, Any],
    cycle_id: str,
) -> tuple[int, int, bool]:
    """Poll one tracked EVM CA's token feed. Returns (emitted, page size, ok)."""
    chain, ca = row["chain"], row["address"]
    items = _fetch_token_feed(chain, ca, cycle_id)
    if items is None:
        return 0, 0, False
    page: list[tuple[int, dict[str, Any]]] = []
    for item in items:
        at = _ms(item.get("createdAt"))
        if at is not None:
            page.append((at, item))
    page.sort(key=lambda pair: (pair[0], str(pair[1].get("id") or "")))

    key = f"{chain}:{ca}"
    cursors = st.setdefault("evm_cursors", {})
    cursor = _num(cursors.get(key))
    bootstrapping = cursor is None
    if cursor is None:
        # Bootstrap skips old history, but keeps a short grace window anchored
        # to NOW: when a watched buy pulls a new CA into tracking, its recent
        # buy must be ingested. A dormant CA whose whole page is old must stay
        # silent rather than replaying months-old fills.
        if page and FOMO_EVM_BOOTSTRAP_LOOKBACK_S > 0:
            cursor = float(max(0, int(time.time() * 1000) - FOMO_EVM_BOOTSTRAP_LOOKBACK_S * 1000))
        else:
            cursor = float(page[-1][0] + 1) if page else float(int(time.time() * 1000))
        cursors[key] = cursor
        save_state(st)
        _diagnostic("evm_bootstrap", cycle_id=cycle_id, chain=chain, ca=ca, cursor=int(cursor))

    emitted = 0
    changed = False
    trade_cache: dict[str, list[dict[str, Any]] | None] = {}
    for at, item in page:
        if at < cursor:
            continue
        body, reason = _feed_body(item, chain, ca)
        if body is None:
            cursor = float(at)
            changed = True
            _diagnostic(
                "evm_feed_decision",
                cycle_id=cycle_id,
                chain=chain,
                ca=ca,
                decision="ignored",
                reason=reason,
                feed_id=item.get("id"),
            )
            continue
        body["provenance"] = "historical" if bootstrapping else "cursor"
        # The token feed is not user-scoped: keep only watched traders.
        if body.get("userId") not in watched:
            cursor = float(at)
            changed = True
            continue

        # One feed item is one fill, but its trade carries the whole position:
        # the earlier buy before this sell (and any other fills on this CA).
        # Fetch the trade once and ingest every matching swap, so Buy $/Sell $
        # see both directions instead of only the fill that happened to page in.
        bodies = [body]
        detail_failed = False
        trade_id = _str(item.get("tradeId"))
        if trade_id:
            if trade_id not in trade_cache:
                trade_cache[trade_id] = _fetch_trade_swaps(trade_id, cycle_id)
            swaps = trade_cache[trade_id]
            if swaps is None:
                # Post the one fill we have, but do NOT advance the cursor:
                # the trade's earlier buy/sell must be retried, and a newer
                # feed item must not bury it.
                detail_failed = True
            else:
                derived: list[dict[str, Any]] = []
                derived_ids: set[str] = set()
                for swap in swaps:
                    candidate, _reason = _trade_swap_body(swap, item, chain, ca)
                    if candidate is None or candidate["eventId"] in derived_ids:
                        continue
                    derived_ids.add(candidate["eventId"])
                    derived.append(candidate)
                if derived:
                    # The current feed fill should be in the trade detail; if
                    # it is not, keep the feed-mapped body as a fallback.
                    if body["eventId"] not in derived_ids:
                        derived.append(body)
                    for candidate in derived:
                        if candidate["eventId"] == body["eventId"]:
                            candidate["provenance"] = "historical" if bootstrapping else "cursor"
                    bodies = derived

        failed = False
        for candidate in bodies:
            event_id = candidate["eventId"]
            if event_id in _seen:
                continue
            if not post_fomo_trade(candidate, cycle_id=cycle_id, st=st):
                _diagnostic(
                    "evm_feed_decision",
                    cycle_id=cycle_id,
                    chain=chain,
                    ca=ca,
                    decision="not_persisted",
                    reason="ingest_failed",
                    event_id=event_id,
                )
                failed = True
                break
            _dedupe(event_id)
            emitted += 1
            st["last_ts"] = max(st.get("last_ts") or 0, at)
            st["emitted"] = int(st.get("emitted") or 0) + 1
            save_state(st)
            _diagnostic(
                "evm_feed_decision",
                cycle_id=cycle_id,
                chain=chain,
                ca=ca,
                decision="ingest_acknowledged",
                reason="ingested",
                event_id=event_id,
            )
            print(
                f"# fomo {candidate['type']} {candidate.get('trader') or candidate.get('userId', '')[:8]}"
                f" {chain} {ca[:10]}… ${candidate.get('tradeUsd', 0):,.0f}"
                f"  evt {event_id[:18]}…",
                flush=True,
            )
        if failed or detail_failed:
            break  # keep the cursor so this feed item retries next cycle
        cursor = float(at)
        changed = True

    if changed:
        cursors[key] = cursor
        save_state(st)
    return emitted, len(page), True


def _poll_evm_feed(st: dict[str, Any], cycle_id: str) -> int:
    """Poll token feeds for tracked EVM CAs and keep watched-user swaps."""
    if not FOMO_EVM_FEED:
        return 0
    cas = list(_evm["cas"])
    watched = {str(u.get("userId")) for u in _wl["users"] if u.get("userId")}
    posted = 0
    errors = 0
    events = 0
    for row in cas:
        try:
            emitted, page_size, ok = _poll_evm_ca(row, watched, st, cycle_id)
        except Exception as ex:
            errors += 1
            _diagnostic(
                "evm_feed_failure",
                cycle_id=cycle_id,
                chain=row.get("chain"),
                ca=row.get("address"),
                error_type=type(ex).__name__,
            )
            continue
        if not ok:
            errors += 1
            continue
        posted += emitted
        events += page_size
    if errors:
        print(
            f"  ! fomo EVM feed: {errors}/{len(cas)} CA(s) failed",
            file=sys.stderr,
        )
    _diagnostic(
        "evm_feed_cycle",
        cycle_id=cycle_id,
        cas=len(cas),
        watched_users=len(watched),
        page_items=events,
        posted=posted,
        errors=errors,
    )
    return posted


def _dedupe(event_id: str) -> bool:
    """True = first sighting. Bounded like the other watchers: clear-all at cap."""
    event_id = _canonical_event_id(event_id)
    if event_id in _seen:
        return False
    if len(_seen) > _SEEN_MAX:
        _seen.clear()
    _seen.add(event_id)
    return True


def post_fomo_trade(
    body: dict[str, Any],
    *,
    st: dict[str, Any],
    cycle_id: str | None = None,
) -> bool:
    """POST one idempotent event and log each attempt without auth headers."""
    try:
        req = urllib.request.Request(
            f"{config._api_url}/api/fomo-watch/trades",
            data=json.dumps(body).encode(),
            headers=api_headers(),
        )

        def log_attempt(**details: Any) -> None:
            _diagnostic(
                "ingest_attempt",
                cycle_id=cycle_id,
                event_id=body["eventId"],
                **details,
            )

        _request_bytes_with_retry(req, on_attempt=log_attempt)
        return True
    except urllib.error.HTTPError as ex:
        _diagnostic(
            "ingest_failure",
            cycle_id=cycle_id,
            event_id=body["eventId"],
            error_type=type(ex).__name__,
            status_code=ex.code,
        )
        if ex.code == 404:
            print(
                f"  ! ingest 404 ({body.get('trader') or body.get('userId')})"
                " — watch list stale, refresh",
                file=sys.stderr,
            )
            refresh_watch_list(st, force=True)
        else:
            print(f"  ! fomo-trade HTTP {ex.code}", file=sys.stderr)
        return False
    except Exception as ex:
        _diagnostic(
            "ingest_failure",
            cycle_id=cycle_id,
            event_id=body["eventId"],
            error_type=type(ex).__name__,
        )
        print(f"  ! fomo-trade: {type(ex).__name__}: {str(ex)[:60]}", file=sys.stderr)
        return False


def _fetch_swaps(
    identity: str,
    cycle_id: str,
    *,
    stop_at_ms: int | float | None = None,
    max_pages: int = 1,
    evidence: _SwapsCycleEvidence | None = None,
) -> tuple[list[dict[str, Any]], bool] | None:
    """Fetch newest-first swap pages, walking back to `stop_at_ms`.

    Returns (swaps, truncated). `truncated` means the page cap was reached
    before the requested timestamp, so the caller must not treat the result as
    complete. A `None` result is a failed request: preserve the cursor.
    """
    swaps: list[dict[str, Any]] = []
    seen: set[str] = set()
    after: str | None = None
    has_next = False

    for page_index in range(max_pages):
        query = {"limit": str(FOMO_SWAPS_LIMIT)}
        if after is not None:
            query["lastSwapIdV2"] = after
        url = (
            f"{FOMO_PROD_URL}/v2/users/{urllib.parse.quote(identity, safe='')}"
            f"/swaps?{urllib.parse.urlencode(query)}"
        )
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        try:
            data = _request_bytes_with_retry(req, timeout=_PROD_TIMEOUT_S)
            payload = json.loads(data)
        except Exception as ex:
            # A bridge GET has exactly one attempt. A first-page 429 ends
            # this user's crawl without any other swaps call for that user.
            if evidence is not None and isinstance(ex, urllib.error.HTTPError):
                if page_index == 0 and ex.code == 429:
                    evidence.first_page_429s += 1
                    evidence.consecutive_429s += 1
                    if FOMO_CONSECUTIVE_429_LIMIT > 0 and evidence.consecutive_429s >= FOMO_CONSECUTIVE_429_LIMIT:
                        evidence.rate_limited_abort = True
                elif ex.code == 503:
                    evidence.bridge_unavailable = True
            _diagnostic(
                "swaps_fetch_failure",
                cycle_id=cycle_id,
                identity=identity,
                page=page_index + 1,
                error_type=type(ex).__name__,
                status_code=getattr(ex, "code", None),
            )
            print(f"  ! fomo swaps {identity[:8]}…: {type(ex).__name__}", file=sys.stderr)
            return None
        if not isinstance(payload, dict) or payload.get("success") is not True:
            _diagnostic(
                "swaps_fetch_failure",
                cycle_id=cycle_id,
                identity=identity,
                page=page_index + 1,
                error_type="invalid_envelope",
            )
            return None
        response = payload.get("responseObject")
        raw_swaps = response.get("swaps") if isinstance(response, dict) else None
        if not isinstance(raw_swaps, list):
            _diagnostic(
                "swaps_fetch_failure",
                cycle_id=cycle_id,
                identity=identity,
                page=page_index + 1,
                error_type="invalid_payload",
            )
            return None

        page_swaps = [swap for swap in raw_swaps if isinstance(swap, dict)]
        if evidence is not None and len(page_swaps) == len(raw_swaps):
            evidence.page_read()
        seen_before = len(swaps)
        for swap in page_swaps:
            swap_id = _str(swap.get("id"))
            if swap_id is not None:
                if swap_id in seen:
                    continue
                seen.add(swap_id)
            swaps.append(swap)
        # A page that only repeated rows cannot make progress; stop rather than
        # spend the remaining page budget on the same cursor.
        if page_swaps and len(swaps) == seen_before:
            return swaps, False

        has_next = response.get("hasNextPage") is True
        last_id = _str(page_swaps[-1].get("id")) if page_swaps else None
        if not has_next or last_id is None:
            return swaps, False

        timestamps = [
            at for at in (_ms(swap.get("createdAt")) for swap in page_swaps)
            if at is not None
        ]
        oldest = min(timestamps) if timestamps else None
        if stop_at_ms is not None and oldest is not None and oldest < stop_at_ms:
            return swaps, False
        after = last_id

    return swaps, has_next


def _same_token(left: str, right: str, chain: str) -> bool:
    if left == right:
        return True
    return chain != "sol" and left.lower() == right.lower()


def _user_bound_ms(identity: str, st: dict[str, Any]) -> int:
    """Start of this user's current crawl window."""
    for key in ("crawl_at", "first_seen_at"):
        value = _num((st.get(key) or {}).get(identity))
        if value is not None:
            return int(value)
    deployed = _num(st.get("deployed_at"))
    return int(deployed) if deployed is not None else _PROCESS_STARTED_MS


def _user_tier_interval_ms(identity: str, st: dict[str, Any], now_ms: int) -> tuple[str, int]:
    """Return (tier_name, min_poll_interval_ms) based on latest trade recency."""
    ref_ms = _num((st.get("last_trade_at") or {}).get(identity))
    if ref_ms is None:
        ref_ms = _num((st.get("first_seen_at") or {}).get(identity))
    if ref_ms is None:
        return "hot", FOMO_HOT_INTERVAL_S * 1000
    idle_s = max(0.0, (now_ms - ref_ms) / 1000.0)
    if idle_s <= FOMO_HOT_WINDOW_S:
        return "hot", FOMO_HOT_INTERVAL_S * 1000
    if idle_s <= FOMO_WARM_WINDOW_S:
        return "warm", FOMO_WARM_INTERVAL_S * 1000
    return "cold", FOMO_COLD_INTERVAL_S * 1000


def _user_is_due(identity: str, st: dict[str, Any], now_ms: int) -> bool:
    if not FOMO_TIER_POLLING:
        return True
    last_crawl = _num((st.get("crawl_at") or {}).get(identity))
    if last_crawl is None:
        return True
    _, interval_ms = _user_tier_interval_ms(identity, st, now_ms)
    return (now_ms - last_crawl) >= interval_ms


def _poll_user(
    user: dict[str, str], st: dict[str, Any], cycle_id: str, evidence: _SwapsCycleEvidence | None = None,
) -> int:
    """Poll one user's swaps for the window since the previous crawl."""
    identity = user["identity"]
    started_ms = int(time.time() * 1000)
    since_ms = _user_bound_ms(identity, st)
    fetched = _fetch_swaps(
        identity,
        cycle_id,
        stop_at_ms=since_ms,
        max_pages=FOMO_SWAPS_MAX_PAGES,
        evidence=evidence,
    )
    if fetched is None:
        return 0
    swaps, truncated = fetched

    page: list[tuple[int, dict[str, Any]]] = []
    for swap in swaps:
        at = _ms(swap.get("createdAt"))
        if at is not None:
            page.append((at, swap))
    page.sort(key=lambda item: item[0])

    if truncated:
        # Do not advance past swaps we did not read. The next cycle retries the
        # same window; a partial ingest would silently lose old fills.
        _diagnostic(
            "swaps_truncated",
            cycle_id=cycle_id,
            identity=identity,
            window_ms=since_ms,
            pages=max(1, FOMO_SWAPS_MAX_PAGES),
        )
        return 0

    emitted = 0
    complete = True
    for at, swap in page:
        # Inclusive lower bound: several fills can share one millisecond, and the
        # previous poll also started at this instant. `_seen` skips duplicates.
        if at < since_ms:
            continue
        body, reason = _swap_body(swap, user)
        if body is None:
            _diagnostic(
                "swap_decision",
                cycle_id=cycle_id,
                identity=identity,
                decision="ignored",
                reason=reason,
                swap_id=swap.get("id"),
            )
            continue
        body["provenance"] = "cursor"
        event_id = body["eventId"]
        if event_id in _seen:
            continue
        if not post_fomo_trade(body, cycle_id=cycle_id, st=st):
            _diagnostic(
                "swap_decision",
                cycle_id=cycle_id,
                identity=identity,
                decision="not_persisted",
                reason="ingest_failed",
                event_id=event_id,
            )
            complete = False
            break  # keep this window so the failed swap and later ones retry
        _dedupe(event_id)
        emitted += 1
        st["last_ts"] = max(st.get("last_ts") or 0, at)
        st["emitted"] = int(st.get("emitted") or 0) + 1
        save_state(st)
        _diagnostic(
            "swap_decision",
            cycle_id=cycle_id,
            identity=identity,
            decision="ingest_acknowledged",
            reason="ingested",
            event_id=event_id,
        )
        print(
            f"# fomo {body['type']} {body.get('trader') or body.get('userId') or identity[:8]}"
            f" {body['chain']} {body['tokenAddress'][:10]}…"
            f" ${body.get('tradeUsd', 0):,.0f}  evt {event_id[:18]}…",
            flush=True,
        )

    if page:
        newest_swap_at = page[-1][0]
        last_trades = st.setdefault("last_trade_at", {})
        prev_trade_at = _num(last_trades.get(identity))
        if prev_trade_at is None or newest_swap_at > prev_trade_at:
            last_trades[identity] = newest_swap_at

    if complete:
        st.setdefault("crawl_at", {})[identity] = started_ms
        save_state(st)

    return emitted


async def _beat_loop() -> None:
    while True:
        _beat()
        await asyncio.sleep(30)


async def _poll_loop(st: dict[str, Any], once: bool) -> None:
    first = True
    loop = asyncio.get_running_loop()
    while True:
        cycle_started_at = loop.time()
        try:
            await asyncio.to_thread(refresh_watch_list, st, force=first)
            users = list(_wl["users"])
            now_ms = int(time.time() * 1000)
            due_users = [user for user in users if _user_is_due(user["identity"], st, now_ms)]
            evidence = _SwapsCycleEvidence(len(due_users))
            cycle_id = _new_cycle_id()
            _diagnostic(
                "poll_cycle_started",
                cycle_id=cycle_id,
                watchlist_users=len(users),
                due_users=len(due_users),
                endpoint=FOMO_PROD_URL,
            )
            for idx, user in enumerate(due_users):
                try:
                    await asyncio.to_thread(_poll_user, user, st, cycle_id, evidence)
                except Exception as ex:
                    print(
                        f"  ! fomo poll {user['identity'][:8]}…: {type(ex).__name__}",
                        file=sys.stderr,
                    )
                    _diagnostic(
                        "poll_user_failure",
                        cycle_id=cycle_id,
                        identity=user["identity"],
                        error_type=type(ex).__name__,
                    )
                if evidence.bridge_unavailable or evidence.rate_limited_abort:
                    skipped = len(due_users) - (idx + 1)
                    reason = "bridge_503" if evidence.bridge_unavailable else "consecutive_429"
                    if skipped > 0:
                        _diagnostic(
                            "poll_cycle_short_circuited",
                            cycle_id=cycle_id,
                            reason=reason,
                            skipped_users=skipped,
                        )
                        print(
                            f"  ! fomo {reason}: skipping remaining {skipped} users this cycle",
                            file=sys.stderr,
                        )
                    break
            if FOMO_EVM_FEED:
                await asyncio.to_thread(refresh_evm_cas, force=first)
                await asyncio.to_thread(_poll_evm_feed, st, cycle_id)
            _beat()
            _diagnostic(
                "poll_cycle_finished",
                cycle_id=cycle_id,
                emitted=st.get("emitted", 0),
            )
            if due_users and not evidence.read_seen and (
                evidence.first_page_429s == len(due_users) or evidence.rate_limited_abort
            ):
                await asyncio.to_thread(_publish_swaps_evidence, "all_429", len(due_users))
        except Exception as ex:
            print(f"  ! fomo poll cycle: {type(ex).__name__}: {str(ex)[:60]}", file=sys.stderr)
        first = False
        if once:
            return
        delay = max(0.0, FOMO_POLL_INTERVAL_S - (loop.time() - cycle_started_at))
        await asyncio.sleep(delay)


def run_feed(once: bool = False) -> None:
    """Run the polling loop. `once` runs exactly one watch-list cycle."""
    configure_diagnostics(secret_values=(getattr(config, "_service_token", ""),))
    st = load_state()
    _beat()
    _diagnostic(
        "watcher_started",
        endpoint=FOMO_PROD_URL,
        interval_seconds=FOMO_POLL_INTERVAL_S,
        dedupe_entries=len(_seen),
    )
    print(
        f"# fomo poll: {FOMO_PROD_URL} every {FOMO_POLL_INTERVAL_S}s"
        f" (swaps limit {FOMO_SWAPS_LIMIT}"
        f"{', EVM token feed' if FOMO_EVM_FEED else ', EVM feed off'})",
        flush=True,
    )

    async def _run() -> None:
        beat = asyncio.create_task(_beat_loop())
        try:
            await _poll_loop(st, once)
        finally:
            beat.cancel()

    try:
        asyncio.run(_run())
    except KeyboardInterrupt:
        pass
    finally:
        try:
            save_state(st)
        finally:
            _beat()
            _diagnostic("watcher_stopped", once=once)
            close_diagnostics()
    if once:
        print(
            f"# fomo --once xong: emitted={st.get('emitted', 0)}"
            f" last_ts={st.get('last_ts')}",
            flush=True,
        )
