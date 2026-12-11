// Fix D regression (2026-09-29): per-field crawl TTL. The marker means "we actually
// OBTAINED this field's data at T", not "we made a call at T" — empty data must not
// stamp. gini/fresh% uses the 3h clock (POLL_SETUP_MS); the T100 series uses a
// 24h clock (POLL_FLOWS_MS). Absence at runtime ⇒ never obtained ⇒ stale; legacy
// entries (no marker) are backfilled from taken_at ONCE at load, not at read time.
// Env BEFORE the src imports (node:test = one process per file): the crawl gate is
// forced, the retry ladder is flattened to its 60s floor so a clock-advanced pass can
// re-ask, and both cadences keep their PROD defaults so the boundary ages are real.
// Each test uses its own CA so independent persisted retry clocks cannot collide.
process.env.NANSEN_CRAWL = 'on';
process.env.POLL_SETUP_RETRY_MS = '1';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DoorConn, DoorHttpResponse } from '../src/crawl.js';
import type { HourlyStatsRow, TgmFlowsRow, TokenFlowsClient } from '../src/providers/nansen.js';
import type { MarketDataProvider, MetricPatch, TokenInfo, WalletTokenHolding } from '../src/providers/provider.js';
import type { Chain } from '../src/shared/chain.js';
import type { SetupCacheEntry } from '../src/setup-cache.js';

const { getDb, getMetricPollCache, getTokenState, open, insertTrackedCa, reserveMetricPoll, saveMetricPollResponse } = await import('../src/db.js');
const { upsertTokenInfo, updateTokenAnalytics } = await import('../src/ingest.js');
const {
  getSetupCacheEntry,
  isInfoFresh,
  isSeriesFresh,
  loadSetupCache,
  putSetupCacheEntry,
  stampSetupCacheField,
} = await import('../src/setup-cache.js');
const { DoorPool, setPoolForTest } = await import('../src/crawl.js');
const { flowsSweep, getSetupFreshnessStats, refreshSeries, setPollerDeps, setupSweep } = await import('../src/poller.js');
const { config } = await import('../src/config.js');

const CHAIN: Chain = 'sol';
const DAY = 86_400_000;
const HOUR = 3_600_000;

function flowRows(points: readonly (readonly [ageDays: number, total: number])[], now: number): TgmFlowsRow[] {
  return points.map(([ageDays, total]) => ({ date: new Date(now - ageDays * DAY).toISOString(), token_amount: total, holders_count: 1 }));
}

function okJson(data: HourlyStatsRow[]): DoorHttpResponse {
  return { status: 200, contentType: 'application/json', retryAfter: null, head: '', len: 2, json: { data }, threw: false };
}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

let seriesCalls = 0;
let exchangeCalls = 0;

/** Label-counting fake of the official tgm/flows client. */
function installFakeFlows(series: TgmFlowsRow[], exchange: TgmFlowsRow[]): TokenFlowsClient {
  seriesCalls = 0;
  exchangeCalls = 0;
  return {
    tokenFlows: async (req) => {
      if (req.label === 'exchange') exchangeCalls += 1;
      else seriesCalls += 1;
      return req.label === 'exchange' ? exchange : series;
    },
  };
}

/** Tripwire door — the T100/LF path must never fetch through it (returns empty). */
async function installFakeDoor(): Promise<void> {
  const conn: DoorConn = {
    fetch: async () => okJson([]),
    invalidate: async () => {},
    close: async () => {},
  };
  const pool = new DoorPool({
    connect: async () => conn,
    now: () => Date.now(),
    sleep: async () => {},
    config: {
      wsEndpoint: 'ws://fake-door',
      proxies: [],
      pathBudget: 1_000,
      budgetWindowMs: 60_000,
      doorCapPerMin: 1_000,
      warmupTimeoutMs: 1_000,
      requestTimeoutMs: 1_000,
      quarantineJitterMs: 0,
    },
    log: () => {},
  });
  pool.start();
  setPoolForTest(pool);
  await nextTurn();
}

