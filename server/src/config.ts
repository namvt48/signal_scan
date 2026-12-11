// Runtime configuration — env-driven so cadences/thresholds change without code edits.

import { dirname, join } from 'node:path';

import { GatewayClient } from './gateway-client.js';

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`env ${name}="${v}" is not a number`);
  return n;
}

function str(name: string, def: string): string {
  return process.env[name] || def;
}

function fwAlchemyLimit(): number | null {
  const raw = process.env.EVM_FW_ALCHEMY_DAILY_CU;
  if (raw === undefined) return null;
  if (!/^\d{1,12}$/.test(raw)) throw new Error('EVM_FW_ALCHEMY_DAILY_CU must be a non-negative integer');
  return Number(raw);
}

function integerList(name: string, fallback: string): number[] {
  return str(name, fallback).split(/[\s,]+/)
    .filter((value) => value !== '')
    .map(Number)
    .filter((value) => Number.isSafeInteger(value) && value >= 0);
}

/** Positive-number env: default on missing/blank/NaN/≤0 — never throws (unlike num()). */
function posNum(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : def;
}

/** Gateway HTTP port default (plan request-plane-gateway pins 8130). Single
 * source of the literal: gateway/main.ts re-exports this so the entrypoint and
 * config cannot drift. */
export const DEFAULT_GATEWAY_PORT = 8130;
export const DEFAULT_SOLANA_RPC_URL = 'https://api.mainnet-beta.solana.com';

export type ProviderMode = 'mock' | 'nansen' | 'gmgn';

function resolveMode(): ProviderMode {
  const raw = str('MODE', 'nansen');
  if (raw === 'mock') return 'mock';
  if (raw === 'gmgn') return 'gmgn';
  return 'nansen';
}

const dbPath = str('DB_PATH', './data/signal_scan.db');
const marketDbPath = str('MARKET_DB_PATH', '');

