# signal_scan

CT alpha-signal dashboard for memecoin tracking: token signal table (framework01), tracked-wallet management with CSV import/export, and a CA tracking queue.

UI-first: all data comes from a swappable service layer (`src/services/dataStore.ts`) backed by localStorage with mock seed data. The real API layer (Birdeye + GMGN pipeline, see docs/) will replace this implementation later without touching any component.

## Stack

Vite · React 18 · TypeScript (strict) · Tailwind CSS v4

## Dev

```bash
npm i
npm run dev       # dev server
npm run build     # tsc + vite -> dist/
npm run preview   # serve the production build locally
```

## CSV format

Header is `address,name,tags,chain,source` with an OPTIONAL trailing `clan` column (legacy 5-column files still import).

- `tags`: multiple tags inside one cell, separated by `;`
- `chain`: one of `sol`, `base`, `bsc`
- `clan` (optional): display-only label shown beside the wallet name (Wallet tab and the "Tracked by" rows). It never filters or routes anything.
- Rows with an empty address or an unknown chain are skipped and shown with a reason in the import preview before committing.

Example:

```csv
address,name,tags,chain,source,clan
0x6A2f9C4e1B7d3F8a5E0c2D6b9A4f7C1e3D5b8E2a,CT01,sniper;fresh-wallet,sol,gmgn,a
Fg9xK2mR7qT4vBn8cLd3Ws6Za1Py5Ue9HjA,CT03,whale,sol,birdeye,b
```

## CA search

The dashboard search matches CA addresses and tickers, is independent of table filters, and includes inactive entries. Results show the stored tracking lifecycle state and token avatar; the API limits each search to 50 entries.

## Complete CA export

The dashboard toolbar downloads the full database CA inventory from `GET /api/exports/cas.csv`; the endpoint is authenticated for admin/viewer roles. It is independent of dashboard filters and includes inactive CAs. Each row represents one `(chain, CA)` identity. The appended `description_snapshots_json` column preserves every stored metric-history and text-description revision, with point/source and capture metadata.

The API builds immutable exports in a background worker. It refreshes the latest snapshot every 5 minutes and serves it only while it is at most 15 minutes old. Daily UTC snapshots are retained for 48 hours; startup and periodic refreshes create a missing current-day snapshot if the service missed midnight. While no fresh export is available, the endpoint returns `202` and the dashboard waits; per-user download throttling returns `429` with `Retry-After`. `CA_EXPORT_DIR` must be persistent and shared by API replicas; refresh age and throttle defaults are configurable with `CA_EXPORT_REFRESH_MS`, `CA_EXPORT_MAX_AGE_MS`, `CA_EXPORT_QUOTA_LIMIT`, and `CA_EXPORT_QUOTA_WINDOW_MS` (see `server/.env.example`).


## Deploy (Docker)

```bash
docker build -t signal_scan .
docker run -d -p 8080:80 --name signal_scan signal_scan
# open http://<vps-ip>:8080
```

## Production deployment

Production is deployed at `root@167.86.101.228`. The dashboard and public API are live at <http://167.86.101.228:18080/>; Caddy routes dashboard traffic to loopback `8124` and API/readiness traffic to the active loopback slot (`3010` or `3011`). The public monitor is live at <http://167.86.101.228:8443/> and proxies to loopback `8126`. `make edge-deploy`, `make public-api-bluegreen-deploy`, `make monitor-public-site-deploy`, and `make docs-deploy` update these surfaces without restarting the dashboard API or writers. Firebase Auth already lists `167.86.101.228` (no scheme or port) as an authorized domain; keep the existing Firebase `authDomain`. The dashboard still requires Google sign-in; OAuth sign-in itself was not exercised.

Solana tracked wallets, EVM wallet groups, and FOMO users/trades/holdings share the A database. `SHOW_FOMO=on` enables the FOMO surface; it does not exclude Solana or EVM data. The gateway, monitor, public API, and host watchers use the single A API upstream. Keep the retired B directory and database for rollback; do not start its API while the merged deployment is active.

At 00:00, 04:00, 08:00, 12:00, 16:00, and 20:00 UTC the API validates and reconciles the SOL watchlist from `https://smartmoney-web-ashy.vercel.app/api/leaderboard`. Names use `label - tag`, omit missing parts, and fall back to `W{leaderboard position}` when both are absent. Wallets missing from a complete snapshot are hidden from active tracking; the sync does not delete wallets, trades, or holdings. Returning wallets reuse their existing ID and metadata. EVM rows and tracked CA records are not changed by reconciliation. Empty, incomplete, or malformed snapshots abort before modifying wallets. The initial run waits for the next UTC slot; runs never overlap. Dashboard's `SOL wallets tracked` tile counts the active watchlist independently of the token view.

Removing a SOL wallet through the admin wallet API also hides it without deleting its history. If it appears on a subsequent leaderboard snapshot, the sync restores tracking under the same ID.

The wallet-watch daemon refreshes the API wallet list independently and rebuilds Solana WebSocket subscriptions when it changes. After reconciliation, the API sequentially scans each SOL wallet against both SPL token programs and checks every SOL CA admitted since `systemDeployAt`; it persists nonzero holdings and existing watch-buy pairs, while untracked zero pairs do not create tombstone rows. USD Bal uses the stored token price and stays unknown when price is unavailable. RPC failures or any raw/unparsed token-account entry preserve that wallet's prior snapshot. RPC calls use the shared Solana limiter plus at least 600 ms between requests. Existing SOL trade history remains the source for buys/sells/inflow; measured holdings add display membership without fabricated trades.

Adding a wallet or changing its address re-queues only that wallet against active tracked CAs admitted since `systemDeployAt` on its chain; an import queues only newly added or changed wallets. Adding or reactivating a CA creates a chain-scoped target revision for every wallet on that chain without invalidating completed results for other CAs; omissions remain retryable and never erase the last good balance. Wallet discovery persists per-wallet progress and identity epochs, drains batches fairly, and resumes after restart; SOL targeted work uses mint-filtered RPC for up to two pending CAs, while larger/full refreshes read SPL and Token-2022 sequentially with at least 600 ms between calls. New or changed wallet lists also queue FOMO-user balance discovery; new/reactivated CAs queue all FOMO users. FOMO refreshes retain upstream cooldowns, and incomplete responses are not treated as zero. Positive measured balances make a wallet visible in `Tracked by` without manufacturing BUY/SELL history, and positive wallet/FOMO holdings protect their CA from automatic pruning.
Wallet-watch attribution requires the tracked wallet to sign the transaction or have a nonzero token-balance delta in its owner rows; appearing only as a read-only account key cannot create a BUY or SELL.
- Wallet transaction recovery covers every supported wallet-watch chain: SOL reconciles signature history and transaction lookups sequentially at a maximum of one recovery RPC request per second, persists page progress across bounded cycles/restarts, and advances the delivery checkpoint only after the full gap is covered and transactions are delivered; EVM (Base, BSC, Ethereum, Robinhood) reconciles confirmed block/log ranges during websocket operation and after reconnect, retaining the prior checkpoint on invalid RPC results. FOMO remains a separate polling feed with its own per-user crawl windows. Auto CA and watcher-trade admission is bounded by the persisted `systemDeployAt` timestamp (inclusive) on all API ingestion paths; SOL recovery reuses that same cutoff across restarts and new wallets. Balance discovery fills holdings only for CAs admitted since `systemDeployAt`; historical rows are not swept to create new CA admissions.

