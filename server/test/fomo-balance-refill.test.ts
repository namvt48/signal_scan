import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { getDb, insertFomoTrade, insertFomoUser, insertTrackedCa, open, upsertFomoApiBalanceSnapshot, upsertFomoApiHolding } from '../src/db.js';
import { fomoUserStats, fomoUserStatsByCa } from '../src/signals.js';
import { fomoBalanceRefillSweep } from '../src/poller.js';

const CA = '6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx';
const oldFetch = globalThis.fetch;
const oldUrl = config.fomoProdUrl;
const oldSupportedNetworkIds = config.fomoSupportedNetworkIds;

beforeEach(() => {
  open(':memory:');
  config.fomoProdUrl = 'https://fomo-refill.test';
  getDb().prepare('INSERT INTO token_state (ca, chain, price, market_cap, fetched_at) VALUES (?, ?, ?, ?, ?)')
    .run(CA, 'sol', 0.13, 1e8, Date.now());
});
afterEach(() => {
  globalThis.fetch = oldFetch;
  config.fomoProdUrl = oldUrl;
  config.fomoSupportedNetworkIds = oldSupportedNetworkIds;
  getDb().close();
});

function staleUser(handle = 'ogle') {
  const user = insertFomoUser({ handle, user_id: `stable-${handle}` });
  insertTrackedCa({ address: CA, chain: 'sol', note: '' });
  getDb().prepare(`INSERT INTO fomo_positions
    (fomo_user_id, ca, chain, amount, cost_basis_usd, status, fetched_at)
    VALUES (?, ?, 'sol', 99, 594193.6, 'open', ?)`)
    .run(user.id, CA, Date.now() - 9 * 86_400_000);
  return user;
}

function balance(ca = CA, amount = 1728331.16) {
  return {
    tokenFilterResult: { token: { address: ca, networkId: 1399811149 }, priceUSD: '0.13' },
    userToken: { humanAmountRemaining: amount, totalCostBasisUsd: 594199.96 },
  };
}

function serve(rows: unknown[], paths: string[], status = 200) {
  globalThis.fetch = (async (input) => {
    const url = String(input);
    paths.push(url);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    assert.ok(url.endsWith('/balances'), `refill must not fetch swaps or trade detail: ${url}`);
    return new Response(JSON.stringify({ success: true, responseObject: { balances: rows } }), { status });
  }) as typeof fetch;
}

test('refill restores a long-held balance without a new trade and preserves 24h metrics', async () => {
  const user = staleUser();
  insertFomoTrade({ fomo_user_id: user.id, event_id: 'old-buy', ca: CA, chain: 'sol', type: 'buy', trade_usd: 42, ts: Date.now() - 3 * 86_400_000 });
  const before = getDb().prepare('SELECT * FROM fomo_trades').all();
  const metricsBefore = fomoUserStats(CA, 'sol', Date.now())[0];
  const paths: string[] = [];
  serve([balance()], paths);
  await fomoBalanceRefillSweep();
  const measured = fomoUserStats(CA, 'sol', Date.now())[0];
  assert.equal(measured?.holdingAmount, 1728331.16);
  assert.ok(Math.abs((measured?.balUsd ?? 0) - 1728331.16 * 0.13) < 0.001);
  assert.deepEqual(getDb().prepare('SELECT * FROM fomo_trades').all(), before);
  for (const field of ['buyUsd', 'sellUsd', 'buys', 'sells', 'trades', 'lastTs'] as const) {
    assert.equal(measured?.[field], metricsBefore?.[field], `${field} must not be backfilled`);
  }
  assert.equal(paths.filter((path) => path.endsWith('/balances')).length, 1);
  assert.ok(paths.some((path) => path.endsWith('/v2/users/stable-ogle/balances')));
  await fomoBalanceRefillSweep();
  assert.equal(paths.filter((path) => path.endsWith('/balances')).length, 1, 'successful user is not immediately refetched');
});
test('refill uses the existing handle fallback for users without a stable user ID', async () => {
  const user = staleUser();
  getDb().prepare('UPDATE fomo_users SET user_id = NULL WHERE id = ?').run(user.id);
  const paths: string[] = [];
  serve([balance()], paths);
  await fomoBalanceRefillSweep();
  assert.ok(paths.some((path) => path.endsWith('/v2/users/ogle/balances')));
  assert.equal(fomoUserStats(CA, 'sol', Date.now())[0]?.holdingAmount, 1728331.16);
});


test('refill zero-fills omitted targets from every successful balance response', async () => {
  const user = staleUser();
  const paths: string[] = [];
  serve([], paths);
  await fomoBalanceRefillSweep();
  assert.equal(getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id=? AND ca=? AND chain=?')
    .get(user.id, CA, 'sol')?.amount, 0);
  assert.equal(fomoUserStats(CA, 'sol', Date.now()).find((row) => row.handle === user.handle)?.holdingAmount, 0);
  await fomoBalanceRefillSweep();
  assert.equal(paths.filter((path) => path.endsWith('/balances')).length, 1);
});

