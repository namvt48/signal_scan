import { canonicalCa, type Chain } from './shared/chain.js';
import { config } from './config.js';
import { getDb, getTokenState } from './db.js';
import { log } from './log.js';
import { fetchTokenMeta, type DexTokenMeta } from './providers/dexscreener.js';

export const LIVE_PRICE_CACHE_TTL_MS = 60_000;
export const LIVE_PRICE_TIMEOUT_MS = 1_800;
export const LIVE_PRICE_MAX_TRADE_AGE_MS = 2 * 60 * 60_000;
export const BACKFILL_LOOKBACK_MS = 24 * 60 * 60_000;
export const BACKFILL_SIBLING_WINDOW_MS = 2 * 60 * 60_000;
const LIVE_PRICE_CACHE_MAX = 2_000;
const BACKFILL_BATCH_ROWS = 100;
const BACKFILL_MAX_DEX_CAS = 60;

export type PriceBatchFetcher = (cas: readonly string[]) => Promise<Map<string, DexTokenMeta>>;

interface CacheEntry {
  price: number | null;
  fetchedAt: number;
}

const livePriceCache = new Map<string, CacheEntry>();

export function clearLivePriceCache(): void {
  livePriceCache.clear();
}

function cacheKey(chain: Chain, ca: string): string {
  return `${chain}:${canonicalCa(ca, chain)}`;
}

