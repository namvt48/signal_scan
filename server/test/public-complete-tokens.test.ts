import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { getDb, getTokenState, insertFomoTrade, insertFomoUser, insertTrackedCa, insertWallet, listTrackedCas, open, saveMetricPollResponse } from '../src/db.js';
import { cacheGmgnFw } from '../src/gmgn-fw.js';
import { buildTokenDetail } from '../src/detail.js';
import { EVM_FW_CACHE_KIND } from '../src/evm-fw-policy.js';
import { insertTrades, replaceWalletBalances, updateTokenAnalytics, updateTokenMetrics, upsertTokenInfo } from '../src/ingest.js';
import { exportFomoToken, exportFomoTokens, exportSnapshot, exportToken, readPublicFresh } from '../src/public-export.js';
import { publicExportResource } from '../src/public-export-route.js';
import { updateThresholds } from '../src/settings.js';
import { assemblePublicSignals, assembleSignals, assembleTrackedCaSignal } from '../src/signals.js';
import { EVM_CHAINS, type Chain } from '../src/shared/chain.js';
import type { PublicBalanceSeries, PublicFomoToken, PublicToken, PublicTokenDetail } from '../src/public-api-contract.js';

const NOW = Date.now();

function seed(ca: string, chain: Chain = 'sol', withGmgn = true): void {
  insertTrackedCa({ address: ca, chain, note: '' });
  upsertTokenInfo({
    ca, chain, symbol: 'READY', price: 1, supply: 1_000_000, holders: 100,
    marketCap: 1_000_000, volume24h: 1_000, buyVol24h: 600, sellVol24h: 400, liquidity: 50_000,
  });
  updateTokenMetrics(ca, chain, { nansenFreshPct: 0 }, NOW);
  if (withGmgn) cacheGmgnFw(ca, chain, NOW, 0);
  updateTokenAnalytics(ca, chain, { t100Pct: 0, t100Multiple: 1, genesisBal: 0 }, NOW);
}

function snapshot(now = NOW): { generatedAt: number; tokens: PublicToken[]; fomoTokens: PublicFomoToken[] } {
  const signals = assembleSignals(now, true);
  const { tokens: fomoTokens } = exportFomoTokens(now, signals);
  const tokens = fomoTokens.map(({ fomoUsers: _fomoUsers, ...token }) => token);
  return { generatedAt: now, tokens, fomoTokens };
}

for (const [field, value] of [
  ['symbol', null], ['symbol', '   '], ['supply', null], ['price', null],
  ['t100_multiple', null], ['genesis_bal', null],
] as const) {
  test(`public completeness excludes ${field}=${String(value)} without removing the tracked CA`, () => {
    open(':memory:');
    seed('incomplete');
    getDb().prepare(`UPDATE token_state SET ${field} = ? WHERE ca = ? AND chain = ?`).run(value, 'incomplete', 'sol');
    assert.deepEqual(snapshot().tokens, []);
    assert.deepEqual(snapshot().fomoTokens, []);
    assert.equal(assembleSignals(NOW, true).find((token) => token.ca === 'incomplete')?.ca, 'incomplete', 'dashboard keeps collecting/displaying the incomplete token');
    assert.equal(listTrackedCas().find((token) => token.address === 'incomplete')?.status, 'queued');
  });
}

test('public completeness retains measured zero values and a complete score-zero token', () => {
  open(':memory:');
  seed('zero');
  updateThresholds({ freshMinPct: 10, t100MinMultiple: 2, lfMin: 100, lfMax: 1_000 });
  getDb().prepare('UPDATE token_state SET price = 0, supply = 0 WHERE ca = ? AND chain = ?').run('zero', 'sol');
  const token = snapshot().tokens.find((item) => item.ca === 'zero');
  assert.ok(token);
  assert.equal(token.metrics.score, 0, 'completeness is not a passing-score filter');
  assert.equal(token.market.price, 0);
  assert.equal(token.metrics.rawFresh, 0);
  assert.equal(token.metrics.lf, 0);
  assert.deepEqual(token.metrics.t100, { pct: 0, multiple: 1 });
});

