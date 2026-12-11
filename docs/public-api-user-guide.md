# Signal Scan Public API — User Guide

**API version:** v1  
**Base URL:** `http://167.86.101.228:18080/api/v1`
**WebSocket URL:** `ws://167.86.101.228:18080/api/v1/ws` (market + tracked-wallet) · `ws://167.86.101.228:18080/api/v1/fomo/ws` (FOMO-user alerts)
**API type:** Read-only. Responses are built from data currently stored by Signal Scan.

This guide is for API consumers. Public endpoints do not require an account, API key, or `Authorization` header.

> **Privacy notice:** The API does not identify callers. Wallet addresses, wallet profiles, wallet-watch trades, FOMO handles, FOMO trades, FOMO positions, FOMO tokens, FOMO alerts, and FOMO wallets are publicly accessible. Do not send internal credentials or user login credentials to these endpoints.

> **Transport warning:** the API is unauthenticated, but dashboard login uses authentication credentials/tokens. Plain HTTP exposes those tokens in transit. Prefer a VPN or TLS-protected access for sensitive sessions.

## Quick start

Check the public service:

```bash
curl -sS http://167.86.101.228:18080/api/v1/status
```

Successful response:

```json
{"status":"ok","version":"v1"}
```

Fetch one page of tokens:

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/tokens?limit=10&offset=0'
```

Connect to the live inflow stream from a browser:

```js
const ws = new WebSocket('ws://167.86.101.228:18080/api/v1/ws');

ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data);
  if (message.type === 'ready') {
    console.log('Connected. Alert cursor:', message.afterId);
  } else if (message.type === 'inflow') {
    console.log('New inflow:', message.data);
  } else if (message.type === 'outflow') {
    console.log('New outflow:', message.data);
  }
});

ws.addEventListener('close', (event) => {
  console.log('WebSocket closed:', event.code, event.reason);
});
```

## General behavior

- REST uses HTTP; WebSocket uses WS.
- Query parameters are passed in the URL. GET endpoints do not require a request body.
- Responses are JSON with `camelCase` fields, except for the `after_id` query parameter.
- Timestamps are Unix epoch time in **milliseconds**.
- Missing values may be `null` or an empty array, depending on the field. Do not treat `null` as zero unless that matches your application’s semantics.
- Supported chains: `sol`, `base`, `bsc`, `robinhood`. FOMO token-stats routes also accept `eth`.
- Responses represent stored state and stored history. The API does not reconstruct expired source data or backfill missing history.
- This API is read-only. It does not provide dashboard write operations.

### Browser CORS policy

The REST API does **not** enable cross-origin browser access. A page served from another origin cannot call these REST endpoints directly with browser `fetch`; the browser blocks the response because it has no `Access-Control-Allow-Origin` header.

Use one of these patterns:

1. **Same-origin page:** if the page is served from the dashboard, call REST with a relative URL such as `/api/v1/alerts`.
2. **External website:** call the public REST API from your own backend, then expose only the data your frontend needs through your own origin. Do not add an unrestricted CORS proxy.
3. **Live WebSocket:** a browser on another origin can connect to the public WS endpoint for live events. REST catch-up after reconnect must still run server-side unless the page is same-origin.

`curl`, Node.js, and other server-side HTTP clients are not subject to browser CORS enforcement.

## Endpoint catalog

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/status` | Public service status. |
| `GET` | `/chains` | Supported chains. |
| `GET` | `/tiers` | Supported tiers. |
| `GET` | `/tokens` | Paginated token snapshot. |
| `GET` | `/tokens/{chain}/{address}` | Token details. |
| `GET` | `/tokens/{chain}/{address}/market` | Token market fields. |
| `GET` | `/tokens/{chain}/{address}/metrics` | Token metrics. |
| `GET` | `/tokens/{chain}/{address}/history` | Stored token history. |
| `GET` | `/tokens/{chain}/{address}/description` | Stored CA summary and details. |
| `GET` | `/tokens/{chain}/{address}/detail` | Distribution metrics and top-100 holder table. |
| `GET` | `/tokens/{chain}/{address}/balance-chart` | Top-100 balance series (`day`, `week`, `month`). |

