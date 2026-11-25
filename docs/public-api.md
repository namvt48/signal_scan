# Signal Scan Public API v1

Read-only API for external consumers of Signal Scan data. The standalone service serves `/api/v1/*`; it does not expose dashboard write operations or user authentication. Main routes read instance A's database. FOMO routes use the configured FOMO export source; the production blue-green reader defaults that source to A's database, matching the current configured upstream. If the FOMO upstream moves to a separate database, set `PUBLIC_API_FOMO_DATA_DIR` to that live source rather than using an unrelated or stale database.

Browsable pages served by the same web container:

- `http://167.86.101.228:18080/api-docs.html` — endpoint reference.
- `http://167.86.101.228:18080/feature-history.html` — API feature milestones and verified historical production rollout records; not formal semantic-version releases.

Sources live in `public/` (`api-docs.html`, `feature-history.html`, `docs.css`); publish them with `make docs-deploy` (instance A only, rebuilds `web` only).

## Deployment

`make public-api-deploy` deploys the standalone Public API and both read-only export readers on production instance A. It starts the inactive slot, waits for container health and authenticated real exports from both database sources, then switches Caddy's `/api/v1/*` route. The prior API and readers remain available through HTTP and WebSocket smoke checks; they are stopped only after cutover succeeds. Dashboard API processes are not recreated.

The reader containers continue serving their SQLite files while the dashboard API processes restart. Backend migrations must remain compatible with active reader code; use expand-contract and do not drop or rename fields still queried by a reader. This protects API reads during backend deployment, not against host/disk failures or incompatible migrations.

## Operational logs

The public API and private export readers emit correlated structured logs. Match `requestId` across `public_api_request`, `public_api_upstream`, and `public_export_request`; `sharedFetchId` identifies the upstream fetch shared by concurrent API calls.

- `public_api_request`: method, route template, status, duration, response bytes, and (for token lookups) chain and CA. `event` distinguishes a completed response from a client disconnect.
- `public_api_upstream`: resource, origin, status, outcome, request/fetch IDs, header/body/JSON-parse timings, decoded response bytes, and bounded `errorName`/`causeCode`. Non-2xx responses record `errorBodyDisposition` (`cancelled`, `no_body`, or `cancel_failed`); response bodies are never copied into logs.
- `public_export_request`: internal resource, pagination, status, duration, response bytes, and completion/disconnect event. Token-related 404s additionally identify `chain`, CA, and `reason`: `untracked`, `incomplete`, or `stale`. `missingFields` names the observed missing or stale source fields.

Use `make public-api-logs` on the deployment host to follow these records. `reason=untracked` means no tracking row or retained public token data was found. Internal `incomplete`/`stale` diagnostics describe missing or stale catalog fields; the external 404 body remains `{ "error": "token not found" }`.

## Public access

No client authentication is required. Do not send an `Authorization` header; every route under `/api/v1` is available to any caller who can reach the public HTTP URL. Per-client API keys and endpoint scopes are not used.

The standalone service authenticates requests to its private A/B export readers with `PUBLIC_API_EXPORT_TOKEN`. That backend-only credential is configured separately and is never exposed to external callers. The export readers have no write routes, pollers, or migration startup.

```bash
curl http://167.86.101.228:18080/api/v1/status
```

Because there is no caller identity, wallet addresses and wallet-watch trades are public to all API consumers. FOMO handles, trades, positions, tokens, alerts, wallets, and measured holdings are likewise public. Do not enable this service unless that disclosure is acceptable.

## Endpoints

### Service and catalog

| Method and path | Access | Response |
| --- | --- | --- |
| `GET /api/v1/status` | Public | `{ "status": "ok", "version": "v1" }` |
| `GET /readyz` | Deployment readiness via the edge | `{ "status": "ready", "release": "<RELEASE_ID>" }` |
| `GET /api/v1/chains` | Public | `{ "data": ["sol", "base", "bsc", "robinhood"] }` |
| `GET /api/v1/tiers` | Public | `{ "data": ["S+", "S", "A+", "A", "B+", "B", "P"] }` |

`/api/v1/status` is a shallow process check. During deployment, the operator checks `/readyz` through the edge before switching public API slots; it verifies both configured private read-only export readers with authenticated, bounded token-export requests, returns only `status` and `release`, and does not consume public rate-limit quota.
### Tokens and market data

| Method and path | Access | Purpose |
| --- | --- | --- |
| `GET /api/v1/tokens` | Public | Paginated dashboard token snapshot. |
| `GET /api/v1/tokens/{chain}/{address}` | Public | One token with market, metrics, and history. |
| `GET /api/v1/tokens/{chain}/{address}/market` | Public | Market fields only. |
| `GET /api/v1/tokens/{chain}/{address}/metrics` | Public | Signal and metric fields only. |
| `GET /api/v1/tokens/{chain}/{address}/history` | Public | Stored metric history only. |
| `GET /api/v1/tokens/{chain}/{address}/detail` | Public | Distribution metrics and the top-100 holder table. |
| `GET /api/v1/tokens/{chain}/{address}/balance-chart` | Public | Top-100 total balance series for `day`, `week`, or `month`. |

