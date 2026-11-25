import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/api.js';
import { getDb, insertTrackedCa, open } from '../src/db.js';
import { createTestAuth } from './auth-testkit.js';

interface SearchRow {
  id: string;
  address: string;
  chain: string;
  symbol: string | null;
  iconUrl: string;
  status: string;
}

let server: Server;
let base = '';
let viewer = '';
const address = '0x1234567890abcdef1234567890abcdef12345678';
before(async () => {
  open(':memory:');
  const db = getDb();
  const add = (ca: string, chain: 'sol' | 'base' | 'eth', symbol?: string, inactive = false) => {
    insertTrackedCa({ address: ca, chain, note: '' });
    if (symbol !== undefined) db.prepare('INSERT INTO token_state (ca, chain, symbol) VALUES (?, ?, ?)').run(ca, chain, symbol);
    if (inactive) db.prepare("UPDATE tracked_cas SET status = 'inactive' WHERE address = ? AND chain = ?").run(ca, chain);
  };
  for (let i = 0; i < 55; i++) add(`search-related-${i}`, 'sol', `MATCH${i}`);
  add(address, 'base', 'MATCH', true);
  add(address, 'eth', 'OTHER');
  add('metadata-not-ready', 'sol');
  add('literal-symbol', 'sol', 'A%_B');
  const auth = await createTestAuth();
  viewer = await auth.bearer(auth.viewerEmail);
  server = createApp('test', { ...auth.deps, authDisabled: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function search(query: string): Promise<SearchRow[]> {
  const response = await fetch(`${base}/api/tracked-cas/search?q=${encodeURIComponent(query)}`, { headers: { authorization: viewer } });
  assert.equal(response.status, 200);
  return await response.json() as SearchRow[];
}

test('ticker search includes inactive CAs, ranks exact matches first, and bounds results', async () => {
  const rows = await search('  $mAtCh  ');
  assert.equal(rows.length, 50);
  assert.equal(rows[0].address, address);
  assert.equal(rows[0].chain, 'base');
  assert.equal(rows[0].symbol, 'MATCH');
  assert.equal(rows[0].status, 'inactive');
  assert.equal(rows[0].iconUrl, `/api/token-avatar/base/${address}`);
  assert.ok(rows.every((row) => row.symbol?.toLowerCase().includes('match')));
});

test('address search preserves chain identity and missing metadata', async () => {
  const rows = await search(address.toUpperCase());
  assert.deepEqual(rows.map((row) => [row.chain, row.symbol]).sort(), [['base', 'MATCH'], ['eth', 'OTHER']]);
  const missing = await search('metadata-not');
  assert.equal(missing[0].symbol, null);
  assert.equal(missing[0].status, 'queued');
});

test('literal metacharacters do not expand searches and empty or unknown queries return no rows', async () => {
  assert.deepEqual((await search('%_')).map((row) => row.symbol), ['A%_B']);
  assert.deepEqual(await search("' OR 1=1 --"), []);
  assert.deepEqual(await search('  '), []);
  assert.deepEqual(await search('$'), []);
  assert.deepEqual(await search('not-present'), []);
});

test('search validates query shape and remains authenticated', async () => {
  const headers = { authorization: viewer };
  for (const query of ['q=x&q=y', 'q[nested]=x', `q=${'x'.repeat(129)}`]) {
    assert.equal((await fetch(`${base}/api/tracked-cas/search?${query}`, { headers })).status, 400);
  }
  assert.equal((await fetch(`${base}/api/tracked-cas/search?q=MATCH`)).status, 401);
});
