// Task 5 (.omo/plans/fomo-user-watch.md): /api/fomo-users CRUD + CSV import.
// Mirrors the wallet-route contract: bare {error:'...'} bodies, 201+row on POST,
// 409 duplicate handle, 204 delete (FK cascade), 404 missing id on PATCH, and the
// camelCase FomoUser DTO (never the snake_case db row).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getDb, getFomoApiRequestState, insertFomoTrade, insertFomoUser, insertFomoUserWallet, open } from '../src/db.js';
import { createApp } from '../src/api.js';
import { createTestAuth, type TestAuth } from './auth-testkit.js';

let auth: TestAuth;
let server: Server;
let base = '';
let admin = '';

interface Reply {
  status: number;
  json: any;
}

async function req(method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<Reply> {
  const headers: Record<string, string> = {};
  const token = opts.token ?? admin;
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

const countUsers = (): number =>
  (getDb().prepare('SELECT COUNT(*) AS n FROM fomo_users').get() as { n: number }).n;

const rawRow = (handle: string): Record<string, unknown> | undefined =>
  getDb().prepare('SELECT * FROM fomo_users WHERE handle = ?').get(handle) as Record<string, unknown> | undefined;

before(async () => {
  open(':memory:');
  auth = await createTestAuth();
  admin = await auth.signToken(auth.adminEmail);
  server = createApp('test', auth.deps).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
});

test('POST /api/fomo-users: creates and returns the camelCase DTO row', async () => {
  const res = await req('POST', '/api/fomo-users', {
    body: { handle: '@alice', name: 'Alice', clan: 'a', userId: 'u-1', walletSolana: 'SolAddr', walletEvm: '0xEvm', source: 'seed' },
  });
  assert.equal(res.status, 201);
  assert.equal(typeof res.json.id, 'string');
  assert.deepEqual(res.json, {
    id: res.json.id,
    handle: '@alice',
    name: 'Alice',
    tags: [],
    clan: 'a',
    userId: 'u-1',
    walletSolana: 'SolAddr',
    walletEvm: '0xEvm',
    source: 'seed',
  });
  for (const key of ['user_id', 'wallet_solana', 'wallet_evm', 'created_at']) {
    assert.ok(!(key in res.json), `snake_case key ${key} must not leak`);
  }
  assert.equal(getFomoApiRequestState(res.json.id, 'balances')?.last_outcome, 'discovery_queued');
});

test('POST /api/fomo-users: a handle-only body uses the handle as its name (user 2026-10-01)', async () => {
  const res = await req('POST', '/api/fomo-users', { body: { handle: '@min' } });
  assert.equal(res.status, 201);
  assert.deepEqual(res.json, { id: res.json.id, handle: '@min', name: '@min', tags: [], source: 'manual' });
});

test('POST /api/fomo-users: duplicate handle is 409', async () => {
  const res = await req('POST', '/api/fomo-users', { body: { handle: '@alice', name: 'Impostor' } });
  assert.equal(res.status, 409);
  assert.deepEqual(res.json, { error: 'fomo user handle already exists' });
  assert.equal(rawRow('@alice')?.name, 'Alice');
});

test('POST /api/fomo-users: empty handle is 400 (not 500, not a silent insert)', async () => {
  const before = countUsers();
  for (const handle of ['', '   ']) {
    const res = await req('POST', '/api/fomo-users', { body: { handle, name: 'Ghost' } });
    assert.equal(res.status, 400);
    assert.deepEqual(res.json, { error: 'handle is required' });
  }
  assert.equal(countUsers(), before, 'no row was inserted');
});

test('POST /api/fomo-users: unknown extra fields are ignored, never persisted', async () => {
  const res = await req('POST', '/api/fomo-users', { body: { handle: '@extra', name: 'E', bogus: 'nope' } });
  assert.equal(res.status, 201);
  assert.ok(!('bogus' in res.json));
  const row = rawRow('@extra');
  assert.ok(row);
  assert.ok(!('bogus' in row));
  assert.deepEqual(Object.keys(row).sort(), [
    'clan', 'created_at', 'handle', 'id', 'name', 'source', 'tags', 'user_id', 'wallet_evm', 'wallet_solana',
  ]);
});

test('GET /api/fomo-users: lists every user sorted by name', async () => {
  await req('POST', '/api/fomo-users', { body: { handle: '@zoe', name: 'Zoe' } });
  const res = await req('GET', '/api/fomo-users');
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json));
  const names = res.json.map((u: { name: string }) => u.name);
  assert.deepEqual(names, names.slice().sort((a, b) => a.localeCompare(b)));
  assert.ok(names.includes('Alice') && names.includes('Zoe'));
});

