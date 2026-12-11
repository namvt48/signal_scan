import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGatewayApp } from '../../src/gateway/app.js';
import { SolanaRpcClient } from '../../src/providers/solana.js';
import { snapshotRpcUsage } from '../../src/providers/rpc-usage.js';

const final = { commitment: 'finalized' };
const tx = { ...final, encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 };
const sig = '1'.repeat(64), addr = '1'.repeat(32);
const rpc = (method: string, params: unknown[]) => ({ jsonrpc: '2.0', id: 1, method, params });
const slot = rpc('getSlot', [final]);
const valid = [slot, rpc('getBlockTime', [0]), rpc('getBlocks', [0, 9, final]), rpc('getBlocksWithLimit', [0, 1, final]),
  rpc('getTransaction', [sig, tx]), rpc('getSignaturesForAddress', [addr, { ...final, limit: 1000 }]),
  rpc('getSignaturesForAddress', [addr, { ...final, limit: 3, before: sig }]),
  rpc('getBlock', [0, { ...final, rewards: false, transactionDetails: 'signatures', maxSupportedTransactionVersion: 1 }]),
  ...['full', 'accounts'].map(transactionDetails => rpc('getBlock', [0, { ...tx, transactionDetails, rewards: false }]))];
const secret = 'sensitive-provider-detail';
const envelope = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, result });
const upError = (code: number) => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code, message: secret, data: secret } });

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function harness(n: number, respond: RequestListener) {
  const sent: string[] = [];
  const upstream = createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined);
    sent.push(req.url!);
    respond(req, res);
  });
  const base = await listen(upstream);
  const endpoints = Array.from({ length: n }, (_, i) => `${base}/key-${i}`);
  const app = createGatewayApp({ tokens: { a: 'caller-a', b: 'caller-b', watcher: 'watcher' }, lfRpc: new SolanaRpcClient(endpoints),
    preflight: () => { throw Error('Nansen preflight must not run'); }, nansenCreditUpstream: async () => { throw Error('wrong provider'); } });
  const gateway = createServer(app);
  const url = (await listen(gateway)) + '/v1/solana/lf-rpc';
  return { sent, post: (data: unknown, token = 'caller-a') => fetch(url, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(data) }),
    close() { for (const server of [gateway, upstream]) { server.close(); server.closeAllConnections(); } } };
}

test('exact worker shapes reach every configured URL in order; integer receipt bytes are never rounded', async t => {
  const receipts: unknown[] = [];
  const raw = '{"id":1,"jsonrpc":"2.0","result":{"lamports":18446744073709551615}}';
  const h = await harness(19, (req, res) => {
    let data = '';
    req.setEncoding('utf8').on('data', chunk => { data += chunk; }).on('end', () => {
      receipts.push(JSON.parse(data)); res.end(raw);
    });
  });
  t.after(h.close);
  const calls = Array.from({ length: 20 }, (_, i) => valid[i % valid.length]);
  for (const call of calls) {
    const r = await h.post(call);
    assert.equal(r.status, 200); assert.equal(await r.text(), raw);
  }
  assert.deepEqual(receipts, calls);
  assert.deepEqual(h.sent, calls.map((_, i) => `/key-${i % 19}`));
  const usage = snapshotRpcUsage().filter(row => row.provider === 'solana' && row.source === 'application');
  assert.deepEqual(usage.map(row => row.lfSuccesses), [2, ...Array(18).fill(1)]);
  assert.deepEqual(usage.map(row => row.lfRequests), usage.map(row => row.requests));
});

