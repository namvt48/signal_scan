import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { getDb, insertFomoUser, insertTrackedCa, open, upsertFomoPosition } from '../src/db.js';
import { enqueueFomoDiscovery, enqueueAllFomoDiscoveries, fomoDiscoveryIdle, fomoDiscoverySweep, stopFomoDiscovery } from '../src/fomo-balance-discovery.js';
import { fomoUserStatsByCa } from '../src/signals.js';
import { reconcileFomoBalancePositions } from '../src/fomo-position-reconciliation.js';

const CA = '6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx';
const oldFetch = globalThis.fetch;
const oldUrl = config.fomoProdUrl;

beforeEach(() => {
  open(':memory:');
  config.fomoProdUrl = 'https://fomo-discovery.test';
  insertTrackedCa({ address: CA, chain: 'sol', note: '' });
});
afterEach(() => {
  stopFomoDiscovery();
  globalThis.fetch = oldFetch;
  config.fomoProdUrl = oldUrl;
  getDb().close();
});

function balance(amount: number) {
  return {
    tokenFilterResult: { token: { address: CA, networkId: 1399811149 }, priceUSD: '0.13' },
    userToken: { humanAmountRemaining: amount, totalCostBasisUsd: 12 },
  };
}
function respond(rows: unknown[], status = 200) {
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    assert.ok(url.endsWith('/balances'));
    return new Response(JSON.stringify({ success: true, responseObject: { balances: rows } }), { status });
  }) as typeof fetch;
}

test('discovers a no-trade user and suppresses completed refreshes until cooldown', async () => {
  const user = insertFomoUser({ handle: 'quiet', user_id: 'stable-quiet' });
  respond([balance(8)]);
  enqueueFomoDiscovery(user);
  await fomoDiscoveryIdle();
  const row = getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id = ? AND ca = ?').get(user.id, CA) as { amount: number };
  assert.equal(row.amount, 8);
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM fomo_trades WHERE fomo_user_id = ?').get(user.id) &&
    (getDb().prepare('SELECT COUNT(*) AS n FROM fomo_trades WHERE fomo_user_id = ?').get(user.id) as { n: number }).n, 0);
  await fomoDiscoverySweep();
  assert.equal((getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id = ? AND ca = ?').get(user.id, CA) as { amount: number }).amount, 8);
});

test('wallet-list refresh queues every FOMO user but retains upstream cooldown', async () => {
  const user = insertFomoUser({ handle: 'cooldown', user_id: 'stable-cooldown' });
  let balanceCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    balanceCalls++;
    return new Response(JSON.stringify({ success: true, responseObject: { balances: [balance(6)] } }));
  }) as typeof fetch;
  enqueueFomoDiscovery(user);
  await fomoDiscoveryIdle();
  assert.equal(balanceCalls, 1);
  assert.equal(enqueueAllFomoDiscoveries(), 1);
  const queued = getDb().prepare("SELECT last_outcome,next_eligible_at FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'")
    .get(user.id) as {last_outcome:string;next_eligible_at:number};
  assert.equal(queued.last_outcome, 'discovery_queued');
  assert.ok(queued.next_eligible_at > Date.now());
  await fomoDiscoverySweep();
  assert.equal(balanceCalls, 1);
});
test('requeue during an inflight cooldown response stays queued without bypassing retry-after', async () => {
  const user = insertFomoUser({ handle: 'inflight', user_id: 'stable-inflight' });
  let release!: (response: Response) => void;
  let balanceCalls = 0;
  globalThis.fetch = (async (input) => {
    if (String(input).endsWith('/health')) return new Response('{"ok":true}');
    balanceCalls++;
    const { promise, resolve } = Promise.withResolvers<Response>();
    release = resolve;
    return promise;
  }) as typeof fetch;
  enqueueFomoDiscovery(user);
  const sweep = fomoDiscoverySweep();
  while (balanceCalls === 0) await Promise.resolve();
  enqueueFomoDiscovery(user, true);
  release(new Response('{"success":false}', { status: 429, headers: { 'retry-after': '120' } }));
  await sweep;
  const state = getDb().prepare("SELECT last_outcome,next_eligible_at FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'")
    .get(user.id) as { last_outcome: string; next_eligible_at: number };
  assert.equal(state.last_outcome, 'discovery_queued');
  assert.ok(state.next_eligible_at >= Date.now() + 119_000);
  await fomoDiscoverySweep();
  assert.equal(balanceCalls, 1);
});


