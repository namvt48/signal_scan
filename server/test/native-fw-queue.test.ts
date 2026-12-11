import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getDb, getMetricPollCache, METRIC_RECOVERY_RETRY_MS, open, replaceMarketSubscriptions, saveMetricPollResponse } from '../src/db.js';
import { claimNativeFw, publishNativeFw, retryNativeFw } from '../src/native-fw-queue.js';

const START = 1_900_000_000_000, INTERVAL = 3_600_000, KIND = 'solanaFw';
const token = (c: string, dashboardFwMissing = false) => ({ address: c.repeat(32), chain: 'sol' as const, dashboardFwMissing });
function durableDb(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'native-fw-queue-'));
  const path = join(dir, 'market.sqlite');
  open(path);
  t.after(() => { getDb().close(); rmSync(dir, { recursive: true, force: true }); });
  return () => { getDb().close(); open(path); };
}

test('three missing dashboard claims then the oldest ordinary due claim; restart retains the owed turn', t => {
  const restart = durableDb(t);
  const ordinary = [token('1'), token('2')], dashboard = ['3', '4', '5', '6'].map(c => token(c, true));
  replaceMarketSubscriptions('a', ordinary, START - 1);
  replaceMarketSubscriptions('a', [...ordinary, ...dashboard], START);
  const next = () => claimNativeFw('sol', KIND, INTERVAL, START)?.address;
  assert.deepEqual([next(), next(), next()], dashboard.slice(0, 3).map(t => t.address));
  restart();
  assert.deepEqual([next(), next(), next(), next()], [ordinary[0].address, dashboard[3].address, ordinary[1].address, undefined]);
});

test('due gates, expired hints and repeated failures cannot displace missing first attempts', t => {
  open(':memory:');
  t.after(() => getDb().close());
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const failing = token('1', true), missing = token('2', true), ordinary = token('3');
  const next = () => claimNativeFw('sol', KIND, INTERVAL, now);
  replaceMarketSubscriptions('a', [failing], now);
  retryNativeFw(next()!);
  assert.equal(next(), undefined, 'a missing dashboard hint cannot bypass backoff');
  now += METRIC_RECOVERY_RETRY_MS;
  retryNativeFw(next()!);
  now += 2 * METRIC_RECOVERY_RETRY_MS + 1;
  replaceMarketSubscriptions('a', [failing, missing], now);
  assert.equal(next()?.address, missing.address, 'priority goes to the unserved miss over a repeatedly failing, older retry');
  assert.equal(next()?.address, failing.address, 'when the first-attempt cohort is empty, retry is still serviced');

  const late = token('4', true);
  replaceMarketSubscriptions('a', [ordinary], now);
  replaceMarketSubscriptions('a', [ordinary, late], now + 1, 100);
  replaceMarketSubscriptions('b', [ordinary, late], now + 1, 1000);
  now += 101;
  assert.equal(next()?.address, ordinary.address, 'unpruned expired leases and B markers grant no priority');
});

test('deadline demotion survives restart, fences both lanes and preserves the last good sample and backoff', t => {
  const restart = durableDb(t);
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const heavy = token('a');
  replaceMarketSubscriptions('a', [heavy], now, INTERVAL * 8);
  const lastGood = { history: [{ t: now - INTERVAL, value: 0 }] };
  saveMetricPollResponse(heavy.address, 'sol', KIND, now - INTERVAL, now, lastGood);
  const next = (lane: 'fast' | 'slow') => claimNativeFw('sol', KIND, INTERVAL, now, lane);
  const cache = () => getMetricPollCache(heavy.address, 'sol', KIND)!;
  const fast = next('fast')!;
  assert.equal(next('slow'), undefined);
  retryNativeFw(fast, true);
  assert.equal(publishNativeFw(fast, now, {}), false, 'late fast result cannot undo deadline demotion');
  restart();
  now = cache().next_allowed_at - 1;
  assert.equal(next('slow'), undefined);
  now++;
  assert.equal(next('fast'), undefined);
  const slow = next('slow')!;
  assert.equal(slow.previous?.response_json, JSON.stringify(lastGood));
  const ordinary = token('b');
  replaceMarketSubscriptions('a', [heavy, ordinary], now, INTERVAL * 8);
  assert.equal(next('fast')?.address, ordinary.address, 'slow reservation leaves other work independently claimable');
  assert.equal(next('fast'), undefined);
  retryNativeFw(slow); // a transient error in the slow lane does not promote it back to fast
  assert.equal(cache().next_allowed_at, now + 2 * METRIC_RECOVERY_RETRY_MS);
  assert.equal(cache().response_json, JSON.stringify(lastGood));
  now = cache().next_allowed_at;
  const interrupted = next('slow')!;
  replaceMarketSubscriptions('a', [heavy], now, INTERVAL * 8);
  restart();
  now = cache().next_allowed_at;
  assert.equal(next('fast'), undefined, 'an expired slow reservation can only be reclaimed by slow after restart');
  const renewed = next('slow')!;
  assert.equal(renewed.address, heavy.address);
  assert.equal(publishNativeFw(interrupted, now, {}), false, 'interrupted slow claim cannot overwrite its replacement');
  assert.ok(publishNativeFw(renewed, now, { history: [...lastGood.history, { t: now, value: 2 }] }));
  assert.equal(next('slow'), undefined);
  now += INTERVAL;
  assert.equal(next('fast')?.address, heavy.address, 'after a complete slow success its next refresh is ordinary fast work');
});

