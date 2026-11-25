import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/api.js';
import { getDb, insertTrackedCa, open } from '../src/db.js';
import { createTestAuth } from './auth-testkit.js';

const ca = 'So11111111111111111111111111111111111111112';
const dashboardCa = '0x0000000000000000000000000000000000000001';
let server: Server;
let base = '';
let viewer = '';

before(async () => {
  open(':memory:');
  const db = getDb();
  db.prepare('INSERT INTO token_state (ca, chain, symbol) VALUES (?, ?, ?)').run(ca, 'sol', 'SOL');
  insertTrackedCa({ address: ca, chain: 'sol', note: '' });
  db.prepare("UPDATE tracked_cas SET status = 'inactive' WHERE address = ? AND chain = ?").run(ca, 'sol');
  db.prepare('INSERT INTO token_state (ca, chain, symbol) VALUES (?, ?, ?)').run(dashboardCa, 'base', 'ONBOARD');
  insertTrackedCa({ address: dashboardCa, chain: 'base', note: '' });
  const auth = await createTestAuth();
  viewer = await auth.bearer(auth.viewerEmail);
  server = createApp('test', { ...auth.deps, authDisabled: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

test('selected inactive CA returns the dashboard signal row, not Top 100 detail payloads', async () => {
  const response = await fetch(`${base}/api/tokens/sol/${ca}/signal`, { headers: { authorization: viewer } });
  assert.equal(response.status, 200);
  const signal = await response.json() as Record<string, unknown>;
  assert.equal(signal.ca, ca);
  assert.equal(signal.chain, 'sol');
  assert.equal(signal.symbol, 'SOL');
  assert.ok('nansen' in signal);
  assert.ok('trackedWallets' in signal);
  assert.ok('holders' in signal);
  assert.ok(!('top100Holders' in signal));
  assert.ok(!('balanceChart' in signal));
});

test('selected dashboard signal validates chain and address, requires auth, and returns 404 when untracked', async () => {
  assert.equal((await fetch(`${base}/api/tokens/sol/${ca}/signal`)).status, 401);
  assert.equal((await fetch(`${base}/api/tokens/nope/${ca}/signal`, { headers: { authorization: viewer } })).status, 400);
  assert.equal((await fetch(`${base}/api/tokens/sol/not-an-address/signal`, { headers: { authorization: viewer } })).status, 400);
  const untracked = '11111111111111111111111111111111';
  assert.equal((await fetch(`${base}/api/tokens/sol/${untracked}/signal`, { headers: { authorization: viewer } })).status, 404);
});
test('targeted page forces all-factors Dashboard and returns its row position', async () => {
  const response = await fetch(
    `${base}/api/signals/page?view=rated&allFactors=0&offset=0&limit=50&targetCa=${dashboardCa}&targetChain=base`,
    { headers: { authorization: viewer } },
  );
  assert.equal(response.status, 200);
  const page = await response.json() as { rows: { ca: string }[]; total: number; offset: number; targetIndex: number };
  assert.equal(page.total, 1);
  assert.equal(page.offset, 0);
  assert.equal(page.targetIndex, 0);
  assert.equal(page.rows[0].ca, dashboardCa);
});

test('targeted page rejects invalid pair and returns 404 for inactive CAs', async () => {
  const headers = { authorization: viewer };
  assert.equal((await fetch(`${base}/api/signals/page?targetCa=${dashboardCa}`, { headers })).status, 400);
  assert.equal((await fetch(`${base}/api/signals/page?targetCa=${ca}&targetChain=nope`, { headers })).status, 400);
  const missing = await fetch(`${base}/api/signals/page?targetCa=${ca}&targetChain=sol`, { headers });
  assert.equal(missing.status, 404);
});
