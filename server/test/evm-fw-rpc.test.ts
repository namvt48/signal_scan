import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { config } from '../src/config.js';
import { getDb, insertTrackedCa, open } from '../src/db.js';
import { evmFwSweep } from '../src/evm-fw.js';
import { getPreferredEvmFw } from '../src/evm-fw-policy.js';
import { FwRpcStats } from '../src/evm-fw-telemetry.js';
import { createLogger, log } from '../src/log.js';
import { FwAlchemyBudgetExceeded } from '../src/providers/evm-fw-budget.js';
import {
  EvmRpcClient, MULTICALL3_ADDRESS, TOTAL_SUPPLY_CALLDATA, balanceOfCalldata, encodeAggregate3, evmFwSnapshot,
} from '../src/providers/evm.js';

const CA = `0x${'c1'.repeat(20)}`;
const OWNER = `0x${'b2'.repeat(20)}`;
const OTHER = `0x${'e3'.repeat(20)}`;
const BLOCK_HASH = `0x${'ab'.repeat(32)}`;
const OLD_HASH = `0x${'cd'.repeat(32)}`;
const HEAD = { number: '0x101', timestamp: '0x2000', hash: `0x${BLOCK_HASH.slice(2).toUpperCase()}`, transactions: [] };
const PRIMARY = 'https://first.invalid';
const SPARE = 'https://second.invalid';
const eth = () => new EvmRpcClient(() => [PRIMARY]);

interface RpcCall { method: string; params: unknown[] }
function stubRpc(t: TestContext, reply: (call: RpcCall, endpoint: string) => unknown,
  probe: (endpoint: string) => unknown = () => aggregate([])): (RpcCall & { endpoint: string })[] {
  const calls: (RpcCall & { endpoint: string })[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL | string, init: RequestInit) => {
    const call: RpcCall = JSON.parse(String(init.body));
    const endpoint = String(url);
    calls.push({ ...call, endpoint });
    const target = call.params[0];
    const isProbe = call.method === 'eth_call' && target && typeof target === 'object' && 'data' in target && target.data === PROBE_DATA;
    const result = isProbe ? probe(endpoint) : reply(call, endpoint);
    return result instanceof Response ? result : Response.json({ jsonrpc: '2.0', id: 1, result });
  });
  return calls;
}

const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0');
const hash = (i: number) => `0x${word(i + 1)}`;
const PROBE_DATA = `0x82ad56cb${word(32)}${word(0)}`;

/** ABI result of aggregate3, independent of the request encoder. `flag` can
 * deliberately be an invalid bool; `bytes` is unprefixed, unpadded data. */
function aggregate(items: readonly (readonly [flag: number, bytes: string])[]): string {
  let at = items.length * 32;
  const offsets: string[] = [];
  const tuples = items.map(([flag, bytes]) => {
    offsets.push(word(at));
    const tail = bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0');
    const tuple = `${word(flag)}${word(64)}${word(bytes.length / 2)}${tail}`;
    at += tuple.length / 2;
    return tuple;
  });
  return `0x${word(32)}${word(items.length)}${offsets.join('')}${tuples.join('')}`;
}

test('each EVM chain opens only at finalized with its own chain ID and normalized block hash', async (t) => {
  let chainId: string;
  const calls = stubRpc(t, ({ method }) => method === 'eth_chainId' ? chainId : HEAD);
  for (const [chain, id] of [['eth', '0x1'], ['base', '0x2105'], ['bsc', '0x38'], ['robinhood', '0x1237']] as const) {
    chainId = id;
    const snapshot = await evmFwSnapshot(chain);
    assert.equal(snapshot.blockHash, BLOCK_HASH);
    assert.equal(snapshot.blockNumber, 257);
    assert.equal(snapshot.timestampSec, 8192);
  }
  assert.deepEqual(calls.map(({ method, params }) => [method, ...params]), Array.from({ length: 4 }, () => [
    ['eth_chainId'], ['eth_getBlockByNumber', 'finalized', false],
    ['eth_call', { to: MULTICALL3_ADDRESS, data: PROBE_DATA }, { blockHash: BLOCK_HASH, requireCanonical: true }],
  ]).flat());
});