Supported chain path values: `sol`, `base`, `bsc`, `robinhood`, `eth`. Address/CA must be 1–128 characters; invalid identity returns `400`.

### CA description

`GET /api/v1/tokens/{chain}/{address}/description` returns the stored description for a CA, regardless of whether the CA is tracked or its scan data is complete:

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/tokens/base/0x1234567890abcdef1234567890abcdef12345678/description'
```

```json
{"data":{"chain":"base","ca":"0x1234567890abcdef1234567890abcdef12345678","summary":"Project summary","details":"Longer project description."}}
```

The response `data` contains `chain`, canonical `ca`, `summary`, and `details`. Valid EVM CAs are canonicalized; Solana CA casing is preserved. If no description exists, the endpoint returns `404` with `{"error":"description not found"}`. Invalid chain/address identity returns `400` with `{"error":"invalid token identity"}`; an unavailable data source returns `502` with `{"error":"data source unavailable"}`. Public description reads are uncached so updates are visible immediately.

Descriptions are stored in `token_descriptions` in the main database. Normal writer database initialization creates the table. Before deploying a read-only public reader that expects this schema, first open the database through the normal writer initialization/migration path; do not let the read-only reader be the first process to open an unmigrated database. Descriptions contain no private notes: dashboard `note`/`user_note` fields are not published.

The public API remains read-only. Authorized administrators manage descriptions through the separate private dashboard API, not `/api/v1`:

```bash
curl -sS -X PUT 'https://<dashboard-origin>/api/tokens/base/0x1234567890abcdef1234567890abcdef12345678/description' \
  -H "Authorization: Bearer ${FIREBASE_ID_TOKEN}" \
  -H 'Content-Type: application/json' \
  --data '{"summary":"Project summary","details":"Longer project description."}'
