import { config } from './config.js';
import { getMetricPollCache, saveMetricPollResponse, type MetricPollCacheRow } from './db.js';
import type { Chain } from './shared/chain.js';

export const GMGN_FW_CACHE_KIND = 'gmgnFw';
const MAX_POINTS = 336; // One week at the 30-minute market query floor.

interface EstimateFields { supplyGapPct?: number; ageUpperPct?: number; unresolvedSupplyPct?: number; ageLowerPct?: number; assumed30dSupplyPct?: number }
type Point = { t: number; value: number } & EstimateFields;
type FwPayload = { history?: unknown; estimatedHistory?: unknown; pct?: unknown } & Partial<Record<keyof EstimateFields, unknown>>;
export interface GmgnFw extends EstimateFields {
  pct: number;
  updatedAt: number;
  current: boolean;
  history: Point[];
}

/** Current computed FW wins. While overdue, show it only over a missing or older fallback. */
export function selectDashboardFw(computed: GmgnFw | undefined, gmgn: GmgnFw | undefined, nansenAt?: number): GmgnFw | undefined {
  if (!computed || computed.current) return computed ?? gmgn;
  if (gmgn?.current || (gmgn?.updatedAt ?? nansenAt ?? 0) > computed.updatedAt) return gmgn;
  return computed;
}

export function isGmgnFwCurrent(updatedAt: number, now: number): boolean {
  return updatedAt <= now && now - updatedAt < config.pollSetupMs;
}

/** No public or legacy consumer can interpret an estimate marker. */
export function readGmgnFw(payload: FwPayload, responseAt: number, now: number): GmgnFw | undefined {
  return readFwSeries(payload, responseAt, now, false);
}

/** Legacy native partials have no explicit upper bound; never expose them as exact. */
export function hasIncompleteFwCoverage(kind: string, payload: { unresolvedSupplyPct?: unknown; ageUpperPct?: unknown }): boolean {
  return kind === 'solanaFw' && payload.ageUpperPct === undefined && payload.unresolvedSupplyPct !== undefined && payload.unresolvedSupplyPct !== 0;
}

function isFwPoint(point: unknown): point is Point {
  if (point === null || typeof point !== 'object' || !('t' in point) || !('value' in point)) return false;
  return typeof point.t === 'number' && Number.isSafeInteger(point.t) && point.t > 0 &&
    typeof point.value === 'number' && Number.isFinite(point.value) && point.value >= 0 && point.value <= 100;
}

function isExactPoint(p: unknown): p is Point {
  return isFwPoint(p) && p.supplyGapPct === undefined && p.ageUpperPct === undefined &&
    p.ageLowerPct === undefined && p.assumed30dSupplyPct === undefined &&
    (p.unresolvedSupplyPct === undefined || p.unresolvedSupplyPct === 0);
}

function isEstimatedPoint(p: unknown): p is Point {
  if (!isFwPoint(p)) return false;
  const { supplyGapPct: gap, ageUpperPct: upper, unresolvedSupplyPct: unknownPct, ageLowerPct, assumed30dSupplyPct: assumed } = p;
  if (gap !== undefined && (typeof gap !== 'number' || !Number.isFinite(gap) || gap === 0 || Math.abs(gap) > 2)) return false;
  if (upper === undefined && unknownPct === undefined) return gap !== undefined && ageLowerPct === undefined && assumed === undefined;
  if (typeof upper !== 'number' || !Number.isFinite(upper) || upper < p.value || upper > 100 ||
      typeof unknownPct !== 'number' || !Number.isFinite(unknownPct) || unknownPct <= 0) return false;
  const coverage = 1 - (gap ?? 0) / 100;
  if (assumed === undefined && ageLowerPct === undefined) {
    return unknownPct <= 0.01 && Math.abs(upper - p.value - unknownPct / coverage) <= 1e-10;
  }
  if (typeof ageLowerPct !== 'number' || !Number.isFinite(ageLowerPct) || ageLowerPct < 0 || ageLowerPct > p.value ||
      typeof assumed !== 'number' || !Number.isFinite(assumed) || assumed <= 0 || assumed > unknownPct || unknownPct - assumed > 0.01 + 1e-10) return false;
  // A historical cutoff may exclude 30D. Validate either policy without reclassifying the saved reading.
  return Math.abs(upper - ageLowerPct - unknownPct / coverage) <= 1e-10 &&
    (p.value === ageLowerPct || Math.abs(p.value - ageLowerPct - assumed / coverage) <= 1e-10);
}

