#!/usr/bin/env python3
"""Offline regression cho FOMO swaps poller (`watchers/fomo/feed.py`).

Chạy: python3 scripts/test_fomo_watch.py
Không gọi mạng/API thật: fetch swaps và POST ingest đều được stub.
"""

import asyncio
import json
import os
import re
import sys
import tempfile
import time
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from watchers.fomo import feed  # noqa: E402
_request_bytes_with_retry = feed._request_bytes_with_retry

feed.save_state = lambda st: None

fail = 0
total = 0


def check(cond, msg):
    global fail, total
    total += 1
    print(("PASS" if cond else "FAIL"), msg)
    fail += not cond


for _chain, _assets in feed._QUOTE_ASSETS.items():
    for _address in _assets:
        _ok = (
            32 <= len(_address) <= 44
            if _chain == "sol"
            else bool(re.fullmatch(r"0x[0-9a-f]{40}", _address))
        )
        check(_ok, f"quote asset format: {_chain}:{_address[:12]}…")


def swap(**overrides):
    value = {
        "id": "swap-1",
        "inTokenAddress": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        "outTokenAddress": "0x1111111111111111111111111111111111111111",
        "inHumanAmount": "25",
        "outHumanAmount": "1000",
        "humanUsdAmountIn": 25,
        "humanUsdAmountOut": 25,
        "createdAt": 1760000000000,
        "networkId": 8453,
        "inNetworkId": 8453,
        "outNetworkId": 8453,
    }
    value.update(overrides)
    return value


user = {"identity": "fomo-user-1", "userId": "fomo-user-1", "handle": "midcurver"}

# ---------- swap -> body ----------

body, reason = feed._swap_body(swap(), user)
check(reason is None, "buy: mapped")
check(body and body["type"] == "buy", "buy: type")
check(body and body["tokenAddress"] == "0x1111111111111111111111111111111111111111", "buy: out token is the CA")
check(body and body["chain"] == "base", "buy: network id -> base")
check(body and body["tradeUsd"] == 25, "buy: spent quote leg becomes tradeUsd")
check(body and abs(body["price"] - 0.025) < 1e-12, "buy: price derives from token amount")
check(body and body["eventId"] == "fomo-swap:swap-1", "buy: eventId is the swap id")
check(body and body["userId"] == "fomo-user-1" and body["trader"] == "midcurver", "buy: watch-list identity")

body, reason = feed._swap_body(swap(
    inTokenAddress="0x1111111111111111111111111111111111111111",
    outTokenAddress="0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
), user)
check(reason is None and body and body["type"] == "sell", "sell: quote leg is the output")
check(body and body["tokenAddress"] == "0x1111111111111111111111111111111111111111", "sell: in token is the CA")

body, reason = feed._swap_body(swap(createdAt=1760000000), user)
check(body and body["ts"] == 1760000000000, "timestamp: seconds are converted to ms")

body, reason = feed._swap_body(swap(createdAt="2026-10-21T01:58:15.000Z"), user)
check(body and body["ts"] == 1792547895000, "timestamp: ISO strings are converted to ms")

body, reason = feed._swap_body(swap(inTokenAddress="0x833589FCD6EDB6E08F4C7C32D4F71B54BDA02913"), user)
check(reason is None and body and body["type"] == "buy", "quote assets: EVM addresses compare case-insensitively")

body, reason = feed._swap_body(swap(
    inTokenAddress="0x5FC5360D0400a0Fd4f2af552ADD042D716F1d168",
    outTokenAddress="0x2222222222222222222222222222222222222222",
    networkId=4663, inNetworkId=4663, outNetworkId=4663,
), user)
check(reason is None and body and body["chain"] == "robinhood" and body["type"] == "buy", "robinhood: USDG quote maps to buy")

body, reason = feed._swap_body(swap(
    inTokenAddress="0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
    outTokenAddress="0x2222222222222222222222222222222222222222",
    networkId=4663, inNetworkId=4663, outNetworkId=4663,
), user)
check(reason is None and body and body["chain"] == "robinhood" and body["type"] == "buy", "robinhood: canonical WETH quote maps to buy")