test('failed or unavailable balances preserve prior measurement and durable retry', async () => {
  const user = insertFomoUser({ handle: 'retry', user_id: 'stable-retry' });
  getDb().prepare(`INSERT INTO fomo_api_holdings (fomo_user_id, ca, chain, amount, captured_at) VALUES (?, ?, 'sol', 17, ?)`)
    .run(user.id, CA, Date.now() - 10_000);
  respond([], 503);
  enqueueFomoDiscovery(user);
  await fomoDiscoverySweep();
  assert.equal((getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id = ? AND ca = ?').get(user.id, CA) as { amount: number }).amount, 17);
  const state = getDb().prepare("SELECT last_outcome, next_eligible_at FROM fomo_api_request_state WHERE fomo_user_id = ? AND endpoint = 'balances'")
    .get(user.id) as { last_outcome: string; next_eligible_at: number };
  assert.notEqual(state.last_outcome, 'discovery_running');
  assert.ok(state.next_eligible_at > Date.now());
  respond([balance(99)]);
  await fomoDiscoverySweep();
  assert.equal((getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id = ? AND ca = ?').get(user.id, CA) as { amount: number }).amount, 17);
});

test('rejects an inflight response after the stored user identity changes', async () => {
  const user = insertFomoUser({ handle: 'before', user_id: 'stable-before' });
  respond([balance(33)]);
  enqueueFomoDiscovery(user);
  const sweep = fomoDiscoverySweep();
  getDb().prepare('UPDATE fomo_users SET user_id = ? WHERE id = ?').run('changed-id', user.id);
  await sweep;
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM fomo_api_holdings WHERE fomo_user_id = ?').get(user.id) &&
    (getDb().prepare('SELECT COUNT(*) AS n FROM fomo_api_holdings WHERE fomo_user_id = ?').get(user.id) as { n: number }).n, 0);
});

test('complete balance omission is reconciled through the existing trade detail', async () => {
  const user = insertFomoUser({ handle: 'detail-reconcile', user_id: 'stable-detail-reconcile' });
  const staleAt = Date.now() - 2 * 86_400_000;
  const tradeId = 'verified-active-trade';
  upsertFomoPosition({
    fomo_user_id: user.id, ca: CA, chain: 'sol', trade_id: tradeId, status: 'open',
    amount: 8, cost_basis_usd: 1, avg_entry_price: 0.125, price_usd: 0.13,
    realized_pnl_usd: 0, unrealized_pnl_usd: 0, fetched_at: staleAt,
  });
  const paths: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    paths.push(url);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    if (url.endsWith('/balances')) return new Response(JSON.stringify({ success: true, responseObject: { balances: [] } }));
    if (url.endsWith(`/trades/${tradeId}`)) {
      return new Response(JSON.stringify({
        success: true,
        responseObject: { trade: {
          networkId: 1399811149, tokenAddress: CA, humanTokenAmount: '123.5',
          avgEntryPrice: 0.1, totalCostBasisUsd: 12,
        } },
      }));
    }
    throw new Error(`unexpected FOMO endpoint ${url}`);
  }) as typeof fetch;

  enqueueFomoDiscovery(user);
  await fomoDiscoveryIdle();

  const row = getDb().prepare(
    'SELECT amount, status, verified_at FROM fomo_positions WHERE fomo_user_id=? AND ca=? AND chain=?',
  ).get(user.id, CA, 'sol') as { amount: number; status: string; verified_at: number };
  assert.equal(row.amount, 123.5);
  assert.equal(row.status, 'active');
  assert.ok(row.verified_at >= Date.now() - 5_000);
  assert.ok(paths.some((path) => path.endsWith(`/trades/${tradeId}`)));
});

test('identity change during trade-detail reconciliation blocks the discovery snapshot write', async () => {
  const user = insertFomoUser({ handle: 'detail-race', user_id: 'stable-detail-race' });
  const tradeId = 'detail-race-trade';
  upsertFomoPosition({
    fomo_user_id: user.id, ca: CA, chain: 'sol', trade_id: tradeId, status: 'open',
    amount: 8, cost_basis_usd: 1, avg_entry_price: 0.125, price_usd: 0.13,
    realized_pnl_usd: 0, unrealized_pnl_usd: 0, fetched_at: Date.now() - 2 * 86_400_000,
  });
  const detailStarted = Promise.withResolvers<void>();
  const detailResponse = Promise.withResolvers<Response>();
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    if (url.endsWith('/balances')) return new Response(JSON.stringify({ success: true, responseObject: { balances: [] } }));
    if (url.endsWith(`/trades/${tradeId}`)) {
      detailStarted.resolve();
      return detailResponse.promise;
    }
    throw new Error(`unexpected FOMO endpoint ${url}`);
  }) as typeof fetch;

  enqueueFomoDiscovery(user);
  const sweep = fomoDiscoverySweep();
  await detailStarted.promise;
  getDb().prepare('UPDATE fomo_users SET user_id=? WHERE id=?').run('replacement-detail-race', user.id);
  detailResponse.resolve(new Response(JSON.stringify({
    success: true,
    responseObject: { trade: {
      networkId: 1399811149, tokenAddress: CA, humanTokenAmount: '123.5',
      avgEntryPrice: 0.1, totalCostBasisUsd: 12,
    } },
  })));
  await sweep;

  const apiHoldings = getDb().prepare('SELECT COUNT(*) AS n FROM fomo_api_holdings WHERE fomo_user_id=?')
    .get(user.id) as { n: number };
  const snapshots = getDb().prepare('SELECT COUNT(*) AS n FROM fomo_api_balance_snapshots WHERE fomo_user_id=?')
    .get(user.id) as { n: number };
  const position = getDb().prepare('SELECT amount FROM fomo_positions WHERE fomo_user_id=? AND ca=?')
    .get(user.id, CA) as { amount: number };
  assert.equal(apiHoldings.n, 0);
  assert.equal(snapshots.n, 0);
  assert.equal(position.amount, 8);
});

