import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { getDb, insertFomoUser, insertTrackedCa, open, upsertFomoPosition, upsertFomoApiHolding, upsertFomoApiBalanceSnapshot } from '../src/db.js';
import { reconcileFomoBalancePositions } from '../src/fomo-position-reconciliation.js';
import { fomoDiscoverySweep, stopFomoDiscovery } from '../src/fomo-balance-discovery.js';

const CA = 'reconciliation-race-ca';
const oldFetch = globalThis.fetch;
const oldUrl = config.fomoProdUrl;
const TRADE = 'known-position-id';

beforeEach(() => {
  open(':memory:');
  config.fomoProdUrl = 'https://reconciliation-races.test';
  insertTrackedCa({ address: CA, chain: 'sol', note: '' });
});
afterEach(() => {
  stopFomoDiscovery();
  globalThis.fetch = oldFetch;
  config.fomoProdUrl = oldUrl;
  getDb().close();
});

function seedUser() {
  const user = insertFomoUser({ handle: 'race-user', user_id: 'stable-race-user' });
  upsertFomoPosition({
    fomo_user_id: user.id, ca: CA, chain: 'sol', trade_id: TRADE, status: 'open',
    amount: 8, cost_basis_usd: 1, avg_entry_price: 0.125, price_usd: 0.13,
    realized_pnl_usd: null, unrealized_pnl_usd: null, fetched_at: Date.now() - 2 * 86_400_000,
  });
  return user;
}

function closedDetail() {
  return new Response(JSON.stringify({ success: true, responseObject: { trade: {
    networkId: 1399811149, tokenAddress: CA, humanTokenAmount: '0',
    closedAt: '2026-11-01T00:00:00Z',
  } } }));
}

for (const change of ['identity', 'new-trade-id', 'new-measurement', 'new-buy', 'newer-snapshot', 'untracked'] as const) {
  test(`late detail cannot overwrite ${change} during the request`, async () => {
    const user = seedUser();
    const checkedAt = Date.now();
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = async () => {
      started.resolve();
      return response.promise;
    };
    const work = reconcileFomoBalancePositions(user.id, [], checkedAt);
    await started.promise;
    const db = getDb();
    if (change === 'identity') db.prepare('UPDATE fomo_users SET user_id=? WHERE id=?').run('different-user', user.id);
    if (change === 'new-trade-id') db.prepare('UPDATE fomo_positions SET trade_id=? WHERE fomo_user_id=?').run('replacement-position', user.id);
    if (change === 'new-measurement') db.prepare('UPDATE fomo_positions SET amount=?,verified_at=? WHERE fomo_user_id=?').run(99, checkedAt + 1, user.id);
    if (change === 'new-buy') db.prepare(`INSERT INTO fomo_trades
      (fomo_user_id,event_id,ca,chain,type,trade_usd,ts,created_at)
      VALUES (?,?,?,'sol','buy',40,?,?)`).run(user.id, 'new-buy-during-detail', CA, checkedAt + 1, checkedAt + 1);
    if (change === 'newer-snapshot') {
      const capturedAt = Date.now() + 10_000;
      upsertFomoApiBalanceSnapshot({
        fomo_user_id: user.id, checked_at: capturedAt, captured_at: capturedAt,
        complete: 0, truncated: 1, available: 1,
      });
    }
    if (change === 'untracked') db.prepare("UPDATE tracked_cas SET status='inactive' WHERE address=? AND chain='sol'").run(CA);
    response.resolve(closedDetail());
    await work;
    const row = db.prepare('SELECT amount,status,trade_id FROM fomo_positions WHERE fomo_user_id=? AND ca=? AND chain=?')
      .get(user.id, CA, 'sol') as { amount: number; status: string; trade_id: string };
    assert.equal(row.status, 'open');
    assert.equal(row.amount, change === 'new-measurement' ? 99 : 8);
    assert.equal(row.trade_id, change === 'new-trade-id' ? 'replacement-position' : TRADE);
    const retry = db.prepare('SELECT next_eligible_at, last_outcome FROM fomo_position_detail_state WHERE fomo_user_id=? AND ca=? AND chain=?')
      .get(user.id, CA, 'sol') as { next_eligible_at: number; last_outcome: string };
    assert.equal(retry.last_outcome, 'superseded');
    assert.ok(retry.next_eligible_at > Date.now() && retry.next_eligible_at - Date.now() < 65_000);
  });
}

test('a rate-limited balance response does not issue another detail request', async () => {
  const user = seedUser();
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/health')) return new Response('{"ok":true}');
    if (url.endsWith('/balances')) return new Response('{"error":"limited"}', { status: 429, headers: { 'retry-after': '120' } });
    return closedDetail();
  };
  await fomoDiscoverySweep();
  assert.equal(calls.filter((url) => url.endsWith('/balances')).length, 1);
  assert.deepEqual(calls.filter((url) => url.includes('/trades/')), []);
  const state = getDb().prepare("SELECT next_eligible_at, last_outcome FROM fomo_api_request_state WHERE fomo_user_id=? AND endpoint='balances'")
    .get(user.id) as { next_eligible_at: number; last_outcome: string };
  assert.equal(state.last_outcome, 'rate_limited');
  assert.ok(state.next_eligible_at > Date.now());
});

test('a positive API measurement newer than the request fences a closed detail', async () => {
  const user = seedUser();
  const checkedAt = Date.now();
  globalThis.fetch = async () => {
    upsertFomoApiHolding({ fomo_user_id: user.id, ca: CA, chain: 'sol', amount: 50, pct: null, captured_at: Date.now() + 10_000 });
    return closedDetail();
  };
  await reconcileFomoBalancePositions(user.id, [], checkedAt);
  const row = getDb().prepare('SELECT amount,status FROM fomo_positions WHERE fomo_user_id=? AND ca=? AND chain=?')
    .get(user.id, CA, 'sol') as { amount: number; status: string };
  assert.equal(row.status, 'open');
  assert.equal(row.amount, 8);
});