Daemon trade ingestion requires `provenance: "live" | "cursor" | "historical"`. Only a newly inserted live/cursor BUY may auto-add or reactivate a CA, subject to the deployment boundary, 48-hour retention window, Pass block, and existing known-USD gate. Historical fills remain in trade history but do not admit CAs, emit tracker-buy observations, or initiate refreshes. Native watchers now send one `/api/wallet-watch/trades` request per aggregated trade instead of a separate CA-add request; `/api/tracked-cas` POST is reserved for authenticated admins. SELL/transfer events cannot admit CAs; nonhistorical transfers still refresh an active CA's balance. Unknown valuation is omitted, not represented as a known zero-dollar BUY.
The shared watcher client retries one timed-out `POST /api/wallet-watch/trades` once; further failure is reported to the caller, and reposts remain safe because the API deduplicates trade ingestion.
SOL swap valuation carries a verified downstream USDC/USDT/SOL amount back across matching bridge-token hops, including CA sells whose immediate quote was unpriced; route aggregation also retains a terminal BUY synthesized from a SELL quote leg. Unresolved quotes remain unknown rather than zero.


SOL recovery distinguishes a first-seen wallet's historical bootstrap from events after its persisted first-observation boundary. Existing signature checkpoints retain cursor catch-up semantics across restart. Legacy undelivered EVM outbox rows receive explicit `cursor` provenance in a one-time journal migration without resetting attempts, block metadata, cursors, or dedupe. Deploy the API and all daemon producers together: `make ca-lifecycle-deploy` includes native journal/classifier/delivery sources and the FOMO watcher. Gateway accounting changes deploy separately through the owning gateway target.

Deploy paid-request metrics with `make nansen-efficiency-gateway-deploy INSTANCE=a`, then the API/native/FOMO contract with `make ca-lifecycle-deploy INSTANCE=a`. The gateway target backs up its three source files and retains the prior image under a timestamped rollback tag; it does not sync unrelated sources or recreate the browser.
Only a newly measured drawdown completes a due T100 snapshot. An empty or one-point response remains retryable even when the dashboard already has an older T100 value.

Configure the SOL wallet watcher independently from the API container with `make wallet-watch-rpc-deploy`. The target copies only the six HTTPS Solana RPC endpoints from the running, auth-enabled `signal_scan-api-1` container into `/opt/wallet-watch/rpc.env` (root-only, mode `0600`), adds a dedicated `wallet-watch.service` drop-in, and restarts only that service. It prints endpoint counts, never key values. This target does not change the API, FOMO bridge, or crawl/recovery state.


`scripts/merge_instance_data.py` merges B data into A. Back up both SQLite databases with the SQLite backup API before migration; the script itself uses WAL-safe snapshots and supports `--dry-run`. The migration reassigns B alert IDs in A's feed timeline; public alert consumers must discard old cursors and start from the new feed. Never run the merge against a live writer.

## Host monitoring dashboard

`make monitor-restart` updates the private monitor at `127.0.0.1:8126`; the public monitor dashboard is live at <http://167.86.101.228:8443/>. The dashboard, `/api/snapshot`, and `/api/history` expose service health plus provider usage and balance telemetry. Keep that data public only if acceptable. `MONITOR_API_TOKEN` remains private in `/root/signal-scan-monitor/monitor.env` (mode `0600`) and authenticates internal scraping and the A/FOMO alert feeds.

Resource alerts use a dedicated `TELEGRAM_RESOURCE_CHAT_ID` in the protected `/root/signal-scan-monitor/monitor.env`; set it to the Telegram chat/channel ID and retain `TELEGRAM_BOT_TOKEN`. Unlike `TELEGRAM_CHAT_ID` (trade alerts) and `TELEGRAM_PERIODIC_CHAT_ID` (periodic scan), the resource channel is never used as a fallback. Nansen balance is fetched from its free `/api/v1/account` endpoint by the gateway using its existing secret key. At <=1,000 positive credits the monitor sends one low-balance notice; at zero it sends one exhausted notice. Refill above 1,000 rearms the next cycle. Alert state persists in the monitor SQLite DB. Deploy the gateway endpoint with `make nansen-account-alert-deploy INSTANCE=a`, then deploy the monitor side with `make monitor-alerts-deploy`.

The resource channel also reports each observed increase in the actual Nansen balance: the net credits added since the last valid reading and the new total. The first reading establishes a baseline; changes in the internal daily budget do not count as top-ups.

Helius exhaustion alerts go to `TELEGRAM_OPS_CHAT_ID` once per credential per outage; the monitor keeps this state across restarts. Each API, gateway or wallet-watcher process skips the exhausted credential and its URL aliases for six hours by default (`SOLANA_RPC_RETIRE_MS` overrides this). The retry time is not a billing reset: neither a successful RPC nor another exhaustion sends a new credit notice. Only a positive Helius billing balance for the same credential and project, fetched after the latest exhaustion and within three monitor sample intervals, can trigger recovery. Missing or conflicting billing evidence leaves the incident open. Once the recovery notice is delivered, a new exhaustion can alert again. Request counters and endpoint health still identify the individual URL.

For FOMO, the ops chat reports one outage when the bridge or watcher has been down for 30 continuous minutes, and one recovery when both are healthy again. Short outages, swaps quota/read transitions and credential failovers do not send separate Telegram notices.

The same ops chat reports newly configured RPC keys from the API and gateway on Solana and EVM, even before their first request. Each source's first valid inventory is a silent baseline. Alerts name Helius or Alchemy when recognized, otherwise `RPC`, and show the chain and a short fingerprint, never a URL or credential. Reordering endpoints or configuring the same recognized key on another chain does not alert; removing it from every source and adding it again does.

In a mixed Solana pool, list `HELIUS_PROJECT_IDS` in the order of the Helius endpoints. Existing full-list positional mappings are also accepted. Key-add notifications do not require project IDs.

Telegram alert thresholds are configured separately for Dashboard (`market` + `wallet` origins) and FOMO (`fomo` origin). Both rulesets are served by the merged API and retain independent settings. The periodic Dashboard scan uses the same merged token data. Legacy Solana suppression on the former FOMO instance no longer applies. A recorded FW value of 0% is a valid baseline: a later positive value that passes the Min FW, market-cap, and holder filters alerts as `0% → current%`; percentage-growth thresholds remain relative to positive baselines.

Trade alerts show `Holders` from the alert snapshot between `Nansen` and `Tracker holding`. If the snapshot has no holder count, the alert shows `chưa có`.

`make monitor-feed-recovery-deploy INSTANCE=a` deploys only Monitor and API A. It sets a persistent epoch-ms `MONITOR_ALERT_A_NOT_BEFORE_MS` in `monitor.env` if unset. Monitor A advances baselines and acknowledges older observations without enqueuing alerts, and suppresses older pending deliveries. It drains up to ten full historical pages per poll; sent and uncertain deliveries are not replayed.

The FOMO series shows request/outcome counters for the free prod bridge (`/balances`, `/swaps`), not a credit balance. Nansen's internal daily budget ledger and actual account balance are separate readings. GMGN has no integrated balance API, so it reports successful calls by configured key; RPC providers report per-endpoint request/error counts and observed quota exhaustion, not credit balances.


