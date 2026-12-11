import { config } from './config.js';
import { getMetricPollCache, type MetricPollCacheRow } from './db.js';
import type { GmgnFw } from './gmgn-fw.js';
import type { Chain } from './shared/chain.js';

export const EVM_FW_CACHE_KIND = 'evmFw';
type PreferredEvmFw = GmgnFw & { source: typeof EVM_FW_CACHE_KIND };
export type PublishedFwPoint = { t: number; value: number; publishable: true };

export function isPreferredEvmFwCurrent(chain: Chain, at: number, now: number): boolean {
  return chain !== 'sol' && config.evmFwMode === 'prefer' && Number.isSafeInteger(at) && at > 0
    && at <= now && now - at < config.evmFwIntervalMs;
}

export function isPublishedPoint(point: unknown): point is PublishedFwPoint {
  return typeof point === 'object' && point !== null && 'publishable' in point && point.publishable === true
    && 't' in point && typeof point.t === 'number' && Number.isSafeInteger(point.t) && point.t > 0
    && 'value' in point && typeof point.value === 'number' && Number.isFinite(point.value) && point.value >= 0 && point.value <= 100;
}

/** A partial scan may retain older published history; it cannot promote that history to a current reading. */
export function readPreferredEvmFw(row: MetricPollCacheRow | undefined, now: number): PreferredEvmFw | undefined {
  if (row?.kind !== EVM_FW_CACHE_KIND || row.response_at == null || row.response_json == null
    || !isPreferredEvmFwCurrent(row.chain, row.response_at, now)) return undefined;
  const responseAt = row.response_at;
  let payload: unknown;
  try { payload = JSON.parse(row.response_json); } catch { return undefined; }
  if (typeof payload !== 'object' || payload === null || !('publishable' in payload) || payload.publishable !== true
    || !('pct' in payload) || !('history' in payload) || !Array.isArray(payload.history)) return undefined;
  const latest: unknown = payload.history.at(-1);
  if (!isPublishedPoint(latest) || latest.t !== responseAt || latest.value !== payload.pct) return undefined;

  const history: GmgnFw['history'] = [];
  for (let i = 0; i < payload.history.length - 1; i++) {
    const point: unknown = payload.history[i];
    if (isPublishedPoint(point) && point.t < responseAt && point.t > (history.at(-1)?.t ?? 0)) {
      history.push({ t: point.t, value: point.value });
    }
  }
  history.push({ t: responseAt, value: latest.value });
  return { source: EVM_FW_CACHE_KIND, pct: latest.value, updatedAt: responseAt, current: true, history };
}

export function getPreferredEvmFw(ca: string, chain: Chain, now: number): PreferredEvmFw | undefined {
  if (chain === 'sol' || config.evmFwMode !== 'prefer') return undefined;
  return readPreferredEvmFw(getMetricPollCache(ca, chain, EVM_FW_CACHE_KIND), now);
}
