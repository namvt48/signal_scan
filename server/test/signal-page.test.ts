import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSignalPage, buildTargetSignalPage } from '../src/signal-page.js';
import { createDashboardSnapshots, DashboardSnapshot, signalKey } from '../src/dashboard-snapshot.js';
import { assembleSignals, type TokenSignal } from '../src/signals.js';
import { config } from '../src/config.js';
import { insertTrackedCa, open, saveMetricPollResponse } from '../src/db.js';
import { cacheGmgnFw, readDashboardSolanaFw, readGmgnFw } from '../src/gmgn-fw.js';
import type { Tier } from '../src/shared/tier.js';

/** Minimal DTO: only the fields buildSignalPage reads are meaningful. */
function signal(id: string, tier: Tier | null, score: number, activityAt: number, volume24h: number, fomoTs = 0): TokenSignal {
  return {
    id,
    ca: `ca-${id}`,
    chain: 'sol',
    trackedWallets: [],
    fomoUsers: fomoTs === 0 ? [] : [{ handle: '@u', buyUsd: 1, sellUsd: 0, buys: 1, sells: 0, trades: 1, lastTs: fomoTs }],
    nansen: { score, pass: { fresh: score >= 1, t100: false, lf: false }, freshCurrent: true },
    holders: 0,
    trackedInflow: 0,
    trackedActivityAt: activityAt,
    trackedHolding: 0,
    volume24h,
    tier,
  };
}

const options = { allFactors: false, showFomo: false, limit: 100, offset: 0 };

// score>=1 passers and explicitly tiered rows form the dashboard; the rest stay hidden.
const rows: TokenSignal[] = [
  signal('pass-old', null, 2, 1_000, 10),
  signal('pass-new', null, 1, 5_000, 20),
  signal('tier-b', 'B', 0, 3_000, 30),
  signal('hidden', null, 0, 9_000, 40),
  signal('pass-p', 'P', 3, 7_000, 50),
];

test('dashboard view keeps passers and tiered rows, and orders by newest activity', () => {
  const page = buildSignalPage(rows, options);
  assert.deepEqual(page.rows.map((row) => row.id), ['pass-new', 'tier-b', 'pass-old', 'pass-p']);
  assert.equal(page.total, 4);
});

test('a page is a contiguous, globally ordered slice of the full view', () => {
  const first = buildSignalPage(rows, { ...options, limit: 2 });
  const second = buildSignalPage(rows, { ...options, limit: 2, offset: 2 });
  const full = buildSignalPage(rows, options);
  assert.deepEqual([...first.rows, ...second.rows].map((row) => row.id), full.rows.map((row) => row.id));
  assert.equal(first.total, full.total);
  assert.equal(second.total, full.total);
});

test('stats describe the full view, not the returned slice', () => {
  const page = buildSignalPage(rows, { ...options, limit: 1 });
  assert.equal(page.rows.length, 1);
  assert.deepEqual(page.stats, { tracked: 5, active: 4, watch: 1, volume24h: 110, tiers: { s: 0, a: 0, b: 1 } });
});

test('rated view drops P, orders S+ down to B, and counts tiers across the whole list', () => {
  const ratedRows: TokenSignal[] = [
    signal('b-new', 'B', 0, 9_000, 1),
    signal('s-plus', 'S+', 0, 1_000, 2),
    signal('pass-p', 'P', 3, 8_000, 3),
    signal('a-old', 'A', 0, 2_000, 4),
  ];
  const page = buildSignalPage(ratedRows, { ...options, view: 'rated' });
  assert.deepEqual(page.rows.map((row) => row.id), ['s-plus', 'a-old', 'b-new']);
  assert.equal(page.total, 3);
  assert.deepEqual(page.stats.tiers, { s: 1, a: 1, b: 1 });
});