## Deploy (plain static hosting)

```bash
npm run build
```

Serve `dist/` with any web server. SPA fallback is required (unknown paths must serve `index.html`); see `nginx.conf` for a ready-made config with gzip and immutable caching for hashed assets.

## API swap

Components never touch localStorage directly; they only call `dataStore` from `src/services/dataStore.ts`, which implements the `DataStore` interface (async methods). To go live, re-implement that interface with `fetch()` calls against the alpha engine API. No component changes needed.

## Standalone read-only API

Configure a random `PUBLIC_API_EXPORT_TOKEN` in the backend's `server/.env` and the same value in `server/public-api.env` (copied from `server/public-api.env.example`). This credential is private between the public API service and the backend; external clients do not use or receive it. Keep both files secret.

`PUBLIC_API_INTERNAL_URL` and `PUBLIC_API_FOMO_INTERNAL_URL` in `server/public-api.env` both point to the merged A API (`http://signal-scan-api-a:3001`). The FOMO routes use the same private export credential and merged database as the main API; do not configure instance B as an upstream. `PUBLIC_API_PORT` defaults to `3010`. External callers do not need an API key or Bearer token.

Generate the internal credential with `openssl rand -hex 32`.

Lifecycle on the configured host:

```bash
make public-api-deploy        # initial enable; instance A only
make public-api-status
make public-api-logs
make public-api-down          # stop only the public API container
make public-api-up            # re-enable without restarting the dashboard
```

