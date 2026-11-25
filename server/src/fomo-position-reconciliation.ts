import {
  clearFomoPositionPrice,
  getDb,
  upsertFomoPosition,
  type FomoPositionInput,
} from './db.js';
import { fetchFomoTradeDetail, type FomoPosition, type FomoTradeDetail } from './fomo-api.js';
import { canonicalCa } from './shared/chain.js';

const DETAIL_LIMIT_PER_BALANCE_PAGE = 1;
const DETAIL_STALE_MS = 60 * 60_000;
const DETAIL_LEASE_MS = 30_000;
const DETAIL_REFRESH_MS = 60 * 60_000;
const DETAIL_RETRY_BASE_MS = 60_000;
const DETAIL_RETRY_MAX_MS = 15 * 60_000;

interface DetailCandidate {
  fomo_user_id: string;
  handle: string;
  user_id: string | null;
  ca: string;
  chain: FomoPosition['chain'];
  trade_id: string;
  status: string | null;
  amount: number | null;
  fetched_at: number;
  verified_at: number;
  last_trade_at: number | null;
  trade_count: number;
  failures: number;
  reserved_at: number;
}

function livePositionKeys(positions: readonly FomoPosition[]): Set<string> {
  return new Set(positions.map((position) => `${position.chain}:${canonicalCa(position.ca, position.chain)}`));
}

function pendingDetails(userId: string, checkedAt: number, positions: readonly FomoPosition[]): DetailCandidate[] {
  const rows = getDb().prepare(`
    SELECT p.fomo_user_id, u.handle, u.user_id, p.ca, p.chain, p.trade_id, p.status, p.amount,
           p.fetched_at, COALESCE(p.verified_at, p.fetched_at) AS verified_at,
           (SELECT MAX(t.ts) FROM fomo_trades t
             WHERE t.fomo_user_id=p.fomo_user_id AND t.ca=p.ca AND t.chain=p.chain) AS last_trade_at,
           (SELECT COUNT(*) FROM fomo_trades t
             WHERE t.fomo_user_id=p.fomo_user_id AND t.ca=p.ca AND t.chain=p.chain) AS trade_count,
           COALESCE(d.consecutive_failures, 0) AS failures,
           COALESCE(d.next_eligible_at, 0) AS next_eligible_at
      FROM fomo_positions p
      JOIN fomo_users u ON u.id = p.fomo_user_id
      JOIN tracked_cas c ON c.address = p.ca AND c.chain = p.chain AND c.status != 'inactive'
      LEFT JOIN fomo_position_detail_state d
        ON d.fomo_user_id = p.fomo_user_id AND d.ca = p.ca AND d.chain = p.chain
     WHERE p.fomo_user_id = ? AND p.trade_id IS NOT NULL
       AND COALESCE(p.status, '') != 'closed' AND (p.amount IS NULL OR p.amount > 0)
       AND COALESCE(p.verified_at, p.fetched_at) <= ?
       AND COALESCE(d.next_eligible_at, 0) <= ?
       AND NOT EXISTS (
         SELECT 1 FROM fomo_api_holdings a
         JOIN fomo_api_balance_snapshots s
           ON s.fomo_user_id = a.fomo_user_id AND s.captured_at = a.captured_at
         WHERE a.fomo_user_id = p.fomo_user_id AND a.ca = p.ca AND a.chain = p.chain
           AND a.captured_at >= ? AND s.available != 0
       )
     ORDER BY COALESCE(d.last_attempt_at, 0), COALESCE(p.verified_at, p.fetched_at), p.ca
     LIMIT ?
  `).all(
    userId, checkedAt - DETAIL_STALE_MS, checkedAt, checkedAt - 86_400_000,
    DETAIL_LIMIT_PER_BALANCE_PAGE * 4,
  ) as Omit<DetailCandidate, 'reserved_at'>[];
  const live = livePositionKeys(positions);
  return rows.filter((row) => !live.has(`${row.chain}:${row.ca}`))
    .slice(0, DETAIL_LIMIT_PER_BALANCE_PAGE)
    .map((row) => ({ ...row, reserved_at: 0 }));
}