| `GET` | `/wallets` | Paginated tracked-wallet records. |
| `GET` | `/wallets/{id}/trades` | Time-bounded wallet-watch trades ordered by ID. |
| `GET` | `/fomo/tokens` | Paginated token table with `fomoUsers`. |
| `GET` | `/fomo/tokens/{chain}/{address}` | One token with `fomoUsers`. |
| `GET` | `/fomo/tokens/{chain}/{address}/users` | Per-token FOMO user stats. |
| `GET` | `/fomo/alerts` | FOMO-user alert observations ordered by ID. |
| `GET` | `/fomo/users` | Paginated FOMO watch-list. |
| `GET` | `/fomo/users/{id}/trades` | Time-bounded FOMO buy/sell alerts ordered by ID. |
| `GET` | `/fomo/users/{id}/positions` | Stored FOMO positions, balance measurements, and refresh metadata. |
| `GET` | `/fomo/wallets` | Paginated FOMO tracked wallets. |
| `GET` | `/fomo/wallets/{id}/trades` | Time-bounded FOMO wallet watch trades. |
| `WS` | `/ws` | Live stream of tracked-wallet `trackerBuy` (inflow) and `trackerSell` (outflow) alerts. |
| `WS` | `/fomo/ws` | Live stream of FOMO-user `trackerBuy` (inflow) and `trackerSell` (outflow) alerts across supported chains. |
 
Supported chain values for token description: `sol`, `base`, `bsc`, `robinhood`, `eth`. Address/CA length is 1–128 characters.

### CA description — `GET /tokens/{chain}/{address}/description`

The public endpoint returns a stored description whether or not the CA is tracked or scan data is complete:

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/tokens/base/0x1234567890abcdef1234567890abcdef12345678/description'
```

```json
{"data":{"chain":"base","ca":"0x1234567890abcdef1234567890abcdef12345678","summary":"Project summary","details":"Longer project description."}}
```

`data` contains `chain`, canonical `ca`, `summary`, and `details`. Valid EVM CAs are canonicalized; Solana casing is preserved. Missing descriptions return `404 {"error":"description not found"}`; invalid identities return `400 {"error":"invalid token identity"}`; unavailable sources return `502 {"error":"data source unavailable"}`. Reads are uncached for fresh updates.
In the dashboard, a stored non-empty `summary` appears as a single line spanning the ticker identity columns through CA. Hovering or keyboard-focusing that line opens the full `details` preview. The dashboard reads this resource lazily as rows approach the viewport.


Descriptions are read from `token_descriptions` in the main database. Normal writer database initialization creates this table. Before deploying a read-only public reader that requires it, initialize/migrate the database by opening it through the normal writer path first; the reader must not be the first process to open an uninitialized database. Private dashboard `note` and `user_note` fields are never published.

The public API remains read-only. Administrators write descriptions through the separate private dashboard API (not `/api/v1`), authenticated with Firebase:

```bash
curl -sS -X PUT 'https://<dashboard-origin>/api/tokens/base/0x1234567890abcdef1234567890abcdef12345678/description' \
  -H "Authorization: Bearer ${FIREBASE_ID_TOKEN}" \
  -H 'Content-Type: application/json' \
  --data '{"summary":"Project summary","details":"Longer project description."}'
```

The body must be a JSON object containing exactly the required string properties `summary` and `details`. Each can be empty to clear its value; sending both as empty strings clears the description. Whitespace is preserved. Maximum lengths are 2,000 UTF-16 code units for `summary` and 100,000 for `details`. Invalid input returns `400` without changing the database. Admin upsert works even for untracked CAs and incomplete scan records.

Append each path to the Base URL. For example, `/tokens/sol/So111...` becomes `http://167.86.101.228:18080/api/v1/tokens/sol/So111...`.

## Service and catalogs

### `GET /status`

```json
{"status":"ok","version":"v1"}
```

This reports that the public API process is responding. It does not confirm that the backend export source is healthy; data endpoints can still return `502`.

### `GET /chains`

```json
{"data":["sol","base","bsc","robinhood"]}
```

### `GET /tiers`

```json
{"data":["S+","S","A+","A","B+","B","P"]}
```

## Tokens and market data

### Token list — `GET /tokens`

| Parameter | Default | Bounds | Meaning |
| --- | ---: | ---: | --- |
| `limit` | `50` | `1–100` | Maximum number of tokens in the page. |
| `offset` | `0` | `0–1000000` | Starting position in the current list. |

