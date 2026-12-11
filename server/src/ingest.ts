// Reusable write layer — the REAL paid-upgrade seam. The poller writes through
// these functions today; a future Birdeye WS ingest calls the same ones, so
// push + poll can coexist safely (trades dedupe on UNIQUE(wallet_id, ca, chain,
// tx, side); balances are replaced per (wallet, chain) in one transaction).

import { canonicalCa, type Chain } from './shared/chain.js';
import type {
  HolderRow,
  MetricPatch,
  TokenInfo,
  WalletActivity,
  WalletTokenHolding,
} from './providers/provider.js';
import { appendAlertMetricObservation, clearZeroHolding, getDb, getTokenState, recordZeroHolding, pruneOverpricedTrackedCas } from './db.js';
import { recordT100Evidence, type T100Evidence, type T100EvidenceStatus } from './t100-evidence.js';

export interface UpsertTokenOptions {
  /** Precomputed top-100 decrease percent (undefined -> stored as NULL). */
  t100Pct?: number | undefined;
  /** Precomputed balance-distribution peak/trough per window (undefined window -> NULLs). */
  bal?: {
    d1?: { peak: number; trough: number };
    d7?: { peak: number; trough: number };
    d30?: { peak: number; trough: number };
  };
}


function recordHolderSnapshot(ca: string, chain: Chain, sampledAt: number, holderCountUpdated: boolean): void {
  const db = getDb();
  const state = db.prepare(
    'SELECT holders, nansen_holders, holders_history_json FROM token_state WHERE ca = ? AND chain = ?',
  ).get(ca, chain) as
    | { holders: number | null; nansen_holders: number | null; holders_history_json: string | null }
    | undefined;
  if (!state || (!holderCountUpdated && state.holders != null && state.holders !== 0)) return;
  const visibleCount = state.holders || state.nansen_holders || 0;
  if (!Number.isFinite(visibleCount) || visibleCount <= 0 || !Number.isFinite(sampledAt)) return;
  const history = state.holders_history_json
    ? JSON.parse(state.holders_history_json) as { t: number; value: number }[]
    : [];
  const next = [...history, { t: sampledAt, value: Math.round(visibleCount) }];
  db.prepare('UPDATE token_state SET holders_history_json = ? WHERE ca = ? AND chain = ?')
    .run(JSON.stringify(next), ca, chain);
}

/** Record current measured market cap without issuing another provider request. */
export function recordMarketCapSnapshot(ca: string, chain: Chain, sampledAt = Date.now()): void {
  const db = getDb();
  const state = db.prepare(
    'SELECT market_cap, market_cap_history_json FROM token_state WHERE ca = ? AND chain = ?',
  ).get(ca, chain) as
    | { market_cap: number | null; market_cap_history_json: string | null }
    | undefined;
  if (state?.market_cap == null || !Number.isFinite(state.market_cap)) return;
  const history = state.market_cap_history_json
    ? JSON.parse(state.market_cap_history_json) as { t: number; value: number }[]
    : [];
  const next = [...history, { t: sampledAt, value: state.market_cap }];
  db.prepare('UPDATE token_state SET market_cap_history_json = ? WHERE ca = ? AND chain = ?')
    .run(JSON.stringify(next), ca, chain);
}

function usablePrice(price: number | undefined): price is number {
  return price !== undefined && Number.isFinite(price) && price > 0;
}

function repriceStoredWalletBalances(ca: string, chain: Chain, price: number | undefined): void {
  if (!usablePrice(price)) return;
  getDb()
    .prepare(`UPDATE wallet_token_state
                SET balance_usd = token_amount * ?
              WHERE chain = ? AND ca = ? AND token_amount > 0`)
    .run(price, chain, ca);
}

