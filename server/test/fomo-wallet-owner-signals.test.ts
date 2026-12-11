import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { config } from '../src/config.js';
import { getDb, insertFomoTrade, insertFomoUser, insertFomoUserWallet, insertTrackedCa, insertWallet, open } from '../src/db.js';
import { insertTrades, upsertTokenInfo } from '../src/ingest.js';
import { thresholdDefaults, updateThresholds } from '../src/settings.js';
import type { Chain } from '../src/shared/chain.js';
import { alertSignalMetadata, assembleSignals, assembleTrackedCaSignal } from '../src/signals.js';
import { reconcileSolWallets } from '../src/sol-wallet-sync.js';

const NOW = Date.UTC(2026, 10, 3);
const CA = 'owner-test-ca';
const A = '3aR2xbqmWd8vxkFNraWMCYb6vUEgLvW4bJTo7bjWGdAu';
const B = '3bzaJd5yZG73EVDz8xosQb7gfZm2LN5auFGh6wnP1n1f';
const originalShowFomo = config.showFomo;
beforeEach(() => {
  open(':memory:');
  config.showFomo = true;
  updateThresholds({ ...thresholdDefaults(), minUsd: 0 });
});
afterEach(() => { config.showFomo = originalShowFomo; getDb().close(); });

function track(chain: Chain, ca = CA) {
  insertTrackedCa({ address: ca, chain, note: '', entryUsd: 200 });
  upsertTokenInfo({ chain, ca, price: 1, holders: 10, volume24h: 5000, buyVol24h: 3000,
    sellVol24h: 2000, marketCap: 1e6, liquidity: 5e4, supply: 1e9, freshCount: 1, top10Rate: 0.2 });
}
function buyNative(chain: Chain, address: string, name: string, cas = [CA]) {
  const wallet = insertWallet({ chain, address, name, tags: [], source: 'manual' });
  for (const ca of cas) insertTrades(wallet.id, [{ tx: `${wallet.id}:${ca}`, ca, chain, side: 'buy',
    amountUsd: 10, price: 1, ts: NOW - 1000 }], 'watch');
}
function buyFomo(id: string, chain: Chain, ca = CA) {
  insertFomoTrade({ fomo_user_id: id, event_id: `${id}:${chain}:${ca}`, chain, ca, type: 'buy', trade_usd: 25, ts: NOW - 2000 });
}

test('linked native wallets replace the FOMO member only on the same CA, even after source rename and reactivation', () => {
  const otherCa = 'owner-other-ca';
  track('sol'); track('sol', otherCa);
  const owner = insertFomoUser({ handle: '@owner', wallet_solana: A });
  buyFomo(owner.id, 'sol');
  for (const address of [A, B]) {
    insertFomoUserWallet({ fomo_user_id: owner.id, chain: 'sol', address });
    buyNative('sol', address, address, [CA, otherCa]);
  }
  reconcileSolWallets([{ address: A, name: 'new A' }]);
  reconcileSolWallets([{ address: A, name: 'new A' }, { address: B, name: 'returned B' }]);
  const batch = assembleSignals(NOW, true).find((row) => row.ca === CA);
  const focus = assembleTrackedCaSignal(CA, 'sol', NOW);
  for (const row of [batch, focus]) {
    assert.ok(row);
    assert.deepEqual(row.trackedWallets.map((w) => w.name).sort(), ['new A', 'returned B']);
    assert.deepEqual(row.fomoUsers, []);
    assert.equal(row.trackedInflow, 20);
  }
  const alert = alertSignalMetadata([{ chain: 'sol', ca: CA }], NOW).get(`sol:${CA}`);
  assert.deepEqual(alert?.tracked, { count: 2, wallets: { names: ['new A', 'returned B'], total: 2 }, fomoUsers: { names: [], total: 0 } });
  assert.deepEqual(assembleTrackedCaSignal(otherCa, 'sol', NOW)?.trackedWallets.map((w) => w.name).sort(), ['new A', 'returned B']);
  config.showFomo = false;
  assert.equal(assembleTrackedCaSignal(CA, 'sol', NOW)?.trackedInflow, 20);
});

test('ambiguous claims, case-distinct SOL addresses and lookalike FOMO handles do not hide unrelated FOMO users', () => {
  track('sol');
  const owner = insertFomoUser({ handle: '@owner', wallet_solana: A });
  const solo = '8k1BPp8pCxq7RJxxBz3BUxvBjsfjhkHKnhr2WSQABGM9';
  const other = insertFomoUser({ handle: 'owner', wallet_solana: solo });
  buyFomo(other.id, 'sol');
  insertFomoUserWallet({ fomo_user_id: other.id, chain: 'sol', address: A });
  insertFomoUserWallet({ fomo_user_id: owner.id, chain: 'sol', address: B });
  buyNative('sol', A, 'ambiguous'); buyNative('sol', B, 'absent owner');
  buyNative('sol', solo, 'present owner'); buyNative('sol', solo.toLowerCase(), 'different address');
  const row = assembleTrackedCaSignal(CA, 'sol', NOW);
  assert.deepEqual(row?.trackedWallets.map((w) => w.name).sort(), ['absent owner', 'ambiguous', 'different address', 'present owner']);
  assert.deepEqual(row?.fomoUsers, []);
  assert.equal(row?.trackedInflow, 40);
});

test('EVM primary addresses fold case; additional addresses are limited to their linked network', () => {
  const primary = `0x${'Ab'.repeat(20)}`, extra = `0x${'Cd'.repeat(20)}`;
  const owner = insertFomoUser({ handle: 'evm', wallet_evm: primary });
  insertFomoUserWallet({ fomo_user_id: owner.id, chain: 'base', address: extra });
  for (const chain of ['base', 'eth'] as const) {
    track(chain); buyFomo(owner.id, chain);
    buyNative(chain, extra.toLowerCase(), 'extra');
  }
  assert.deepEqual(assembleTrackedCaSignal(CA, 'base', NOW)?.fomoUsers, []);
  assert.deepEqual(assembleTrackedCaSignal(CA, 'eth', NOW)?.fomoUsers.map((u) => u.handle), ['evm']);
});