Example:

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/tokens?limit=50&offset=0'
```

Response:

```json
{
  "generatedAt": 1700000000000,
  "data": [
    {
      "id": "sol:token-address",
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
          "marketCap": 1700000000000,
          "volume24h": 1700000000000,
          "holders": 1700000000000,
          "fresh": 1700000000000,
          "symbol": 1700000000000,
          "icon": 1700000000000
        }
      },
      "metrics": {
        "score": 3,
        "pass": {"fresh": true, "t100": true, "lf": false},
        "fresh": 24.7,
        "rawFresh": 24.7,
        "freshCurrent": true,
        "freshUpdatedAt": 1700000000000,
        "t100": {"pct": 25, "multiple": 1.25},
        "lf": 69000000,
        "trackedHolding": 4.2,
        "trackedInflow": 1250,
        "trackedInflowEstimated": true,
        "trackedActivityAt": 1700000000000
      },
      "balanceRange": {
        "d1": {"peak": 1200, "trough": 900},
        "d7": null,
        "d30": null
      },
      "history": {
        "marketCap": [{"t": 1700000000000,"value":1000000}],
        "holders": [],
        "fresh": [],
        "t100": [{"t": 1700000000000,"value":25,"peakBalance":69000000,"troughBalance":52000000}]
      }
    }
  ],
  "nextOffset": 50
}
```

`nextOffset` is the offset for the next page. `null` means the current list has no more rows. Offset pagination can shift if the token list changes between requests.

### Token details and subresources

```text
GET /tokens/{chain}/{address}
GET /tokens/{chain}/{address}/market
GET /tokens/{chain}/{address}/metrics
GET /tokens/{chain}/{address}/history
```

Examples:

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/tokens/sol/So11111111111111111111111111111111111111112'
curl -sS 'http://167.86.101.228:18080/api/v1/tokens/sol/So11111111111111111111111111111111111111112/market'
```

Token, market, metrics, history, single FOMO-token, detail, balance-chart, and activity lookups match the exact chain and address. Removing a CA from the dashboard does not hide it from these lookups if the database retains a tracking row or public token data (token state, holder snapshots, a balance series, a description, or watch/FOMO trades). Lookups do not restore tracking; token lists still include only complete, actively tracked CAs. Missing scalars remain `null`; absent history and series points remain empty arrays. `/detail` still requires a `token_state` row. Unknown CAs, CAs marked Pass, and known unit prices above $5 return `404`; `502` means the private backend is unavailable.

The `history` arrays contain every snapshot currently retained for that CA; they are not downsampled for the token lookup, including `/history`. New successful observations are appended even when market cap is unchanged. There is no point-count retention cap, so DB storage and response size grow with observation volume. Data previously discarded by the former 96-point market-cap and 256-point other-history caps cannot be reconstructed; no backfill is performed.

`metrics.trackedHolding` is the tracked-wallet token amount as a percentage of token supply (`null` when supply is unknown). Alert `snapshot.trackedHoldingPct` is the same measure captured when the alert was stored (`null` when no token state was available).

`metrics.fresh` is the gated Fresh-wallet percentage the dashboard emits (`null` when the factor is hidden); `metrics.rawFresh` is the ungated measurement. `metrics.trackedInflow` is net USD over the trailing 24h (may be negative); `metrics.trackedInflowEstimated: true` marks a total containing historical OHLCV estimates, shown with `≈` on the dashboard. `metrics.trackedActivityAt` is the newest tracked buy/sell timestamp (`0` when none). `balanceRange` is `null` until balance snapshots exist, and each window is `null` independently. `iconUrl` is relative to the API origin; the dashboard serves `/api/token-avatar/...` publicly.

For Solana, `metrics.lf` is the stored token amount, including zero and values outside the configured band; `metrics.pass.lf` reports the band test separately. When the on-chain worker supplied it, `metrics.lfDetails` includes the exact decimal `totalUnits`, `poolUnits`, `mayhemUnits`, exclusive cutoff (UTC epoch seconds), coverage and supporting evidence. Legacy values have no fabricated evidence. Missing LF is `null`; reading a token does not trigger collection.

### Token detail and balance chart

```text
GET /tokens/{chain}/{address}/detail
GET /tokens/{chain}/{address}/balance-chart?window=day|week|month
```

Detail returns distribution metrics plus the top-100 holder table:

```json
{
  "ca": "token-address", "chain": "sol", "price": 0.001, "supply": 1000000000, "holders": 1200,
  "freshSupplyPct": 24.7, "top100SupplyPct": 25, "medianHolderAmount": 500000, "medianHolderUsd": 500,
  "top100": [{
    "address": "holder-address", "percentOwnership": 5, "balance": 50000000, "balanceUsd": 50000,
    "addrType": 1, "isNew": false, "chg24h": 1.5, "name": "entity-label"
  }],
  "snapshotAt": 1700000000000
}
```