```

Firebase authentication is required; use an administrator identity and provide its ID token from a secret-safe environment variable. The JSON body must be an object with exactly the two required string fields `summary` and `details`; each may be empty to clear that field. Empty strings clear both fields when sent together. Whitespace is preserved exactly. `summary` is limited to 2,000 UTF-16 code units and `details` to 100,000. Invalid bodies return `400` without changing the database. The upsert works for untracked CAs and CAs with incomplete scan data.
The collection response is `{ "generatedAt": 1700000000000, "data": [<token>, ...], "nextOffset": 50 }`. `nextOffset` is `null` when the current page reaches the end.

The `/api/v1/tokens` and `/api/v1/fomo/tokens` catalogs include actively tracked CAs only after the required source fields are complete: non-empty symbol, supply, known price at or below $5, a current Fresh observation from either provider, T100 multiple, and genesis balance. A measured zero counts as present; completeness is independent of score thresholds.

Direct per-CA lookups match the chain and address. A removed or inactive CA is still queryable when the database retains a tracking row, token state, holder snapshots, a balance series, a description, or watch/FOMO trades for it. Lookups do not restore tracking or add the CA to dashboards or catalogs. Missing scalar metrics remain `null`; absent history or balance points remain empty arrays. `/detail` requires a `token_state` row. CAs without a matching record, CAs marked Pass, and known unit prices above $5 USD return `404`. Exactly $5 and unknown prices are allowed.

```http
GET /api/v1/tokens?limit=50&offset=0
```

`limit` defaults to `50`; `offset` defaults to `0`.
The standalone main and FOMO readers assemble and enrich a shared token snapshot in a read-only worker, then serve pagination and indexed token lookups from memory. Refresh is scheduled every 15 seconds, with one build in flight. `generatedAt` is capture time, not request time; offset pages are not pinned across refreshes. Failed refreshes retain the last successful snapshot only while it is less than 60 seconds old, then token exports fail unavailable. Activity, trade, alert, and health requests do not wait for snapshot construction.



A token object has this shape (fields may be `null` when the source has no value):

```json
{
  "id": "token-id",
  "ca": "token-address",
  "chain": "sol",
  "symbol": "TICKER",
  "tier": "A",
  "iconUrl": "/api/token-avatar/sol/token-address",
  "xHandle": "token_x",
  "market": {
    "price": 0.001,
    "marketCap": 1000000,
    "holders": 1200,
    "volume24h": 250000,
    "volume1h": 12000,
    "buyVol24h": 140000,
    "sellVol24h": 110000,
    "dataUpdatedAt": {
      "marketCap": 1700000000000, "volume24h": 1700000000000, "holders": 1700000000000,
      "fresh": 1700000000000, "symbol": 1700000000000, "icon": 1700000000000
    }
  },
  "metrics": {
    "score": 3,
    "pass": { "fresh": true, "t100": true, "lf": false },
    "fresh": 24.7,
    "rawFresh": 24.7,
    "freshCurrent": true,
    "freshUpdatedAt": 1700000000000,
    "t100": { "pct": 25, "multiple": 1.25 },
    "lf": 69000000,
    "trackedHolding": 4.2,
    "trackedInflow": 1250,
    "trackedInflowEstimated": true,
    "trackedActivityAt": 1700000000000
  },
  "balanceRange": {
    "d1": { "peak": 1200, "trough": 900 },
    "d7": null,
    "d30": null
  },
  "history": {
    "marketCap": [{ "t": 1700000000000, "value": 1000000 }],
    "holders": [], "fresh": [],
    "t100": [{ "t": 1700000000000, "value": 25, "peakBalance": 69000000, "troughBalance": 52000000 }]
  }
}
```

Each token's `history` arrays contain every snapshot currently retained for that CA, not a downsampled chart series. New successful observations are appended, including unchanged market-cap readings. Retention is no longer capped by point count; storage and response size therefore grow with observation volume. Existing points previously discarded by the former 96-point market-cap and 256-point other-history caps cannot be recovered, and no historical backfill is performed.

The individual subresource endpoints return `{ "data": <market|metrics|history value> }`. Token detail returns the token detail object directly and returns `404` without a `token_state` row. Missing or stale metrics alone do not hide a CA from point lookups. `502` means the private backend is unavailable.

Field notes:

- `iconUrl` is a path relative to the API origin; the dashboard serves `/api/token-avatar/...` publicly.
- `metrics.fresh` is the newest valid Fresh percentage from Nansen or GMGN, or `null` when missing or expired. `metrics.rawFresh` retains that value even when expired; `metrics.freshCurrent`, `metrics.freshUpdatedAt`, and `market.dataUpdatedAt.fresh` describe the selected observation. `history.fresh` combines retained observations in timestamp order, with one point per timestamp (GMGN wins ties). Values are not averaged or summed. The two providers may measure different cohorts or denominators; changes between observations are not necessarily comparable.
- The response no longer includes `metrics.freshSource`. `metrics.score`, `metrics.pass.fresh`, and Fresh alerts still use Nansen, independently of the public Fresh reading.
- `metrics.trackedHolding` is the displayed-member token amount as a percentage of total supply; it is `null` when any included member amount or supply is unknown/invalid. A measured zero remains `0`. Alert `snapshot.trackedHoldingPct` remains the historical alert-time native measure.
- `metrics.trackedInflow` is net USD over the trailing 24h and may be negative. With `SHOW_FOMO=on`, it combines native net inflow with FOMO BUY spend minus SELL proceeds; either total is `null` when any included flow is unresolved. Without FOMO enabled, it is native-only. `metrics.trackedInflowEstimated: true` is present when native included trades use a historical OHLCV estimate; the dashboard marks the amount with `≈`. `metrics.trackedActivityAt` remains the newest native tracked buy/sell timestamp (`0` when none).
- `balanceRange` is `null` until balance snapshots exist; individual windows are `null` when that window has no data.
- `history.t100[]` keeps the optional `peakBalance`/`troughBalance` fields stored beside each sample.

### Token detail

`GET /api/v1/tokens/{chain}/{address}/detail` returns distribution metrics and the top-100 holder table built from stored snapshots. It exposes the same `fresh`, `rawFresh`, `freshCurrent`, and `freshUpdatedAt` fields as token metrics, at the top level. These replace the provider-specific `gmgnFresh*` and `freshSupplyPct` fields; `rawFresh` is not necessarily a share of supply.

```json
{
  "ca": "token-address",
  "chain": "sol",
  "price": 0.001,
  "supply": 1000000000,
  "holders": 1200,
  "fresh": 24.7,
  "rawFresh": 24.7,
  "freshCurrent": true,
  "freshUpdatedAt": 1700000000000,
  "top100SupplyPct": 25,
  "medianHolderAmount": 500000,
  "medianHolderUsd": 500,
  "top100": [{
    "address": "holder-address",
    "percentOwnership": 5,
    "balance": 50000000,
    "balanceUsd": 50000,
    "addrType": 1,
    "isNew": false,
    "chg24h": 1.5,
    "name": "entity-label"
  }],
  "snapshotAt": 1700000000000
}
```

Missing scalar values are `null`; `top100` is empty when no snapshot exists. `addrType` is the source classification (1 = wallet, 2 = exchange). A tracked CA returns this resource while its `token_state` row exists, even when some metrics are missing or stale. The endpoint returns `404` when the CA is untracked, its `token_state` is absent, or its known unit price is above $5. Top-100 addresses and labels are on-chain/public source data, but they reveal wallet correlation; treat them accordingly.
For a snapshot-based balance chart, missing supply yields an empty `points` array rather than fabricated zero balances. In detail rows, `balance` is `null` when supply is unknown, and `balanceUsd` is `null` when the source has no USD value.

### Balance chart

`GET /api/v1/tokens/{chain}/{address}/balance-chart?window=day|week|month` returns the top-100 cohort's total balance series:

```json
{
  "source": "nansen",
  "points": [{ "t": 1700000000000, "total": 69000000, "totalUsd": 69000, "holders": 100, "inflow": 1200 }],
  "cachedAt": 1700000000000
}
```

`window` defaults to `day`; other values return `400`. `source` is `nansen` when a cached Nansen series exists and `snapshots` for the local snapshot fallback. `t` is normalized to epoch milliseconds. Optional point fields are `null` when the source did not provide them. An eligible CA remains addressable when the series is empty; `points` is then `[]`. This endpoint serves cache or snapshots without a synchronous upstream fetch.

### Token activity

`GET /api/v1/tokens/{chain}/{address}/activity?from=<ms>&to=<ms>` returns aggregate tracked-wallet activity for the half-open interval `[from, to)`:

```json
{
  "chain": "sol", "ca": "token-address", "from": 1700000000000, "to": 1700086400000,
  "buys": 3, "sells": 1, "buyUsd": 1200, "sellUsd": 300, "netInflowUsd": 900, "estimated": true
}
```

Timestamps are Unix epoch milliseconds. Both bounds are optional; defaults are the last 24 hours through the current time. The range must be positive and no longer than 31 days. Aggregates use stored wallet-watch trades, not FOMO activity.

When any stored trade in an interval has an unresolved USD amount, the corresponding `buyUsd` or `sellUsd` total is `null`; `netInflowUsd` is `null` if either side is unresolved. Trade counts still include those rows. This prevents an unknown amount from appearing as zero or being hidden inside a partial total.

`estimated: true` is present when either aggregate contains a historical-price estimate; estimated totals are not exact execution values.
A CA eligible for direct lookup remains addressable when it has no activity rows. The response reports stored counts and amounts, including `null` for unresolved USD totals.

### Alerts

`GET /api/v1/alerts?after_id=<id>&limit=<n>` returns alert observations after the cursor, ordered by ID:

```json
{
  "data": [{
    "id": 42, "ca": "token-address", "chain": "sol", "metric": "fresh",
    "value": 24.7, "responseAt": 1700000000000,
    "snapshot": {
      "capturedAt": 1700000000000, "symbol": "TICKER", "marketCap": 1000000,
      "marketCapAt": 1700000000000, "freshPct": 24.7, "t100Multiple": 1.25, "lf": 69000000,
      "trackedHoldingPct": 4.2,
      "iconUrl": "/api/token-avatar/sol/token-address",
      "xHandle": "token_x"
    }
  }],
  "nextId": 42,
  "oldestAvailableId": 1,
  "gap": false
}
```

`after_id` defaults to `0`; `limit` defaults to `50`. The main feed includes market (`fresh`, `t100`) and tracked-wallet (`trackerBuy`, `trackerSell`) observations. FOMO-user `trackerBuy` (inflow) and `trackerSell` (outflow) observations are available through `/api/v1/fomo/alerts` and the FOMO WebSocket. `gap` indicates that a nonzero cursor predates the oldest retained observation; acknowledged rows may be pruned. The feed migration reassigned former B alert IDs, so consumers holding pre-merge cursors must reset them.

### Live inflow and outflow stream

The configured main endpoint is `ws://167.86.101.228:18080/api/v1/ws`. It is public and server-to-client. Without a cursor query, the server sends `{ "type": "ready", "afterId": <latest main alert ID> }` and starts live-only. With `?after_id=<cursor>`, it replays durable alert rows after the cursor, then continues live delivery. It sends `{ "type": "inflow", "data": <alert> }` for each `wallet`-origin `trackerBuy`, and `{ "type": "outflow", "data": <alert> }` for each `wallet`-origin `trackerSell`; `market` alerts (`fresh`, `t100`) are not streamed. Alert payloads omit buyer/seller identity and internal metadata.

