import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { config } from '../src/config.js';
import {
  cacheKey,
  getSetupCacheEntry,
  getSetupRetry,
  isSeriesFresh,
  loadSetupCache,
  mergeSetupCacheFiles,
  pruneSetupCache,
  putSetupCacheEntry,
  recordSetupRetry,
  type SetupCacheEntry,
} from '../src/setup-cache.js';

const PRUNE_MAX_AGE = Math.max(7 * config.pollSetupMs, config.pollFlowsMs);

/** Fresh temp file path in its own mkdtemp dir — tests never touch a real ./data. */
function tmpFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'setup-cache-test-')), 'nansen-cache.json');
}

function sampleEntry(ca: string, takenAt: number): SetupCacheEntry {
  return {
    ca,
    chain: 'sol',
    taken_at: takenAt,
    window: 'week',
    series_from: takenAt - 7 * 86_400_000,
    series: [{ t: '2026-09-16T02:00:00Z', total: 616_080_000, totalUsd: 1.5, holders: 100, inflow: 5 }],
    exchange: [{ t: '2026-09-16T02:00:00Z', total: 128_890_000 }],
    t100_pct: 12.3,
    t100_multiple: 1.42,
    anchor_at: takenAt - 7 * 86_400_000,
    lf_rule: 'bucket-day-v2',
    genesis_bal: 128_890_000,
    // New storable invariant: at least one marker must be set. A payload-bearing
    // entry carries the series marker; taken_at is not a marker on its own.
    info_at: takenAt,
    series_at: takenAt,
  };
}

test('round-trip: persisted cache reload preserves every field', () => {
  // Given a cache bound to a temp file and one fully-populated entry
  const file = tmpFile();
  loadSetupCache(file);
  const e = sampleEntry('caRT', Date.now());

  // When the entry is put
  putSetupCacheEntry(e);


  // And a fresh load rebuilds the map keyed `${chain}:${ca}` with every field intact
  const map = loadSetupCache(file);
  assert.equal(map.size, 1);
  assert.equal(cacheKey('caRT', 'sol'), 'sol:caRT'); // key format pinned for T3
  assert.ok(map.has('sol:caRT'));
  // sampleEntry already carries the Fix D markers; parseEntry keeps them verbatim
  // (the legacy taken_at backfill for markerless entries is covered in
  // setup-field-ttl.test.ts).
  assert.deepEqual(getSetupCacheEntry('caRT', 'sol'), { ...e, info_at: e.taken_at, series_at: e.taken_at });
});

test('put upserts: second put for the same (ca, chain) replaces the record', () => {
  // Given two successive puts for one (ca, chain)
  const file = tmpFile();
  loadSetupCache(file);
  putSetupCacheEntry(sampleEntry('caUp', 1_000));
  putSetupCacheEntry(sampleEntry('caUp', 2_000));

  // When the file is loaded again
  const map = loadSetupCache(file);

  // Then exactly one record survives — the latest
  assert.equal(map.size, 1);
  assert.equal(getSetupCacheEntry('caUp', 'sol')?.taken_at, 2_000);
});


test('missing file: load → empty map, never throws; put then creates dir + file', () => {
  // Given a path whose parent dir does not exist yet
  const file = join(mkdtempSync(join(tmpdir(), 'setup-cache-test-')), 'sub', 'nansen-cache.json');

  // When loading the missing file
  const map = loadSetupCache(file);

  // Then: empty map, no throw
  assert.equal(map.size, 0);
  assert.equal(getSetupCacheEntry('x', 'sol'), undefined);

  // And a subsequent put creates the parent dir and the file (atomic write)
  const e = sampleEntry('x', Date.now());
  putSetupCacheEntry(e);
  assert.deepEqual(readdirSync(dirname(file)), ['nansen-cache.json']);
  assert.deepEqual(getSetupCacheEntry('x', 'sol'), e);
});

test('corrupt / empty / wrong-envelope file: load → empty map, never throws', () => {
  const file = tmpFile();

  // Given/When/Then — every unreadable shape degrades to an empty map
  writeFileSync(file, '{not json');
  assert.equal(loadSetupCache(file).size, 0);

  writeFileSync(file, '');
  assert.equal(loadSetupCache(file).size, 0);

  writeFileSync(file, JSON.stringify({ version: 2, entries: [] })); // future envelope
  assert.equal(loadSetupCache(file).size, 0);

  writeFileSync(file, JSON.stringify({ version: 1, entries: 'nope' })); // entries not an array
  assert.equal(loadSetupCache(file).size, 0);

  writeFileSync(file, JSON.stringify([1, 2, 3])); // not an envelope at all
  assert.equal(loadSetupCache(file).size, 0);
  assert.equal(getSetupCacheEntry('anything', 'sol'), undefined);
});