export function upsertTokenInfo(info: TokenInfo, opts: UpsertTokenOptions = {}): void {
  const fetchedAt = Date.now();
  getDb()
    .prepare(
      `INSERT INTO token_state
         (ca, chain, price, price_updated_at, holders, volume24h, buy_vol24h, sell_vol24h, vol_1h,
          market_cap, liquidity, supply, fresh_count, fresh_rate, top10_rate, t100_pct,
          bal_peak_24h, bal_trough_24h, bal_peak_7d, bal_trough_7d, bal_peak_30d, bal_trough_30d,
          deployed_at, fetched_at, genesis_bal, symbol)
       VALUES
         (@ca, @chain, @price, @priceUpdatedAt, @holders, @volume24h, @buyVol24h, @sellVol24h, @volume1h,
          @marketCap, @liquidity, @supply, @freshCount, @freshRate, @top10Rate, @t100Pct,
          @balPeak24h, @balTrough24h, @balPeak7d, @balTrough7d, @balPeak30d, @balTrough30d,
          @deployedAt, @fetchedAt, @genesisBal, @symbol)
       ON CONFLICT(ca, chain) DO UPDATE SET
         price = COALESCE(excluded.price, token_state.price),
         price_updated_at = COALESCE(excluded.price_updated_at, token_state.price_updated_at),
         volume24h = COALESCE(excluded.volume24h, token_state.volume24h),
         buy_vol24h = COALESCE(excluded.buy_vol24h, token_state.buy_vol24h),
         sell_vol24h = COALESCE(excluded.sell_vol24h, token_state.sell_vol24h),
         vol_1h = COALESCE(excluded.vol_1h, token_state.vol_1h),
         market_cap = excluded.market_cap,
         liquidity = excluded.liquidity,
         supply = excluded.supply,
         top10_rate = COALESCE(excluded.top10_rate, token_state.top10_rate),
         fresh_count = COALESCE(excluded.fresh_count, token_state.fresh_count),
         fresh_rate = COALESCE(excluded.fresh_rate, token_state.fresh_rate),
         -- precomputed columns: only the series sweep (updateTokenAnalytics)
         -- writes them; the per-endpoint metric sweeps never touch them
         t100_pct = COALESCE(excluded.t100_pct, token_state.t100_pct),
         bal_peak_24h = COALESCE(excluded.bal_peak_24h, token_state.bal_peak_24h),
         bal_trough_24h = COALESCE(excluded.bal_trough_24h, token_state.bal_trough_24h),
         bal_peak_7d = COALESCE(excluded.bal_peak_7d, token_state.bal_peak_7d),
         bal_trough_7d = COALESCE(excluded.bal_trough_7d, token_state.bal_trough_7d),
         bal_peak_30d = COALESCE(excluded.bal_peak_30d, token_state.bal_peak_30d),
         bal_trough_30d = COALESCE(excluded.bal_trough_30d, token_state.bal_trough_30d),
         -- deployed_at is write-once (deploy time never changes)
         deployed_at = COALESCE(excluded.deployed_at, token_state.deployed_at),
         -- First accepted Sol LF wins, even if a later mock/market update carries a different LF.
         genesis_bal = CASE WHEN token_state.chain = 'sol' AND token_state.genesis_bal IS NOT NULL
           THEN token_state.genesis_bal ELSE COALESCE(excluded.genesis_bal, token_state.genesis_bal) END,
         -- symbol: refreshed every sweep pre-launch; omitted paths keep the last value
         symbol = COALESCE(excluded.symbol, token_state.symbol),
         fetched_at = excluded.fetched_at`,
    )
    .run({
      ca: info.ca,
      chain: info.chain,
      price: usablePrice(info.price) ? info.price : null,
      priceUpdatedAt: usablePrice(info.price) ? fetchedAt : null,
      holders: info.holders,
      volume24h: info.volume24h ?? null,
      buyVol24h: info.buyVol24h ?? null,
      sellVol24h: info.sellVol24h ?? null,
      volume1h: info.volume1h ?? null,
      marketCap: info.marketCap ?? null,
      liquidity: info.liquidity,
      supply: info.supply,
      // Nansen omits freshCount/top10Rate/freshRate — COALESCE keeps the last
      // value (fresh_count gap: Nansen publishes supply %, not a wallet count).
      freshCount: info.freshCount ?? null,
      freshRate: null,
      top10Rate: info.top10Rate ?? null,
      t100Pct: opts.t100Pct ?? null,
      balPeak24h: opts.bal?.d1?.peak ?? null,
      balTrough24h: opts.bal?.d1?.trough ?? null,
      balPeak7d: opts.bal?.d7?.peak ?? null,
      balTrough7d: opts.bal?.d7?.trough ?? null,
      balPeak30d: opts.bal?.d30?.peak ?? null,
      balTrough30d: opts.bal?.d30?.trough ?? null,
      deployedAt: info.deployedAt ?? null,
      genesisBal: info.genesisBal ?? null,
      symbol: info.symbol ?? null,
      fetchedAt,
    });
  if (usablePrice(info.price)) pruneOverpricedTrackedCas();
  repriceStoredWalletBalances(info.ca, info.chain, info.price);
  recordMarketCapSnapshot(info.ca, info.chain, fetchedAt);
  recordHolderSnapshot(info.ca, info.chain, fetchedAt, true);
}

