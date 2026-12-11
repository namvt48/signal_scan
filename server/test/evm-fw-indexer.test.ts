import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { evmFwAgeCandidate, evmFwHolders, evmFwIndexerConfigured } from '../src/providers/evm-fw-indexer.js';
import { HttpError } from '../src/ratelimit/types.js';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const WALLET = addr(0xabcd), OTHER = addr(0xdef), CA = addr(0xcafe);
const HEAD = 100, CUTOFF = 1000;
const signal = new AbortController().signal;
const chainbaseKey = 'fixture-chainbase', blockscoutKey = 'fixture-blockscout';

interface Hit { url: URL; headers: Headers; redirect?: RequestRedirect; signal?: AbortSignal | null }
let clockOrigin = Math.floor(Date.now() / 1000) * 1000;

/** No real credentials, network, or one-second sleeps. An independent clock epoch
 * per test keeps the production process-wide rate gates intact, not reset for tests. */
function fixture(t: TestContext, respond: (n: number, hit: Hit) => Response, tick = 1000) {
  const oldCB = process.env.CHAINBASE_API_KEY, oldBS = process.env.BLOCKSCOUT_API_KEY;
  process.env.CHAINBASE_API_KEY = chainbaseKey;
  process.env.BLOCKSCOUT_API_KEY = blockscoutKey;
  t.after(() => {
    if (oldCB === undefined) delete process.env.CHAINBASE_API_KEY; else process.env.CHAINBASE_API_KEY = oldCB;
    if (oldBS === undefined) delete process.env.BLOCKSCOUT_API_KEY; else process.env.BLOCKSCOUT_API_KEY = oldBS;
  });
  clockOrigin += 86_400_000;
  let now = clockOrigin;
  t.mock.method(Date, 'now', () => now);
  const hits: Hit[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init?: RequestInit) => {
    const hit = { url: new URL(String(input)), headers: new Headers(init?.headers), redirect: init?.redirect, signal: init?.signal };
    hits.push(hit);
    now += tick;
    return respond(hits.length, hit);
  });
  return { hits, advance: (ms: number) => { now += ms; } };
}

function cbPage(data: unknown[], next: unknown = null, count?: number): Response {
  return Response.json({ code: 0, message: 'ok', data, next_page: next, count });
}

function cbTx(id: number, overrides: Record<string, unknown> = {}) {
  return { transaction_hash: hash(id), from_address: WALLET, block_number: id, transaction_index: 0,
    block_timestamp: new Date(CUTOFF * 1000).toISOString(), nonce: id, ...overrides };
}

function bsTx(id: number, overrides: Record<string, unknown> = {}) {
  return { hash: hash(id), from: WALLET, blockNumber: String(id), transactionIndex: '0', timeStamp: String(CUTOFF), nonce: String(id), ...overrides };
}

async function holders(chain: Parameters<typeof evmFwHolders>[0], ca = CA, request = signal) {
  const pages = [];
  for await (const page of evmFwHolders(chain, ca, request)) pages.push(page);
  return pages;
}

function age(chain: 'eth' | 'base' | 'bsc' | 'robinhood') {
  return evmFwAgeCandidate(chain, WALLET, HEAD, CUTOFF, signal);
}

function assertStatus(status: number) {
  return (e: unknown) => e instanceof HttpError && e.status === status && e.header === null &&
    ![chainbaseKey, blockscoutKey, 'http://', 'https://'].some(s => e.message.includes(s));
}

test('Chainbase holder discovery uses ranked pages and the canonical IDs for all three networks', async t => {
  const { hits } = fixture(t, (_n, { url }) => url.searchParams.get('page') === '1'
    ? cbPage([{ wallet_address: WALLET.toUpperCase().replace('0X', '0x') }], 2, 2)
    : cbPage([{ wallet_address: OTHER }], 0, 2));
  for (const [chain, id] of [['eth', '1'], ['base', '8453'], ['bsc', '56']] as const) {
    assert.deepEqual(await holders(chain), [{ addresses: [WALLET], state: 'more' }, { addresses: [OTHER], state: 'end' }]);
    for (const [i, hit] of hits.slice(-2).entries()) {
      assert.equal(hit.url.origin + hit.url.pathname, 'https://api.chainbase.online/v1/token/top-holders');
      assert.deepEqual(Object.fromEntries(hit.url.searchParams), { chain_id: id, contract_address: CA, page: String(i + 1), limit: '100' });
      assert.equal(hit.headers.get('x-api-key'), chainbaseKey);
      assert.equal(hit.headers.has('authorization'), false);
      assert.ok(!hit.url.href.includes(chainbaseKey));
      assert.equal(hit.redirect, 'error');
      assert.ok(hit.signal);
    }
  }
  assert.equal(hits.length, 6);
});

