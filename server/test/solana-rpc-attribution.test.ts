import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { MonitorCollector } from '../src/monitor/collector.js';
import { readMonitorConfig } from '../src/monitor/config.js';
import { OpsAlerts } from '../src/monitor/ops-alerts.js';
import { MonitorStore } from '../src/monitor/store.js';
import { clearRpcUsage, snapshotRpcUsage } from '../src/providers/rpc-usage.js';
import { SolanaRpcClient } from '../src/providers/solana.js';
import { limiters } from '../src/ratelimit/index.js';
import { LimiterRegistry } from '../src/ratelimit/registry.js';
import { rpcEndpointId, rpcKeyEntry } from '../src/shared/rpc-key.js';

const sixHours = 6 * 60 * 60 * 1_000;
const success = () => Response.json({ jsonrpc: '2.0', result: [] });
const quota = (status: number) => Response.json({ jsonrpc: '2.0', error: { code: -32429, message: 'max usage reached' } }, { status });

// Production images run Node 20, before Promise.withResolvers.
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function isolate(t: TestContext): void {
  clearRpcUsage();
  t.after(clearRpcUsage);
  const isolated = new LimiterRegistry({ 'solana-rpc': {} });
  t.mock.method(limiters, 'run', isolated.run.bind(isolated));
}

function observeCredits(t: TestContext, metrics: () => object = () => ({})) {
  const store = new MonitorStore(':memory:');
  t.after(() => store.close());
  const cfg = readMonitorConfig({ MONITOR_API_TOKEN: 'test', TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_OPS_CHAT_ID: 'test' });
  const collector = new MonitorCollector(store, cfg, async url => {
    if (url === `${cfg.apiAUrl}/api/monitor/metrics`) return Response.json({ rpcUsage: snapshotRpcUsage(), ...metrics() });
    if (url === `${cfg.gatewayUrl}/monitor/metrics`) return Response.json({ gmgnKeys: [] });
    return Response.json({ ok: true });
  });
  const sent: string[] = [];
  const alerts = new OpsAlerts(store, cfg, { sendOpsAlert: async text => { sent.push(text); } });
  return async () => {
    await collector.collect();
    await alerts.tick();
    return sent.filter(message => message.includes('credit'));
  };
}

test('a cached client cannot rearm credit alerts or move quota counts when a second client reloads reversed slots', async t => {
  isolate(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const poll = observeCredits(t);
  const bad = 'https://reorder-bad.invalid';
  const good = 'https://reorder-good.invalid';
  let configured = [bad, good];
  const cached = new SolanaRpcClient(configured, 5_000, 'fomo');
  const reloadable = new SolanaRpcClient(configured, 5_000, 'fomo', () => configured);
  const hits: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    hits.push(String(url));
    return url === bad ? quota(Date.now() === start ? 429 : 200) : success();
  });

  await reloadable.getSignaturesForAddress('initial');
  const first = await poll();
  assert.equal(first.length, 1);
  assert.ok(first[0]!.includes(`Solana RPC #1 (${rpcEndpointId(bad).slice(0, 8)})`));
  configured = [good, bad];
  reloadable.refreshEndpoints(true);
  t.mock.timers.tick(1_000);
  await cached.getSignaturesForAddress('healthy-during-cooldown');
  await poll(); // In the broken implementation this success rearmed the bad key.
  t.mock.timers.tick(sixHours - 1_000);
  // The reloaded client's next round-robin turn is now slot #2: the same bad key.
  await reloadable.getSignaturesForAddress('first-retry');
  assert.deepEqual(await poll(), first);
  assert.deepEqual(hits, [bad, good, good, bad, good]);

  const rows = snapshotRpcUsage();
  const badRow = rows.find(row => row.endpointId === rpcEndpointId(bad));
  const goodRow = rows.find(row => row.endpointId === rpcEndpointId(good));
  assert.ok(badRow && goodRow);
  assert.deepEqual([badRow.endpointIndex, badRow.requests, badRow.failures, badRow.creditExhausted, badRow.successes], [1, 2, 2, 2, 0]);
  assert.equal(badRow.lastSuccessfulAt, undefined);
  assert.equal(badRow.lastCreditExhaustedAt, start + sixHours);
  assert.equal(badRow.retiredUntil, start + 2 * sixHours);
  assert.deepEqual([goodRow.endpointIndex, goodRow.requests, goodRow.successes, goodRow.failures, goodRow.creditExhausted], [0, 3, 3, 0, 0]);
  assert.equal(goodRow.lastSuccessfulAt, start + sixHours);
  assert.equal(goodRow.lastCreditExhaustedAt, undefined);
});

test('in-flight and subsequent observations from a removed endpoint do not resurrect it or alter its replacement', async t => {
  isolate(t);
  const removed = 'https://attribution-removed.invalid';
  const replacement = 'https://attribution-replacement.invalid';
  const stale = new SolanaRpcClient([removed], 5_000, 'fomo');
  const current = new SolanaRpcClient([removed], 5_000, 'fomo');
  const dispatched = deferred<void>();
  const pending = deferred<Response>();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    assert.equal(url, removed);
    dispatched.resolve();
    return ++calls === 1 ? pending.promise : quota(429);
  });

  const inFlight = stale.getSignaturesForAddress('in-flight');
  await dispatched.promise;
  current.setEndpoints([replacement]);
  pending.resolve(success());
  await inFlight;
  await assert.rejects(stale.getSignaturesForAddress('stale-dispatch'), /credit exhausted/);
  const rows = snapshotRpcUsage();
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row!.endpointId, rpcEndpointId(replacement));
  assert.deepEqual([row!.requests, row!.successes, row!.failures, row!.creditExhausted, row!.lastAt], [0, 0, 0, 0, null]);
  assert.equal(row!.retiredUntil, undefined);
  assert.equal(row!.lastSuccessfulAt, undefined);
});

