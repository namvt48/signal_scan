import { failMetricPoll, getDb, getMetricPollCache, getSetting, METRIC_RECOVERY_RETRY_MS, saveMetricPollResponse, setSetting, type MetricPollCacheRow } from './db.js';
import type { Chain } from './shared/chain.js';

type Kind = 'solanaFw' | 'evmFw';
type Lane = 'fast' | 'slow';
type Target = { address: string; id: string; added_at: string; dueAt: number };
export type NativeFwClaim = Target & {
  chain: Chain; kind: Kind; lane: Lane; startedAt: number; interval: number; previous?: MetricPollCacheRow;
};

const HOUR_MS = 3_600_000;
const retryDelay = (interval: number, failures = 0) => Math.min(interval, METRIC_RECOVERY_RETRY_MS * 2 ** Math.min(failures, 10));
function slowRetryDelay(interval: number, failures = 0): number {
  if (failures >= 5) return Math.max(interval, 72 * HOUR_MS);
  if (failures === 4) return Math.max(interval, 48 * HOUR_MS);
  if (failures === 3) return Math.max(interval, 24 * HOUR_MS);
  return retryDelay(interval, failures);
}
const MAX_PRIORITY_STREAK = 3;
const claimMarker = (kind: Kind, lane: Lane) => kind === 'evmFw' ? 'transient'
  : lane === 'fast' ? 'solana_fw_fast_claim' : 'solana_fw_slow_claim';

// No per-CA timer/cursor to lose. An unvisited CA owes its first scan from admission,
// not from epoch zero (nor from its latest activity). A failed turn goes behind older eligible work.
function inventory(chain: Chain, lane?: Lane): string {
  const validAddress = chain === 'sol'
    ? "length(t.address) BETWEEN 32 AND 44 AND t.address NOT GLOB '*[^1-9A-HJ-NP-Za-km-z]*'"
    : "length(t.address)=42 AND substr(t.address,1,2)='0x' AND substr(t.address,3) NOT GLOB '*[^0-9a-fA-F]*'";
  const legacyPartial = chain === 'sol' ? "json_extract(m.response_json,'$.unresolvedSupplyPct')>0 AND json_extract(m.response_json,'$.ageUpperPct') IS NULL" : "json_extract(m.response_json,'$.publishable')=0";
  const slow = "('solana_fw_slow','solana_fw_slow_claim')";
  const laneFilter = lane === 'fast' ? `AND (m.retry_class IS NULL OR m.retry_class NOT IN ${slow})`
    : lane === 'slow' ? `AND m.retry_class IN ${slow} AND m.next_allowed_at<=@now` : '';
  // After two consecutive failures, a missing row still gets oldest-due service, but cannot monopolize priority.
  const priority = lane ? `, (coalesce(m.failure_count,0)<2 AND t.address IN
    (SELECT ca FROM market_subscriptions WHERE caller='a' AND chain='sol' AND dashboard_fw_missing=1 AND expires_at>@now)) AS priority` : '';
  return `WITH queue AS (SELECT t.address,t.id,t.added_at${priority},CASE
    WHEN m.ca IS NULL THEN min(@now, coalesce(round(unixepoch(t.added_at,'subsec')*1000), @now))
    WHEN m.retry_class IS NOT NULL THEN m.next_allowed_at
    WHEN m.response_at IS NULL OR m.last_attempt_at>m.response_at THEN min(m.next_allowed_at,m.last_attempt_at+@retry)
    WHEN CASE WHEN json_valid(m.response_json) THEN ${legacyPartial} ELSE 1 END
      THEN min(m.next_allowed_at,m.last_attempt_at+@retry)
    ELSE max(m.next_allowed_at, m.response_at+@interval) END AS dueAt
    FROM tracked_cas t ${lane === 'slow' ? 'JOIN' : 'LEFT JOIN'} metric_poll_cache m ON m.ca=t.address AND m.chain=t.chain AND m.kind=@kind
    WHERE t.status!='inactive' AND t.chain=@chain AND ${validAddress} ${laneFilter})`;
}

export function nativeFwQueueHealth(chain: Chain, kind: Kind, interval: number, now: number) {
  const row = getDb().prepare(`${inventory(chain)} SELECT count(*) AS tracked, count(CASE WHEN dueAt<=@now THEN 1 END) AS due,
    min(CASE WHEN dueAt<=@now THEN dueAt END) AS oldest FROM queue`).get({ chain, kind, interval, now, retry: retryDelay(interval) }) as
    { tracked: number; due: number; oldest: number | null };
  return { tracked: row.tracked, due: row.due, oldestOverdueMs: row.oldest === null ? 0 : now - row.oldest };
}