test('allFactors widens the dashboard to every tracked CA', () => {
  const page = buildSignalPage(rows, { ...options, allFactors: true });
  assert.equal(page.total, rows.length);
});
test('targeted dashboard page centers the row in the globally ordered list', () => {
  const signals = Array.from({ length: 120 }, (_, index) =>
    signal(`row-${index}`, null, 0, index, 1));
  const page = buildTargetSignalPage(
    signals,
    { view: 'dashboard', allFactors: true, showFomo: false, limit: 10, offset: 0 },
    { ca: 'ca-row-60', chain: 'sol' },
  );
  assert.ok(page);
  assert.equal(page.total, 120);
  assert.equal(page.targetIndex, 59);
  assert.equal(page.offset, 54);
  assert.equal(page.rows.length, 10);
  assert.equal(page.rows[5].ca, 'ca-row-60');
});

test('targeted dashboard page returns null when the row is outside debug inventory', () => {
  const page = buildTargetSignalPage(
    rows,
    { view: 'dashboard', allFactors: true, showFomo: false, limit: 10, offset: 0 },
    { ca: 'not-present', chain: 'sol' },
  );
  assert.equal(page, null);
});

test('showFomo orders by the newest FOMO trade when it is newer than tracked activity', () => {
  const fomoRows = [signal('tracked-newer', null, 1, 9_000, 0, 1_000), signal('fomo-newer', null, 1, 1_000, 0, 12_000)];
  const without = buildSignalPage(fomoRows, options);
  const withFomo = buildSignalPage(fomoRows, { ...options, showFomo: true });
  assert.deepEqual(without.rows.map((row) => row.id), ['tracked-newer', 'fomo-newer']);
  assert.deepEqual(withFomo.rows.map((row) => row.id), ['fomo-newer', 'tracked-newer']);
});

test('keyed refresh preserves loaded order and appends unseen rows without duplicating the new head', () => {
  const old = signal('old', 'A', 1, 1, 10);
  const updated = signal('updated', 'B', 1, 5, 20);
  const head = { ...signal('head', 'S', 1, 10, 30), ca: old.ca, chain: 'base' as const };
  const tail = signal('tail', null, 1, 0, 40);
  const snapshot = new DashboardSnapshot([old, updated, head, tail], false, false);
  const page = snapshot.select('dashboard', [signalKey(old), 'sol:removed', signalKey(updated), signalKey(old)], 60, 0, 2);
  assert.deepEqual(page.rows, [old, updated]);
  assert.deepEqual(page.head, [head]);
  assert.deepEqual(page.next, [tail]);
  assert.equal(page.total, 4);
  assert.equal(page.stats.volume24h, 100);
});

test('snapshot versions coalesce writes, expire time-dependent data and keep last good rows on rebuild failure', async () => {
  let now = 0;
  let revision = 'initial';
  let fail = false;
  const errors: unknown[] = [];
  const snapshots = createDashboardSnapshots(
    () => revision,
    (time) => {
      if (fail) throw new Error('database unavailable');
      return [signal(String(time), null, 1, time, time)];
    },
    false,
    () => now,
  );
  const refresh = () => snapshots.refresh(false, (error) => errors.push(error));
  const initial = await snapshots.get(false);
  revision = 'new commit';
  now = 4_999;
  await refresh();
  assert.equal((await snapshots.get(false)).version, initial.version);
  now = 5_000;
  await refresh();
  const changed = await snapshots.get(false);
  assert.notEqual(changed.version, initial.version);
  assert.equal(changed.view('dashboard').rows[0].volume24h, 5_000);
  now = 34_999;
  await refresh();
  assert.equal((await snapshots.get(false)).version, changed.version);
  now = 35_000;
  fail = true;
  await refresh();
  assert.equal(errors.length, 1);
  assert.equal((await snapshots.get(false)).version, changed.version);
  fail = false;
  await refresh();
  assert.equal((await snapshots.get(false)).view('dashboard').rows[0].volume24h, 35_000);
});

test('a read after invalidation does not reuse an in-flight pre-save snapshot', async () => {
  let releaseOld!: () => void;
  const oldBuild = new Promise<void>((resolve) => { releaseOld = resolve; });
  let revision = 'before';
  const snapshots = createDashboardSnapshots(
    () => revision,
    async () => {
      const started = revision;
      if (started === 'before') await oldBuild;
      return [signal(started, null, 1, 0, 0)];
    },
    false,
  );

  const previousRead = snapshots.get(false);
  await Promise.resolve();
  revision = 'after';
  snapshots.invalidate();
  const nextRead = snapshots.get(false);
  releaseOld();

  assert.equal((await nextRead).view('dashboard').rows[0]?.ca, 'ca-after');
  assert.equal((await previousRead).view('dashboard').rows[0]?.ca, 'ca-after');
});