body, reason = feed._swap_body(swap(
    inTokenAddress="0x50c5725949a6f0c72e6c4a641f24049a917db0cb",
    outTokenAddress="0x2222222222222222222222222222222222222222",
), user)
check(reason is None and body and body["chain"] == "base" and body["type"] == "buy", "base: DAI quote maps to buy")

body, reason = feed._swap_body(swap(
    inTokenAddress="0xc5f0f7b66764f6ec8c8dff7ba683102295e16409",
    outTokenAddress="0x3333333333333333333333333333333333333333",
    networkId=56, inNetworkId=56, outNetworkId=56,
), user)
check(reason is None and body and body["chain"] == "bsc" and body["type"] == "buy", "bsc: FDUSD quote maps to buy")

body, reason = feed._swap_body(swap(
    inTokenAddress="2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo",
    outTokenAddress="11111111111111111111111111111111",
    networkId=1399811149, inNetworkId=1399811149, outNetworkId=1399811149,
), user)
check(reason is None and body and body["chain"] == "sol" and body["type"] == "buy", "sol: PYUSD quote maps to buy")

body, reason = feed._swap_body(swap(
    inTokenAddress="0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
    outTokenAddress="0x3333333333333333333333333333333333333333",
    networkId=56, inNetworkId=56, outNetworkId=56,
), user)
check(reason is None and body and body["chain"] == "bsc" and body["type"] == "buy", "bsc: WBNB quote maps to buy")

body, reason = feed._swap_body(swap(
    inTokenAddress="0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    outTokenAddress="0x4444444444444444444444444444444444444444",
    networkId=1, inNetworkId=1, outNetworkId=1,
), user)
check(reason is None and body and body["chain"] == "eth" and body["type"] == "buy", "eth: WETH quote maps to buy")

body, reason = feed._swap_body(swap(networkId=137, inNetworkId=137, outNetworkId=137), user)
check(body is None and reason == "unsupported_chain", "unsupported chain: skipped")
body, reason = feed._swap_body(swap(id=None), user)
check(body is None and reason == "missing_swap_id", "missing swap id: skipped")
body, reason = feed._swap_body(swap(
    inTokenAddress="0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    outTokenAddress="0x4200000000000000000000000000000000000006",
), user)
check(body is None and reason == "unclassified_pair", "quote -> quote: skipped")

# Watch-list refresh keeps only UUID identities: prod rejects handles with 400.
feed._request_bytes_with_retry = lambda req, on_attempt=None, timeout=None: __import__("json").dumps([
    {"userId": "uuid-1", "handle": "one"},
    {"userId": "", "handle": "handle-only"},
    {"userId": "uuid-1", "handle": "duplicate"},
]).encode()
feed._wl = {"users": [], "next": 0.0, "skipped": 0}
feed._deploy_window_ms = None
watch_state = {"deployed_at": 1_760_000_000_000, "crawl_at": {}, "first_seen_at": {}}
feed.refresh_watch_list(watch_state, force=True)
check([u["identity"] for u in feed._wl["users"]] == ["uuid-1"], "watch list: handle-only rows are skipped")
check(feed._wl["skipped"] == 1, "watch list: skipped count is reported")

# ---------- crawl window / dedupe / retry ----------

tmp = tempfile.TemporaryDirectory()
feed.STATE_PATH = os.path.join(tmp.name, "fomo_state.json")
feed.HEARTBEAT = os.path.join(tmp.name, "fomo_heartbeat")
feed.FOMO_MONITOR_HEARTBEAT = os.path.join(tmp.name, "monitor_fomo_heartbeat")
feed._seen = set()

posted = []
feed.post_fomo_trade = lambda body, **kwargs: (posted.append(body), True)[1]

t0 = 1_760_000_000_000
_fetch_swaps_real = feed._fetch_swaps


def poll_at(now_ms, st, page, truncated=False):
    feed._fetch_swaps = lambda identity, cycle_id, **kwargs: (list(page), truncated)
    with patch.object(feed.time, "time", return_value=now_ms / 1000):
        return feed._poll_user(user, st, "cycle")