test('complete balance omission closes only after trade detail confirms zero', async () => {
  const user = insertFomoUser({ handle: 'detail-close', user_id: 'stable-detail-close' });
  const tradeId = 'verified-closed-trade';
  upsertFomoPosition({
    fomo_user_id: user.id, ca: CA, chain: 'sol', trade_id: tradeId, status: 'open',
    amount: 8, cost_basis_usd: 1, avg_entry_price: 0.125, price_usd: 0.13,
    realized_pnl_usd: 0, unrealized_pnl_usd: 0, fetched_at: Date.now() - 2 * 86_400_000,
  });
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith(`/trades/${tradeId}`)) {
      return new Response(JSON.stringify({
        success: true,
        responseObject: { trade: {
          networkId: 1399811149, tokenAddress: CA, humanTokenAmount: '0',
          totalCostBasisUsd: 12, closedAt: '2026-11-01T00:00:00Z',
        } },
      }));
    }
    throw new Error(`unexpected FOMO endpoint ${url}`);
  }) as typeof fetch;

  await reconcileFomoBalancePositions(user.id, [], Date.now());

  const row = getDb().prepare(
    'SELECT amount, status FROM fomo_positions WHERE fomo_user_id=? AND ca=? AND chain=?',
  ).get(user.id, CA, 'sol') as { amount: number; status: string };
  assert.equal(row.amount, 0);
  assert.equal(row.status, 'closed');
  assert.equal(fomoUserStatsByCa(Date.now()).get(`sol:${CA}`)?.some((entry) => entry.handle === user.handle) ?? false, false);
});

test('failed position detail checks persist a per-CA retry and keep the old balance unknown', async () => {
  const user = insertFomoUser({ handle: 'detail-retry', user_id: 'stable-detail-retry' });
  const tradeId = 'unavailable-detail-trade';
  upsertFomoPosition({
    fomo_user_id: user.id, ca: CA, chain: 'sol', trade_id: tradeId, status: 'open',
    amount: 8, cost_basis_usd: 1, avg_entry_price: 0.125, price_usd: 0.13,
    realized_pnl_usd: 0, unrealized_pnl_usd: 0, fetched_at: Date.now() - 2 * 86_400_000,
  });
  let detailRequests = 0;
  globalThis.fetch = (async () => {
    detailRequests++;
    return new Response('{"error":"unavailable"}', { status: 503 });
  }) as typeof fetch;

  const checkedAt = Date.now();
  await reconcileFomoBalancePositions(user.id, [], checkedAt);
  await reconcileFomoBalancePositions(user.id, [], checkedAt + 1_000);

  const retry = getDb().prepare(
    'SELECT consecutive_failures, next_eligible_at, last_outcome FROM fomo_position_detail_state WHERE fomo_user_id=? AND ca=? AND chain=?',
  ).get(user.id, CA, 'sol') as { consecutive_failures: number; next_eligible_at: number; last_outcome: string };
  assert.equal(detailRequests, 1);
  assert.equal(retry.consecutive_failures, 1);
  assert.equal(retry.last_outcome, 'unavailable');
  assert.ok(retry.next_eligible_at > checkedAt + 1_000);
  const retained = getDb().prepare(
    'SELECT amount FROM fomo_positions WHERE fomo_user_id=? AND ca=? AND chain=?',
  ).get(user.id, CA, 'sol') as { amount: number };
  assert.equal(retained.amount, 8);
});