test('Chainbase streams every ranked holder past five full pages without cutting off at a latest-index quantity', async t => {
  const { hits } = fixture(t, n => cbPage(Array.from({ length: n === 6 ? 1 : 100 }, (_, i) => ({
    wallet_address: addr((n - 1) * 100 + i), amount: '1',
  })), n === 6 ? 0 : n + 1, 501));
  const pages = await holders('eth');
  assert.deepEqual(pages.map(p => p.state), ['more', 'more', 'more', 'more', 'more', 'end']);
  assert.deepEqual(pages.flatMap(p => p.addresses), Array.from({ length: 501 }, (_, i) => addr(i)));
  assert.equal(hits.length, 6);
});

test('a short ranked page without pagination metadata probes the next offset rather than declaring exhaustion', async t => {
  const { hits } = fixture(t, n => Response.json({ code: 0, data: n < 3 ? [{ wallet_address: n === 1 ? WALLET : OTHER }] : [] }));
  assert.deepEqual(await holders('base'), [{ addresses: [WALLET], state: 'more' }, { addresses: [OTHER], state: 'more' },
    { addresses: [], state: 'end' }]);
  assert.deepEqual(hits.map(hit => hit.url.searchParams.get('page')), ['1', '2', '3']);
});

test('stopping after the first page does not spend quota on any subsequent ranked page', async t => {
  const { hits } = fixture(t, () => cbPage([{ wallet_address: WALLET }], 2, 2));
  for await (const page of evmFwHolders('eth', CA, signal)) {
    assert.deepEqual(page, { addresses: [WALLET], state: 'more' });
    break;
  }
  assert.equal(hits.length, 1);
});

test('duplicates, skipped or nonadvancing offsets, and contradictory counts invalidate ranked discovery', async t => {
  const { hits } = fixture(t, n => [
    cbPage([{ wallet_address: WALLET }, { wallet_address: WALLET }], null, 2),
    cbPage([{ wallet_address: WALLET }], 41, 200),
    cbPage([{ wallet_address: WALLET }], 0, 2),
    cbPage([{ wallet_address: WALLET }], 1, 2),
  ][n - 1]);
  for (let run = 0; run < 4; run++) {
    assert.deepEqual(await holders('base'), [{ addresses: [WALLET], state: 'invalid' }]);
  }
  assert.equal(hits.length, 4);
});

test('Robinhood uses its native ranked holder cursor, never a provider-supplied URL or credential query', async t => {
  const cursor = { address_hash: WALLET, value: '8000000000000000000000', items_count: 1 };
  const { hits } = fixture(t, n => Response.json(n === 1
    ? { items: [{ address: { hash: WALLET }, value: cursor.value }], next_page_params: cursor }
    : { items: [{ address: { hash: OTHER }, value: '5' }], next_page_params: null }));
  assert.deepEqual(await holders('robinhood'), [{ addresses: [WALLET], state: 'more' }, { addresses: [OTHER], state: 'end' }]);
  assert.equal(hits.length, 2);
  for (const hit of hits) {
    assert.equal(hit.url.origin + hit.url.pathname, `https://api.blockscout.com/4663/api/v2/tokens/${CA}/holders`);
    assert.equal(hit.headers.get('authorization'), `Bearer ${blockscoutKey}`);
    assert.equal(hit.headers.has('x-api-key'), false);
    assert.ok(!hit.url.href.includes(blockscoutKey));
    assert.equal(hit.redirect, 'error');
  }
  assert.equal(hits[0].url.search, '');
  assert.deepEqual(Object.fromEntries(hits[1].url.searchParams), { address_hash: WALLET, items_count: '1', value: cursor.value });
});