function reserve(candidate: DetailCandidate, now: number): DetailCandidate | undefined {
  const db = getDb();
  return db.transaction(() => {
    const state = db.prepare(`
      SELECT next_eligible_at, consecutive_failures FROM fomo_position_detail_state
       WHERE fomo_user_id=? AND ca=? AND chain=?
    `).get(candidate.fomo_user_id, candidate.ca, candidate.chain) as
      { next_eligible_at: number; consecutive_failures: number } | undefined;
    if (state !== undefined && state.next_eligible_at > now) return undefined;
    db.prepare(`
      INSERT INTO fomo_position_detail_state
        (fomo_user_id, ca, chain, last_attempt_at, next_eligible_at, consecutive_failures, last_outcome)
      VALUES (?, ?, ?, ?, ?, ?, 'running')
      ON CONFLICT(fomo_user_id, ca, chain) DO UPDATE SET
        last_attempt_at=excluded.last_attempt_at,
        next_eligible_at=excluded.next_eligible_at,
        last_outcome=excluded.last_outcome
    `).run(candidate.fomo_user_id, candidate.ca, candidate.chain, now,
      now + DETAIL_LEASE_MS, state?.consecutive_failures ?? candidate.failures);
    return { ...candidate, reserved_at: now };
  })();
}

function finish(candidate: DetailCandidate, outcome: 'success' | 'unavailable' | 'mismatch' | 'superseded', now: number): void {
  const db = getDb();
  const state = db.prepare(`
    SELECT consecutive_failures FROM fomo_position_detail_state
     WHERE fomo_user_id=? AND ca=? AND chain=? AND last_attempt_at=? AND last_outcome='running'
  `).get(candidate.fomo_user_id, candidate.ca, candidate.chain, candidate.reserved_at) as
    { consecutive_failures: number } | undefined;
  if (state === undefined) return;
  const failures = outcome === 'success'
    ? 0
    : outcome === 'superseded' ? state.consecutive_failures : state.consecutive_failures + 1;
  const delay = outcome === 'success'
    ? DETAIL_REFRESH_MS
    : outcome === 'superseded'
      ? DETAIL_RETRY_BASE_MS
      : Math.min(DETAIL_RETRY_MAX_MS, DETAIL_RETRY_BASE_MS * 2 ** Math.min(8, failures - 1));
  db.prepare(`
    UPDATE fomo_position_detail_state
       SET next_eligible_at=?, consecutive_failures=?, last_outcome=?
     WHERE fomo_user_id=? AND ca=? AND chain=? AND last_attempt_at=? AND last_outcome='running'
  `).run(now + delay, failures, outcome, candidate.fomo_user_id, candidate.ca, candidate.chain, candidate.reserved_at);
}
function candidateStillCurrent(candidate: DetailCandidate, checkedAt: number): boolean {
  return getDb().prepare(`
    SELECT 1 FROM fomo_positions p
    JOIN fomo_users u ON u.id=p.fomo_user_id
    JOIN tracked_cas c ON c.address=p.ca AND c.chain=p.chain AND c.status!='inactive'
    JOIN fomo_position_detail_state d ON d.fomo_user_id=p.fomo_user_id AND d.ca=p.ca AND d.chain=p.chain
    WHERE p.fomo_user_id=? AND p.ca=? AND p.chain=?
      AND u.handle=? AND u.user_id IS ?
      AND p.trade_id=? AND p.amount IS ? AND p.status IS ? AND p.fetched_at=?
      AND COALESCE(p.verified_at,p.fetched_at)=?
      AND d.last_attempt_at=? AND d.last_outcome='running'
      AND (SELECT MAX(t.ts) FROM fomo_trades t
            WHERE t.fomo_user_id=p.fomo_user_id AND t.ca=p.ca AND t.chain=p.chain) IS ?
      AND (SELECT COUNT(*) FROM fomo_trades t
            WHERE t.fomo_user_id=p.fomo_user_id AND t.ca=p.ca AND t.chain=p.chain)=?
      AND NOT EXISTS (SELECT 1 FROM fomo_api_holdings a
            WHERE a.fomo_user_id=p.fomo_user_id AND a.ca=p.ca AND a.chain=p.chain AND a.captured_at>?)
      AND NOT EXISTS (SELECT 1 FROM fomo_holdings h
            WHERE h.fomo_user_id=p.fomo_user_id AND h.ca=p.ca AND h.chain=p.chain AND h.measured_at>?)
      AND NOT EXISTS (SELECT 1 FROM fomo_api_balance_snapshots s
            WHERE s.fomo_user_id=p.fomo_user_id AND s.captured_at>?)
  `).get(candidate.fomo_user_id, candidate.ca, candidate.chain, candidate.handle, candidate.user_id,
    candidate.trade_id, candidate.amount, candidate.status, candidate.fetched_at, candidate.verified_at,
    candidate.reserved_at, candidate.last_trade_at, candidate.trade_count, checkedAt, checkedAt, checkedAt) !== undefined;
}