test('linked wallets: POST adds without replacing links or primary fields and retries preserve provenance', async () => {
  const user = insertFomoUser({ handle: '@linked', wallet_solana: 'primary-sol', wallet_evm: 'primary-evm' });
  const path = `/api/fomo-users/${user.id}/wallets`;
  const sol = { chain: 'sol' as const, address: '6UtY9iTZMQQ5QZVrbzFnNaJntV7oySm9k97mvwnuZcxr' };
  const secondSol = { chain: 'sol', address: '11111111111111111111111111111111' };
  const base = { chain: 'base', address: `0x${'ab'.repeat(20)}` };
  assert.deepEqual(await req('GET', path), { status: 200, json: [] });
  insertFomoUserWallet({ ...sol, fomo_user_id: user.id, source: 'chain', tx_hash: 'original-tx' });
  assert.deepEqual(await req('POST', path, { body: sol }), { status: 200, json: [sol] });
  assert.deepEqual(getDb().prepare('SELECT source, tx_hash FROM fomo_user_wallets WHERE fomo_user_id = ?').get(user.id),
    { source: 'chain', tx_hash: 'original-tx' });
  assert.deepEqual(await req('POST', path, { body: secondSol }), { status: 200, json: [secondSol, sol] });
  const expected = { status: 200, json: [base, secondSol, sol] };
  assert.deepEqual(await req('POST', path, { body: { ...base, address: `0x${'Ab'.repeat(20)}` } }), expected);
  assert.deepEqual(await req('POST', path, { body: base }), expected);
  assert.deepEqual(await req('GET', path, { token: await auth.signToken(auth.viewerEmail) }), expected);
  assert.equal(rawRow(user.handle)?.wallet_solana, 'primary-sol');
  assert.equal(rawRow(user.handle)?.wallet_evm, 'primary-evm');
});

test('linked wallets: conflicts respect the chain and never reassign the original wallet', async () => {
  const owner = insertFomoUser({ handle: '@link-owner' });
  const other = insertFomoUser({ handle: '@link-other' });
  const address = `0x${'cd'.repeat(20)}`;
  const wallet = { chain: 'eth' as const, address };
  insertFomoUserWallet({ ...wallet, fomo_user_id: owner.id, source: 'chain' });
  const path = `/api/fomo-users/${other.id}/wallets`;
  const independent = { chain: 'bsc', address };
  assert.deepEqual(await req('POST', path, { body: independent }), { status: 200, json: [independent] });
  const conflict = await req('POST', path, { body: { ...wallet, address: `0x${'CD'.repeat(20)}` } });
  assert.equal(conflict.status, 409);
  assert.deepEqual((await req('GET', path)).json, [independent]);
  assert.deepEqual((await req('GET', `/api/fomo-users/${owner.id}/wallets`)).json, [wallet]);
});

test('linked wallets: primary claims block another user, not their owner, with chain-specific casing', async () => {
  const sol = '6UtY9iTZMQQ5QZVrbzFnNaJntV7oySm9k97mvwnuZcxs';
  const mixedEvm = `0x${'Af'.repeat(20)}`;
  const owner = insertFomoUser({ handle: '@primary-owner', wallet_solana: ` ${sol} `, wallet_evm: ` ${mixedEvm} ` });
  const other = insertFomoUser({ handle: '@primary-other' });
  const own = `/api/fomo-users/${owner.id}/wallets`;
  const path = `/api/fomo-users/${other.id}/wallets`;
  for (const chain of ['base', 'eth', 'bsc', 'robinhood']) {
    assert.equal((await req('POST', path, { body: { chain, address: mixedEvm.toLowerCase() } })).status, 409);
  }
  const primary = { chain: 'sol', address: sol };
  assert.equal((await req('POST', path, { body: primary })).status, 409);
  assert.deepEqual(await req('GET', path), { status: 200, json: [] });
  const caseDistinct = { ...primary, address: sol.replace('UtY', 'Uty') };
  assert.deepEqual(await req('POST', path, { body: caseDistinct }), { status: 200, json: [caseDistinct] });
  assert.deepEqual(await req('POST', own, { body: primary }), { status: 200, json: [primary] });
  const eth = { chain: 'eth', address: mixedEvm.toLowerCase() };
  assert.deepEqual(await req('POST', own, { body: eth }), { status: 200, json: [eth, primary] });
});