test('two URL aliases share a six-hour quota and one Telegram incident while the healthy key and URL counters stay independent', async t => {
  isolate(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const a = 'https://mainnet.helius-rpc.com/?api-key=alias-fixture';
  const b = 'https://rpc.helius.xyz/?cluster=mainnet&api-key=alias-fixture';
  const healthy = 'https://mainnet.helius-rpc.com/?api-key=other-fixture';
  const keyId = rpcKeyEntry('sol', a, 1)!.keyId;
  let balance = 0;
  const poll = observeCredits(t, () => ({
    rpcKeys: [a, b, healthy].map((url, index) => rpcKeyEntry('sol', url, index + 1)),
    heliusUsage: [
      { projectId: '00000000-0000-4000-8000-000000000001', endpointIndexes: [0, 1], remaining: balance, creditsUsed: 100 - balance, limit: 100, fetchedAtMs: Date.now(), error: null },
      { projectId: '00000000-0000-4000-8000-000000000002', endpointIndexes: [2], remaining: 100, creditsUsed: 0, limit: 100, fetchedAtMs: Date.now(), error: null },
    ],
  }));
  const aFirst = new SolanaRpcClient([a, b, healthy], 5_000, 'fomo');
  const bFirst = new SolanaRpcClient([b, a, healthy], 5_000, 'application');
  const hits: string[] = [];
  let funded = false;
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    hits.push(String(url));
    return url === healthy || funded ? success() : quota(url === a ? 429 : 200);
  });

  await aFirst.getSignaturesForAddress('initial');
  assert.deepEqual(hits, [a, healthy]);
  assert.equal(aFirst.getActiveEndpointCount(), 1);
  const first = await poll();
  assert.equal(first.length, 1);
  assert.ok(first[0]!.includes(keyId.slice(0, 8)));
  assert.doesNotMatch(first[0]!, /alias-fixture|https?:/);
  t.mock.timers.tick(sixHours - 1);
  await bFirst.getSignaturesForAddress('before-boundary');
  assert.deepEqual(hits, [a, healthy, healthy]);
  t.mock.timers.tick(1);
  await bFirst.getSignaturesForAddress('boundary');
  assert.deepEqual(hits, [a, healthy, healthy, b, healthy]);
  assert.deepEqual(await poll(), first);

  const rows = snapshotRpcUsage().filter(row => row.requests > 0);
  assert.deepEqual(rows.filter(row => row.keyId === keyId).map(row => [row.endpointId, row.creditExhausted]),
    [[rpcEndpointId(a), 1], [rpcEndpointId(b), 1]]);
  assert.equal(rows.filter(row => row.endpointId === rpcEndpointId(healthy)).reduce((sum, row) => sum + row.successes, 0), 3);
  funded = true;
  t.mock.timers.tick(sixHours);
  await bFirst.getSignaturesForAddress('isolated-success-on-alias');
  assert.deepEqual(await poll(), first);
  funded = false;
  t.mock.timers.tick(1);
  await aFirst.getSignaturesForAddress('repeated-exhaustion');
  assert.deepEqual(await poll(), first); // The RPC succeeded but billing stayed at zero: same incident.
  t.mock.timers.tick(1);
  balance = 50;
  const recovered = await poll();
  assert.equal(recovered.length, 2);
  assert.match(recovered[1]!, /Helius key đã khôi phục credit/);
  balance = 0;
  t.mock.timers.tick(sixHours);
  const probe = new SolanaRpcClient([a, b, healthy], 5_000, 'fomo');
  await probe.getSignaturesForAddress('new-outage');
  const second = await poll();
  assert.equal(second.length, 3);
  assert.match(second[2]!, /Helius key hết credit/);
  assert.ok(second[2]!.includes(keyId.slice(0, 8)));
});

test('only one alias probes a known exhausted credential at expiry while another request can fall back', async t => {
  isolate(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const a = 'https://mainnet.helius-rpc.com/?api-key=flight-fixture';
  const b = 'https://mainnet.helius.xyz/?api-key=flight-fixture';
  const healthy = 'https://rpc.helius.xyz/?api-key=flight-healthy';
  const primary = new SolanaRpcClient([a], 5_000, 'fomo');
  const sibling = new SolanaRpcClient([b, healthy], 5_000);
  const began = deferred<void>();
  const retry = deferred<Response>();
  const hits: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    hits.push(String(url));
    if (url === healthy) return success();
    if (Date.now() === start || url === b) return quota(429);
    began.resolve();
    return retry.promise;
  });
  await assert.rejects(primary.getSignaturesForAddress('initial'), /credit exhausted/);
  t.mock.timers.tick(sixHours);
  const probe = assert.rejects(primary.getSignaturesForAddress('retry'), /credit exhausted/);
  await began.promise;
  try { await sibling.getSignaturesForAddress('overlap'); } finally { retry.resolve(quota(200)); }
  await probe;
  assert.deepEqual(hits, [a, a, healthy]);
  assert.equal(primary.getCreditCooldownUntil(), start + 2 * sixHours);
});