test('subscription hints use only the cached default dashboard and a missing displayed FW, not a missing native sample', async () => {
  const missing = signal('missing', 'B', 0, 0, 0);
  const zero = { ...signal('zero', null, 1, 0, 0), gmgnFw: { pct: 0, updatedAt: 1, current: false, history: [{ t: 1, value: 0 }] } };
  const hidden = signal('hidden', null, 0, 0, 0);
  const evm = { ...signal('evm', 'A', 0, 0, 0), chain: 'eth' as const };
  let now = 0, builds = 0;
  const snapshots = createDashboardSnapshots(() => '', () => { builds++; return [hidden, zero, missing, evm]; }, false, () => now);
  await snapshots.get(true);
  assert.deepEqual([...snapshots.missingDashboardSolFw()], [], 'no debug fallback or synchronous default rebuild');
  await snapshots.get(false);
  assert.deepEqual([...snapshots.missingDashboardSolFw()], [missing.ca]);
  now += 120_000;
  assert.deepEqual([...snapshots.missingDashboardSolFw()], [], 'a failed/stalled rebuild cannot renew priority forever');
  assert.equal(builds, 2);
});

test('dashboard retains per-reading supply coverage without relabelling exact zeros or legacy partials', t => {
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  open(':memory:');
  const ca = 'dashboard-fw-coverage';
  insertTrackedCa({ address: ca, chain: 'sol', note: '' });
  const now = Date.now();
  const older = { t: now - 3, value: 2 };
  const exact = { t: now - 2, value: 0 };
  const estimated = { t: now - 1, value: 0, supplyGapPct: 2 };
  const current = { t: now, value: 0 };
  cacheGmgnFw(ca, 'sol', older.t, older.value);
  const row = () => buildSignalPage(assembleSignals(now, true), { ...options, allFactors: true }).rows[0]?.gmgnFw;
  const sample = { history: [exact], estimatedHistory: [estimated], unresolvedSupplyPct: 0 };
  saveMetricPollResponse(ca, 'sol', 'solanaFw', estimated.t, now, sample);
  assert.equal(readGmgnFw(sample, estimated.t, now), undefined, 'legacy exact-only reader cannot publish the estimate');
  assert.deepEqual(row(), { pct: 0, updatedAt: estimated.t, current: true, supplyGapPct: 2, history: [older, exact, estimated] });
  const excess = { ...estimated, supplyGapPct: -2 };
  saveMetricPollResponse(ca, 'sol', 'solanaFw', excess.t, now, { ...sample, estimatedHistory: [excess] });
  assert.deepEqual(row(), { pct: 0, updatedAt: excess.t, current: true, supplyGapPct: -2, history: [older, exact, excess] });
  for (const gap of [0, -2.001, 2.001, null, '1']) {
    saveMetricPollResponse(ca, 'sol', 'solanaFw', estimated.t, now, { ...sample, estimatedHistory: [{ ...estimated, supplyGapPct: gap }] });
    assert.deepEqual(row()?.history, [older]);
  }
  saveMetricPollResponse(ca, 'sol', 'solanaFw', estimated.t, now, { ...sample, history: [null] });
  assert.deepEqual(row()?.history, [older], 'a malformed retained point must not break the dashboard');
  saveMetricPollResponse(ca, 'sol', 'solanaFw', estimated.t, now, { ...sample, unresolvedSupplyPct: 0.001 });
  assert.deepEqual(row()?.history, [older]);
  const recovered = { ...sample, history: [exact, current] };
  saveMetricPollResponse(ca, 'sol', 'solanaFw', now, now, recovered);
  assert.deepEqual(row(), { pct: 0, updatedAt: now, current: true, history: [older, exact, estimated, current] });
  assert.deepEqual(readGmgnFw(recovered, now, now)?.history, [exact, current]);
});

