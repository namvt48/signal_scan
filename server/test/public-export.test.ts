import type { PublicSnapshot } from '../src/public-api-contract.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/api.js';
import { appendAlertMetricObservation, getDb, getTokenState, insertFomoTrade, insertFomoUser, insertTrackedCa, insertWallet, open, saveMetricPollResponse, upsertFomoHolding, upsertFomoPosition, upsertFomoPositionSnapshot } from '../src/db.js';
import { config } from '../src/config.js';
import { cacheGmgnFw } from '../src/gmgn-fw.js';
import { SOLANA_FW_CACHE_KIND } from '../src/solana-fw.js';
import { insertSnapshot, insertTrades, replaceWalletBalances, updateTokenAnalytics, updateTokenMetrics, upsertTokenInfo } from '../src/ingest.js';
import { exportActivity, exportSnapshot, exportTrades, readPublicFresh } from '../src/public-export.js';
import { assemblePublicSignals } from '../src/signals.js';
import { setTokenDescription } from '../src/token-description.js';
import { createTestAuth } from './auth-testkit.js';

const exportToken = 'public-export-only-test-secret';
const now = Date.now();
let server: Server;
let base = '';
let adminToken = '';
before(async () => {
  open(':memory:');
  insertTrackedCa({ address: 'public-test-ca', chain: 'sol', note: 'must-not-export', entryUsd: 100 });
  const walletId = insertWallet({ address: 'public-test-wallet', name: 'PublicTest', tags: [], chain: 'sol', source: 'test' }).id;
  upsertTokenInfo({
    ca: 'public-test-ca', chain: 'sol', symbol: 'PUBLIC', price: 0.001, holders: 0, volume24h: 0, buyVol24h: 0,
    sellVol24h: 0, marketCap: 0, liquidity: 0, supply: 1e9, freshCount: 0, top10Rate: 0,
  });
  updateTokenMetrics('public-test-ca', 'sol', { nansenFreshPct: 0 }, now);
  cacheGmgnFw('public-test-ca', 'sol', now - 300, 0);
  updateTokenAnalytics('public-test-ca', 'sol', { t100Pct: 0, t100Multiple: 1, genesisBal: 0 });
  getDb().prepare('UPDATE token_state SET x_handle = ? WHERE ca = ? AND chain = ?').run('test_x', 'public-test-ca', 'sol');
  insertTrades(walletId, [{ tx: 'public-test-tx', ts: now, side: 'buy', ca: 'public-test-ca', chain: 'sol', amountUsd: 100, price: 0.001 }], 'watch');
  replaceWalletBalances(walletId, 'sol', [{ ca: 'public-test-ca', amount: 1e7 }]);
  insertSnapshot('public-test-ca', 'sol', [{ address: 'holder-1', amountPct: 0.5, addrType: 1, isNew: false, usdValue: 500 }], now);
  appendAlertMetricObservation(getDb(), 'public-test-ca', 'sol', 'trackerBuy', 100, now);
  const auth = await createTestAuth();
  adminToken = await auth.signToken(auth.adminEmail);
  const app = createApp('public-export-test', { ...auth.deps, publicExportToken: exportToken });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function get(path: string, token: string): Promise<Response> {
  return fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
}

test('export credential reads only the sanitized internal export route', async () => {
  assert.equal((await get('/api/internal/public-export?resource=tokens', exportToken)).status, 200);
  assert.equal((await get('/api/signals', exportToken)).status, 403);
  assert.equal((await fetch(`${base}/api/tracked-cas`, { method: 'POST', headers: { authorization: `Bearer ${exportToken}`, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await get('/api/internal/public-export?resource=tokens', adminToken)).status, 403);
  const response = await get('/api/internal/public-export?resource=tokens', exportToken);
  const body = await response.json() as { data: Array<Record<string, unknown>> };
  const token = body.data.find((item) => item.ca === 'public-test-ca');
  assert.ok(token);
  assert.equal('note' in token, false);
  assert.equal('fomoUsers' in token, false);
  assert.equal('trackedWallets' in token, false);
});

test('internal export returns 404 for unknown tokens', async () => {
  assert.equal((await get('/api/internal/public-export?resource=token&chain=sol&ca=missing-ca', exportToken)).status, 404);
  assert.equal((await get('/api/internal/public-export?resource=detail&chain=sol&ca=missing-ca', exportToken)).status, 404);
});

test('public export preserves histories beyond former retention limits over HTTP', async () => {
  const marketCapHistory = Array.from({ length: 300 }, (_, index) => ({ t: now + index, value: index + 0.5 }));
  const holdersHistory = Array.from({ length: 300 }, (_, index) => ({ t: now + index, value: index }));
  const freshHistory = Array.from({ length: 300 }, (_, index) => ({ t: now - 300 + index, value: index % 100 }));
  for (const point of freshHistory.slice(1)) cacheGmgnFw('public-test-ca', 'sol', point.t, point.value);
  freshHistory.push({ t: now, value: 0 }); // The retained Nansen sample joins the GMGN series.
  const t100History = Array.from({ length: 300 }, (_, index) => ({
    t: now + index, value: index / 10, peakBalance: index, troughBalance: index / 2,
    ...(index > 0 ? { peakAt: now - 86_400_000, troughAt: now - 3_600_000 } : {}),
  }));
  getDb().prepare(`UPDATE token_state SET market_cap_history_json = ?, holders_history_json = ?,
    t100_history_json = ? WHERE ca = ? AND chain = ?`).run(
    JSON.stringify(marketCapHistory), JSON.stringify(holdersHistory), JSON.stringify(t100History), 'public-test-ca', 'sol',
  );
  insertTrackedCa({ address: 'public-missing-state-ca', chain: 'sol', note: '', entryUsd: 100 });
  const signals = assemblePublicSignals(now);
  const traced: string[] = [];
  const database = getDb();
  const originalPrepare = database.prepare;
  database.prepare = ((sql: string) => {
    if (/^\s*SELECT\b/i.test(sql) && /\bFROM\s+token_state\b/i.test(sql)) traced.push(sql);
    return originalPrepare.call(database, sql);
  }) as typeof database.prepare;
  let snapshot: PublicSnapshot | undefined;
  try {
    snapshot = exportSnapshot(now, signals);
  } finally {
    database.prepare = originalPrepare;
  }
  assert.ok(traced.length < signals.length * 2, `expected batched token_state reads, observed ${traced.length} reads for ${signals.length} tokens`);
  const token = snapshot.tokens.find((item) => item.ca === 'public-test-ca');
  assert.ok(token);
  assert.deepEqual(token.history, {
    marketCap: marketCapHistory, holders: holdersHistory, fresh: freshHistory, t100: t100History,
  });
  const response = await get('/api/internal/public-export?resource=token&chain=sol&ca=public-test-ca', exportToken);
  assert.equal(response.status, 200);
  const body = await response.json() as { history: PublicSnapshot['tokens'][number]['history'] };
  assert.deepEqual(body.history, {
    marketCap: marketCapHistory, holders: holdersHistory, fresh: freshHistory, t100: t100History,
  });
  assert.equal(snapshot.tokens.some((item) => item.ca === 'public-missing-state-ca'), false);
});

test('exports tracked holding and dashboard token fields', async () => {
  const tokenResponse = await get('/api/internal/public-export?resource=token&chain=sol&ca=public-test-ca', exportToken);
  assert.equal(tokenResponse.status, 200);
  const token = await tokenResponse.json() as {
    iconUrl: string | null;
    xHandle: string | null;
    metrics: { trackedHolding: number; trackedInflow: number; trackedActivityAt: number };
    balanceRange: unknown;
  };
  // 1e7 tokens / 1e9 supply = 1%.
  assert.equal(token.metrics.trackedHolding, 1);
  assert.equal(token.metrics.trackedInflow, 100);
  assert.equal(token.metrics.trackedActivityAt, now);
  assert.equal(token.iconUrl, '/api/token-avatar/sol/public-test-ca');
  assert.equal(token.xHandle, 'test_x');
  assert.equal(token.balanceRange, null);

  const alertsResponse = await get('/api/internal/public-export?resource=alerts&limit=10', exportToken);
  assert.equal(alertsResponse.status, 200);
  const alerts = await alertsResponse.json() as { data: Array<{ ca: string; metric: string; snapshot: { trackedHoldingPct: number | null; iconUrl: string | null; xHandle: string | null } }> };
  const alert = alerts.data.find((item) => item.ca === 'public-test-ca' && item.metric === 'trackerBuy');
  assert.ok(alert);
  assert.equal(alert.snapshot.trackedHoldingPct, 1);
  assert.equal(alert.snapshot.iconUrl, '/api/token-avatar/sol/public-test-ca');
  assert.equal(alert.snapshot.xHandle, 'test_x');
});

test('exports FOMO users, token stats, trades, positions and holdings', async () => {
  const user = insertFomoUser({
    handle: '@fomo-public', name: 'FomoPublic', tags: ['whale'], clan: 'a',
    wallet_solana: 'sol-wallet', wallet_evm: '0xwallet', source: 'test',
  });
  insertFomoTrade({
    fomo_user_id: user.id, event_id: 'evt-public-1', ca: '0xfomopublic', chain: 'base', type: 'buy',
    usd_value: 200, trade_usd: 100, price: 0.001, token: 'FOMO', ts: now - 1_000,
  });
  upsertTokenInfo({
    ca: '0xfomopublic', chain: 'base', symbol: 'FOMO', price: 0.25, holders: 0, volume24h: 0, buyVol24h: 0,
    sellVol24h: 0, marketCap: 0, liquidity: 0, supply: 0, freshCount: 0, top10Rate: 0,
  });
  upsertFomoPosition({
    fomo_user_id: user.id, ca: '0xfomopublic', chain: 'base', trade_id: 'trade-public-1', status: 'open',
    amount: 1000, cost_basis_usd: 100, avg_entry_price: 0.1, price_usd: 0.2,
    realized_pnl_usd: 0, unrealized_pnl_usd: 100, fetched_at: now,
  });
  upsertFomoHolding({
    fomo_user_id: user.id, ca: '0xfomopublic', chain: 'base', wallet: '0xwallet',
    amount: 1000, pct: 0.01, measured_at: now,
  });
  upsertFomoHolding({
    fomo_user_id: user.id, ca: '0xholdingonly', chain: 'base', wallet: '0xwallet',
    amount: 500, pct: 0.005, measured_at: now,
  });
  // A FOMO trade on a TRACKED CA makes the user part of that token's table.
  insertFomoTrade({
    fomo_user_id: user.id, event_id: 'evt-public-2', ca: 'public-test-ca', chain: 'sol', type: 'buy',
    usd_value: 50, trade_usd: 40, price: 0.001, token: 'PUB', ts: now - 2_000,
  });
  upsertFomoPositionSnapshot({ fomo_user_id: user.id, checked_at: now - 1 });
  getDb().prepare(
    'INSERT INTO fomo_api_balance_snapshots (fomo_user_id, checked_at, captured_at, complete, truncated, available) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(user.id, now - 2, now - 30, 1, 0, 1);

  const usersResponse = await get('/api/internal/public-export?resource=fomoUsers&limit=10', exportToken);
  assert.equal(usersResponse.status, 200);
  const users = await usersResponse.json() as { data: Array<{ id: string; handle: string; name: string; tags: string[]; clan: string | null; userId: string | null; walletSolana: string | null; walletEvm: string | null; source: string }>; nextOffset: number | null };
  const exported = users.data.find((item) => item.id === user.id);
  assert.ok(exported);
  assert.deepEqual(exported, {
    id: user.id, handle: '@fomo-public', name: 'FomoPublic', tags: ['whale'], clan: 'a',
    userId: null, walletSolana: 'sol-wallet', walletEvm: '0xwallet', source: 'test',
  });

  const statsResponse = await get('/api/internal/public-export?resource=fomoTokenStats&chain=base&ca=0xfomopublic', exportToken);
  assert.equal(statsResponse.status, 200);
  const stats = await statsResponse.json() as { data: Array<{ handle: string; buyUsd: number | null; sellUsd: number | null; buys: number; sells: number; trades: number; lastTs: number; holdingAmount?: number; holdingPct?: number; balUsd?: number }> };
  const stat = stats.data.find((item) => item.handle === '@fomo-public');
  assert.ok(stat);
  assert.equal(stat.buyUsd, 100);
  assert.equal(stat.sellUsd, 0);
  assert.equal(stat.buys, 1);
  assert.equal(stat.sells, 0);
  assert.equal(stat.trades, 1);
  assert.equal(stat.lastTs, now - 1_000);
  assert.equal(stat.holdingAmount, 1000);
  // balUsd = amount × the shared token_state price; market cap is zero so the
  // percentage stays unknown.
  assert.equal(stat.balUsd, 250);
  assert.equal(stat.holdingPct, undefined);

  const tradesResponse = await get(`/api/internal/public-export?resource=fomoTrades&userId=${user.id}&from=${now - 86_400_000}&to=${now + 1}&limit=10`, exportToken);
  assert.equal(tradesResponse.status, 200);
  const trades = await tradesResponse.json() as { data: Array<{ id: number; userId: string; handle: string; eventId: string; ca: string; chain: string; side: string; usdValue: number | null; tradeUsd: number | null; price: number | null; token: string | null; ts: number; source: string }>; nextId: number | null };
  assert.equal(trades.data.length, 2);
  assert.deepEqual(trades.data[0], {
    id: 1, userId: user.id, handle: '@fomo-public', eventId: 'evt-public-1', ca: '0xfomopublic',
    chain: 'base', side: 'buy', usdValue: 200, tradeUsd: 100, price: 0.001, token: 'FOMO',
    ts: now - 1_000, source: 'fomo',
  });
  assert.deepEqual(trades.data[1], {
    id: 2, userId: user.id, handle: '@fomo-public', eventId: 'evt-public-2', ca: 'public-test-ca',
    chain: 'sol', side: 'buy', usdValue: 50, tradeUsd: 40, price: 0.001, token: 'PUB',
    ts: now - 2_000, source: 'fomo',
  });
  assert.equal(trades.nextId, null);

  const positionsResponse = await get(`/api/internal/public-export?resource=fomoPositions&userId=${user.id}`, exportToken);
  assert.equal(positionsResponse.status, 200);
  const positions = await positionsResponse.json() as { data: Array<{ ca: string; chain: string; tradeId: string | null; status: string | null; amount: number | null; costBasisUsd: number | null; avgEntryPrice: number | null; priceUsd: number | null; realizedPnlUsd: number | null; unrealizedPnlUsd: number | null; fetchedAt: number; holdings: Array<{ source: string; amount: number | null; pct: number | null; capturedAt: number; wallet?: string }> }>; freshness: { balances: { checkedAt: number; capturedAt: number | null; complete: boolean; truncated: boolean; available: boolean } | null; positions: { checkedAt: number } | null } };
  assert.deepEqual(positions.freshness, {
    balances: { checkedAt: now - 2, capturedAt: now - 30, complete: true, truncated: false, available: true },
    positions: { checkedAt: now - 1 },
  });
  const positioned = positions.data.find((item) => item.ca === '0xfomopublic');
  assert.ok(positioned);
  assert.equal(positioned.tradeId, 'trade-public-1');
  assert.equal(positioned.costBasisUsd, 100);
  assert.deepEqual(positioned.holdings, [{ source: 'rpc', amount: 1000, pct: 0.01, capturedAt: now, wallet: '0xwallet' }]);
  const holdingOnly = positions.data.find((item) => item.ca === '0xholdingonly');
  assert.ok(holdingOnly);
  assert.equal(holdingOnly.fetchedAt, 0);
  assert.deepEqual(holdingOnly.holdings, [{ source: 'rpc', amount: 500, pct: 0.005, capturedAt: now, wallet: '0xwallet' }]);

  const tokensResponse = await get('/api/internal/public-export?resource=fomoTokens&limit=20', exportToken);
  assert.equal(tokensResponse.status, 200);
  const table = await tokensResponse.json() as { generatedAt: number; data: Array<{ ca: string; chain: string; fomoUsers: Array<{ handle: string; buyUsd: number | null }> }>; nextOffset: number | null };
  const tokenRow = table.data.find((item) => item.ca === 'public-test-ca' && item.chain === 'sol');
  assert.ok(tokenRow);
  const tokenStat = tokenRow.fomoUsers.find((item) => item.handle === '@fomo-public');
  assert.ok(tokenStat);
  assert.equal(tokenStat.buyUsd, 40);
  assert.equal(table.nextOffset, null);

  const singleResponse = await get('/api/internal/public-export?resource=fomoToken&chain=sol&ca=public-test-ca', exportToken);
  assert.equal(singleResponse.status, 200);
  const single = await singleResponse.json() as { ca: string; fomoUsers: Array<{ handle: string }> };
  assert.equal(single.fomoUsers[0]?.handle, '@fomo-public');
  assert.equal((await get('/api/internal/public-export?resource=fomoToken&chain=sol&ca=missing-ca', exportToken)).status, 404);
});

test('exports token detail and balance series resources', async () => {
  const detailResponse = await get('/api/internal/public-export?resource=detail&chain=sol&ca=public-test-ca', exportToken);
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json() as {
    supply: number;
    top100SupplyPct: number | null;
    medianHolderAmount: number | null;
    snapshotAt: number | null;
    top100: Array<{ address: string; percentOwnership: number; balance: number; chg24h: number | null; name: string | null }>;
  };
  assert.equal(detail.supply, 1e9);
  assert.equal(detail.top100SupplyPct, 50);
  assert.equal(detail.medianHolderAmount, 5e8);
  assert.equal(detail.snapshotAt, now);
  assert.deepEqual(detail.top100, [{
    address: 'holder-1', percentOwnership: 50, balance: 5e8,
    balanceUsd: 500, addrType: 1, isNew: false, chg24h: null, name: null,
  }]);

  const balanceResponse = await get('/api/internal/public-export?resource=balance&chain=sol&ca=public-test-ca&window=day', exportToken);
  assert.equal(balanceResponse.status, 200);
  const balance = await balanceResponse.json() as { source: string; points: Array<{ t: number; total: number; totalUsd: number | null; holders: number | null; inflow: number | null }> };
  assert.equal(balance.source, 'snapshots');
  assert.deepEqual(balance.points, [{ t: now, total: 5e8, totalUsd: 500, holders: null, inflow: null }]);
});
test('exported wallet activity leaves totals unknown when any trade amount is unresolved', () => {
  const walletId = insertWallet({ address: 'public-unpriced-wallet', name: 'UnknownUSD', tags: [], chain: 'sol', source: 'test' }).id;
  const ts = Date.now();
  insertTrades(walletId, [
    { tx: 'public-known-buy', ts: ts - 1, side: 'buy', ca: 'public-unpriced-activity-ca', chain: 'sol', amountUsd: 100, price: 0.001 },
    { tx: 'public-unknown-sell', ts, side: 'sell', ca: 'public-unpriced-activity-ca', chain: 'sol', amountUsd: 0, price: 0 },
  ], 'watch');

  assert.deepEqual(exportActivity('sol', 'public-unpriced-activity-ca', ts - 1_000, ts + 1_000), {
    chain: 'sol', ca: 'public-unpriced-activity-ca', from: ts - 1_000, to: ts + 1_000,
    buys: 1, sells: 1, buyUsd: 100, sellUsd: null, netInflowUsd: null,
  });
  const trades = exportTrades(walletId, 0, 10, ts - 1_000, ts + 1_000).data;
  assert.deepEqual(trades.find((item) => item.tx === 'public-unknown-sell'), {
    id: trades.find((item) => item.tx === 'public-unknown-sell')?.id,
    walletId, ca: 'public-unpriced-activity-ca', chain: 'sol', ts, side: 'sell',
    amountUsd: null, price: null, valuationSource: null, priceAt: null, tx: 'public-unknown-sell',
  });
});
test('wallet trade export preserves the estimated valuation label', () => {
  const walletId = insertWallet({
    address: 'public-estimated-wallet',
    name: 'Estimated',
    tags: [],
    chain: 'sol',
    source: 'test',
  }).id;
  const ts = Date.now();
  const ca = 'public-estimated-ca';
  insertTrades(walletId, [{
    tx: 'public-estimated-trade',
    ts,
    side: 'buy',
    ca,
    chain: 'sol',
    amountUsd: 25,
    price: 0.01,
  }], 'watch');
  getDb().prepare('UPDATE wallet_trades SET valuation_source = ?, price_at = ? WHERE tx = ?')
    .run('estimated', ts - 60_000, 'public-estimated-trade');

  assert.deepEqual(exportTrades(walletId, 0, 10, ts - 1, ts + 1).data[0], {
    id: getDb().prepare('SELECT id FROM wallet_trades WHERE tx = ?').get('public-estimated-trade')?.id,
    walletId,
    ca,
    chain: 'sol',
    ts,
    side: 'buy',
    amountUsd: 25,
    price: 0.01,
    valuationSource: 'estimated',
    priceAt: ts - 60_000,
    tx: 'public-estimated-trade',
  });
  assert.deepEqual(exportActivity('sol', ca, ts - 1, ts + 1), {
    chain: 'sol',
    ca,
    from: ts - 1,
    to: ts + 1,
    buys: 1,
    sells: 0,
    buyUsd: 25,
    sellUsd: 0,
    netInflowUsd: 25,
    estimated: true,
  });
});

test('public export includes latest token description in snapshot, token, and fomoTokens', async () => {
  setTokenDescription('public-test-ca', 'sol', 'exported summary', 'exported details');
  const tokenResponse = await get('/api/internal/public-export?resource=token&chain=sol&ca=public-test-ca', exportToken);
  assert.equal(tokenResponse.status, 200);
  const token = await tokenResponse.json() as { description: { summary: string; details: string; updated_at: number } | null };
  assert.ok(token.description);
  assert.equal(token.description.summary, 'exported summary');
  assert.equal(token.description.details, 'exported details');
  assert.ok(token.description.updated_at > 0);

  const tokensResponse = await get('/api/internal/public-export?resource=tokens', exportToken);
  assert.equal(tokensResponse.status, 200);
  const tokensBody = await tokensResponse.json() as { data: Array<{ ca: string; description: { summary: string; details: string; updated_at: number } | null }> };
  const snapshotToken = tokensBody.data.find((t) => t.ca === 'public-test-ca');
  assert.ok(snapshotToken?.description);
  assert.equal(snapshotToken.description.summary, 'exported summary');

  const fomoResponse = await get('/api/internal/public-export?resource=fomoTokens', exportToken);
  assert.equal(fomoResponse.status, 200);
  const fomoBody = await fomoResponse.json() as { data: Array<{ ca: string; description: { summary: string; details: string; updated_at: number } | null }> };
  const fomoToken = fomoBody.data.find((t) => t.ca === 'public-test-ca');
  assert.ok(fomoToken?.description);
  assert.equal(fomoToken.description.summary, 'exported summary');

  const singleFomoResponse = await get('/api/internal/public-export?resource=fomoToken&chain=sol&ca=public-test-ca', exportToken);
  assert.equal(singleFomoResponse.status, 200);
  const singleFomo = await singleFomoResponse.json() as { description: { summary: string; details: string; updated_at: number } | null };
  assert.ok(singleFomo.description);
  assert.equal(singleFomo.description.summary, 'exported summary');
});

test('public export merges solanaFw over older gmgnFw history when SOLANA_FW_MODE=prefer', () => {
  const prevMode = config.solanaFwMode;
  config.solanaFwMode = 'prefer';
  try {
    const ca = 'public-solana-fw-ca';
    const t0 = now - 60_000;
    const t1 = now - 10_000;
    insertTrackedCa({ address: ca, chain: 'sol', note: '', entryUsd: 100 });
    upsertTokenInfo({
      ca, chain: 'sol', symbol: 'SOLFW', price: 0.01, holders: 10, volume24h: 100, buyVol24h: 60,
      sellVol24h: 40, marketCap: 10_000, liquidity: 5_000, supply: 1e6, freshCount: 0, top10Rate: 0,
    });
    updateTokenAnalytics(ca, 'sol', { t100Pct: 10, t100Multiple: 2, genesisBal: 100 });
    cacheGmgnFw(ca, 'sol', t0, 12.5);
    saveMetricPollResponse(ca, 'sol', SOLANA_FW_CACHE_KIND, t1, t1 + 10_800_000, {
      generatedAt: t1,
      pct: 27.4,
      history: [{ t: t1, value: 27.4 }],
    });

    const state = getTokenState(ca, 'sol');
    assert.ok(state);
    assert.deepEqual(readPublicFresh(state, now), { t: t1, value: 27.4 });

    const signals = assemblePublicSignals(now);
    const snapshot = exportSnapshot(now, signals);
    const token = snapshot.tokens.find((item) => item.ca === ca);
    assert.ok(token);
    assert.equal(token.metrics.fresh, 27.4);
    assert.equal(token.metrics.rawFresh, 27.4);
    assert.equal(token.metrics.freshCurrent, true);
    assert.equal(token.metrics.freshUpdatedAt, t1);
    assert.equal(token.market.dataUpdatedAt.fresh, t1);
    assert.deepEqual(token.history.fresh, [
      { t: t0, value: 12.5 },
      { t: t1, value: 27.4 },
    ]);
  } finally {
    config.solanaFwMode = prevMode;
  }
});