test('repeated user balance failures enter a forced-scan-proof cooldown and success resets it', async () => {
  const user = insertFomoUser({ handle: 'long-cooldown', user_id: 'stable-long-cooldown' });
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO fomo_api_holdings (fomo_user_id, ca, chain, amount, captured_at)
    VALUES (?, ?, 'sol', 17, ?)
  `).run(user.id, CA, now - 10_000);
  getDb().prepare(`
    INSERT INTO fomo_api_request_state
      (fomo_user_id, endpoint, last_attempt_at, next_eligible_at, consecutive_failures, last_outcome)
    VALUES (?, 'balances', ?, ?, 7, 'http_error')
  `).run(user.id, now - 1_000, now - 1);
  let balanceCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    balanceCalls++;
    return new Response('unavailable', { status: 503 });
  }) as typeof fetch;

  enqueueFomoDiscovery(user, true);
  await fomoDiscoverySweep();

  const quarantined = getDb().prepare(`
    SELECT consecutive_failures, last_outcome, next_eligible_at
      FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'
  `).get(user.id) as { consecutive_failures: number; last_outcome: string; next_eligible_at: number };
  assert.equal(balanceCalls, 1);
  assert.equal(quarantined.consecutive_failures, 8);
  assert.equal(quarantined.last_outcome, 'http_error');
  assert.ok(quarantined.next_eligible_at >= Date.now() + 23 * 60 * 60_000);
  const oldBalance = getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id=? AND ca=?')
    .get(user.id, CA) as { amount: number } | undefined;
  assert.equal(oldBalance?.amount, 17);

  enqueueAllFomoDiscoveries();
  await fomoDiscoverySweep();
  assert.equal(balanceCalls, 1);
  const afterForcedScan = getDb().prepare(
    "SELECT last_outcome, consecutive_failures FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'",
  ).get(user.id) as { last_outcome: string; consecutive_failures: number };
  assert.equal(afterForcedScan.last_outcome, 'http_error');
  assert.equal(afterForcedScan.consecutive_failures, 8);

  getDb().prepare(`
    UPDATE fomo_api_request_state SET next_eligible_at=? WHERE fomo_user_id=? AND endpoint='balances'
  `).run(Date.now() - 1, user.id);
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    balanceCalls++;
    return new Response(JSON.stringify({ success: true, responseObject: { balances: [balance(12)] } }));
  }) as typeof fetch;
  await fomoDiscoverySweep();

  const recovered = getDb().prepare(`
    SELECT consecutive_failures, last_outcome, next_eligible_at
      FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'
  `).get(user.id) as { consecutive_failures: number; last_outcome: string; next_eligible_at: number };
  assert.equal(balanceCalls, 2);
  assert.equal(recovered.consecutive_failures, 0);
  assert.equal(recovered.last_outcome, 'success');
  assert.ok(recovered.next_eligible_at >= Date.now() + 59 * 60_000);
  const updatedBalance = getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id=? AND ca=?')
    .get(user.id, CA) as { amount: number } | undefined;
  assert.equal(updatedBalance?.amount, 12);
});

test('profile rate limit preserves per-user failures and its durable Retry-After gate', async () => {
  const id = '83ea682c-3657-501f-a8d3-3082aa07397f';
  const user = insertFomoUser({ handle: 'profile-rate-limit', user_id: id });
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO fomo_api_request_state
      (fomo_user_id,endpoint,last_attempt_at,next_eligible_at,consecutive_failures,last_outcome)
    VALUES (?,'balances',?,?,7,'http_error')
  `).run(user.id, now - 60_000, now - 1);
  const requests: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    requests.push(new URL(url).pathname);
    if (url.endsWith('/balances')) return new Response('not found', { status: 404 });
    return new Response('rate limited', { status: 429, headers: { 'retry-after': '180' } });
  }) as typeof fetch;

  enqueueFomoDiscovery(user);
  await fomoDiscoverySweep();

  const afterRateLimit = getDb().prepare(`
    SELECT consecutive_failures,last_outcome,next_eligible_at
      FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'
  `).get(user.id) as { consecutive_failures: number; last_outcome: string; next_eligible_at: number };
  assert.deepEqual(requests, [`/v2/users/${id}/balances`, `/v2/users/${id}`]);
  assert.equal(afterRateLimit.consecutive_failures, 7);
  assert.equal(afterRateLimit.last_outcome, 'rate_limited');
  assert.ok(afterRateLimit.next_eligible_at >= now + 179_000);

  enqueueAllFomoDiscoveries();
  await fomoDiscoverySweep();
  const afterForcedQueue = getDb().prepare(`
    SELECT consecutive_failures,next_eligible_at
      FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'
  `).get(user.id) as { consecutive_failures: number; next_eligible_at: number };
  assert.equal(requests.length, 2);
  assert.equal(afterForcedQueue.consecutive_failures, 7);
  assert.equal(afterForcedQueue.next_eligible_at, afterRateLimit.next_eligible_at);
});