The standalone Public API runs in blue/green Compose slots on loopback ports `3010` and `3011`. Host Caddy routes `/api/v1/*` directly to the active slot; `make public-api-deploy` checks the inactive slot before switching traffic, and does not recreate the dashboard API or web container. `make public-api-down` stops the active public API slot, so public API requests return `502` until it starts again while dashboard API/login stays available.
Endpoints: `GET /api/v1/tokens`, `/tokens/{chain}/{address}`, token `/market`, `/metrics`, `/history`, `/detail`, `/balance-chart`, `/activity`, `/api/v1/alerts`, `/api/v1/wallets`, `/wallets/{id}/trades`, `/api/v1/fomo/tokens`, `/fomo/tokens/{chain}/{address}`, `/fomo/tokens/{chain}/{address}/users`, `/fomo/alerts`, `/fomo/users`, `/fomo/users/{id}/trades`, `/fomo/users/{id}/positions`, `/fomo/wallets`, `/fomo/wallets/{id}/trades`, `/api/v1/chains`, `/api/v1/tiers`, `/api/v1/status`, plus WebSocket streams at `/api/v1/ws` and `/api/v1/fomo/ws`. All endpoints are unauthenticated. Alerts report retention gaps because the internal feed may prune acknowledged rows. Token, wallet, FOMO-token, FOMO-wallet, and FOMO-user lists use offset pagination; trades and alerts use IDs. The service applies one shared per-process limit of 120 requests per minute and a 24-request concurrency cap.
Public token pages and lookups share a worker-built read-only snapshot (15-second refresh target, 60-second maximum capture age), so a full scan does not rebuild the dataset per page or block activity/health requests. Successful public responses use resource-specific bounded caches; see the [freshness and limits contract](docs/public-api.md#pagination-and-limits). Auth, rate limits, alert cadence, and dashboard polling are unchanged.

This service exposes wallet addresses, wallet-watch trades, FOMO users, FOMO tokens, FOMO alerts, FOMO wallets, FOMO trades, positions, and measured holdings publicly. It binds its container port to loopback by default. HTTP transport exposes authentication tokens in transit; use VPN or TLS protection for sensitive dashboard sessions. Historical data is limited to what the existing backend stores; no historical backfill is performed.

See [`docs/public-api.md`](docs/public-api.md) for endpoint parameters, response schemas, pagination and error handling.

Browsable pages are served by the same web container:

- <http://167.86.101.228:18080/api-docs.html> — endpoint reference.
- <http://167.86.101.228:18080/feature-history.html> — API feature milestones and verified historical production rollouts (not formal semantic-version releases).

Their sources are `public/api-docs.html`, `public/feature-history.html`, and `public/docs.css`. Publish them with `make docs-deploy` (instance A only; rebuilds/recreates `web` only, leaving `api` and `public-api` untouched).
The blue/green public API remains on loopback slots `3010` and `3011`, fronted by the deployed host Caddy edge. Its configured base is `http://167.86.101.228:18080/api/v1`; public API readiness is checked through `/readyz` on the edge before switching slots.

**Transport warning:** dashboard login uses authentication credentials/tokens. Plain HTTP exposes those tokens in transit. Prefer a VPN or TLS-protected access; do not enable any authentication bypass during deployment.

## Tunables

`server/src/config.ts` holds runtime defaults. T100 flow data refreshes every 24 hours; Fresh/Gini remains on the 3-hour cadence. Automatic known-USD BUY admission uses `MIN_USD=120` (inclusive; unknown USD values retain the existing fail-open behavior). Persisted dashboard threshold settings override `MIN_USD`. Apply the production defaults and persisted minimum with `make t100-buy-threshold-deploy INSTANCE=a`; it rebuilds/restarts only API A.

## Nansen setup: enrichment và kiểm soát request

- First-add, chart fallback và sweep dùng chung queue theo `(chain, CA, field)`: các caller cùng chờ một request cho cùng field; request chỉ lấy T100 không hủy lượt LF đang chờ.
- Fresh cadence is governed by the durable `metric_poll_cache` gate; T100 and LF retries remain independent. T100 fresh data is not fetched again when only LF is missing; verified LF provenance at the matching resolution is reused after DB recovery.
- Freshness marker chỉ ghi khi lấy được dữ liệu. Cache format v2 giữ marker bị thiếu và lịch retry qua restart; đọc được cache v1 để tránh cold backfill khi nâng cấp.
- Queue xử lý tuần tự theo giới hạn gateway; mỗi job có deadline 30s và abort signal để request flows bị hủy khi hết hạn, nhường queue cho CA kế tiếp. Token mới hoặc thiếu T100/LF được ưu tiên; background được phục vụ sau tối đa tám job ưu tiên đang chờ.
- Gini/FW provider call có timeout riêng `GINI_METRIC_TIMEOUT_MS` (mặc định 30s); timeout abort request, ghi retry/backoff và giải phóng sweep cho CA kế tiếp. Response đến muộn không được ghi cache hoặc đè Fresh value gần nhất.
- Shared gateway FW/Gini requests forward the provider AbortSignal through Door admission to the in-page fetch. Cancellation removes queued work or aborts the browser fetch without penalizing Door state; the request still counts against rate budget if dispatch began.
- `LOG_LEVEL=info` shows lifecycle records for setup queue (`job enqueued/started/completed/failed`), FW (`fw_start/finish/applied/late_result`), series/T100, and LF. Each record carries CA+chain plus the event timestamp/outcome and relevant wait/run/backoff fields.
- Queued setup jobs recheck that the CA is still active when they start; metric/bootstrap dispatches and later series fallback/LF calls also check eligibility. Inactive or removed CAs produce `market_skipped` records instead of another upstream request. Requests already sent cannot be refunded.
- Door logs correlate by `requestId` and CA+chain: admission wait, Door ID, dispatch classification/status/duration, and request finish/abort. They omit request payloads, Nansen URLs and proxy credentials. Logs use Docker's existing 10MB × 3 json-file rotation; `make gateway-log` follows the shared collector.
- T100 và FW/Gini là các nhánh dữ liệu độc lập; series T100 được ghi DB/cache ngay khi fetch thành công, không chờ LF. Timeout LF giữ lần ghi T100 và không nhân đôi observation/history; kết quả đến muộn sau khi job bị abort không được ghi tiếp.
- Door warmup/reconnect có deadline; Door hỏng được thử lại độc lập sau cooldown dù Door khác còn đang warming. Gateway `/health` giữ liveness riêng với trạng thái browser; mỗi `/api/health` cung cấp aggregate FW/T100 freshness riêng cho CA của instance đó, không lộ CA/proxy, và đọc lại shared setup cache khi gateway cập nhật file. Monitor đánh dấu workload idle là unknown và cảnh báo khi browser hoặc freshness không đạt; Nansen connectivity incident/recovery notifications chỉ gửi Discord, không fallback sang Telegram.
- Each active CA becomes due at its last successful snapshot plus the configured interval (`POLL_FLOWS_MS`: 24h for T100; `POLL_SETUP_MS`: 3h for Nansen Fresh/Gini by default). Overdue work survives restarts and cache cleanup; a capped pass leaves unserved work due. Quotas and retries can delay the next reading, but never create synthetic points for missed intervals. Inactive CAs are not polled.
- Essential and volume have independent clocks, including when GMGN serves both from `token/info`. The endpoint keeps its 30-minute minimum between calls; a shorter interval never bypasses that gate. Missing volume stays unknown, not zero.
- Chart replay keeps the timestamp of the series fetch; a Fresh update does not make an old chart look newly fetched.
- Deploy the cache retention fix on production A with `make nansen-cache-retention-deploy INSTANCE=a`. It backs up the two gateway source files and tags the running image for rollback before rebuilding only the gateway.
- Tạm dừng query Low Float (LF) trả phí trên production A: `make nansen-lf-deploy INSTANCE=a LF_PAUSED=1`. Bật lại bằng `LF_PAUSED=0`. Chỉ gateway được recreate; LF đã lưu vẫn hiển thị, token chưa có LF không được bổ sung trong lúc tạm dừng, và T100/Fresh Wallet vẫn hoạt động.
- Khi bật GMGN FW, dashboard dùng `stat.fresh_wallet_rate` từ response `/v1/token/info` đã có, không gọi thêm GMGN. Ở chế độ `SOLANA_FW_MODE=prefer`, dashboard ưu tiên mẫu Fresh Wallet Solana tự quét còn hạn. Trong lúc chờ quét lại, bảng và chi tiết CA giữ mẫu Solana gần nhất nếu không có mẫu thay thế còn hạn hoặc mới hơn. Biểu đồ giữ lịch sử và giờ đo gốc; mẫu cũ không qua bộ lọc Fresh. Việc xem dữ liệu không kích hoạt quét hay thay đổi cảnh báo.
- Riêng GMGN FW, `make gmgn-fw-deploy INSTANCE=a` backup source và tag image trước khi build gateway, API và web, không restart FOMO bridge. Target này không đồng bộ mã thu thập holder Solana.
- Solana FW đọc mint ở mức `finalized` và tất cả trang holder `getProgramAccountsV2` đến `paginationKey=null`. Các trang có thể ở các slot khác nhau. Worker cộng số dư nguyên theo owner trước khi lọc ≥0,001% tổng cung; phí Token-2022 bị giữ lại được tính vào tổng đối soát nhưng không vào số dư fresh. Nếu tổng lệch và slot đã tiến, worker có thể đọc lại mint và danh sách nhỏ (tối đa 2 trang) đúng một lần trong deadline cũ, không ghép hai lần đọc.
- `SOLANA_FW_MAX_SUPPLY_GAP_BPS` giới hạn độ lệch tuyệt đối giữa lượng cung đã đối soát và tổng cung mint: mặc định `100` (±1%), chấp nhận từ `0` (cung phải khớp) đến `200` (±2%). Vượt ngưỡng, trùng tài khoản hoặc thiếu trang holder: không ghi mẫu. Đây là dung sai đối soát, không phải khoảng tin cậy của FW.
- Nếu thiếu thời gian giao dịch đầu tiên, một giao dịch đủ cũ có thể chứng minh ví không fresh; nếu chưa đủ bằng chứng, worker có thể tra thời gian slot cuối lịch sử. Khi tra tuổi của cùng ví vẫn lỗi sau khi thử lại, worker có thể **giả định ví 30 ngày tuổi cho riêng mẫu đó**. Với ngưỡng mặc định ≤30 ngày, ví được tính là fresh. Dashboard đánh dấu `≈`; cận dưới chỉ gồm số dư chắc chắn fresh, cận trên cộng cả số dư chưa rõ tuổi. Không ghi ngày giao dịch giả vào cache, không dùng mẫu này cho nơi chỉ chấp nhận số đo chính xác. Các ví chưa rõ tuổi không đủ điều kiện giả định vẫn chịu giới hạn cộng dồn 0,01% tổng cung mint.
- Hàng nhanh đọc tối đa 5.000 tài khoản/trang trong 60 giây. CA hết giờ được thử lại sau backoff ở hàng chậm: tối đa một CA, 10.000 tài khoản/trang và 5 phút mỗi lượt (không dài hơn hạn mới của mẫu). Hai hàng dùng chung giới hạn RPC. Khi RPC báo `-32016` (chưa đạt slot), worker có thể chờ 400 ms rồi thử thêm một lần trong deadline. Sau trang đầu, lần thử luôn dùng cùng endpoint, cursor và slot tối thiểu. Lượt quét mới đọc lại từ trang đầu; không xuất bản danh sách holder thiếu trang.
- Khi cổng RPC tạm đóng, lượt đọc mint/trang holder chờ `Retry-After` trong deadline ban đầu, giữ nguyên endpoint và cursor; không tăng tốc độ gửi hay bỏ qua cooldown của key. Nếu không còn đủ thời gian, lượt dừng mà không xuất bản kết quả dở dang.
- Đo chi phí riêng cho mỗi lane: cộng `inventorySends` từ **tất cả lượt đã kết thúc** (kể cả lỗi khi đang phân trang hoặc không ghi được mẫu do mất quyền claim), chia cho số mẫu thực sự xuất bản trong cùng cửa sổ. Nếu không xuất bản mẫu nào, tỷ lệ không xác định. Counter chỉ bao gồm mint/holder, không phải tổng credit hay request tra tuổi ví; không lấy trung bình `recentRuns` để thay thế.
- Khi hai nhóm đều có CA đến hạn, sau tối đa 3 lượt ưu tiên cho CA Solana đang thiếu FW trên dashboard mặc định sẽ có 1 lượt cho nhóm còn lại. Ưu tiên không bỏ qua backoff; mẫu 0% hoặc mẫu dự phòng đã hiển thị không được tính là thiếu.
- Đổi nguồn holder không đổi cách xác định tuổi ví Solana: cache hit không đọc lịch sử; cache miss đọc tối đa 11 trang × 1.000 chữ ký. Nếu chạm trần mà vẫn chưa thấy giao dịch đầu tiên, ví được xếp `established` theo quy tắc hiện tại. Credit ước tính cho bước liệt kê là 1 cho mint + 1 cho mỗi trang V2 thành công, chưa tính tuổi ví hoặc retry.
- Thay đổi chỉ ở giao diện có thể deploy bằng `make frontend-deploy INSTANCE=a FRONTEND_RELEASE_FILES='src/components/FocusedCaDetails.tsx src/components/FreshWalletChart.tsx src/components/SignalTable.tsx src/components/TokenDetailPage.tsx'`; chỉ recreate web.
- Public API gộp mẫu FW đã lưu của GMGN và Nansen, trả mẫu hợp lệ mới nhất và lịch sử chung; không cộng hoặc lấy trung bình. Nansen vẫn là nguồn cho setup score và alerts. Mẫu Nansen hết hạn hoặc không rõ thời điểm không được tính điểm; nếu thiếu dữ liệu thì gate `0/3` không deactivate token.
- T100 cell exposes sampled max-drawdown history in the same-size popup as Fresh Wallet; history retains the latest 256 successful observations, with no synthetic backfill.
- Holder chart stores up to 256 successful displayed counts and starts accumulating after this change (no backfill). Fresh, T100, and Holder markers share the same size; the visible T100 point tooltip shows a decrease from the previous plotted multiple and the point's peak-to-trough T100 token balance in rounded compact notation (for example, `129,090,067` → `129M`) when that balance declines.
- T100 tooltip shows the saved peak and trough dates (UTC+7) alongside their balances. On upgrade, older observations recover dates only from retained evidence matching the token, chain, observation timestamp, multiple and both balances; unmatched points keep the balance-only display.
- Với chain ngoài Solana, LF Nansen dùng bucket chứa thời điểm deploy (giờ UTC nếu tuổi ≤7 ngày, ngày UTC nếu >7 ngày). Khi đổi độ phân giải, chỉ thay LF nếu phản hồi hợp lệ ở mốc deploy.
- **LF Solana chỉ tính một lần:** giữ LF đã lưu (kể cả `0`). Khi chưa có, service `sol-lf` [dựng số dư từ giao dịch finalized](docs/solana-lf-backfill.md) và công bố subtotal đầu tiên đã xác minh trong phạm vi đã xử lý. API và cột Low Float cùng đọc số này, không phát query LF khi xem, sau restart hay khi token qua bảy ngày.
- T100 max drawdown uses the official Nansen Token Flows API (`top_100_holders`), not the Nansen web chart. The gateway logs `t100_query`, `t100_response`, and `t100_persisted` under the same ID; `market.db.t100_fetch_evidence` keeps replayable `date`/`token_amount` rows, the request range, collector fingerprint, and both drawdown endpoints for seven days. It stores no credentials.
- The first measured T100 snapshot establishes a baseline without an alert. Later increases that meet the configured T100 growth, MC and holder rules enter the Telegram queue. When comparable Nansen history changed or the comparison cannot be verified, the alert says the increase is not a confirmed live move. The latest bucket of the previous window is excluded because it may be incomplete. Previously collected snapshots are not replayed as alerts.
- Instance A may request a single token's due refresh through the private gateway `POST /v1/market/t100/refresh` with `{ "ca": "...", "chain": "sol" }`. This respects normal TTL, retry, and credit limits, leaves LF alone, and returns 204 when the queue completes. Confirm an actual refresh by checking for a new evidence ID.
- Cache chỉ có LF (không có series) vẫn khôi phục LF nếu DB đang thiếu. Writer chỉ cập nhật `genesis_bal IS NULL`, không ghi đè LF hiện có và không đổi bal/T100 hay timestamp ingest; không phát sinh request upstream.

Đo offline trước–sau: ba caller đồng thời giảm từ 6 xuống 2 request flows; trường hợp thiếu LF điền đủ bằng một request LF, không lấy lại T100; sweep hai token vẫn dùng 4 request flows nhưng không còn thời gian chờ theo cadence. Số liệu và harness lưu tại `.omo/evidence/nansen-setup-optimization.json`. Đây là request-equivalent credits, không phải số liệu production; phép đo không gọi Nansen thật.

- Kiểm chứng backend: chạy `npm run build` và `npm test` trong `server/`. Các test `setup-*`, `lf-write-once`, `tgm-flows`, `t100-window`, `poller`, `gateway/*` và `monitor.test.ts` bao phủ cache/retry qua restart, timeout/cancellation, queue progress, Door recovery, provider readiness và freshness.

## Gateway request dùng chung cho dashboard A/B

- GMGN chỉ gộp các request đồng thời có cùng `(chain, CA)`; địa chỉ EVM được chuẩn hóa không phân biệt hoa thường. Response đã hoàn tất không được lưu; mỗi outbound thực tế tạo `client_id` và timestamp mới. Tối đa một retry có giới hạn cho 429/5xx sau gate/backoff; không retry 400/401/403.
- Dữ liệu CA công khai từ Nansen token-information/holders/flows và Door essentials/volume/Gini, cùng DexScreener tokens/pairs/search/profiles/boosts, được chia sẻ theo tham số và TTL. Cache miss Nansen có phí chỉ được preflight/charge một lần bởi caller khởi tạo; caller nhập chung và cache hit không tạo request trả phí khác. Request Nansen theo wallet/profile không cache.
- Authenticated gateway `/metrics` adds `nansenPaid`: process-lifetime totals and bounded endpoint-name buckets for attempts, non-empty data responses, empty responses, invalid payloads, errors, upstream-reported credits, and fallback estimated credits from the existing cost table. `since` identifies the counter lifetime. Cache hits and single-flight joins do not increment paid attempts. Reported and estimated credits are separate; neither is an upstream account balance, and non-empty data does not prove a setup factor improved. No CA, wallet, request body, query, or credential is used as a metrics label.
- Các lệnh đọc EVM/Solana JSON-RPC đi qua admission có giới hạn và cache/single-flight theo endpoint scope, chain, method, params. Read trạng thái mới dùng TTL ngắn; transaction bất biến dùng TTL dài hơn. JSON-RPC write không cache. Cache được chia sẻ giữa các RPC client trong cùng API process; cache gateway chia sẻ giữa các caller dashboard.
- Limiter xoay vòng caller cùng priority, giữ lịch essential trước background, và giới hạn queue theo kích thước/tuổi, retry và thời gian chờ gate. Quota EVM cấu hình riêng cho endpoint chính và fallback, mặc định mỗi endpoint tối đa 300 request/phút và bốn concurrent request.


## Shared public market state for dashboard A/B

- The gateway owns one `market.db` and one market-data poller for the union of A/B tracked CAs. Public token fields—including price/MC, symbol, icon metadata, volume, holders, Nansen metrics, and their poll/series/history caches—are read from this shared database.
- The gateway owns market refresh cadence and TTLs. A/B register their tracked-CA sets; adding/removing a CA changes the gateway's union. A read-only worker builds dashboard snapshots off the API thread when either database changes, or after 30 seconds to refresh time-dependent metrics. The API serves the last successful snapshot while the worker rebuilds it.
- Icon metadata tries DexScreener first, then the shared gateway retries CAs still missing an icon through GMGN token/info. Each pass handles at most 30 CAs and paces requests across `POLL_ICON_MS`; no-logo/errors use the durable exponential retry gate (up to 32× cadence, capped at 24h). Missing icons stay eligible while the CA remains active, and GMGN fills only an empty icon field, so it cannot replace an existing provider image.
- The avatar endpoint consumes only the `icon_url` supplied by the periodic DexScreener/GMGN icon sweeps; it does not query token metadata itself. Without a swept icon URL it serves the deterministic identicon. When a URL appears, the endpoint normalizes that image and the UI refreshes its cached URL every five minutes or when icon metadata changes.
- Gateway startup imports public market tables once; after both API instances have switched to the shared DB/cache, `make market-data-reconcile` force-merges later public rows from their legacy DBs and restarts the gateway to merge the final setup caches. This operation preserves freshness rules and never copies tracked lists, wallets, FOMO holdings, trades, or inflow state; those remain per instance.
- Gateway Fresh/T100 observations are copied into each API's local monitor queue before the feed is served. Each API enriches its copy with its own tracked-wallet holdings and keeps its own monitor acknowledgement cursor; the gateway deletes source rows only after both A and B have imported through them.
- Telegram FW and T100 growth is measured from the first recorded eligible sample for that token and chain, separately for Nansen, GMGN, native Solana and native EVM FW. A new reading must exceed the configured growth threshold **and** increase from the last reading; equal or falling values do not resend. The message shows the first value and the new value. A zero first FW can qualify on a later positive reading. Market-cap, holder and Min FW filters still apply as configured. Cache restores, native Solana estimates (including assumed 30-day ages) and non-publishable EVM readings do not establish a FW baseline or trigger an alert. If a legacy first point cannot be recovered, the first new eligible reading establishes a silent baseline; old alerts are not replayed.
- `make monitor-deploy` starts the gateway and initializes/migrates the shared database before starting A/B APIs, which attach it through read-only views. Do not start shared-mode APIs before the gateway has initialized `/market-data/market.db`.
- API instances treat shared `token_state` as a gateway-owned read-only view; tier and prune cleanup only sweep per-instance data and never delete shared market rows.

### EVM Fresh Wallet activation

With `MARKET_DB_PATH` set, the instance A API runs only the `wallets` poller. The gateway's `market` poller collects EVM FW and writes `/market-data/market.db`. Changing `server/.env` alone cannot start collection.

1. **Collect without changing the dashboard.** In `/root/signal-scan-gateway/gateway.env` (root-owned, mode `0600`), set `EVM_FW_MODE=shadow`, `EVM_FW_INTERVAL_MS=10800000` (3 hours), and finalized, block-hash-capable endpoints. Use `EVM_FW_BASE_RPC_URL`, `EVM_FW_BSC_RPC_URL`, `EVM_FW_ETH_RPC_URL`, and `EVM_FW_ROBINHOOD_RPC_URL` for one dedicated RPC per chain without rerouting other gateway calls. If absent, FW uses the gateway's corresponding `*_RPC_URL` pool. The gateway does not inherit the API's RPC file. `CHAINBASE_API_KEY` (Base/BSC/Ethereum) and `BLOCKSCOUT_API_KEY` (Robinhood) enable ranked holder pages. Without the corresponding key, `EVM_FW_RPC_DISCOVERY=1` pages through Alchemy's transfer index up to the finalized block to find candidate addresses; transfers are not balances. Both modes verify balances and signed sends at the finalized snapshot.
   FW checks every eligible wallet holding **at least 0.001% of total supply**, not a fixed number of top wallets. Solana first sums accounts by owner. EVM stops paging early only when the remaining unaccounted supply cannot contain another qualifying wallet. A missing page, timeout or exhausted quota is not evidence that the remaining balances are zero.
   Set `EVM_FW_ALCHEMY_DAILY_CU` on the producer to cap its estimated Alchemy spend across all four chains (e.g. `600000` per UTC day). Reservations include physical retries, survive restarts, and are not an account-wide billing meter. Watcher/API traffic is separate.
2. **Check what was collected.** After a gateway image containing the feature is recreated with that environment, inspect `metric_poll_cache` in the shared DB read-only. Look for a recent `response_at` for `kind='evmFw'` and `response_json.publishable=true` on the chain of interest. A recent attempt alone is not a usable sample. `shadow` keeps the displayed source unchanged.
3. **Prefer verified samples.** When coverage is acceptable, use `EVM_FW_MODE=prefer` and the same `EVM_FW_INTERVAL_MS` on the gateway and readers. For the dashboard API, the reader settings go in `/root/signal_scan/server/.env`. For the main/FOMO export readers in both blue/green slots, set those two variables in the Compose interpolation environment (e.g. `/root/signal_scan/.env`); `server/public-api.env` alone cannot override the explicit `environment:` entries. Apply env changes by recreating the affected services in a planned rollout. **Do not copy indexer keys or credentialed RPC URLs to readers for FW.**

On production A, `make evm-fw-alchemy-deploy INSTANCE=a` activates only the gateway producer in `shadow`. Use `docker logs --since 10m signal_scan-gateway-1 2>&1 | grep -F '[evm-fw]'` for per-chain scans, RPC attempts, latency and coverage. A partial scan is diagnostic data, not a zero or a published FW value.

The HTTP wallet watcher is a separate service. Deploy its bounded live/backfill lanes with `make evm-watch-lanes-deploy INSTANCE=a`; it neither resets the journal nor enables disabled lanes. `journalctl -u fomo-evm-wallet-watch.service --since '10 min ago' -o cat -g 'evm_watcher_progress|rpc/60s|evm_watcher_alchemy_budget'` separates live lag from historical backlog and shows the provider load. `EVM_WATCH_ALCHEMY_CU_PER_MIN=200` caps estimated HTTP fallback usage across the four watcher pools; skipped requests do not consume an attempt or advance a failing scan. This is not a cap on websocket traffic or account-wide charges.

## Dashboard startup and refresh

- The table chunk starts loading during session restoration. The first 60 signals are requested once the session is available, without waiting for the table to mount.
- The visible dashboard checks the snapshot version every 5 seconds and checks immediately when returning to the tab. On a new version, it automatically inserts signals entering the first page at the top and refreshes loaded rows by chain and CA. Existing rows retain their relative order; only infinite scroll grows the row window. Explicit filters and sorts still operate on the full result set.
- Trong **Signal thresholds**, đặt **Min holders** và **Max holders** để lọc số holder, tính cả hai đầu và áp dụng cả với token đã xếp tier. Để trống để tắt từng giới hạn. Token chưa có số holder hoặc khi bật **Show all factors (debug)** không bị ẩn bởi ngưỡng này.
- Trong tab **Rated**, chọn tier vẫn giữ ngưỡng Holder; chỉ **Show all factors** mới bỏ qua ngưỡng.
- Tiêu đề cột **Holder** hiển thị ngưỡng đang bật ngay bên dưới tên cột.
- Khi lưu **Signal thresholds** hợp lệ, bảng cài đặt đóng ngay; thanh trạng thái báo đang lưu và đang tải lại tín hiệu. Bộ lọc và thứ tự sắp xếp giữ nguyên. Nếu lưu hoặc tải lại thất bại, chọn **Retry** để thử lại bước lỗi.

## Cache metric theo chu kỳ và provenance

- SQLite `metric_poll_cache` lưu response thành công, thời điểm nhận response, lần thử gần nhất, thời điểm query kế tiếp và số lỗi liên tiếp theo `(chain, CA, dataset)`. Restart không reset giới hạn query.
- MC/essential cố định 30 phút. Trong GMGN, essential và volume dùng chung một gate token/info tối thiểu 30 phút; cùng response cấp timestamp cho cả hai dataset. Essential-gap, symbol backfill và first-add không bypass gate. Gini/Fresh giữ cadence cấu hình; Dex metadata không query nhanh hơn 30 phút.
- Timeout, denial hoặc rate limit không ghi đè response thành công hay `token_state`. Retry dùng exponential backoff, không sớm hơn cadence; sweep giãn request và ưu tiên CA đến hạn lâu nhất, vẫn giữ ưu tiên CA mới.
- `/api/signals` trả `dataUpdatedAt` cho MC, volume, holders, Fresh, symbol và icon. Hover MC/volume/holders/Fresh trên dashboard hiện thời điểm response thành công; chart giữ timestamp riêng của từng điểm.
- Hovering a tracked-wallet or FOMO-user Balance shows its measured token-unit amount with comma grouping. Both USD balances use the same current chain/CA price multiplied by each member's stored token amount, read from one database snapshot per assembled response; price changes revalue displayed balances without changing amounts, trade/inflow history, or FOMO cost basis. Amounts use the stored SQLite `REAL`/JavaScript number value, not raw on-chain integer precision.
- `GET /api/signals` giữ đầy đủ mảng tracked-wallet, FOMO-user và lịch sử chart để preview, aggregate và modal chi tiết hiện có giữ nguyên dữ liệu. Server cache assembled response trong process tối đa 1 giây, tách theo `allFactors`; API mutation thành công sẽ invalidate cache, còn dữ liệu do background poller ghi sẽ xuất hiện sau TTL.
- CA lifecycle: nếu không có BUY mới từ wallet hoặc FOMO user trong 48 giờ, CA chuyển `inactive`, bị ẩn khỏi dashboard và bị loại khỏi wallet polling/discovery; bản ghi cùng trade, balance và token history vẫn giữ trong DB. Nếu chưa từng có BUY, thời hạn tính từ `added_at`. Balance, SELL, tier và discovery đang pending không gia hạn 48 giờ. BUY hợp lệ mới có thể reactivate CA và enqueue tính lại Bal. BUY event có timestamp quá 48 giờ vẫn được lưu trong trade history, nhưng không admit/reactivate CA hoặc kích hoạt one-shot polling. Quy tắc Pass/blocked hiện hành giữ nguyên.


## CA notes, percentage filters và Fresh chart (A/B)

- Nút note cạnh ticker mở editor rộng 504px, cao tối thiểu 350px trên desktop và tự co theo viewport; vùng nhập note cao tối thiểu 304px. Tooltip note đã lưu rộng tối đa 520px, cao tối đa 360px và tự giới hạn theo viewport. Biểu tượng note đã lưu có glyph 34px trong vùng bấm 52px. Note mới mặc định trống. Note đã lưu dùng bong bóng vàng có “!”; hover/focus trên desktop hoặc tap trên thiết bị cảm ứng mở tooltip màu vàng, click mở editor. Save hoặc Enter lưu, Esc hủy, Shift+Enter xuống dòng; editor hiển thị bộ đếm tối đa 2000 ký tự. Note lưu trong `tracked_cas.user_note` theo `(chain, CA)`; quyền ghi admin như Tier. `tracked_cas.note` giữ riêng nhãn nguồn scanner (`wallet-trade`, `fomo`, `auto:BUY by …`, `auto:SELL by …`), không điền vào note người dùng. Migration giữ nội dung note cũ không phải nhãn nguồn, không xóa provenance. Repair một lần làm trống nhãn auto bị migration trước sao chép, chỉ khi user note vẫn bằng nhãn nguồn; note đã sửa và những lần Save sau đó không bị reset khi restart. Hai instance giữ DB riêng.
- Quyền note trên A/B: admin mới được thêm/sửa và Save/Enter để lưu; viewer, service và role chưa resolve chỉ mở xem nội dung read-only, không có Save hay phím tắt ghi. API vẫn kiểm tra admin độc lập với giao diện và trả 403 cho các role khác khi ghi.
- More filters có **Fresh wallets (%)** và **Tracked holding (%)**, bao gồm hai đầu khoảng. Bộ lọc FW dùng mẫu GMGN còn hạn, độc lập với ngưỡng Nansen setup. Chain filter dùng logo và tên cho Solana, Base, BSC, Robinhood và Ethereum; All chains bỏ lọc theo chain, Reset filters xóa các bộ lọc bổ sung. Trường trống không giới hạn; giá trị chưa biết không đáp ứng khoảng đang bật.
- Hover/focus **Fresh** mở chart từ các mẫu GMGN đã lưu. Chart chồng Market Cap nếu có, dùng thang riêng và gộp overlay MC còn tối đa 12 điểm. Dùng ArrowDown để vào chart, ArrowLeft/ArrowRight để di chuyển giữa các điểm. Mở chart không query upstream; cache giữ tối đa 336 mẫu GMGN, dashboard nhận tối đa 32 điểm hiển thị.
- GMGN current MC updates only from a successful fresh quote. A successful response without a usable quote hides current price/MC; a failed request preserves the last successful sample. Historical MC snapshots remain available.
- Fresh chart popup renders only after its viewport position is measured, avoiding a top-left first frame. Focus within the popup keeps it open; leaving with Tab closes it.
- Dashboard A uses a 1px readability increase for shared labels, filters, and main table text; dashboard B sizing remains unchanged.
- Fresh% refresh prioritizes the oldest successful read; retry eligibility follows durable Gini cache state across restarts. Legacy failed FW rows receive one bounded probe within 5 minutes; transient Nansen Door challenges retry within the 5-minute setup sweep without growing exponential failure count. Real 403s and missing-Fresh responses retain durable backoff; successful 3-hour cadence, sweep cap 40, and request budgets remain unchanged. `POLL_SETUP_RETRY_MS` remains the exponential base for persistent FW and series/LF failures.
- Buying 24H / Sell 24H là gross DEX volume, không phải FOMO Sell PnL; styling hiện có giữ nguyên. BAL và Tracked inflow: >5K bold; >10K bold, vàng và cỡ chữ 1.2×; >20K cầu vồng. Holders >1,000 bold; Volume 24H <300K xanh lá và bold; Tracked holding >3% bold, >4.5% cầu vồng. Các ngưỡng là so sánh nghiêm ngặt trên giá trị gốc; màu cầu vồng dùng cùng gradient hiện tại.
- Solana wallet inflow stores one row per `(wallet, CA, tx, side)`. Same-CA swap hops are summed; known cost carried through intermediate route swaps is gross per-mint BUY inflow and is not reduced by a later SELL in the same transaction. A SELL is suppressed only when the wallet's net token delta is explicitly zero; unknown deltas keep the SELL. If the final mint appears only as a SELL quote, the watcher emits its BUY from the quote-side wallet net delta. BUY quantity uses positive wallet net quantity where available; a BUY with non-positive net is retained only when the same mint also has a SELL hop in that transaction. Per-hop logs remain unchanged. Aggregation omits a BUY hop only when the BUY/SELL mint graph for its top-level instruction route proves its mint feeds a terminal BUY; buys used as quotes by a different top-level instruction are not merged into that route. Disconnected swaps and routes without a terminal (cycles) are retained. Router-held outputs count as swap-attributed only when a known DEX pool transfer and a same-mint, same-amount transfer from that escrow owner to the wallet uniquely match; unproven incoming transfers stay TRANSFER. Pump.fun pool-to-pool inference retains the existing same-frame unique-companion rule.
- Default sort in the merged FOMO dashboard uses the newest 24h activity from either FOMO-user trades or tracked-wallet trades. A CA with no recent activity on either source sorts last; explicit column sorts and the non-FOMO dashboard order are unchanged.
- FOMO Bal uses a scheduled, bounded balance refill: at startup and periodically it checks at most four eligible users per 15 seconds, with an hourly per-user target. For stale open positions omitted from a balance page, it checks at most one known trade detail per user/page; verified live amounts refresh Bal, while verified zero/closed positions stay in `Tracked by` without extending position polling. Missing IDs, failed detail checks, and partial snapshots remain unknown with persisted per-position backoff. This path never requests swaps or creates trades, and does not backfill Buy/Sell/Age; those remain sourced from their existing events.
- FOMO per-user `Buy $` is the exact sum of `trade_usd` for BUY events in the trailing 24h. If any in-window BUY amount is missing, it displays `—` (and aggregate inflow is also `—`) rather than a false `$0` or partial total; position `usd_value` and cost basis are not trade spend. Non-positive watcher-supplied BUY `tradeUsd` is normalized to unknown so swap enrichment can still run. For a newly ingested BUY with no `tradeUsd`, instance B queries one `/v2/users/{handle}/swaps` page through the free prod bridge; it matches by position ID when available, otherwise counts every same-CA/chain/five-second fill before accepting exactly one with a non-null swap trade ID and valid USD. Ambiguous responses remain unknown. Periodic position sweeps do not query swaps. The host watcher polls the same bridge every 60s and accepts roughly one minute of alert latency instead of the retired paid WebSocket.
- Khi `SHOW_FOMO=on`, `trackedInflow` và `trackedHolding` là tổng từ toàn bộ native wallet và FOMO user đang hiển thị; inflow FOMO tính `Buy $ − Sell $`. Mọi thành viên có amount chưa đo hoặc supply không hợp lệ/thiếu làm holding tổng thành `null`; bất kỳ flow nào chưa đầy đủ làm inflow thành `null`. Giá trị zero chỉ được dùng khi amount zero đã đo; `SHOW_FOMO` tắt thì hai tổng giữ phạm vi native-only.
- Dashboard A `Tracked by` liệt kê native wallets; Dashboard B xếp Native wallets rồi FOMO users trong cùng cột hoạt động. Hai nhóm dùng chung thứ tự và độ rộng cột Wallet/User → Clan → Rank → Group → Bal → Trades → Inflow → Age. FOMO user không có Clan/Rank/Group hiển thị `-`; Inflow = BUY `trade_usd` 24h − SELL proceeds 24h, hiển thị `—` nếu một trong hai tổng chưa đầy đủ. Rank badges are colored S (gold), A (green), B (blue), C (orange), D (red); each qualified group is shown by its `G#` prefix with the full label on hover. Cohort labels refresh hourly from `/api/pnl/cohort-labels`; missing labels render as `—`, and a failed refresh preserves the last good snapshot. The Wallets tab also shows read-only Rank/Group after Name; cohort metadata is not part of wallet edits or CSV import/export.
- Trong `Tracked by`, bấm tên native wallet để mở hồ sơ GMGN của đúng địa chỉ và chain ở tab mới. FOMO user và các dòng không có địa chỉ ví giữ nguyên.
- Trong từng nhóm Native wallets và FOMO users của `Tracked by`, thành viên không bị ẩn chỉ vì Bal về 0. Mặc định, giao dịch trong 24 giờ xếp mới nhất trước; các mục ngoài cửa sổ xếp theo Bal dương giảm dần, sau đó Bal 0 hoặc chưa biết xếp theo tên. Không đổi quy tắc ẩn CA hoặc hủy theo dõi wallet.
- The dashboard adds a sortable `Total balance` column between `Tracked Inflow` and `Tracked Holding`. It sums every native-wallet and FOMO-user Bal value for the token; the total is shown as unknown (`—`) while any included member balance is missing or invalid.
- When FOMO is enabled, a native wallet whose exact tag matches a FOMO handle is omitted from that same `(chain, CA)` display; the FOMO row takes precedence. Matching trims whitespace, ignores one leading `@`, and is case-insensitive. Wallet membership and stored tags are unchanged; other CAs/chains and native-only displays are unaffected.
- In **FOMO Users → Linked wallets**, admins can add multiple addresses to one user, including multiple wallets on the same chain. Adding a link does not replace earlier links or the profile’s primary addresses. On a token where that FOMO user is displayed, its linked native wallets yield to one user row; a wallet shared by conflicting owner records is not hidden by address alone. SOL leaderboard renames, disappearance and reactivation do not clear these links.
- The market poller runs a bounded missing-dashboard-data scan every minute. It prioritizes missing essential price/market-cap/holder/supply fields, then 24h/1h volume, then Fresh%, and fills at most four due CAs per pass through existing provider pacing. Existing setup and wallet/FOMO balance sweeps continue to fill T100/LF and member balances. Unknown or incomplete data remains `—`.
- CAs with a trusted current price strictly above $5 are removed from tracked dashboard rows and cannot be re-added; exactly $5 and unknown prices remain eligible. Trade audit history is preserved.
- Production A/B read Rank/Group from the CT Wallet Alpha Engine on 228 over the private `signal-scan-cohort-labels` Docker network. The migrated cohort snapshot is served with provider refresh and startup backfill disabled; configure provider credentials before re-enabling either.
- Bal on instances A and B keeps its USD value and appends each tracked wallet or FOMO user's measured token-supply share; unknown holding or supply leaves the percentage out. Hovering a point in the active metric-history chart shows that series' value and timestamp in a compact tooltip beside the point.
- Dashboard summary tiles remain visible while signals load (showing `—`) and when the dashboard has no active signals; counts and volume show their available values.

- Regression modules: `server/test/fresh-history.test.ts`, `server/test/token-note.test.ts`, `server/test/signal-metrics.test.ts`, `server/test/fresh-range-api.test.ts`.


## Telegram periodic scan

- At each configured UTC+7 slot, the monitor combines due A/B entries into a short source/time/count header and per-token photo captions in the dedicated periodic channel. Photos are grouped in Telegram albums of at most 10 entries; no report document is sent.
- Each caption includes the scan slot, ticker, market cap, GMGN link, Nansen metrics, 24h volume, tracker holding, and X links. Photos use the same CA-keyed cached JPEG as the dashboard and upload bytes; missing provider logos use a deterministic chain+CA identicon.
- A failed source blocks partial reports. A delivery failure after the header is marked uncertain to avoid replaying a partially sent album. Feed values are a slot-time snapshot, not a from–to history window.
- Per-CA captions show Fresh Wallet values without stale/updated-time diagnostics. Server and credit status notifications are not sent to Telegram.

## Reference docs

- `docs/framework01-spec.md` - signal table column spec
- `docs/public-api.md` - standalone read-only Public API v1 reference
- `public/api-docs.html`, `public/feature-history.html` - browsable API reference and feature milestones
- `docs/alpha-engine-brief.md` - data science engine that will feed the dashboard later