export const config = {
  port: num('PORT', 3001),
  /** Shared market DB attached through API read views; the gateway owns writes. */
  marketDbPath,
  dbPath,
  /** File cache for the setup indicators (t100/lf) — plan setup-fill-on-add §4.
   * Survives DB-table wipes and `make deploy` (rsync `--exclude data`). The
   * default resolves BESIDE the SQLite DB, so prod (DB_PATH=/data/signal_scan.db
   * through the ./data:/data bind mount) lands it at /data/nansen-cache.json.
   * `make ssh-rm` (Makefile:90) deletes REMOTE_DIR incl. data/ — cache dies
   * there, destructive-by-design. */
  setupCacheFile: str('SETUP_CACHE_FILE', join(dirname(dbPath), 'nansen-cache.json')),
  mode: resolveMode(),

  // Per-ENDPOINT poll cadences (ms). Pacing math per sweep: n×gap =
  // interval×SWEEP_PACE_FACTOR, so wall time = interval×0.8 + n×requestCost and a
  // shorter interval only tightens the gap (429/CF-403 risk — all 4 free
  // app-questions share ONE browser page).
  /** Market-cap refresh (essential-data) — hourly per user 2026-09-22. supply/
   * deployed_at now land write-once via the credit token-information kick. */
  pollEssentialMs: num('POLL_ESSENTIAL_MS', 3_600_000),
  /** Gap re-ask for a CA the 1h pass has not reached yet, so a fresh CA is
   * complete in minutes instead of hours. Every CA still missing `supply`; the
   * caller drops too-new mints. */
  pollEssentialGapMs: num('POLL_ESSENTIAL_GAP_MS', 300_000),
  /** 24H Volume column + the Entry 🟢 gate. 15 min so both volume columns stay
   * fresh (user 2026-09-24); in MODE=gmgn this rides GMGN's own rate limit, not
   * the shared browser page. */
  pollVolumeMs: num('POLL_VOLUME_MS', 900_000),
  /** Fresh% TTL. T100 has its own pollFlowsMs TTL; LF is fetched until known.
   * Setup and flows queues are serviced by the gateway limits, not spread
   * across these freshness intervals. */
  pollSetupMs: num('POLL_SETUP_MS', 10_800_000),
  gmgnFwEnabled: str('GMGN_FW_ENABLED', 'on') !== 'off',
  solanaFwMode: str('SOLANA_FW_MODE', 'off'),
  solanaFwIntervalMs: posNum('SOLANA_FW_INTERVAL_MS', 10_800_000),
  evmFwMode: str('EVM_FW_MODE', 'off'),
  evmFwIntervalMs: posNum('EVM_FW_INTERVAL_MS', 10_800_000),
  evmFwAlchemyDailyCu: fwAlchemyLimit(),
  /** Shared age threshold for self-computed FW, in whole days. */
  fwWalletAgeDays: posNum('FW_WALLET_AGE_DAYS', 30),
  /** Bound one free Gini provider call so a stuck request cannot stall the metric queue. */
  giniMetricTimeoutMs: posNum('GINI_METRIC_TIMEOUT_MS', 30_000),
  /** setupSweep scheduler cadence; independent of failed-field retry backoff. */
  pollSetupSweepMs: posNum('POLL_SETUP_SWEEP_MS', 300_000),

  /** Base for exponential delay after failed setup fields; unrelated to sweep cadence. */
  pollSetupRetryMs: num('POLL_SETUP_RETRY_MS', 3_600_000),
  /** A token THIS young that has no data yet gets no faster than an hourly retry:
   * Nansen has not indexed it yet, so a faster re-ask is pure spam. */
  newTokenMinAgeMs: posNum('NEW_TOKEN_MIN_AGE_MS', 4 * 3_600_000),
  /** Flat retry spacing for a too-new token (see newTokenMinAgeMs). */
  newTokenRetryMs: posNum('NEW_TOKEN_RETRY_MS', 3_600_000),
  /** Max CAs one setupSweep may query — each CA costs ≥1 credit, so a cold cache
   * must trickle (capped per pass) rather than burst a full backfill. */
  setupPassCap: posNum('SETUP_PASS_CAP', 40),
  /** A CA added inside this window jumps the queue on every free sweep, so a
   * fresh add is not stuck behind a long paced list (user 2026-09-22). */
  newCaPriorityMs: num('NEW_CA_PRIORITY_MS', 3_600_000),
  /** Retries inside ONE essential pass — the only source of supply/deployed_at. */
  essentialRetries: num('ESSENTIAL_RETRIES', 3),
  /** Symbol floor: ONE Solana RPC getAsset per ticker-less CA, no browser door. */
  pollSymbolBackfillMs: num('POLL_SYMBOL_BACKFILL_MS', 300_000),
  /** How long a CA stays eligible for the symbol floor — getAsset costs 10 DAS
    * credits per call, so a mint that never resolves must not be retried forever
    * (the 24h essential pass still covers it). */
  symbolBackfillWindowMs: num('SYMBOL_BACKFILL_WINDOW_MS', 3_600_000),
  /** Icon backfill cadence; both DexScreener and GMGN retry from the shared CA queue. */
  pollIconMs: num('POLL_ICON_MS', 900_000),
  /** Wallet HOLDINGS sweep — credit-free on EVERY chain since T5: sol via Solana
   * RPC (getTokenAccountsByOwner), base/bsc via one Multicall3 eth_call per wallet. */
  pollWalletsMs: num('POLL_WALLETS_MS', 900_000),
  /** Official T100-series refresh interval and cache TTL (24h).
   * LF is write-once; missing LF retries independently without re-querying T100.
   * Gateway limits pace the queue independently of this interval.
   * Fresh% uses pollSetupMs (3h, browser door — 0 Nansen credits). */
  pollFlowsMs: posNum('POLL_FLOWS_MS', 86_400_000),
  /** Pause paid Low Float queries without disabling cached LF or T100. */
  nansenLfPaused: str('NANSEN_LF_PAUSED', '') === '1',
  /** Credit-door retry: NANSEN_RETRIES attempts, spaced 1,1,2,3,5,8,13,… ×
   * NANSEN_RETRY_BASE_MS (fibonacci). 6 retries ≈ 20s/call, 7 ≈ 33s. */
  nansenRetries: num('NANSEN_RETRIES', 6),
  nansenRetryBaseMs: posNum('NANSEN_RETRY_BASE_MS', 1_000),

  // Logging (zero-dep logger, src/log.ts). LOG_LEVEL gates verbosity; per-call
  // lines sit at `debug`, so the default is one line per sweep (user 2026-09-24).
  // LOG_CALL_MS>0 ALSO raises a call to `info` when slower than this — the "which
  // query is slow" knob, without per-call spam. LOG_DEDUPE_MS collapses repeated
  // identical errors into one line + a (xN) count (86 CA × one bad key = 1 line).
  logLevel: str('LOG_LEVEL', 'info'),
  logDedupeMs: num('LOG_DEDUPE_MS', 60_000),
  logCallMs: num('LOG_CALL_MS', 0),

  // Solana JSON-RPC endpoint(s) for wallet holdings — comma/whitespace separated,
  // tried in order (same convention as scripts/wallet_watch.py: SOLANA_RPC_URL
  // → RPC_HTTP). No hardcoded endpoint in the provider.
  solanaRpcUrl: str('SOLANA_RPC_URL', str('RPC_HTTP', DEFAULT_SOLANA_RPC_URL)),
  /** Optional file containing Solana RPC URLs (one per line or comma-separated; # comments ignored).
   *  Hot-reloaded every ~10s so new keys take effect without restarting containers. */
  solanaRpcFile: str('SOLANA_RPC_FILE', ''),
  /** Solana RPC rate limit: minimum ms between request STARTS — ONE client-wide
   * FIFO, so concurrent callers queue instead of bursting. Raise it when the
   * endpoint 429s (the public mainnet endpoint is the aggressive one). */
  solanaRpcMinIntervalMs: num('SOLANA_RPC_MIN_INTERVAL_MS', 600),
  /** Per-active-key target interval (ms); effective global minIntervalMs scales as
   *  max(25, round(perKey / activeKeys)) and adapts automatically when keys are added or retired. */
  solanaRpcPerKeyMinIntervalMs: posNum('SOLANA_RPC_PER_KEY_MIN_INTERVAL_MS', 600),
  /** Solana RPC 429 retry budget per logical call: one backoff entry per retry
   * (400·2^n), so a transient 429 is absorbed instead of dropping the request.
   * A persistent 429 still rejects — the next wallet sweep is the durable retry,
   * so a huge budget would only stall the sweep. */
  solanaRpcMaxRetries: num('SOLANA_RPC_MAX_RETRIES', 3),
  /** Cooldown (ms) for an endpoint that reported Helius credit exhaustion
   * (JSON-RPC -32429 "max usage reached"). All clients in this process skip
   * that key, even when every key is exhausted. */
  solanaRpcRetireMs: posNum('SOLANA_RPC_RETIRE_MS', 6 * 3_600_000),
  /** Auth failures keep the old one-hour default and any explicit retirement override. */
  solanaRpcAuthRetireMs: posNum('SOLANA_RPC_RETIRE_MS', 3_600_000),

  // EVM JSON-RPC primaries (plan evm-base-bsc D3): env override per chain (e.g. a
  // shared Alchemy URL). Empty → the keyless public endpoint in providers/evm.ts
  // is the primary; set → evm.ts appends the keyless endpoint as the fail-over (R2).
  baseRpcUrl: str('BASE_RPC_URL', ''),
  bscRpcUrl: str('BSC_RPC_URL', ''),
  robinhoodRpcUrl: str('ROBINHOOD_RPC_URL', ''),
  ethRpcUrl: str('ETH_RPC_URL', ''),

  // Pacing: spread each sweep's requests evenly across SWEEP_PACE_FACTOR of its
  // interval (0.8 = dùng 80% chu kỳ, nghỉ 20%). Scale = tăng interval hoặc thêm
  // CA — gap tự co giãn, không bao giờ dồn batch.
  sweepPaceFactor: Math.min(1, Math.max(0.1, num('SWEEP_PACE_FACTOR', 0.8))),

  // Gates the browser-transport sweeps (series + LF): the sidecar must be up.
  crawlEnabled: str('NANSEN_CRAWL', 'off') === 'on',
  nansenApiKey: str('NANSEN_API_KEY', ''),
  /** GMGN official OpenAPI key (gmgn.ai/ai). Absent -> MODE=gmgn falls back to nansen. */
  gmgnApiKey: str('GMGN_API_KEY', ''),
  /** GMGN keys from SEPARATE accounts (csv/whitespace) — quota is per ACCOUNT, so N
   * funded accounts = N× capacity, and each key gets its OWN limiter/gate so one
   * account's 429 never blocks the others. Falls back to the single GMGN_API_KEY. */
  gmgnApiKeys: (str('GMGN_API_KEYS', '') || str('GMGN_API_KEY', ''))
    .split(/[\s,]+/)
    .filter((k) => k !== ''),
  /** GMGN plan weight — Free 5 / Plus 20 / Pro 50 (gmgn.ai/ai). Calls/sec allowed
   * = this / the endpoint's weight, enforced by the rate-control layer
   * (ratelimit/spec.ts weightBucket for the 'gmgn' limiter). */
  gmgnPlanWeight: posNum('GMGN_PLAN_WEIGHT', 5),
  /** Optional per-key plan weights, aligned by index with GMGN_API_KEYS; a key past
   * the end (or with no list at all) uses gmgnPlanWeight. Set when keys differ in plan. */
  gmgnPlanWeights: str('GMGN_PLAN_WEIGHTS', '')
    .split(/[\s,]+/)
    .filter((v) => v !== '')
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0),

  /** Read-only FOMO prod bridge. Empty disables FOMO holdings/enrichment. The
   *  bridge owns the Privy token and the Chrome TLS fingerprint; this process
   *  never talks to prod-api.fomo.family directly. */
  fomoProdUrl: str('FOMO_PROD_URL', ''),
  /** Networks requested by the FOMO bridge; missing balances outside this scope cannot be zero-filled. */
  fomoSupportedNetworkIds: integerList('FOMO_SUPPORTED_CHAINS', '1,56,143,4663,5042,8453,1399811149'),

  // Auth (AUTH CONTRACT v1, src/auth.ts). All three default to '' = FAIL CLOSED:
  // no project id → browser tokens rejected; no roles → nobody is admin/viewer;
  // no service token → the daemon path is disabled. Never allow-by-default.
  /** Firebase project whose Google ID tokens are accepted (aud/iss) — expected
   * `trading-auth-67772`. Public JWKS verification only; no private key here. */
  firebaseProjectId: str('FIREBASE_PROJECT_ID', ''),
  /** `email:role` CSV ("a@b.com:admin,c@d.com:viewer") — roles admin|viewer,
   * emails case-insensitive + trimmed, unknown role strings ignored. */
  authUserRoles: str('AUTH_USER_ROLES', ''),
  /** Static Bearer token for the wallet_watch daemon (role 'service'). A long
   * random secret; compared in constant time (auth.ts matchServiceToken). */
  serviceToken: str('SERVICE_TOKEN', ''),
  /** Project IDs aligned with the full Solana RPC list, or just its Helius entries in order. */
  heliusProjectIds: str('HELIUS_PROJECT_IDS', '').split(',').map((id) => id.trim()).filter(Boolean),
  showFomo: str('SHOW_FOMO', '') === 'on',
  fomoAlitaSync: str('FOMO_ALITA_SYNC', '') === 'on',
  fomoAlitaHandle: str('FOMO_ALITA_HANDLE', 'ItsAlita'),
  fomoAlitaUserId: str('FOMO_ALITA_USER_ID', '2c43be94-b528-5fe2-9dc3-27837e009cc8'),
  fomoAlitaPollMs: posNum('FOMO_ALITA_POLL_MS', 900_000),
  fomoAlitaTag: str('FOMO_ALITA_TAG', 'Alita follow').trim() || 'Alita follow',
  fomoAlitaMaxPages: Math.max(1, Math.floor(posNum('FOMO_ALITA_MAX_PAGES', 20))),
  /** Dedicated Bearer secret for the central Monitor service; empty disables it. */
  monitorApiToken: str('MONITOR_API_TOKEN', ''),
  /** Private Bearer credential for the separately deployed public API export route. */
  publicApiExportToken: str('PUBLIC_API_EXPORT_TOKEN', ''),
  publicApiPort: num('PUBLIC_API_PORT', 3010),
  publicApiInternalUrl: str('PUBLIC_API_INTERNAL_URL', ''),
  /** FOMO dashboard instance (B) API base for /api/v1/fomo routes; empty disables them. */
  publicApiFomoInternalUrl: str('PUBLIC_API_FOMO_INTERNAL_URL', ''),
  /** DEV ONLY (temporary): `AUTH_DISABLED=1` short-circuits the auth middleware
   * and grants every request the admin principal — no Bearer token needed. Set
   * it inline at process start; NEVER in a deployed env. Default '' = off. */
  authDisabled: str('AUTH_DISABLED', '') === '1',
  // Mốc backfill lịch sử trades (ISO date) — 'từ lúc token được phát hiện'.
  nansenBackfillFrom: str('NANSEN_BACKFILL_FROM', '2026-08-01'),
  crawlWsEndpoint: str('CRAWL_WS_ENDPOINT', 'ws://chrome:3000'),
  /** Direct Browserless endpoints reserved for the Fresh Wallet free question. */
  crawlFreshWalletWsEndpoints: [...new Set(
    str('CRAWL_FRESH_WALLET_WS_ENDPOINTS', '')
      .split(',')
      .map((endpoint) => endpoint.trim())
      .filter(Boolean),
  )],
  /** Browser circuit breaker: consecutive THROWN transport failures before the
   * door fast-fails for a cooldown instead of burning 30–45s per CA. */
  crawlBreakerFailures: num('CRAWL_BREAKER_FAILURES', 5),
  crawlBreakerCooldownMs: num('CRAWL_BREAKER_COOLDOWN_MS', 60_000),

  // General door pool proxy routing. Fresh Wallet uses direct Browserless
  // endpoints configured separately with CRAWL_FRESH_WALLET_WS_ENDPOINTS.
  /** Path to the general proxy list: one `http://user:pass@host:port` per line. */
  crawlProxyFile: str('CRAWL_PROXY_FILE', ''),
  /** Per-(door,path) sliding-window budget — max requests to ONE path per window. */
  crawlPathBudget: posNum('CRAWL_PATH_BUDGET', 30),
  crawlBudgetWindowMs: posNum('CRAWL_BUDGET_WINDOW_MS', 60_000),
  /** Total requests per door per minute — just under the measured ~43/min page ceiling. */
  crawlDoorCapPerMin: posNum('CRAWL_DOOR_CAP_PER_MIN', 40),
  /** Cloudflare warmup wait: goto token-god-mode → poll title/cf_clearance until this. */
  crawlWarmupTimeoutMs: posNum('CRAWL_WARMUP_TIMEOUT_MS', 30_000),
  /** One in-page fetch timeout; a thrown timeout classifies as TRANSPORT (D4). */
  crawlRequestTimeoutMs: posNum('CRAWL_REQUEST_TIMEOUT_MS', 45_000),
  /** Max random jitter added on top of a 429 retry-after quarantine (D3). */
  crawlQuarantineJitterMs: posNum('CRAWL_QUARANTINE_JITTER_MS', 30_000),

  // --- Request-plane gateway (plan request-plane-gateway, todo 6) ---
  // The gateway is its OWN process/deploy unit and the SINGLE WRITER for the
  // shared request/response upstreams (Nansen credit API + free browser door,
  // GMGN, DexScreener). It reads its OWN env; it must not silently inherit
  // instance a's values.
  //
  // SAFE DEFAULTS ONLY HERE. This object PARSES env and never throws on a missing
  // gateway value. The fail-loud check for a missing required value lives in the
  // gateway ENTRYPOINT (gateway/main.ts `missingGatewayEnv`), NEVER at module
  // scope here: config.ts is imported by the api process (index.ts), which
  // legitimately does NOT have the three caller tokens — a module-scope throw
  // would crash instances a and b at startup.
  //
  // CREDENTIAL CUSTODY: the gateway holds NANSEN_API_KEY and GMGN_API_KEY (the
  // same env names read above) because it is the single writer; a and b stop
  // supplying them for the proxied endpoints. That removal MUST NOT null out the
  // api-side clients: index.ts:29-30 gates `new NansenApiClient(...)` /
  // `new GmgnMarketProvider(...)` on the key being present, so with the key gone
  // the credit path and GMGN would silently vanish. Todos 13/14 rewrite those
  // gates to construct the gateway-backed client whenever GATEWAY_URL is set,
  // regardless of the key (the gateway injects the real key); the watcher guard
  // watchers/common/price.py:66-69 (`if not key ... return None`) is likewise
  // replaced by the gateway call. Keep this statement here so the credential move
  // and the constructor gate cannot drift apart.
  //
  // a and b SHARE ONE Nansen key/account — that shared account is exactly what
  // makes the equal 50/50 credit split between caller `a` and caller `b`
  // meaningful. Do NOT give the gateway per-instance Nansen keys.
  /** Gateway HTTP port. */
  gatewayPort: posNum('GATEWAY_PORT', DEFAULT_GATEWAY_PORT),
  /** Per-caller bearer tokens — SEPARATE per caller so Nansen credit use is
   * attributable (a single shared token cannot attribute it). Blank = that caller
   * cannot authenticate; the gateway entrypoint fails loud on any blank. */
  gatewayTokenA: str('GATEWAY_TOKEN_A', ''),
  gatewayTokenB: str('GATEWAY_TOKEN_B', ''),
  gatewayTokenWatcher: str('GATEWAY_TOKEN_WATCHER', ''),
  /** API-side egress (todo 14): the gateway base URL the api process POSTs to,
   * and THIS instance's per-caller bearer token. Both are host-supplied via
   * `server/.env` (`env_file`, uncommitted): a's file sets
   * `GATEWAY_CALLER_TOKEN=<a-token>`, b's `<b-token>`; in-container the api's
   * `GATEWAY_URL` is `http://gateway:8130`. `gatewayUrl` DEFAULTS TO '' (EMPTY,
   * never a loopback URL) so the todo-14 selection predicate `gatewayUrl !== ''`
   * is false when unset and the legacy key-gated path applies. The
   * `http://127.0.0.1:8130` default belongs ONLY to the host Python watchers
   * (todo 16) — the TS side must NOT carry it. */
  gatewayUrl: str('GATEWAY_URL', ''),
  gatewayCallerToken: str('GATEWAY_CALLER_TOKEN', ''),
  /** Nansen credit budget, unit credits/DAY, split equally between callers a and
   * b (draft Decisions 5). Default 10 = the conservative Free-tier daily floor
   * (draft "Upstream limits"); the paid tier is not yet known, so
   * NANSEN_DAILY_CREDIT_BUDGET is the knob once it is. 0 = UNLIMITED (no cap). */
  nansenDailyCreditBudget: num('NANSEN_DAILY_CREDIT_BUDGET', 10),
  /** Short-TTL cache (gateway-only, todo 11) per provider class, ms. GMGN is
   * NEVER cached — it mandates a fresh client_id/timestamp per call. */
  cacheTtlNansenMs: posNum('CACHE_TTL_NANSEN_MS', 30_000),
  cacheTtlDexscreenerMs: posNum('CACHE_TTL_DEXSCREENER_MS', 30_000),
  // Reused, NOT redefined: the gateway reads its own CRAWL_WS_ENDPOINT
  // (`ws://gateway-chrome:3000`, todo 4) and its own CRAWL_PROXY_FILE pinned to
  // `/data/proxies.txt` (a read-only mount; instance a's
  // `/data/proxies-server.txt` becomes vestigial once the DoorPool moves — todo
  // 10). Door budgets (crawlPathBudget / crawlDoorCapPerMin) are reused as-is.
};

