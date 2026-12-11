import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { importSolLinks } from '../scripts/import-fomo-sol-links.js';

const key = (suffix: string) => '1'.repeat(31) + suffix;
const link = (address: string, handle = 'Alice') => ({ handle, address });

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'fomo-manual-links-'));
  const path = join(dir, 'fixture.sqlite');
  const input = join(dir, 'links.json');
  const db = new Database(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE fomo_users (id TEXT PRIMARY KEY, handle TEXT NOT NULL UNIQUE, wallet_solana TEXT);
    CREATE TABLE fomo_user_wallets (id TEXT PRIMARY KEY, fomo_user_id TEXT REFERENCES fomo_users(id),
      chain TEXT, address TEXT, source TEXT, tx_hash TEXT, first_seen_ts INTEGER, created_at INTEGER NOT NULL,
      UNIQUE(fomo_user_id, chain, address));`);
  const user = db.prepare('INSERT INTO fomo_users VALUES (?, ?, ?)');
  user.run('a', '@Alice', key('1'));
  user.run('b', 'Bob', ` ${key('2')} `);
  const wallet = db.prepare("INSERT INTO fomo_user_wallets VALUES (?, ?, 'sol', ?, 'fomo', 'proof', 11, 12)");
  wallet.run('wa', 'a', key('3'));
  wallet.run('wb', 'b', key('4'));
  const run = (rows: unknown, ...flags: string[]) => {
    writeFileSync(input, JSON.stringify(rows));
    return importSolLinks(['--db', path, '--input', input, ...flags]);
  };
  const state = () => ({
    users: db.prepare('SELECT * FROM fomo_users ORDER BY id').all(),
    wallets: db.prepare('SELECT * FROM fomo_user_wallets ORDER BY id').all(),
  });
  return { run, db, state, path, input };
}

test('read-only preview, additive apply, same-owner duplicate and idempotent replay', (t) => {
  const { run, db, state, path } = fixture(t);
  const original = state();
  const before = readFileSync(path);
  const batch = [link(key('3')), link(key('5')), link(key('5'), '@ALICE'), link(key('6'))];
  assert.deepEqual(run(batch).links.map(l => l.status), ['already-linked', 'would-add', 'would-add']);
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(run(batch, '--apply').links.map(l => l.status), ['already-linked', 'added', 'added']);
  const applied = state();
  assert.deepEqual(applied.users, original.users);
  assert.deepEqual(db.prepare("SELECT * FROM fomo_user_wallets WHERE source = 'fomo' ORDER BY id").all(), original.wallets);
  assert.deepEqual(db.prepare("SELECT address FROM fomo_user_wallets WHERE fomo_user_id='a' AND chain='sol' AND source='manual' ORDER BY address").pluck().all(), [key('5'), key('6')]);
  assert.deepEqual(run(batch, '--apply').links.map(l => l.status), Array(3).fill('already-linked'));
  assert.deepEqual(state(), applied);
});

test('invalid rows, uncertain handles and ownership conflicts abort every link', (t) => {
  const { run, state, db } = fixture(t);
  const initial = state();
  const first = link(key('8'));
  for (const [bad, message] of [
    [link(key('8'), 'Bob'), /batch.*owner/i],
    [link(key('4')), /owned/i], // another linked owner
    [link(key('2')), /owned/i], // another primary, with legacy padding
    [link(key('7'), 'unknown'), /missing/i],
    [link('z'.repeat(44)), /address/i], // base58 alphabet but decodes to 33 bytes
    [link('0'.repeat(32)), /address/i],
    [{ ...link(key('7')), chain: 'base' }, /row/i],
    [link(key('7'), ' '), /handle/i],
    [null, /row/i],
  ] as const) {
    assert.throws(() => run([first, bad], '--apply'), message);
    assert.deepEqual(state(), initial);
  }
  db.prepare('INSERT INTO fomo_users VALUES (?, ?, NULL)').run('other', 'bOb');
  const ambiguous = state();
  assert.throws(() => run([first, link(key('7'), '@bob')], '--apply'), /ambiguous/i);
  assert.deepEqual(state(), ambiguous);
});

test('a later database write failure rolls back earlier inserts', (t) => {
  const { run, state, db } = fixture(t);
  db.exec(`CREATE TRIGGER reject_fixture BEFORE INSERT ON fomo_user_wallets WHEN NEW.address = '${key('6')}'
    BEGIN SELECT RAISE(ABORT, 'fixture rejection'); END;`);
  const original = state();
  assert.throws(() => run([link(key('5')), link(key('6'))], '--apply'), /fixture rejection/);
  assert.deepEqual(state(), original);
});

test('explicit existing database required, unknown flags rejected, missing DB never created', (t) => {
  const { path, input } = fixture(t);
  writeFileSync(input, JSON.stringify([link(key('5'))]));
  assert.throws(() => importSolLinks(['--input', input]), /--db/);
  assert.throws(() => importSolLinks(['--db', path, '--input', input, '--aply']), /aply/);
  for (const flags of [[], ['--apply']]) {
    assert.throws(() => importSolLinks(['--db', path + '-missing', '--input', input, ...flags]), /open|exist/i);
    assert.equal(existsSync(path + '-missing'), false);
  }
});