test('refill does not zero-fill a chain excluded from the balance request', async () => {
  const user = staleUser('unsupported-chain');
  config.fomoSupportedNetworkIds = [8453];
  serve([], []);
  await fomoBalanceRefillSweep();
  assert.equal(getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id=? AND ca=? AND chain=?')
    .get(user.id, CA, 'sol'), undefined);
  assert.equal(fomoUserStats(CA, 'sol', Date.now()).find((row) => row.handle === user.handle)?.holdingAmount, undefined);
});


test('refill zero-fills omitted targets even when the upstream page is capped', async () => {
  const user = staleUser('capped-page');
  serve(Array.from({ length: 100 }, (_, index) => balance(`untracked-${index}`)), []);
  await fomoBalanceRefillSweep();
  assert.equal(getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id=? AND ca=? AND chain=?')
    .get(user.id, CA, 'sol')?.amount, 0);
  assert.equal(getDb().prepare('SELECT complete FROM fomo_api_balance_snapshots WHERE fomo_user_id=?')
    .get(user.id)?.complete, 0);
});
test('refill accepts an explicitly measured zero and does not replace it with an old positive holding', async () => {
  const user = staleUser();
  getDb().prepare('INSERT INTO fomo_holdings (fomo_user_id, ca, chain, wallet, amount, measured_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(user.id, CA, 'sol', 'old-wallet', 99, Date.now() - 2 * 86_400_000);
  const paths: string[] = [];
  serve([balance(CA, 0)], paths);
  await fomoBalanceRefillSweep();
  assert.equal(getDb().prepare('SELECT amount FROM fomo_api_holdings WHERE fomo_user_id=? AND ca=? AND chain=?')
    .get(user.id, CA, 'sol')?.amount, 0);
  const row = fomoUserStats(CA, 'sol', Date.now()).find((entry) => entry.handle === user.handle);
  assert.equal(row?.holdingAmount, 0);
  assert.equal(row?.balUsd, 0);

});
test('refill verifies a missing stale position through its known trade detail', async () => {
  const user = insertFomoUser({ handle: 'detail-refill', user_id: 'stable-detail-refill' });
  insertTrackedCa({ address: CA, chain: 'sol', note: '' });
  const tradeId = 'detail-refill-trade';
  getDb().prepare(`INSERT INTO fomo_positions
    (fomo_user_id, ca, chain, trade_id, status, amount, cost_basis_usd, fetched_at, verified_at)
    VALUES (?, ?, 'sol', ?, 'open', 8, 1, ?, ?)`)
    .run(user.id, CA, tradeId, Date.now() - 2 * 86_400_000, Date.now() - 2 * 86_400_000);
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

  await fomoBalanceRefillSweep();

  const row = getDb().prepare(
    'SELECT amount, verified_at FROM fomo_positions WHERE fomo_user_id=? AND ca=? AND chain=?',
  ).get(user.id, CA, 'sol') as { amount: number; verified_at: number };
  assert.equal(row.amount, 123.5);
  assert.ok(row.verified_at >= Date.now() - 5_000);
  assert.ok(paths.some((path) => path.endsWith(`/trades/${tradeId}`)));
});

test('identity change during trade-detail reconciliation blocks the refill snapshot write', async () => {
  const user = staleUser('detail-identity-race');
  const tradeId = 'detail-identity-race-trade';
  getDb().prepare('UPDATE fomo_positions SET trade_id=?, verified_at=? WHERE fomo_user_id=? AND ca=?')
    .run(tradeId, Date.now() - 2 * 86_400_000, user.id, CA);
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

  const work = fomoBalanceRefillSweep();
  await detailStarted.promise;
  getDb().prepare('UPDATE fomo_users SET user_id=? WHERE id=?').run('replacement-detail-identity', user.id);
  detailResponse.resolve(new Response(JSON.stringify({
    success: true,
    responseObject: { trade: {
      networkId: 1399811149, tokenAddress: CA, humanTokenAmount: '123.5',
      avgEntryPrice: 0.1, totalCostBasisUsd: 12,
    } },
  })));
  await work;

  const apiHoldings = getDb().prepare('SELECT COUNT(*) AS n FROM fomo_api_holdings WHERE fomo_user_id=?')
    .get(user.id) as { n: number };
  const snapshots = getDb().prepare('SELECT COUNT(*) AS n FROM fomo_api_balance_snapshots WHERE fomo_user_id=?')
    .get(user.id) as { n: number };
  assert.equal(apiHoldings.n, 0);
  assert.equal(snapshots.n, 0);
  const position = getDb().prepare('SELECT amount FROM fomo_positions WHERE fomo_user_id=? AND ca=?')
    .get(user.id, CA) as { amount: number };
  assert.equal(position.amount, 99);
});

test('refill ignores a balance response after the stored user identity changes', async () => {
  const user = staleUser('identity-change');
  const responseGate = Promise.withResolvers<Response>();
  const startedGate = Promise.withResolvers<void>();
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    assert.ok(url.endsWith('/balances'));
    startedGate.resolve();
    return responseGate.promise;
  }) as typeof fetch;
  const work = fomoBalanceRefillSweep();
  await startedGate.promise;
  getDb().prepare('UPDATE fomo_users SET user_id=? WHERE id=?').run('replacement-identity', user.id);
  responseGate.resolve(new Response(JSON.stringify({ success: true, responseObject: { balances: [balance()] } })));
  await work;
  assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM fomo_api_holdings WHERE fomo_user_id=?').get(user.id) as { n: number }).n, 0);
});

