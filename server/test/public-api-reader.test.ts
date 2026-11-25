import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import { createPublicApiApp } from '../src/public-api.js';
import { deleteTrackedCa, getDb, insertTrackedCa, insertWallet, open, openReadOnly, setTier } from '../src/db.js';
import { cacheGmgnFw } from '../src/gmgn-fw.js';
import { insertTrades, updateTokenAnalytics, updateTokenMetrics, upsertTokenInfo } from '../src/ingest.js';
import { assembleSignals } from '../src/signals.js';

const internalToken = 'public-export-reader-test-token';
const tempDir = mkdtempSync(join(tmpdir(), 'signal-scan-public-reader-'));
const dbPath = join(tempDir, 'main.sqlite');
const marketDbPath = join(tempDir, 'market.sqlite');
const removedCa = '0xabcdef1234567890abcdef1234567890abcdef12';
let exporterProcess: ChildProcess | undefined;
let api: Server;
let writerDb: Database.Database;
let writerOpen = true;
let unavailableDashboard: Server;
let dashboardUrl = '';
let apiUrl = '';
let exportUrl = '';

const serverRoot = fileURLToPath(new URL('..', import.meta.url));

async function reservePort(): Promise<number> {
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1');
  await new Promise((resolve) => probe.once('listening', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function waitForExporter(child: ChildProcess, url: string): Promise<void> {
  await once(child, 'spawn');
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`read-only exporter exited early (${child.exitCode})`);
    try {
      const response = await fetch(`${url}/healthz`);
      if (response.status === 200) return;
    } catch {
      // The integration smoke waits for the child process to bind its HTTP listener.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('read-only exporter did not become healthy');
}

function seedRemovedTokens(): void {
  insertTrackedCa({ address: 'reader-inactive-ca', chain: 'sol', note: '' });
  getDb().prepare("UPDATE tracked_cas SET status = 'inactive' WHERE address = ? AND chain = ?")
    .run('reader-inactive-ca', 'sol');
  setTier('reader-pass-ca', 'sol', 'P');
  const wallet = insertWallet({ address: 'reader-wallet', name: 'Reader', tags: [], chain: 'sol', source: 'test' });
  insertTrades(wallet.id, [{
    tx: 'reader-watch-buy', ca: 'reader-trade-only-ca', chain: 'sol', side: 'buy',
    amountUsd: 25, price: 1, ts: Date.now() - 1_000,
  }], 'watch');
}

before(async () => {
  open(dbPath);
  insertTrackedCa({ address: 'reader-test-ca', chain: 'sol', note: 'private', entryUsd: 100 });
  insertTrackedCa({ address: 'reader-incomplete-ca', chain: 'sol', note: 'incomplete', entryUsd: 100 });
  const removed = insertTrackedCa({ address: removedCa, chain: 'base', note: 'private' });
  seedRemovedTokens();
  getDb().close();
  open(marketDbPath);
  upsertTokenInfo({
    ca: 'reader-test-ca', chain: 'sol', symbol: 'READER', price: 0.001, holders: 10, volume24h: 20,
    buyVol24h: 12, sellVol24h: 8, marketCap: 1000, liquidity: 500, supply: 1e6,
    freshCount: 2, top10Rate: 0.1,
  });
  cacheGmgnFw('reader-test-ca', 'sol', Date.now(), 6.33);
  updateTokenAnalytics('reader-test-ca', 'sol', { t100Pct: 0, t100Multiple: 1, genesisBal: 0 });
  for (const [ca, chain, price] of [
    [removedCa, 'base', 1],
    ['reader-inactive-ca', 'sol', 5],
    ['reader-expensive-ca', 'sol', 6],
    ['reader-pass-ca', 'sol', 1],
  ] as const) {
    upsertTokenInfo({ ca, chain, symbol: 'RETAINED', price, holders: 10, volume24h: 20,
      buyVol24h: 12, sellVol24h: 8, marketCap: 1000, liquidity: 500, supply: 1e6 });
    updateTokenMetrics(ca, chain, { nansenFreshPct: 0 });
    cacheGmgnFw(ca, chain, Date.now(), 4.88);
    updateTokenAnalytics(ca, chain, { t100Pct: 0, t100Multiple: 1, genesisBal: 0 });
  }
  getDb().close();
  open(dbPath);
  deleteTrackedCa(removed.id);
  writerDb = getDb();
  openReadOnly(dbPath, marketDbPath);
  const port = await reservePort();
  exportUrl = `http://127.0.0.1:${port}`;
  exporterProcess = spawn(join(serverRoot, 'node_modules', '.bin', 'tsx'), ['src/public-export-server.ts'], {
    cwd: serverRoot,
    env: {
      ...process.env,
      PUBLIC_EXPORT_RUN: '1',
      PUBLIC_API_EXPORT_TOKEN: internalToken,
      DB_PATH: dbPath,
      MARKET_DB_PATH: marketDbPath,
      PORT: String(port),
      SHOW_FOMO: 'on',
      PUBLIC_EXPORT_WORKERS: '4',
      PUBLIC_EXPORT_MAX_QUEUE: '8',
    },
    stdio: 'ignore',
  });
  await waitForExporter(exporterProcess, exportUrl);

  unavailableDashboard = express().get('/api/internal/public-export', (_req, res) => res.sendStatus(503)).listen(0, '127.0.0.1');
  await new Promise((resolve) => unavailableDashboard.once('listening', resolve));
  dashboardUrl = `http://127.0.0.1:${(unavailableDashboard.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => unavailableDashboard.close(() => resolve()));

  api = createPublicApiApp({ internalUrl: exportUrl, fomoInternalUrl: exportUrl, internalToken }).listen(0, '127.0.0.1');
  await new Promise((resolve) => api.once('listening', resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

after(async () => {
  if (writerOpen) writerDb.close();
  const shutdown: Promise<unknown>[] = [
    new Promise<void>((resolve) => api.close(() => resolve())),
  ];
  if (exporterProcess && exporterProcess.exitCode === null && exporterProcess.signalCode === null) {
    const exited = once(exporterProcess, 'exit');
    exporterProcess.kill('SIGTERM');
    shutdown.push(exited);
  }
  await Promise.all(shutdown);
  getDb().close();
  rmSync(tempDir, { recursive: true, force: true });
});

test('continues serving uncached live reads after the dashboard API and writer stop', async () => {
  const beforeStop = await fetch(`${apiUrl}/api/v1/tokens?limit=10`);
  assert.equal(beforeStop.status, 200);
  writerDb.close();
  writerOpen = false;
  await assert.rejects(fetch(`${dashboardUrl}/api/internal/public-export?resource=tokens`));
  const response = await fetch(`${apiUrl}/api/v1/tokens?limit=9`);
  assert.equal(response.status, 200);
  const body = await response.json() as { data: Array<{ ca: string; market: { marketCap: number | null }; metrics: { fresh: number | null } }> };
  assert.equal(body.data[0]?.ca, 'reader-test-ca');
  assert.equal(body.data[0]?.market.marketCap, 1000);
  assert.equal(body.data[0]?.metrics.fresh, 6.33);
  assert.equal(Object.hasOwn(body.data[0]!.metrics, 'freshSource'), false);
  const fomoResponse = await fetch(`${apiUrl}/api/v1/fomo/tokens?limit=9`);
  assert.equal(fomoResponse.status, 200);
  const fomo = await fomoResponse.json() as typeof body;
  assert.equal(fomo.data.find((token) => token.ca === 'reader-test-ca')?.metrics.fresh, 6.33);
  assert.equal(body.data.some((token) => token.ca === 'reader-incomplete-ca'), false);
  const partialResponse = await fetch(`${apiUrl}/api/v1/tokens/sol/reader-incomplete-ca`);
  assert.equal(partialResponse.status, 200, 'a tracked token without token_state remains directly addressable');
  const partialToken = await partialResponse.json() as { market: { price: number | null } };
  assert.equal(partialToken.market.price, null);

  const from = Date.now() - 60_000;
  const to = Date.now();
  for (const [path, expectedStatus] of [
    ['/api/v1/tokens/sol/reader-incomplete-ca/market', 200],
    ['/api/v1/tokens/sol/reader-incomplete-ca/detail', 404],
    ['/api/v1/tokens/sol/reader-incomplete-ca/balance-chart', 200],
    [`/api/v1/tokens/sol/reader-incomplete-ca/activity?from=${from}&to=${to}`, 200],
  ] as const) {
    assert.equal((await fetch(`${apiUrl}${path}`)).status, expectedStatus, path);
  }
});

test('exact CA lookups return retained data without restoring tracking or listing removed CAs', async () => {
  const requested = `0x${removedCa.slice(2).toUpperCase()}`;
  const path = `/api/v1/tokens/base/${requested}`;
  const response = await fetch(`${apiUrl}${path}`);
  assert.equal(response.status, 200);
  const token = await response.json();
  assert.equal(token.ca, removedCa);
  assert.equal(token.symbol, 'RETAINED');
  assert.equal(token.market.price, 1);
  assert.equal('note' in token, false);

  for (const suffix of ['market', 'metrics', 'history', 'detail', 'balance-chart']) {
    const subresource = await fetch(`${apiUrl}${path}/${suffix}`);
    assert.equal(subresource.status, 200, suffix);
    await subresource.json();
  }
  const fomo = await fetch(`${apiUrl}/api/v1/fomo/tokens/base/${requested}`);
  assert.equal(fomo.status, 200);
  assert.equal((await fomo.json()).ca, removedCa);

  const from = Date.now() - 60_000;
  const to = Date.now();
  const tradeOnly = '/api/v1/tokens/sol/reader-trade-only-ca';
  const activity = await fetch(`${apiUrl}${tradeOnly}/activity?from=${from}&to=${to}`);
  assert.equal(activity.status, 200);
  assert.equal((await activity.json()).buyUsd, 25);
  assert.equal((await fetch(`${apiUrl}${tradeOnly}/detail`)).status, 404);

  const inactive = await fetch(`${apiUrl}/api/v1/tokens/sol/reader-inactive-ca`);
  assert.equal(inactive.status, 200);
  assert.equal((await inactive.json()).market.price, 5);
  for (const [chain, ca] of [['sol', 'reader-expensive-ca'], ['sol', 'reader-pass-ca'], ['bsc', requested]]) {
    for (const prefix of ['tokens', 'fomo/tokens']) {
      const missing = await fetch(`${apiUrl}/api/v1/${prefix}/${chain}/${ca}`);
      assert.equal(missing.status, 404, `${prefix}/${chain}/${ca}`);
      assert.deepEqual(await missing.json(), { error: 'token not found' });
    }
  }
  for (const collection of ['tokens', 'fomo/tokens']) {
    const list = await fetch(`${apiUrl}/api/v1/${collection}?limit=20`);
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).data.map((row: { ca: string }) => row.ca), ['reader-test-ca']);
  }
  const dashboardCAs = assembleSignals(Date.now(), true).map((signal) => signal.ca);
  assert.equal(dashboardCAs.includes(removedCa), false);
  assert.equal(dashboardCAs.includes('reader-inactive-ca'), false);
  assert.deepEqual(getDb().prepare("SELECT address, status FROM tracked_cas WHERE address IN (?, ?)").all(removedCa, 'reader-inactive-ca'),
    [{ address: 'reader-inactive-ca', status: 'inactive' }]);
});

test('read-only exporter refuses writes without running migrations', () => {
  assert.equal(getDb().pragma('query_only', { simple: true }), 1);
  assert.equal(getDb().prepare('SELECT symbol FROM token_state WHERE ca = ? AND chain = ?')
    .get('reader-test-ca', 'sol')?.symbol, 'READER', 'reads the existing shared market database');
  assert.throws(() => getDb().prepare('INSERT INTO market_data.settings(key, value) VALUES (?, ?)').run('unsafe', '1'));
  assert.throws(() => getDb().prepare('INSERT INTO settings(key, value) VALUES (?, ?)').run('unsafe', '1'));
  assert.equal(getDb().prepare('SELECT value FROM settings WHERE key = ?').get('unsafe'), undefined);
});
test('read-only export route keeps the internal bearer gate', async () => {
  assert.equal((await fetch(`${exportUrl}/api/internal/public-export?resource=tokens`)).status, 401);
});
test('worker snapshot pagination reuses capture time and leaves health/activity responsive', async () => {
  const firstResponse = await fetch(`${exportUrl}/api/internal/public-export?resource=tokens&limit=1`, { headers: { authorization: `Bearer ${internalToken}` } });
  assert.equal(firstResponse.status, 200);
  const snapshotAt = firstResponse.headers.get('x-signal-scan-snapshot-at');
  assert.ok(snapshotAt);
  const first = await firstResponse.json() as { generatedAt: number; data: Array<{ ca: string }>; nextOffset: number | null };
  assert.equal(String(first.generatedAt), snapshotAt);
  assert.equal(first.data[0]?.ca, 'reader-test-ca');
  assert.equal(first.nextOffset, null);

  const [health, activity] = await Promise.all([
    fetch(`${exportUrl}/healthz`),
    fetch(`${exportUrl}/api/internal/public-export?resource=activity&chain=sol&ca=reader-test-ca&from=0&to=1000`, { headers: { authorization: `Bearer ${internalToken}` } }),
  ]);
  assert.equal(health.status, 200);
  assert.equal(activity.status, 200);
});
test('serves concurrent snapshot reads from the request worker pool', { timeout: 15_000 }, async () => {
  const requests = Array.from({ length: 8 }, async (_, offset) => {
    const response = await fetch(
      `${exportUrl}/api/internal/public-export?resource=tokens&limit=1&offset=${offset}`,
      { headers: { authorization: `Bearer ${internalToken}` } },
    );
    assert.equal(response.status, 200);
    const snapshotAt = response.headers.get('x-signal-scan-snapshot-at');
    assert.ok(snapshotAt);
    const body = await response.json() as { generatedAt: number };
    assert.equal(String(body.generatedAt), snapshotAt);
    return snapshotAt;
  });
  const snapshots = await Promise.all(requests);
  assert.equal(new Set(snapshots).size, 1);
});