Missing scalars are `null`; `top100` is empty when no snapshot exists. `addrType` is the source classification. A CA with a `token_state` row returns available detail fields even after untracking, unless it is marked Pass or has a known unit price above $5. Without a `token_state` row, detail returns `404`. Top-100 addresses/labels are public on-chain data but reveal wallet correlation; handle them accordingly.

Balance chart returns the top-100 cohort's total balance series:

```json
{
  "source": "nansen",
  "points": [{"t": 1700000000000, "total": 69000000, "totalUsd": 69000, "holders": 100, "inflow": 1200}],
  "cachedAt": 1700000000000
}
```

`window` defaults to `day`; invalid values return `400`. `source` is `nansen` for a cached Nansen series or `snapshots` for the local fallback. `t` is epoch milliseconds; optional fields are `null` when unavailable. The endpoint serves cache/snapshots without a synchronous upstream fetch; a stale cached series may trigger a background refresh.

## Token activity

### `GET /tokens/{chain}/{address}/activity`

`from` and `to` are optional Unix epoch-millisecond timestamps defining the half-open interval **`[from, to)`**. If omitted, they default to the last 24 hours through the current time. The interval must be positive and no longer than 31 days.

Example:

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/tokens/sol/So11111111111111111111111111111111111111112/activity?from=1700000000000&to=1700086400000'
```

```json
{
  "chain": "sol",
  "ca": "token-address",
  "from": 1700000000000,
  "to": 1700086400000,
  "buys": 3,
  "sells": 1,
  "buyUsd": 1200,
  "sellUsd": 300,
  "netInflowUsd": 900,
  "estimated": true
}
```

Aggregates use stored wallet-watch trades, not FOMO activity. `netInflowUsd = buyUsd - sellUsd`; `estimated: true` marks totals that include historical OHLCV estimates, not exact execution values.

## Alerts REST

### `GET /alerts`

| Parameter | Default | Bounds | Meaning |
| --- | ---: | ---: | --- |
| `after_id` | `0` | Non-negative integer | Return alerts whose IDs are greater than this cursor. |
| `limit` | `50` | `1–100` | Maximum number of alerts in the page. |

Example:

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/alerts?after_id=0&limit=50'
```

```json
{
  "data": [
    {
      "id": 42,
      "ca": "token-address",
      "chain": "sol",
      "metric": "trackerBuy",
      "value": 250,
      "responseAt": 1700000000000,
      "snapshot": {
        "capturedAt": 1700000000000,
        "symbol": "TICKER",
        "marketCap": 1000000,
        "marketCapAt": 1700000000000,
        "freshPct": 24.7,
        "t100Multiple": 1.25,
        "lf": 69000000,
        "trackedHoldingPct": 4.2,
        "iconUrl": "/api/token-avatar/sol/token-address",
        "xHandle": "token_x"
      }
    }
  ],
  "nextId": 42,
  "oldestAvailableId": 1,
  "gap": false
}
```

`metric` can be `fresh`, `t100`, `trackerBuy`, or `trackerSell`. REST returns all alert types; WebSocket streams `trackerBuy` (as `inflow`) and `trackerSell` (as `outflow`). `nextId` is the cursor for the next request. If there are no newer rows, it remains at the supplied cursor. `oldestAvailableId` can be `null` when no alerts are stored.

`gap: true` means the supplied cursor predates the retained alert range, commonly because older rows were pruned. Pruned rows cannot be recovered; continue from the retained range and record that a gap occurred.

Alert DTOs exclude buyer identities, FOMO metadata, and dashboard notes.

## Live inflow & outflow WebSocket

### Connect

```text
ws://167.86.101.228:18080/api/v1/ws
```

No API key is required. The stream is server-to-client; clients must not send commands or subscription messages.

The FOMO-user stream is at `ws://167.86.101.228:18080/api/v1/fomo/ws`. It uses the same protocol and streams `fomo`-origin `trackerBuy` (inflow) and `trackerSell` (outflow) alerts; recover with `GET /fomo/alerts?after_id=<id>`. Both paths share the per-process connection limit and use the same merged database with independent feed filters. Reset saved B-instance alert cursors after the one-time feed migration.

The server sends one `ready` message after connection setup:

```json
{"type":"ready","afterId":42}
```

`afterId` is the latest stored alert ID at connection initialization. After that, each newly stored alert is streamed:
- `metric: "trackerBuy"` is sent as type `"inflow"`.
- `metric: "trackerSell"` is sent as type `"outflow"`.

