import { allTokenStates, getDb, getAlertMetricObservations, getFomoApiBalanceSnapshot, getFomoPositionSnapshot, getMetricPollCache, getTokenState, listFomoHoldingsForUser, listFomoPositionsForUser, listFomoTradesForUser, listFomoUsers, listWallets, type TokenStateRow } from './db.js';
import { buildTokenDetail } from './detail.js';
import { balanceSeries } from './crawl.js';
import { assemblePublicSignals, fomoUserStats, type TokenSignal } from './signals.js';
import { config } from './config.js';
import { GMGN_FW_CACHE_KIND, isGmgnFwCurrent, readCachedGmgnFw } from './gmgn-fw.js';
import { SOLANA_FW_CACHE_KIND } from './solana-fw.js';
import { EVM_FW_CACHE_KIND, getPreferredEvmFw, isPreferredEvmFwCurrent } from './evm-fw-policy.js';
import { allTokenDescriptions, getTokenDescription, type TokenDescription } from './token-description.js';
import type { AlertOrigin } from './alert-feed.js';
import type { Chain } from './shared/chain.js';
import type {
  PublicActivity, PublicAlert, PublicBalancePoint, PublicBalanceSeries, PublicFomoFreshness, PublicFomoHolding, PublicFomoPosition,
  PublicFomoPositionsPage, PublicFomoToken, PublicFomoTrade, PublicFomoUser, PublicFomoUserStat, PublicSnapshot, PublicToken,
  HistoryPoint, PublicTokenDetail, PublicTrade,
  PublicWallet, T100HistoryPoint,
} from './public-api-contract.js';

function points(raw: string | undefined): Array<{ t: number; value: number }> {
  if (raw === undefined) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  const out: Array<{ t: number; value: number }> = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const t = Reflect.get(item, 't');
    const value = Reflect.get(item, 'value');
    if (typeof t === 'number' && Number.isSafeInteger(t) && typeof value === 'number' && Number.isFinite(value)) out.push({ t, value });
  }
  return out;
}

function t100Points(raw: string | undefined): T100HistoryPoint[] {
  if (raw === undefined) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  const out: T100HistoryPoint[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const t = Reflect.get(item, 't');
    const value = Reflect.get(item, 'value');
    if (typeof t !== 'number' || !Number.isSafeInteger(t) || typeof value !== 'number' || !Number.isFinite(value)) continue;
    const peakBalance = Reflect.get(item, 'peakBalance');
    const troughBalance = Reflect.get(item, 'troughBalance');
    const peakAt = Reflect.get(item, 'peakAt');
    const troughAt = Reflect.get(item, 'troughAt');
    out.push({
      t, value,
      ...(typeof peakBalance === 'number' && Number.isFinite(peakBalance) ? { peakBalance } : {}),
      ...(typeof troughBalance === 'number' && Number.isFinite(troughBalance) ? { troughBalance } : {}),
      ...(typeof peakAt === 'number' && typeof troughAt === 'number'
        && Number.isSafeInteger(peakAt) && Number.isSafeInteger(troughAt) && peakAt <= troughAt
        ? { peakAt, troughAt }
        : {}),
    });
  }
  return out;
}

function iconPath(chain: Chain, ca: string): string {
  return `/api/token-avatar/${chain}/${encodeURIComponent(ca)}`;
}

type PublicExportState = Pick<
  TokenStateRow,
  | 'price' | 'holders' | 'nansen_holders' | 'volume24h' | 'vol_1h' | 'supply'
  | 'market_cap_history_json' | 'holders_history_json' | 't100_history_json'
  | 'nansen_fresh_pct' | 'fresh_updated_at' | 'fresh_history_json'
>;

type PublicExportStates = ReadonlyMap<string, PublicExportState>;


function stateKey(signal: Pick<TokenSignal, 'ca' | 'chain'>): string {
  return `${signal.chain}:${signal.ca}`;
}

type FreshReading = HistoryPoint & { source?: typeof EVM_FW_CACHE_KIND };

export function isPublicFreshCurrent(fw: FreshReading, chain: Chain, now: number): boolean {
  return fw.source === EVM_FW_CACHE_KIND ? isPreferredEvmFwCurrent(chain, fw.t, now) : isGmgnFwCurrent(fw.t, now);
}

