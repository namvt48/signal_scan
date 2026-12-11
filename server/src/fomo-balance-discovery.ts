import {
  findFomoUserByHandle,
  getDb,
  getFomoApiRequestState,
  listFomoApiRequestStates,
  listFomoLatestTradeTimestamps,
  listFomoUsers,
  saveFomoApiRequestState,
  syncFomoApiBalancesSnapshot,
  type FomoPositionInput,
  type FomoUserRow,
} from './db.js';
import { config } from './config.js';
import type { Chain } from './shared/chain.js';
import { reconcileFomoBalancePositions } from './fomo-position-reconciliation.js';
import { fetchFomoBalances, getFomoSupportedChains } from './fomo-api.js';
import { FOMO_BALANCE_FAILURES_BEFORE_QUARANTINE, saveFomoBalanceOutcome } from './fomo-balance-retry.js';

const BATCH_SIZE = 4;
const QUEUED = 'discovery_queued';
const HOT_TRADE_WINDOW_MS = 24 * 60 * 60_000;
const WARM_TRADE_WINDOW_MS = 7 * 24 * 60 * 60_000;
const ACTIVE_BALANCE_REFRESH_MS = 60 * 60_000;
const WARM_BALANCE_REFRESH_MS = 6 * 60 * 60_000;
const COLD_BALANCE_REFRESH_MS = 12 * 60 * 60_000;

function adaptiveBalanceRefreshMs(lastTradeAt: number | undefined, now: number): number {
  if (lastTradeAt === undefined) return COLD_BALANCE_REFRESH_MS;
  const idleMs = Math.max(0, now - lastTradeAt);
  if (idleMs <= HOT_TRADE_WINDOW_MS) return ACTIVE_BALANCE_REFRESH_MS;
  if (idleMs <= WARM_TRADE_WINDOW_MS) return WARM_BALANCE_REFRESH_MS;
  return COLD_BALANCE_REFRESH_MS;
}

type RunSerialized = (userId: string, run: () => Promise<void>) => Promise<void>;
let runSerialized: RunSerialized = async (_userId, run) => run();
let running = false;
const requested = new Map<string, FomoUserRow>();

/** Optional shared per-user API serialization, injected by poller integration. */
export function configureFomoDiscovery(options: { runSerialized?: RunSerialized } = {}): void {
  if (options.runSerialized !== undefined) runSerialized = options.runSerialized;
}

/** Queue a user for balance discovery; forced refreshes still honor upstream cooldowns. */
export function enqueueFomoDiscovery(user: FomoUserRow, force = false): void {
  const current = getFomoApiRequestState(user.id, 'balances');
  requested.set(user.id, user);
  const coolingDown = current !== undefined && current.next_eligible_at > Date.now();
  const quarantined = current?.last_outcome === 'user_not_found'
    || current?.last_outcome === 'profile_not_found'
    || current?.last_outcome === 'balance_not_found'
    || current?.last_outcome === 'profile_id_mismatch'
    || (current?.consecutive_failures ?? 0) >= FOMO_BALANCE_FAILURES_BEFORE_QUARANTINE;
  if (coolingDown && (!force || quarantined)) return;
  saveFomoApiRequestState({
    fomo_user_id: user.id,
    endpoint: 'balances',
    last_attempt_at: current?.last_attempt_at ?? 0,
    next_eligible_at: current?.next_eligible_at ?? 0,
    consecutive_failures: current?.consecutive_failures ?? 0,
    last_outcome: QUEUED,
  });
}

export function enqueueAllFomoDiscoveries(): number {
  const users = listFomoUsers();
  for (const user of users) enqueueFomoDiscovery(user, true);
  return users.length;
}

function identityStillMatches(user: FomoUserRow): boolean {
  const current = getDb().prepare('SELECT id, handle, user_id FROM fomo_users WHERE id = ?').get(user.id) as
    { id: string; handle: string; user_id: string | null } | undefined;
  return current !== undefined && current.handle === user.handle && current.user_id === user.user_id;
}


async function discover(user: FomoUserRow, lastTradeAt?: number): Promise<string> {
  const current = findFomoUserByHandle(user.handle);
  if (current === undefined || current.id !== user.id || current.user_id !== user.user_id) {
    saveFomoBalanceOutcome(user.id, 'identity_changed', null, Date.now());
    return 'identity_changed';
  }
  const result = await fetchFomoBalances(user.user_id ?? user.handle);
  const fetchedAt = Date.now();
  if (!identityStillMatches(user)) {
    saveFomoBalanceOutcome(user.id, 'identity_changed', null, fetchedAt);
    return 'identity_changed';
  }
  if (result.outcome === 'success' && result.value !== null) {
    const rows: FomoPositionInput[] = result.value.map((p) => ({
      fomo_user_id: user.id,
      ca: p.ca,
      chain: p.chain,
      trade_id: p.tradeId,
      status: p.status,
      amount: p.amount,
      cost_basis_usd: p.costBasisUsd,
      avg_entry_price: p.avgEntryPrice,
      price_usd: p.priceUsd,
      realized_pnl_usd: p.realizedPnlUsd,
      unrealized_pnl_usd: p.unrealizedPnlUsd,
      fetched_at: fetchedAt,
    }));
    await reconcileFomoBalancePositions(user.id, result.value, fetchedAt);
    if (!identityStillMatches(user)) {
      saveFomoBalanceOutcome(user.id, 'identity_changed', null, Date.now());
      return 'identity_changed';
    }
    syncFomoApiBalancesSnapshot(user.id, rows, fetchedAt, result.complete, getFomoSupportedChains());
    const refreshMs = adaptiveBalanceRefreshMs(lastTradeAt, fetchedAt);
    saveFomoBalanceOutcome(user.id, result.complete ? 'success' : 'incomplete', null, fetchedAt, refreshMs);
    return result.complete ? 'success' : 'incomplete';
  }
  saveFomoBalanceOutcome(user.id, result.outcome, result.retryAfterMs, fetchedAt);
  return result.outcome;
}