test('linked wallets: unknown users return 404 and invalid chain/address pairs cannot create links', async () => {
  const user = insertFomoUser({ handle: '@link-validation' });
  const path = `/api/fomo-users/${user.id}/wallets`;
  const sol = '11111111111111111111111111111111';
  const evm = `0x${'12'.repeat(20)}`;
  for (const body of [[], {}, { chain: 'SOL', address: sol }, { chain: 'evm', address: evm },
    { chain: 'sol', address: evm }, { chain: 'sol', address: '1'.repeat(33) }, { chain: 'eth', address: sol },
    { chain: 'base', address: `0x${'z'.repeat(40)}` }, { chain: 'bsc', address: 42 }]) {
    assert.equal((await req('POST', path, { body })).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(await req('GET', path), { status: 200, json: [] });
  const missing = '/api/fomo-users/no-such-user/wallets';
  assert.equal((await req('GET', missing)).status, 404);
  assert.equal((await req('POST', missing, { body: { chain: 'sol', address: sol } })).status, 404);
});

test('PATCH /api/fomo-users/:id: updates user_id/name/clan and returns the DTO', async () => {
  const created = await req('POST', '/api/fomo-users', { body: { handle: '@patch', name: 'Before' } });
  const id = created.json.id as string;
  const res = await req('PATCH', `/api/fomo-users/${id}`, { body: { userId: 'u-2', name: 'After', clan: 'b' } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { id, handle: '@patch', name: 'After', tags: [], clan: 'b', userId: 'u-2', source: 'manual' });
  const row = rawRow('@patch');
  assert.equal(row?.user_id, 'u-2');
  assert.equal(row?.name, 'After');
  assert.equal(row?.clan, 'b');
});

test('PATCH /api/fomo-users/:id: missing id is 404, handle collision is 409, empty handle is 400', async () => {
  const missing = await req('PATCH', '/api/fomo-users/no-such-id', { body: { name: 'x' } });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.json, { error: 'not found' });

  const created = await req('POST', '/api/fomo-users', { body: { handle: '@collide', name: 'C' } });
  const clash = await req('PATCH', `/api/fomo-users/${created.json.id}`, { body: { handle: '@alice' } });
  assert.equal(clash.status, 409);

  const empty = await req('PATCH', `/api/fomo-users/${created.json.id}`, { body: { handle: '  ' } });
  assert.equal(empty.status, 400);
});

test('POST/PATCH /api/fomo-users: tags round-trip, PATCH replaces, non-array is 400', async () => {
  const created = await req('POST', '/api/fomo-users', { body: { handle: '@tagged', name: 'Tagged', tags: ['Unicon', 'whale'] } });
  assert.equal(created.status, 201);
  assert.deepEqual(created.json.tags, ['Unicon', 'whale']);
  const id = created.json.id as string;

  const patched = await req('PATCH', `/api/fomo-users/${id}`, { body: { tags: ['Unicon'] } });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.json.tags, ['Unicon']);

  const bad = await req('PATCH', `/api/fomo-users/${id}`, { body: { tags: 'Unicon' } });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, { error: 'tags must be an array of strings' });
});