test('a stale Fresh observation hides the token at its TTL and a successful observation restores it', () => {
  open(':memory:');
  seed('fresh-expiry');
  assert.equal(snapshot(NOW + config.pollSetupMs - 1).tokens[0]?.ca, 'fresh-expiry');
  assert.deepEqual(snapshot(NOW + config.pollSetupMs).tokens, []);
  cacheGmgnFw('fresh-expiry', 'sol', NOW + config.pollSetupMs, 0);
  assert.equal(snapshot(NOW + config.pollSetupMs).tokens[0]?.ca, 'fresh-expiry');
});

test('both catalogs merge retained Fresh observations and accept either provider alone', () => {
  open(':memory:');
  seed('gmgn-only', 'sol', false);
  seed('nansen-only', 'sol', false);
  seed('both', 'sol', false);
  getDb().prepare('UPDATE token_state SET nansen_fresh_pct = NULL, fresh_history_json = NULL WHERE ca = ?').run('gmgn-only');
  cacheGmgnFw('gmgn-only', 'sol', NOW, 0);
  const older = NOW - 60_000;
  const middle = NOW - 30_000;
  updateTokenMetrics('both', 'sol', { nansenFreshPct: 19 }, older);
  cacheGmgnFw('both', 'sol', older, 6.33);
  cacheGmgnFw('both', 'sol', middle, 12);
  updateTokenMetrics('both', 'sol', { nansenFreshPct: 11 }, NOW);
  for (const catalog of [exportSnapshot(NOW), exportFomoTokens(NOW)]) {
    const tokens = new Map(catalog.tokens.map((token) => [token.ca, token]));
    assert.equal(tokens.size, 3);
    for (const ca of ['gmgn-only', 'nansen-only', 'both']) assert.ok(tokens.has(ca), ca);
    assert.equal(tokens.get('gmgn-only')?.metrics.fresh, 0);
    assert.equal(tokens.get('gmgn-only')?.metrics.pass.fresh, false);
    assert.equal(tokens.get('nansen-only')?.metrics.fresh, 0);
    const both = tokens.get('both')!;
    assert.equal(both.metrics.fresh, 11);
    assert.equal(both.metrics.rawFresh, 11);
    assert.equal(both.metrics.freshCurrent, true);
    assert.equal(both.market.dataUpdatedAt.fresh, NOW);
    assert.equal('freshSource' in both.metrics, false);
    assert.deepEqual(both.history.fresh, [{ t: older, value: 6.33 }, { t: middle, value: 12 }, { t: NOW, value: 11 }]);
  }
});

test('legacy Nansen Fresh only borrows a cache timestamp from a matching reading', async () => {
  open(':memory:');
  for (const [ca, cachedPct] of [['matched', 0], ['mismatched', 27]] as const) {
    seed(ca, 'sol', false);
    getDb().prepare('UPDATE token_state SET fresh_updated_at = NULL, fresh_history_json = NULL WHERE ca = ?').run(ca);
    saveMetricPollResponse(ca, 'sol', 'gini', NOW, NOW, { nansenFreshPct: cachedPct });
  }
  const catalog = exportSnapshot(NOW);
  assert.deepEqual(catalog.tokens.map((token) => token.ca), ['matched']);
  assert.equal(catalog.tokens[0]?.metrics.fresh, 0);
  assert.equal(catalog.tokens[0]?.metrics.freshUpdatedAt, NOW);
  const response = await publicExportResource({ resource: 'token', chain: 'sol', ca: 'mismatched' });
  assert.equal(response.status, 200);
  const token = response.body as PublicToken;
  assert.equal(token.metrics.fresh, null);
  assert.equal(token.metrics.freshUpdatedAt, null);
});