test('private Solana reader accepts only a matched, denominator-adjusted bounded age interval', () => {
  const t = 12, value = 20, unresolvedSupplyPct = 0.01;
  for (const supplyGapPct of [undefined, -2, 2]) {
    const ageUpperPct = value + unresolvedSupplyPct / (1 - (supplyGapPct ?? 0) / 100);
    const fields = { ageUpperPct, unresolvedSupplyPct, ...(supplyGapPct === undefined ? {} : { supplyGapPct }) };
    const point = { t, value, ...fields };
    const payload = { history: [], estimatedHistory: [point], pct: value, ...fields };
    assert.deepEqual(readDashboardSolanaFw(payload, t, t), { pct: value, updatedAt: t, current: true, history: [point], ...fields });
    assert.equal(readGmgnFw(payload, t, t), undefined);
    for (const mismatch of [{ pct: undefined }, { pct: value + 1 }, { ageUpperPct: undefined }, { ageUpperPct: value },
      { unresolvedSupplyPct: undefined }, { unresolvedSupplyPct: 0.005 }, { supplyGapPct: 1 }]) {
      assert.equal(readDashboardSolanaFw({ ...payload, ...mismatch }, t, t), undefined);
    }
    for (const invalid of [{ unresolvedSupplyPct: 0 }, { unresolvedSupplyPct: 0.010000001 }, { unresolvedSupplyPct: '0.01' },
      { unresolvedSupplyPct: null }, { unresolvedSupplyPct: undefined }, { ageUpperPct: undefined }, { ageUpperPct: NaN },
      { ageUpperPct: 101 }, { ageUpperPct: value - 1 }, { ageUpperPct: value + 0.009 }]) {
      const malformed = { ...payload, ...invalid, estimatedHistory: [{ ...point, ...invalid }] };
      assert.equal(readDashboardSolanaFw(malformed, t, t), undefined);
    }
    const exact = { t: t + 1, value: 0 };
    const recovered = { history: [exact], estimatedHistory: [point], unresolvedSupplyPct: 0 };
    assert.deepEqual(readDashboardSolanaFw(recovered, exact.t, exact.t)?.history, [point, exact]);
    assert.deepEqual(readGmgnFw(recovered, exact.t, exact.t)?.history, [exact]);
    for (const read of [readDashboardSolanaFw, readGmgnFw]) {
      assert.equal(read({ ...recovered, history: [point, exact] }, exact.t, exact.t), undefined, 'estimated point in exact history');
      assert.equal(read({ ...recovered, history: [{ t, value }, exact] }, exact.t, exact.t), undefined, 'overlapping timestamps');
    }
  }
});

test('assigned 30D is a point inside the real interval, never exact history or permission to ignore other unknown ages', () => {
  const t = 123, exact = { t: t + 1, value: 0 };
  const fields = { ageLowerPct: 20, ageUpperPct: 20.505, supplyGapPct: 2, assumed30dSupplyPct: 0.49, unresolvedSupplyPct: 0.4949 };
  for (const value of [20, 20.5]) {
    const point = { t, value, ...fields };
    const payload = { history: [], estimatedHistory: [point], pct: value, ...fields };
    assert.deepEqual(readDashboardSolanaFw(payload, t, t)?.history, [point]);
    assert.equal(readGmgnFw(payload, t, t), undefined);
    assert.deepEqual(readGmgnFw({ history: [exact], estimatedHistory: [point] }, exact.t, exact.t)?.history, [exact]);
    for (const invalid of [{ ageLowerPct: undefined }, { assumed30dSupplyPct: null }, { ageLowerPct: 20.1 },
      { ageUpperPct: 20.5 }, { assumed30dSupplyPct: 0.48 }, { assumed30dSupplyPct: 0.5 }]) {
      assert.equal(readDashboardSolanaFw({ ...payload, ...invalid, estimatedHistory: [{ ...point, ...invalid }] }, t, t), undefined);
    }
    assert.equal(readDashboardSolanaFw({ ...payload, ageLowerPct: 19 }, t, t), undefined);
  }
});