export function nativeFwFreshnessStats(chain: Chain, kind: Kind, interval: number, now: number) {
  const validAddress = chain === 'sol'
    ? "length(t.address) BETWEEN 32 AND 44 AND t.address NOT GLOB '*[^1-9A-HJ-NP-Za-km-z]*'"
    : "length(t.address)=42 AND substr(t.address,1,2)='0x' AND substr(t.address,3) NOT GLOB '*[^0-9a-fA-F]*'";
  const row = getDb().prepare(`
    SELECT
      count(*) AS tracked,
      count(CASE WHEN m.response_at IS NULL OR m.response_at <= @freshCutoff THEN 1 END) AS staleCount,
      max(m.response_at) AS lastPublishedAt
    FROM tracked_cas t
    LEFT JOIN metric_poll_cache m
      ON m.ca = t.address AND m.chain = t.chain AND m.kind = @kind
    WHERE t.status != 'inactive' AND t.chain = @chain AND ${validAddress}
  `).get({ chain, kind, freshCutoff: now - interval }) as {
    tracked: number;
    staleCount: number;
    lastPublishedAt: number | null;
  };
  return {
    tracked: row.tracked,
    staleCount: row.staleCount,
    lastPublishedAt: row.lastPublishedAt,
  };
}

/** A short durable retry gate, not a completed interval. The lane owns its in-process single flight. */
export function claimNativeFw(chain: Chain, kind: Kind, interval: number, now: number, lane: Lane = 'fast'): NativeFwClaim | undefined {
  if (lane === 'slow' && (kind !== 'solanaFw' || chain !== 'sol')) return undefined;
  const db = getDb();
  return db.transaction(() => {
    const retry = retryDelay(interval);
    const sol = chain === 'sol' && kind === 'solanaFw';
    const streakKey = `solanaFwPriorityStreak:${lane}`;
    const streak = sol ? Number(getSetting(streakKey) ?? 0) : 0;
    const priorityOrder = sol ? `priority ${streak < MAX_PRIORITY_STREAK ? 'DESC' : 'ASC'},` : '';
    const target = db.prepare(`${inventory(chain, sol ? lane : undefined)} SELECT * FROM queue
      WHERE dueAt<=@now ORDER BY ${priorityOrder}dueAt,added_at,address LIMIT 1`)
      .get({ chain, kind, interval, now, retry }) as (Target & { priority?: number }) | undefined;
    if (!target) return undefined;
    if (sol) {
      const next = target.priority ? Math.min(streak + 1, MAX_PRIORITY_STREAK) : 0;
      if (next !== streak) setSetting(streakKey, String(next));
    }
    const previous = getMetricPollCache(target.address, chain, kind);
    db.prepare(`INSERT INTO metric_poll_cache(ca,chain,kind,last_attempt_at,next_allowed_at,retry_class) VALUES(?,?,?,?,?,?)
      ON CONFLICT(ca,chain,kind) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,
      next_allowed_at=excluded.next_allowed_at,retry_class=excluded.retry_class`).run(target.address, chain, kind, now, now + retry, claimMarker(kind, lane));
    return { ...target, chain, kind, lane, startedAt: now, interval, previous };
  }).immediate();
}

/** Never settle another worker's reservation, or publish across removal/re-admission. */
function settleNativeFw(claim: NativeFwClaim, commit: () => void): boolean {
  const { address, id, added_at, chain, kind, lane, startedAt } = claim;
  const db = getDb();
  return db.transaction(() => {
    if (!db.prepare(`SELECT 1 FROM tracked_cas t JOIN metric_poll_cache m ON m.ca=t.address AND m.chain=t.chain
      WHERE t.id=? AND t.added_at=? AND t.address=? AND t.chain=? AND t.status!='inactive'
      AND m.kind=? AND m.last_attempt_at=? AND m.retry_class=?`).get(id, added_at, address, chain, kind, startedAt, claimMarker(kind, lane))) return false;
    commit();
    return true;
  }).immediate();
}

export function publishNativeFw(claim: NativeFwClaim, capturedAt: number, payload: unknown, alertPct?: number, nextIntervalMs?: number): boolean {
  return settleNativeFw(claim, () => {
    // A busy database or delayed scan can exhaust the freshness window between reading and committing.
    const now = Date.now();
    if (!Number.isSafeInteger(capturedAt) || capturedAt <= 0 || capturedAt > now || now - capturedAt >= claim.interval) {
      throw new Error('Native FW snapshot expired before publication');
    }
    const effectiveInterval = nextIntervalMs !== undefined && Number.isFinite(nextIntervalMs)
      ? Math.max(claim.interval, Math.floor(nextIntervalMs))
      : claim.interval;
    saveMetricPollResponse(claim.address, claim.chain, claim.kind, capturedAt, capturedAt + effectiveInterval, payload,
      alertPct === undefined ? undefined : { source: claim.kind, pct: alertPct });
  });
}

export function retryNativeFw(claim: NativeFwClaim, retry?: string | boolean): void {
  const slow = claim.kind === 'solanaFw' && (retry === true || claim.lane === 'slow');
  const delay = slow
    ? slowRetryDelay(claim.interval, claim.previous?.failure_count)
    : retryDelay(claim.interval, claim.previous?.failure_count);
  settleNativeFw(claim, () => {
    failMetricPoll(claim.address, claim.chain, claim.kind,
      Date.now() + delay, slow ? 'solana_fw_slow' : 'transient');
    if (claim.kind === 'evmFw' && typeof retry === 'string' && retry) {
      getDb().prepare('UPDATE metric_poll_cache SET evm_age_cursor=? WHERE ca=? AND chain=? AND kind=?')
        .run(retry, claim.address, claim.chain, claim.kind);
    }
  });
}
