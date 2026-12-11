// CA detail assembly — the 5 Nansen distribution metrics + top-100 table.
// All values come from data already in SQLite (holder_snapshots + token_state);
// no upstream calls. The only live call (balance chart) lives in crawl.ts.

import { config } from './config.js';
import { getDb, getMetricPollCache, getTokenState, latestSnapshot, type SnapshotRow } from './db.js';
import type { Chain } from './shared/chain.js';
import type { HolderRow } from './providers/provider.js';
import { GMGN_FW_CACHE_KIND, readCachedGmgnFw, readDashboardSolanaFw, selectDashboardFw, type GmgnFw } from './gmgn-fw.js';
import { getPreferredEvmFw } from './evm-fw-policy.js';
import { SOLANA_FW_CACHE_KIND, solanaFwForDisplay } from './solana-fw.js';

export interface Top100Row {
  address: string;
  /** % of supply, 0-100. */
  percentOwnership: number;
  /** Token units; null when supply is unavailable. */
  balance: number | null;
  /** USD value; null when the source did not provide one. */
  balanceUsd: number | null;
  addrType: number;
  isNew: boolean;
  chg24h?: number;
  /** Nansen label (entity/name) when present. */
  name?: string;
}

export interface TokenDetail {
  ca: string;
  chain: Chain;
  price: number | null;
  supply: number | null;
  holders: number | null;
  /** Supply fraction held by fresh wallets (nansen_fresh_pct / legacy fresh_rate), 0-100. */
  freshSupplyPct?: number;
  gmgnFreshPct?: number;
  gmgnFreshSupplyGapPct?: number;
  gmgnFreshAgeUpperPct?: number;
  gmgnFreshAgeLowerPct?: number;
  gmgnFreshAssumed30dSupplyPct?: number;
  gmgnFreshUnresolvedSupplyPct?: number;
  gmgnFreshCurrent?: boolean;
  gmgnFreshUpdatedAt?: number;
  /** Nansen gini top-100 SUPPLY share (falls back to Σ snapshot rows' %). */
  top100SupplyPct?: number;
  /** Median token amount across all top-100 holders (incl. exchange-classified). */
  medianHolderAmount?: number;
  /** Nansen gini median holder balance, USD — the app's "Median Holder" card. */
  medianHolderUsd?: number;
  top100: Top100Row[];
  snapshotAt?: number;
}

function parseHolders(json: string): HolderRow[] {
  return JSON.parse(json) as HolderRow[];
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : ((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export function buildTokenDetail(ca: string, chain: Chain, fwSource: 'nansen' | 'gmgn' = 'nansen'): TokenDetail | null {
  const st = getTokenState(ca, chain);
  if (!st) return null;
  const snap: SnapshotRow | undefined = latestSnapshot(ca, chain);
  const rows: HolderRow[] = snap ? parseHolders(snap.holders_json) : [];
  const supply = st.supply;

  const top100: Top100Row[] = rows.map((r) => ({
    address: r.address,
    percentOwnership: r.amountPct * 100,
    balance: supply == null ? null : r.amountPct * supply,
    balanceUsd: r.usdValue ?? null,
    addrType: r.addrType,
    isNew: r.isNew,
    ...(r.chg24h !== undefined ? { chg24h: r.chg24h } : {}),
    ...(r.name !== undefined ? { name: r.name } : {}),
  }));

  const top100SupplyPct = st.nansen_t100_pct ?? (rows.length ? rows.reduce((a, r) => a + r.amountPct, 0) * 100 : undefined);
  const medianHolderAmount =
    supply != null && supply > 0 ? median(rows.map((r) => r.amountPct * supply)) : undefined;
  // fresh_supply % read order: nansen_fresh_pct (token sweep, authoritative) →
  // legacy fresh_rate → fresh_count derivation (mock mode only since the cutover).
  const freshSupplyPct =
    st.nansen_fresh_pct != null
      ? st.nansen_fresh_pct
      : st.fresh_rate != null
        ? st.fresh_rate * 100
        : st.fresh_count != null && (st.holders ?? 0) > 0
          ? (st.fresh_count / (st.holders as number)) * 100
          : undefined;
  const now = Date.now();
  let gmgnFw: GmgnFw | undefined;
  if (fwSource === 'gmgn') {
    if (chain === 'sol' && config.solanaFwMode === 'prefer') {
      gmgnFw = solanaFwForDisplay(readCachedGmgnFw(getMetricPollCache(ca, chain, SOLANA_FW_CACHE_KIND), now, readDashboardSolanaFw), now);
    } else {
      gmgnFw = getPreferredEvmFw(ca, chain, now);
    }
    if (!gmgnFw?.current) {
      gmgnFw = selectDashboardFw(gmgnFw, readCachedGmgnFw(getMetricPollCache(ca, chain, GMGN_FW_CACHE_KIND), now));
    }
  }

  return {
    ca,
    chain,
    price: st.price,
    supply,
    holders: st.nansen_holders ?? st.holders,
    ...(fwSource === 'nansen' ? { freshSupplyPct } : gmgnFw ? {
      gmgnFreshPct: gmgnFw.pct,
      ...(gmgnFw.supplyGapPct === undefined ? {} : { gmgnFreshSupplyGapPct: gmgnFw.supplyGapPct }),
      ...(gmgnFw.ageUpperPct === undefined ? {} : { gmgnFreshAgeUpperPct: gmgnFw.ageUpperPct,
        gmgnFreshUnresolvedSupplyPct: gmgnFw.unresolvedSupplyPct }),
      ...(gmgnFw.ageLowerPct === undefined ? {} : { gmgnFreshAgeLowerPct: gmgnFw.ageLowerPct,
        gmgnFreshAssumed30dSupplyPct: gmgnFw.assumed30dSupplyPct }),
      gmgnFreshCurrent: gmgnFw.current,
      gmgnFreshUpdatedAt: gmgnFw.updatedAt,
    } : {}),
    top100SupplyPct,
    medianHolderAmount,
    medianHolderUsd: st.nansen_median_usd ?? undefined,
    top100,
    snapshotAt: snap?.taken_at,
  };
}

/** Own-snapshot fallback series: Σ top-100 balance per snapshot (tokens + USD). */
export function snapshotSeries(ca: string, chain: Chain, sinceMs: number): { t: number; total: number; totalUsd?: number }[] {
  const supply = getTokenState(ca, chain)?.supply;
  if (supply == null) return [];
  return (
    getDb()
      .prepare('SELECT taken_at, holders_json FROM holder_snapshots WHERE ca = ? AND chain = ? AND taken_at >= ? ORDER BY taken_at ASC')
      .all(ca, chain, sinceMs) as { taken_at: number; holders_json: string }[]
  ).map((row) => {
    const rows = parseHolders(row.holders_json);
    const usdValues = rows.map((holder) => holder.usdValue);
    return {
      t: row.taken_at,
      total: rows.reduce((a, holder) => a + holder.amountPct, 0) * supply,
      ...(usdValues.every((value) => value != null)
        ? { totalUsd: usdValues.reduce<number>((total, value) => total + (value ?? 0), 0) }
        : {}),
    };
  });
}