```json
{
  "type": "inflow",
  "data": {
    "id": 43,
    "ca": "token-address",
    "chain": "sol",
    "metric": "trackerBuy",
    "value": 250,
    "responseAt": 1700000000000,
    "snapshot": {
      "capturedAt": 1700000000000,
      "symbol": "TICKER",
      "marketCap": 1000000,
      "marketCapAt": 1700000000000,
      "freshPct": 24.7,
      "t100Multiple": 1.25,
      "lf": 69000000,
      "trackedHoldingPct": 4.2,
      "iconUrl": "/api/token-avatar/sol/token-address",
      "xHandle": "token_x"
    }
  }
}
```

Or for a tracked-wallet sell:

```json
{
  "type": "outflow",
  "data": {
    "id": 44,
    "ca": "token-address",
    "chain": "sol",
    "metric": "trackerSell",
    "value": 250,
    "responseAt": 1700000000000,
    "snapshot": {
      "capturedAt": 1700000000000,
      "symbol": "TICKER",
      "marketCap": 1000000,
      "marketCapAt": 1700000000000,
      "freshPct": 24.7,
      "t100Multiple": 1.25,
      "lf": 69000000,
      "trackedHoldingPct": 4.2,
      "iconUrl": "/api/token-avatar/sol/token-address",
      "xHandle": "token_x"
    }
  }
}
```

`value` is the USD value stored on the alert; `responseAt` is the timestamp of the stored trade event. An event is sent only after the alert has been stored successfully. A duplicate trade that is deduplicated does not create a new alert. Market alerts (`fresh` and `t100`) are not streamed.

### Browser: receive live events

A browser on any origin can open the public WebSocket and receive live events:

```js
const ws = new WebSocket('ws://167.86.101.228:18080/api/v1/ws');

ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data);
  if (message.type === 'ready') {
    console.log('Connected. Alert cursor:', message.afterId);
  } else if (message.type === 'inflow') {
    console.log('New inflow:', message.data);
  } else if (message.type === 'outflow') {
    console.log('New outflow:', message.data);
  }
});
```

With `?after_id=<last-cursor>`, the WebSocket replays durable inflows after the cursor. Persist `cursor` messages as the cursor advances over filtered rows. Delivery is at-least-once; deduplicate by `data.id`.

### Replay cursors and readiness

For durable reconnect, connect to either WebSocket path with `?after_id=<last-cursor>`. Without the parameter the connection remains live-only. Persist `cursor` message `afterId` values as well as inflow IDs; filtered rows still advance the durable consumer position. Delivery is at-least-once, so deduplicate inflows by `data.id`. A `cursor_gap` or `invalid_cursor` message means the cursor cannot be replayed (retention gap or future ID); the server closes with `1008` and supplies the oldest retained ID when available. `1012` means the service is draining for replacement; reconnect with the last persisted cursor.

`GET http://167.86.101.228:18080/readyz` is the deployment readiness probe. It returns `200` with `{ "status": "ready", "release": "<RELEASE_ID>" }` only when token configuration is present and authenticated real exports from both main and FOMO backends succeed. It is bounded, omits backend details, and does not consume public rate-limit quota. `/api/v1/status` remains a shallow process-only check.

### Recover missed events after reconnect

Use `GET /alerts?after_id=<saved-id>` to catch up after reconnect. The REST request is subject to browser CORS. For a browser page hosted on the dashboard, use a same-origin relative URL such as `/api/v1/alerts`. A page hosted on a different origin cannot fetch this REST endpoint directly; perform catch-up in your application backend and return the result to your frontend through your own same-origin endpoint.

The following Node.js 20+ example runs in a backend process. It uses the `ws` package for WebSocket and Node’s built-in `fetch`, so browser CORS does not apply. Install the client dependency with `npm install ws`.