/** Static column map — the ONLY source of SQL identifiers here (never the input). */
const METRIC_WRITERS: readonly (readonly [keyof MetricPatch, string, boolean?])[] = [
  ['price', 'price'],
  ['supply', 'supply'],
  ['marketCap', 'market_cap'],
  ['liquidity', 'liquidity'],
  ['volume24h', 'volume24h'],
  ['volume1h', 'vol_1h'],
  ['vol24hPrev', 'vol_24h_prev'],
  ['vol24hPrevAt', 'vol_24h_prev_at'],
  ['buyVol24h', 'buy_vol24h'],
  ['sellVol24h', 'sell_vol24h'],
  ['deployedAt', 'deployed_at'],
  ['symbol', 'symbol'],
  ['iconUrl', 'icon_url'],
  ['xHandle', 'x_handle'],
  ['holders', 'holders'],
  ['nansenHolders', 'nansen_holders'],
  ['nansenFreshPct', 'nansen_fresh_pct'],
  // optional card fields — a young token omits them, COALESCE keeps the last value
  ['nansenT100Pct', 'nansen_t100_pct', true],
  ['nansenMedianUsd', 'nansen_median_usd', true],
];

/**
 * Partial metric write for ONE endpoint. Only the keys present in the patch are
 * touched, so the per-endpoint sweeps (each on its own cadence) never overwrite
 * each other's columns. Creates the row on first write: a CA whose essential
 * pass failed must still get its gini card instead of silently writing nowhere.
 * `sampledAt` preserves source time when rebuilding token state from cached data.
 */
