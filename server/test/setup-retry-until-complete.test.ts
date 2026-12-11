// User 2026-09-23: a CA keeps being queried for setup (fresh% / T100 / LF /
// series) until fully populated; afterward Fresh uses 3h and T100 uses 24h.
// and a CA that keeps coming back EMPTY (brand-new token, no data yet) backs off
// instead of being hammered on every pass.
// Env BEFORE the src imports (node:test = one process per file). POLL_SETUP_MS
// stays 1min so a just-written cache entry is still 'fresh' for the whole test.
process.env.NANSEN_CRAWL = 'on';
process.env.POLL_SETUP_MS = '60000';
process.env.POLL_SETUP_RETRY_MS = '1000';
process.env.NEW_CA_PRIORITY_MS = '1000';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DoorConn, DoorHttpResponse } from '../src/crawl.js';
import type { HourlyStatsRow, TgmFlowsRow, TokenFlowsClient } from '../src/providers/nansen.js';
import type { MarketDataProvider, MetricPatch, TokenInfo, WalletTokenHolding } from '../src/providers/provider.js';
import type { Chain } from '../src/shared/chain.js';
const { open, insertTrackedCa, getTokenState, getMetricPollCache } = await import('../src/db.js');
const { upsertTokenInfo, updateTokenAnalytics, updateTokenMetrics } = await import('../src/ingest.js');
const { loadSetupCache, getSetupCacheEntry, putSetupCacheEntry, getSetupRetry, recordSetupRetry } = await import('../src/setup-cache.js');
const { DoorPool, setPoolForTest } = await import('../src/crawl.js');
const { setPollerDeps, setupSweep } = await import('../src/poller.js');

const CHAIN: Chain = 'base'; // Nansen exchange LF is an EVM-only path.
const DONE = 'CA-RETRY-DONE';
const TODO = 'CA-RETRY-TODO';
const EMPTY = 'CA-RETRY-EMPTY';
const FRESH_INCOMPLETE = 'CA-RETRY-FRESH-INCOMPLETE';
const DAY = 86_400_000;

function flowRows(points: readonly (readonly [ageDays: number, total: number])[], now: number): TgmFlowsRow[] {
  return points.map(([ageDays, total]) => ({ date: new Date(now - ageDays * DAY).toISOString(), token_amount: total, holders_count: 1 }));
}

function okJson(data: HourlyStatsRow[]): DoorHttpResponse {
  return { status: 200, contentType: 'application/json', retryAfter: null, head: '', len: 2, json: { data }, threw: false };
}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Fake of the official tgm/flows client feeding the T100/LF path. */
function installFakeFlows(series: TgmFlowsRow[], exchange: TgmFlowsRow[]): TokenFlowsClient {
  return { tokenFlows: async (req) => (req.label === 'exchange' ? exchange : series) };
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

function countingProvider(now: number, metricCalls: Map<string, number>): MarketDataProvider {
  return {
    name: 'fake-setup-retry',
    tokenInfo: async (ca: string): Promise<TokenInfo> => info(ca, now),
    metric: async (ca: string): Promise<MetricPatch> => {
      metricCalls.set(ca, (metricCalls.get(ca) ?? 0) + 1);
      return { nansenFreshPct: 30 };
    },
    walletTokenHoldings: async (): Promise<WalletTokenHolding[]> => [],
  };
}

test('setup retry: missing setup is re-queried every pass; a complete CA honors the 24h T100 cache', async () => {
  open(':memory:');
  loadSetupCache(join(mkdtempSync(join(tmpdir(), 'setup-retry-')), 'nansen-cache.json'));
  const now = Date.now();
  // series leftmost 900 → trough 600, latest 700 (multiple 1.5); exchange leftmost 120.
  await installFakeDoor();
  const metricCalls = new Map<string, number>();
  const provider = countingProvider(now, metricCalls);
  setPollerDeps(provider, null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: DONE, chain: CHAIN, note: '' });
  insertTrackedCa({ address: TODO, chain: CHAIN, note: '' });
  upsertTokenInfo(info(DONE, now));
  upsertTokenInfo(info(TODO, now));

  // DONE: all setup fields present + a FRESH cache entry.
  updateTokenMetrics(DONE, CHAIN, { nansenFreshPct: 30 });
  updateTokenAnalytics(DONE, CHAIN, { t100Pct: 40, t100Multiple: 1.5, genesisBal: 120, anchorAt: now, bal: { d1: { peak: 1, trough: 0 } } });
  putSetupCacheEntry({
    ca: DONE,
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
    info_at: now,
    series_at: now,
  });

  await setupSweep(provider);
  assert.equal(metricCalls.get(DONE) ?? 0, 0, 'complete + fresh cache: must NOT be re-queried');
  assert.equal(metricCalls.get(TODO), 1, 'INCOMPLETE setup: must be re-queried');
  assert.ok(getSetupCacheEntry(TODO, CHAIN), 'the retry must actually fetch + cache the missing setup');
  assert.ok(getTokenState(TODO, CHAIN)?.t100_multiple != null, 'and write T100 into the row');

  await setupSweep(provider);
  assert.equal(metricCalls.get(TODO), 1, 'now complete → T100 waits for its 24h cadence');
});

