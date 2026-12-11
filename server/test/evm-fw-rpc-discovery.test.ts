import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EvmRpcClient } from '../src/providers/evm.js';
import { rpcAgeCandidate, rpcHolderCandidates, type TransferQuery } from '../src/providers/evm-fw-rpc-discovery.js';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const ca = addr(16), holder = addr(17), later = addr(18);
const hash = `0x${'ab'.repeat(32)}`;
const transfer = { category: 'erc20', blockNum: '0x9', rawContract: { address: ca }, from: ca, to: holder };
const signal = new AbortController().signal;

async function holders(snap: Parameters<typeof rpcHolderCandidates>[2]) {
  const pages = [];
  for await (const page of rpcHolderCandidates('eth', ca, snap, signal)) pages.push(page);
  return pages;
}

test('holder pages include middle transfers, keep the finalized block, and pass opaque keys through unchanged', async t => {
  const queries: Record<string, unknown>[] = [];
  const firstKey = 'opaque+1/==', secondKey = 'opaque:2?x';
  const responses = [
    { transfers: Array.from({ length: 1000 }, (_, i) => ({ ...transfer, uniqueId: `log:${i}` })), pageKey: firstKey },
    { transfers: [{ ...transfer, blockNum: '0xa', from: holder, to: later }], pageKey: secondKey },
    { transfers: [{ ...transfer, blockNum: '0x10', from: later, to: ca }] },
  ];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { method, params } = JSON.parse(String(init.body));
    let result: unknown;
    switch (method) {
      case 'eth_chainId': result = '0x1'; break;
      case 'eth_getBlockByNumber': result = { number: '0x10', timestamp: '0x20', hash }; break;
      case 'eth_call': result = `0x${'20'.padStart(64, '0')}${'0'.repeat(64)}`; break;
      case 'alchemy_getAssetTransfers': {
        queries.push(params[0]);
        result = responses[queries.length - 1];
        break;
      }
      default: throw new Error('Unexpected RPC');
    }
    return Response.json({ jsonrpc: '2.0', id: 1, result });
  });
  const snap = await new EvmRpcClient(() => ['https://rpc.invalid']).fwSnapshot('eth');
  assert.deepEqual(await holders(snap), [{ addresses: [ca, holder], state: 'more' },
    { addresses: [holder, later], state: 'more' }, { addresses: [later], state: 'end' }]);
  const query = { category: ['erc20'], contractAddresses: [ca], order: 'asc', maxCount: '0x3e8',
    excludeZeroValue: true, fromBlock: '0x0', toBlock: '0x10', withMetadata: false };
  assert.deepEqual(queries, [query, { ...query, pageKey: firstKey }, { ...query, pageKey: secondKey }]);
});

test('invalid or post-snapshot rows never become holder candidates; no transfers still permits checking self-held supply', async () => {
  const snap = (rows: unknown[]) => ({ blockNumber: 10, assetTransfers: async () => ({ transfers: rows }) });
  assert.deepEqual(await holders(snap([])), [{ addresses: [ca], state: 'end' }]);
  for (const row of [{ ...transfer, rawContract: { address: later } }, { ...transfer, blockNum: '0xb' }, { ...transfer, to: 'bad' }]) {
    await assert.rejects(holders(snap([row])), /invalid transfer index response/);
  }
});

test('a sparse page with a continuation is not exhaustion; a missing final key is', async () => {
  const pages = [ { transfers: [], pageKey: 'continue' }, { transfers: [transfer] } ];
  assert.deepEqual(await holders({ blockNumber: 10, assetTransfers: async () => pages.shift() }),
    [{ addresses: [ca], state: 'more' }, { addresses: [holder], state: 'end' }]);
});

test('cursor cycles and replayed events under different keys cannot claim complete discovery', async () => {
  const event = (uniqueId: string) => ({ ...transfer, uniqueId });
  for (const replay of [true, false]) {
    const pages = [{ transfers: [event('a'), event('b')], pageKey: 'first' },
      { transfers: [event('c')], pageKey: 'second' },
      replay ? { transfers: [event('b'), event('a')] } : { transfers: [event('d')], pageKey: 'first' }];
    const result = await holders({ blockNumber: 10, assetTransfers: async () => pages.shift() });
    assert.deepEqual(result.map(p => p.state), ['more', 'more', 'invalid']);
  }
});

test('backwards transfer blocks invalidate pagination even under fresh keys', async () => {
  const pages = [{ transfers: [transfer], pageKey: 'second' }, { transfers: [{ ...transfer, blockNum: '0x8' }] }];
  const result = await holders({ blockNumber: 10, assetTransfers: async () => pages.shift() });
  assert.deepEqual(result.map(p => p.state), ['more', 'invalid']);
});

test('malformed keys fail without echoing provider data; an abort between pages spends no further RPC quota', async () => {
  for (const pageKey of ['', '  ', 0, { secret: 'private' }]) {
    await assert.rejects(holders({ blockNumber: 10, assetTransfers: async () => ({ transfers: [transfer], pageKey }) }),
      { message: 'EVM FW: invalid transfer index response' });
  }
  let calls = 0;
  const stop = new AbortController();
  const snap = { blockNumber: 10, assetTransfers: async () => { calls++; return { transfers: [transfer], pageKey: 'next' }; } };
  const stream = rpcHolderCandidates('base', ca, snap, stop.signal);
  assert.deepEqual((await stream.next()).value, { addresses: [ca, holder], state: 'more' });
  stop.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });
  await assert.rejects(rpcHolderCandidates('base', ca, snap, stop.signal).next(), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('oldest indexed external transfer is only a hint; no result, wrong sender and unavailable index stay distinct', async () => {
  let rows: unknown[] = [];
  const snap = { blockNumber: 16, assetTransfers: async (query: TransferQuery) => {
    assert.deepEqual(query, { category: ['external'], fromAddress: holder, order: 'asc', maxCount: '0x1', excludeZeroValue: false });
    return { transfers: rows };
  } };
  const age = () => rpcAgeCandidate('robinhood', holder, snap, 100, signal);
  assert.equal(await age(), null);
  rows = [{ category: 'external', blockNum: '0x1', from: holder, hash }];
  assert.deepEqual(await age(), { hash, exact: false });
  rows = [{ category: 'external', blockNum: '0x1', from: later, hash }];
  await assert.rejects(age(), /invalid transfer index response/);
  await assert.rejects(rpcAgeCandidate('robinhood', holder, { blockNumber: 16 }, 100, signal), /unavailable/);
});