/** One bounded fair pass; API failures and partial pages retain durable retry state. */
export async function fomoDiscoverySweep(): Promise<void> {
  if (running || config.fomoProdUrl === '') return;
  running = true;
  try {
    const now = Date.now();
    const candidates = new Map<string, FomoUserRow>();
    for (const user of listFomoUsers()) candidates.set(user.id, user);
    for (const [id, user] of requested) candidates.set(id, user);
    const states = listFomoApiRequestStates('balances');
    const latestTrades = listFomoLatestTradeTimestamps();
    const eligible = [...candidates.values()]
      .filter((user) => {
        const state = states.get(user.id);
        const lastTrade = latestTrades.get(user.id);
        const tradedSinceSuccess = state?.last_outcome === 'success'
          && lastTrade !== undefined
          && lastTrade > state.last_attempt_at
          && (now - state.last_attempt_at) >= ACTIVE_BALANCE_REFRESH_MS;
        return tradedSinceSuccess
          || ((requested.has(user.id) || state === undefined || state.last_outcome === QUEUED || state.next_eligible_at <= now)
            && (state === undefined || state.next_eligible_at <= now));
      })
      .sort((a, b) => (states.get(a.id)?.last_attempt_at ?? 0)
        - (states.get(b.id)?.last_attempt_at ?? 0) || a.id.localeCompare(b.id))
      .slice(0, BATCH_SIZE);
    for (const user of eligible) {
      requested.delete(user.id);
      let stopBatch = false;
      await runSerialized(user.id, async () => {
        try {
          if (!identityStillMatches(user)) {
            saveFomoBalanceOutcome(user.id, 'identity_changed', null, Date.now());
            return;
          }
          const before = getFomoApiRequestState(user.id, 'balances');
          saveFomoApiRequestState({
            fomo_user_id: user.id, endpoint: 'balances', last_attempt_at: Date.now(),
            next_eligible_at: Date.now(), consecutive_failures: before?.consecutive_failures ?? 0,
            last_outcome: 'discovery_running',
          });
          const discoverOutcome = await discover(user, latestTrades.get(user.id));
          if (discoverOutcome === 'guard_blocked' || discoverOutcome === 'upstream_down' || discoverOutcome === 'rate_limited') {
            stopBatch = true;
          }
          const queued = requested.get(user.id);
          const outcome = getFomoApiRequestState(user.id, 'balances');
          if (queued !== undefined && identityStillMatches(queued)) {
            if (outcome?.last_outcome !== 'user_not_found'
              && (outcome?.consecutive_failures ?? 0) < FOMO_BALANCE_FAILURES_BEFORE_QUARANTINE) {
              saveFomoApiRequestState({
                fomo_user_id: user.id, endpoint: 'balances',
                last_attempt_at: outcome?.last_attempt_at ?? Date.now(),
                next_eligible_at: outcome?.next_eligible_at ?? Date.now(),
                consecutive_failures: outcome?.consecutive_failures ?? 0, last_outcome: QUEUED,
              });
            }
          } else if (queued !== undefined) {
            requested.delete(user.id);
          }
        } catch {
          saveFomoBalanceOutcome(user.id, 'network_error', null, Date.now());
        }
      });
      if (stopBatch) break;
    }
  } finally {
    running = false;
  }
}

/** Drain immediately eligible work; intentionally does not wait for retry timers. */
export async function fomoDiscoveryIdle(): Promise<void> {
  if (config.fomoProdUrl === '') return;
  while (running) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  while (true) {
    const now = Date.now();
    const actionable = listFomoUsers().some((user) => {
      const state = getFomoApiRequestState(user.id, 'balances');
      return state === undefined || state.next_eligible_at <= now;
    });
    if (!actionable) return;
    await fomoDiscoverySweep();
    if (running) return;
  }
}

/** Avoid pruning while any user's first portfolio discovery is queued or running. */
export function isFomoDiscoveryPending(_now = Date.now()): boolean {
  return listFomoUsers().some((user) => {
    const state = getFomoApiRequestState(user.id, 'balances');
    return state === undefined || state.last_outcome === QUEUED || state.last_outcome === 'discovery_running';
  });
}

export function isFomoDiscoveryPendingForCa(_ca: string, _chain: Chain, now = Date.now()): boolean {
  return isFomoDiscoveryPending(now);
}

/** Incomplete portfolio is reported separately from bounded active work. */
export function isFomoDiscoveryIncomplete(): boolean {
  return listFomoUsers().some((user) => getFomoApiRequestState(user.id, 'balances')?.last_outcome === 'incomplete');
}
export function stopFomoDiscovery(): void {
  requested.clear();
}