test('fresh cached setup repairs an incomplete row without upstream requests', async () => {
  open(':memory:');
  loadSetupCache(join(mkdtempSync(join(tmpdir(), 'setup-fresh-incomplete-')), 'nansen-cache.json'));
  const now = Date.now();
  await installFakeDoor();
  const metricCalls = new Map<string, number>();
  const provider = countingProvider(now, metricCalls);
  setPollerDeps(provider, null, installFakeFlows(flowRows([[2, 900], [1, 600], [0, 700]], now), flowRows([[2, 120], [1, 130]], now)));
  insertTrackedCa({ address: FRESH_INCOMPLETE, chain: CHAIN, note: '' });
  upsertTokenInfo(info(FRESH_INCOMPLETE, now)); // creates the row; NO fresh%/t100/LF yet
  putSetupCacheEntry({
    ca: FRESH_INCOMPLETE,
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
    info_at: now,
    series_at: now,
  });

  // Precondition: the row really IS incomplete before its fresh cache is replayed.

  assert.equal(getTokenState(FRESH_INCOMPLETE, CHAIN)?.t100_multiple, null);
  assert.equal(getTokenState(FRESH_INCOMPLETE, CHAIN)?.genesis_bal, null);

  await setupSweep(provider);
  assert.equal(metricCalls.get(FRESH_INCOMPLETE) ?? 0, 0, 'Fresh remains within its cache TTL');
  assert.equal(getTokenState(FRESH_INCOMPLETE, CHAIN)?.t100_multiple, 1.5, 'cached T100 repairs the row without another provider request');
  assert.equal(getTokenState(FRESH_INCOMPLETE, CHAIN)?.genesis_bal, 120, 'cached LF repairs the row without another provider request');
});

test('setup spam guard: a CA whose setup keeps coming back EMPTY backs off after one attempt', async () => {
  open(':memory:');
  loadSetupCache(join(mkdtempSync(join(tmpdir(), 'setup-retry-empty-')), 'nansen-cache.json'));
  const now = Date.now();
  await installFakeDoor();
  const metricCalls = new Map<string, number>();
  const provider = countingProvider(now, metricCalls);
  setPollerDeps(provider, null, installFakeFlows([], [])); // brand-new token: Nansen has no flows yet
  insertTrackedCa({ address: EMPTY, chain: CHAIN, note: '' });
  upsertTokenInfo(info(EMPTY, now));

  await setupSweep(provider);
  assert.equal(metricCalls.get(EMPTY), 1, 'first attempt happens');
  // Fresh% succeeds independently; empty credit series must not stamp its clock.
  const emptyEntry = getSetupCacheEntry(EMPTY, CHAIN);
  assert.notEqual(emptyEntry, undefined, 'the empty pass records an entry');
  assert.equal(emptyEntry?.series_at, undefined, 'nothing was obtained, so no series marker');

  await setupSweep(provider);
  assert.equal(metricCalls.get(EMPTY), 1, 'empty CA must NOT be hammered on the next pass (backoff)');
});

