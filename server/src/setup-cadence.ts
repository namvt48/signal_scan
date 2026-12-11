import { config } from './config.js';
import { getDb, metricPollNextAllowedAt, type CaTarget, type MetricPollCacheRow } from './db.js';
import { canonicalCa, type Chain } from './shared/chain.js';
import { getSetupCacheEntry, getSetupRetry, type SetupCacheEntry } from './setup-cache.js';

/** Read only the scalar fields needed to order work. After a successful refresh,
 * the durable response clock short-circuits even SQLite's legacy history lookup.
 * Never use token_state.fetched_at: unrelated fields update it. */
const SETUP_TARGETS = `SELECT t.address, t.chain, t.added_at, s.ca IS NOT NULL AS hasState,
  s.nansen_fresh_pct AS freshPct, s.fresh_updated_at AS infoObservedAt,
  s.t100_multiple AS multiple, s.deployed_at AS deployedAt, s.genesis_bal AS lf,
  COALESCE(p.response_at, json_extract(s.t100_history_json, '$[#-1].t'), f.recorded_at) AS observedAt,
  p.next_allowed_at AS seriesGate, l.next_allowed_at AS lfGate,
  l.response_json ->> '$.rule' AS lfRule, l.response_json ->> '$.total' AS verifiedLf
  FROM tracked_cas t LEFT JOIN token_state s ON s.ca=t.address AND s.chain=t.chain
  LEFT JOIN metric_poll_cache p ON p.ca=t.address AND p.chain=t.chain AND p.kind='t100'
  LEFT JOIN metric_poll_cache l ON l.ca=t.address AND l.chain=t.chain AND l.kind='lf'
  LEFT JOIN t100_first_observations f ON f.ca=t.address AND f.chain=t.chain
  WHERE t.status!='inactive'`;

interface SetupTarget extends CaTarget {
  added_at: string;
  hasState: number;
  freshPct: number | null;
  infoObservedAt: number | null;
  multiple: number | null;
  deployedAt: number | null;
  lf: number | null;
  observedAt: number | null;
  seriesGate: number | null;
  lfGate: number | null;
  lfRule: SetupCacheEntry['lf_rule'] | null;
  verifiedLf: number | null;
}

export function setupTargets(): SetupTarget[] {
  return getDb().prepare(SETUP_TARGETS).all() as SetupTarget[];
}

export function setupTarget(ca: string, chain: Chain): SetupTarget | undefined {
  return getDb().prepare(`${SETUP_TARGETS} AND t.address=? AND t.chain=?`)
    .get(canonicalCa(ca, chain), chain) as SetupTarget | undefined;
}

type PollClock = Omit<MetricPollCacheRow, 'response_json'>;

export function setupInfoAt(row: SetupTarget, entry: SetupCacheEntry | undefined, poll?: PollClock): number | undefined {
  if (poll?.response_at == null) return entry?.info_at ?? row.infoObservedAt ?? undefined;
  return Math.max(poll.response_at, entry?.info_at ?? 0);
}

export function infoDueAt(row: SetupTarget, addedAt: number, entry: SetupCacheEntry | undefined, poll: PollClock | undefined, now: number): number {
  if (row.freshPct == null && poll?.response_at != null && now < poll.response_at + config.pollSetupMs) return addedAt;
  const last = setupInfoAt(row, entry, poll);
  const due = last === undefined ? addedAt : last + config.pollSetupMs;
  return poll ? Math.max(due, metricPollNextAllowedAt(poll, config.pollSetupMs)) : due;
}

export function setupSeriesAt(row: SetupTarget, entry: SetupCacheEntry | undefined): number | undefined {
  // Old files could stamp partial charts while carrying a previous multiple. A
  // dated DB observation, when present, is stronger evidence than such a stamp.
  return row.observedAt ?? (row.multiple != null || entry?.t100_multiple != null ? entry?.series_at : undefined);
}

/** Deadlines, not booleans: the oldest eligible FIELD across the active set
 * gets the next slot. A new CA owes its first capture from admission, not 1970.
 * A failed field rejoins at its retry deadline instead of monopolising the cap. */
export function setupDeadlines(row: SetupTarget, now: number) {
  const entry = getSetupCacheEntry(row.address, row.chain);
  const addedAt = Math.min(Date.parse(row.added_at), now);
  const seriesAt = setupSeriesAt(row, entry);
  const seriesDue = seriesAt === undefined ? addedAt : seriesAt + config.pollFlowsMs;
  const replaySeries = !!row.hasState && row.multiple == null && entry?.t100_multiple != null && entry.series.length > 0 &&
    entry.series_at !== undefined && now < entry.series_at + config.pollFlowsMs && entry.series_at >= (row.observedAt ?? 0);
  // T100 has its own provider. A missing market row is not a failed T100
  // capture (and LF still requires a real deployment time below).
  const series = Math.max(seriesDue, row.seriesGate ?? 0, getSetupRetry(row.address, row.chain, 'series')?.nextAt ?? 0);
  const dayBoundary = (row.deployedAt ?? 0) + 7 * 86_400_000;
  const rule = now > dayBoundary ? 'bucket-day-v2' : 'bucket-hour-v2';
  const knownRule = row.lfRule ?? entry?.lf_rule;
  const knownLf = row.verifiedLf ?? entry?.genesis_bal;
  const lfDue = knownRule === 'bucket-hour-v2' && now > dayBoundary ? dayBoundary + 1 : addedAt;
  // Sol LF is owned by the on-chain worker. Legacy cache replay below is still free
  // and valid, irrespective of Nansen's current bucket size.
  const lf = row.chain !== 'sol' && !config.nansenLfPaused && row.deployedAt && (knownLf == null || knownRule !== rule)
    ? Math.max(lfDue, row.lfGate ?? 0, getSetupRetry(row.address, row.chain, 'lf')?.nextAt ?? 0) : Infinity;
  return { addedAt, entry, series, lf, replaySeries, replay: replaySeries || (!!row.hasState && row.lf == null && knownLf != null), knownLf };
}
