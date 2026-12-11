import type { Database } from 'better-sqlite3';
import type { T100HistoryWarning } from './alert-feed.js';
import type { BalancePoint } from './crawl.js';
import type { Chain } from './shared/chain.js';
import type { T100Drawdown } from './snapshot.js';
import type { T100HistoryPoint } from './public-api-contract.js';

const RETENTION_MS = 7 * 86_400_000;
const MIN_OVERLAP = 3;

export type T100EvidenceStatus = 'review' | 'baseline' | 'eligible';
const MATERIAL_DELTA = 0.20;

export interface T100QueryEvidence {
  id: string;
  endpoint: string;
  label: 'top_100_holders';
  from: string;
  to: string;
  receivedAt: number;
  collectorBuild: string;
  apiChain: string;
  bucketCount: number;
}

export interface T100Evidence extends T100QueryEvidence {
  series: { date: string; token_amount: number }[];
  deployDayFloor: number | null;
  drawdown: T100Drawdown;
  drift: { overlapping: number; changed: number; maxRelativeDelta: number };
}

const time = (value: BalancePoint['t']): number => typeof value === 'number' ? value : Date.parse(value);

/** Compare matching historical timestamps. The old tail may have been incomplete. */
export function historicalT100Drift(previous: readonly BalancePoint[], current: readonly BalancePoint[]): T100Evidence['drift'] {
  const currentByTime = new Map(current.map(p => [time(p.t), p.total]));
  let oldTail = -Infinity;
  for (const p of previous) if (time(p.t) > oldTail) oldTail = time(p.t);
  let overlapping = 0, changed = 0, maxRelativeDelta = 0;
  for (const p of previous) {
    const at = time(p.t);
    const next = currentByTime.get(at);
    if (at >= oldTail || next === undefined || next <= 0 || p.total <= 0) continue;
    const relativeDelta = Math.abs(next - p.total) / p.total;
    overlapping++;
    if (relativeDelta >= MATERIAL_DELTA) changed++;
    maxRelativeDelta = Math.max(maxRelativeDelta, relativeDelta);
  }
  return { overlapping, changed, maxRelativeDelta };
}

export function previousT100Series(db: Database, ca: string, chain: Chain): BalancePoint[] | undefined {
  const json = db.prepare('SELECT payload_json FROM t100_fetch_evidence WHERE ca = ? AND chain = ? ORDER BY received_at DESC, rowid DESC LIMIT 1')
    .pluck().get(ca, chain) as string | undefined;
  if (json === undefined) return undefined;
  const evidence = JSON.parse(json) as T100Evidence;
  return evidence.series.flatMap(p => evidence.deployDayFloor === null || Date.parse(p.date) >= evidence.deployDayFloor
    ? [{ t: p.date, total: p.token_amount }] : []);
}

/** Recover dates for older observations without recalculating their T100. */
export function restoreT100HistoryDates(db: Database): void {
  const targets = db.prepare(`
    SELECT s.ca, s.chain, s.t100_history_json FROM token_state s
    JOIN (SELECT DISTINCT ca, chain FROM t100_fetch_evidence) e USING (ca, chain)
    WHERE s.t100_history_json IS NOT NULL
  `).all() as { ca: string; chain: string; t100_history_json: string }[];
  const candidates = db.prepare(`
    SELECT payload_json -> '$.drawdown' AS drawdown FROM t100_fetch_evidence
    WHERE ca = ? AND chain = ? AND received_at = ?
  `).pluck();
  const save = db.prepare('UPDATE token_state SET t100_history_json = ? WHERE ca = ? AND chain = ?');
  for (const { ca, chain, t100_history_json } of targets) {
    const history = JSON.parse(t100_history_json) as T100HistoryPoint[];
    let changed = false;
    const next = history.map(point => {
      if (point.peakAt !== undefined || point.troughAt !== undefined ||
          point.peakBalance === undefined || point.troughBalance === undefined) return point;
      const matches = (candidates.all(ca, chain, point.t) as string[])
        .map(json => JSON.parse(json) as T100Drawdown)
        .filter(d => d.multiple === point.value && d.peak === point.peakBalance && d.trough === point.troughBalance);
      const match = matches[0];
      if (!match || !Number.isSafeInteger(match.peakAt) || !Number.isSafeInteger(match.troughAt) ||
          match.peakAt > match.troughAt || match.troughAt > point.t ||
          matches.some(d => d.peakAt !== match.peakAt || d.troughAt !== match.troughAt)) return point;
      changed = true;
      return { ...point, peakAt: match.peakAt, troughAt: match.troughAt };
    });
    if (changed) save.run(JSON.stringify(next), ca, chain);
  }
}

export function pruneT100Evidence(db: Database, now = Date.now()): void {
  db.prepare('DELETE FROM t100_fetch_evidence WHERE received_at < ?').run(now - RETENTION_MS);
}

/** Called inside the transaction that writes token analytics and the alert feed. */
export function recordT100Evidence(
  db: Database, ca: string, chain: Chain, evidence: T100Evidence, hasPriorSample: boolean,
): { status: T100EvidenceStatus; warning?: T100HistoryWarning } {
  const previous = db.prepare('SELECT status FROM t100_alert_gate WHERE ca = ? AND chain = ?').pluck().get(ca, chain);
  const { maxRelativeDelta, overlapping } = evidence.drift;
  const first = !hasPriorSample && previous === undefined &&
    !db.prepare('SELECT 1 FROM t100_first_observations WHERE ca = ? AND chain = ?').get(ca, chain);
  // Growth is relative to the first real observation. A later gap or rewrite
  // makes that comparison uncertain, even if two subsequent responses agree.
  // Even one rewritten peak/trough can account for a qualifying increase.
  const warning = first ? undefined : maxRelativeDelta > 0 ? 'revised'
    : previous === 'review' || overlapping < MIN_OVERLAP ? 'unverified' : undefined;
  const status = first ? 'baseline' : warning ? 'review' : 'eligible';
  db.prepare(`INSERT INTO t100_alert_gate (ca, chain, status) VALUES (?, ?, ?)
    ON CONFLICT(ca, chain) DO UPDATE SET status = excluded.status`).run(ca, chain, status);
  db.prepare('INSERT INTO t100_fetch_evidence (id, ca, chain, received_at, status, payload_json) VALUES (?, ?, ?, ?, ?, ?)')
    .run(evidence.id, ca, chain, evidence.receivedAt, status, JSON.stringify(evidence));
  if (status === 'baseline') {
    db.prepare('INSERT INTO t100_first_observations (ca, chain, first_multiple, recorded_at) VALUES (?, ?, ?, ?)')
      .run(ca, chain, evidence.drawdown.multiple, evidence.receivedAt);
  }
  return { status, warning };
}
