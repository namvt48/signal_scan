import test from 'node:test';
import assert from 'node:assert/strict';
import { open, getDb, insertWallet } from '../src/db.js';
import { insertTrades, updateTokenMetrics } from '../src/ingest.js';
import {
  backfillUnpricedWalletTrades,
  clearLivePriceCache,
  lookupLiveFallbackPrice,
  type PriceBatchFetcher,
} from '../src/trade-valuation.js';

test('lookupLiveFallbackPrice: caches hit & miss for 60s, skips >2h trades, and respects timeout', async () => {
  clearLivePriceCache();
  const now = 1_796_900_000_000;
  let calls = 0;
  const fetcher: PriceBatchFetcher = async (cas) => {
    calls++;
    const map = new Map();
    if (cas.includes('MintLive111111111111111111111111111111111111')) {
      map.set('MintLive111111111111111111111111111111111111', { price: 0.25 });
    }
    return map;
  };

  // Hit + RAM cache
  const first = await lookupLiveFallbackPrice('MintLive111111111111111111111111111111111111', 'sol', now - 5_000, { now, fetcher });
  assert.deepEqual(first, { price: 0.25, at: now });
  assert.equal(calls, 1);

  const second = await lookupLiveFallbackPrice('MintLive111111111111111111111111111111111111', 'sol', now - 1_000, { now: now + 30_000, fetcher });
  assert.deepEqual(second, { price: 0.25, at: now });
  assert.equal(calls, 1, 'cached hit should not re-fetch within 60s');

  // Negative miss cached
  const miss1 = await lookupLiveFallbackPrice('MintDead111111111111111111111111111111111111', 'sol', now - 5_000, { now, fetcher });
  assert.equal(miss1, null);
  assert.equal(calls, 2);
  const miss2 = await lookupLiveFallbackPrice('MintDead111111111111111111111111111111111111', 'sol', now - 5_000, { now: now + 10_000, fetcher });
  assert.equal(miss2, null);
  assert.equal(calls, 2, 'negative miss should be cached for 60s');

  // Old trade (>2h) skipped without calling fetcher
  const old = await lookupLiveFallbackPrice('MintOld1111111111111111111111111111111111111', 'sol', now - 3 * 3600_000, { now, fetcher });
  assert.equal(old, null);
  assert.equal(calls, 2);

  // Timeout returns null cleanly
  const slowFetcher: PriceBatchFetcher = () => new Promise(() => {});
  const timedOut = await lookupLiveFallbackPrice('MintSlow111111111111111111111111111111111111', 'sol', now - 1_000, {
    now,
    timeoutMs: 25,
    fetcher: slowFetcher,
  });
  assert.equal(timedOut, null);
});

test('backfillUnpricedWalletTrades: fills via sibling trade, token_state, and DexScreener batch', async () => {
  open(':memory:');
  clearLivePriceCache();

  const db = getDb();
  const w = insertWallet({ name: 'TestW', address: 'WalletAddr111111111111111111111111111111111', chain: 'sol', tags: [], source: 'manual' });
  const now = 1_796_900_000_000;

  const caSibling = 'CaSibling1111111111111111111111111111111111';
  const caState = 'CaState111111111111111111111111111111111111';
  const caDex = 'CaDex11111111111111111111111111111111111111';
  const caNoAmt = 'CaNoAmt111111111111111111111111111111111111';

  // Priced sibling trade 5m after the unpriced trade
  insertTrades(w.id, [
    { tx: 'tx-sib-unpriced', ts: now - 10 * 60_000, side: 'sell', ca: caSibling, chain: 'sol', amountUsd: null, price: null, tokenAmount: 1000 },
    { tx: 'tx-sib-priced', ts: now - 5 * 60_000, side: 'buy', ca: caSibling, chain: 'sol', amountUsd: 500, price: 0.5, tokenAmount: 1000, valuationSource: 'route', priceAt: now - 5 * 60_000 },
    { tx: 'tx-state-unpriced', ts: now - 8 * 60_000, side: 'sell', ca: caState, chain: 'sol', amountUsd: null, price: null, tokenAmount: 200 },
    { tx: 'tx-dex-unpriced', ts: now - 6 * 60_000, side: 'buy', ca: caDex, chain: 'sol', amountUsd: null, price: null, tokenAmount: 50 },
    { tx: 'tx-no-token-amount', ts: now - 4 * 60_000, side: 'sell', ca: caNoAmt, chain: 'sol', amountUsd: null, price: null, tokenAmount: null },
  ], 'watch');

  // Seed token_state for caState
  updateTokenMetrics(caState, 'sol', { price: 1.5 });
  db.prepare(`UPDATE token_state SET price_updated_at = ? WHERE ca = ? AND chain = 'sol'`).run(now - 7 * 60_000, caState);

  let dexAsked: string[] = [];
  const fetcher: PriceBatchFetcher = async (cas) => {
    dexAsked = [...cas];
    return new Map([[caDex, { price: 4.0 }]]);
  };

  const res = await backfillUnpricedWalletTrades({ now, fetcher });
  assert.deepEqual(res, { scanned: 3, filled: 3, bySibling: 1, byState: 1, byDex: 1 });
  assert.deepEqual(dexAsked, [caDex]);

  const byTx = new Map(
    (db.prepare('SELECT tx, amount_usd, price, valuation_source FROM wallet_trades').all() as Array<{
      tx: string;
      amount_usd: number | null;
      price: number | null;
      valuation_source: string | null;
    }>).map((r) => [r.tx, r]),
  );

  assert.equal(byTx.get('tx-sib-unpriced')?.amount_usd, 500);
  assert.equal(byTx.get('tx-sib-unpriced')?.price, 0.5);
  assert.equal(byTx.get('tx-sib-unpriced')?.valuation_source, 'cache');

  assert.equal(byTx.get('tx-state-unpriced')?.amount_usd, 300);
  assert.equal(byTx.get('tx-state-unpriced')?.price, 1.5);

  assert.equal(byTx.get('tx-dex-unpriced')?.amount_usd, 200);
  assert.equal(byTx.get('tx-dex-unpriced')?.price, 4.0);

  // Row without token_amount remains untouched
  assert.equal(byTx.get('tx-no-token-amount')?.amount_usd, null);
});
