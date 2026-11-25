import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/api.js';
import { getDb, insertTrackedCa, open, openReadOnly } from '../src/db.js';
import { createPublicApiApp } from '../src/public-api.js';
import { createPublicExportApp } from '../src/public-export-server.js';
import { allTokenDescriptions, getTokenDescription, getTokenDescriptionHistory, setTokenDescription, type TokenDescription } from '../src/token-description.js';
import { createTestAuth } from './auth-testkit.js';

function assertDescription(
  actual: TokenDescription | undefined | null,
  expected: { chain: string; ca: string; summary: string; details: string },
): void {
  assert.ok(actual);
  assert.equal(actual.chain, expected.chain);
  assert.equal(actual.ca, expected.ca);
  assert.equal(actual.summary, expected.summary);
  assert.equal(actual.details, expected.details);
  assert.ok(typeof actual.updated_at === 'number' && actual.updated_at > 0);
}

const tempDir = mkdtempSync(join(tmpdir(), 'signal-scan-token-description-'));
const dbPath = join(tempDir, 'main.sqlite');
const exportToken = 'token-description-export-test-token';
let adminServer: Server;
let exportServer: Server;
let publicServer: Server;
let adminUrl = '';
let exportUrl = '';
let publicUrl = '';
let admin = '';
let viewer = '';
let service = '';
let writerOpen = false;

async function listen(server: Server): Promise<string> {
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.close((error) => error ? reject(error) : resolve());
  await promise;
}