function exportFwSeries(signal: TokenSignal, now: number): TokenSignal['gmgnFw'] {
  const fw = signal.gmgnFw;
  // Dashboard signals may include native estimates; the public contract has no estimate marker.
  if (fw?.supplyGapPct !== undefined || fw?.ageUpperPct !== undefined) return readCachedGmgnFw(getMetricPollCache(signal.ca, signal.chain, GMGN_FW_CACHE_KIND), now);
  if (fw?.source !== EVM_FW_CACHE_KIND || isPreferredEvmFwCurrent(signal.chain, fw.updatedAt, now)) return fw;
  if (signal.publicGmgnFwFallback !== undefined) return signal.publicGmgnFwFallback ?? undefined;
  // A caller can supply dashboard signals instead of the full-history public projection.
  return readCachedGmgnFw(getMetricPollCache(signal.ca, signal.chain, GMGN_FW_CACHE_KIND), now);
}

function latestFresh(
  gmgn: TokenSignal['gmgnFw'],
  nansenPct: number | null | undefined,
  nansenAt: number | null | undefined,
  now: number,
): FreshReading | undefined {
  const nansenValid = nansenPct != null && nansenPct >= 0 && nansenPct <= 100
    && nansenAt != null && Number.isSafeInteger(nansenAt) && nansenAt > 0 && nansenAt <= now;
  // Exact timestamp ties use the same precedence as the merged history.
  if (gmgn && Number.isSafeInteger(gmgn.updatedAt) && gmgn.updatedAt > 0 && gmgn.updatedAt <= now
    && (gmgn.source === EVM_FW_CACHE_KIND || !nansenValid || gmgn.updatedAt >= nansenAt)) {
    return { t: gmgn.updatedAt, value: gmgn.pct, ...(gmgn.source ? { source: gmgn.source } : {}) };
  }
  return nansenValid ? { t: nansenAt, value: nansenPct } : undefined;
}

function mergeFreshHistory(state: PublicExportState | undefined, series: TokenSignal['gmgnFw'], latest: FreshReading | undefined, now: number): HistoryPoint[] {
  const merged = new Map<number, HistoryPoint>();
  const cutoff = series?.source === EVM_FW_CACHE_KIND ? series.updatedAt : now;
  for (const point of points(state?.fresh_history_json ?? undefined)) {
    if (point.t <= cutoff && point.value >= 0 && point.value <= 100) merged.set(point.t, point);
  }
  for (const point of series?.history ?? []) {
    if (point?.supplyGapPct !== undefined || point?.ageUpperPct !== undefined) continue;
    if (Number.isSafeInteger(point?.t) && point.t > 0 && point.t <= now
      && Number.isFinite(point.value) && point.value >= 0 && point.value <= 100) merged.set(point.t, { t: point.t, value: point.value });
  }
  if (latest) merged.set(latest.t, { t: latest.t, value: latest.value });
  return [...merged.values()].sort((a, b) => a.t - b.t);
}

export function readPublicFresh(state: TokenStateRow, now: number): FreshReading | undefined {
  const evm = getPreferredEvmFw(state.ca, state.chain, now);
  if (evm) return { t: evm.updatedAt, value: evm.pct, source: evm.source };
  if (state.chain === 'sol' && config.solanaFwMode === 'prefer') {
    const solana = readCachedGmgnFw(getMetricPollCache(state.ca, state.chain, SOLANA_FW_CACHE_KIND), now);
    if (solana && solana.updatedAt <= now && now - solana.updatedAt < config.solanaFwIntervalMs) {
      return { t: solana.updatedAt, value: solana.pct };
    }
  }
  const gmgn = readCachedGmgnFw(getMetricPollCache(state.ca, state.chain, GMGN_FW_CACHE_KIND), now);
  let nansenAt = state.fresh_updated_at;
  if (nansenAt == null && state.nansen_fresh_pct != null) {
    const cached = getMetricPollCache(state.ca, state.chain, 'gini');
    if (cached?.response_at != null && cached.response_json != null) {
      try {
        const payload = JSON.parse(cached.response_json) as { nansenFreshPct?: unknown } | null;
        if (payload?.nansenFreshPct === state.nansen_fresh_pct) nansenAt = cached.response_at;
      } catch {
        // A corrupt legacy cache cannot establish a measurement time.
      }
    }
  }
  return latestFresh(gmgn, state.nansen_fresh_pct, nansenAt, now);
}