test('concurrent refill sweeps request one balance page per user', async () => {
  staleUser();
  const paths: string[] = [];
  serve([balance()], paths);
  await Promise.all([fomoBalanceRefillSweep(), fomoBalanceRefillSweep()]);
  assert.equal(paths.filter((path) => path.endsWith('/balances')).length, 1);
  assert.equal(fomoUserStats(CA, 'sol', Date.now())[0]?.holdingAmount, 1728331.16);
});

test('rate-limited refill preserves unknown balance and respects persisted retry time', async () => {
  const user = staleUser();
  const paths: string[] = [];
  serve([], paths, 429);
  await fomoBalanceRefillSweep();
  assert.equal(fomoUserStats(CA, 'sol', Date.now())[0]?.holdingAmount, undefined);
  const state = getDb().prepare("SELECT next_eligible_at, last_outcome FROM fomo_api_request_state WHERE fomo_user_id = ? AND endpoint = 'balances'")
    .get(user.id) as { next_eligible_at: number; last_outcome: string };
  assert.equal(state.last_outcome, 'rate_limited');
  assert.ok(state.next_eligible_at > Date.now());
  await fomoBalanceRefillSweep();
  assert.equal(paths.filter((path) => path.endsWith('/balances')).length, 1);
});

test('positive FOMO balance snapshot creates dashboard membership without trade or position', () => {
  const user = insertFomoUser({ handle: 'legacy-holder', user_id: 'legacy-holder-id' });
  insertTrackedCa({ address: CA, chain: 'sol', note: '' });
  const capturedAt = Date.now();
  upsertFomoApiHolding({
    fomo_user_id: user.id,
    ca: CA,
    chain: 'sol',
    amount: 77,
    pct: null,
    captured_at: capturedAt,
  });
  upsertFomoApiBalanceSnapshot({
    fomo_user_id: user.id,
    checked_at: capturedAt,
    captured_at: capturedAt,
    complete: 1,
    truncated: 0,
    available: 1,
  });

  const member = fomoUserStats(CA, 'sol', Date.now()).find((row) => row.handle === user.handle);
  assert.equal(member?.holdingAmount, 77);
  assert.equal(member?.buys, 0);
  assert.equal(member?.sells, 0);
  assert.equal(member?.trades, 0);
  const batchMember = fomoUserStatsByCa(Date.now()).get(`sol:${CA}`)?.find((row) => row.handle === user.handle);
  assert.equal(batchMember?.holdingAmount, 77);
  assert.equal(batchMember?.buys, 0);
  assert.equal(batchMember?.trades, 0);
});

test('refill applies the same durable long cooldown and retains the stale position', async () => {
  const user = staleUser('repeated-failure');
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO fomo_api_request_state
      (fomo_user_id, endpoint, last_attempt_at, next_eligible_at, consecutive_failures, last_outcome)
    VALUES (?, 'balances', ?, ?, 7, 'http_error')
  `).run(user.id, now - 1_000, now - 1);
  const paths: string[] = [];
  serve([], paths, 503);

  await fomoBalanceRefillSweep();

  const state = getDb().prepare(`
    SELECT consecutive_failures, last_outcome, next_eligible_at
      FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'
  `).get(user.id) as { consecutive_failures: number; last_outcome: string; next_eligible_at: number };
  assert.equal(paths.filter((path) => path.endsWith('/balances')).length, 1);
  assert.equal(state.consecutive_failures, 8);
  assert.equal(state.last_outcome, 'http_error');
  assert.ok(state.next_eligible_at >= Date.now() + 23 * 60 * 60_000);
  const retained = getDb().prepare('SELECT amount FROM fomo_positions WHERE fomo_user_id=? AND ca=?')
    .get(user.id, CA) as { amount: number } | undefined;
  assert.equal(retained?.amount, 99);

  await fomoBalanceRefillSweep();
  assert.equal(paths.filter((path) => path.endsWith('/balances')).length, 1);
});