```js
import { WebSocket } from 'ws';

const API = 'http://167.86.101.228:18080/api/v1';
const WS_URL = `${API.replace('http:', 'ws:').replace('https:', 'wss:')}/ws`;
let lastProcessedId = null; // Replace with durable storage if restart recovery is required.
let queue = Promise.resolve();
let retryDelayMs = 1000;

async function catchUp(afterId, throughId) {
  let cursor = afterId;
  while (cursor < throughId) {
    const url = new URL(`${API}/alerts`);
    url.searchParams.set('after_id', String(cursor));
    url.searchParams.set('limit', '100');

    const response = await fetch(url);
    if (!response.ok) throw new Error(`Alert catch-up failed: HTTP ${response.status}`);
    const page = await response.json();
    if (page.gap) console.warn('Alert history gap: older rows have been pruned.');

    for (const alert of page.data) {
      if (alert.id > throughId) break;
      if (alert.metric === 'trackerBuy') await handleInflow(alert);
      // Advance past every alert type; REST returns more than inflow events.
      lastProcessedId = alert.id;
    }

    if (page.nextId <= cursor) break;
    cursor = Math.min(page.nextId, throughId);
    lastProcessedId = Math.max(lastProcessedId, cursor);
  }
}

function connect() {
  const ws = new WebSocket(WS_URL);
  ws.on('message', (raw) => {
    queue = queue.then(async () => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'ready') {
        if (lastProcessedId === null) {
          // First connection: start live at the server-provided cursor, no history replay.
          lastProcessedId = message.afterId;
        } else {
          // Reconnect: recover stored inflows up to the new connection's ready cursor.
          await catchUp(lastProcessedId, message.afterId);
        }
        return;
      }

      if (message.type === 'inflow' && message.data.id > lastProcessedId) {
        await handleInflow(message.data);
        lastProcessedId = message.data.id;
      }
    }).catch((error) => console.error('Signal Scan consumer error:', error));
  });

  ws.on('open', () => { retryDelayMs = 1000; });
  ws.on('close', () => {
    setTimeout(connect, retryDelayMs);
    retryDelayMs = Math.min(retryDelayMs * 2, 30000);
  });
  ws.on('error', (error) => console.error('Signal Scan WebSocket error:', error.message));
}

async function handleInflow(alert) {
  // Replace with application logic. Persist/commit by alert.id for idempotency.
  console.log(alert.chain, alert.ca, alert.value, alert.id);
}

connect();
```

This example keeps its cursor in memory; persist `lastProcessedId` durably if the consumer must recover after a process restart. If `gap` is `true`, pruned alerts cannot be recovered. Production consumers should also define how to handle fetch failures and event-processing failures without advancing their durable cursor prematurely.

### Heartbeat, limits, and close behavior

- The server sends ping frames about every 25 seconds. Standard WebSocket clients answer with pong automatically; do not disable pong handling.
- The HTTPS proxy has a 75-second read-idle timeout. Heartbeats keep an idle connection alive.
- At most 64 concurrent WebSocket connections are accepted per process. Excess handshakes receive HTTP `503`.
- The feed is polled once per process and shared among connected clients.
- Slow consumers may be disconnected to protect memory. Reconnect and perform REST catch-up as described above.
- If the backend export source is unavailable during connection setup or polling, the server closes the connection with `1011`. Client messages are rejected with `1008`; a slow consumer may be closed with `1013`.
- Do not assume exactly-once delivery across reconnects. Deduplicate by alert ID and use the REST cursor for catch-up.

## Wallets and wallet trades

### Wallet list — `GET /wallets`

`limit` defaults to `50` and is bounded to `1–100`; `offset` defaults to `0` and is bounded to `1000000`.

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/wallets?limit=50&offset=0'
```

```json
{
  "data": [
    {"id":"wallet-id","address":"wallet-address","chain":"sol","name":"Wallet","tags":["whale"],"clan":null}
  ],
  "nextOffset": 50
}
```

Wallet addresses, names, and tags are public. Offset pages can shift when the wallet list changes.

### Trades — `GET /wallets/{id}/trades`

| Parameter | Default | Bounds | Meaning |
| --- | ---: | ---: | --- |
| `from` | 24 hours ago | — | Unix epoch ms, inclusive. |
| `to` | Current time | — | Unix epoch ms, exclusive. |
| `after_id` | `0` | Non-negative integer | Trade ID cursor. |
| `limit` | `50` | `1–100` | Maximum rows in a page. |

The interval must be positive and no longer than 31 days. Only stored `source=watch` trades are returned; the interval is `[from, to)`.

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/wallets/wallet-id/trades?from=1700000000000&to=1700086400000&after_id=0&limit=50'
```

```json
{
  "data": [
    {
      "id": 17,
      "walletId": "wallet-id",
      "ca": "token-address",
      "chain": "sol",
      "ts": 1700000000000,
      "side": "buy",
      "amountUsd": 250,
      "price": 0.001,
      "tx": "transaction-id"
    }
  ],
  "nextId": 17
}
```

`nextId` is the last row ID to use as the next `after_id`; `null` means there is no next page for the current query. Trades outside the selected time range are excluded.

## FOMO watch-list and activity

FOMO routes read from the merged dashboard database. They return `502` when the private dashboard export endpoint is unreachable. FOMO token routes accept `eth` in addition to `sol`, `base`, `bsc`, and `robinhood`.

