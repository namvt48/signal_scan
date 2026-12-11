// GMGN official OpenAPI — the source for price / market-cap / ticker / holders /
// 24h volume / 1h volume (user 2026-09-24; replaces Nansen for those six columns).
//
//   GET https://openapi.gmgn.ai/v1/token/info
//       ?chain=sol&address=<ca>&timestamp=<unix-sec>&client_id=<uuid>
//   header: X-APIKEY: <key>
//
// The provider no longer calls this URL itself: it POSTs `{ca, chain, priority}`
// to the gateway (`/v1/gmgn/token-info`), which builds the request above and
// injects the api key. The `key` ctor arg is kept for arity only.
// ONE call returns every field the six columns need — live-verified 2026-09-24 on
// MINI (Ax5dAamJPeuaLpFUzs9FdcpoUhHDcxyjPzxCJQidjups): price 0.0026489706,
// holder_count 2923, volume_1h 4915.02, volume_24h 425137.45, circulating_supply
// 999949659.05, symbol "MINI". Market cap is NOT a field — derive
// price × circulating_supply (same rule the docs themselves print).
//
// Auth is `exist` for market routes: API key only, no signature. But `timestamp`
// (inside ±5s) and a FRESH `client_id` (no replay within 7s) are MANDATORY —
// without them the door answers 401 AUTH_INVALID (probed). Chain slug is `sol`;
// `solana` 404s TOKEN_NOT_FOUND (probed).
//
// Rate limiting is WEIGHT-based, not request-based: calls/sec = plan weight /
// endpoint weight (gmgn.ai/ai table, 2026-09-24) — Free 5, Plus 20, Pro 50, and
// `/v1/token/info` costs 1, so Free allows 5 calls/sec. The gateway now owns the
// weight bucket and the 429 ban gate; this provider only throws HttpError so the
// caller keeps one typed-error path. No retry/backoff here: a 429 thrown is
// caught by the sweep, and the next hourly pass is the durable retry.

import { timed } from '../log.js';
import { HttpError, type Priority } from '../ratelimit/types.js';
import { gatewayClientFromEnv, GatewayClient, GW_GMGN_TOKEN_INFO_PATH } from '../gateway-client.js';
import type { Chain } from '../shared/chain.js';
import { validatedIconUrl } from './dexscreener.js';
import type { AssetInfo } from './solana.js';
import { reportedVolume, type MetricKind, type MetricPatch } from './provider.js';

export const GMGN_TOKEN_INFO_URL = 'https://openapi.gmgn.ai/v1/token/info';

/** Weight `/v1/token/info` costs against the plan budget (calls/sec = plan / this). */
export const GMGN_TOKEN_INFO_WEIGHT = 1;

/** GMGN sends every numeric field as a STRING ("425137.45927614") — coerce, 0 on junk. */
function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** The `price` block — current price plus the per-window volume/buy/sell split. */
interface GmgnPriceBlock {
  price?: string;
  volume_1h?: string;
  volume_24h?: string;
  buy_volume_1h?: string;
  sell_volume_1h?: string;
  buy_volume_24h?: string;
  sell_volume_24h?: string;
}

interface GmgnData {
  symbol?: string;
  logo?: unknown;
  holder_count?: number;
  stat?: { fresh_wallet_rate?: unknown };
  circulating_supply?: string;
  total_supply?: string;
  liquidity?: string;
  creation_timestamp?: number;
  price?: GmgnPriceBlock;
  /** Social links block; only twitter_username is consumed (bare handle, e.g. "bonk_inu"). */
  link?: { twitter_username?: string; website?: string; telegram?: string };
}

/** X handles are 1–15 of [A-Za-z0-9_]; anything else would build a broken x.com URL → drop it. */
const X_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

export interface GmgnTokenInfoResponse {
  code?: number;
  error?: string;
  message?: string;
  data?: GmgnData;
}

/**
 * Pure: a token/info response → MetricPatch. Only keys with real data are set —
 * a zero/absent reading is OMITTED so updateTokenMetrics' `excluded` write cannot
 * clobber a good last value with a meaningless 0 (unindexed mints answer code 0
 * with empty fields). Explicit zero volume is a reading; an omitted window is not.
 */