# /swaps is chain-agnostic: the default swap() is Base (8453).
st = {"deployed_at": t0 - 1_000, "crawl_at": {}, "first_seen_at": {"fomo-user-1": t0 - 1_000}}
page = [
    swap(id="too-old", createdAt=t0 - 2_000),
    swap(id="buy", createdAt=t0),
    swap(id="newer", createdAt=t0 + 1_000),
]
emitted = poll_at(t0 + 2_000, st, page)
check(emitted == 2 and len(posted) == 2, "poll: only swaps inside the window are emitted")
check([b["eventId"] for b in posted] == ["fomo-swap:buy", "fomo-swap:newer"], "poll: event ids are swap ids")
check([b["chain"] for b in posted] == ["base", "base"], "poll: EVM swaps from /swaps are handled normally")
check(st["crawl_at"]["fomo-user-1"] == t0 + 2_000, "poll: window advances to the cycle start")

# An inactive user still advances the window, so the next cycle asks for one page.
fetches = []
feed._fetch_swaps = lambda identity, cycle_id, *, stop_at_ms=None, max_pages=1, evidence=None: (
    fetches.append(stop_at_ms) or [swap(id="old", createdAt=t0 - 5_000)], False
)
with patch.object(feed.time, "time", return_value=(t0 + 3_000) / 1000):
    emitted = feed._poll_user(user, st, "cycle-inactive")
check(emitted == 0 and len(posted) == 2, "poll: inactive user emits nothing")
check(fetches == [t0 + 2_000], "poll: inactive user starts at the previous crawl time")
check(st["crawl_at"]["fomo-user-1"] == t0 + 3_000, "poll: inactive user still advances the window")

# Failed ingest must not advance the window; the retry emits and advances.
feed._seen = set()
st = {"deployed_at": t0, "crawl_at": {"fomo-user-1": t0 + 3_000}, "first_seen_at": {}}
page = [swap(id="retry-me", createdAt=t0 + 4_000)]
feed.post_fomo_trade = lambda body, **kwargs: False
emitted = poll_at(t0 + 5_000, st, page)
check(emitted == 0 and st["crawl_at"]["fomo-user-1"] == t0 + 3_000, "retry: failed ingest keeps the window")
posted = []
feed.post_fomo_trade = lambda body, **kwargs: (posted.append(body), True)[1]
emitted = poll_at(t0 + 6_000, st, page)
check(emitted == 1 and st["crawl_at"]["fomo-user-1"] == t0 + 6_000, "retry: next cycle emits and advances")
check(feed._seen == {"fomo-swap:retry-me"}, "dedupe: acknowledged event is remembered")

# Truncation keeps the window and posts nothing.
feed._seen = set()
posted = []
st = {"deployed_at": t0, "crawl_at": {"fomo-user-1": t0 + 6_000}, "first_seen_at": {}}
emitted = poll_at(t0 + 7_000, st, [swap(id="cut", createdAt=t0 + 6_500)], truncated=True)
check(emitted == 0 and posted == [] and st["crawl_at"]["fomo-user-1"] == t0 + 6_000,
      "truncation: window and dedupe state are preserved")

# A guard-blocked poll is one failed fetch, not an empty page: preserve the
# account cursor and last-good timestamp until a later scheduled cycle.
feed._seen = set()
st = {"deployed_at": t0, "crawl_at": {"fomo-user-1": t0 + 6_000}, "first_seen_at": {},
      "last_ts": t0 + 5_000, "emitted": 2}
guard_fetches = []
feed._fetch_swaps = lambda identity, cycle_id, **kwargs: (guard_fetches.append(1) or None)
with patch.object(feed.time, "time", return_value=(t0 + 7_000) / 1000):
    emitted = feed._poll_user(user, st, "cycle-guard-blocked")
check(emitted == 0 and len(guard_fetches) == 1, "guard denial: one fetch and no immediate retry")
check(st["crawl_at"]["fomo-user-1"] == t0 + 6_000 and st["last_ts"] == t0 + 5_000,
      "guard denial: cursor and last-good timestamp stay unchanged")