function persistDetail(userId: string, detail: FomoTradeDetail, checkedAt: number): void {
  const closed = detail.closed || detail.amount <= 0;
  const input: FomoPositionInput = {
    fomo_user_id: userId,
    ca: canonicalCa(detail.ca, detail.chain),
    chain: detail.chain,
    trade_id: detail.tradeId,
    status: closed ? 'closed' : 'active',
    amount: closed ? 0 : detail.amount,
    cost_basis_usd: closed ? null : detail.costBasisUsd,
    avg_entry_price: closed ? null : detail.avgEntryPrice,
    price_usd: null,
    realized_pnl_usd: detail.realizedPnlUsd,
    unrealized_pnl_usd: null,
    fetched_at: checkedAt,
  };
  upsertFomoPosition(input);
  getDb().prepare('UPDATE fomo_positions SET verified_at=? WHERE fomo_user_id=? AND ca=? AND chain=?')
    .run(checkedAt, userId, canonicalCa(detail.ca, detail.chain), detail.chain);
  clearFomoPositionPrice(userId, canonicalCa(detail.ca, detail.chain), detail.chain);
}

function persistMeasuredZero(userId: string, position: FomoPosition, checkedAt: number): void {
  if (position.amount !== 0) return;
  const ca = canonicalCa(position.ca, position.chain);
  const eligible = getDb().prepare(`
    SELECT 1 FROM tracked_cas c WHERE c.address=? AND c.chain=? AND c.status!='inactive'
      AND NOT EXISTS (SELECT 1 FROM fomo_positions p WHERE p.fomo_user_id=?
        AND p.ca=c.address AND p.chain=c.chain AND COALESCE(p.verified_at,p.fetched_at)>?)
      AND NOT EXISTS (SELECT 1 FROM fomo_trades t WHERE t.fomo_user_id=?
        AND t.ca=c.address AND t.chain=c.chain AND t.ts>?)
      AND NOT EXISTS (SELECT 1 FROM fomo_api_holdings a WHERE a.fomo_user_id=?
        AND a.ca=c.address AND a.chain=c.chain AND a.captured_at>?)
      AND NOT EXISTS (SELECT 1 FROM fomo_holdings h WHERE h.fomo_user_id=?
        AND h.ca=c.address AND h.chain=c.chain AND h.measured_at>?)
  `).get(ca, position.chain, userId, checkedAt, userId, checkedAt, userId, checkedAt, userId, checkedAt);
  if (eligible === undefined) return;
  upsertFomoPosition({
    fomo_user_id: userId,
    ca,
    chain: position.chain,
    trade_id: position.tradeId,
    status: 'closed',
    amount: 0,
    cost_basis_usd: null,
    avg_entry_price: null,
    price_usd: null,
    realized_pnl_usd: position.realizedPnlUsd,
    unrealized_pnl_usd: null,
    fetched_at: checkedAt,
  });
  getDb().prepare('UPDATE fomo_positions SET verified_at=? WHERE fomo_user_id=? AND ca=? AND chain=?')
    .run(checkedAt, userId, ca, position.chain);
  clearFomoPositionPrice(userId, ca, position.chain);
}

export async function reconcileFomoBalancePositions(
  userId: string,
  balances: readonly FomoPosition[],
  checkedAt: number,
): Promise<void> {
  for (const position of balances) persistMeasuredZero(userId, position, checkedAt);
  for (const pending of pendingDetails(userId, checkedAt, balances)) {
    const candidate = reserve(pending, Date.now());
    if (candidate === undefined) continue;
    if (!candidateStillCurrent(candidate, candidate.reserved_at)) {
      finish(candidate, 'superseded', Date.now());
      continue;
    }
    let detail: FomoTradeDetail | null;
    try {
      detail = await fetchFomoTradeDetail(candidate.trade_id);
    } catch {
      finish(candidate, 'unavailable', Date.now());
      continue;
    }
    if (detail === null) {
      finish(candidate, 'unavailable', Date.now());
      continue;
    }
    if (detail.chain !== candidate.chain || canonicalCa(detail.ca, detail.chain) !== candidate.ca) {
      finish(candidate, 'mismatch', Date.now());
      continue;
    }
    const detailAt = Date.now();
    const applied = getDb().transaction(() => {
      if (!candidateStillCurrent(candidate, candidate.reserved_at)) return false;
      persistDetail(userId, detail, detailAt);
      return true;
    })();
    finish(candidate, applied ? 'success' : 'superseded', Date.now());
  }
}