test('partial tracked-token lookups return available fields while lists remain complete-only', async () => {
  open(':memory:');
  seed('ready-a');
  seed('missing-lf');
  seed('ready-b');
  getDb().prepare(`
    UPDATE token_state
       SET t100_multiple = NULL, genesis_bal = NULL, holders = NULL,
           nansen_holders = NULL, volume24h = NULL, vol_1h = NULL,
           price = NULL, supply = NULL
     WHERE ca = ? AND chain = ?
  `).run('missing-lf', 'sol');
  getDb().prepare('INSERT INTO holder_snapshots (ca, chain, taken_at, holders_json) VALUES (?, ?, ?, ?)')
    .run('missing-lf', 'sol', NOW, JSON.stringify([{ address: 'holder', amountPct: 0.1, addrType: 1, isNew: false }]));
  const getSnapshot = async () => snapshot();
  for (const resource of ['tokens', 'fomoTokens']) {
    const first = await publicExportResource({ resource, limit: '1', afterId: '0' }, { snapshot: getSnapshot });
    const second = await publicExportResource({ resource, limit: '1', afterId: '1' }, { snapshot: getSnapshot });
    const firstPage = first.body as { data: PublicToken[]; nextOffset: number | null };
    const secondPage = second.body as { data: PublicToken[]; nextOffset: number | null };
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(new Set([...firstPage.data, ...secondPage.data].map((token) => token.ca)), new Set(['ready-a', 'ready-b']));
    assert.equal(firstPage.nextOffset, 1, 'offsets count eligible tokens, not hidden entries');
    assert.equal(secondPage.nextOffset, null);
  }
  for (const resource of ['token', 'fomoToken']) {
    const result = await publicExportResource(
      { resource, chain: 'sol', ca: 'missing-lf' },
      { snapshot: getSnapshot, readOnly: true },
    );
    assert.equal(result.status, 200, `${resource} returns tracked tokens with missing metrics`);
    const token = result.body as PublicFomoToken;
    assert.equal(token.ca, 'missing-lf');
    assert.equal(token.metrics.t100?.multiple, null);
    assert.equal(token.metrics.lf, null);
    assert.equal(token.market.holders, null);
    assert.equal(token.market.volume24h, null);
    assert.equal(token.market.volume1h, null);
    assert.equal(token.metrics.trackedHolding, null);
  }
  for (const resource of ['detail', 'balance', 'activity']) {
    const result = await publicExportResource({
      resource, chain: 'sol', ca: 'missing-lf', window: 'day', from: String(NOW - 60_000), to: String(NOW),
    }, { snapshot: getSnapshot, readOnly: true });
    assert.equal(result.status, 200, `${resource} remains available for a tracked partial token`);
    if (resource === 'detail') {
      const detail = result.body as PublicTokenDetail;
      assert.equal(detail.fresh, 0);
      assert.equal(detail.rawFresh, 0);
      assert.equal(detail.freshUpdatedAt, NOW);
      assert.equal('gmgnFreshPct' in detail || 'freshSupplyPct' in detail, false);
      assert.equal(detail.price, null);
      assert.equal(detail.supply, null);
      assert.equal(detail.holders, null);
      assert.equal(detail.top100.length, 1);
      assert.equal(detail.top100[0]?.percentOwnership, 10);
      assert.equal(detail.top100[0]?.balance, null, 'unknown supply must not become zero token units');
      assert.equal(detail.top100[0]?.balanceUsd, null, 'missing holder USD must stay unknown');
    } else if (resource === 'balance') {
      const balance = result.body as PublicBalanceSeries;
      assert.equal(balance.source, 'snapshots');
      assert.deepEqual(balance.points, [], 'unknown supply must not be serialized as a zero-balance point');
    }
  }
  for (const resource of ['token', 'fomoToken', 'detail', 'balance', 'activity']) {
    const result = await publicExportResource({
      resource, chain: 'sol', ca: 'unknown-ca', window: 'day', from: String(NOW - 60_000), to: String(NOW),
    }, { snapshot: getSnapshot, readOnly: true });
    assert.equal(result.status, 404, `${resource} keeps 404 for an unknown token`);
  }
});
test('per-CA signal assembly matches populated full projection for tracked wallet and FOMO data', () => {
  open(':memory:');
  const target = 'target-no-state';
  const unrelated = 'unrelated-ready-a';
  insertTrackedCa({ address: target, chain: 'sol', note: '' });
  seed(unrelated);
  seed('unrelated-ready-b');
  const wallet = insertWallet({ address: 'target-wallet', name: 'Target', tags: [], chain: 'sol', source: 'test' });
  const otherWallet = insertWallet({ address: 'other-wallet', name: 'Other', tags: [], chain: 'sol', source: 'test' });
  replaceWalletBalances(wallet.id, 'sol', [{ ca: target, amount: 5 }]);
  replaceWalletBalances(otherWallet.id, 'sol', [{ ca: unrelated, amount: 10 }]);
  insertTrades(wallet.id, [{
    tx: 'target-watch-buy', ca: target, chain: 'sol', side: 'buy', amountUsd: 25, price: 1, ts: NOW - 10_000,
  }], 'watch');
  insertTrades(otherWallet.id, [{
    tx: 'other-watch-buy', ca: unrelated, chain: 'sol', side: 'buy', amountUsd: 50, price: 1, ts: NOW - 5_000,
  }], 'watch');
  const fomo = insertFomoUser({ handle: '@target-fomo', name: 'Target FOMO' });
  const otherFomo = insertFomoUser({ handle: '@other-fomo', name: 'Other FOMO' });
  insertFomoTrade({
    fomo_user_id: fomo.id, event_id: 'target-fomo-buy', ca: target, chain: 'sol', type: 'buy',
    usd_value: 30, trade_usd: 30, ts: NOW - 8_000,
  });
  insertFomoTrade({
    fomo_user_id: otherFomo.id, event_id: 'other-fomo-buy', ca: unrelated, chain: 'sol', type: 'buy',
    usd_value: 60, trade_usd: 60, ts: NOW - 4_000,
  });
  const full = assembleSignals(NOW, true).find((signal) => signal.ca === target);
  assert.ok(full);
  assert.deepEqual(assembleTrackedCaSignal(target, 'sol', NOW), full);
});
test('tracked CA without token_state returns null market metrics on direct lookup', async () => {

  open(':memory:');
  insertTrackedCa({ address: 'no-state', chain: 'sol', note: '' });
  const optimizedLookup = await publicExportResource(
    { resource: 'token', chain: 'sol', ca: 'no-state' },
    { readOnly: true },
  );
  assert.equal(optimizedLookup.status, 200, 'default lookup assembles a partial tracked CA without a full export snapshot');
  const signals = assembleSignals(NOW, true);
  const tokenResult = await publicExportResource(
    { resource: 'token', chain: 'sol', ca: 'no-state' },
    { signals: () => signals, readOnly: true },
  );
  assert.equal(tokenResult.status, 200);
  const token = tokenResult.body as PublicToken;
  assert.equal(token.market.price, null);
  assert.equal(token.market.holders, null);
  assert.equal(token.market.volume24h, null);
  assert.equal(token.metrics.trackedHolding, null);
  assert.deepEqual(token.history.marketCap, []);
  for (const resource of ['token', 'fomoToken']) {
    const snapshotResult = await publicExportResource(
      { resource, chain: 'sol', ca: 'no-state' },
      { signals: () => signals, snapshot: async () => snapshot(NOW), readOnly: true },
    );
    assert.equal(snapshotResult.status, 200, `${resource} remains available when a snapshot omits an incomplete tracked CA`);
  }

  const snapshotDetailResult = await publicExportResource(
    { resource: 'detail', chain: 'sol', ca: 'no-state' },
    { signals: () => signals, snapshot: async () => snapshot(NOW), readOnly: true },
  );
  assert.equal(snapshotDetailResult.status, 404, 'detail still requires a token_state row when a snapshot is available');

  const detailResult = await publicExportResource(
    { resource: 'detail', chain: 'sol', ca: 'no-state' },
    { signals: () => signals, readOnly: true },
  );
  assert.equal(detailResult.status, 404, 'detail still requires a token_state row');
});