feed._request_bytes_with_retry = _request_bytes_with_retry
for guard_status in (403, 429):
    attempted = []
    error = __import__("urllib.error", fromlist=["HTTPError"]).HTTPError(
        "http://bridge.invalid/swaps", guard_status, "guard denied",
        {"X-Fomo-Guard": "suspended", "X-Fomo-Retry-Handled": "1"}, None,
    )

    def raise_guard_error(*args, **kwargs):
        attempted.append(1)
        raise error

    with patch.object(feed.urllib.request, "urlopen", side_effect=raise_guard_error):
        try:
            feed._request_bytes_with_retry(feed.urllib.request.Request("http://bridge.invalid/swaps"))
        except __import__("urllib.error", fromlist=["HTTPError"]).HTTPError:
            pass
    check(len(attempted) == 1, f"bridge {guard_status}: no consumer retry")

# Two fills in the same millisecond both emit; the next window skips the boundary.
feed._seen = set()
posted = []
st = {"deployed_at": t0, "crawl_at": {"fomo-user-1": t0 + 7_000}, "first_seen_at": {}}
page = [swap(id="same-a", createdAt=t0 + 8_000), swap(id="same-b", createdAt=t0 + 8_000)]
emitted = poll_at(t0 + 9_000, st, page)
check(emitted == 2 and len(posted) == 2, "same-ms fills: both emitted")
check(st["crawl_at"]["fomo-user-1"] == t0 + 9_000, "same-ms fills: window advances once")
posted = []
poll_at(t0 + 10_000, st, page)
check(posted == [], "same-ms fills: next window does not replay the boundary")


# ---------- swap pagination ----------

requests = []
page1 = {"success": True, "responseObject": {"swaps": [
    swap(id="p1-a", createdAt=t0 + 4_000),
    swap(id="p1-b", createdAt=t0 + 3_000),
], "hasNextPage": True}}
page2 = {"success": True, "responseObject": {"swaps": [
    swap(id="p2-a", createdAt=t0 + 2_000),
    swap(id="p2-b", createdAt=t0 + 1_000),
], "hasNextPage": True}}


def fake_pages(req, **kwargs):
    requests.append(req.full_url)
    return json.dumps(page1 if len(requests) == 1 else page2).encode()


feed._fetch_swaps = _fetch_swaps_real
feed._request_bytes_with_retry = fake_pages
fetched = feed._fetch_swaps("fomo-user-1", "cycle-pages", stop_at_ms=t0 + 1_500, max_pages=5)
check(fetched is not None, "pagination: fetch succeeds")
swaps, truncated = fetched
check([s["id"] for s in swaps] == ["p1-a", "p1-b", "p2-a", "p2-b"], "pagination: pages are appended")
check("lastSwapIdV2=p1-b" in requests[1], "pagination: next page uses the previous page's last swap id")
check(not truncated, "pagination: stops after crossing the cursor")

requests = []
fetched = feed._fetch_swaps("fomo-user-1", "cycle-cap", stop_at_ms=t0, max_pages=1)
check(fetched is not None and fetched[1] is True, "pagination: page cap reports truncation")

# ---------- EVM CA refresh ----------

feed._evm = {"cas": [], "next": 0.0}
feed._request_bytes_with_retry = lambda req, timeout=None: json.dumps([
    {"chain": "robinhood", "address": "0xAAA", "status": "active"},
    {"chain": "robinhood", "address": "0xAAA", "status": "active"},
    {"chain": "bsc", "address": "0xBBB", "status": "inactive"},
    {"chain": "base", "address": "", "status": "active"},
    {"chain": "sol", "address": "So111", "status": "active"},
    {"chain": "bsc", "address": "0xCCC", "status": "queued"},
]).encode()
feed.refresh_evm_cas(force=True)
check(feed._evm["cas"] == [
    {"chain": "robinhood", "address": "0xAAA"},
    {"chain": "bsc", "address": "0xCCC"},
], "evm CAs: active EVM rows only, deduped")

# ---------- EVM token feed ----------

def feed_item(**overrides):
    value = {
        "type": "swap_buy",
        "id": "feed-1",
        "createdAt": t0,
        "userId": "fomo-user-1",
        "userHandle": "midcurver",
        "usdAmount": 1000,
        "price": 0.01,
    }
    value.update(overrides)
    return value