test('supply, batched balances and code are read at the exact finalized hash, keeping uint256 precision and failures', async (t) => {
  const huge = (1n << 255n) + 1n;
  const owners = Array.from({ length: 102 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`);
  const first: [number, string][] = Array.from({ length: 100 }, () => [1, word(huge)]);
  first[1] = [0, '']; // revert is unknown
  first[2] = [1, '01']; // success with a malformed ABI word is also unknown
  first[3] = [1, word(0)]; // exactly zero is known
  const replies = [aggregate(first), aggregate([[1, word(7)], [1, word(huge + 1n)]])];
  const delegate = `EF0100${'BC'.repeat(20)}`;
  const calls = stubRpc(t, ({ method, params }) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') return HEAD;
    if (method === 'eth_getCode') return params[0] === OWNER ? '0x' : `0x${delegate}`;
    const target = params[0];
    return target && typeof target === 'object' && 'to' in target && target.to === CA ? `0x${word(huge + 123n)}` : replies.shift();
  });
  const snap = await eth().fwSnapshot('eth');
  assert.deepEqual(await snap.balances(CA, []), []);
  assert.equal(await snap.supply(CA), huge + 123n);
  const amounts = await snap.balances(CA, owners);
  assert.equal(amounts.length, 102);
  assert.deepEqual(amounts.slice(0, 4), [huge, null, null, 0n]);
  assert.ok(amounts.slice(4, 100).every(raw => raw === huge));
  assert.deepEqual(amounts.slice(100), [7n, huge + 1n]);
  assert.equal(await snap.code(OWNER), '0x');
  assert.equal(await snap.code(OTHER), `0x${delegate.toLowerCase()}`);

  const ref = { blockHash: BLOCK_HASH, requireCanonical: true };
  const expectedMulticall = (batch: string[]) => ({ to: MULTICALL3_ADDRESS, data: encodeAggregate3(batch.map(a => ({
    target: CA, allowFailure: true, callData: balanceOfCalldata(a),
  }))) });
  assert.deepEqual(calls.slice(3).map(({ method, params }) => [method, ...params]), [
    ['eth_call', { to: CA, data: TOTAL_SUPPLY_CALLDATA }, ref],
    ['eth_call', expectedMulticall(owners.slice(0, 100)), ref], ['eth_call', expectedMulticall(owners.slice(100)), ref],
    ['eth_getCode', OWNER, ref], ['eth_getCode', OTHER, ref],
  ]);
});

test('malformed headers and state are unknown, not zero or the empty-code EOA', async (t) => {
  let header: unknown = HEAD;
  let result: unknown = null;
  const calls = stubRpc(t, ({ method }) => method === 'eth_chainId' ? '0x1' : method === 'eth_getBlockByNumber' ? header : result);
  for (const bad of [null, { ...HEAD, hash: '0x01' }, { ...HEAD, number: '0x20000000000000' },
    { ...HEAD, timestamp: 1 }, { ...HEAD, timestamp: '0x' }]) {
    header = bad;
    await assert.rejects(eth().fwSnapshot('eth'), /finalized/);
  }
  header = HEAD;
  const snap = await eth().fwSnapshot('eth');
  for (result of [null, 12, word(1), '0x', `0x${'ff'.repeat(33)}`]) await assert.rejects(snap.supply(CA), /eth_call|uint256/);
  result = `0x${word(0)}`;
  assert.equal(await snap.supply(CA), 0n); // the calculator, not the RPC decoder, rejects a zero denominator
  for (result of [null, '', '0x0', '0xZZ', '0xfefezz']) await assert.rejects(snap.code(OWNER), /eth_getCode|invalid hex/);
  const good = aggregate([[1, word(1)]]);
  for (result of [aggregate([]), aggregate([[2, word(1)]]), good.slice(0, -2), `${good}00`]) {
    await assert.rejects(snap.balances(CA, [OWNER]), /aggregate3/);
  }
  assert.ok(calls.filter(c => c.method === 'eth_getBlockByNumber').every(c => c.params[0] === 'finalized'));
});

const signed = {
  type: '0x2', chainId: '0x1', v: '0x1', r: `0x${word(123)}`, s: '0x456',
  from: `0x${OWNER.slice(2).toUpperCase()}`, to: OTHER, blockHash: OLD_HASH, blockNumber: '0x100', nonce: '0x20000000000001',
};

test('canonical top-level outgoing legacy and typed (1–4) transactions prove activity even when execution reverted', async (t) => {
  const txs = [
    { type: '0x0', v: '0x1b', chainId: undefined }, { type: '0x0', v: '0x25' },
    { type: '0x1', v: '0x0' }, { type: '0x2', yParity: '0x1' }, { type: '0x3', v: undefined, yParity: '0x0' },
    { type: '0x4', to: OWNER }, // self-send: still signed, unlike an incoming transfer
  ].map((fields, i) => ({ ...signed, ...fields, hash: hash(i), transactionIndex: `0x${i.toString(16)}` }));
  const old = { number: '0x100', timestamp: '0x1fff', hash: `0x${OLD_HASH.slice(2).toUpperCase()}`, transactions: txs.map(tx => tx.hash) };
  const calls = stubRpc(t, ({ method, params }) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') return params[0] === 'finalized' ? HEAD : old;
    if (method === 'eth_getTransactionReceipt') return { status: '0x0' };
    return txs.find(tx => tx.hash === params[0]);
  });
  const snap = await eth().fwSnapshot('eth');
  for (const tx of txs) assert.deepEqual(await snap.verifySender(tx.hash, OWNER), { timestampSec: 8191, nonce: (1n << 53n) + 1n });
  const history = calls.filter(c => c.method === 'eth_getBlockByNumber').slice(1);
  assert.ok(history.length > 0 && history.every(c => c.params[0] === '0x100' && c.params[1] === false));
});

test('incoming, unsigned/synthetic, malformed, pending, orphaned or post-snapshot sends provide no age evidence', async (t) => {
  const cases: Record<string, Record<string, unknown>> = {
    incoming: { from: OTHER, to: OWNER }, deposit: { type: '0x7e' }, retryable: { type: '0x69' },
    internal: { type: '0x6a' }, synthetic: { sourceHash: hash(223) }, system: { isSystemTx: true },
    noType: { type: undefined }, unsigned: { r: '0x0', s: '0x0' }, missingSignature: { r: undefined },
    scalarOutOfRange: { s: `0x${'ff'.repeat(32)}` }, badParity: { v: '0x2' }, conflictingParity: { yParity: '0x0' },
    wrongChain: { chainId: '0x38' }, replayChainMismatch: { type: '0x0', v: '0x94' },
    pending: { blockNumber: null }, future: { blockNumber: '0x102' }, badNonce: { nonce: 0 }, overflow: { nonce: '0x10000000000000000' },
    wrongTx: { hash: hash(224) }, orphan: { blockHash: hash(225) }, notInBlock: { transactionIndex: '0xff' },
    wrongBlockHeight: { blockNumber: '0xfa' }, clockAfterSnapshot: { blockNumber: '0xfb' }, snapshotFork: { blockNumber: HEAD.number },
  };
  const entries = Object.entries(cases).map(([label, override], i) => ({
    label, key: hash(i), tx: { ...signed, hash: hash(i), transactionIndex: `0x${i.toString(16)}`, ...override },
  }));
  const old = { number: '0x100', timestamp: '0x1fff', hash: OLD_HASH, transactions: entries.map(r => r.key) };
  const calls = stubRpc(t, ({ method, params }) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getTransactionByHash') return entries.find(r => r.key === params[0])?.tx ?? null;
    if (params[0] === 'finalized') return HEAD;
    return params[0] === '0xfb' ? { ...old, number: '0xfb', timestamp: '0x2001' } : old;
  });
  const snap = await eth().fwSnapshot('eth');
  for (const r of entries) assert.equal(await snap.verifySender(r.key, OWNER), null, r.label);
  assert.equal(await snap.verifySender(hash(212), OWNER), null, 'not found');
  const before = calls.length;
  assert.equal(await snap.verifySender('0xbad', OWNER), null);
  assert.equal(await snap.verifySender(hash(214), 'not-an-address'), null);
  assert.equal(calls.length, before);
});

test('canonical check follows advancing finality but rejects a reorg, regressed finality, malformed height or chain change', async (t) => {
  let finalized = HEAD;
  let numeric = HEAD;
  let chainId = '0x1';
  const calls = stubRpc(t, ({ method, params }) => method === 'eth_chainId' ? chainId : params[0] === 'finalized' ? finalized : numeric);
  const snap = await eth().fwSnapshot('eth');
  finalized = { ...HEAD, number: '0x110', timestamp: '0x2010', hash: hash(777) };
  assert.equal(await snap.verifyCanonical(), true);
  assert.deepEqual(calls.at(-1)?.params, ['0x101', false], 'recheck the pinned height, not just latest finality');
  numeric = { ...HEAD, hash: hash(778) };
  assert.equal(await snap.verifyCanonical(), false);
  numeric = { ...HEAD, number: '0x102' };
  assert.equal(await snap.verifyCanonical(), false);
  numeric = HEAD;
  finalized = { ...HEAD, number: '0x100' };
  assert.equal(await snap.verifyCanonical(), false);
  finalized = HEAD;
  chainId = '0x38';
  assert.equal(await snap.verifyCanonical(), false);
});

test('failover is allowed only before opening a chain-verified snapshot; provider error echoes remain private', async (t) => {
  const attempts: [string, string][] = [];
  const secret = 'not-a-real-credential';
  let correctChain = true;
  stubRpc(t, ({ method }, endpoint) => {
    attempts.push([endpoint, method]);
    if (method === 'eth_chainId') return endpoint === PRIMARY || !correctChain ? '0x38' : '0x1';
    if (method === 'eth_getBlockByNumber') return HEAD;
    return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: `denied ${endpoint}/v2/${secret}` } });
  });
  const client = new EvmRpcClient(() => [PRIMARY, SPARE, 'https://unused.invalid']);
  const snap = await client.fwSnapshot('eth');
  await assert.rejects(snap.supply(CA), (e: Error) => e.message.includes('-32001') && !e.message.includes(secret) && !e.message.includes('.invalid'));
  assert.deepEqual(attempts, [[PRIMARY, 'eth_chainId'], [SPARE, 'eth_chainId'], [SPARE, 'eth_getBlockByNumber'], [SPARE, 'eth_call']]);
  correctChain = false;
  assert.equal(await snap.verifyCanonical(), false);
  await assert.rejects(client.fwSnapshot('eth'), /chain ID mismatch/);
});

test('abort stops subsequent snapshot reads without sending requests or exposing the abort reason', async (t) => {
  const controller = new AbortController();
  const calls = stubRpc(t, ({ method }) => method === 'eth_chainId' ? '0x1' : HEAD);
  const snapshot = await eth().fwSnapshot('eth', controller.signal);
  controller.abort('sensitive diagnostic');
  const cancelled = (e: Error) => /aborted/.test(e.message) && !e.message.includes('sensitive');
  await assert.rejects(snapshot.code(OWNER), cancelled);
  await assert.rejects(eth().fwSnapshot('eth', controller.signal), cancelled);
  assert.equal(calls.length, 3);
});

// Non-strictly-increasing rollup timestamps: indices 3 and 4 both precede
// cutoff 104; indices 5–7 all equal it. Only block 4 can prove inactivity.
const CUT_TIMES = [100, 101, 102, 103, 103, 104, 104, 104, 105, 106];
function historicalBlock(i: number) {
  return {
    number: `0x${i.toString(16)}`, timestamp: `0x${CUT_TIMES[i].toString(16)}`, hash: hash(i),
    parentHash: i === 0 ? `0x${word(0)}` : hash(i - 1), transactions: [],
  };
}

test('cutoff lookup shares a bounded search and reads nonce at the LAST canonical block strictly before the cutoff', async (t) => {
  const calls = stubRpc(t, ({ method, params }) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getTransactionCount') return params[0] === OWNER ? '0x20000000000003' : '0x0';
    return historicalBlock(params[0] === 'finalized' ? 9 : Number(params[0]));
  });
  const snap = await eth().fwSnapshot('eth');
  assert.deepEqual(await Promise.all([snap.nonceBefore(OWNER, 104), snap.nonceBefore(OTHER, 104)]), [(1n << 53n) + 3n, 0n]);
  const headers = () => calls.filter(c => c.method === 'eth_getBlockByNumber' && c.params[0] !== 'finalized');
  const searched = headers().map(c => c.params[0]);
  assert.ok(searched.length <= 5 && searched.includes('0x4') && searched.includes('0x5'));
  await snap.nonceBefore(OWNER, 104);
  assert.equal(headers().length, searched.length, 'same cutoff does not rescan headers');
  const counts = () => calls.filter(c => c.method === 'eth_getTransactionCount');
  assert.deepEqual(counts().map(c => c.params), [OWNER, OTHER, OWNER].map(a => [a, { blockHash: hash(4), requireCanonical: true }]));
  assert.equal(await snap.nonceBefore(OTHER, 105), 0n);
  assert.deepEqual(counts().at(-1)?.params[1], { blockHash: hash(7), requireCanonical: true });
  assert.equal(await snap.nonceBefore(OWNER, 100), null, 'no predecessor before genesis');
  assert.equal(await snap.nonceBefore(OWNER, 99), null);
  assert.equal(await snap.nonceBefore(OWNER, 107), null, 'future cutoff cannot have a witnessed successor');
  assert.equal(counts().length, 4);
});

test('missing, mismatched, noncanonical or pruned historical state is unknown; quotas propagate', async (t) => {
  let mode = 'missing';
  const calls = stubRpc(t, ({ method, params }) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getTransactionCount') {
      if (mode === 'malformed') return '0x00';
      if (mode === 'quota') return Response.json({ id: 1, error: { code: 429, message: 'quota exhausted' } });
      return Response.json({ id: 1, error: { code: -32000, message: mode === 'fork' ? 'block is not canonical' : 'missing trie node' } });
    }
    const i = params[0] === 'finalized' ? 9 : Number(params[0]);
    if (mode === 'missing' && i === 4) return null;
    return mode === 'broken-link' && i === 5 ? { ...historicalBlock(i), parentHash: hash(44) } : historicalBlock(i);
  });
  for (mode of ['missing', 'broken-link']) {
    assert.equal(await (await eth().fwSnapshot('eth')).nonceBefore(OWNER, 104), null);
  }
  const counts = () => calls.filter(c => c.method === 'eth_getTransactionCount').length;
  assert.equal(counts(), 0, 'cannot consult an unproven state');
  for (mode of ['fork', 'pruned', 'malformed']) {
    const snap = await eth().fwSnapshot('eth');
    assert.equal(await snap.nonceBefore(OWNER, 104), null);
    const before = counts();
    assert.equal(await snap.nonceBefore(OTHER, 104), null);
    assert.equal(counts(), before + (mode === 'malformed' ? 1 : 0));
  }
  mode = 'quota';
  const snap = await eth().fwSnapshot('eth');
  await assert.rejects(snap.nonceBefore(OWNER, 104), /429/);
});

test('tag-only primary is rejected at open; finalized-hash reads use the capable fallback', async (t) => {
  const calls = stubRpc(t, ({ method }) => method === 'eth_chainId' ? '0x1' : method === 'eth_getBlockByNumber' ? HEAD : `0x${word(42)}`,
    endpoint => endpoint === PRIMARY ? Response.json({ id: 1, error: { code: -32602, message: 'only numeric tags supported' } }) : aggregate([]));
  const snap = await new EvmRpcClient(() => [PRIMARY, SPARE]).fwSnapshot('eth');
  assert.equal(await snap.supply(CA), 42n);
  assert.deepEqual(calls.map(c => [c.endpoint, c.method]), [
    [PRIMARY, 'eth_chainId'], [PRIMARY, 'eth_getBlockByNumber'], [PRIMARY, 'eth_call'],
    [SPARE, 'eth_chainId'], [SPARE, 'eth_getBlockByNumber'], [SPARE, 'eth_call'], [SPARE, 'eth_call'],
  ]);
  const probe = [{ to: MULTICALL3_ADDRESS, data: PROBE_DATA }, { blockHash: BLOCK_HASH, requireCanonical: true }];
  assert.deepEqual(calls[2].params, probe);
  assert.deepEqual(calls[5].params, probe);
});

test('BSC signed validator maintenance is excluded, not every signed zero-gas transaction', async (t) => {
  const to = `0x${'0'.repeat(36)}2002`;
  const txs = [to, OTHER].map((destination, i) => ({
    ...signed, type: '0x0', v: '0x93', chainId: '0x38', gasPrice: '0x0', to: destination, hash: hash(i), transactionIndex: `0x${i}`,
  }));
  const old = { number: signed.blockNumber, hash: OLD_HASH, timestamp: '0x1fff', miner: OWNER, transactions: txs.map(tx => tx.hash) };
  stubRpc(t, ({ method, params }) => {
    if (method === 'eth_chainId') return '0x38';
    if (method === 'eth_getBlockByNumber') return params[0] === 'finalized' ? HEAD : old;
    return txs.find(tx => tx.hash === params[0]);
  });
  const snap = await eth().fwSnapshot('bsc');
  assert.equal(await snap.verifySender(hash(0), OWNER), null);
  assert.deepEqual(await snap.verifySender(hash(1), OWNER), { timestampSec: 8191, nonce: (1n << 53n) + 1n });
});

test('a real sweep logs one complete JSON aggregate for physical requests, including fallback, not endpoints, wallets or bodies', async t => {
  open(':memory:');
  const saved = { evmFwMode: config.evmFwMode, evmFwAlchemyDailyCu: config.evmFwAlchemyDailyCu };
  t.after(() => Object.assign(config, saved));
  Object.assign(config, { evmFwMode: 'prefer', evmFwAlchemyDailyCu: null });
  const lines: string[] = [];
  t.mock.method(log, 'info', createLogger({ level: 'info', sink: line => lines.push(line) }).info);
  const secret = 'never-retain-fixture-credential', echo = 'private-upstream-echo';
  const paid = `https://eth-mainnet.g.alchemy.com/v2/${secret}`;
  const head = { ...HEAD, timestamp: `0x${(Math.floor(Date.now() / 1000) - 3).toString(16)}` };
  const calls = stubRpc(t, ({ method, params }, endpoint) => {
    if (endpoint === PRIMARY) return new Response(`${echo} ${secret}`, { status: 401 });
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') return head;
    if (method === 'eth_getCode') return '0x6000'; // contract balances have zero eligible fresh share
    if (method === 'eth_call') {
      const [call] = params;
      assert.ok(call && typeof call === 'object' && 'to' in call);
      return call.to === CA ? `0x${word(100)}` : aggregate([[1, word(70)], [1, word(30)]]);
    }
    assert.fail('unexpected method');
  });
  const rpc = new EvmRpcClient(() => [PRIMARY, paid]);
  insertTrackedCa({ address: CA, chain: 'eth', note: '' });
  await evmFwSweep('eth', { snapshot: rpc.fwSnapshot.bind(rpc), configured: () => true,
    holders: async function* () { yield { addresses: [OWNER, OTHER], state: 'end' }; }, age: async () => assert.fail('not an EOA') });
  assert.equal(getPreferredEvmFw(CA, 'eth', Date.now())?.pct, 0);
  const records = lines.filter(line => line.includes('[evm-fw] ')).map(line => JSON.parse(line.split('[evm-fw] ')[1]));
  assert.deepEqual(records.filter(e => e.event !== 'evm_fw_health').map(e => e.event), ['evm_fw_attempt', 'evm_fw_result']);
  const rows = records.at(-1).rpc;
  const wire = new Map<string, number>(), logged = new Map<string, number>();
  for (const call of calls) {
    const route = call.endpoint === PRIMARY ? 'configured_rpc/primary/http_401' : 'alchemy/fallback/ok';
    const key = `${route}/${call.method}`;
    wire.set(key, (wire.get(key) ?? 0) + 1);
  }
  assert.ok(wire.has('configured_rpc/primary/http_401/eth_chainId') && wire.has('alchemy/fallback/ok/eth_call'));
  assert.ok(rows.length < calls.length, 'duplicate methods must aggregate rather than generate one record per RPC');
  for (const row of rows) {
    const key = `${row.provider}/${row.route}/${row.status}/${row.method}`;
    assert.ok(!logged.has(key));
    assert.equal(row.count, row.sent);
    assert.ok(row.elapsedMs >= row.queueMs && row.queueMs >= 0 && row.maxMs >= 0);
    logged.set(key, row.sent);
  }
  assert.deepEqual(logged, wire);
  for (const value of [secret, echo, PRIMARY, paid, OWNER, OTHER, BLOCK_HASH]) assert.ok(!lines.join('\n').includes(value));
});

test('an Alchemy retry reserves CU before sending and an exhausted FW budget cannot be bypassed by failover', async t => {
  open(':memory:');
  const saved = config.evmFwAlchemyDailyCu;
  t.after(() => { config.evmFwAlchemyDailyCu = saved; });
  config.evmFwAlchemyDailyCu = 20; // one paid header; the failed attempt is not refunded
  const primary = 'https://eth-mainnet.g.alchemy.com/v2/budget-fixture';
  const calls = stubRpc(t, ({ method }) => method === 'eth_chainId' ? '0x1'
    : method === 'eth_getTransactionByHash' ? { from: OWNER } : new Response('opaque', { status: 503 }));
  const rpc = new EvmRpcClient(() => [primary, SPARE]);
  const stats = new FwRpcStats(Date.now() + 30_000);
  await assert.rejects(rpc.fwSnapshot('eth', undefined, stats), FwAlchemyBudgetExceeded);
  assert.deepEqual(calls.map(c => [c.endpoint, c.method]), [[primary, 'eth_chainId'], [primary, 'eth_getBlockByNumber']]);
  assert.deepEqual(stats.rows().map(r => [r.method, r.status, r.sent]), [
    ['eth_chainId', 'ok', 1], ['eth_getBlockByNumber', 'http_5xx', 1], ['eth_getBlockByNumber', 'budget', 0],
  ]);
  assert.equal(await rpc.transactionFrom(BLOCK_HASH, 'eth'), OWNER, 'an ordinary RPC call must not consume or honor the FW budget');
  assert.deepEqual(getDb().prepare('SELECT used_cu FROM evm_fw_alchemy_budget').all(), [{ used_cu: 20 }]);
});

test('retry wait and network time are accounted once per physical attempt; unknown methods share one safe label', t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const stats = new FwRpcStats(Date.now() + 30_000);
  const retry = stats.begin('path/secret-fixture', 'alchemy', 'primary');
  clock += 7; retry.dispatch();
  clock += 11; retry.http(503);
  clock += 13; retry.dispatch();
  clock += 17; retry.record('ok');
  const next = stats.begin('second-unbounded-method', 'alchemy', 'primary');
  clock += 5; next.dispatch();
  clock += 3; next.record('ok');
  assert.deepEqual(stats.rows(), [
    { method: 'other', provider: 'alchemy', route: 'primary', status: 'http_5xx', count: 1, sent: 1, elapsedMs: 18, queueMs: 7, maxMs: 18 },
    { method: 'other', provider: 'alchemy', route: 'primary', status: 'ok', count: 2, sent: 2, elapsedMs: 38, queueMs: 18, maxMs: 30 },
  ]);
});