/** Todo-14 selection predicate: the gateway-backed egress client, built IFF
 * `GATEWAY_URL` is set (non-empty). `null` means the gateway is not configured,
 * so the caller takes the legacy key-gated path. NO loopback default — an unset
 * URL stays '' and yields null. */
export function gatewayClientFromConfig(): GatewayClient | null {
  if (config.gatewayUrl === '') return null;
  return new GatewayClient({ baseUrl: config.gatewayUrl, callerToken: config.gatewayCallerToken });
}

/** Nansen credit cost per proxied endpoint (draft "Upstream limits"): the gateway
 * falls back to this table when the upstream omits `x-nansen-credits-cost`
 * (todo 19). `holders` requested with `premium_labels` costs 150. */
export const NANSEN_CREDIT_COSTS: Readonly<Record<string, number>> = {
  'token-information': 1,
  flows: 1,
  holders: 5,
  'holders-premium': 150,
};

/** Framework01 spec column 9: 24h volume below this = entry available (🟢). */
export const ENTRY_VOLUME_THRESHOLD = 300_000;

/** Top-100 snapshot diff window (ms) used for the "T100 decrease" setup. */
export const T100_WINDOW_MS = num('T100_WINDOW_MS', 86_400_000);

/** holder_snapshots older than this are pruned by the holders sweep. */
export const SNAPSHOT_RETENTION_MS = num('SNAPSHOT_RETENTION_MS', 72 * 3_600_000);