test('malformed entries are skipped; the valid sibling survives', () => {
  // Given one good record, one with a non-finite derived field, one with an unknown chain
  const file = tmpFile();
  const good = sampleEntry('good', Date.now());
  const badDerived: Record<string, unknown> = { ...sampleEntry('badDerived', Date.now()), genesis_bal: null };
  const badChain: Record<string, unknown> = { ...sampleEntry('badChain', Date.now()), chain: 'polygon' };
  writeFileSync(file, JSON.stringify({ version: 1, entries: [good, badDerived, badChain] }));

  // When loading
  const map = loadSetupCache(file);

  // Then only the well-formed entry is in the map
  assert.equal(map.size, 1);
  // A present non-finite field drops the whole entry; a valid entry keeps its markers.
  assert.deepEqual(getSetupCacheEntry('good', 'sol'), { ...good, info_at: good.taken_at, series_at: good.taken_at });
  assert.equal(getSetupCacheEntry('badDerived', 'sol'), undefined);
  assert.equal(getSetupCacheEntry('badChain', 'sol'), undefined); // rejected at load → no key to find
});

test('put leaves no *.tmp behind — success path and blocked-target failure path', () => {
  // Given a working cache file
  const dir = mkdtempSync(join(tmpdir(), 'setup-cache-test-'));
  const file = join(dir, 'nansen-cache.json');
  loadSetupCache(file);

  // When a put succeeds
  putSetupCacheEntry(sampleEntry('ok', Date.now()));

  // Then the dir holds only the cache file — the tmp was renamed away
  assert.deepEqual(readdirSync(dir), ['nansen-cache.json']);

  // Given a target path that is a DIRECTORY (rename onto it must fail)
  const blockedDir = mkdtempSync(join(tmpdir(), 'setup-cache-test-'));
  const blocked = join(blockedDir, 'nansen-cache.json');
  mkdirSync(blocked);
  loadSetupCache(blocked); // unreadable target → empty map, no throw

  // When a put fails to persist
  const e2 = sampleEntry('t2', Date.now());
  putSetupCacheEntry(e2); // must not throw

  // Then no *.tmp survives and the in-memory entry is still there (cache degrades, never crashes)
  assert.deepEqual(readdirSync(blockedDir), ['nansen-cache.json']);
  assert.deepEqual(getSetupCacheEntry('t2', 'sol'), e2);
});

test('prune keeps an active overdue CA and fresh untracked data, expiring only stale inactive entries', () => {
  const file = tmpFile();
  loadSetupCache(file);
  const now = Date.now();
  const boundary = now - PRUNE_MAX_AGE;
  putSetupCacheEntry(sampleEntry('temporarilyUntracked', now));
  putSetupCacheEntry(sampleEntry('dropAncient', boundary - 1));
  putSetupCacheEntry(sampleEntry('activeOverdue', boundary - 1));
  putSetupCacheEntry(sampleEntry('keepBoundary', boundary));
  const freshSeriesAt = now - config.pollFlowsMs + 1;
  putSetupCacheEntry({ ...sampleEntry('freshSeries', boundary - 1), series_at: freshSeriesAt });

  const tracked = new Set([cacheKey('activeOverdue', 'sol'), cacheKey('freshSeries', 'sol')]);
  assert.equal(pruneSetupCache(now, tracked), 1);

  const persisted = loadSetupCache(file);
  assert.equal(persisted.size, 4);
  assert.equal(getSetupCacheEntry('activeOverdue', 'sol')?.series_at, boundary - 1);
  assert.ok(getSetupCacheEntry('temporarilyUntracked', 'sol'));
  assert.equal(getSetupCacheEntry('dropAncient', 'sol'), undefined);
  assert.ok(getSetupCacheEntry('keepBoundary', 'sol'));
  const fresh = getSetupCacheEntry('freshSeries', 'sol');
  assert.ok(fresh && isSeriesFresh(fresh, now));
  assert.equal(isSeriesFresh(fresh, now + 1), false, 'retention does not extend the series TTL');
});

test('prune preserves retry backoff through temporary untracking and reaps abandoned retries', () => {
  const file = tmpFile();
  loadSetupCache(file);
  const now = Date.now();
  const tracked = new Set([cacheKey('stillTracked', 'sol')]);
  const nextAt = now + 60_000;
  const oldNextAt = now - PRUNE_MAX_AGE - 1;
  recordSetupRetry('rotates', 'sol', 'series', 3, nextAt);
  recordSetupRetry('abandoned', 'sol', 'lf', 4, oldNextAt);
  recordSetupRetry('stillTracked', 'sol', 'lf', 4, oldNextAt);

  pruneSetupCache(now, tracked);
  loadSetupCache(file);
  assert.deepEqual(getSetupRetry('rotates', 'sol', 'series'), { misses: 3, nextAt });
  assert.equal(getSetupRetry('abandoned', 'sol', 'lf'), undefined);
  assert.deepEqual(getSetupRetry('stillTracked', 'sol', 'lf'), { misses: 4, nextAt: oldNextAt });
});