test('bad identity, batches, unsolicited URLs, wrong options, oversized and non-read methods never send', async t => {
  const h = await harness(1, (_req, res) => res.end(envelope(1))); t.after(h.close);
  for (const [token, status] of [['bad', 401], ['caller-b', 403], ['watcher', 403]] as const) assert.equal((await h.post(slot, token)).status, status);
  for (const body of [[slot], { ...slot, url: 'http://example.invalid' }, { ...slot, id: 2 }, { ...slot, jsonrpc: '1.0' },
    rpc('sendTransaction', []), rpc('getAsset', []), rpc('getSlot', [{ commitment: 'processed' }]), rpc('getBlockTime', [1.5]),
    rpc('getBlocks', [1, 11, final]), rpc('getBlocksWithLimit', [0, 2, final]), rpc('getBlock', [1, { ...tx, rewards: true, transactionDetails: 'full' }]),
    rpc('getTransaction', ['http://example.invalid', tx]), rpc('getTransaction', [sig, { ...tx, extra: 'url' }]),
    rpc('getSignaturesForAddress', [addr, { ...final, limit: 1001 }]), rpc('getSignaturesForAddress', [addr, { ...final, limit: 3, before: 'x' }]),
    rpc('getBlockTime', ['x'.repeat(3000)])]) assert.equal((await h.post(body)).status, 400);
  assert.deepEqual(h.sent, []);
});

test('rotates on credit exhaustion and keeps exhausted credential retired, even as the sole candidate', async t => {
  const h = await harness(2, (req, res) => {
    if (req.url === '/key-0') res.writeHead(429).end('max usage reached');
    else res.end(envelope(42));
  }); t.after(h.close);
  for (let i = 0; i < 2; i++) {
    const r = await h.post(slot); assert.equal(r.status, 200);
    assert.equal((await r.json()).result, 42);
  }
  assert.deepEqual(h.sent, ['/key-0', '/key-1', '/key-1']);
  const errs = await harness(2, (req, res) => res.end(upError(req.url === '/key-0' ? -32429 : -32007))); t.after(errs.close);
  for (let i = 0; i < 2; i++) {
    const r = await errs.post(slot); assert.equal(r.status, 200);
    const text = await r.text(); assert.equal(JSON.parse(text).error.code, -32007); assert.ok(!text.includes(secret));
  }
  assert.deepEqual(errs.sent, ['/key-0', '/key-1', '/key-1']);
  const all = await harness(1, (_req, res) => res.end(upError(-32429))); t.after(all.close);
  assert.equal((await all.post(slot)).status, 200);
  const none = await all.post(slot); assert.equal(none.status, 503); assert.ok(Number(none.headers.get('retry-after')) > 0);
  assert.deepEqual(all.sent, ['/key-0']);
});

test('returns real multi-MB blocks; rejects oversized chunked data, redirects, wrong IDs and 5xx without chaining', async t => {
  const chunk = Buffer.alloc(1024 * 1024, 'x');
  let i = 0;
  const h = await harness(4, (_req, res) => {
    switch (++i) {
      case 1: case 2: {
        res.write('{"jsonrpc":"2.0","id":1,"result":"');
        for (let j = 0; j < (i === 1 ? 5 : 32); j++) res.write(chunk);
        res.end('"}'); break;
      }
      case 3: res.writeHead(307, { location: '/not-authorized' }).end(); break;
      case 4: res.end('{"jsonrpc":"2.0","id":2,"result":42}'); break;
      default: res.writeHead(503, { 'retry-after': '7' }).end(secret);
    }
  }); t.after(h.close);
  const block = valid.at(-1);
  const big = await h.post(block); assert.equal(big.status, 200); assert.equal((await big.json()).result.length, 5 * 1024 * 1024);
  for (const status of [502, 502, 502, 503]) {
    const r = await h.post(block); assert.equal(r.status, status);
    assert.ok(!(await r.text()).includes(secret));
    if (status === 503) assert.equal(r.headers.get('retry-after'), '7');
  }
  assert.deepEqual(h.sent, ['/key-0', '/key-1', '/key-2', '/key-3', '/key-0']);
});

test('429 from the wire arms the process-wide limiter; no retry or switch to another key on either call', async t => {
  const h = await harness(3, (_req, res) => res.writeHead(429, { 'Retry-After': '60' }).end(upError(-32005))); t.after(h.close);
  const limited = await h.post(slot);
  assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '60');
  const text = await limited.text(); assert.ok(!text.includes(secret)); assert.equal(JSON.parse(text).error.code, -32005);
  const gated = await h.post(slot); assert.equal(gated.status, 429);
  assert.ok(Number(gated.headers.get('retry-after')) >= 59);
  assert.deepEqual(h.sent, ['/key-0']);
});