test('unit prices above five dollars are excluded before public pagination and from token subresources', async () => {
  open(':memory:');
  seed('boundary-five');
  seed('over-five');
  const preassembled = assembleSignals(NOW, true);
  getDb().prepare('UPDATE token_state SET price = ? WHERE ca = ? AND chain = ?').run(5, 'boundary-five', 'sol');
  getDb().prepare('UPDATE token_state SET price = ? WHERE ca = ? AND chain = ?').run(5.01, 'over-five', 'sol');
  const assembled = assembleSignals(NOW, true);
  assert.equal(assembled.find((token) => token.ca === 'boundary-five')?.ca, 'boundary-five');
  assert.equal(assembled.find((token) => token.ca === 'over-five'), undefined);
  assert.equal(listTrackedCas().find((token) => token.address === 'over-five')?.status, 'queued');
  assert.equal(assembleSignals(NOW, false).find((token) => token.ca === 'over-five'), undefined, 'normal dashboard rows obey the same unit-price gate');
  assert.equal(exportSnapshot(NOW, preassembled).tokens.some((token) => token.ca === 'over-five'), false);
  assert.equal(exportToken('sol', 'over-five', NOW, preassembled), undefined);
  assert.equal(exportFomoToken('sol', 'over-five', NOW, preassembled), undefined);

  const signals = preassembled;
  const getSnapshot = async () => {
    const { tokens: fomoTokens } = exportFomoTokens(NOW, signals);
    const tokens = snapshot().tokens;
    return { generatedAt: NOW, tokens, fomoTokens };
  };
  for (const resource of ['tokens', 'fomoTokens']) {
    const first = await publicExportResource({ resource, limit: '1', afterId: '0' }, { snapshot: getSnapshot });
    const second = await publicExportResource({ resource, limit: '1', afterId: '1' }, { snapshot: getSnapshot });
    const firstPage = first.body as { data: PublicToken[]; nextOffset: number | null };
    const secondPage = second.body as { data: PublicToken[]; nextOffset: number | null };
    assert.deepEqual([...firstPage.data, ...secondPage.data].map((token) => token.ca), ['boundary-five']);
    assert.equal(firstPage.nextOffset, null, 'excluded tokens do not create pagination holes');
    assert.equal(secondPage.data.length, 0);
  }
  for (const resource of ['token', 'fomoToken', 'fomoTokenStats', 'detail', 'balance', 'activity']) {
    const result = await publicExportResource({
      resource, chain: 'sol', ca: 'over-five', window: 'day', from: String(NOW - 60_000), to: String(NOW),
    }, { snapshot: getSnapshot });
    assert.equal(result.status, 404, `${resource} denies an over-limit token`);
  }
});

