import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acknowledgeAlertMetricObservations,
  appendAlertMetricObservation,
  getAlertMetricObservations,
  getDb,
  getMetricPollCache,
  insertTrackedCa,
  open,
  saveMetricPollResponse,
} from '../src/db.js';
import { updateTokenAnalytics, updateTokenMetrics } from '../src/ingest.js';
import { cacheGmgnFw } from '../src/gmgn-fw.js';

function resetDb(): void {
  try { getDb().close(); } catch { /* no database open yet */ }
  open(':memory:');
}

test('Fresh cache success and observation commit atomically with exact snapshot fields', () => {
  resetDb();
  const ca = 'FreshAlertMint111111111111111111111111111111';
  try {
    insertTrackedCa({ address: ca, chain: 'sol', note: 'test' });
    const db = getDb();
    db.prepare(`INSERT INTO token_state (ca, chain, symbol, market_cap, supply, holders, nansen_fresh_pct, t100_multiple, genesis_bal)
      VALUES (?, 'sol', 'ALERT', 25000, 1000, 123, 10, 1.5, 80)`).run(ca);
    db.prepare(`INSERT INTO wallets (id, address, name, chain, source)
      VALUES ('wallet-1', 'wallet-1', 'tracked', 'sol', 'manual')`).run();
    db.prepare(`INSERT INTO wallet_token_state (wallet_id, ca, chain, token_amount)
      VALUES ('wallet-1', ?, 'sol', 125)`).run(ca);
    db.prepare(`INSERT INTO wallet_trades (wallet_id, ca, chain, side, source)
      VALUES ('wallet-1', ?, 'sol', 'buy', 'watch')`).run(ca);

    db.exec(`CREATE TRIGGER reject_alert_observation BEFORE INSERT ON alert_metric_observations
      BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
    assert.throws(() => cacheGmgnFw(ca, 'sol', 1000, 42), /test rollback/);
    assert.equal(getMetricPollCache(ca, 'sol', 'gmgnFw'), undefined, 'cache upsert rolled back with observation failure');
    assert.equal(db.prepare('SELECT first_pct FROM fresh_first_observations WHERE ca=?').get(ca), undefined);
    assert.deepEqual(getAlertMetricObservations(0, 10), []);

    db.exec('DROP TRIGGER reject_alert_observation');
    saveMetricPollResponse(ca, 'sol', 'gini', 1000, 2000, { nansenFreshPct: 42 });
    cacheGmgnFw(ca, 'sol', 1000, 42);
    cacheGmgnFw(ca, 'sol', 1000, 99);
    updateTokenMetrics(ca, 'sol', { nansenFreshPct: 42 }, 1000);
    updateTokenAnalytics(ca, 'sol', { t100Pct: 30, t100Multiple: 1.25, genesisBal: 80 }, 1100);

    const observations = getAlertMetricObservations(0, 10);
    assert.equal(observations.length, 2);
    assert.deepEqual(
      observations.map(({ metric, value, responseAt }) => ({ metric, value, responseAt })),
      [
        { metric: 'fresh', value: 42, responseAt: 1000 },
        { metric: 't100', value: 1.25, responseAt: 1100 },
      ],
    );
    assert.equal(observations[0]?.snapshot.freshPct, 42);
    assert.equal(observations[0]?.snapshot.freshSource, 'gmgn');
    assert.equal(observations[0]?.snapshot.freshFirst, 42);
    assert.equal(observations[0]?.snapshot.firstObservedAt, 1000);
    assert.equal(observations[0]?.snapshot.t100Multiple, 1.5);
    assert.equal(observations[0]?.snapshot.holders, 123);
    assert.equal(observations[0]?.snapshot.trackedHoldingPct, 12.5);
    assert.equal(observations[1]?.snapshot.t100Multiple, 1.25);
    assert.equal(observations[1]?.snapshot.t100First, 1.25);
    assert.equal(observations[1]?.snapshot.lf, 80);

    assert.equal(acknowledgeAlertMetricObservations(observations[0]?.id ?? 0), true);
    assert.equal(getAlertMetricObservations(0, 10).length, 1);
    assert.equal(acknowledgeAlertMetricObservations(observations[0]?.id ?? 0), true, 'repeated ack is idempotent');
    assert.equal(acknowledgeAlertMetricObservations(999), false, 'cannot ack observations not yet produced');
  } finally {
    getDb().close();
    open(':memory:');
  }
});

test('Nansen cache writes and invalid GMGN readings do not create Fresh observations', () => {
  resetDb();
  try {
    saveMetricPollResponse('cache-only', 'sol', 'essential', 2000, 3000, { marketCap: 100 });
    saveMetricPollResponse('cache-only', 'sol', 'gini', 2000, 3000, { nansenFreshPct: 42 });
    cacheGmgnFw('cache-only', 'sol', 2000, undefined);
    cacheGmgnFw('cache-only', 'sol', 2000, 101);
    updateTokenMetrics('cache-only', 'sol', { nansenFreshPct: 42 }, 2000);
    assert.deepEqual(getAlertMetricObservations(0, 10), []);
  } finally {
    getDb().close();
    open(':memory:');
  }
});

test('T100 baseline stays at the first recorded observation after history pruning', () => {
  resetDb();
  const ca = 'T100FirstMint1111111111111111111111111111111';
  try {
    insertTrackedCa({ address: ca, chain: 'sol', note: 'test' });
    const db = getDb();
    db.prepare("INSERT INTO token_state (ca, chain) VALUES (?, 'sol')").run(ca);

    updateTokenAnalytics(ca, 'sol', { t100Multiple: 1.25 }, 1_000);
    db.prepare('UPDATE token_state SET t100_history_json = ? WHERE ca = ? AND chain = ?')
      .run(JSON.stringify([{ t: 1_500, value: 2 }]), ca, 'sol');
    updateTokenAnalytics(ca, 'sol', { t100Multiple: 2.2 }, 2_000);

    const t100 = getAlertMetricObservations(0, 10).filter((observation) => observation.metric === 't100');
    assert.deepEqual(t100.map((observation) => observation.snapshot.t100First), [1.25, 1.25]);
    assert.deepEqual(
      db.prepare('SELECT first_multiple, recorded_at FROM t100_first_observations WHERE ca = ? AND chain = ?')
        .get(ca, 'sol'),
      { first_multiple: 1.25, recorded_at: 1_000 },
    );
  } finally {
    getDb().close();
    open(':memory:');
  }
});

test('Fresh keeps independent dated firsts across cache eviction, acknowledgements and source switches', () => {
  resetDb();
  const ca = 'FW';
  cacheGmgnFw(ca, 'sol', 10, 0);
  saveMetricPollResponse(ca, 'sol', 'gini', 20, 30, {}, { source: 'nansen', pct: 8 });
  assert.ok(acknowledgeAlertMetricObservations(2));
  getDb().prepare('DELETE FROM metric_poll_cache WHERE ca=?').run(ca);
  cacheGmgnFw(ca, 'sol', 30, 11);
  saveMetricPollResponse(ca, 'sol', 'gini', 40, 50, {}, { source: 'nansen', pct: 9 });
  cacheGmgnFw(ca, 'base', 50, 5);
  assert.deepEqual(getAlertMetricObservations(2, 10).map(({ snapshot: s }) =>
    [s.freshSource, s.freshFirst, s.firstObservedAt]), [['gmgn', 0, 10], ['nansen', 8, 20], ['gmgn', 5, 50]]);
});

test('upgrade repairs a later T100 anchor and recovers only corroborated, attributed FW firsts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'first-observation-'));
  const path = join(dir, 'v3.db');
  try {
    open(path);
    const db = getDb();
    const queue = db.prepare("INSERT INTO alert_metric_observations (ca,chain,metric,value,response_at,snapshot_json) VALUES (?,'sol',?,?,?,?)");
    const cache = db.prepare("INSERT INTO metric_poll_cache (ca,chain,kind,last_attempt_at,response_at,next_allowed_at,response_json) VALUES (?,'sol',?,1,10,20,?)");
    for (const ca of ['known', 'unknown-source', 'capped', 'estimate']) {
      const point = { t: 10, value: 0 };
      const source = ca === 'estimate' ? 'solanaFw' : 'gmgn';
      if (ca === 'unknown-source') queue.run(ca, 'fresh', 3, 9, '{}');
      queue.run(ca, 'fresh', 0, 10, JSON.stringify({ freshSource: source }));
      const history = ca === 'capped' ? Array.from({ length: 336 }, (_, i) => ({ t: 10 + i, value: i % 100 })) : [point];
      cache.run(ca, source === 'gmgn' ? 'gmgnFw' : source, JSON.stringify(ca === 'estimate'
        ? { history: [], estimatedHistory: [{ ...point, supplyGapPct: 0.5 }] } : { history }));
    }
    db.prepare("INSERT INTO token_state (ca,chain,t100_history_json) VALUES ('LEAN','sol',?)")
      .run(JSON.stringify([{ t: 10, value: 1 }, { t: 30, value: 1.15 }]));
    db.prepare("INSERT INTO t100_first_observations VALUES ('LEAN','sol',1.15,30)").run();
    db.prepare(`INSERT INTO t100_fetch_evidence VALUES ('lean-earlier','LEAN','sol',10,'baseline',?),
        ('lean-readmitted','LEAN','sol',30,'baseline',?)`).run('{"drawdown":{"multiple":1}}', '{"drawdown":{"multiple":1.15}}');
    db.prepare("INSERT INTO token_state (ca,chain,t100_history_json) VALUES ('chart-only','sol',?)")
      .run(JSON.stringify([{ t: 4, value: 2 }]));
    for (const ca of ['corroborated', 'revised']) {
      db.prepare("INSERT INTO token_state (ca,chain,t100_history_json) VALUES (?,'sol',?)")
        .run(ca, JSON.stringify([{ t: 20, value: 4 }, { t: 30, value: 5 }]));
      queue.run(ca, 't100', 4, 20, '{"t100First":4}');
    }
    db.prepare("INSERT INTO t100_fetch_evidence VALUES ('rev','revised','sol',20,'review','{}')").run();
    queue.run('LEAN', 't100', 1.4, 40, JSON.stringify({ t100First: 1.15, t100HistoryWarning: 'revised' }));
    db.pragma('user_version = 3');
    db.close();
    open(path);
    const events = getAlertMetricObservations(0, 20);
    assert.deepEqual(events.filter(e => e.metric === 'fresh' && e.snapshot.freshFirst !== undefined)
      .map(e => [e.ca, e.snapshot.freshFirst, e.snapshot.firstObservedAt]), [['known', 0, 10]]);
    assert.deepEqual(events.at(-1)?.snapshot, { t100First: 1, t100HistoryWarning: 'revised', firstObservedAt: 10 });
    assert.equal(getDb().prepare("SELECT first_multiple FROM t100_first_observations WHERE ca='chart-only'").get(), undefined);
    const t100 = getDb().prepare('SELECT first_multiple FROM t100_first_observations WHERE ca=?').pluck();
    assert.equal(t100.get('corroborated'), 4);
    assert.equal(t100.get('revised'), undefined);
    cacheGmgnFw('known', 'sol', 100, 45);
    assert.equal(getAlertMetricObservations(events.at(-1)!.id, 1)[0]?.snapshot.freshFirst, 0);
  } finally {
    getDb().close();
    rmSync(dir, { recursive: true, force: true });
    open(':memory:');
  }
});

test('an acknowledged legacy suffix cannot promote a matching shortened FW cache to the original first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fw-compacted-'));
  const path = join(dir, 'legacy.db');
  try {
    open(path);
    const db = getDb();
    const event = db.prepare("INSERT INTO alert_metric_observations(ca,chain,metric,value,response_at,snapshot_json) VALUES ('mint','sol','fresh',?,?,?)");
    event.run(4, 10, '{"freshSource":"gmgn"}');
    event.run(9, 20, '{"freshSource":"gmgn"}');
    assert.ok(acknowledgeAlertMetricObservations(1));
    saveMetricPollResponse('mint', 'sol', 'gmgnFw', 20, 30, { history: [{ t: 20, value: 9 }] });
    db.pragma('user_version = 3');
    db.close();
    open(path);
    assert.equal(getAlertMetricObservations(1, 1)[0]?.snapshot.freshFirst, undefined);
    cacheGmgnFw('mint', 'sol', 30, 11);
    const snapshot = getAlertMetricObservations(2, 1)[0]?.snapshot;
    assert.equal(snapshot?.freshFirst, 11);
    assert.equal(snapshot?.firstObservedAt, 30);
  } finally {
    getDb().close();
    rmSync(dir, { recursive: true, force: true });
    open(':memory:');
  }
});

test('legacy alert-feed migration keeps the acknowledged ID high-water mark after all rows were pruned', () => {
  const directory = mkdtempSync(join(tmpdir(), 'alert-feed-migration-'));
  const path = join(directory, 'legacy.db');
  const legacy = new Database(path);
  legacy.exec(`
    CREATE TABLE alert_metric_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ca TEXT NOT NULL,
      chain TEXT NOT NULL,
      metric TEXT NOT NULL CHECK(metric IN ('fresh', 't100')),
      value REAL NOT NULL,
      response_at INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL
    );
    CREATE TABLE alert_metric_feed_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      acknowledged_id INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO alert_metric_feed_state (singleton, acknowledged_id) VALUES (1, 100);
    INSERT INTO alert_metric_observations
      (id, ca, chain, metric, value, response_at, snapshot_json)
    VALUES (100, 'legacy-ca', 'sol', 'fresh', 20, 1, '{}');
    DELETE FROM alert_metric_observations;
  `);
  legacy.close();
  try {
    open(path);
    assert.equal(acknowledgeAlertMetricObservations(100), true);
    appendAlertMetricObservation(getDb(), 'tracker-buy-ca', 'sol', 'trackerBuy', 51_000, 2);
    const observations = getAlertMetricObservations(100, 10);
    assert.equal(observations.length, 1);
    assert.equal(observations[0]?.id, 101);
    assert.equal(observations[0]?.metric, 'trackerBuy');
  } finally {
    getDb().close();
    rmSync(directory, { recursive: true, force: true });
    open(':memory:');
  }
});