test('bad or missing Blockscout cursors cannot silently end discovery or alter subsequent requests', async t => {
  const { hits } = fixture(t, n => Response.json({ items: [{ address: { hash: WALLET }, value: '19' }], next_page_params: [
    undefined, { address_hash: OTHER, value: '19' }, { address_hash: WALLET, value: '18' },
    { address_hash: WALLET, value: '19', apikey: 'not-a-cursor-field' }, { address_hash: WALLET, value: '19', items_count: 99 },
  ][n - 1] }));
  for (let run = 0; run < 5; run++) {
    assert.deepEqual(await holders('robinhood'), [{ addresses: [WALLET], state: 'invalid' }]);
  }
  assert.equal(hits.length, 5);
});

test('unordered Chainbase history excludes inbound dust and picks the earliest mined position only after exhaustion', async t => {
  const old = new Date((CUTOFF - 1) * 1000).toISOString();
  const { hits } = fixture(t, n => n === 1 ? cbPage([
    cbTx(9), cbTx(3, { from_address: OTHER, block_timestamp: old }), cbTx(5, { transaction_index: 2 }),
  ], 2, 4) : cbPage([cbTx(4, { block_number: 5, transaction_index: 1, nonce: 0 })], 0, 4));
  assert.deepEqual(await age('eth'), { hash: hash(4), exact: true });
  assert.equal(hits.length, 2);
  for (const [i, hit] of hits.entries()) {
    assert.equal(hit.url.origin + hit.url.pathname, 'https://api.chainbase.online/v1/account/txs');
    assert.deepEqual(Object.fromEntries(hit.url.searchParams), { address: WALLET, chain_id: '1', page: String(i + 1), limit: '100', from_block: '0', to_block: String(HEAD) });
  }
});

test('a pre-cutoff witness can stop a scan; indexer nonce zero before exhaustion is only a hint for RPC', async t => {
  const { hits } = fixture(t, n => cbPage([n === 1 ? cbTx(9, { block_timestamp: new Date((CUTOFF - 1) * 1000).toISOString() })
    : cbTx(8, { nonce: 0, status: 0 })], 2, 1000));
  assert.deepEqual(await age('base'), { hash: hash(9), exact: false });
  assert.deepEqual(await age('base'), { hash: hash(8), exact: false }); // even reverted normal txs consume an EOA nonce
  assert.equal(hits.length, 2);
});

test('bounded history never presents the oldest *seen* recent row as exact', async t => {
  const { hits } = fixture(t, n => cbPage([cbTx(15 - n)], n + 1, 6));
  assert.deepEqual(await age('bsc'), { hash: hash(10), exact: false });
  assert.equal(hits.length, 5);
});

test('a null result is absent evidence, not fresh: empty pages and inbound-only history', async t => {
  const { hits } = fixture(t, n => n === 1 ? cbPage([], null, 0) : n === 2 ? cbPage([cbTx(9, { from_address: OTHER })], null, 1)
    : Response.json({ status: '0', message: 'No transactions found', result: [] }));
  assert.equal(await age('base'), null);
  assert.equal(await age('bsc'), null);
  assert.equal(await age('robinhood'), null);
  assert.equal(hits.length, 3);
});

test('broken Chainbase pagination, repeated history, unmined positions and malformed fields are not evidence', async t => {
  const { hits } = fixture(t, n => [cbPage([cbTx(1)], 1, 2), cbPage([cbTx(1)], 2, 2), cbPage([cbTx(1)], null, 2),
    cbPage([cbTx(1, { block_number: HEAD + 1 })]), cbPage([cbTx(1, { transaction_hash: 'bogus' })]),
    cbPage([cbTx(1, { block_timestamp: 'tomorrow' })]), cbPage([cbTx(1, { nonce: null })]),
  ][n - 1]);
  for (let run = 0; run < 6; run++) await assert.rejects(() => age('eth'), /invalid/);
  assert.equal(hits.length, 7);
});