test('completeness of the same address is isolated by chain', () => {
  open(':memory:');
  seed('same-ca', 'sol');
  seed('same-ca', 'base');
  getDb().prepare('UPDATE token_state SET genesis_bal = NULL WHERE ca = ? AND chain = ?').run('same-ca', 'sol');
  assert.deepEqual(snapshot().tokens.map((token) => token.id), ['base:same-ca']);
  assert.equal(getTokenState('same-ca', 'sol')?.genesis_bal, null);
});

test('all EVM chains prefer their own published FW, even over newer providers and past the GMGN TTL', (t) => {
  const settings = { evmFwMode: config.evmFwMode, evmFwIntervalMs: config.evmFwIntervalMs, pollSetupMs: config.pollSetupMs };
  t.after(() => { Object.assign(config, settings); });
  Object.assign(config, { evmFwMode: 'prefer', evmFwIntervalMs: 3_600_000, pollSetupMs: 60_000 });
  open(':memory:');
  const ca = `0x${'ab'.repeat(20)}`;
  const at = NOW - 180_000;
  for (const [pct, chain] of EVM_CHAINS.entries()) {
    seed(ca, chain, false);
    updateTokenMetrics(ca, chain, { nansenFreshPct: 96 }, NOW);
    cacheGmgnFw(ca, chain, at - 50, 20);
    cacheGmgnFw(ca, chain, NOW, 24);
    saveMetricPollResponse(ca, chain, EVM_FW_CACHE_KIND, at, NOW, { pct, publishable: true, history: [
      { t: at - 40, value: 7, publishable: true }, { t: at - 30, value: 8 },
      { t: at - 20, value: 9, publishable: false }, { t: at, value: pct, publishable: true },
    ] });
  }
  const signals = assembleSignals(NOW, true);
  const catalog = exportSnapshot(NOW);
  for (const [pct, chain] of EVM_CHAINS.entries()) {
    const history = [{ t: at - 50, value: 20 }, { t: at - 40, value: 7 }, { t: at, value: pct }];
    const signal = signals.find((s) => s.chain === chain)!;
    assert.equal(signal.gmgnFw?.pct, pct, chain);
    assert.equal(signal.gmgnFw?.current, true);
    assert.deepEqual(signal.gmgnFw.history, history);
    assert.equal(signal.dataUpdatedAt?.fresh, at);
    assert.equal(signal.nansen.rawFresh, 96, 'Nansen scoring keeps its own supply observation');
    const detail = buildTokenDetail(ca, chain, 'gmgn');
    assert.equal(detail?.gmgnFreshPct, pct);
    assert.equal(detail.gmgnFreshCurrent, true);
    assert.equal(buildTokenDetail(ca, chain)?.freshSupplyPct, 96);
    assert.equal(readPublicFresh(getTokenState(ca, chain)!, NOW)?.value, pct);
    const token = catalog.tokens.find((s) => s.chain === chain)!;
    assert.equal(token.metrics.fresh, pct);
    assert.equal(token.metrics.rawFresh, pct);
    assert.equal(token.metrics.freshCurrent, true);
    assert.equal(token.metrics.freshUpdatedAt, at);
    assert.equal(token.market.dataUpdatedAt.fresh, at);
    assert.deepEqual(token.history.fresh, history);
  }
});