export function updateTokenMetrics(ca: string, chain: Chain, patch: MetricPatch, sampledAt = Date.now()): void {
  const cols: string[] = [];
  const vals: unknown[] = [];
  const sets: string[] = [];
  for (const [key, col, coalesce] of METRIC_WRITERS) {
    const v = patch[key];
    if (v === undefined) continue;
    if (key === 'price') {
      const price = typeof v === 'number' ? v : undefined;
      const valid = usablePrice(price);
      cols.push('price', 'price_updated_at');
      vals.push(valid ? price : null, valid ? sampledAt : null);
      sets.push(
        'price = COALESCE(excluded.price, token_state.price)',
        'price_updated_at = COALESCE(excluded.price_updated_at, token_state.price_updated_at)',
      );
      continue;
    }
    cols.push(col);
    vals.push(v);
    sets.push(coalesce ? `${col} = COALESCE(excluded.${col}, token_state.${col})` : `${col} = excluded.${col}`);
  }
  if (cols.length === 0) return;
  const freshPresent = patch.nansenFreshPct !== undefined;
  if (freshPresent) {
    const db = getDb();
    const tx = db.transaction(() => {
      const current = db.prepare('SELECT nansen_fresh_pct, fresh_history_json FROM token_state WHERE ca = ? AND chain = ?').get(ca, chain) as
        | { nansen_fresh_pct: number | null; fresh_history_json: string | null }
        | undefined;
      const next = patch.nansenFreshPct;
      if (next === undefined || !Number.isFinite(next) || next < 0 || next > 100) {
        throw new Error('nansenFreshPct must be a finite percentage between 0 and 100');
      }
      const history = current?.fresh_history_json ? JSON.parse(current.fresh_history_json) as { t: number; value: number }[] : [];
      history.push({ t: sampledAt, value: next });
      cols.push('fresh_history_json', 'fresh_updated_at');
      vals.push(JSON.stringify(history), sampledAt);
      sets.push('fresh_history_json = excluded.fresh_history_json', 'fresh_updated_at = excluded.fresh_updated_at');
      sets.push('fetched_at = excluded.fetched_at');
      const placeholders = cols.map(() => '?').join(', ');
      db.prepare(
        `INSERT INTO token_state (ca, chain, ${cols.join(', ')}, fetched_at) VALUES (?, ?, ${placeholders}, ?)
         ON CONFLICT(ca, chain) DO UPDATE SET ${sets.join(', ')}`,
      ).run(ca, chain, ...vals, sampledAt);
    });
    tx();
    if (usablePrice(patch.price)) pruneOverpricedTrackedCas();
    repriceStoredWalletBalances(ca, chain, patch.price);
    if (patch.holders !== undefined || patch.nansenHolders !== undefined) {
      recordHolderSnapshot(ca, chain, sampledAt, patch.holders !== undefined);
    }
    if (patch.marketCap !== undefined) recordMarketCapSnapshot(ca, chain, sampledAt);
    return;
  }
  sets.push('fetched_at = excluded.fetched_at');
  const placeholders = cols.map(() => '?').join(', ');
  getDb()
    .prepare(
      `INSERT INTO token_state (ca, chain, ${cols.join(', ')}, fetched_at) VALUES (?, ?, ${placeholders}, ?)
       ON CONFLICT(ca, chain) DO UPDATE SET ${sets.join(', ')}`,
    )
    .run(ca, chain, ...vals, sampledAt);
  if (usablePrice(patch.price)) pruneOverpricedTrackedCas();
  repriceStoredWalletBalances(ca, chain, patch.price);
  if (patch.holders !== undefined || patch.nansenHolders !== undefined) {
    recordHolderSnapshot(ca, chain, sampledAt, patch.holders !== undefined);
  }
  if (patch.marketCap !== undefined) recordMarketCapSnapshot(ca, chain, sampledAt);
}

/**
 * Fill a missing icon atomically, or upgrade a Cloudflare-blocked gmgn.ai URL
 * to a direct-fetchable CDN URL; an existing direct-fetchable icon always wins.
 */
export function updateTokenIconIfMissing(
  ca: string,
  chain: Chain,
  iconUrl: string,
  sampledAt = Date.now(),
): boolean {
  const canonical = canonicalCa(ca, chain);
  const result = getDb()
    .prepare(
      `INSERT INTO token_state (ca, chain, icon_url, fetched_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(ca, chain) DO UPDATE SET
         icon_url = excluded.icon_url,
         fetched_at = excluded.fetched_at
       WHERE token_state.icon_url IS NULL
          OR trim(token_state.icon_url) = ''
          OR (token_state.icon_url LIKE 'https://gmgn.ai/%' AND excluded.icon_url NOT LIKE 'https://gmgn.ai/%')`,
    )
    .run(canonical, chain, iconUrl, sampledAt);
  return result.changes > 0;
}

/**
 * Fill-only write: a column is set ONLY while it is still NULL
 * (`COALESCE(token_state.col, excluded.col)`). Used by the NON-owning provider of a
 * field to seed it (e.g. GMGN supplying price/symbol for a token DexScreener has no
 * pair for) without ever clobbering the owning sweep's fresher value.
 */
