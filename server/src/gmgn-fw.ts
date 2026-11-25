import { config } from './config.js';
import { getMetricPollCache, saveMetricPollResponse, type MetricPollCacheRow } from './db.js';
import type { Chain } from './shared/chain.js';

export const GMGN_FW_CACHE_KIND = 'gmgnFw';
const MAX_POINTS = 336; // One week at the 30-minute market query floor.

type Point = { t: number; value: number };
export interface GmgnFw {
  pct: number;
  updatedAt: number;
  current: boolean;
  history: Point[];
}

export function isGmgnFwCurrent(updatedAt: number, now: number): boolean {
  return updatedAt <= now && now - updatedAt < config.pollSetupMs;
}

export function readGmgnFw(payload: { history?: unknown }, responseAt: number, now: number): GmgnFw | undefined {
  const history = payload.history;
  if (!Array.isArray(history)) return undefined;
  const latest = history.at(-1);
  if (latest?.t !== responseAt || !Number.isFinite(latest.value) || latest.value < 0 || latest.value > 100) return undefined;
  return { pct: latest.value, updatedAt: responseAt, current: isGmgnFwCurrent(responseAt, now), history };
}

export function readCachedGmgnFw(row: MetricPollCacheRow | undefined, now: number): GmgnFw | undefined {
  if (row?.response_at == null || row.response_json == null) return undefined;
  try {
    const payload = JSON.parse(row.response_json) as { history?: unknown } | null;
    return payload ? readGmgnFw(payload, row.response_at, now) : undefined;
  } catch {
    return undefined;
  }
}

/** Called only for new token/info responses; absent FW does not replace the previous sample. */
export function cacheGmgnFw(ca: string, chain: Chain, responseAt: number, pct: number | undefined): void {
  if (pct === undefined || !Number.isFinite(pct) || pct < 0 || pct > 100) return;
  const previous = getMetricPollCache(ca, chain, GMGN_FW_CACHE_KIND);
  if (previous?.response_at != null && previous.response_at >= responseAt) return;
  const history = readCachedGmgnFw(previous, responseAt)?.history.slice(1 - MAX_POINTS) ?? [];
  history.push({ t: responseAt, value: pct });
  saveMetricPollResponse(ca, chain, GMGN_FW_CACHE_KIND, responseAt, responseAt, { history }, pct);
}