function signalFresh(signal: TokenSignal, state: PublicExportState | undefined, series: TokenSignal['gmgnFw'], now: number): FreshReading | undefined {
  const legacy = signal.publicLegacyNansenFresh;
  return latestFresh(series, state?.nansen_fresh_pct,
    state?.fresh_updated_at ?? (legacy?.value === state?.nansen_fresh_pct ? legacy?.t : undefined), now);
}

function freshFields(fw: FreshReading | undefined, chain: Chain, now: number): Pick<PublicToken['metrics'], 'fresh' | 'rawFresh' | 'freshCurrent' | 'freshUpdatedAt'> {
  const freshCurrent = fw !== undefined && isPublicFreshCurrent(fw, chain, now);
  return {
    fresh: freshCurrent ? fw.value : null, rawFresh: fw?.value ?? null,
    freshCurrent, freshUpdatedAt: fw?.t ?? null,
  };
}


function toPublicToken(
  signal: TokenSignal,
  states: PublicExportStates,
  now: number,
  descriptions?: ReadonlyMap<string, TokenDescription>,
): PublicToken {
  const state = states.get(stateKey(signal));
  const freshness = signal.dataUpdatedAt;
  const series = exportFwSeries(signal, now);
  const fw = signalFresh(signal, state, series, now);
  const desc = descriptions ? descriptions.get(stateKey(signal)) : getTokenDescription(signal.ca, signal.chain);
  return {
    id: signal.id, ca: signal.ca, chain: signal.chain, symbol: signal.symbol ?? null, tier: signal.tier,
    iconUrl: signal.iconUrl ?? iconPath(signal.chain, signal.ca),
    xHandle: signal.xHandle ?? null,
    description: desc ? {
      summary: desc.summary,
      details: desc.details,
      ...(desc.updated_at ? { updated_at: desc.updated_at } : {}),
    } : null,
    market: {
      price: state?.price ?? null, marketCap: signal.marketCap ?? null,
      holders: state?.holders || state?.nansen_holders || null,
      volume24h: state?.volume24h ?? null, volume1h: state?.vol_1h ?? null,
      buyVol24h: signal.buyVol24h ?? null, sellVol24h: signal.sellVol24h ?? null,
      dataUpdatedAt: {
        marketCap: freshness?.marketCap ?? null, volume24h: freshness?.volume24h ?? null,
        holders: freshness?.holders ?? null, fresh: fw?.t ?? null,
        symbol: freshness?.symbol ?? null, icon: freshness?.icon ?? null,
      },
    },
    metrics: {
      score: signal.nansen.score, pass: { ...signal.nansen.pass },
      ...freshFields(fw, signal.chain, now),
      t100: signal.nansen.t100 ? { pct: signal.nansen.t100.pct, multiple: signal.nansen.t100.multiple ?? null } : null,
      lf: signal.nansen.lf ?? null,
      ...(signal.nansen.lfDetails ? { lfDetails: signal.nansen.lfDetails } : {}),
      trackedHolding: state?.supply != null && state.supply > 0 ? signal.trackedHolding : null,
      trackedInflow: signal.trackedInflow,
      ...(signal.trackedInflowEstimated ? { trackedInflowEstimated: true } : {}),
      trackedActivityAt: signal.trackedActivityAt,
    },
    balanceRange: signal.balanceRange
      ? {
        d1: signal.balanceRange.d1 ?? null,
        d7: signal.balanceRange.d7 ?? null,
        d30: signal.balanceRange.d30 ?? null,
      }
      : null,
    history: {
      marketCap: points(state?.market_cap_history_json ?? undefined), holders: points(state?.holders_history_json ?? undefined),
      fresh: mergeFreshHistory(state, series, fw, now), t100: t100Points(state?.t100_history_json ?? undefined),
    },
  };
}

export function exportSnapshot(now = Date.now(), signals?: readonly TokenSignal[]): PublicSnapshot {
  const selected = signals ?? assemblePublicSignals(now);
  const states = allTokenStates();
  const eligible = completeSignals(selected, states, now);
  const descriptions = allTokenDescriptions();
  return { generatedAt: now, tokens: eligible.map((signal) => toPublicToken(signal, states, now, descriptions)) };
}