test('late work cannot publish or reclassify a removed and re-admitted mint', t => {
  open(':memory:');
  t.after(() => getDb().close());
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const heavy = token('c');
  replaceMarketSubscriptions('a', [heavy], now);
  const old = claimNativeFw('sol', KIND, INTERVAL, now)!;
  replaceMarketSubscriptions('a', [], now);
  replaceMarketSubscriptions('a', [heavy], ++now);
  retryNativeFw(old, true);
  assert.equal(publishNativeFw(old, now, {}), false);
  now += METRIC_RECOVERY_RETRY_MS;
  assert.equal(claimNativeFw('sol', KIND, INTERVAL, now, 'slow'), undefined);
  const current = claimNativeFw('sol', KIND, INTERVAL, now)!;
  assert.equal(current.address, old.address);
  assert.notEqual(current.id, old.id);
});

test('legacy subscription DB upgrades without dropping existing leases or silently promoting them', t => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-fw-leases-'));
  const path = join(dir, 'gateway.sqlite');
  const legacy = new Database(path);
  const ca = token('d').address;
  legacy.exec(`CREATE TABLE market_subscriptions(caller TEXT NOT NULL, ca TEXT NOT NULL, chain TEXT NOT NULL,
    expires_at INTEGER NOT NULL, PRIMARY KEY(caller,ca,chain))`);
  legacy.prepare(`INSERT INTO market_subscriptions VALUES('a', ?, 'sol', ?)`).run(ca, START + 60_000);
  legacy.close();
  open(path);
  t.after(() => { getDb().close(); rmSync(dir, { recursive: true, force: true }); });
  const row = getDb().prepare('SELECT ca, expires_at, dashboard_fw_missing FROM market_subscriptions').get();
  assert.deepEqual(row, { ca, expires_at: START + 60_000, dashboard_fw_missing: 0 });
});

test('adaptive nextIntervalMs delays re-claim beyond base interval and repeated slow failures back off to 24h-72h', t => {
  durableDb(t);
  const HOUR = 3_600_000;
  const BASE = 3 * HOUR;
  const slowCa = token('e');
  const adaptiveCa = token('f');
  let now = START;
  t.mock.timers.enable({ apis: ['Date'], now });
  replaceMarketSubscriptions('a', [adaptiveCa], now);

  // Publish with 4x adaptive interval (12h)
  const c1 = claimNativeFw('sol', 'solanaFw', BASE, now, 'fast')!;
  assert.equal(c1.address, adaptiveCa.address);
  assert.equal(publishNativeFw(c1, now, { history: [{ t: now, value: 1.5 }] }, 1.5, 4 * BASE), true);
  assert.equal(getMetricPollCache(adaptiveCa.address, 'sol', 'solanaFw')?.next_allowed_at, now + 4 * BASE);
  // Not due after 3h or 11h59m, due at 12h
  assert.equal(claimNativeFw('sol', 'solanaFw', BASE, now + BASE, 'fast'), undefined);
  assert.equal(claimNativeFw('sol', 'solanaFw', BASE, now + 4 * BASE - 1, 'fast'), undefined);
  assert.equal(claimNativeFw('sol', 'solanaFw', BASE, now + 4 * BASE, 'fast')?.address, adaptiveCa.address);

  // Repeated solana_fw_slow timeouts back off to 24h (fail 3), 48h (fail 4), 72h (fail 5+)
  replaceMarketSubscriptions('a', [adaptiveCa, slowCa], now);
  const cacheSlow = () => getMetricPollCache(slowCa.address, 'sol', 'solanaFw')!;
  for (let i = 0; i < 6; i++) {
    const lane = i === 0 ? 'fast' : 'slow';
    const claim = claimNativeFw('sol', 'solanaFw', BASE, now, lane)!;
    assert.equal(claim.address, slowCa.address);
    retryNativeFw(claim, true);
    const nextAt = cacheSlow().next_allowed_at;
    if (i === 3) assert.equal(nextAt, now + 24 * HOUR);
    if (i === 4) assert.equal(nextAt, now + 48 * HOUR);
    if (i === 5) assert.equal(nextAt, now + 72 * HOUR);
    t.mock.timers.setTime(nextAt);
    now = nextAt;
  }
});