/** Retention window for pruneTrackedByNone (poller.ts) ONLY — a tracked CA whose
 * members' watch buys are ALL older than this is dropped. NO LONGER feeds the
 * `trackedWallets` column: wallet membership is ever-bought (permanent, no window). */
export const TRACKED_BY_WINDOW_MS = num('TRACKED_BY_WINDOW_MS', 7 * 86_400_000);

/** Auto-prune window (user 2026-09-20): a tracked CA with no tracked-wallet BUY
 * inflow inside this window — measured from the last inflow, or from added_at
 * when there is none — is deleted. Deliberately SEPARATE from
 * TRACKED_BY_WINDOW_MS, which feeds pruneTrackedByNone; shortening that one would
 * silently narrow the prune too. */
export const CA_INFLOW_WINDOW_MS = num('CA_INFLOW_WINDOW_MS', 48 * 3_600_000);

// Nansen factor PASS thresholds (Metis placeholders awaiting T's sign-off —
// env-tunable so changing them needs no code edit).
/** fresh% must reach this to pass the Fresh Wallet factor. */
export const FRESH_MIN_PCT = num('FRESH_MIN_PCT', 10);
/**
 * Top100 Decrease factor passes when the genesis-to-trough MULTIPLE (A/B, the
 * same number the FE cell shows as "T100 1.239") reaches this. multiple < 1 =
 * cohort GREW (no decrease) → settings.ts rejects a threshold below 1.
 * Replaced the old T100_MIN_PCT (decrease %) 2026-09-17 — the gate must be in
 * the unit the dashboard displays.
 */