function completeSignals(
  signals: readonly TokenSignal[],
  states: ReadonlyMap<string, TokenStateRow>,
  now: number,
): TokenSignal[] {
  return signals.filter((signal) => isCompleteSignal(signal, states.get(stateKey(signal)), now));
}

function isCompleteSignal(signal: TokenSignal, state: TokenStateRow | undefined, now: number): boolean {
  if (!state?.symbol?.trim() || state.supply == null || state.price == null || state.price > 5
    || state.t100_multiple == null || state.genesis_bal == null) return false;
  const fw = signalFresh(signal, state, exportFwSeries(signal, now), now);
  return fw !== undefined && isPublicFreshCurrent(fw, signal.chain, now);
}

export function exportToken(chain: Chain, ca: string, now = Date.now(), signals?: readonly TokenSignal[]): PublicToken | undefined {
  const selected = signals ?? assemblePublicSignals(now);
  const found = selected.find((item) => item.chain === chain && item.ca === ca);
  if (!found) return undefined;
  const state = getTokenState(ca, chain);
  if (!isCompleteSignal(found, state, now)) return undefined;
  const description = getTokenDescription(ca, chain);
  const descriptions = description ? new Map([[stateKey(found), description]]) : undefined;
  return toPublicToken(found, new Map(state ? [[stateKey(found), state]] : []), now, descriptions);
}

/** Point projection for a selected CA; missing score inputs remain null in the DTO. */
export function exportTrackedToken(chain: Chain, ca: string, now = Date.now(), signals?: readonly TokenSignal[]): PublicToken | undefined {
  const selected = signals ?? assemblePublicSignals(now);
  const found = selected.find((item) => item.chain === chain && item.ca === ca);
  if (!found) return undefined;
  const state = getTokenState(ca, chain);
  if (state?.price != null && state.price > 5) return undefined;
  const description = getTokenDescription(ca, chain);
  const descriptions = description ? new Map([[stateKey(found), description]]) : undefined;
  return toPublicToken(found, new Map(state ? [[stateKey(found), state]] : []), now, descriptions);
}

/** FOMO point projection for a selected CA; list exports remain complete-only. */
export function exportTrackedFomoToken(chain: Chain, ca: string, now = Date.now(), signals?: readonly TokenSignal[]): PublicFomoToken | undefined {
  const selected = signals ?? assemblePublicSignals(now);
  const token = exportTrackedToken(chain, ca, now, selected);
  const found = selected.find((item) => item.chain === chain && item.ca === ca);
  return token && found ? { ...token, fomoUsers: found.fomoUsers } : undefined;
}


function toPublicFomoToken(
  signal: TokenSignal,
  states: PublicExportStates,
  now: number,
  descriptions?: ReadonlyMap<string, TokenDescription>,
): PublicFomoToken {
  return { ...toPublicToken(signal, states, now, descriptions), fomoUsers: signal.fomoUsers };
}

/** FOMO-instance token table: same token payload as `exportSnapshot`, plus
 *  each token's FOMO watch-list rows (the dashboard's main table). */
export function exportFomoTokens(now = Date.now(), signals?: readonly TokenSignal[]): { generatedAt: number; tokens: PublicFomoToken[] } {
  const selected = signals ?? assemblePublicSignals(now);
  const states = allTokenStates();
  const eligible = completeSignals(selected, states, now);
  const descriptions = allTokenDescriptions();
  return { generatedAt: now, tokens: eligible.map((signal) => toPublicFomoToken(signal, states, now, descriptions)) };
}

/** Build both complete list projections from one shared signal/state read. */
export function exportTrackedTokenSnapshots(now = Date.now(), signals?: readonly TokenSignal[]): {
  tokens: PublicToken[];
  fomoTokens: PublicFomoToken[];
} {
  const selected = signals ?? assemblePublicSignals(now);
  const states = allTokenStates();
  const descriptions = allTokenDescriptions();
  const complete = completeSignals(selected, states, now);
  const tokens = complete.map((signal) => toPublicToken(signal, states, now, descriptions));
  const fomoTokens = complete.map((signal, index) => ({ ...tokens[index]!, fomoUsers: signal.fomoUsers }));
  return { tokens, fomoTokens };
}