/** Only authenticated dashboard readers combine estimates with the exact-only legacy series. */
export function readDashboardSolanaFw(payload: FwPayload, responseAt: number, now: number): GmgnFw | undefined {
  return readFwSeries(payload, responseAt, now, true);
}

function readFwSeries(payload: FwPayload, responseAt: number, now: number, includeEstimates: boolean): GmgnFw | undefined {
  const { history: exact, estimatedHistory: estimates } = payload;
  if (!Array.isArray(exact) || (estimates !== undefined && !Array.isArray(estimates)) ||
      exact.length + (estimates?.length ?? 0) > MAX_POINTS || !exact.every(isExactPoint) ||
      (estimates && !estimates.every(isEstimatedPoint))) return undefined;
  const history: Point[] = estimates?.length ? [...exact, ...estimates].sort((a, b) => a.t - b.t) : exact;
  const latest = history.at(-1);
  if (!latest || latest.t !== responseAt || history.some((p, i) => i > 0 && p.t <= history[i - 1].t)) return undefined;
  const { value: pct, supplyGapPct, ageUpperPct, unresolvedSupplyPct, ageLowerPct, assumed30dSupplyPct } = latest;
  if (payload.ageLowerPct !== ageLowerPct || payload.assumed30dSupplyPct !== assumed30dSupplyPct) return undefined;
  if (!includeEstimates && (ageUpperPct !== undefined || supplyGapPct !== undefined)) return undefined;
  if (ageUpperPct !== undefined) {
    if (payload.pct !== pct || payload.ageUpperPct !== ageUpperPct || payload.unresolvedSupplyPct !== unresolvedSupplyPct ||
        payload.supplyGapPct !== supplyGapPct) return undefined;
  } else if (payload.ageUpperPct !== undefined || (payload.unresolvedSupplyPct !== undefined && payload.unresolvedSupplyPct !== 0) ||
      (payload.supplyGapPct !== undefined && payload.supplyGapPct !== supplyGapPct)) return undefined;
  return { pct, updatedAt: responseAt, current: isGmgnFwCurrent(responseAt, now), history: includeEstimates ? history : exact,
    ...(supplyGapPct === undefined ? {} : { supplyGapPct }),
    ...(ageLowerPct === undefined ? {} : { ageLowerPct, assumed30dSupplyPct }),
    ...(ageUpperPct === undefined ? {} : { ageUpperPct, unresolvedSupplyPct }) };
}

export function readCachedGmgnFw(row: MetricPollCacheRow | undefined, now: number, readFw = readGmgnFw): GmgnFw | undefined {
  if (row?.response_at == null || row.response_json == null) return undefined;
  try {
    const payload = JSON.parse(row.response_json) as FwPayload | null;
    if (!payload || hasIncompleteFwCoverage(row.kind, payload)) return undefined;
    return readFw(payload, row.response_at, now);
  } catch {
    return undefined;
  }
}

/** Called only for new token/info responses; absent FW does not replace the previous sample. */
export function cacheGmgnFw(ca: string, chain: Chain, responseAt: number, pct: number | undefined): void {
  if (pct === undefined || !Number.isFinite(pct) || pct < 0 || pct > 100) return;
  const solanaPrefer = chain === 'sol' && config.solanaFwMode === 'prefer';
  if (solanaPrefer) {
    const solana = getMetricPollCache(ca, chain, 'solanaFw');
    if (solana?.response_at != null && solana.response_at <= responseAt && responseAt - solana.response_at < config.solanaFwIntervalMs) {
      return;
    }
  }
  const previous = getMetricPollCache(ca, chain, GMGN_FW_CACHE_KIND);
  if (previous?.response_at != null && previous.response_at >= responseAt) return;
  const history = readCachedGmgnFw(previous, responseAt)?.history.slice(1 - MAX_POINTS) ?? [];
  history.push({ t: responseAt, value: pct });
  saveMetricPollResponse(
    ca, chain, GMGN_FW_CACHE_KIND, responseAt, responseAt, { history },
    solanaPrefer ? undefined : { source: 'gmgn', pct },
  );
}