Reconnect with `?after_id=<last-cursor>` to replay missed events. Consumers must deduplicate at-least-once deliveries by alert `id`. `cursor` messages advance over filtered-out rows; persist their `afterId` and reconnect with it. Replay is paginated and bounded to one page per poll tick. Invalid/future cursors and cursors older than retained history receive an explicit `invalid_cursor` or `cursor_gap` message and close with code `1008`; use the indicated oldest retained ID or reset to live-only. Deploy drain closes established sockets with `1012`; clients should reconnect with their last persisted cursor.

### Wallets

`GET /api/v1/wallets?limit=<n>&offset=<n>` returns tracked wallet records:

```json
{
  "data": [{ "id": "wallet-id", "address": "wallet-address", "chain": "sol", "name": "Wallet", "tags": ["whale"], "clan": null }],
  "nextOffset": 50
}
```

`limit` defaults to `50`; `offset` defaults to `0`. Wallet records and addresses are available to every caller. Pagination is offset-based and can shift when the wallet list changes.

### Wallet trades

`GET /api/v1/wallets/{id}/trades?from=<ms>&to=<ms>&after_id=<id>&limit=<n>` returns tracked wallet-watch trades in `[from, to)`, ordered by trade ID:

```json
{
  "data": [{
    "id": 17, "walletId": "wallet-id", "ca": "token-address", "chain": "sol",
    "ts": 1700000000000, "side": "buy", "amountUsd": 250, "price": 0.001,
    "valuationSource": "route", "priceAt": 1700000000000, "tx": "transaction-id"
  }],
  "nextId": 17
}
```