/** Run `fn` with Date.now() pinned — setupSweep's miss ladder reads the wall clock. */
async function atClock(at: number, fn: () => Promise<void>): Promise<void> {
  const realNow = Date.now;
  Date.now = () => at;
  try {
    await fn();
  } finally {
    Date.now = realNow;
  }
}

function info(ca: string, now: number): TokenInfo {
  return {
    ca,
    chain: CHAIN,
    price: 1,
    holders: 100,
    volume24h: 1_000,
    buyVol24h: 600,
    sellVol24h: 400,
    marketCap: 100_000,
    liquidity: 50_000,
    supply: 1_000_000_000,
    deployedAt: now - 2 * DAY,
    symbol: 'TST',
  };
}

function countingProvider(now: number, metricCalls: Map<string, number>, patch: MetricPatch = { nansenFreshPct: 30 }): MarketDataProvider {
  return {
    name: 'fake-field-ttl',
    tokenInfo: async (ca: string): Promise<TokenInfo> => info(ca, now),
    metric: async (ca: string): Promise<MetricPatch> => {
      metricCalls.set(ca, (metricCalls.get(ca) ?? 0) + 1);
      return patch;
    },
    walletTokenHoldings: async (): Promise<WalletTokenHolding[]> => [],
  };
}

function entryFor(ca: string, over: Partial<SetupCacheEntry>): SetupCacheEntry {
  const now = Date.now();
  return {
    ca,
    chain: CHAIN,
    taken_at: now,
    window: 'week',
    series_from: now - 7 * DAY,
    series: [{ t: new Date(now - DAY).toISOString(), total: 700 }],
    exchange: [{ t: new Date(now - DAY).toISOString(), total: 120 }],
    t100_pct: 40,
    t100_multiple: 1.5,
    anchor_at: now,
    lf_rule: 'bucket-hour-v2',
    genesis_bal: 120,
    ...over,
  };
}

function tempCache(): string {
  return join(mkdtempSync(join(tmpdir(), 'field-ttl-')), 'nansen-cache.json');
}

test('isInfoFresh / isSeriesFresh: TTL boundaries — no marker means never obtained', () => {
  const now = Date.now();
  const INFO = config.pollSetupMs;
  const SERIES = config.pollFlowsMs;

  assert.equal(INFO, 3 * HOUR, 'Fresh% retains its 3h refresh/cache TTL');
  assert.equal(SERIES, DAY, 'Top100 flow series uses a 24h refresh/cache TTL');

  assert.equal(isInfoFresh(entryFor('a', { info_at: now - (INFO - 1) }), now), true);
  assert.equal(isInfoFresh(entryFor('b', { info_at: now - INFO }), now), false);
  assert.equal(isSeriesFresh(entryFor('c', { series_at: now - (SERIES - 1) }), now), true);
  assert.equal(isSeriesFresh(entryFor('d', { series_at: now - SERIES }), now), false);
  assert.equal(isInfoFresh(entryFor('e', { info_at: now }), now), true);

  // No marker ⇒ never obtained ⇒ STALE, even when taken_at is fresh. The legacy
  // taken_at fallback is load-time only now — see the legacy-load test below.
  assert.equal(isInfoFresh(entryFor('f', { taken_at: now - (INFO - 1) }), now), false);
  assert.equal(isSeriesFresh(entryFor('g', { taken_at: now - (SERIES - 1) }), now), false);
});