test('Blockscout asks for sorted normal outbound transactions through the pinned block, not internal calls or transfers', async t => {
  const { hits } = fixture(t, () => Response.json({ status: '1', message: 'OK', result: [bsTx(4, { nonce: '0' }), bsTx(5)] }));
  assert.deepEqual(await age('robinhood'), { hash: hash(4), exact: true });
  assert.equal(hits.length, 1);
  const [hit] = hits;
  assert.equal(hit.url.origin + hit.url.pathname, 'https://api.blockscout.com/v2/api');
  assert.deepEqual(Object.fromEntries(hit.url.searchParams), { chain_id: '4663', module: 'account', action: 'txlist',
    address: WALLET, filterby: 'from', startblock: '0', endblock: String(HEAD), page: '1', offset: '2', sort: 'asc' });
  assert.equal(hit.headers.get('authorization'), `Bearer ${blockscoutKey}`);
});

test('ignored Blockscout direction or ordering, and bad numbers, do not turn arbitrary txs into first txs', async t => {
  fixture(t, n => Response.json({ status: '1', result: [
    [bsTx(1, { from: OTHER })], [bsTx(2), bsTx(1)], [bsTx(1, { timeStamp: '1e9' })],
    [bsTx(1, { blockNumber: '999999999999999999999' })],
  ][n - 1] }));
  for (let run = 0; run < 4; run++) await assert.rejects(() => age('robinhood'), /invalid/);
});

test('abortable rate gates are shared by chain and endpoint, not shared across vendors', async t => {
  const { hits, advance } = fixture(t, (_n, hit) => hit.url.hostname === 'api.chainbase.online' ? cbPage([], null, 0)
    : Response.json({ items: [], next_page_params: null }), 0);
  await holders('eth');
  await holders('robinhood'); // separate pool: immediately admitted
  advance(199);
  const tooSoon = (chain: 'robinhood' | 'base') => {
    const stop = new AbortController();
    const p = evmFwAgeCandidate(chain, WALLET, HEAD, CUTOFF, stop.signal);
    stop.abort(new Error('secret abort reason'));
    return assert.rejects(p, e => e instanceof Error && e.message.includes('aborted') && !e.message.includes('secret'));
  };
  await tooSoon('robinhood');
  advance(1);
  await holders('robinhood');
  advance(799);
  await tooSoon('base'); // 999 ms since the Ethereum request
  advance(1);
  await age('bsc');
  assert.equal(hits.length, 4);
});

for (const format of ['seconds', 'HTTP-date'] as const) {
  test(`429 Retry-After (${format}) blocks all Chainbase networks without sleeping and leaves Robinhood operational`, async t => {
    const { hits, advance } = fixture(t, (n, hit) => {
      if (n === 1) return new Response('sensitive upstream body', { status: 429, headers: { 'Retry-After':
        format === 'seconds' ? '6' : new Date(Date.now() + 6000).toUTCString() } });
      return hit.url.hostname === 'api.chainbase.online' ? cbPage([], null, 0) : Response.json({ items: [], next_page_params: null });
    }, 0);
    await assert.rejects(() => age('eth'), assertStatus(429));
    await assert.rejects(() => holders('base'), assertStatus(429));
    await holders('robinhood');
    advance(5999);
    await assert.rejects(() => age('bsc'), assertStatus(429));
    assert.equal(hits.length, 2);
    advance(1);
    assert.equal(await age('bsc'), null);
    assert.equal(hits.length, 3);
  });
}

test('credentials are required only for their vendor and missing keys never make a request', async t => {
  const { hits } = fixture(t, () => { throw new Error('unexpected request'); });
  delete process.env.CHAINBASE_API_KEY;
  for (const chain of ['eth', 'base', 'bsc'] as const) {
    assert.equal(evmFwIndexerConfigured(chain), false);
    await assert.rejects(() => age(chain), assertStatus(401));
  }
  assert.equal(evmFwIndexerConfigured('robinhood'), true);
  process.env.BLOCKSCOUT_API_KEY = '  ';
  assert.equal(evmFwIndexerConfigured('robinhood'), false);
  await assert.rejects(() => holders('robinhood'), assertStatus(401));
  assert.equal(hits.length, 0);
});