`from` and `to` are optional Unix epoch-millisecond bounds forming a positive range up to 31 days; when omitted they default to the last 24 hours through the current time. The interval is half-open `[from, to)`. `after_id` defaults to `0`; `limit` defaults to `50`. `nextId` is `null` when there are no more results. Trade IDs are suitable for cursor-based pagination; trades outside the selected time interval are excluded.
-Unresolved trade amounts and prices are returned as `null`, never `$0`; `valuationSource` is `route` or `cache` when known and `priceAt` is the time of the valuation price. Unknown values remain `null` unless a positive cached token price measured no later than the trade and within one hour can safely value the provided token quantity.
+Unresolved trade amounts and prices are returned as `null`, never `$0`. `valuationSource` is `route`, `cache`, or `estimated`; `priceAt` is the time of the price observation. `estimated` marks historical quote-token OHLCV estimates, not the trade's exact execution value. Dashboard amounts from those trades are prefixed with `≈`.

### FOMO watch-list and activity

FOMO routes read FOMO users, trades, positions, and holdings from the merged dashboard database. They return `502` when the private upstream is unavailable. FOMO token stats accept `eth` in addition to `sol`, `base`, `bsc`, and `robinhood`; other values return `400`.

| Method and path | Response |
| --- | --- |
| `GET /api/v1/fomo/tokens` | Paginated token table (token payload plus `fomoUsers`). |
| `GET /api/v1/fomo/tokens/{chain}/{address}` | One token, including `fomoUsers`. |
| `GET /api/v1/fomo/tokens/{chain}/{address}/users` | Per-token FOMO user stats. |
| `GET /api/v1/fomo/alerts` | FOMO-user (`fomo` origin) alert observations. |
| `GET /api/v1/fomo/users` | Paginated FOMO watch-list. |
| `GET /api/v1/fomo/users/{id}/trades` | One user's stored FOMO buy/sell alerts. |
| `GET /api/v1/fomo/users/{id}/positions` | Stored positions plus balance measurements and refresh metadata. |
| `GET /api/v1/fomo/wallets` | Paginated tracked wallets. |
| `GET /api/v1/fomo/wallets/{id}/trades` | One FOMO wallet's watch trades. |

#### FOMO token table

`GET /api/v1/fomo/tokens?limit=<n>&offset=<n>` returns the merged dashboard's
tracked token list. Each entry is the same payload as `GET /api/v1/tokens` plus
`fomoUsers` — the rows the dashboard's FOMO sub-table renders:

```json
{
  "generatedAt": 1700000000000,
  "data": [{
    "id": "base:0xtoken", "ca": "0xtoken", "chain": "base",
    "market": { "marketCap": 1000000, "holders": 1200 },
    "metrics": { "score": 7, "trackedHolding": 3.5 },
    "history": { "marketCap": [] },
    "fomoUsers": [{ "handle": "@trader", "buyUsd": 1250, "sells": 1, "balUsd": 5000 }]
  }],
  "nextOffset": null
}
```

`GET /api/v1/fomo/tokens/{chain}/{address}` returns one entry with the same
shape and `fomoUsers`, including for removed or inactive CAs retained by the FOMO
data source. The same point-lookup rules apply as for `/api/v1/tokens/{chain}/{address}`.
`eth` is accepted here as well as on the per-token stats route.

#### FOMO alerts and wallets

`GET /api/v1/fomo/alerts?after_id=<id>&limit=<n>` returns only FOMO-user
`trackerBuy` observations, with the same DTO, `nextId`, and `gap` semantics as
`GET /api/v1/alerts`. `/api/v1/alerts` contains market and tracked-wallet
origins. FOMO wallets and their watch trades are also sourced from the merged
dashboard database.