test('gini pass with NO nansenFreshPct does not stamp info_at — the CA keeps retrying', async () => {
  const ca = 'CA-TTL-EMPTY-GINI';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  const metricCalls = new Map<string, number>();
  const provider = countingProvider(now, metricCalls, {}); // DAS-floor: resolves with no fresh%
  setPollerDeps(provider, null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  // series is fresh, but gini was never obtained → setup is owed regardless of taken_at.
  putSetupCacheEntry(entryFor(ca, { taken_at: now - HOUR, series_at: now - HOUR }));

  await atClock(now, () => setupSweep(provider));
  assert.equal(metricCalls.get(ca), 1, 'no info_at ⇒ enough to owe setup ⇒ gini asked once');
  assert.equal(seriesCalls, 0, 'a fresh series applies from cache — no flows fetch');
  assert.equal(getSetupCacheEntry(ca, CHAIN)?.info_at, undefined, 'empty gini must NOT stamp info_at');

  // Past the 60s miss floor ⇒ the owner's old retry ladder re-asks.
  await atClock(now + 61_000, () => setupSweep(provider));
  assert.equal(metricCalls.get(ca), 2, 'still-owed gini is re-asked on the next pass');
});

test('gini pass WITH nansenFreshPct stamps info_at — the CA then sits on the 3h clock', async () => {
  const ca = 'CA-TTL-GINI-OK';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  const metricCalls = new Map<string, number>();
  const provider = countingProvider(now, metricCalls); // { nansenFreshPct: 30 }
  setPollerDeps(provider, null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  putSetupCacheEntry(entryFor(ca, { taken_at: now - HOUR, series_at: now - HOUR }));

  await atClock(now, () => setupSweep(provider));
  assert.equal(metricCalls.get(ca), 1, 'gini owed (no info_at) ⇒ asked');
  assert.equal(typeof getSetupCacheEntry(ca, CHAIN)?.info_at, 'number', 'real gini data stamps info_at');

  await atClock(now + 61_000, () => setupSweep(provider));
  assert.equal(metricCalls.get(ca), 1, 'a stamped gini (61s < 3h) is NOT re-asked');
});

test('a fresh durable Gini response repairs missing state at its actual capture time without buying it again', async () => {
  open(':memory:');
  loadSetupCache(tempCache());
  const ca = 'CA-GINI-RESTORE';
  const now = Date.now();
  const sampledAt = now - HOUR;
  const due = sampledAt + config.pollSetupMs;
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  saveMetricPollResponse(ca, CHAIN, 'gini', sampledAt, due, { nansenFreshPct: 0 });
  const calls = new Map<string, number>();
  const provider = countingProvider(now, calls);
  setPollerDeps(provider, null);
  await atClock(now, () => setupSweep(provider));
  await atClock(due - 1, () => setupSweep(provider));
  assert.equal(calls.size, 0);
  assert.equal(getTokenState(ca, CHAIN)?.nansen_fresh_pct, 0);
  assert.deepEqual(JSON.parse(getTokenState(ca, CHAIN)!.fresh_history_json!), [{ t: sampledAt, value: 0 }]);
  await atClock(due, () => setupSweep(provider));
  assert.equal(calls.get(ca), 1);
  assert.deepEqual(JSON.parse(getTokenState(ca, CHAIN)!.fresh_history_json!), [{ t: sampledAt, value: 0 }, { t: due, value: 30 }]);
});

test('refreshSeries: fresh series with no info_at applies from cache and invents no gini stamp', async () => {
  const ca = 'CA-TTL-NO-INFO';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  setPollerDeps(countingProvider(now, new Map()), null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  putSetupCacheEntry(entryFor(ca, { taken_at: now - HOUR, series_at: now - HOUR })); // no info_at

  await refreshSeries(ca, CHAIN);

  assert.equal(seriesCalls, 0, 'a fresh series is applied from cache — never fetched');
  assert.equal(getSetupCacheEntry(ca, CHAIN)?.info_at, undefined, 'a series pass must not fabricate a gini stamp');
});


test('legacy on-disk entry (no markers) is backfilled from taken_at at load — no deploy-day burst', () => {
  const file = tempCache();
  const now = Date.now();
  const takenAt = now - 1_000;
  const legacy = {
    version: 1,
    entries: [
      {
        ca: 'CA-LEGACY',
        chain: 'sol',
        taken_at: takenAt,
        window: 'week',
        series_from: now - 7 * DAY,
        series: [{ t: new Date(now - DAY).toISOString(), total: 700 }],
        exchange: [{ t: new Date(now - DAY).toISOString(), total: 120 }],
        t100_pct: 40,
        t100_multiple: 1.5,
        anchor_at: now,
        genesis_bal: 120,
      },
    ],
  };
  writeFileSync(file, JSON.stringify(legacy));

  const e = loadSetupCache(file).get('sol:CA-LEGACY');
  assert.equal(e?.info_at, takenAt, 'legacy info_at backfilled from taken_at at load');
  assert.equal(e?.series_at, takenAt, 'legacy series_at backfilled from taken_at at load');
  assert.equal(isInfoFresh(e!, now), true);
  assert.equal(isSeriesFresh(e!, now), true);
});

test('needsSetup: info_at 4h old re-asks gini even though series_at is fresh', async () => {
  const ca = 'CA-TTL-INFO-OLD';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  const metricCalls = new Map<string, number>();
  const provider = countingProvider(now, metricCalls);
  setPollerDeps(provider, null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  putSetupCacheEntry(entryFor(ca, { taken_at: now - 4 * HOUR, info_at: now - 4 * HOUR, series_at: now - HOUR }));
  const oldReadAt = now - 4 * HOUR;
  reserveMetricPoll(ca, CHAIN, 'gini', oldReadAt, 6 * HOUR);
  saveMetricPollResponse(ca, CHAIN, 'gini', oldReadAt, oldReadAt + 6 * HOUR, { nansenFreshPct: 20 });


  await setupSweep(provider);

  assert.equal(metricCalls.get(ca), 1, 'gini 4h old (> 3h TTL) must be re-asked');
  assert.equal(seriesCalls, 0, 'series 1h old (< 24h TTL) applies from cache — no flows fetch');
});

test('refreshSeries: stale series_at fetches; inside the TTL it applies from cache', async () => {
  const ca = 'CA-TTL-BOUNDARY';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  setPollerDeps(countingProvider(now, new Map()), null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  updateTokenAnalytics(ca, CHAIN, { genesisBal: 120 }); // known LF → the exchange call is skipped

  const young = DAY - 1;
  putSetupCacheEntry(entryFor(ca, { taken_at: now - young, series_at: now - young }));
  await atClock(now, () => refreshSeries(ca, CHAIN));
  assert.equal(seriesCalls, 0, 'series_at inside the TTL is applied from cache, never fetched');

  const old = DAY;
  putSetupCacheEntry(entryFor(ca, { taken_at: now - old, series_at: now - old }));
  await atClock(now, () => refreshSeries(ca, CHAIN));
  assert.equal(seriesCalls, 1, 'series_at past the TTL must trigger one T100 fetch');
  assert.equal(exchangeCalls, 0, 'a known genesis_bal keeps the LF write-once guard');
});

test('applySeriesPass: a series fetch carries the previous info_at forward', async () => {
  const ca = 'CA-TTL-CARRY';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  setPollerDeps(countingProvider(now, new Map()), null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  updateTokenAnalytics(ca, CHAIN, { genesisBal: 120 });
  const infoStamp = now - 5 * HOUR;
  const staleAt = now - config.pollFlowsMs - HOUR;
  putSetupCacheEntry(entryFor(ca, { taken_at: staleAt, series_at: staleAt, info_at: infoStamp }));

  await refreshSeries(ca, CHAIN);

  assert.ok(seriesCalls >= 1, 'a stale series must actually fetch');
  const e = getSetupCacheEntry(ca, CHAIN);
  assert.equal(e?.info_at, infoStamp, 'the series fetch must not lose the older-but-valid info_at');
  assert.ok((e?.series_at ?? 0) > now - 60_000, 'series_at advanced to this fetch');
});

test('round-trip: stampSetupCacheField writes both clocks to disk and reload keeps them', () => {
  const file = tempCache();
  loadSetupCache(file);
  const now = Date.now();
  putSetupCacheEntry(entryFor('caRT', { taken_at: now - 30 * HOUR, info_at: now - 30 * HOUR, series_at: now - 30 * HOUR }));

  stampSetupCacheField('caRT', CHAIN, 'info_at', now - 1_000);
  stampSetupCacheField('caRT', CHAIN, 'series_at', now - 2_000);

  const e = loadSetupCache(file).get('sol:caRT');
  assert.equal(e?.info_at, now - 1_000);
  assert.equal(e?.series_at, now - 2_000);

});

// Credit-leak regression (2026-09-29): flowsSweep walked ALL tracked CAs through an
// ALWAYS-fetch series pass, ignoring the per-field series_at marker. A CA with a
// fresh cache entry must cost ZERO credits; only a stale series_at may fetch.
test('flowsSweep: a cached CA with a FRESH series_at makes 0 series and 0 exchange calls', async () => {
  const ca = 'CA-FLOWS-FRESH';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  setPollerDeps(countingProvider(now, new Map()), null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  putSetupCacheEntry(entryFor(ca, { taken_at: now - HOUR, series_at: now - HOUR }));

  await flowsSweep();

  assert.equal(seriesCalls, 0, 'a fresh series_at is honored — no T100 fetch');
  assert.equal(exchangeCalls, 0, 'a fresh pass costs no LF credit either');
});

test('flowsSweep: a cached CA with a STALE series_at makes exactly 1 series fetch', async () => {
  const ca = 'CA-FLOWS-STALE';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  setPollerDeps(countingProvider(now, new Map()), null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  updateTokenAnalytics(ca, CHAIN, { genesisBal: 120 }); // known LF → write-once guard skips exchange
  const staleAt = now - config.pollFlowsMs - HOUR;
  putSetupCacheEntry(entryFor(ca, { taken_at: staleAt, series_at: staleAt }));

  await flowsSweep();

  assert.equal(seriesCalls, 1, 'a stale series_at must trigger exactly one T100 fetch');
  assert.equal(exchangeCalls, 0, 'a known genesis_bal keeps the LF write-once guard');
});

test('flowsSweep: a cached CA parked on info_at only (no series_at) still OWES its T100 — 1 fetch', async () => {
  const ca = 'CA-FLOWS-MARKERLESS';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  setPollerDeps(countingProvider(now, new Map()), null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  updateTokenAnalytics(ca, CHAIN, { genesisBal: 120 });
  // The free and paid datasets are independent: a Fresh stamp says nothing about T100.
  putSetupCacheEntry(entryFor(ca, { taken_at: now - HOUR, info_at: now - HOUR }));

  await flowsSweep();

  assert.equal(seriesCalls, 1, 'a markerless entry must still be retried by flowsSweep');
  assert.equal(exchangeCalls, 0, 'the known genesis_bal keeps the LF write-once guard');
});

test('flowsSweep services an active CA without setup JSON and does not rebuy its fresh fields', async () => {
  const ca = 'CA-FLOWS-NOCACHE';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  setPollerDeps(countingProvider(now, new Map()), null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));

  await flowsSweep();

  assert.equal(getTokenState(ca, CHAIN)?.t100_multiple, 1.5);
  assert.equal(getTokenState(ca, CHAIN)?.genesis_bal, null, 'unknown Sol LF stays unknown until the worker publishes');
  await flowsSweep();
  assert.equal(seriesCalls, 1);
  assert.equal(exchangeCalls, 0);
});

test('flows-only T100 progresses without a market row; a partial chart cannot manufacture that row', async (t) => {
  open(':memory:');
  loadSetupCache(tempCache());
  const ca = 'CA-FLOWS-NO-MARKET-STATE';
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  let attempts = 0;
  const labels: string[] = [];
  setPollerDeps(countingProvider(clock, new Map()), null, { tokenFlows: async ({ label, date }) => {
    labels.push(label);
    const peak = { date: date.from, token_amount: 900, holders_count: 1 };
    if (++attempts === 1) return [peak];
    clock += 75;
    return [peak, { date: date.to, token_amount: 600, holders_count: 1 }];
  } });
  await flowsSweep();
  assert.equal(getTokenState(ca, CHAIN), undefined, 'an incomplete first response creates no token state');
  const retryAt = getMetricPollCache(ca, CHAIN, 't100')!.next_allowed_at;
  clock = retryAt - 1;
  await flowsSweep();
  assert.deepEqual(labels, ['top_100_holders']);
  clock = retryAt;
  await flowsSweep();
  await flowsSweep();
  assert.deepEqual(labels, ['top_100_holders', 'top_100_holders'], 'fresh T100 is not repurchased; LF needs a deployment time');
  const state = getTokenState(ca, CHAIN)!;
  assert.equal(state.t100_multiple, 1.5);
  assert.deepEqual(JSON.parse(state.t100_history_json!).map((p: { t: number }) => p.t), [retryAt + 75]);
  assert.equal(state.price, null);
  assert.equal(state.genesis_bal, null);
});

test('restart without setup JSON or evidence: actual legacy T100 history drives the exact TTL', async (t) => {
  const dbFile = join(mkdtempSync(join(tmpdir(), 't100-cadence-')), 'state.db');
  const ca = 'CA-T100-DURABLE-CLOCK';
  const due = Date.now();
  const observed = due - config.pollFlowsMs;
  let clock = due - 1;
  t.mock.method(Date, 'now', () => clock);
  open(dbFile);
  loadSetupCache(tempCache());
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, due));
  updateTokenAnalytics(ca, CHAIN, { t100Multiple: 1.056 }, observed);
  const requests: string[] = [];
  setPollerDeps(countingProvider(due, new Map()), null, { tokenFlows: async ({ label }) => {
    requests.push(label);
    if (label === 'exchange') return flowRows([[2, 120], [1, 130]], due);
    clock += 257; // Receipt is neither the slot deadline nor a Nansen bucket time.
    return flowRows([[2, 900], [1, 600]], due);
  } });
  const history = () => JSON.parse(getTokenState(ca, CHAIN)!.t100_history_json!) as { t: number; value: number }[];
  const restart = () => { getDb().close(); open(dbFile); loadSetupCache(tempCache()); };
  restart();
  await flowsSweep();
  assert.deepEqual(requests, [], 'no Sol LF purchase, and T100 is not due yet');
  assert.equal(getSetupFreshnessStats(clock, HOUR).t100FreshCount, 1);
  clock = due;
  assert.equal(getSetupFreshnessStats(clock, HOUR).t100StaleCount, 1);
  await flowsSweep();
  assert.deepEqual(requests, ['top_100_holders']);
  assert.deepEqual(history().map((p) => [p.t, p.value]), [[observed, 1.056], [due + 257, 1.5]]);
  assert.equal(getMetricPollCache(ca, CHAIN, 't100')?.response_at, due + 257);
  restart();
  clock += config.pollFlowsMs - 1;
  await flowsSweep();
  assert.deepEqual(requests, ['top_100_holders'], 'a fresh T100 is not repurchased after another restart');
  clock += config.pollFlowsMs * 2; // Several elapsed slots produce ONE actual recovery capture.
  await flowsSweep();
  assert.deepEqual(history().map((p) => p.t), [observed, due + 257, clock]);
  assert.deepEqual(requests, ['top_100_holders', 'top_100_holders']);
});

/** A marker-carrying, payload-less entry — numeric fields absent, arrays empty. */
function markerOnlyEntry(ca: string, over: Partial<SetupCacheEntry>): SetupCacheEntry {
  return {
    ca,
    chain: CHAIN,
    taken_at: Date.now(),
    window: '',
    series_from: undefined,
    series: [],
    exchange: [],
    t100_pct: undefined,
    t100_multiple: undefined,
    anchor_at: undefined,
    genesis_bal: undefined,
    ...over,
  };
}

// Decouple marker from payload (2026-09-29): 343 CAs held current numeric data
// but no cache entry — isStorable demanded non-empty series AND exchange, so the
// marker that parks the CA on its TTL was coupled to the chart payload.
test('marker-only entry: replay applies NOTHING — token_state bal/t100 untouched', async () => {
  const ca = 'CA-MARKER-REPLAY';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  setPollerDeps(countingProvider(now, new Map()), null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  updateTokenAnalytics(ca, CHAIN, { t100Pct: 42, t100Multiple: 1.25, genesisBal: 7, anchorAt: now - 1_000, bal: { d1: { peak: 100, trough: 50 } } });

  putSetupCacheEntry(markerOnlyEntry(ca, { info_at: now, series_at: now }));
  assert.notEqual(getSetupCacheEntry(ca, CHAIN), undefined, 'a marker-only entry must be cached and replayable');

  await refreshSeries(ca, CHAIN);

  const st = getTokenState(ca, CHAIN);
  assert.ok(st);
  assert.equal(st.bal_peak_24h, 100, 'a payload-less replay must not wipe bal_peak_24h');
  assert.equal(st.bal_trough_24h, 50, 'a payload-less replay must not wipe bal_trough_24h');
  assert.equal(st.t100_pct, 42, 'a payload-less replay must not wipe t100_pct');
  assert.equal(st.t100_multiple, 1.25, 'a payload-less replay must not wipe t100_multiple');
  assert.equal(seriesCalls, 0, 'a fresh marker applies from cache — no fetch');
});

test('empty series pass keeps prev series_at — no fresh stamp, marker-carrying entry persisted', async () => {
  const ca = 'CA-EMPTY-CARRY';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  setPollerDeps(countingProvider(now, new Map()), null, installFakeFlows([], [])); // empty series
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  updateTokenAnalytics(ca, CHAIN, { genesisBal: 120 });
  const staleAt = now - config.pollFlowsMs - HOUR;
  const staleTakenAt = staleAt - 5 * HOUR;
  putSetupCacheEntry(entryFor(ca, { taken_at: staleTakenAt, series_at: staleAt, info_at: staleAt }));

  await refreshSeries(ca, CHAIN);

  const e = getSetupCacheEntry(ca, CHAIN);
  assert.ok(e);
  assert.equal(e.series_at, staleAt, 'an empty pass must NOT stamp a fresh series_at — prev marker carried');
  assert.ok(e.taken_at > staleTakenAt, 'the empty pass still persisted a marker-carrying entry');
  assert.ok(Date.now() - (e.series_at ?? 0) >= config.pollFlowsMs, 'the carried marker is still the stale one');
});

test('verified LF remains cached when raw exchange points are absent on a stale series pass', async () => {
  const ca = 'CA-HAVE-LF-RELAX';
  open(':memory:');
  loadSetupCache(tempCache());
  const now = Date.now();
  await installFakeDoor();
  setPollerDeps(countingProvider(now, new Map()), null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, now));
  updateTokenAnalytics(ca, CHAIN, { genesisBal: 120 });
  const staleAt = now - config.pollFlowsMs - HOUR;
  putSetupCacheEntry(markerOnlyEntry(ca, {
    taken_at: staleAt, info_at: staleAt, series_at: staleAt,
    genesis_bal: 120, lf_rule: 'bucket-hour-v2',
  }));

  await refreshSeries(ca, CHAIN);

  assert.equal(seriesCalls, 1, 'a stale series still fetches the T100');
  assert.equal(exchangeCalls, 0, 'a verified same-resolution LF avoids repeat reads even without raw cached points');
});