export function fillTokenMetrics(ca: string, chain: Chain, patch: MetricPatch): void {
  const cols: string[] = [];
  const vals: unknown[] = [];
  const sets: string[] = [];
  for (const [key, col] of METRIC_WRITERS) {
    const v = patch[key];
    if (v === undefined) continue;
    if (key === 'price') {
      const price = typeof v === 'number' ? v : undefined;
      if (!usablePrice(price)) continue;
      cols.push('price', 'price_updated_at');
      vals.push(price, Date.now());
      sets.push(
        'price = COALESCE(token_state.price, excluded.price)',
        'price_updated_at = COALESCE(token_state.price_updated_at, excluded.price_updated_at)',
      );
      continue;
    }
    cols.push(col);
    vals.push(v);
    sets.push(`${col} = COALESCE(token_state.${col}, excluded.${col})`);
  }
  if (cols.length === 0) return;
  const db = getDb();
  const current = db.prepare('SELECT holders, nansen_holders FROM token_state WHERE ca = ? AND chain = ?').get(ca, chain) as
    | { holders: number | null; nansen_holders: number | null }
    | undefined;
  const holderWillBeFilled =
    (patch.holders !== undefined && current?.holders == null) ||
    (patch.nansenHolders !== undefined && current?.nansen_holders == null && (current?.holders == null || current.holders === 0));
  sets.push('fetched_at = excluded.fetched_at');
  const placeholders = cols.map(() => '?').join(', ');
  const sampledAt = Date.now();
  db.prepare(
    `INSERT INTO token_state (ca, chain, ${cols.join(', ')}, fetched_at) VALUES (?, ?, ${placeholders}, ?)
     ON CONFLICT(ca, chain) DO UPDATE SET ${sets.join(', ')}`,
  ).run(ca, chain, ...vals, sampledAt);
  if (holderWillBeFilled) recordHolderSnapshot(ca, chain, sampledAt, patch.holders !== undefined);
}

/**
 * market_cap = price × supply. The active market provider owns price; GMGN mode
 * clears the current quote when GMGN cannot provide one rather than displaying a
 * previous provider's stale value as current. Price/supply are independent writes.
 */
export function recomputeMarketCap(ca: string, chain: Chain, sampledAt = Date.now()): void {
  const result = getDb()
    .prepare('UPDATE token_state SET market_cap = price * supply WHERE ca = ? AND chain = ? AND price IS NOT NULL AND supply IS NOT NULL')
    .run(ca, chain);
  if (result.changes > 0) recordMarketCapSnapshot(ca, chain, sampledAt);
}

/** Mark the current quote unavailable without deleting measured history. */
export function clearCurrentMarketQuote(ca: string, chain: Chain): void {
  getDb()
    .prepare('UPDATE token_state SET price = NULL, market_cap = NULL WHERE ca = ? AND chain = ?')
    .run(ca, chain);
}

/** Khôi phục riêng LF từ cache; không ghi đè LF hiện có hay analytics khác. */
export function restoreTokenLf(ca: string, chain: Chain, genesisBal: number): void {
  getDb().prepare('UPDATE token_state SET genesis_bal = ? WHERE ca = ? AND chain = ? AND genesis_bal IS NULL')
    .run(genesisBal, ca, chain);
}

/**
 * Authoritative analytics write (series sweep): undefined values CLEAR the
 * column — a window that lost coverage must not keep stale numbers.
 * The per-endpoint metric sweeps go through updateTokenMetrics instead so they
 * never touch analytics. t100_pct + t100_multiple are a pair (max-drawdown pct +
 * peak/trough coefficient); genesis_bal rides along (the LF factor: the exchange
 * chart's leftmost point) with anchor_at, the drawdown PEAK's time.
 */