async function put(chain: string, ca: string, body: unknown, token = admin): Promise<Response> {
  return fetch(`${adminUrl}/api/tokens/${chain}/${ca}/description`, {
    method: 'PUT',
    headers: { authorization: token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function readPublic(chain: string, ca: string): Promise<Response> {
  return fetch(`${publicUrl}/api/v1/tokens/${chain}/${ca}/description`);
}

async function readHistory(chain: string, ca: string, token = admin): Promise<Response> {
  return fetch(`${adminUrl}/api/tokens/${chain}/${ca}/description/history`, {
    headers: { authorization: token },
  });
}

async function readPublicHistory(chain: string, ca: string): Promise<Response> {
  return fetch(`${publicUrl}/api/v1/tokens/${chain}/${ca}/description/history`);
}

async function readExport(chain: string, ca: string): Promise<Response> {
  return fetch(`${exportUrl}/api/internal/public-export?resource=description&chain=${encodeURIComponent(chain)}&ca=${encodeURIComponent(ca)}`, {
    headers: { authorization: `Bearer ${exportToken}` },
  });
}

before(async () => {
  open(dbPath);
  writerOpen = true;
  insertTrackedCa({ address: 'tracked-description', chain: 'sol', note: '' });
  const auth = await createTestAuth();
  admin = await auth.bearer(auth.adminEmail);
  viewer = await auth.bearer(auth.viewerEmail);
  service = `Bearer ${auth.serviceToken}`;
  adminServer = createApp('test', auth.deps).listen(0, '127.0.0.1');
  adminUrl = await listen(adminServer);
  exportServer = createPublicExportApp({ token: exportToken }).listen(0, '127.0.0.1');
  exportUrl = await listen(exportServer);
  publicServer = createPublicApiApp({ internalUrl: exportUrl, internalToken: exportToken }).listen(0, '127.0.0.1');
  publicUrl = await listen(publicServer);
});

after(async () => {
  await Promise.all([close(adminServer), close(exportServer), close(publicServer)]);
  if (writerOpen) {
    getDb().close();
    writerOpen = false;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

test('admin writes untracked and incomplete token descriptions, readable through public API and readonly export', async () => {
  const ca = 'untracked-description';
  const summary = '  useful summary\nwith Unicode 🧪  ';
  const details = '  details\n第二行\n\u0000 end  ';
  const saved = await put('base', ca, { summary, details });
  assert.equal(saved.status, 200);
  assertDescription((await saved.json()).data, { chain: 'base', ca, summary, details });
  assertDescription(getTokenDescription(ca, 'base'), { chain: 'base', ca, summary, details });
  const publicResponse = await readPublic('base', ca);
  assert.equal(publicResponse.status, 200);
  assertDescription((await publicResponse.json()).data, { chain: 'base', ca, summary, details });
  const exportResponse = await readExport('base', ca);
  assert.equal(exportResponse.status, 200);
  assertDescription((await exportResponse.json()).data, { chain: 'base', ca, summary, details });
});

test('canonicalizes mixed-case EVM identities but preserves Solana case and chain independence', async () => {
  const mixed = '0xAbCd000000000000000000000000000000001234';
  assert.equal((await put('eth', mixed, { summary: 'eth', details: 'one' })).status, 200);
  assert.equal((await put('eth', mixed.toLowerCase(), { summary: 'updated', details: 'two' })).status, 200);
  assert.equal(getTokenDescription(mixed, 'eth')?.summary, 'updated');
  assert.equal((await put('base', mixed, { summary: 'base', details: '' })).status, 200);
  assert.equal(getTokenDescription(mixed, 'base')?.summary, 'base');
  const sol = 'SoLaNaCaseSensitiveIdentity';
  assert.equal((await put('sol', sol, { summary: 'upper', details: 'a' })).status, 200);
  assert.equal((await put('sol', sol.toLowerCase(), { summary: 'lower', details: 'b' })).status, 200);
  assert.equal(getTokenDescription(sol, 'sol')?.summary, 'upper');
  assert.equal(getTokenDescription(sol.toLowerCase(), 'sol')?.summary, 'lower');
});

test('empty fields clear saved descriptions and public reads do not cache stale values', async () => {
  const ca = 'fresh-description';
  assert.equal((await put('bsc', ca, { summary: 'before', details: 'before details' })).status, 200);
  assert.equal((await readPublic('bsc', ca)).status, 200);
  assert.equal((await put('bsc', ca, { summary: '', details: '' })).status, 200);
  const response = await readPublic('bsc', ca);
  assert.equal(response.status, 200);
  assertDescription((await response.json()).data, { chain: 'bsc', ca, summary: '', details: '' });
});

test('admin and service tokens can write description; viewers and unauthenticated callers are rejected', async () => {
  const ca = 'write-protected-description';
  assert.equal((await put('sol', ca, { summary: 'saved', details: 'saved' })).status, 200);
  assert.equal((await put('sol', ca, { summary: 'service-updated', details: 'service-updated' }, service)).status, 200);
  assertDescription(getTokenDescription(ca, 'sol'), { chain: 'sol', ca, summary: 'service-updated', details: 'service-updated' });
  for (const token of [viewer, 'Bearer invalid-token', '']) {
    const denied = await put('sol', ca, { summary: 'changed', details: 'changed' }, token);
    assert.ok([401, 403].includes(denied.status));
    assertDescription(getTokenDescription(ca, 'sol'), { chain: 'sol', ca, summary: 'service-updated', details: 'service-updated' });
  }
  const exportWrite = await fetch(`${exportUrl}/api/internal/public-export?resource=description&chain=sol&ca=${ca}`, {
    method: 'PUT', headers: { authorization: `Bearer ${exportToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ summary: 'changed', details: 'changed' }),
  });
  assert.equal(exportWrite.status, 404);
  assertDescription(getTokenDescription(ca, 'sol'), { chain: 'sol', ca, summary: 'service-updated', details: 'service-updated' });
});

test('description validation is strict and rejected requests preserve prior values', async () => {
  const ca = 'validation-description';
  assert.equal((await put('robinhood', ca, { summary: 'preserved', details: 'preserved' })).status, 200);
  const invalidBodies: unknown[] = [null, [], 'text', {}, { summary: 'x' }, { details: 'x' }, { summary: null, details: '' }, { summary: '', details: null }, { summary: 1, details: '' }, { summary: '', details: 1 }, { summary: '', details: '', extra: true }, { summary: '😀'.repeat(1001), details: '' }, { summary: '', details: 'x'.repeat(100001) }];
  for (const body of invalidBodies) {
    const response = await put('robinhood', ca, body);
    assert.equal(response.status, 400);
    assertDescription(getTokenDescription(ca, 'robinhood'), { chain: 'robinhood', ca, summary: 'preserved', details: 'preserved' });
  }
  assert.equal((await put('robinhood', ca, { summary: 'x'.repeat(2000), details: 'y'.repeat(100000) })).status, 200);
  assert.equal((await put('robinhood', ca, { summary: 'x'.repeat(2001), details: '' })).status, 400);
  assert.equal((await put('robinhood', ca, { summary: '', details: 'x'.repeat(100001) })).status, 400);
  assert.equal((await put('invalid', ca, { summary: 'x', details: 'y' })).status, 400);
  assert.equal((await put('sol', 'x'.repeat(129), { summary: 'x', details: 'y' })).status, 400);
});

test('public API returns explicit missing and invalid identity errors and exposes no public PUT', async () => {
  const missing = await readPublic('sol', 'no-description');
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'description not found' });
  const invalid = await readPublic('invalid', 'no-description');
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: 'invalid token identity' });
  const noPublicWrite = await fetch(`${publicUrl}/api/v1/tokens/sol/no-description/description`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ summary: 'x', details: 'y' }),
  });
  assert.equal(noPublicWrite.status, 404);
  assert.equal(getTokenDescription('no-description', 'sol'), undefined);
});

test('every description change is recorded in history with author, timestamp, summary and details', async () => {
  const ca = 'history-ca';
  const first = await put('sol', ca, { summary: 'v1 summary', details: 'v1 details' }, admin);
  assert.equal(first.status, 200);

  const second = await put('sol', ca, { summary: 'v2 summary', details: 'v2 details' }, service);
  assert.equal(second.status, 200);

  const third = await put('sol', ca, { summary: '', details: '' }, admin);
  assert.equal(third.status, 200);

  const history = getTokenDescriptionHistory(ca, 'sol');
  assert.equal(history.length, 3);
  assert.equal(history[0].summary, '');
  assert.equal(history[0].details, '');
  assert.equal(history[0].author, 'admin@testkit.local');
  assert.ok(history[0].created_at > 0);

  assert.equal(history[1].summary, 'v2 summary');
  assert.equal(history[1].details, 'v2 details');
  assert.equal(history[1].author, 'service');

  assert.equal(history[2].summary, 'v1 summary');
  assert.equal(history[2].details, 'v1 details');
  assert.equal(history[2].author, 'admin@testkit.local');

  const adminHistoryResp = await readHistory('sol', ca);
  assert.equal(adminHistoryResp.status, 200);
  const adminHistoryData = (await adminHistoryResp.json()) as { data: unknown[] };
  assert.equal(adminHistoryData.data.length, 3);

  const publicHistoryResp = await readPublicHistory('sol', ca);
  assert.equal(publicHistoryResp.status, 200);
  const publicHistoryData = (await publicHistoryResp.json()) as { data: unknown[] };
  assert.equal(publicHistoryData.data.length, 3);
});

test('schema migration preserves existing main database data and descriptions across reopen and readonly export', async () => {
  const migrationDir = mkdtempSync(join(tmpdir(), 'signal-scan-description-migration-'));
  const migrationPath = join(migrationDir, 'main.sqlite');
  try {
    open(migrationPath);
    insertTrackedCa({ address: 'migration-preserved', chain: 'sol', note: 'existing row' });
    getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('migration-preserved-setting', 'kept');
    getDb().exec('DROP TABLE token_descriptions');
    getDb().close();

    open(migrationPath);
    assert.equal((getDb().prepare('SELECT note FROM tracked_cas WHERE address = ? AND chain = ?').get('migration-preserved', 'sol') as { note: string }).note, 'existing row');
    assert.equal((getDb().prepare('SELECT value FROM settings WHERE key = ?').get('migration-preserved-setting') as { value: string }).value, 'kept');
    const description = setTokenDescription('migration-ca', 'eth', 'persisted summary', 'persisted details');
    assert.equal(description.chain, 'eth');
    assert.equal(description.ca, 'migration-ca');
    assert.equal(description.summary, 'persisted summary');
    assert.equal(description.details, 'persisted details');
    assert.ok(typeof description.updated_at === 'number');
    getDb().close();

    openReadOnly(migrationPath);
    assert.deepEqual(getTokenDescription('migration-ca', 'eth'), description);
    const readonlyApp = createPublicExportApp({ token: exportToken });
    const readonlyServer = readonlyApp.listen(0, '127.0.0.1');
    const readonlyUrl = await listen(readonlyServer);
    try {
      const response = await fetch(`${readonlyUrl}/api/internal/public-export?resource=description&chain=eth&ca=migration-ca`, { headers: { authorization: `Bearer ${exportToken}` } });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).data, description);
      assert.throws(() => setTokenDescription('migration-ca', 'eth', 'blocked', 'blocked'));
    } finally {
      await close(readonlyServer);
      getDb().close();
      open(dbPath);
      writerOpen = true;
    }
  } finally {
    if (!writerOpen) {
      open(dbPath);
      writerOpen = true;
    }
    rmSync(migrationDir, { recursive: true, force: true });
  }
});