evm_ca = "0x30de7ae4c9578d110a97367ede9f7765cdce06ea"
body, reason = feed._feed_body(feed_item(), "robinhood", evm_ca)
check(reason is None and body is not None, "evm feed: buy mapped")
check(body and body["eventId"] == "fomo-swap:feed-1", "evm feed: feed id is the event id")
check(body and body["type"] == "buy" and body["chain"] == "robinhood", "evm feed: buy chain")
check(body and body["tradeUsd"] == 1000 and body["usdValue"] == 1000, "evm feed: buy size")
check(body and body["userId"] == "fomo-user-1" and body["trader"] == "midcurver", "evm feed: identity")
check(body and body["price"] == 0.01, "evm feed: price")

body, reason = feed._feed_body(feed_item(type="swap_sell"), "base", evm_ca)
check(body and body["type"] == "sell" and "usdValue" not in body, "evm feed: sell has no entry size")

body, reason = feed._feed_body(feed_item(type="thesis"), "bsc", evm_ca)
check(body is None and reason == "not_swap", "evm feed: thesis ignored")
body, reason = feed._feed_body(feed_item(userId=None), "bsc", evm_ca)
check(body is None and reason == "missing_user_id", "evm feed: anonymous event ignored")

# A fill already seen via /swaps is not posted again by the token feed: a feed
# item's id is the swap id, so both routes share the canonical event id.
feed._seen = {"fomo-swap:feed-1"}
posted = []
feed._fetch_token_feed = lambda chain, ca, cycle_id: [feed_item(id="feed-1", createdAt=t0 + 1_000)]
st = {"evm_cursors": {f"robinhood:{evm_ca}": t0}}
emitted, size, ok = feed._poll_evm_ca(
    {"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-cross-source",
)
check(ok and emitted == 0 and posted == [], "dedupe: /swaps fill is not re-posted by the feed")
check(st["evm_cursors"][f"robinhood:{evm_ca}"] == t0 + 1_000, "dedupe: feed cursor advances")

feed._seen = set()
feed.post_fomo_trade = lambda body, **kwargs: (posted.append(body), True)[1]

evm_page = [
    feed_item(id="evm-old", createdAt=t0),
    feed_item(id="evm-new", createdAt=t0 + 1_000),
]
feed._fetch_token_feed = lambda chain, ca, cycle_id: list(evm_page)
feed.FOMO_EVM_BOOTSTRAP_LOOKBACK_S = 0
st = {"evm_cursors": {}}
posted = []
emitted, size, ok = feed._poll_evm_ca({"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-1")
check(ok and emitted == 0 and posted == [], "evm feed: bootstrap is not replayed")
check(st["evm_cursors"][f"robinhood:{evm_ca}"] == t0 + 1_001, "evm feed: cursor starts past newest")

# New tracked CA: keep a grace window anchored to NOW so the buy that
# triggered tracking is ingested. A dormant CA whose entire page is old must
# stay silent, not replay months-old fills.
feed.FOMO_EVM_BOOTSTRAP_LOOKBACK_S = 900
now_ms = 1_800_000_000_000
feed._seen = set()
st = {"evm_cursors": {}}
posted = []
evm_page = [
    feed_item(id="evm-stale-a", createdAt=now_ms - 30 * 86_400_000),
    feed_item(id="evm-stale-b", createdAt=now_ms - 30 * 86_400_000 + 1_000),
]
with patch.object(feed.time, "time", return_value=now_ms / 1000):
    emitted, size, ok = feed._poll_evm_ca({"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-stale")
check(ok and emitted == 0 and posted == [], "evm feed: dormant CA does not replay old buys")

feed._seen = set()
st = {"evm_cursors": {}}
posted = []
evm_page = [
    feed_item(id="evm-stale", createdAt=now_ms - 30 * 86_400_000),
    feed_item(id="evm-recent", createdAt=now_ms - 60_000),
]
with patch.object(feed.time, "time", return_value=now_ms / 1000):
    emitted, size, ok = feed._poll_evm_ca({"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-grace")
check(ok and emitted == 1 and len(posted) == 1, "evm feed: bootstrap grace ingests recent watched buy")
check(posted[0]["eventId"] == "fomo-swap:evm-recent", "evm feed: grace skips stale history")
feed._seen = set()
posted = []
st = {"evm_cursors": {f"robinhood:{evm_ca}": t0 + 1_000}}

evm_page = [
    feed_item(id="unwatched", createdAt=t0 + 2_000, userId="other-user"),
    feed_item(id="watched", createdAt=t0 + 3_000),
]
emitted, size, ok = feed._poll_evm_ca({"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-2")
check(ok and emitted == 1 and len(posted) == 1, "evm feed: only watched users are posted")
check(posted[0]["eventId"] == "fomo-swap:watched", "evm feed: watched event emitted")
check(st["evm_cursors"][f"robinhood:{evm_ca}"] == t0 + 3_000, "evm feed: cursor advanced")
posted = []
feed._poll_evm_ca({"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-3")
check(posted == [], "evm feed: re-reading dedupes")

feed._seen = set()
st = {"evm_cursors": {f"robinhood:{evm_ca}": 0}}
evm_page = [feed_item(id="evm-retry", createdAt=t0 + 4_000)]
feed.post_fomo_trade = lambda body, **kwargs: False
emitted, size, ok = feed._poll_evm_ca({"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-4")
check(ok and emitted == 0 and st["evm_cursors"][f"robinhood:{evm_ca}"] == 0, "evm feed: failed ingest keeps cursor")
feed.post_fomo_trade = lambda body, **kwargs: (posted.append(body), True)[1]
emitted, size, ok = feed._poll_evm_ca({"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-5")
check(emitted == 1 and st["evm_cursors"][f"robinhood:{evm_ca}"] == t0 + 4_000, "evm feed: retry succeeds")

# One feed fill expands to the trade's full buy/sell history. Feed ids and
# swap ids are the same UUID, so both routes use the canonical fomo-swap id.
feed._seen = set()
posted = []
st = {"evm_cursors": {f"robinhood:{evm_ca}": t0}}
evm_page = [feed_item(id="evm-current", tradeId="trade-1", type="swap_sell", createdAt=t0 + 5_000)]
feed._fetch_token_feed = lambda chain, ca, cycle_id: list(evm_page)
feed._fetch_trade_swaps = lambda trade_id, cycle_id: [
    {
        "id": "evm-current",
        "networkId": 4663,
        "inNetworkId": 4663,
        "outNetworkId": 1399811149,
        "inTokenAddress": evm_ca,
        "outTokenAddress": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        "humanUsdAmountIn": 3028.85,
        "humanUsdAmountOut": 2738.59,
        "inHumanAmount": 1839010.05,
        "outHumanAmount": 2752.91,
        "createdAt": "2026-10-22T08:28:05.000Z",
    },
    {
        "id": "evm-history",
        "networkId": 4663,
        "inNetworkId": 1399811149,
        "outNetworkId": 4663,
        "inTokenAddress": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        "outTokenAddress": evm_ca,
        "humanUsdAmountIn": 4208.17,
        "humanUsdAmountOut": 3984.25,
        "inHumanAmount": 4187.82,
        "outHumanAmount": 1839010.05,
        "createdAt": "2026-10-21T23:02:50.000Z",
    },
]
emitted, size, ok = feed._poll_evm_ca({"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-trade")
check(ok and emitted == 2 and len(posted) == 2, "evm trade: feed fill expands to both directions")
check([b["eventId"] for b in posted] == ["fomo-swap:evm-current", "fomo-swap:evm-history"], "evm trade: swap ids use the canonical id")
check(posted[0]["provenance"] == "cursor" and posted[1]["provenance"] == "historical",
      "evm trade: current fill may discover CAs, expanded history may not")
check(posted[1]["type"] == "buy" and posted[1]["tradeUsd"] == 4208.17, "evm trade: historical buy carries trade USD")
check(posted[1]["usdValue"] == 4208.17, "evm trade: historical buy carries entry size")
check(posted[0]["type"] == "sell" and posted[0]["tradeUsd"] == 2738.59, "evm trade: sell uses proceeds")
check(st["evm_cursors"][f"robinhood:{evm_ca}"] == t0 + 5_000, "evm trade: cursor advances past the fill")

feed._seen = set()
posted = []
feed._fetch_trade_swaps = lambda trade_id, cycle_id: None
evm_page = [feed_item(id="evm-fallback", tradeId="trade-2", createdAt=t0 + 6_000)]
st = {"evm_cursors": {f"robinhood:{evm_ca}": t0 + 5_000}}
emitted, size, ok = feed._poll_evm_ca({"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-trade-fallback")
check(ok and emitted == 1 and posted[0]["eventId"] == "fomo-swap:evm-fallback", "evm trade: detail failure falls back to the feed fill")
check(st["evm_cursors"][f"robinhood:{evm_ca}"] == t0 + 5_000, "evm trade: detail failure holds the cursor")

# Next cycle: the detail recovers after a newer feed item arrived. The held
# cursor must still revisit the failed trade and ingest its historical buy
# before moving past the newer item.
posted = []
feed._fetch_trade_swaps = lambda trade_id, cycle_id: [
    {
        "id": "evm-fallback",
        "networkId": 4663,
        "inNetworkId": 4663,
        "outNetworkId": 1399811149,
        "inTokenAddress": evm_ca,
        "outTokenAddress": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        "humanUsdAmountIn": 1000,
        "humanUsdAmountOut": 900,
        "inHumanAmount": 1000,
        "outHumanAmount": 900,
        "createdAt": "2026-10-22T08:30:00.000Z",
    },
    {
        "id": "evm-fallback-buy",
        "networkId": 4663,
        "inNetworkId": 1399811149,
        "outNetworkId": 4663,
        "inTokenAddress": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        "outTokenAddress": evm_ca,
        "humanUsdAmountIn": 1200,
        "humanUsdAmountOut": 1100,
        "inHumanAmount": 100,
        "outHumanAmount": 1000,
        "createdAt": "2026-10-22T07:00:00.000Z",
    },
]
evm_page = [
    feed_item(id="evm-fallback", tradeId="trade-2", createdAt=t0 + 6_000),
    feed_item(id="evm-newer", createdAt=t0 + 7_000),
]
emitted, size, ok = feed._poll_evm_ca({"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "evm-trade-recovered")
check(ok and emitted == 2, "evm trade: recovery ingests history plus the newer fill")
check([b["eventId"] for b in posted] == ["fomo-swap:evm-fallback-buy", "fomo-swap:evm-newer"], "evm trade: history precedes the newer fill")
check(st["evm_cursors"][f"robinhood:{evm_ca}"] == t0 + 7_000, "evm trade: cursor advances only after recovery")

# Cutover regression: stored `fomo-feed:` seen ids must normalize. The feed
# re-reads `at == cursor` and expands the trade's older swaps, so without
# normalization those fills would be posted under the new canonical id and
# inserted again.
with open(feed.STATE_PATH, "w", encoding="utf-8") as state_file:
    json.dump({"seen": ["fomo-feed:old-fill", "fomo-feed:old-history"]}, state_file)
st = feed.load_state()
check(feed._seen == {"fomo-swap:old-fill", "fomo-swap:old-history"},
      "cutover: stored feed ids normalize to the swap namespace")

posted = []
feed.post_fomo_trade = lambda body, **kwargs: (posted.append(body), True)[1]
feed._fetch_token_feed = lambda chain, ca, cycle_id: [
    feed_item(id="old-fill", tradeId="trade-old", createdAt=t0),
]
feed._fetch_trade_swaps = lambda trade_id, cycle_id: [
    {
        "id": "old-fill",
        "networkId": 4663,
        "inNetworkId": 4663,
        "outNetworkId": 4663,
        "inTokenAddress": "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
        "outTokenAddress": evm_ca,
        "humanUsdAmountIn": 1000,
        "humanUsdAmountOut": 900,
        "inHumanAmount": 1000,
        "outHumanAmount": 900,
        "createdAt": "2026-10-22T08:30:00.000Z",
    },
    {
        "id": "old-history",
        "networkId": 4663,
        "inNetworkId": 4663,
        "outNetworkId": 4663,
        "inTokenAddress": "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
        "outTokenAddress": evm_ca,
        "humanUsdAmountIn": 1200,
        "humanUsdAmountOut": 1100,
        "inHumanAmount": 100,
        "outHumanAmount": 1000,
        "createdAt": "2026-10-22T07:00:00.000Z",
    },
]
st["evm_cursors"] = {f"robinhood:{evm_ca}": t0}
emitted, size, ok = feed._poll_evm_ca(
    {"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "cutover-replay",
)
check(ok and emitted == 0 and posted == [], "cutover: cursor-item and trade history do not replay")
check(st["evm_cursors"][f"robinhood:{evm_ca}"] == t0, "cutover: cursor stays at the skipped item")

# A genuinely new fill still ingests after normalization.
feed._fetch_token_feed = lambda chain, ca, cycle_id: [
    feed_item(id="new-fill", tradeId="trade-new", createdAt=t0 + 1_000),
]
feed._fetch_trade_swaps = lambda trade_id, cycle_id: [
    {
        "id": "new-fill",
        "networkId": 4663,
        "inNetworkId": 4663,
        "outNetworkId": 4663,
        "inTokenAddress": "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
        "outTokenAddress": evm_ca,
        "humanUsdAmountIn": 500,
        "humanUsdAmountOut": 450,
        "inHumanAmount": 500,
        "outHumanAmount": 450,
        "createdAt": "2026-10-22T08:31:00.000Z",
    },
]
st = {"evm_cursors": {f"robinhood:{evm_ca}": t0}}
emitted, size, ok = feed._poll_evm_ca(
    {"chain": "robinhood", "address": evm_ca}, {"fomo-user-1"}, st, "cutover-new",
)
check(ok and emitted == 1, "cutover: a new fill still ingests")
check(posted[-1]["eventId"] == "fomo-swap:new-fill", "cutover: new fill uses the canonical id")

def assert_poll_keeps_heartbeat_alive():
    beat_times = []
    original_sleep = asyncio.sleep

    def blocking_user_poll(*_args):
        time.sleep(0.08)
        return 0

    async def quick_sleep(_delay):
        await original_sleep(0.005)

    async def run():
        heartbeat = asyncio.create_task(feed._beat_loop())
        try:
            await feed._poll_loop({"crawl_at": {}, "first_seen_at": {}}, once=True)
        finally:
            heartbeat.cancel()
            try:
                await heartbeat
            except asyncio.CancelledError:
                pass

    with patch.object(feed, "_wl", {"users": [user], "next": 0, "skipped": 0}), \
         patch.object(feed, "refresh_watch_list"), \
         patch.object(feed, "_poll_user", side_effect=blocking_user_poll), \
         patch.object(feed, "_beat", side_effect=lambda: beat_times.append(time.monotonic())), \
         patch.object(feed, "_diagnostic"), \
         patch.object(feed, "FOMO_EVM_FEED", False), \
         patch.object(feed.asyncio, "sleep", quick_sleep):
        asyncio.run(run())
    check(len(beat_times) >= 3, "poll sweep: heartbeat continues while sync user poll is blocked")

def assert_poll_interval_counts_from_cycle_start():
    delays = []
    interval = 0.25

    class StopAfterScheduledSleep(Exception):
        pass

    def blocking_user_poll(*_args):
        time.sleep(0.08)
        return 0

    async def capture_sleep(delay):
        delays.append(delay)
        raise StopAfterScheduledSleep

    async def run():
        try:
            await feed._poll_loop({"crawl_at": {}, "first_seen_at": {}}, once=False)
        except StopAfterScheduledSleep:
            pass

    with patch.object(feed, "_wl", {"users": [user], "next": 0, "skipped": 0}), \
         patch.object(feed, "refresh_watch_list"), \
         patch.object(feed, "_poll_user", side_effect=blocking_user_poll), \
         patch.object(feed, "_beat"), \
         patch.object(feed, "_diagnostic"), \
         patch.object(feed, "FOMO_EVM_FEED", False), \
         patch.object(feed, "FOMO_POLL_INTERVAL_S", interval), \
         patch.object(feed.asyncio, "sleep", capture_sleep):
        asyncio.run(run())
    check(len(delays) == 1 and 0 <= delays[0] < 0.20,
          "poll cadence: sleep is reduced by sweep duration")


assert_poll_interval_counts_from_cycle_start()


assert_poll_keeps_heartbeat_alive()

tmp.cleanup()
print(f"\n{total - fail}/{total} checks passed")
sys.exit(1 if fail else 0)
