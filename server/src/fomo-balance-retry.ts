import { getFomoApiRequestState, saveFomoApiRequestState } from './db.js';
import type { FomoApiOutcome } from './fomo-api.js';

const SUCCESS_REFRESH_MS = 60 * 60_000;
const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const NON_USER_FAILURE_BACKOFF_MS = 60_000;
export const FOMO_BALANCE_FAILURES_BEFORE_QUARANTINE = 8;
export const FOMO_BALANCE_QUARANTINE_MS = 24 * 60 * 60_000;
export const FOMO_PROFILE_NOT_FOUND_RECHECK_MS = 7 * 24 * 60 * 60_000;

type FomoBalanceOutcome = FomoApiOutcome | 'identity_changed';

/** Persist the shared per-user balance retry gate used by discovery and refill. */
export function saveFomoBalanceOutcome(
  fomoUserId: string,
  outcome: FomoBalanceOutcome,
  retryAfterMs: number | null,
  now: number,
  successRefreshMs = SUCCESS_REFRESH_MS,
): void {
  const previous = getFomoApiRequestState(fomoUserId, 'balances');
  let consecutiveFailures = previous?.consecutive_failures ?? 0;
  let delayMs: number;

  if (outcome === 'success') {
    consecutiveFailures = 0;
    delayMs = successRefreshMs;
  } else if (outcome === 'profile_not_found') {
    consecutiveFailures += 1;
    delayMs = FOMO_PROFILE_NOT_FOUND_RECHECK_MS;
  } else if (outcome === 'user_not_found' || outcome === 'balance_not_found' || outcome === 'profile_id_mismatch') {
    consecutiveFailures += 1;
    delayMs = FOMO_BALANCE_QUARANTINE_MS;
  } else if (outcome === 'profile_lookup_failed') {
    delayMs = NON_USER_FAILURE_BACKOFF_MS;
  } else if (outcome === 'no_data' || outcome === 'incomplete' || outcome === 'identity_changed') {
    consecutiveFailures = 0;
    delayMs = NON_USER_FAILURE_BACKOFF_MS;
  } else if (outcome === 'upstream_down' || outcome === 'unconfigured' || outcome === 'guard_blocked' || outcome === 'rate_limited') {
    delayMs = NON_USER_FAILURE_BACKOFF_MS;
  } else {
    consecutiveFailures += 1;
    delayMs = consecutiveFailures >= FOMO_BALANCE_FAILURES_BEFORE_QUARANTINE
      ? FOMO_BALANCE_QUARANTINE_MS
      : Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.min(20, consecutiveFailures - 1));
  }
  if (retryAfterMs !== null) delayMs = Math.max(delayMs, retryAfterMs);

  saveFomoApiRequestState({
    fomo_user_id: fomoUserId,
    endpoint: 'balances',
    last_attempt_at: now,
    next_eligible_at: now + delayMs,
    consecutive_failures: consecutiveFailures,
    last_outcome: outcome,
  });
}