test('POST /api/fomo-users/import: tags enrich an existing handle and never blank a stored one', async () => {
  await req('POST', '/api/fomo-users', { body: { handle: '@imp-tags', name: 'T', tags: ['keep'] } });
  const enriched = await req('POST', '/api/fomo-users/import', { body: { rows: [{ handle: '@imp-tags', tags: ['Unicon'] }] } });
  assert.equal(enriched.status, 200);
  assert.deepEqual(rawRow('@imp-tags')?.tags, '["Unicon"]');
  await req('POST', '/api/fomo-users/import', { body: { rows: [{ handle: '@imp-tags', name: 'T2' }] } });
  assert.deepEqual(rawRow('@imp-tags')?.tags, '["Unicon"]', 'a tags-less re-import kept the stored tags');
});
test('FOMO import requeues an existing user whose stable API identity changes', async () => {
  const created = await req('POST', '/api/fomo-users', { body: { handle: '@identity-change' } });
  const id = created.json.id as string;
  getDb().prepare(`UPDATE fomo_api_request_state SET last_outcome='success', next_eligible_at=0
    WHERE fomo_user_id=? AND endpoint='balances'`).run(id);

  const imported = await req('POST', '/api/fomo-users/import', {
    body: { rows: [{ handle: '@identity-change', userId: 'new-stable-id' }] },
  });

  assert.equal(imported.status, 200);
  assert.equal(rawRow('@identity-change')?.user_id, 'new-stable-id');
  assert.equal(getFomoApiRequestState(id, 'balances')?.last_outcome, 'discovery_queued');
});

test('DELETE /api/fomo-users/:id: 204, GET omits it, FK cascade cleans fomo_trades', async () => {
  const created = await req('POST', '/api/fomo-users', { body: { handle: '@gone', name: 'Gone' } });
  const id = created.json.id as string;
  insertFomoTrade({ fomo_user_id: id, event_id: 'evt-cascade', ca: 'CaSc1', chain: 'sol', type: 'buy', ts: 1 });

  const del = await req('DELETE', `/api/fomo-users/${id}`);
  assert.equal(del.status, 204);
  assert.equal(del.json, null);

  const list = await req('GET', '/api/fomo-users');
  assert.ok(!list.json.some((u: { id: string }) => u.id === id));
  const trades = getDb().prepare('SELECT COUNT(*) AS n FROM fomo_trades WHERE fomo_user_id = ?').get(id) as { n: number };
  assert.equal(trades.n, 0, 'fomo_trades row was cascade-deleted');
});

test('POST /api/fomo-users/import: one valid + one empty-handle row -> added=1, skipped carries a reason, source stamped csv', async () => {
  const res = await req('POST', '/api/fomo-users/import', {
    body: { rows: [{ handle: '@imp', name: 'Imp' }, { handle: '', name: 'Blank' }] },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { added: 1, updated: 0, skipped: [{ row: 1, reason: 'handle is empty' }] });
  assert.equal(rawRow('@imp')?.source, 'csv');
});

test('POST /api/fomo-users/import: caller-supplied source wins over the csv stamp', async () => {
  const res = await req('POST', '/api/fomo-users/import', { body: { rows: [{ handle: '@imp2', source: 'seed' }] } });
  assert.equal(res.status, 200);
  assert.equal(res.json.added, 1);
  assert.equal(rawRow('@imp2')?.source, 'seed');
});

test('POST /api/fomo-users/import: re-import enriches an existing handle (upsert, no blanking)', async () => {
  const res = await req('POST', '/api/fomo-users/import', { body: { rows: [{ handle: '@imp', userId: 'u-9' }] } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { added: 0, updated: 1, skipped: [] });
  const row = rawRow('@imp');
  assert.equal(row?.user_id, 'u-9');
  assert.equal(row?.name, 'Imp', 'empty incoming name did not blank the stored one');
});

test('POST /api/fomo-users/import: malformed body is 400', async () => {
  const res = await req('POST', '/api/fomo-users/import', { body: {} });
  assert.equal(res.status, 400);
  assert.deepEqual(res.json, { error: 'body must be { rows: [...] }' });
});

test('viewer token: 403 on POST /api/fomo-users', async () => {
  const res = await req('POST', '/api/fomo-users', { token: await auth.signToken(auth.viewerEmail), body: { handle: '@v' } });
  assert.equal(res.status, 403);
  assert.deepEqual(res.json, { error: 'forbidden' });
});

test('no token: 401 on POST /api/fomo-users', async () => {
  const res = await req('POST', '/api/fomo-users', { token: '', body: { handle: '@anon' } });
  assert.equal(res.status, 401);
  assert.deepEqual(res.json, { error: 'unauthorized' });
});

test('db accessor sanity: insertFomoUser rows stay independent of the routes', () => {
  const row = insertFomoUser({ handle: '@direct', name: 'Direct' });
  assert.equal(row.source, 'manual');
});