test('disabled, incomplete, expired and future EVM samples fall back without publishing their history', (t) => {
  const settings = { evmFwMode: config.evmFwMode, evmFwIntervalMs: config.evmFwIntervalMs };
  t.after(() => { Object.assign(config, settings); });
  open(':memory:');
  const ca = 'evm-fw-fallback';
  seed(ca, 'base', false);
  updateTokenMetrics(ca, 'base', { nansenFreshPct: 16 }, NOW);
  cacheGmgnFw(ca, 'base', NOW - 3_000, 20);
  const state = getTokenState(ca, 'base')!;
  config.evmFwIntervalMs = 60_000;
  const currentAt = NOW - 1_000;
  for (const [reason, mode, at, root, point] of [
    ['off', 'off', currentAt, true, true], ['shadow', 'shadow', currentAt, true, true],
    ['expired', 'prefer', NOW - config.evmFwIntervalMs, true, true],
    ['future', 'prefer', NOW + 3_600_000, true, true], ['incomplete', 'prefer', currentAt, false, true],
    ['unmarked sample', 'prefer', currentAt, undefined, true], ['unmarked latest', 'prefer', currentAt, true, undefined],
    ['unpublished latest', 'prefer', currentAt, true, false],
  ] as const) {
    config.evmFwMode = mode;
    saveMetricPollResponse(ca, 'base', EVM_FW_CACHE_KIND, at, NOW, { publishable: root, pct: 94, history: [
      { t: at - 1, value: 93, publishable: true }, { t: at, value: 94, publishable: point },
    ] });
    assert.equal(assembleTrackedCaSignal(ca, 'base', NOW)?.gmgnFw?.pct, 20, reason);
    assert.equal(buildTokenDetail(ca, 'base', 'gmgn')?.gmgnFreshPct, 20, reason);
    assert.equal(readPublicFresh(state, NOW)?.value, 16, reason);
    const token = exportToken('base', ca, NOW)!;
    assert.equal(token.metrics.fresh, 16, reason);
    assert.deepEqual(token.history.fresh, [{ t: NOW - 3_000, value: 20 }, { t: NOW, value: 16 }], reason);
  }
});