#### FOMO users

`GET /api/v1/fomo/users?limit=<n>&offset=<n>` returns the watch-list:

```json
{
  "data": [{
    "id": "fomo-user-id", "handle": "@trader", "name": "Trader", "tags": ["clan-a"],
    "clan": "a", "userId": "fomo-user-id", "walletSolana": null,
    "walletEvm": "0x...", "source": "manual"
  }],
  "nextOffset": null
}
```

`limit` defaults to `50`; `offset` defaults to `0`. Optional identity fields are `null` when unset.

#### FOMO token stats

`GET /api/v1/fomo/tokens/{chain}/{address}/users` returns the same per-user
aggregation the dashboard's FOMO table renders:

```json
{
  "data": [{
    "handle": "@trader", "name": "Trader", "tags": ["clan-a"], "clan": "a",
    "buyUsd": 1250, "sellUsd": 400, "buys": 3, "sells": 1, "trades": 4,
    "lastTs": 1700000000000, "holdingAmount": 5000000, "holdingPct": 0.5, "balUsd": 5000
  }]
}
```

- `buyUsd` is BUY spend over the trailing 24 hours; `sellUsd` is SELL gross proceeds. They are reported separately and are never netted. Each is `null` when any in-window amount is unresolved, rather than a partial total.
- `lastTs` is `0` when the user is a member only because a stored position or measured holding exists.
- `holdingAmount`, `holdingPct`, and `balUsd` are omitted when the measurement or price is unknown. `holdingPct` is position value ÷ token market cap × 100.

#### FOMO trades

`GET /api/v1/fomo/users/{id}/trades?from=<ms>&to=<ms>&after_id=<id>&limit=<n>` returns stored FOMO alerts in `[from, to)`, ordered by ascending trade ID:

```json
{
  "data": [{
    "id": 17, "userId": "fomo-user-id", "handle": "@trader", "eventId": "fomo-swap:...",
    "ca": "token-address", "chain": "base", "side": "buy",
    "usdValue": 200, "tradeUsd": 100, "price": 0.001, "token": "TICKER",
    "ts": 1700000000000, "source": "fomo"
  }],
  "nextId": 17
}
```

`usdValue` is type-dependent: the post-fill position value for a buy and signed realised PnL for a sell. `tradeUsd` is the USD actually traded in either direction and is the only field suitable for spend/proceeds sums. Pagination and range rules match wallet trades.

#### FOMO positions and holdings

`GET /api/v1/fomo/users/{id}/positions` returns one entry per stored position or measured holding:

```json
{
  "data": [{
    "ca": "token-address", "chain": "base", "tradeId": "trade-id", "status": "open",
    "amount": 1000, "costBasisUsd": 100, "avgEntryPrice": 0.1, "priceUsd": 0.2,
    "realizedPnlUsd": 0, "unrealizedPnlUsd": 100, "fetchedAt": 1700000000000,
    "holdings": [
      { "source": "rpc", "amount": 1000, "pct": 0.01, "capturedAt": 1700000000000, "wallet": "0x..." }
    ]
  }],
  "freshness": {
    "balances": {
      "checkedAt": 1700000000000, "capturedAt": 1699999999000,
      "complete": true, "truncated": false, "available": true
    },
    "positions": { "checkedAt": 1700000000000 }
  }
}
```

`costBasisUsd` is money actually spent, not the alert's mark-to-market value. `holdings` lists stored measurements for the same `(user, ca, chain)`: `source` is `api` (FOMO balances) or `rpc` (wallet-balance measurement); `wallet` appears only for `rpc`. A CA with a measured holding but no position row appears with `null` position fields and `fetchedAt: 0`. Unknown users return an empty `data` array, not `404`.

`freshness` describes the last upstream refresh, not the age of individual rows: `balances.checkedAt` is when the FOMO API balance refresh ran, `capturedAt` when that snapshot was taken, `complete`/`truncated`/`available` report whether the upstream balance list was partial, row-capped, or unreadable. Either entry is `null` when that refresh has never run. Per-position `fetchedAt` remains the timestamp of that position row.

## Pagination and limits