test('profile not-found gets a slow durable recheck without deleting the FOMO user or holdings', async () => {
  const id = '83ea682c-3657-501f-a8d3-3082aa07397f';
  const user = insertFomoUser({ handle: 'profile-missing', user_id: id });
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO fomo_api_holdings (fomo_user_id, ca, chain, amount, captured_at)
    VALUES (?, ?, 'sol', 31, ?)
  `).run(user.id, CA, now - 10_000);
  const requests: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    requests.push(new URL(url).pathname);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  enqueueFomoDiscovery(user);
  await fomoDiscoverySweep();

  const state = getDb().prepare(`
    SELECT consecutive_failures,last_outcome,next_eligible_at
      FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'
  `).get(user.id) as { consecutive_failures: number; last_outcome: string; next_eligible_at: number };
  assert.deepEqual(requests, [`/v2/users/${id}/balances`, `/v2/users/${id}`]);
  assert.equal(state.last_outcome, 'profile_not_found');
  assert.equal(state.consecutive_failures, 1);
  assert.ok(state.next_eligible_at >= now + 6 * 86_400_000);
  const userCount = getDb().prepare('SELECT COUNT(*) AS n FROM fomo_users WHERE id=?').get(user.id) as { n: number };
  const retainedBalance = getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id=? AND ca=?')
    .get(user.id, CA) as { amount: number } | undefined;
  assert.equal(userCount.n, 1);
  assert.equal(retainedBalance?.amount, 31);

  enqueueAllFomoDiscoveries();
  await fomoDiscoverySweep();
  assert.equal(requests.length, 2);
  assert.equal((getDb().prepare("SELECT last_outcome FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'")
    .get(user.id) as { last_outcome: string }).last_outcome, 'profile_not_found');
});

test('reported missing user is quarantined without deleting its identity or balance', async () => {
  const user = insertFomoUser({ handle: 'not-found', user_id: 'stable-not-found' });
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO fomo_api_holdings (fomo_user_id, ca, chain, amount, captured_at)
    VALUES (?, ?, 'sol', 31, ?)
  `).run(user.id, CA, now - 10_000);
  let balanceCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    balanceCalls++;
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  enqueueFomoDiscovery(user);
  await fomoDiscoverySweep();

  const state = getDb().prepare(`
    SELECT consecutive_failures, last_outcome, next_eligible_at
      FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'
  `).get(user.id) as { consecutive_failures: number; last_outcome: string; next_eligible_at: number };
  assert.equal(state.last_outcome, 'user_not_found');
  assert.equal(state.consecutive_failures, 1);
  assert.ok(state.next_eligible_at >= Date.now() + 23 * 60 * 60_000);
  const userRows = getDb().prepare('SELECT COUNT(*) AS n FROM fomo_users WHERE id=?').get(user.id) as { n: number };
  const retainedBalance = getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id=? AND ca=?')
    .get(user.id, CA) as { amount: number } | undefined;
  assert.equal(userRows.n, 1);
  assert.equal(retainedBalance?.amount, 31);

  enqueueAllFomoDiscoveries();
  await fomoDiscoverySweep();
  assert.equal(balanceCalls, 1);
  const afterForcedScan = getDb().prepare(
    "SELECT last_outcome FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'",
  ).get(user.id) as { last_outcome: string };
  assert.equal(afterForcedScan.last_outcome, 'user_not_found');
});
