import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/api.js';
import { config } from '../src/config.js';
import { getDb, open, saveMetricPollResponse } from '../src/db.js';
import { cacheGmgnFw } from '../src/gmgn-fw.js';
import { createTestAuth } from './auth-testkit.js';

const CA = 'detail-api-fixture-ca';
let server: Server;
let base = '';
let viewer = '';

before(async () => {
  open(':memory:');
  const db = getDb();
  const now = Date.now();
  db.prepare(`INSERT INTO token_state
    (ca, chain, price, supply, holders, nansen_holders, nansen_fresh_pct, nansen_t100_pct, nansen_median_usd)
    VALUES (?, 'sol', 2.5, 1000000, 120, 123, 15, 70, 22)`)
    .run(CA);
  cacheGmgnFw(CA, 'sol', now, 0);
  const insertSnapshot = db.prepare(
    'INSERT INTO holder_snapshots (ca, chain, taken_at, holders_json) VALUES (?, \'sol\', ?, ?)',
  );
  insertSnapshot.run(CA, now - 60 * 60_000, JSON.stringify([
    { address: 'holder-one', amountPct: 0.25, addrType: 1, isNew: true, usdValue: 500_000 },
  ]));
  insertSnapshot.run(CA, now - 30 * 60_000, JSON.stringify([
    { address: 'holder-one', amountPct: 0.3, addrType: 2, isNew: false, usdValue: 750_000 },
  ]));

  const auth = await createTestAuth();
  viewer = await auth.bearer(auth.viewerEmail);
  server = createApp('token-detail-api-test', auth.deps).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

test('authenticated dashboard detail returns persisted metrics and holder rows', async () => {
  const response = await fetch(`${base}/api/tokens/sol/${CA}/detail`, { headers: { authorization: viewer } });
  assert.equal(response.status, 200);
  const detail = await response.json() as {
    price: number;
    supply: number;
    holders: number;
    freshSupplyPct: number;
    gmgnFreshPct: number;
    gmgnFreshCurrent: boolean;
    top100SupplyPct: number;
    medianHolderUsd: number;
    top100: { address: string; percentOwnership: number; balance: number; balanceUsd: number; isNew: boolean }[];
  };
  assert.deepEqual(
    [detail.price, detail.supply, detail.holders, detail.gmgnFreshPct, detail.top100SupplyPct, detail.medianHolderUsd],
    [2.5, 1_000_000, 123, 0, 70, 22],
  );
  assert.equal(detail.gmgnFreshCurrent, true);
  assert.equal(detail.freshSupplyPct, undefined);
  assert.equal('gmgnFreshSupplyGapPct' in detail, false);
  assert.deepEqual(detail.top100[0], {
    address: 'holder-one',
    percentOwnership: 30,
    balance: 300_000,
    balanceUsd: 750_000,
    addrType: 2,
    isNew: false,
  });
});

test('dashboard balance chart returns stored snapshots without requesting a crawl', async () => {
  const response = await fetch(`${base}/api/tokens/sol/${CA}/balance-chart?window=day`, { headers: { authorization: viewer } });
  assert.equal(response.status, 200);
  const chart = await response.json() as { source: string; points: { total: number; totalUsd?: number }[] };
  assert.equal(chart.source, 'snapshots');
  assert.deepEqual(chart.points.map((point) => point.total), [250_000, 300_000]);
  assert.deepEqual(chart.points.map((point) => point.totalUsd), [500_000, 750_000]);
});

test('dashboard detail endpoints require authentication and validate chain', async () => {
  assert.equal((await fetch(`${base}/api/tokens/sol/${CA}/detail`)).status, 401);
  assert.equal((await fetch(`${base}/api/tokens/sol/${CA}/balance-chart`)).status, 401);
  const invalid = await fetch(`${base}/api/tokens/not-a-chain/${CA}/detail`, { headers: { authorization: viewer } });
  assert.equal(invalid.status, 400);
});

test('authenticated detail labels a native estimate instead of serving a bare percentage', async t => {
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  const now = Date.now() - 1; // Both successive snapshots are in the past when the route reads them.
  saveMetricPollResponse(CA, 'sol', 'solanaFw', now, now, { history: [], unresolvedSupplyPct: 0,
    estimatedHistory: [{ t: now, value: 10, supplyGapPct: 1.25 }] });
  const response = await fetch(`${base}/api/tokens/sol/${CA}/detail`, { headers: { authorization: viewer } });
  assert.equal(response.status, 200);
  const detail = await response.json() as { gmgnFreshPct: number; gmgnFreshSupplyGapPct?: number };
  assert.equal(detail.gmgnFreshPct, 10);
  assert.equal(detail.gmgnFreshSupplyGapPct, 1.25);
  const age = { unresolvedSupplyPct: 0.0099, ageUpperPct: 10.01, supplyGapPct: 1 };
  saveMetricPollResponse(CA, 'sol', 'solanaFw', now + 1, now + 1, { history: [], pct: 10, ...age,
    estimatedHistory: [{ t: now + 1, value: 10, ...age }] });
  const ageResponse = await fetch(`${base}/api/tokens/sol/${CA}/detail`, { headers: { authorization: viewer } });
  assert.equal(ageResponse.status, 200);
  const ageDetail = await ageResponse.json();
  assert.equal(ageDetail.gmgnFreshPct, 10);
  assert.equal(ageDetail.gmgnFreshAgeUpperPct, 10.01);
  assert.equal(ageDetail.gmgnFreshUnresolvedSupplyPct, 0.0099);
  assert.equal(ageDetail.gmgnFreshSupplyGapPct, 1);
});