export function parseTokenInfo(json: GmgnTokenInfoResponse): MetricPatch {
  if ((json.code ?? 0) !== 0) {
    throw new Error(`gmgn token/info code ${json.code}: ${json.error ?? ''} ${json.message ?? ''}`.slice(0, 200));
  }
  const d = json.data;
  if (!d) throw new Error('gmgn token/info: no data');
  const p = d.price ?? {};
  const price = num(p.price);
  const supply = num(d.circulating_supply || d.total_supply);
  const holders = num(d.holder_count);
  const rawFresh = d.stat?.fresh_wallet_rate;
  const fresh = typeof rawFresh === 'number' || (typeof rawFresh === 'string' && rawFresh.trim() !== '')
    ? Number(rawFresh)
    : NaN;
  const liquidity = num(d.liquidity);
  const created = num(d.creation_timestamp);
  const sym = typeof d.symbol === 'string' ? d.symbol.trim() : '';
  // Strip a leading '@' (GMGN sometimes includes it) then validate the charset — a handle that
  // fails validation is omitted rather than written, so the FE's fallback search link still works.
  const rawHandle = typeof d.link?.twitter_username === 'string' ? d.link.twitter_username.trim().replace(/^@+/, '') : '';
  const xHandle = X_HANDLE_RE.test(rawHandle) ? rawHandle : '';
  const logo = validatedIconUrl(d.logo);
  return {
    ...(price > 0 ? { price } : {}),
    ...(supply > 0 ? { supply } : {}),
    ...(price > 0 && supply > 0 ? { marketCap: price * supply } : {}),
    ...(liquidity > 0 ? { liquidity } : {}),
    ...(holders > 0 ? { holders } : {}),
    ...(holders > 0 && Number.isFinite(fresh) && fresh >= 0 && fresh <= 1
      ? { gmgnFreshPct: Number((fresh * 100).toPrecision(15)) } // Keep decimal range boundaries stable after conversion.
      : {}),
    volume24h: reportedVolume(p.volume_24h),
    buyVol24h: reportedVolume(p.buy_volume_24h),
    sellVol24h: reportedVolume(p.sell_volume_24h),
    volume1h: reportedVolume(p.volume_1h),
    ...(created > 0 ? { deployedAt: created * 1000 } : {}),
    ...(sym !== '' ? { symbol: sym } : {}),
    ...(xHandle !== '' ? { xHandle } : {}),
    ...(logo !== undefined ? { iconUrl: logo } : {}),
  };
}

/**
 * The narrow seam the composite uses: GMGN owns exactly these two, nothing else.
 * `tokenInfo`/`walletTokenHoldings` stay on Nansen, so this provider deliberately
 * does NOT implement MarketDataProvider — the composite does.
 */
export interface GmgnProvider {
  readonly name: string;
  metric(ca: string, chain: Chain, kind: MetricKind): Promise<MetricPatch>;
  assetInfo(ca: string, chain: Chain): Promise<AssetInfo>;
}

export interface GmgnIconProvider {
  tokenIcon(ca: string, chain: Chain): Promise<string | undefined>;
}

export class GmgnMarketProvider implements GmgnProvider, GmgnIconProvider {
  private readonly inFlight = new Map<string, Promise<MetricPatch>>();

  readonly name = 'gmgn';

  constructor(
    private readonly apiKey: string,
    private readonly gateway: GatewayClient = gatewayClientFromEnv(),
  ) {
    void this.apiKey;
  }
  /**
   * Essential and volume share one upstream token/info response. Return its
   * full projection so the poller can cache both data sets at the same time.
   * `gini` is Nansen's and is never routed here.
   */
  async metric(ca: string, chain: Chain, kind: MetricKind): Promise<MetricPatch> {
    if (kind === 'gini') return {};
    const priority: Priority = kind === 'volume' ? 2 : 1;
    return this.fetchTokenInfo(ca, chain, priority);
  }

  /** Token/info logo for the shared icon backfill; a missing logo is retried by its durable sweep. */
  async tokenIcon(ca: string, chain: Chain): Promise<string | undefined> {
    return (await this.fetchTokenInfo(ca, chain, 2)).iconUrl;
  }

  /** Symbol/supply/price floor with no browser door — lets the ticker backfill run while Nansen CF-blocks. */
  async assetInfo(ca: string, chain: Chain): Promise<AssetInfo> {
    const p = await this.fetchTokenInfo(ca, chain, 0); // critical: ticker backfill
    return {
      ...(p.symbol !== undefined ? { symbol: p.symbol } : {}),
      ...(p.supply !== undefined ? { supply: p.supply } : {}),
      ...(p.price !== undefined ? { price: p.price } : {}),
    };
  }

  /** Critical-priority token/info refresh for live Telegram alerts. */
  refreshTokenInfo(ca: string, chain: Chain): Promise<MetricPatch> {
    return this.fetchTokenInfo(ca, chain, 0);
  }

  private fetchTokenInfo(ca: string, chain: Chain, priority: Priority): Promise<MetricPatch> {
    const key = `${chain}\0${ca}`;
    const active = this.inFlight.get(key);
    if (active) return active;

    const request = timed('gmgn token/info', { ca, chain }, async () => {
      const env = await this.gateway.call(GW_GMGN_TOKEN_INFO_PATH, { ca, chain, priority });
      if (env.status < 200 || env.status >= 300 || env.body === null) {
        throw new HttpError(env.status, env.headers['x-ratelimit-reset'] ?? null, `gmgn token/info ${env.status}`.slice(0, 200));
      }
      return parseTokenInfo(JSON.parse(env.body) as GmgnTokenInfoResponse);
    });
    this.inFlight.set(key, request);
    const clear = () => {
      if (this.inFlight.get(key) === request) this.inFlight.delete(key);
    };
    void request.then(clear, clear);
    return request;
  }
}
