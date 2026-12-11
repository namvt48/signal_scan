import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getDb, getSetting, getTokenState, listTrackedCas, open, saveMetricPollResponse } from '../src/db.js';
import { migrateLegacyMarketDatabases, restoreLegacySolLf } from '../src/market-data-migration.js';

test('legacy A/B migration merges public cache data but never imports private tracked rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'signal-scan-market-migrate-'));
  try {
    const token = '11111111111111111111111111111111';
    const aPath = join(dir, 'a.db');
    open(aPath);
    const a = getDb();
    a.prepare('INSERT INTO token_state (ca, chain, price, market_cap, symbol, fetched_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(token, 'sol', 1, 10, 'OLDER', 1_000);
    a.prepare('UPDATE token_state SET genesis_bal = 0 WHERE ca = ?').run(token);
    a.prepare("INSERT INTO fresh_first_observations VALUES (?, 'sol', 'gmgn', 0, 1000)").run(token);
    a.prepare("INSERT INTO t100_first_observations VALUES (?, 'sol', 4, 2000)").run(token);
    a.prepare(`INSERT INTO metric_poll_cache
      (ca, chain, kind, last_attempt_at, response_at, next_allowed_at, failure_count, response_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(token, 'sol', 'essential', 1_000, 1_000, 2_000, 0, '{"symbol":"OLDER"}');
    a.prepare('INSERT INTO tracked_cas (id, address, chain, added_at) VALUES (?, ?, ?, ?)')
      .run('a-private-track', token, 'sol', new Date(1_000).toISOString());

    const bPath = join(dir, 'b.db');
    open(bPath);
    const b = getDb();
    b.prepare('INSERT INTO token_state (ca, chain, price, market_cap, symbol, fetched_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(token, 'sol', 2, 20, 'NEWER', 2_000);
    b.prepare('UPDATE token_state SET genesis_bal = 42 WHERE ca = ?').run(token);
    b.prepare("INSERT INTO fresh_first_observations VALUES (?, 'sol', 'gmgn', 2, 2000)").run(token);
    b.prepare("INSERT INTO t100_first_observations VALUES (?, 'sol', 2, 1000)").run(token);
    b.prepare(`INSERT INTO nansen_series (ca, chain, "window", taken_at, points_json)
      VALUES (?, ?, ?, ?, ?)`)
      .run(token, 'sol', 'day', 2_000, '[{"t":"2026-10-01","total":42}]');

    const marketPath = join(dir, 'market.db');
    open(marketPath);
    const market = getDb();
    migrateLegacyMarketDatabases([{ id: 'a', path: aPath }, { id: 'b', path: bPath }]);

    assert.equal(getTokenState(token, 'sol')?.symbol, 'NEWER');
    assert.equal(getTokenState(token, 'sol')?.market_cap, 20);
    assert.equal(getTokenState(token, 'sol')?.genesis_bal, 0, 'a newer market update cannot replace an earlier Sol LF');
    assert.equal(market.prepare('SELECT first_pct FROM fresh_first_observations WHERE ca=?').pluck().get(token), 0);
    assert.equal(market.prepare('SELECT first_multiple FROM t100_first_observations WHERE ca=?').pluck().get(token), 2);
    const metric = market.prepare('SELECT response_at FROM metric_poll_cache WHERE ca = ? AND chain = ? AND kind = ?')
      .get(token, 'sol', 'essential') as { response_at: number } | undefined;
    assert.equal(metric?.response_at, 1_000);
    const series = market.prepare('SELECT points_json FROM nansen_series WHERE ca = ? AND chain = ? AND "window" = ?')
      .get(token, 'sol', 'day') as { points_json: string } | undefined;
    assert.equal(series?.points_json, '[{"t":"2026-10-01","total":42}]');
    assert.equal(listTrackedCas().length, 0, 'tracked lists remain per instance');

    assert.equal(migrateLegacyMarketDatabases([{ id: 'a', path: aPath }, { id: 'b', path: bPath }]), 0,
      'successful imports are not repeated on gateway restarts');
    const legacyA = new Database(aPath);
    legacyA.prepare('UPDATE token_state SET price = ?, symbol = ?, fetched_at = ? WHERE ca = ? AND chain = ?')
      .run(3, 'A-NEWEST', 3_000, token, 'sol');
    legacyA.close();
    assert.equal(getTokenState(token, 'sol')?.symbol, 'NEWER', 'default startup import does not repeat completed sources');
    assert.ok(migrateLegacyMarketDatabases([{ id: 'a', path: aPath }, { id: 'b', path: bPath }], { force: true }) > 0);
    assert.equal(getTokenState(token, 'sol')?.symbol, 'A-NEWEST', 'explicit reconciliation imports later legacy rows');
    assert.equal(getTokenState(token, 'sol')?.price, 3);
    assert.equal((market.prepare('SELECT COUNT(*) AS n FROM market_legacy_imports').get() as { n: number }).n, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('market readiness restores cache-only Sol LFs, including zero, but never overrides accepted evidence', () => {
  open(':memory:');
  const db = getDb();
  db.prepare("INSERT INTO token_state (ca, chain, genesis_bal, sol_lf_json) VALUES ('winner', 'sol', 3, ?)").run('{"totalUnits":"3.00"}');
  saveMetricPollResponse('winner', 'sol', 'lf', 10, 10, { total: 9 });
  saveMetricPollResponse('metric-only', 'sol', 'lf', 10, 10, { total: 0 });
  const entry = (ca: string) => ({ ca, chain: 'sol' as const, genesis_bal: 8, taken_at: 10, window: '', exchange: [], series: [] });
  restoreLegacySolLf(['winner', 'metric-only', 'file-only'].map(entry));
  assert.equal(getTokenState('winner', 'sol')?.genesis_bal, 3);
  assert.equal(getTokenState('winner', 'sol')?.sol_lf_json, '{"totalUnits":"3.00"}');
  assert.equal(getTokenState('metric-only', 'sol')?.genesis_bal, 0);
  assert.equal(getTokenState('file-only', 'sol')?.genesis_bal, 8);
  assert.equal(getTokenState('file-only', 'sol')?.sol_lf_json, null);
  assert.equal(getSetting('solLfCacheReadyV1'), '1');
});

test('reopening a pre-date DB restores only exact T100 observations from retained evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'signal-scan-t100-dates-'));
  const path = join(dir, 'market.db');
  try {
    open(path);
    const db = getDb();
    const matched = { t: 4_000, value: 2, peakBalance: 500, troughBalance: 250 };
    const wrongBalance = { t: 5_000, value: 2, peakBalance: 502, troughBalance: 251 };
    const wrongMultiple = { ...matched, t: 5_500, value: 3 };
    const wrongTime = { ...matched, t: 6_000 };
    const saved = { ...matched, t: 7_000, peakAt: 100, troughAt: 200 };
    const history = [matched, wrongBalance, wrongMultiple, wrongTime, saved];
    db.prepare('INSERT INTO token_state (ca, chain, fetched_at, t100_history_json) VALUES (?, ?, ?, ?)')
      .run('DCTY', 'sol', 7_000, JSON.stringify(history));
    const insert = db.prepare(`INSERT INTO t100_fetch_evidence (id, ca, chain, received_at, status, payload_json)
      VALUES (?, ?, ?, ?, 'review', ?)`);
    for (const [ca, chain, t] of [
      ['DCTY', 'sol', 4_000], ['DCTY', 'sol', 5_000], ['DCTY', 'sol', 5_500], ['OTHER', 'sol', 6_000],
      ['DCTY', 'base', 6_000], ['DCTY', 'sol', 7_000],
    ] as const) {
      insert.run(`${ca}-${chain}-${t}`, ca, chain, t, JSON.stringify({
        drawdown: { multiple: 2, peak: 500, trough: 250, peakAt: 1_000, troughAt: 2_000 },
      }));
    }
    db.pragma('user_version = 1');

    open(path);
    assert.deepEqual(JSON.parse(getTokenState('DCTY', 'sol')!.t100_history_json!), [
      { ...matched, peakAt: 1_000, troughAt: 2_000 }, wrongBalance, wrongMultiple, wrongTime, saved,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
