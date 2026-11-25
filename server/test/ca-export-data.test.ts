import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { caExportColumns, writeCaExport } from '../src/ca-export-data.js';
import { getDb, insertTrackedCa, open } from '../src/db.js';
import { setTokenDescription } from '../src/token-description.js';

const TRACKED_CA = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const UNTRACKED_CA = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function parseCsv(source: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"' && field === '') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\r' && source[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else {
      field += char;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

beforeEach(() => {
  try { getDb().close(); } catch { /* no database open yet */ }
  open(':memory:');
});

afterEach(() => {
  getDb().close();
});

test('full CA export includes tracked and untracked identities and all stored snapshot histories', () => {
  const note = '=SUM(1,1)\n"watch this"';
  insertTrackedCa({ address: TRACKED_CA, chain: 'base', note, entryUsd: 100 });
  getDb().prepare('UPDATE tracked_cas SET status = ? WHERE address = ? AND chain = ?')
    .run('inactive', TRACKED_CA, 'base');
  getDb().prepare(`INSERT INTO token_state
    (ca, chain, holders, market_cap, fresh_history_json, t100_history_json, holders_history_json, market_cap_history_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(TRACKED_CA, 'base', 12, 5000,
      JSON.stringify([{ at: 10, value: 11 }]), JSON.stringify([{ at: 20, value: 22 }]),
      JSON.stringify([{ at: 30, value: 33 }]), JSON.stringify([{ at: 40, value: 44 }]));
  getDb().prepare('INSERT INTO token_state (ca, chain, holders, market_cap) VALUES (?, ?, ?, ?)')
    .run(UNTRACKED_CA, 'base', 5, 2500);
  setTokenDescription(TRACKED_CA, 'base', 'current summary', 'current details', 'test-user');
  getDb().prepare('INSERT INTO nansen_series (ca, chain, window, taken_at, points_json) VALUES (?, ?, ?, ?, ?)')
    .run(TRACKED_CA.toUpperCase().replace('0X', '0x'), 'base', 'T100', 50, JSON.stringify([{ at: 50, value: 55 }]));
  getDb().prepare('INSERT INTO t100_first_observations (ca, chain, first_multiple, recorded_at) VALUES (?, ?, ?, ?)')
    .run(TRACKED_CA, 'base', 4.5, 60);
  getDb().prepare('INSERT INTO holder_snapshots (ca, chain, taken_at, holders_json) VALUES (?, ?, ?, ?)')
    .run(TRACKED_CA, 'base', 70, JSON.stringify([{ address: 'holder', amount: 2 }]));
  getDb().prepare(`INSERT INTO alert_metric_observations (ca, chain, metric, value, response_at, snapshot_json, origin)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(TRACKED_CA, 'base', 't100', 4.5, 80, JSON.stringify({ multiple: 4.5 }), 'market');

  const directory = mkdtempSync(join(tmpdir(), 'ca-export-data-'));
  const path = join(directory, 'export.csv');
  try {
    const capturedAt = Date.UTC(2026, 10, 12, 0, 0, 0);
    assert.deepEqual(writeCaExport(path, capturedAt), { caCount: 2 });
    const csv = readFileSync(path, 'utf8');
    assert.ok(csv.startsWith('\uFEFF'));
    const records = parseCsv(csv.slice(1));
    const headers = records[0];
    assert.deepEqual(headers, caExportColumns);
    assert.equal(headers.length, 47);
    assert.equal(records.length, 3);
    const rowByCa = new Map(records.slice(1).map((row) => [row[1], row]));
    const tracked = rowByCa.get(TRACKED_CA);
    const untracked = rowByCa.get(UNTRACKED_CA);
    assert.ok(tracked);
    assert.ok(untracked);
    assert.equal(tracked[7], 'inactive');
    assert.equal(tracked[9], `'${note}`);
    assert.equal(untracked[7], 'untracked');
    const snapshots = JSON.parse(tracked[46]) as Array<{ point: string; source: string; revisions: unknown }>;
    assert.deepEqual(snapshots.map((snapshot) => snapshot.point), [
      'FW', 'T100', 'Holders', 'MarketCap', 'Description', 'DescriptionCurrent',
      'T100FirstObservation', 'HolderSnapshots', 'AlertMetricObservations', 'NansenSeries:T100',
    ]);
    assert.equal(snapshots[0].source, 'token_state.fresh_history_json');
    assert.deepEqual(snapshots[1].revisions, [{ at: 20, value: 22 }]);
    assert.equal(snapshots[4].source, 'token_description_history');
    assert.equal(snapshots[5].source, 'token_descriptions');
    assert.deepEqual(snapshots[6].revisions, [{ first_multiple: 4.5, recorded_at: 60 }]);
    assert.equal(snapshots[7].source, 'holder_snapshots.holders_json');
    assert.equal(snapshots[8].source, 'alert_metric_observations.snapshot_json');
    assert.equal(snapshots[9].source, 'nansen_series.points_json');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