export const T100_MIN_MULTIPLE = num('T100_MIN_MULTIPLE', 1.2);
/**
 * Low float: factor passes when the LF value lies inside this ABSOLUTE band
 * [LF_MIN, LF_MAX]. LF = token_state.genesis_bal, the top-100 cohort balance at
 * price=0 in TOKEN UNITS (the leftmost point of the exchange chart; see
 * exchangeAnchorLf) — i.e. exactly what the FE cell renders as `LF ${compact(lf)}`.
 * Replaced the old supply-share gate (lf/supply ≤ LF_MAX_PCT) 2026-09-17.
 */
export const LF_MIN = num('LF_MIN', 1_000_000);
export const LF_MAX = num('LF_MAX', 300_000_000);
/** Entry-size gate: CAs with entry_usd below this — or NULL — are skipped by assembleSignals. */
export const MIN_USD = num('MIN_USD', 120);
/**
 * Market-cap gate (user 2026-09-21): CAs with a KNOWN market_cap below this are
 * skipped by assembleSignals — the MC column doubles as a size filter. 0 = gate
 * OFF (the default), so the MC column ships without silently hiding anything.
 */
export const MIN_MC = num('MIN_MC', 0);
/**
 * Market-cap CEILING (user 2026-09-21): CAs with a KNOWN market_cap ABOVE this are
 * skipped by assembleSignals — the upper half of the MC band the FE renders under the
 * MC header. -1 = no cap (gate OFF, the default), so only the floor arms on its own.
 */
export const MAX_MC = num('MAX_MC', -1);