test('transport, HTTP-200 permission errors and invalid JSON cannot leak response content or keys', async t => {
  const { hits } = fixture(t, n => {
    const sensitive = `https://upstream.invalid/?key=${blockscoutKey}`;
    if (n === 1) throw new Error(sensitive);
    if (n === 2) return new Response(sensitive);
    if (n === 3) return Response.json({ status: '0', message: 'NOTOK', result: `Invalid API Key: ${sensitive}` });
    return new Response(sensitive, { status: 403 });
  });
  for (let n = 0; n < 2; n++) {
    await assert.rejects(() => age('robinhood'), e => e instanceof Error && !e.message.includes(blockscoutKey) && !e.message.includes('http'));
  }
  await assert.rejects(() => age('robinhood'), assertStatus(403));
  await assert.rejects(() => age('robinhood'), assertStatus(403));
  assert.equal(hits.length, 4);
});

test('invalid inputs and an already-aborted scan never reach the network; malformed holder results fail closed', async t => {
  const { hits } = fixture(t, n => n === 1 ? cbPage([{ wallet_address: 'not-an-address' }]) : cbPage(Array(101).fill({ wallet_address: WALLET })));
  await assert.rejects(() => holders('eth', '../evil'), /invalid/);
  await assert.rejects(() => evmFwAgeCandidate('base', WALLET, NaN, CUTOFF, signal), /invalid/);
  await assert.rejects(() => evmFwAgeCandidate('base', WALLET, HEAD, -1, signal), /invalid/);
  await assert.rejects(() => holders('base', CA, AbortSignal.abort('private')), /request aborted/);
  assert.equal(hits.length, 0);
  await assert.rejects(() => holders('eth'), /invalid address/);
  await assert.rejects(() => holders('bsc'), /invalid Chainbase page/);
});

test('losing transactions from the advertised pinned total is not valid exhaustion', async t => {
  fixture(t, n => n === 1 ? cbPage([cbTx(9)], 2, 30) : cbPage([cbTx(3)], null, 2));
  await assert.rejects(() => age('eth'), /invalid Chainbase history pagination/);
});

test('ranked Chainbase replay or a changed total stops pagination, even with a new offset or a terminal page', async t => {
  const { hits } = fixture(t, n => [cbPage([{ wallet_address: WALLET }], 2, 3), cbPage([{ wallet_address: WALLET }], 3, 3),
    cbPage([{ wallet_address: WALLET }], 2, 3), cbPage([{ wallet_address: OTHER }], null, 2)][n - 1]);
  const first = { addresses: [WALLET], state: 'more' };
  assert.deepEqual(await holders('bsc'), [first, { addresses: [], state: 'invalid' }]);
  assert.deepEqual(await holders('bsc'), [first, { addresses: [OTHER], state: 'invalid' }]);
  assert.equal(hits.length, 4);
});

test('Blockscout follows native cursors past 250 holders through explicit exhaustion', async t => {
  const { hits } = fixture(t, n => {
    const items = Array.from({ length: 50 }, (_, i) => ({ address: { hash: addr((n - 1) * 50 + i) }, value: String(1000 - n * 50 - i) }));
    const last = items[items.length - 1];
    return Response.json({ items, next_page_params: n === 6 ? null : { address_hash: last.address.hash, value: last.value, items_count: n * 50 } });
  });
  const pages = await holders('robinhood');
  assert.deepEqual(pages.map(p => p.state), ['more', 'more', 'more', 'more', 'more', 'end']);
  assert.deepEqual(pages.flatMap(p => p.addresses), Array.from({ length: 300 }, (_, i) => addr(i)));
  assert.equal(hits.length, 6);
});

test('Blockscout rejects a replayed holder or a backwards cursor even when items_count advances', async t => {
  const { hits } = fixture(t, n => {
    const wallet = n === 4 ? OTHER : WALLET, value = n === 4 ? '20' : '10';
    return Response.json({ items: [{ address: { hash: wallet }, value }],
      next_page_params: { address_hash: wallet, value, items_count: n % 2 ? 1 : 2 } });
  });
  const first = { addresses: [WALLET], state: 'more' };
  assert.deepEqual(await holders('robinhood'), [first, { addresses: [], state: 'invalid' }]);
  assert.deepEqual(await holders('robinhood'), [first, { addresses: [OTHER], state: 'invalid' }]);
  assert.equal(hits.length, 4);
});