export function exportFomoToken(chain: Chain, ca: string, now = Date.now(), signals?: readonly TokenSignal[]): PublicFomoToken | undefined {
  const selected = signals ?? assemblePublicSignals(now);
  const found = selected.find((item) => item.chain === chain && item.ca === ca);
  if (!found) return undefined;
  const state = getTokenState(ca, chain);
  if (!isCompleteSignal(found, state, now)) return undefined;
  const description = getTokenDescription(ca, chain);
  const descriptions = description ? new Map([[stateKey(found), description]]) : undefined;
  return toPublicFomoToken(found, new Map(state ? [[stateKey(found), state]] : []), now, descriptions);
}

export function exportTokenDetail(chain: Chain, ca: string, metrics: PublicToken['metrics']): PublicTokenDetail | undefined {
  const detail = buildTokenDetail(ca, chain);
  if (!detail) return undefined;
  const { fresh, rawFresh, freshCurrent, freshUpdatedAt } = metrics;
  const desc = getTokenDescription(ca, chain);
  return {
    ca: detail.ca, chain: detail.chain, price: detail.price, supply: detail.supply, holders: detail.holders,
    fresh, rawFresh, freshCurrent, freshUpdatedAt,
    lf: metrics.lf,
    ...(metrics.lfDetails ? { lfDetails: metrics.lfDetails } : {}),
    top100SupplyPct: detail.top100SupplyPct ?? null,
    medianHolderAmount: detail.medianHolderAmount ?? null,
    medianHolderUsd: detail.medianHolderUsd ?? null,
    description: desc ? {
      summary: desc.summary,
      details: desc.details,
      ...(desc.updated_at ? { updated_at: desc.updated_at } : {}),
    } : null,
    top100: detail.top100.map((row) => ({
      address: row.address, percentOwnership: row.percentOwnership, balance: row.balance,
      balanceUsd: row.balanceUsd, addrType: row.addrType, isNew: row.isNew,
      chg24h: row.chg24h ?? null, name: row.name ?? null,
    })),
    snapshotAt: detail.snapshotAt ?? null,
  };
}

export async function exportBalanceSeries(
  chain: Chain,
  ca: string,
  window: 'day' | 'week' | 'month',
  options: { allowRefresh?: boolean } = {},
): Promise<PublicBalanceSeries> {
  const series = await balanceSeries(ca, chain, window, options);
  const points: PublicBalancePoint[] = [];
  for (const point of series.points) {
    const t = typeof point.t === 'number' ? point.t : Date.parse(String(point.t));
    if (!Number.isFinite(t)) continue;
    points.push({
      t,
      total: point.total,
      totalUsd: point.totalUsd ?? null,
      holders: point.holders ?? null,
      inflow: point.inflow ?? null,
    });
  }
  return { source: series.source, points, cachedAt: series.cachedAt ?? null };
}

export function exportWallets(): PublicWallet[] {
  return listWallets().map((wallet) => ({
    id: wallet.id, address: wallet.address, chain: wallet.chain, name: wallet.name,
    tags: parseTags(wallet.tags), clan: wallet.clan,
  }));
}

function parseTags(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) && parsed.every((item) => typeof item === 'string') ? parsed : [];
}

export function exportTrades(walletId: string, afterId: number, limit: number, from: number, to: number): { data: PublicTrade[]; nextId: number | null } {
  const rows = getDb().prepare(`SELECT id, wallet_id, ca, chain, ts, side, amount_usd, price, valuation_source, price_at, tx FROM wallet_trades
    WHERE wallet_id = ? AND source = 'watch' AND id > ? AND ts >= ? AND ts < ?
    ORDER BY id LIMIT ?`).all(walletId, afterId, from, to, limit + 1) as Array<{
      id: number; wallet_id: string; ca: string; chain: Chain; ts: number; side: 'buy' | 'sell';
      amount_usd: number | null; price: number | null; valuation_source: 'route' | 'cache' | 'estimated' | null;
      price_at: number | null; tx: string | null;
    }>;
  const page = rows.slice(0, limit);
  const data = page.map((r) => ({
    id: r.id, walletId: r.wallet_id, ca: r.ca, chain: r.chain, ts: r.ts, side: r.side,
    amountUsd: r.amount_usd != null && r.amount_usd > 0 ? r.amount_usd : null,
    price: r.price != null && r.price > 0 ? r.price : null,
    valuationSource: r.valuation_source, priceAt: r.price_at, tx: r.tx,
  }));
  return { data, nextId: rows.length > limit ? data.at(-1)?.id ?? null : null };
}