- Public `limit` defaults to 50 and is bounded to 1–100. `offset` defaults to 0 and is bounded to 1,000,000. Token, wallet, FOMO-user, FOMO-token, and FOMO-wallet lists use offset pagination.
- `after_id` defaults to 0 and must be a non-negative integer. Alerts, wallet trades, FOMO alerts, and FOMO trades use ID cursors; alerts return `nextId`, trades return nullable `nextId`.
- Activity and trade time ranges are half-open `[from, to)` epoch-millisecond ranges, at most 31 days. If both bounds are omitted, the last-24-hour range is anchored to a one-second boundary for cache reuse. Explicit bounds retain millisecond precision.
- Each client IP is limited to 240 requests per minute per API worker; callers share a quota only when they share an IP on the same worker. With multiple workers, each worker has an independent quota, so the effective allowance depends on connection distribution and is at most `240 × PUBLIC_API_WORKERS` requests per minute per IP (960/min at the default four workers). A persistent client keep-alive connection stays on one worker and therefore remains limited to 240/min. Forwarded client IPs are trusted only when the direct peer is the verified `172.20.0.1` Docker gateway for `signal-scan-gateway`; keep the API backend loopback-bound behind Caddy, and update the trusted peer if that network gateway changes. `429` responses include `Retry-After`; wait at least that many seconds before retrying.
- Each API worker runs at most 24 REST requests concurrently and returns `503` with `Retry-After: 1` above that. Four workers allow up to 96 concurrent REST requests per API container; blue and green slots can overlap during deployment. A slot is released when its response finishes or closes, including when the client disconnects early.
- Backend export requests have a 10-second timeout. Identical in-flight requests share work within one worker. Failures and missing-token responses are not cached. Readiness bypasses response-cache hits. Each worker's LRU cache is bounded to 1,024 entries and 64 MiB of serialized UTF-8 payload; at four workers the per-container serialized-cache ceiling is 256 MiB, excluding parsed-object and runtime overhead. Snapshot-backed entries cannot outlive the 60-second snapshot age bound.
- The public API Compose services default to four Node cluster workers, each capped at 1.5 GiB V8 old space, with an 8 GiB container memory limit and four CPU quota. These are per slot; during blue-green overlap both slots can use their full limits. Override `PUBLIC_API_WORKERS`, `PUBLIC_API_MAX_OLD_SPACE_MB`, `PUBLIC_API_MEMORY_LIMIT`, and `PUBLIC_API_CPUS` only with a corresponding payload benchmark and host-headroom check.
- The private read-only exporter has a bounded request-worker pool separate from its snapshot builder. Compose defaults the main reader to seven request workers and an eight-CPU quota (`PUBLIC_EXPORT_MAIN_WORKERS`, `PUBLIC_EXPORT_MAIN_CPUS`); FOMO defaults to one request worker, and `PUBLIC_EXPORT_MAX_QUEUE` caps queued work at 64. The API cluster remains at four workers; increasing it multiplies worker-local caches and quotas without accelerating exporter CPU work.
- Blue and green main readers each have their own CPU quota, so rollout overlap can schedule up to 16 CPU across them, before API workers and other host services. Check host headroom before rollout; on a 14-CPU host under load, lower the main-reader overrides or defer deployment rather than assuming the quota reserves capacity.
- Reader `/healthz` is liveness; `/readyz` additionally requires a fresh snapshot and ready request workers. `public_export_work` records queue wait, execution duration, snapshot age, queue depth and active/total workers; `public_export_rejected` with `reason=queue_full` identifies overload. Reader queue/deadline failures remain internal non-2xx responses and the public API retains its existing upstream-error behavior.

| Successful response | Cache TTL |
| --- | --- |
| Main/FOMO token lists, individual tokens, market/metrics/history subresources, holder detail | 5 seconds |
| Wallet/FOMO-user lists, balance chart, per-token FOMO user statistics | 15 seconds |
| Activity, wallet/FOMO trades, FOMO positions | 1 second |
| REST alerts | 500 ms |

- WebSocket polling and alert delivery cadence are unchanged. Avoid overlapping full scans, reuse cursors for incremental trade/alert reads, and honor `Retry-After` with jittered backoff.
With multiple workers, WebSocket connections are distributed across worker-local stream state; each worker can independently poll the export service every 500 ms for its connected clients. The WebSocket connection cap is 64 per worker, not a cluster-wide limit. Poll fan-out therefore scales with active workers and must be included when sizing the export services.

## Errors

Errors use JSON `{ "error": "..." }` for API-generated failures:

| HTTP status | Meaning |
| --- | --- |
| `400` | Invalid chain/address, pagination, or time range. |
| `429` | Per-worker rate limit exceeded; retry after `Retry-After` seconds. |
| `502` | Internal dashboard export endpoint unavailable, unconfigured, timed out, or returned a non-success response. |
| `503` | Per-worker service concurrency limit reached. |

## Request tracing and logs

Every HTTP response includes `X-Request-ID`. The public API generates a UUID for each request and forwards it to the private export reader; the reader accepts only a valid UUID. Include this ID when reporting an API failure.

The standalone containers write structured key/value events to Docker logs. `make public-api-logs` follows the active API and export-reader services. Search for the response's request ID to follow one call across services:

- `public_api_request`: route, status, API-side `durationMs`, `responseBytes` when known, completion/disconnect event, and for `/tokens` pages the validated `resource`, `origin`, `limit`, `offset`, and `paginationValid`.
- `public_api_upstream`: private export `resource`, `origin`, page parameters, upstream status and total `durationMs`; `headersMs`, `bodyMs`, `parseMs`, and `decodedBodyBytes` split the upstream fetch. `errorStage`, `errorName`, and safe network `causeCode` explain failures without logging raw errors. `sharedFetchId` joins one shared upstream fetch across concurrent client requests.
- `public_api_cache`: page cache `hit`/`miss`, or coalescing `join`/`joined`, with the same `sharedFetchId` and coalesced `waitMs`.
- `public_api_rejected`: quota (`429`) or concurrency (`503`) rejection, including page metadata for token-list requests. Check the response's `Retry-After` header before retrying.
- `public_export_request`: reader status, total `durationMs`, `responseBytes`, page parameters, `exportMs` (includes any snapshot wait), `serializationMs`, and completion/disconnect event.
- `public_export_failed`: generic export stage (`snapshot_wait`, `export`, or `serialize`) and sanitized error name.
- `snapshot_refresh_complete` / `snapshot_refresh_failed`: refresh `buildId`, request ID when request-triggered (otherwise `background`), duration, snapshot age, token counts, or a sanitized failure type.
- `snapshot_wait_complete` / `snapshot_wait_failed`: request ID, `buildId`, wait duration, snapshot age, and a generic failure category when a request waits for an initial or refreshed snapshot.
- `public_api_websocket`: handshake, rejection, close, or socket error with request ID and safe reason/code.

`durationMs` is measured inside the named server, not the caller's network round trip or client JSON processing. API `responseBytes` is the origin response size before Caddy compression; wire bytes can be lower when gzip is enabled. Read API, reader and snapshot events together: low server durations with a much higher client duration point to transfer or caller-side work; high `headersMs`/`bodyMs`/`exportMs`/`serializationMs` isolate server-side stages. For a caller-side report, record request start/end, URL path and page parameters, status, `X-Request-ID`, `Retry-After`, response bytes, and JSON parse duration. Never log authorization headers, service tokens, arbitrary query strings, request/response bodies, or raw upstream error messages. Token-route CA values are logged to identify the affected public on-chain asset; do not include unrelated personal or secret data in support reports.

## Setup and lifecycle

Configuration used by the standalone container:

| Variable | Purpose |
| --- | --- |
| `PUBLIC_API_EXPORT_TOKEN` | Private credential shared with the backend's `server/.env`; required for backend export requests. |
| `PUBLIC_API_PORT` | Internal listen port; the blue/green Compose slots map it to loopback host ports `3010` and `3011`. |
| `PUBLIC_API_INTERNAL_URL` | Private dashboard API base URL; deployed main and FOMO routes use the merged instance A API. |
| `PUBLIC_API_FOMO_INTERNAL_URL` | Private FOMO route upstream; set to the same merged A API and share `PUBLIC_API_EXPORT_TOKEN`. |

Set `PUBLIC_API_RUN=1` only in the standalone container to start the service process; the ordinary dashboard API does not enable this listener.

1. Set a long random `PUBLIC_API_EXPORT_TOKEN` in the backend's `server/.env`.
2. Copy `server/public-api.env.example` to `server/public-api.env`; set the same `PUBLIC_API_EXPORT_TOKEN` and point both internal API URLs to `http://signal-scan-api-a:3001`. Keep both secret files private and do not commit them.
3. Create/deploy the standalone API with `make public-api-deploy` (instance A). Check it with `make public-api-status` and `make public-api-logs`.
4. Stop or start only the standalone service with `make public-api-down` / `make public-api-up`. `make public-api-build` rebuilds its image. The dashboard API and login remain available when the public service is stopped.
5. `make public-api-runtime-deploy` is an alias for the blue/green Public API deployment on instance A; it does not recreate the dashboard API, web container, or database.

The standalone slots publish only on loopback (`127.0.0.1:3010` and `127.0.0.1:3011`) and host Caddy routes `/api/v1/*` to the active slot. The deploy target switches Caddy only after the candidate passes readiness and smoke checks; it does not install dashboard backend routes or recreate the web proxy. One slot receives traffic after cutover; two processes run briefly during a rollout, so do not load-balance between them because rate limit, cache, and in-flight state are process-local.

## Data exposure

This is a read-only data export, not a general dashboard API. The DTOs omit tracked-buyer details and internal dashboard notes. Wallet addresses, wallet-watch trades, FOMO handles, FOMO trades, FOMO positions, FOMO tokens, FOMO alerts, and measured holdings are public without authentication; do not expose this service if that disclosure is unacceptable. Only stored source history is returned; unavailable/expired source data is not reconstructed.