function setCachedPrice(key: string, price: number | null, now: number): void {
  if (livePriceCache.size >= LIVE_PRICE_CACHE_MAX && !livePriceCache.has(key)) {
    const oldest = livePriceCache.keys().next().value;
    if (oldest !== undefined) livePriceCache.delete(oldest);
  }
  livePriceCache.set(key, { price, fetchedAt: now });
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Layer 1: live DexScreener spot-price fallback when an incoming watch trade
 * has tokenAmount > 0 but no route/cache USD price. Uses a 60s RAM cache
 * (including negative misses) and a 1.8s timeout so POST /api/wallet-watch/trades
 * is never stalled. Skips historical trades older than 2h so today's spot price
 * is never misapplied to old history.
 */
export async function lookupLiveFallbackPrice(
  ca: string,
  chain: Chain,
  tradeTs: number,
  opts: {
    now?: number;
    timeoutMs?: number;
    fetcher?: PriceBatchFetcher;
  } = {},
): Promise<{ price: number; at: number } | null> {
  const now = opts.now ?? Date.now();
  if (config.mode === 'mock' && !opts.fetcher) return null;
  if (Math.abs(now - tradeTs) > LIVE_PRICE_MAX_TRADE_AGE_MS) return null;

  const canonical = canonicalCa(ca, chain);
  const key = cacheKey(chain, canonical);
  const cached = livePriceCache.get(key);
  if (cached && now - cached.fetchedAt < LIVE_PRICE_CACHE_TTL_MS) {
    return cached.price !== null && cached.price > 0
      ? { price: cached.price, at: cached.fetchedAt }
      : null;
  }

  const fetcher = opts.fetcher ?? fetchTokenMeta;
  const timeoutMs = opts.timeoutMs ?? LIVE_PRICE_TIMEOUT_MS;
  try {
    const metaMap = await withTimeout(fetcher([canonical]), timeoutMs, new Map<string, DexTokenMeta>());
    const rawPrice = metaMap.get(canonical)?.price;
    const price = typeof rawPrice === 'number' && Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : null;
    setCachedPrice(key, price, now);
    return price !== null ? { price, at: now } : null;
  } catch (e) {
    log.debug('[trade-valuation] live fallback price lookup failed', { chain, ca: canonical, err: e });
    setCachedPrice(key, null, now);
    return null;
  }
}

export interface BackfillResult {
  scanned: number;
  filled: number;
  bySibling: number;
  byState: number;
  byDex: number;
}

interface UnpricedTradeRow {
  id: number;
  ca: string;
  chain: Chain;
  ts: number;
  token_amount: number;
}

/**
 * Layer 2: periodic backfill for wallet_trades rows that landed with
 * amount_usd IS NULL and token_amount > 0 within the last 24h.
 * Resolution order:
 *   1. Nearest priced sibling wallet_trade for the same (ca, chain) within ±2h
 *   2. token_state.price (if updated within ±2h of the trade)
 *   3. Batch DexScreener lookup (up to 60 distinct CAs = 2 HTTP calls/run)
 */
export async function backfillUnpricedWalletTrades(
  opts: {
    now?: number;
    fetcher?: PriceBatchFetcher;
    limit?: number;
  } = {},
): Promise<BackfillResult> {
  const now = opts.now ?? Date.now();
  const limit = opts.limit ?? BACKFILL_BATCH_ROWS;
  const db = getDb();
  const cutoffTs = now - BACKFILL_LOOKBACK_MS;

  const rows = db.prepare(`
    SELECT id, ca, chain, ts, token_amount
    FROM wallet_trades
    WHERE amount_usd IS NULL
      AND token_amount IS NOT NULL
      AND token_amount > 0
      AND ts >= ?
    ORDER BY ts DESC
    LIMIT ?
  `).all(cutoffTs, limit) as UnpricedTradeRow[];

  if (rows.length === 0) {
    return { scanned: 0, filled: 0, bySibling: 0, byState: 0, byDex: 0 };
  }

  const siblingStmt = db.prepare(`
    SELECT price, COALESCE(price_at, ts) AS at
    FROM wallet_trades
    WHERE ca = ? AND chain = ? AND price IS NOT NULL AND price > 0
      AND COALESCE(price_at, ts) BETWEEN ? AND ?
      AND COALESCE(valuation_source, '') != 'estimated'
    ORDER BY ABS(COALESCE(price_at, ts) - ?) ASC
    LIMIT 1
  `);

  const resolved: Array<{ id: number; amountUsd: number; price: number; priceAt: number }> = [];
  const needDex: UnpricedTradeRow[] = [];
  let bySibling = 0;
  let byState = 0;
  let byDex = 0;

  for (const row of rows) {
    // 1. Nearest priced sibling trade within ±2h
    const sib = siblingStmt.get(
      row.ca,
      row.chain,
      row.ts - BACKFILL_SIBLING_WINDOW_MS,
      row.ts + BACKFILL_SIBLING_WINDOW_MS,
      row.ts,
    ) as { price: number; at: number } | undefined;
    if (sib && Number.isFinite(sib.price) && sib.price > 0) {
      const amountUsd = row.token_amount * sib.price;
      if (Number.isFinite(amountUsd) && amountUsd > 0) {
        resolved.push({ id: row.id, amountUsd, price: sib.price, priceAt: sib.at });
        bySibling++;
        continue;
      }
    }

    // 2. token_state.price if fresh relative to the trade (±2h)
    const state = getTokenState(row.ca, row.chain);
    if (
      state?.price != null &&
      Number.isFinite(state.price) &&
      state.price > 0 &&
      state.price_updated_at != null &&
      Math.abs(state.price_updated_at - row.ts) <= BACKFILL_SIBLING_WINDOW_MS
    ) {
      const amountUsd = row.token_amount * state.price;
      if (Number.isFinite(amountUsd) && amountUsd > 0) {
        resolved.push({ id: row.id, amountUsd, price: state.price, priceAt: state.price_updated_at });
        byState++;
        continue;
      }
    }

    needDex.push(row);
  }

  // 3. Batch DexScreener fallback for remaining distinct CAs (capped at 60/run)
  if (needDex.length > 0 && (config.mode !== 'mock' || opts.fetcher)) {
    const distinctCas: string[] = [];
    const seen = new Set<string>();
    for (const r of needDex) {
      if (!seen.has(r.ca) && distinctCas.length < BACKFILL_MAX_DEX_CAS) {
        seen.add(r.ca);
        distinctCas.push(r.ca);
      }
    }
    if (distinctCas.length > 0) {
      const fetcher = opts.fetcher ?? fetchTokenMeta;
      try {
        const metaMap = await fetcher(distinctCas);
        for (const r of needDex) {
          const p = metaMap.get(r.ca)?.price;
          if (typeof p === 'number' && Number.isFinite(p) && p > 0) {
            const amountUsd = r.token_amount * p;
            if (Number.isFinite(amountUsd) && amountUsd > 0) {
              resolved.push({ id: r.id, amountUsd, price: p, priceAt: now });
              setCachedPrice(cacheKey(r.chain, r.ca), p, now);
              byDex++;
            }
          }
        }
      } catch (e) {
        log.warn('[trade-valuation] backfill dex batch failed', { count: distinctCas.length, err: e });
      }
    }
  }

  if (resolved.length > 0) {
    const upd = db.prepare(`
      UPDATE wallet_trades
      SET amount_usd = ?, price = ?, valuation_source = 'cache', price_at = ?
      WHERE id = ? AND amount_usd IS NULL
    `);
    const apply = db.transaction((items: typeof resolved) => {
      let changed = 0;
      for (const it of items) {
        changed += upd.run(it.amountUsd, it.price, it.priceAt, it.id).changes;
      }
      return changed;
    });
    const filled = apply(resolved);
    if (filled > 0) {
      log.info('[trade-valuation] backfill filled unpriced wallet_trades', {
        scanned: rows.length,
        filled,
        bySibling,
        byState,
        byDex,
      });
    }
    return { scanned: rows.length, filled, bySibling, byState, byDex };
  }

  return { scanned: rows.length, filled: 0, bySibling: 0, byState: 0, byDex: 0 };
}