export function exportActivity(chain: Chain, ca: string, from: number, to: number): PublicActivity {
  const row = getDb().prepare(`SELECT COUNT(*) AS trades,
    SUM(CASE WHEN side = 'buy' THEN 1 ELSE 0 END) AS buys,
    SUM(CASE WHEN side = 'sell' THEN 1 ELSE 0 END) AS sells,
    SUM(CASE WHEN side = 'buy' THEN amount_usd END) AS buy_usd,
    SUM(CASE WHEN side = 'sell' THEN amount_usd END) AS sell_usd,
    SUM(CASE WHEN side = 'buy' AND (amount_usd IS NULL OR amount_usd <= 0) THEN 1 ELSE 0 END) AS unpriced_buys,
    SUM(CASE WHEN side = 'sell' AND (amount_usd IS NULL OR amount_usd <= 0) THEN 1 ELSE 0 END) AS unpriced_sells,
    SUM(CASE WHEN valuation_source = 'estimated' THEN 1 ELSE 0 END) AS estimates
    FROM wallet_trades WHERE ca = ? AND chain = ? AND source = 'watch' AND ts >= ? AND ts < ?`)
    .get(ca, chain, from, to) as {
      trades: number; buys: number | null; sells: number | null;
      buy_usd: number | null; sell_usd: number | null; unpriced_buys: number; unpriced_sells: number; estimates: number | null;
    };
  const buyUsd = row.unpriced_buys > 0 ? null : row.buy_usd ?? 0;
  const sellUsd = row.unpriced_sells > 0 ? null : row.sell_usd ?? 0;
  return {
    chain, ca, from, to, buys: row.buys ?? 0, sells: row.sells ?? 0,
    buyUsd, sellUsd, netInflowUsd: buyUsd === null || sellUsd === null ? null : buyUsd - sellUsd,
    ...(row.estimates != null && row.estimates > 0 ? { estimated: true } : {}),
  };
}

export function exportFomoUsers(): PublicFomoUser[] {
  return listFomoUsers().map((user) => ({
    id: user.id, handle: user.handle, name: user.name, tags: parseTags(user.tags),
    clan: user.clan ?? null, userId: user.user_id ?? null,
    walletSolana: user.wallet_solana ?? null, walletEvm: user.wallet_evm ?? null,
    source: user.source,
  }));
}

/** Per-token FOMO watch-list stats — the same aggregation the dashboard's FOMO
 *  table renders (24h buy/sell flow plus the measured holding). */
export function exportFomoTokenStats(chain: Chain, ca: string, now = Date.now()): PublicFomoUserStat[] {
  return fomoUserStats(ca, chain, now);
}

export function exportFomoTrades(userId: string, afterId: number, limit: number, from: number, to: number): { data: PublicFomoTrade[]; nextId: number | null } {
  const rows = listFomoTradesForUser(userId, afterId, limit, from, to);
  const page = rows.slice(0, limit);
  return {
    data: page.map((row) => ({
      id: row.id, userId: row.fomo_user_id, handle: row.handle, eventId: row.event_id,
      ca: row.ca, chain: row.chain, side: row.type, usdValue: row.usd_value,
      tradeUsd: row.trade_usd, price: row.price, token: row.token, ts: row.ts, source: row.source,
    })),
    nextId: rows.length > limit ? page.at(-1)?.id ?? null : null,
  };
}

/** Stored positions plus every balance measurement for the user. A user can
 *  have a measured holding without a position row (a buy whose alert never
 *  arrived), so those CAs appear with null position fields and fetchedAt 0.
 *  `freshness` reports when the upstream balance/position refresh last ran. */