export function updateTokenAnalytics(
  ca: string,
  chain: Chain,
  analytics: { t100Pct?: number; t100Multiple?: number; t100BalanceDrawdown?: { peak: number; trough: number }; genesisBal?: number; anchorAt?: number; bal?: { d1?: { peak: number; trough: number }; d7?: { peak: number; trough: number }; d30?: { peak: number; trough: number } } },
  observationAt?: number,
  evidence?: T100Evidence,
): T100EvidenceStatus | undefined {
  const db = getDb();
  return db.transaction(() => {
    db.prepare(
      `UPDATE token_state SET
         t100_pct = ?,
         t100_multiple = ?,
         genesis_bal = CASE WHEN chain = 'sol' AND genesis_bal IS NOT NULL THEN genesis_bal ELSE ? END,
         anchor_at = ?,
         bal_peak_24h = ?, bal_trough_24h = ?,
         bal_peak_7d = ?, bal_trough_7d = ?,
         bal_peak_30d = ?, bal_trough_30d = ?,
         fetched_at = ?
       WHERE ca = ? AND chain = ?`,
    ).run(
      analytics.t100Pct ?? null,
      analytics.t100Multiple ?? null,
      analytics.genesisBal ?? null,
      analytics.anchorAt ?? null,
      analytics.bal?.d1?.peak ?? null,
      analytics.bal?.d1?.trough ?? null,
      analytics.bal?.d7?.peak ?? null,
      analytics.bal?.d7?.trough ?? null,
      analytics.bal?.d30?.peak ?? null,
      analytics.bal?.d30?.trough ?? null,
      Date.now(),
      ca,
      chain,
    );
    if (observationAt !== undefined && typeof analytics.t100Multiple === 'number' && Number.isFinite(analytics.t100Multiple)) {
      const current = db.prepare(
        'SELECT t100_history_json FROM token_state WHERE ca = ? AND chain = ?',
      ).get(ca, chain) as { t100_history_json: string | null } | undefined;
      const history = current?.t100_history_json
        ? JSON.parse(current.t100_history_json) as { t: number; value: number; peakBalance?: number; troughBalance?: number }[]
        : [];
      const drawdown = analytics.t100BalanceDrawdown;
      const dates = evidence?.drawdown;
      const point = {
        t: observationAt,
        value: analytics.t100Multiple,
        ...(drawdown && Number.isFinite(drawdown.peak) && Number.isFinite(drawdown.trough)
          ? { peakBalance: drawdown.peak, troughBalance: drawdown.trough }
          : {}),
        ...(dates && { peakAt: dates.peakAt, troughAt: dates.troughAt }),
      };
      const next = [...history, point];
      db.prepare('UPDATE token_state SET t100_history_json = ? WHERE ca = ? AND chain = ?')
        .run(JSON.stringify(next), ca, chain);
      const prior = history.at(-1);
      const assessment = evidence && recordT100Evidence(db, ca, chain, evidence, prior !== undefined);
      if (assessment?.status !== 'baseline') {
        appendAlertMetricObservation(db, ca, chain, 't100', analytics.t100Multiple, observationAt, undefined, undefined, {
          t100Previous: prior?.value, t100HistoryWarning: assessment?.warning,
        });
      }
      return assessment?.status;
    }
  })();
}

/** Nansen token-sweep write — gini card set; absent t100/median keep last value. */
export function updateNansenHolders(
  ca: string,
  chain: Chain,
  stats: { holders: number; freshSupplyPct: number; t100SupplyPct?: number; medianBalanceUsd?: number },
): void {
  updateTokenMetrics(ca, chain, {
    nansenHolders: stats.holders,
    nansenFreshPct: stats.freshSupplyPct,
    ...(stats.t100SupplyPct !== undefined ? { nansenT100Pct: stats.t100SupplyPct } : {}),
    ...(stats.medianBalanceUsd !== undefined ? { nansenMedianUsd: stats.medianBalanceUsd } : {}),
  });
}

/** top10_rate — written by the holders snapshot slot from the top-10 percentOwnership sum. */
export function updateTop10Rate(ca: string, chain: Chain, pct: number): void {
  getDb().prepare('UPDATE token_state SET top10_rate = ? WHERE ca = ? AND chain = ?').run(pct, ca, chain);
}

export function insertSnapshot(ca: string, chain: Chain, rows: HolderRow[], takenAt: number): void {
  getDb()
    .prepare('INSERT INTO holder_snapshots (ca, chain, taken_at, holders_json) VALUES (?, ?, ?, ?)')
    .run(ca, chain, takenAt, JSON.stringify(rows));
}