test('config: setupCacheFile defaults beside dbPath (prod DB_PATH=/data/… → /data/nansen-cache.json)', () => {
  // The default must land in the SAME directory as the SQLite DB (bind mount ./data:/data),
  // so a DB reset and `make deploy` both leave the cache alive.
  assert.equal(config.setupCacheFile, join(dirname(config.dbPath), 'nansen-cache.json'));
});

// Decouple the CA crawl marker from the chart payload (2026-09-29): 343 CAs had
// current numeric Nansen data but no cache entry only because isStorable demanded
// non-empty series/exchange. A marker-carrying, payload-less entry must persist.
test('marker-only entry: empty payload + both markers — put accepted, reload keeps them', () => {
  const file = tmpFile();
  loadSetupCache(file);
  const now = Date.now();
  const markerOnly: SetupCacheEntry = {
    ca: 'caMarkerOnly',
    chain: 'sol',
    taken_at: now,
    window: '',
    series_from: undefined,
    series: [],
    exchange: [],
    t100_pct: undefined,
    t100_multiple: undefined,
    anchor_at: undefined,
    genesis_bal: undefined,
    info_at: now - 1_000,
    series_at: now - 2_000,
  };

  putSetupCacheEntry(markerOnly);

  assert.notEqual(getSetupCacheEntry('caMarkerOnly', 'sol'), undefined, 'a marker-carrying payload-less entry is storable');
  const reloaded = loadSetupCache(file).get('sol:caMarkerOnly');
  assert.ok(reloaded, 'the marker-only entry survives a reload');
  assert.equal(reloaded.info_at, now - 1_000, 'info_at marker intact');
  assert.equal(reloaded.series_at, now - 2_000, 'series_at marker intact');
  assert.deepEqual(reloaded.series, []);
  assert.deepEqual(reloaded.exchange, []);
  assert.equal(reloaded.series_from, undefined, 'an absent numeric stays undefined (never a NaN)');

  // A present non-finite numeric is still refused — the original C3 intent holds.
  const before = getSetupCacheEntry('caMarkerOnly', 'sol');
  putSetupCacheEntry({ ...markerOnly, t100_pct: Number.NaN });
  assert.deepEqual(getSetupCacheEntry('caMarkerOnly', 'sol'), before, 'a NaN field must not round-trip');
});
test('legacy cache merge unions A/B keys and keeps the newest series plus retry deadlines', () => {
  const destination = tmpFile();
  const sourceA = tmpFile();
  const sourceB = tmpFile();
  const current = { ...sampleEntry('shared', 1_000), genesis_bal: 0 };
  const fromA = sampleEntry('a-only', 2_000);
  const sharedA = { ...sampleEntry('shared', 3_000), t100_multiple: 3 };
  const fromB = sampleEntry('b-only', 4_000);
  const sharedB = { ...sampleEntry('shared', 5_000), t100_multiple: 5 };
  writeFileSync(destination, JSON.stringify({
    version: 2,
    entries: [current],
    retries: { 'sol:shared:series': { misses: 1, nextAt: 10_000 } },
  }));
  writeFileSync(sourceA, JSON.stringify({
    version: 2,
    entries: [fromA, sharedA],
    retries: { 'sol:shared:series': { misses: 2, nextAt: 20_000 } },
  }));
  writeFileSync(sourceB, JSON.stringify({
    version: 2,
    entries: [fromB, sharedB],
    retries: { 'sol:shared:series': { misses: 3, nextAt: 15_000 } },
  }));

  assert.equal(mergeSetupCacheFiles([sourceA, sourceB], destination).size, 3);
  const merged = loadSetupCache(destination);
  assert.deepEqual([...merged.keys()].sort(), ['sol:a-only', 'sol:b-only', 'sol:shared']);
  assert.equal(merged.get('sol:shared')?.t100_multiple, 5);
  assert.equal(merged.get('sol:shared')?.genesis_bal, 0, 'the newest chart must not replace the first Sol LF');
  assert.equal(merged.get('sol:shared')?.taken_at, 5_000);
  assert.deepEqual(getSetupRetry('shared', 'sol', 'series'), { misses: 2, nextAt: 20_000 });
});