### Token table — `GET /fomo/tokens`

Returns the merged dashboard's tracked tokens. Each entry is the same payload as `GET /tokens` plus `fomoUsers`, the rows the dashboard's FOMO sub-table renders:

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/fomo/tokens?limit=50&offset=0'
```

```json
{
  "generatedAt": 1700000000000,
  "data": [
    {"id":"base:0xtoken","ca":"0xtoken","chain":"base","fomoUsers":[{"handle":"@trader","buyUsd":1250,"sellUsd":400,"buys":3,"sells":1,"trades":4,"lastTs":1700000000000,"balUsd":5000}]}
  ],
  "nextOffset": null
}
```

`GET /fomo/tokens/{chain}/{address}` returns one entry with the same shape, including for removed or inactive CAs retained by the FOMO data source. The same point-lookup rules apply as for `/tokens/{chain}/{address}`.

### Alerts and wallets — `GET /fomo/alerts`, `/fomo/wallets`

`GET /fomo/alerts?after_id=<id>&limit=<n>` mirrors `/alerts`: same DTO, `nextId`, and `gap` semantics, filtered to FOMO-user observations from the merged feed. `GET /fomo/wallets` and `GET /fomo/wallets/{id}/trades` return FOMO watch data from the same merged dashboard database.

### FOMO users — `GET /fomo/users`

```bash
curl -sS 'http://167.86.101.228:18080/api/v1/fomo/users?limit=50&offset=0'
```

```json
{
  "data": [
    {"id":"fomo-user-id","handle":"@trader","name":"Trader","tags":["clan-a"],"clan":"a","userId":"fomo-user-id","walletSolana":null,"walletEvm":"0x...","source":"manual"}
  ],
  "nextOffset": null
}
```

`limit` defaults to `50`; `offset` defaults to `0`. Optional identity fields are `null` when unset.

### Token stats — `GET /fomo/tokens/{chain}/{address}/users`

Returns the same per-user aggregation the dashboard's FOMO table renders:

```json
{
  "data": [
    {"handle":"@trader","name":"Trader","tags":["clan-a"],"clan":"a","buyUsd":1250,"sellUsd":400,"buys":3,"sells":1,"trades":4,"lastTs":1700000000000,"holdingAmount":5000000,"holdingPct":0.5,"balUsd":5000}
  ]
}
```

`buyUsd` and `sellUsd` cover the trailing 24 hours and are never netted; each is `null` when any in-window amount is unresolved. `lastTs` is `0` for a user whose membership comes only from a stored position or measured holding. Holding fields are omitted when the amount, price, or market cap is unknown.

### Trades — `GET /fomo/users/{id}/trades`

Same parameters and pagination as wallet trades: `from`/`to` default to the last 24 hours, `after_id` defaults to `0`, and `limit` defaults to `50`.

```json
{
  "data": [
    {"id":17,"userId":"fomo-user-id","handle":"@trader","eventId":"fomo-swap:...","ca":"token-address","chain":"base","side":"buy","usdValue":200,"tradeUsd":100,"price":0.001,"token":"TICKER","ts":1700000000000,"source":"fomo"}
  ],
  "nextId": 17
}
```

`usdValue` is type-dependent (post-fill value for a buy, signed realised PnL for a sell). Use `tradeUsd` for spend/proceeds; it is the USD actually traded.

### Positions — `GET /fomo/users/{id}/positions`

```json
{
  "data": [
    {
      "ca":"token-address","chain":"base","tradeId":"trade-id","status":"open",
      "amount":1000,"costBasisUsd":100,"avgEntryPrice":0.1,"priceUsd":0.2,
      "realizedPnlUsd":0,"unrealizedPnlUsd":100,"fetchedAt":1700000000000,
      "holdings":[{"source":"rpc","amount":1000,"pct":0.01,"capturedAt":1700000000000,"wallet":"0x..."}]
    }
  ],
  "freshness": {
    "balances":{"checkedAt":1700000000000,"capturedAt":1699999999000,"complete":true,"truncated":false,"available":true},
    "positions":{"checkedAt":1700000000000}
  }
}
```

`costBasisUsd` is money actually spent, not the alert's mark-to-market value. `holdings[].source` is `api` (FOMO balances) or `rpc` (wallet-balance measurement); `wallet` appears only for `rpc`. A CA with a measured holding but no position row has `null` position fields and `fetchedAt: 0`. Unknown users return an empty `data` array.

`freshness` reports the last upstream refresh: `checkedAt` is when the refresh ran, `capturedAt` when the balance snapshot was taken, and `complete`/`truncated`/`available` whether the balance list was partial, row-capped, or unreadable. Either entry is `null` when never refreshed.

## Pagination and request limits

- `limit` defaults to `50` and is bounded to `1–100` for token, wallet, FOMO-token, FOMO-wallet, FOMO-user, trade, and alert lists.
- `offset` is used for token, wallet, FOMO-token, FOMO-wallet, and FOMO-user lists and is bounded to `1000000`.
- `after_id` is used for alerts, wallet trades, FOMO alerts, and FOMO trades and must be a non-negative integer.
- Activity and trade time ranges use epoch milliseconds and the half-open interval `[from, to)`, with a maximum span of 31 days.
- The HTTP quota is shared by all callers: 120 requests per minute per process. A `429` response includes `Retry-After` in seconds.
- At most 24 HTTP requests are processed concurrently; excess requests receive `503` with `Retry-After: 1`.
- The WebSocket limit is 64 concurrent connections per process and is independent of the HTTP quota.
- Quotas and caches are process-local; production runs one public API replica to keep behavior consistent.
- Token lists and lookups share a snapshot refreshed in a read-only worker every 15 seconds. `generatedAt` records capture time. Failed refreshes retain a snapshot only while it is less than 60 seconds old; beyond that, token requests fail unavailable. Offset pages are not pinned across refreshes; deduplicate by token ID during long scans.
- Successful token/detail responses cache for 5 seconds; wallet/user lists, balance charts and per-token FOMO statistics for 15 seconds; activity/trades/positions for 1 second; REST alerts for 500 ms. Errors are not cached. Snapshot responses never remain cached beyond the snapshot's age bound.
- Omitted activity/trade time bounds use a last-24-hour range anchored to a one-second boundary. Explicit time bounds keep millisecond precision.
- Keep full scans non-overlapping and use ID cursors for incremental trades/alerts; retry transient failures with backoff and jitter.

## Errors and recovery

API-generated errors commonly use this shape:

```json
{"error":"invalid pagination"}
```

| HTTP/status | Common cause | Consumer action |
| ---: | --- | --- |
| `400` | Invalid chain/address, pagination, or time range. | Correct the path/query; do not retry the same invalid request. |
| `404` | Unknown CA, Pass, or known unit price above $5; `/detail` also needs a `token_state` row. | Do not retry in a loop; ask an operator to inspect the request ID and reason. |
| `429` | HTTP quota exceeded; `Retry-After` is included. | Wait at least the indicated duration, then retry with backoff. |
| `502` | Private backend export failed, is unconfigured, or timed out. | Retry with backoff; avoid tight loops. |
| `503` | HTTP concurrency limit or WebSocket connection cap. | Retry HTTP later; wait before reconnecting WebSocket. |
| WebSocket `1011` | Backend data source unavailable during stream setup or polling. | Reconnect with backoff; use REST status/catch-up as appropriate. |
| WebSocket `1013` | Consumer is reading too slowly. | Reduce processing/backlog, reconnect, then catch up via REST. |

Network/proxy failures may not return JSON. A successful `GET /status` does not guarantee that every backend data endpoint is ready.

## Diagnosing requests

Every HTTP response includes `X-Request-ID`. Include it with the endpoint, query parameters, status, request start/end time, and response bytes when reporting a problem. Token 404 responses share the generic body `{ "error": "token not found" }`; a point-lookup 404 can indicate an unknown CA, Pass, a known price above $5, or missing `token_state` for `/detail`. Missing or stale metrics alone do not cause a point-lookup 404.

Operators with deployment-host access can search the request ID across `public_api_request`, `public_api_upstream`, and `public_export_request` using `make public-api-logs`. Exporter diagnostics include the token lookup reason and any `missingFields`; `sharedFetchId` links concurrent calls that shared one upstream fetch. API `durationMs` excludes client network transfer and JSON parsing, so report caller-side elapsed time separately. Logs do not include request/response bodies or credentials.

## Data and security notes

- The API is public and read-only; it has no caller identity or API keys.
- Wallet addresses, wallet profiles, wallet-watch trades, FOMO handles, FOMO trades, FOMO positions, and measured holdings are public to all callers.
- Only retained, stored data is returned. REST cursors can report `gap` after older rows have been pruned.
- Never put `PUBLIC_API_EXPORT_TOKEN` in a client, browser bundle, URL, or request to a public endpoint. That credential is only for service-to-service access to the private backend export.
- The API does not expose dashboard write operations, login, tracked-buyer details, or internal dashboard notes.