/**
 * Pair-scoped replace: ONLY the (wallet, ca) rows named in `rows` are touched, so
 * a caller that queried one (CA, wallet) pair writes one row and leaves the rest of
 * the wallet's portfolio alone. A pair the RPC came back empty for arrives as
 * amount 0 and its old row is DELETED — a sold-out wallet has to decay to zero, or
 * Tracked holding freezes at its last nonzero value.
 * balance_usd is computed here as amount × token_state.price (informational —
 * the Tracked by / Holding % readers use token_amount, which survives a missing
 * or stale price). A CA with no price yet stores NULL, NOT 0: MAX(balance_usd)
 * then reads NULL, trackedWalletStats drops the key, and the FE renders "—"
 * instead of a fake $0 (261 such rows were showing as $0 on 2026-09-24).
 */
export function replaceWalletBalances(walletId: string, chain: Chain, rows: WalletTokenHolding[]): void {
  const db = getDb();
  const run = db.transaction((wid: string, current: WalletTokenHolding[]) => {
    // Chain-scoped on BOTH sides: a sol sweep must never delete (or overwrite)
    // the same wallet's base/bsc rows — chain is part of the PK since T3.
    const del = db.prepare('DELETE FROM wallet_token_state WHERE wallet_id = ? AND ca = ? AND chain = ? RETURNING token_amount');
    const ins = db.prepare(
      'INSERT INTO wallet_token_state (wallet_id, ca, balance_usd, token_amount, chain) VALUES (?, ?, ?, ?, ?)',
    );
    const priceCache = new Map<string, number | null>();
    for (const r of current) {
      const previous = del.get(wid, r.ca, chain) as { token_amount: number } | undefined;
      if (r.amount <= 0) {
        recordZeroHolding('wallet', wid, r.ca, chain, undefined, (previous?.token_amount ?? 0) > 0);
        continue;
      }
      clearZeroHolding('wallet', wid, r.ca, chain);
      let price = priceCache.get(r.ca);
      if (price === undefined) {
        const p = getTokenState(r.ca, chain)?.price;
        price = p != null && p > 0 ? p : null; // no usable price -> NULL, never a fake 0
        priceCache.set(r.ca, price);
      }
      ins.run(wid, r.ca, price !== null ? r.amount * price : null, r.amount, chain);
    }
  });
  run(walletId, rows);
}

/**
 * Dedupes on UNIQUE(wallet_id, ca, chain, tx, side) — repolling the
 * same activity window is idempotent. Returns the number of newly inserted rows.
 */
export function insertTrades(
  walletId: string,
  activities: WalletActivity[],
  source: 'nansen' | 'watch' = 'nansen',
): number {
  const db = getDb();
  // UNIQUE(wallet_id, ca, chain, tx, side) holds ONE row per on-chain trade, so a
  // trade both detectors saw must not be written twice: on conflict the 'watch'
  // (Solana-RPC) provenance wins, because that is what drives `Tracked by`.
  // The WHERE keeps a no-op conflict at 0 changes, so `inserted` still means
  // "newly inserted" for callers that assert idempotency.
  const ins = db.prepare(
    `INSERT INTO wallet_trades (wallet_id, ca, ts, side, amount_usd, price, token_amount, valuation_source, price_at, tx, source, chain)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(wallet_id, ca, chain, tx, side)
     DO UPDATE SET source = 'watch',
       amount_usd = COALESCE(wallet_trades.amount_usd, excluded.amount_usd),
       price = COALESCE(wallet_trades.price, excluded.price),
       token_amount = COALESCE(wallet_trades.token_amount, excluded.token_amount),
       valuation_source = COALESCE(wallet_trades.valuation_source, excluded.valuation_source),
       price_at = COALESCE(wallet_trades.price_at, excluded.price_at)
       WHERE wallet_trades.source = 'nansen' AND excluded.source = 'watch'`,
  );
  let inserted = 0;
  const run = db.transaction((rows: WalletActivity[]) => {
    for (const a of rows) {
      inserted += ins.run(
        walletId,
        canonicalCa(a.ca, a.chain),
        a.ts,
        a.side,
        a.amountUsd,
        a.price,
        a.tokenAmount ?? null,
        a.valuationSource ?? null,
        a.priceAt ?? null,
        a.tx,
        source,
        a.chain,
      ).changes;
    }
  });
  run(activities);
  return inserted;
}