test('cached public signals return to the provider series at the exact EVM TTL or on disabling prefer', (t) => {
  const settings = { evmFwMode: config.evmFwMode, evmFwIntervalMs: config.evmFwIntervalMs };
  t.after(() => { Object.assign(config, settings); });
  open(':memory:');
  Object.assign(config, { evmFwMode: 'prefer', evmFwIntervalMs: 60_000 });
  const ca = 'evm-fw-export-cache';
  seed(ca, 'eth');
  const history = [{ t: NOW, value: 9, publishable: true }];
  saveMetricPollResponse(ca, 'eth', EVM_FW_CACHE_KIND, NOW, NOW, { publishable: true, pct: 9, history });
  const signals = assemblePublicSignals(NOW);
  assert.equal(exportToken('eth', ca, NOW + 59_999, signals)?.metrics.fresh, 9);
  assert.deepEqual(exportToken('eth', ca, NOW + 60_000, signals)?.history.fresh, [{ t: NOW, value: 0 }]);
  config.evmFwMode = 'shadow';
  assert.equal(exportToken('eth', ca, NOW, signals)?.metrics.fresh, 0);
});

test('public FW stays exact-only even when given private dashboard signals', t => {
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  open(':memory:');
  const ca = 'sol-fw-public-fallback';
  seed(ca);
  const estimate = { t: NOW + 1, value: 64, supplyGapPct: 1.2 };
  const exact = { t: NOW + 2, value: 2 };
  for (const history of [[], [exact]]) {
    const at = history.at(-1)?.t ?? estimate.t;
    saveMetricPollResponse(ca, 'sol', 'solanaFw', at, at, { history, estimatedHistory: [estimate], unresolvedSupplyPct: 0 });
    const value = history.length ? 2 : 0;
    const expected = [{ t: NOW, value: 0 }, ...history];
    assert.equal(readPublicFresh(getTokenState(ca, 'sol')!, at)?.value, value);
    for (const rows of [assemblePublicSignals(at), assembleSignals(at, true)]) {
      const token = exportToken('sol', ca, at, rows)!;
      assert.equal(token.metrics.rawFresh, value);
      assert.deepEqual(token.history.fresh, expected);
    }
  }
});

test('age-only lower bounds stay private through latest estimate and subsequent exact recovery', t => {
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  open(':memory:');
  const ca = 'sol-fw-age-public-fallback';
  seed(ca);
  const age = { ageUpperPct: 20.01, unresolvedSupplyPct: 0.01 };
  const estimated = { t: NOW + 1, value: 20, ...age };
  const recovered = { t: NOW + 2, value: 2 };
  for (const exact of [false, true]) {
    const at = exact ? recovered.t : estimated.t;
    const history = exact ? [recovered] : [];
    saveMetricPollResponse(ca, 'sol', 'solanaFw', at, at, { history, estimatedHistory: [estimated],
      ...(exact ? { pct: recovered.value, unresolvedSupplyPct: 0 } : { pct: estimated.value, ...age }) });
    const privateRows = assembleSignals(at, true);
    const fw = privateRows.find(row => row.ca === ca)?.gmgnFw;
    assert.equal(fw?.pct, exact ? recovered.value : estimated.value);
    assert.equal(fw?.ageUpperPct, exact ? undefined : age.ageUpperPct);
    assert.deepEqual(fw?.history.find(p => p.t === estimated.t), estimated);
    assert.equal(readPublicFresh(getTokenState(ca, 'sol')!, at)?.value, exact ? recovered.value : 0);
    for (const rows of [assemblePublicSignals(at), privateRows]) {
      const token = exportToken('sol', ca, at, rows)!;
      assert.equal(token.metrics.rawFresh, exact ? recovered.value : 0);
      assert.deepEqual(token.history.fresh, [{ t: NOW, value: 0 }, ...history]);
    }
  }
});