test('a one-point chart does not complete T100 freshness and retries for a drawdown', async () => {
  open(':memory:');
  loadSetupCache(join(mkdtempSync(join(tmpdir(), 'setup-retry-partial-t100-')), 'nansen-cache.json'));
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    await installFakeDoor();
    const ca = 'CA-RETRY-PARTIAL-T100';
    let seriesCalls = 0;
    const flows: TokenFlowsClient = {
      tokenFlows: async (request) => {
        if (request.label === 'exchange') return flowRows([[2, 120], [1, 130]], now);
        seriesCalls++;
        return seriesCalls === 1
          ? flowRows([[2, 900]], now)
          : flowRows([[2, 900], [1, 600], [0, 700]], now);
      },
    };
    const provider = countingProvider(now, new Map());
    setPollerDeps(provider, null, flows);
    insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
    upsertTokenInfo(info(ca, now));

    await setupSweep(provider);
    assert.equal(seriesCalls, 1);
    assert.equal(getTokenState(ca, CHAIN)?.t100_multiple, null);
    assert.equal(getSetupCacheEntry(ca, CHAIN)?.series.length, 1, 'retain the partial chart points');
    assert.equal(getSetupCacheEntry(ca, CHAIN)?.series_at, undefined, 'an incomplete chart has no T100 success time');
    const retry = getSetupRetry(ca, CHAIN, 'series');
    assert.equal(retry?.misses, 1);
    assert.equal(retry?.nextAt, now + 60_000, 'partial data uses the bounded retry floor');
    await setupSweep(provider);
    assert.equal(seriesCalls, 1, 'the partial source is not hammered before the retry deadline');

    now += 60_001;
    await setupSweep(provider);
    assert.equal(seriesCalls, 2, 'incomplete T100 is retried after the bounded setup backoff');
    assert.ok(getTokenState(ca, CHAIN)?.t100_multiple != null, 'the later complete drawdown is stored');
  } finally {
    Date.now = realNow;
  }
});

test('provider error and incomplete drawdown keep an old observation due across cache loss', async (t) => {
  const ca = 'CA-T100-RETRY-OLD-VALUE';
  open(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 't100-retry-old-'));
  loadSetupCache(join(dir, 'initial.json'));
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
  upsertTokenInfo(info(ca, start));
  const oldAt = start - 2 * DAY;
  updateTokenAnalytics(ca, CHAIN, { t100Multiple: 1.056 }, oldAt);
  const calls = new Map<string, number>();
  const provider = countingProvider(start, calls);
  let attempts = 0;
  setPollerDeps(provider, null, { tokenFlows: async (req) => {
    if (req.label === 'exchange') return flowRows([[2, 120], [1, 130]], start);
    attempts++;
    if (attempts === 1) throw new Error('provider unavailable');
    if (attempts === 2) return flowRows([[2, 900], [2, 900], [1, 0]], start);
    if (attempts === 3) return flowRows([[2, 100], [1, Number.MIN_VALUE]], start); // finite rows, non-finite ratio
    return flowRows([[2, 900], [1, 600]], start);
  } });
  const original = getTokenState(ca, CHAIN)!.t100_history_json;
  for (let miss = 1; miss <= 3; miss++) {
    await setupSweep(provider);
    assert.equal(attempts, miss);
    const gate = getMetricPollCache(ca, CHAIN, 't100')!;
    assert.equal(gate.failure_count, miss);
    assert.equal(gate.response_at, null, 'an old multiple cannot turn partial/missing data into a success');
    assert.equal(getTokenState(ca, CHAIN)?.t100_history_json, original);
    assert.equal(getTokenState(ca, CHAIN)?.genesis_bal, 120, 'LF can succeed while T100 fails');
    assert.equal(getTokenState(ca, CHAIN)?.nansen_fresh_pct, 30, 'Fresh can succeed while T100 fails');
    loadSetupCache(join(dir, `lost-${miss}.json`));
    now = gate.next_allowed_at - 1;
    await setupSweep(provider);
    assert.equal(attempts, miss, 'durable retry stops repeated reads when the cache is missing');
    now = gate.next_allowed_at;
  }
  await setupSweep(provider);
  assert.equal(attempts, 4);
  assert.equal(getMetricPollCache(ca, CHAIN, 't100')?.failure_count, 0);
  assert.deepEqual(JSON.parse(getTokenState(ca, CHAIN)!.t100_history_json!).map((p: { t: number }) => p.t), [oldAt, now]);
  assert.equal(getTokenState(ca, CHAIN)?.t100_multiple, 1.5);
});