export function exportFomoPositions(userId: string): PublicFomoPositionsPage {
  const positions = listFomoPositionsForUser(userId);
  const holdingsByCa = new Map<string, { ca: string; chain: Chain; holdings: PublicFomoHolding[] }>();
  for (const row of listFomoHoldingsForUser(userId)) {
    const key = `${row.chain}:${row.ca}`;
    const entry = holdingsByCa.get(key) ?? { ca: row.ca, chain: row.chain, holdings: [] };
    entry.holdings.push({
      source: row.source, amount: row.amount, pct: row.pct, capturedAt: row.captured_at,
      ...(row.wallet !== null ? { wallet: row.wallet } : {}),
    });
    holdingsByCa.set(key, entry);
  }
  const out: PublicFomoPosition[] = positions.map((row) => ({
    ca: row.ca, chain: row.chain, tradeId: row.trade_id, status: row.status, amount: row.amount,
    costBasisUsd: row.cost_basis_usd, avgEntryPrice: row.avg_entry_price, priceUsd: row.price_usd,
    realizedPnlUsd: row.realized_pnl_usd, unrealizedPnlUsd: row.unrealized_pnl_usd,
    fetchedAt: row.fetched_at, holdings: holdingsByCa.get(`${row.chain}:${row.ca}`)?.holdings ?? [],
  }));
  const positioned = new Set(positions.map((row) => `${row.chain}:${row.ca}`));
  for (const [key, entry] of holdingsByCa) {
    if (positioned.has(key)) continue;
    out.push({
      ca: entry.ca, chain: entry.chain, tradeId: null, status: null, amount: null,
      costBasisUsd: null, avgEntryPrice: null, priceUsd: null, realizedPnlUsd: null,
      unrealizedPnlUsd: null, fetchedAt: 0, holdings: entry.holdings,
    });
  }
  return { data: out.sort((a, b) => a.chain.localeCompare(b.chain) || a.ca.localeCompare(b.ca)), freshness: exportFomoFreshness(userId) };
}

/** Refresh metadata for a FOMO user: when balances/positions were last read and
 *  whether the upstream returned a complete, untruncated balance list. */
export function exportFomoFreshness(userId: string): PublicFomoFreshness {
  const balance = getFomoApiBalanceSnapshot(userId);
  const position = getFomoPositionSnapshot(userId);
  return {
    balances: balance === undefined ? null : {
      checkedAt: balance.checked_at, capturedAt: balance.captured_at,
      complete: balance.complete === 1, truncated: balance.truncated === 1, available: balance.available === 1,
    },
    positions: position === undefined ? null : { checkedAt: position.checked_at },
  };
}

export function exportAlerts(
  afterId: number,
  limit: number,
  originFilter: 'main' | 'fomo' = 'main',
): { data: PublicAlert[]; nextId: number; oldestAvailableId: number | null; gap: boolean } {
  const db = getDb();
  const origins: readonly AlertOrigin[] = originFilter === 'fomo' ? ['fomo'] : ['market', 'wallet'];
  const oldest = db.prepare(
    `SELECT MIN(id) AS id FROM alert_metric_observations WHERE origin IN (${origins.map(() => '?').join(',')})`,
  ).get(...origins) as { id: number | null };
  const items = getAlertMetricObservations(afterId, limit + 1, origins);
  const page = items.slice(0, limit).map((item) => {
    const state = getTokenState(item.ca, item.chain);
    return {
      id: item.id, ca: item.ca, chain: item.chain, metric: item.metric, value: item.value, responseAt: item.responseAt,
      snapshot: {
        capturedAt: item.snapshot.capturedAt, symbol: item.snapshot.symbol, marketCap: item.snapshot.marketCap,
        marketCapAt: item.snapshot.marketCapAt, freshPct: item.snapshot.freshPct,
        t100Multiple: item.snapshot.t100Multiple, lf: item.snapshot.lf,
        ...(item.snapshot.t100HistoryWarning ? { t100HistoryWarning: item.snapshot.t100HistoryWarning } : {}),
        trackedHoldingPct: item.snapshot.trackedHoldingPct ?? null,
        iconUrl: iconPath(item.chain, item.ca),
        xHandle: state?.x_handle != null && state.x_handle !== '' ? state.x_handle : null,
      },
    };
  });
  return {
    data: page, nextId: page.at(-1)?.id ?? afterId, oldestAvailableId: oldest.id,
    gap: afterId > 0 && oldest.id !== null && afterId < oldest.id - 1,
  };
}
