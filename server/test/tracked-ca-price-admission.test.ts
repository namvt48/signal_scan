import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { findTrackedCa, getDb, insertTrackedCa, insertWallet, open, pruneOverpricedTrackedCas, reactivateTrackedCa } from '../src/db.js';
import { updateTokenMetrics } from '../src/ingest.js';

before(() => open(':memory:'));

test('tracked CA admission allows unknown and exact-$5 prices, rejects >$5 and cannot reactivate it', () => {
  insertTrackedCa({ address: 'unknown-price-ca', chain: 'sol', note: '' });
  updateTokenMetrics('exact-five-ca', 'sol', { price: 5 });
  insertTrackedCa({ address: 'exact-five-ca', chain: 'sol', note: '' });
  updateTokenMetrics('above-five-ca', 'sol', { price: 5.01 });
  assert.throws(() => insertTrackedCa({ address: 'above-five-ca', chain: 'sol', note: '' }), /price exceeds \$5/);

  const old = insertTrackedCa({ address: 'reactivate-above-five-ca', chain: 'sol', note: '' });
  getDb().prepare("UPDATE tracked_cas SET status = 'inactive' WHERE id = ?").run(old.id);
  updateTokenMetrics('reactivate-above-five-ca', 'sol', { price: 6 });
  assert.equal(reactivateTrackedCa('reactivate-above-five-ca', 'sol'), undefined);
});

test('trusted price updates prune only matching tracked rows and preserve trade audit rows', () => {
  const row = insertTrackedCa({ address: 'prune-above-five-ca', chain: 'sol', note: '' });
  const wallet = insertWallet({ address: 'audit-wallet-address', name: 'Audit wallet', tags: [], chain: 'sol', source: 'test' });
  getDb().prepare(`INSERT INTO wallet_trades (wallet_id, tx, ts, side, ca, chain, amount_usd, price, source)
    VALUES (?, 'audit-tx', 1, 'buy', ?, 'sol', 10, 1, 'watch')`).run(wallet.id, row.address);
  updateTokenMetrics(row.address, 'sol', { price: 5.01 });
  assert.equal(findTrackedCa(row.address, 'sol', true), undefined);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM wallet_trades WHERE tx = 'audit-tx'").get()?.n, 1);

  const exact = insertTrackedCa({ address: 'prune-exact-five-ca', chain: 'sol', note: '' });
  updateTokenMetrics(exact.address, 'sol', { price: 5 });
  assert.ok(findTrackedCa(exact.address, 'sol'));
  insertTrackedCa({ address: 'historical-high-price-ca', chain: 'sol', note: '' });
  updateTokenMetrics('historical-high-price-ca', 'sol', { price: 7 });
  assert.equal(pruneOverpricedTrackedCas(), 0);
});
