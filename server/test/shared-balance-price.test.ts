import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { getDb, insertFomoUser, insertTrackedCa, insertWallet, open, upsertFomoPosition } from '../src/db.js';
import { replaceWalletBalances, upsertTokenInfo } from '../src/ingest.js';
import { assembleSignals, fomoUserStats, fomoUserStatsByCa, trackedWalletStats, trackedWalletStatsByCa } from '../src/signals.js';
import type { Chain } from '../src/shared/chain.js';

const now = Date.parse('2026-11-04T08:00:00Z');
const ca = 'shared-price-ca';

beforeEach(() => open(':memory:'));

function quote(chain: Chain, price: number) {
  upsertTokenInfo({ ca, chain, price, marketCap: 1000, supply: 10000, holders: 100,
    volume24h: 100, buyVol24h: 60, sellVol24h: 40, liquidity: 1000, freshCount: 10, top10Rate: 0.1 });
}

function members(chain: Chain) {
  insertTrackedCa({ address: ca, chain, note: '', entryUsd: 100 });
  const wallet = insertWallet({ address: `wallet-${chain}`, name: `wallet-${chain}`, tags: [], chain, source: 'test' });
  replaceWalletBalances(wallet.id, chain, [{ ca, amount: 100 }]);
  for (const [handle, price] of [['first', 0.2], ['second', 0.3]] as const) {
    const user = insertFomoUser({ handle: `@${handle}-${chain}` });
    upsertFomoPosition({ fomo_user_id: user.id, ca, chain, trade_id: null, status: 'open', amount: 100,
      price_usd: price, cost_basis_usd: 5, avg_entry_price: 0.05, realized_pnl_usd: 0, unrealized_pnl_usd: 0, fetched_at: now });
  }
}

function assertValues(chain: Chain, expected: number | undefined) {
  const native = trackedWalletStats(ca, chain, now);
  const fomo = fomoUserStats(ca, chain, now);
  assert.equal(native[0]?.holdingAmount, 100);
  assert.equal(native[0]?.balUsd, expected, `native ${chain}`);
  assert.equal(fomo.length, 2);
  for (const user of fomo) {
    assert.equal(user.holdingAmount, 100);
    assert.equal(user.balUsd, expected, `${chain}:${user.handle}`);
    assert.equal(user.holdingPct, expected === undefined ? undefined : expected / 10);
    assert.equal(user.buyUsd, 0, 'position cost basis must not become trade spend');
  }
  assert.deepEqual(trackedWalletStatsByCa(now).get(`${chain}:${ca}`), native);
  assert.deepEqual(fomoUserStatsByCa(now).get(`${chain}:${ca}`), fomo);
  const signal = assembleSignals(now, true).find((row) => row.ca === ca && row.chain === chain)!;
  assert.deepEqual(signal.trackedWallets, native);
  assert.deepEqual(signal.fomoUsers, fomo);
}

test('assembleSignals keeps wallet and FOMO balances on one quote across a concurrent update', () => {
  const directory = mkdtempSync(join(tmpdir(), 'shared-balance-price-'));
  const marketDbPath = join(directory, 'market.db');
  let writer: Database.Database | undefined;
  try {
    getDb().close();
    open(marketDbPath);
    quote('sol', 0.1);
    getDb().close();
    writer = new Database(marketDbPath);
    writer.pragma('journal_mode = WAL');
    open(':memory:', marketDbPath);
    members('sol');

    let changed = false;
    const db = getDb();
    const originalPrepare = db.prepare.bind(db);
    Object.defineProperty(db, 'prepare', {
      configurable: true,
      value: (...args: Parameters<typeof db.prepare>) => {
        const [sql] = args;
        if (!changed && sql.includes('JOIN fomo_users u ON')) {
          changed = true;
          writer!.prepare('UPDATE token_state SET price = ?, market_cap = ? WHERE ca = ? AND chain = ?')
            .run(0.5, 1000, ca, 'sol');
        }
        return originalPrepare(...args);
      },
    });

    const signal = assembleSignals(now, true).find((row) => row.ca === ca && row.chain === 'sol');
    assert.equal(changed, true, 'writer commits after wallet aggregation and before FOMO aggregation');
    assert.ok(signal);
    assert.equal(signal.trackedWallets[0]?.balUsd, 10);
    assert.equal(signal.fomoUsers.length, 2);
    for (const user of signal.fomoUsers) assert.equal(user.balUsd, 10, user.handle);
  } finally {
    getDb().close();
    writer?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('all wallet and FOMO balances revalue with one CA price without refreshing amounts', () => {
  quote('sol', 0.1);
  members('sol');
  quote('base', 0.4);
  members('base');
  assertValues('sol', 10);
  assertValues('base', 40);
  quote('sol', 0.5);
  // A stale persisted valuation must never override the current shared quote.
  getDb().prepare('UPDATE wallet_token_state SET balance_usd = 7 WHERE chain = ?').run('sol');
  assertValues('sol', 50);
  assertValues('base', 40);
  assert.deepEqual(getDb().prepare('SELECT DISTINCT cost_basis_usd FROM fomo_positions').all(), [{ cost_basis_usd: 5 }]);
});

test('missing common price does not fall back to member-specific prices; measured zero remains zero', () => {
  quote('sol', 0.1);
  members('sol');
  getDb().prepare('UPDATE token_state SET price = NULL WHERE ca = ? AND chain = ?').run(ca, 'sol');
  assertValues('sol', undefined);
  getDb().prepare('UPDATE wallet_token_state SET token_amount = 0').run();
  getDb().prepare('UPDATE fomo_positions SET amount = 0').run();
  for (const user of fomoUserStats(ca, 'sol', now)) assert.equal(user.balUsd, 0);
});