test('missing T100 retries stay isolated by chain for the same CA', async () => {
  open(':memory:');
  loadSetupCache(join(mkdtempSync(join(tmpdir(), 'setup-retry-chain-scope-')), 'nansen-cache.json'));
  const now = Date.now();
  const ca = 'CA-RETRY-CHAIN-SCOPE';
  const flowRequests: string[] = [];
  const flows: TokenFlowsClient = {
    tokenFlows: async (request) => {
      flowRequests.push(`${request.chain}:${request.label}`);
      return request.label === 'exchange' ? [] : flowRows([[2, 900], [1, 600], [0, 700]], now);
    },
  };
  const provider = countingProvider(now, new Map());
  setPollerDeps(provider, null, flows);

  for (const chain of ['sol', 'base'] as const) {
    insertTrackedCa({ address: ca, chain, note: '' });
    upsertTokenInfo({ ...info(ca, now), chain });
    putSetupCacheEntry({
      ca,
      chain,
      taken_at: now,
      window: 'week',
      series: [],
      exchange: [],
      t100_pct: chain === 'base' ? 40 : undefined,
      t100_multiple: chain === 'base' ? 1.5 : undefined,
      anchor_at: now,
      genesis_bal: 120,
      lf_rule: 'bucket-hour-v2',
      info_at: now,
      series_at: now,
    });
  }
  updateTokenAnalytics(ca, 'base', { t100Pct: 40, t100Multiple: 1.5, genesisBal: 120, anchorAt: now });

  await setupSweep(provider);

  assert.deepEqual(flowRequests, ['sol:top_100_holders'], 'only the chain with missing T100 should request source history');
  assert.equal(getTokenState(ca, 'base')?.t100_multiple, 1.5, 'the other chain remains unchanged');
  assert.ok(getTokenState(ca, 'sol')?.t100_multiple != null, 'the missing chain receives T100');
});
test('Fresh retry uses the durable metric gate after consecutive failures', async () => {
  open(':memory:');
  loadSetupCache(join(mkdtempSync(join(tmpdir(), 'setup-retry-fresh-gate-')), 'nansen-cache.json'));
  const initialNow = Date.now();
  let now = initialNow;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    await installFakeDoor();
    const ca = 'CA-FRESH-METRIC-GATE';
    insertTrackedCa({ address: ca, chain: CHAIN, note: '' });
    upsertTokenInfo(info(ca, initialNow));
    putSetupCacheEntry({
      ca, chain: CHAIN, taken_at: initialNow - DAY, window: '',
      series: [], exchange: [], info_at: initialNow - DAY, series_at: initialNow,
    });
    recordSetupRetry(ca, CHAIN, 'series', 2, initialNow + 60_000);
    recordSetupRetry(ca, CHAIN, 'lf', 3, initialNow + 120_000);
    const calls = new Map<string, number>();
    const base = countingProvider(initialNow, calls);
    const provider: MarketDataProvider = {
      ...base,
      metric: async () => {
        const count = (calls.get(ca) ?? 0) + 1;
        calls.set(ca, count);
        if (count < 3) throw new Error('temporary Fresh failure');
        return { nansenFreshPct: 24.7 };
      },
    };
    setPollerDeps(provider, null, installFakeFlows([], []));

    await setupSweep(provider);
    assert.equal(calls.get(ca), 1);
    let gate = getMetricPollCache(ca, CHAIN, 'gini')!.next_allowed_at;
    await setupSweep(provider);
    assert.equal(calls.get(ca), 1, 'must remain blocked before metric gate');

    now = gate;
    await setupSweep(provider);
    assert.equal(calls.get(ca), 2, 'second failure is retried at the metric gate');
    gate = getMetricPollCache(ca, CHAIN, 'gini')!.next_allowed_at;
    await setupSweep(provider);
    assert.equal(calls.get(ca), 2, 'second failure remains blocked before its next gate');

    now = gate;
    await setupSweep(provider);
    assert.equal(calls.get(ca), 3, 'third attempt is allowed at the durable metric gate');
    assert.equal(getTokenState(ca, CHAIN)?.nansen_fresh_pct, 24.7);
    assert.equal(getSetupRetry(ca, CHAIN, 'series')?.misses, 2, 'series retry state remains independent');
    assert.equal(getSetupRetry(ca, CHAIN, 'lf')?.misses, 3, 'LF retry state remains independent');
  } finally {
    Date.now = realNow;
  }
});
