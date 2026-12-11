import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { inspect } from 'node:util';
import {
  isCreditExhausted,
  parseAssetInfo,
  parseAssetSymbol,
  parseRpcEndpoints,
  parseTokenAccounts,
  SPL_TOKEN_PROGRAM_ID,
  SolanaRpcClient,
  TOKEN_2022_PROGRAM_ID,
} from '../src/providers/solana.js';
import { config } from '../src/config.js';
import { providerRequestCache } from '../src/providers/request-cache.js';
import { clearRpcUsage, snapshotRpcUsage } from '../src/providers/rpc-usage.js';
import { log } from '../src/log.js';
import { limiters } from '../src/ratelimit/index.js';
import { LimiterRegistry } from '../src/ratelimit/registry.js';
import { buildSpecs } from '../src/ratelimit/spec.js';

beforeEach(() => providerRequestCache.clear());

function account(mint: string, tokenAmount: Record<string, unknown>): unknown {
  return { account: { data: { parsed: { info: { mint, tokenAmount } } } } };
}

function value(accounts: unknown[]): unknown {
  return { jsonrpc: '2.0', id: 1, result: { value: accounts } };
}

test('parseRpcEndpoints: comma/whitespace separated list, empties dropped', () => {
  assert.deepEqual(parseRpcEndpoints('https://a , https://b\nhttps://c'), ['https://a', 'https://b', 'https://c']);
  assert.deepEqual(parseRpcEndpoints('  '), []);
});

test('parseTokenAccounts: uiAmountString primary, uiAmount null ignored, decimals fallback, same mint summed', () => {
  const m = parseTokenAccounts(
    value([
      account('mintA', { uiAmountString: '12.5', amount: '12500000', decimals: 6 }),
      // uiAmount is null on these payloads — must never be read
      account('mintA', { uiAmount: null, uiAmountString: '7.5', amount: '7500000', decimals: 6 }),
      account('mintB', { uiAmount: null, amount: '3000000', decimals: 6 }), // no uiAmountString → 3
      account('mintZero', { uiAmountString: '0', amount: '0', decimals: 0 }), // dropped
      { account: { data: { parsed: { info: { tokenAmount: { uiAmountString: '1' } } } } } }, // no mint → dropped
      { account: { data: { parsed: {} } } }, // junk → dropped
    ]),
  );
  assert.equal(m.size, 2);
  assert.equal(m.get('mintA'), 20); // 12.5 + 7.5 (SUM, not [0])
  assert.equal(m.get('mintB'), 3);
  assert.equal(m.has('mintZero'), false);
  assert.equal(m.has(undefined as unknown as string), false);
});

test('parseTokenAccounts: malformed body throws instead of returning an empty (wallet-hiding) result', () => {
  for (const bad of [null, {}, { result: null }, { result: {} }, { result: { value: 'nope' } }, { error: { code: -32602 } }]) {
    assert.throws(() => parseTokenAccounts(bad), /malformed/);
  }
});

test('parseTokenAccounts: a non-empty list with no parsed info throws (never a silent empty result)', () => {
  // Node returns raw base64 `data` (no `parsed`) for accounts its parser cannot
  // handle; an empty Map here would make the caller DELETE the wallet's holdings.
  assert.throws(
    () =>
      parseTokenAccounts({
        jsonrpc: '2.0',
        id: 1,
        result: { value: [{ account: { data: ['BASE64', 'base64'] } }, { account: { data: ['BASE64', 'base64'] } }] },
      }),
    /no parsed token info/,
  );
});
test('parseTokenAccounts: a mixed parsed/raw token account list must fail closed', () => {
  assert.throws(
    () => parseTokenAccounts(value([
      account('mintA', { uiAmountString: '5', amount: '5', decimals: 0 }),
      { account: { data: ['BASE64', 'base64'] } },
    ])),
    /raw token account data/,
  );
});


test('parseTokenAccounts: an empty value array is a legitimate empty result (no throw)', () => {
  const m = parseTokenAccounts({ jsonrpc: '2.0', id: 1, result: { value: [] } });
  assert.equal(m.size, 0);
});
test('SolanaRpcClient registers idle endpoint identities without exposing URLs', () => {
  clearRpcUsage();
  try {
    const endpoints = [
      'https://rpc-a.example/?api-key=SECRET_A',
      'https://rpc-b.example/?api-key=SECRET_B',
    ];
    new SolanaRpcClient(endpoints, 30_000, 'application');
    new SolanaRpcClient(endpoints, 30_000, 'fomo');
    const usage = snapshotRpcUsage();
    assert.equal(usage.length, 4);
    assert.deepEqual(
      usage.map((item) => [item.source, item.endpointIndex, item.requests]),
      [
        ['application', 0, 0],
        ['application', 1, 0],
        ['fomo', 0, 0],
        ['fomo', 1, 0],
      ],
    );
    assert.ok(usage.every((item) => /^[a-f0-9]{64}$/.test(item.endpointId ?? '')));
    assert.equal(JSON.stringify(usage).includes('SECRET_'), false);
    assert.equal(JSON.stringify(usage).includes('rpc-a.example'), false);
  } finally {
    clearRpcUsage();
  }
});


test('SolanaRpcClient: sends both programIds, falls back to the next endpoint, counts one request per call', async () => {
  const origFetch = globalThis.fetch;
  const hits: { url: string; body: { params: unknown[] } }[] = [];
  try {
    globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body)) as { params: unknown[] };
      hits.push({ url: String(url), body });
      if (String(url).includes('dead')) return new Response('nope', { status: 503 });
      return new Response(JSON.stringify(value([account('mintA', { uiAmountString: '5', amount: '5', decimals: 0 })])) as string, { status: 200 });
    }) as typeof fetch;

    const client = new SolanaRpcClient(['https://dead.example', 'https://live.example']);
    const m = await client.getTokenAccountsByOwner('WALLET', TOKEN_2022_PROGRAM_ID);
    assert.equal(m.get('mintA'), 5);
    // 2 requests for ONE logical call: the dead endpoint then the live one.
    assert.equal(hits.length, 2);
    assert.equal(hits[0]?.url, 'https://dead.example');
    assert.equal(hits[1]?.url, 'https://live.example');
    assert.equal(hits[1]?.body.params[0], 'WALLET');
    assert.deepEqual(hits[1]?.body.params[1], { programId: TOKEN_2022_PROGRAM_ID });
    assert.deepEqual(hits[1]?.body.params[2], { encoding: 'jsonParsed' });
    assert.notEqual(SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SolanaRpcClient: JSON-RPC error and every-endpoint failure throw (no silent empty result)', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: -32602, message: 'blocked' } }), { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(
      new SolanaRpcClient(['https://rpc.example']).getTokenAccountsByOwner('J6TDXvarvpBdPXTaTU8eJbtso1PUCYKGkVtMKUUY8iEa', SPL_TOKEN_PROGRAM_ID),
      /solana rpc getTokenAccountsByOwner failed \(J6TDXv\)/,
    );
    // the error names the truncated wallet only — never the endpoint (may carry a token)
    await assert.rejects(
      new SolanaRpcClient(['https://rpc.example']).getTokenAccountsByOwner('WALLETABC', SPL_TOKEN_PROGRAM_ID),
      (e: Error) => !e.message.includes('rpc.example'),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SolanaRpcClient: getTokenAccountsByOwner sends {mint} for ONE pair and {programId} for a whole-program scan', async () => {
  const origFetch = globalThis.fetch;
  const filters: unknown[] = [];
  try {
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body)) as { params: [string, unknown] };
      filters.push(body.params[1]);
      return new Response(JSON.stringify(value([account('mintA', { uiAmountString: '5', amount: '5', decimals: 0 })])), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new SolanaRpcClient(['https://rpc.example']);
    await client.getTokenAccountsByOwner('WALLET', { mint: 'MINT1' });
    await client.getTokenAccountsByOwner('WALLET', SPL_TOKEN_PROGRAM_ID);
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.deepEqual(filters, [{ mint: 'MINT1' }, { programId: SPL_TOKEN_PROGRAM_ID }]);
});

test('SolanaRpcClient: a syntactically invalid endpoint never leaks the URL/token into the rejection', async () => {
  // Node's fetch throws `TypeError: Failed to parse URL from <raw url>` for this
  // input, so the raw error string would echo the token-bearing endpoint.
  await assert.rejects(
    new SolanaRpcClient(['not-a-url-with-SECRETTOKEN123']).getTokenAccountsByOwner('WALLETABC', SPL_TOKEN_PROGRAM_ID),
    (e: Error) => !e.message.includes('SECRETTOKEN123') && !e.message.includes('not-a-url'),
  );
});

test('parseAssetSymbol: reads result.content.metadata.symbol, trimmed; empty/absent/non-string → undefined', () => {
  const body = (symbol: unknown) => ({ jsonrpc: '2.0', id: 1, result: { content: { metadata: { symbol } } } });
  assert.equal(parseAssetSymbol(body('BONK')), 'BONK');
  assert.equal(parseAssetSymbol(body('  BONK ')), 'BONK');
  for (const bad of [undefined, null, '', '   ', 42, {}]) assert.equal(parseAssetSymbol(body(bad)), undefined, String(bad));
  for (const bad of [null, {}, { result: null }, { result: { content: {} } }, { error: { code: -32601 } }]) {
    assert.equal(parseAssetSymbol(bad), undefined);
  }
});

test('parseAssetInfo: DAS raw supply → UI units (÷10^decimals); non-positive/absent omitted, never 0', () => {
  const body = (tokenInfo: unknown) => ({
    jsonrpc: '2.0',
    id: 1,
    result: { content: { metadata: { symbol: 'TIT' } }, token_info: tokenInfo },
  });
  const real = parseAssetInfo(body({ supply: '972680569746476', decimals: 6, price_info: { price_per_token: 0.000016726446 } }));
  assert.equal(real.symbol, 'TIT');
  assert.ok(Math.abs((real.supply ?? 0) - 972680569.746476) < 1e-6, String(real.supply));
  assert.equal(real.price, 0.000016726446);
  assert.equal(parseAssetInfo(body({ supply: 1500000, decimals: 6 })).supply, 1.5);
  assert.equal(parseAssetInfo(body({ supply: 7, decimals: 0 })).supply, 7);
  assert.deepEqual(parseAssetInfo(body(undefined)), { symbol: 'TIT' });
  assert.deepEqual(parseAssetInfo(body({ supply: 0, decimals: 6, price_info: { price_per_token: 0 } })), { symbol: 'TIT' });
  assert.deepEqual(parseAssetInfo(body({ supply: 'nope', decimals: 6 })), { symbol: 'TIT' });
  assert.deepEqual(parseAssetInfo(body({ supply: 100, decimals: 99 })), { symbol: 'TIT' });
  for (const bad of [null, {}, { result: null }, { error: { code: -32601 } }]) assert.deepEqual(parseAssetInfo(bad), {});
});

test('getAssetInfo: sends getAsset{id}, falls through a dead endpoint, returns symbol+supply+price', async () => {
  const origFetch = globalThis.fetch;
  const hits: { url: string; body: { method: string; params: unknown } }[] = [];
  try {
    globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown };
      hits.push({ url: String(url), body });
      if (String(url).includes('dead')) return new Response('nope', { status: 503 });
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: { metadata: { symbol: 'PUMP' } },
            token_info: { supply: 1000000, decimals: 6, price_info: { price_per_token: 0.25 } },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    assert.deepEqual(await new SolanaRpcClient(['https://dead.example', 'https://live.example']).getAssetInfo('MintX'), {
      symbol: 'PUMP',
      supply: 1,
      price: 0.25,
    });
    assert.equal(hits.length, 2);
    assert.equal(hits[1]?.body.method, 'getAsset');
    assert.deepEqual(hits[1]?.body.params, { id: 'MintX' });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('getAssetInfo: non-DAS endpoint / every-endpoint failure resolves {} instead of throwing', async () => {
  // Bare public mainnet answers -32601; must resolve {}, NOT reject.
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: -32601, message: 'Method not found' } }), {
        status: 200,
      })) as unknown as typeof fetch;
    assert.deepEqual(await new SolanaRpcClient(['https://rpc.example']).getAssetInfo('MintX'), {});

    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    assert.deepEqual(await new SolanaRpcClient(['https://rpc.example']).getAssetInfo('MintX'), {});
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SolanaRpcClient: a 429 is retried on the SAME endpoint (backoff), then succeeds', async () => {
  const origFetch = globalThis.fetch;
  let hits = 0;
  try {
    globalThis.fetch = (async () => {
      hits += 1;
      if (hits < 3) return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '0' } });
      return new Response(JSON.stringify(value([account('mintA', { uiAmountString: '5', amount: '5', decimals: 0 })])) as string, {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const m = await new SolanaRpcClient(['https://rpc.example'], 5_000, 0, [1, 1]).getTokenAccountsByOwner(
      'WALLET',
      SPL_TOKEN_PROGRAM_ID,
    );
    assert.equal(m.get('mintA'), 5);
    assert.equal(hits, 3);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SolanaRpcClient: concurrent calls are spaced (no burst), and a persistent 429 rejects with the status but never the token', async () => {
  const origFetch = globalThis.fetch;
  try {
    const starts: number[] = [];
    globalThis.fetch = (async () => {
      starts.push(Date.now());
      return new Response(JSON.stringify(value([])) as string, { status: 200 });
    }) as unknown as typeof fetch;

    const client = new SolanaRpcClient(['https://rpc.example'], 5_000, 40);
    await Promise.all([
      client.getTokenAccountsByOwner('WALLET', SPL_TOKEN_PROGRAM_ID),
      client.getTokenAccountsByOwner('WALLET', TOKEN_2022_PROGRAM_ID),
    ]);
    assert.equal(starts.length, 2);
    assert.ok((starts[1] as number) - (starts[0] as number) >= 25, `gap ${String(starts[1])} - ${String(starts[0])}`);

    globalThis.fetch = (async () => new Response('Too Many Requests', { status: 429 })) as unknown as typeof fetch;
    await assert.rejects(
      new SolanaRpcClient(['https://rpc.example/?api-key=SECRETTOKEN123'], 5_000, 0, [1, 1]).getTokenAccountsByOwner(
        'WALLETABC',
        SPL_TOKEN_PROGRAM_ID,
      ),
      (e: Error) => /solana rpc 429/.test(e.message) && !e.message.includes('SECRETTOKEN123'),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SolanaRpcClient: the 429 retry budget is config-driven, so a transient 429 is absorbed instead of dropped', async () => {
  const origFetch = globalThis.fetch;
  let hits = 0;
  try {
    globalThis.fetch = (async () => {
      hits += 1;
      // retry-after: 0 keeps the test fast — the retry BUDGET is what is under test.
      return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '0' } });
    }) as unknown as typeof fetch;

    await assert.rejects(
      new SolanaRpcClient(['https://rpc.example/?api-key=SECRETTOKEN123'], 5_000, 0).getTokenAccountsByOwner(
        'WALLETABC',
        SPL_TOKEN_PROGRAM_ID,
      ),
      (e: Error) => /solana rpc 429/.test(e.message) && !e.message.includes('SECRETTOKEN123'),
    );
    // 1 first try + one backoff retry per configured retry, all on the same endpoint.
    assert.equal(hits, config.solanaRpcMaxRetries + 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

const EXHAUSTED_BODY = JSON.stringify({ jsonrpc: '2.0', error: { code: -32429, message: 'max usage reached' } });
const okBody = (): string => JSON.stringify(value([account('mintA', { uiAmountString: '5', amount: '5', decimals: 0 })])) as string;

test('isCreditExhausted: -32429 code OR /max usage reached/i message — nothing else', () => {
  assert.equal(isCreditExhausted({ jsonrpc: '2.0', error: { code: -32429, message: 'max usage reached' } }), true);
  assert.equal(isCreditExhausted({ error: { code: -32005, message: 'Max Usage Reached' } }), true); // message variant
  assert.equal(isCreditExhausted({ error: { code: -32005, message: 'Too many requests' } }), false);
  assert.equal(isCreditExhausted({ error: { code: -32601 } }), false);
  for (const bad of [null, undefined, {}, { result: { value: [] } }, { error: null }, { error: 'max usage reached' }]) {
    assert.equal(isCreditExhausted(bad), false, String(bad));
  }
});

for (const [format, body] of [['JSON-RPC', EXHAUSTED_BODY], ['17-byte plain text', 'max usage reached']] as const) {
  test(`SolanaRpcClient: ${format} quota 429 retires only the exhausted key after one attempt`, async t => {
    const dead = format === 'JSON-RPC' ? 'https://quota-json.invalid' : 'https://quota-text.invalid';
    const healthy = 'https://quota-e2.invalid';
    const hits: string[] = [];
    const warning = t.mock.method(log, 'warn', () => {});
    t.mock.method(globalThis, 'fetch', async (url: unknown) => {
      hits.push(String(url));
      return String(url) === dead ? new Response(body, { status: 429, headers: { 'retry-after': '2' } }) : new Response(okBody());
    });
    const client = new SolanaRpcClient([dead, healthy]);
    const gateBefore = limiters.snapshot()['solana-rpc'].gateUntil;
    const first = await client.getTokenAccountsByOwner('WALLET', SPL_TOKEN_PROGRAM_ID);
    assert.equal(first.get('mintA'), 5);
    assert.deepEqual(hits, [dead, healthy]);
    assert.equal(client.getActiveEndpointCount(), 1);
    assert.equal(limiters.snapshot()['solana-rpc'].gateUntil, gateBefore, 'quota exhaustion must not gate healthy keys');
    const second = await client.getTokenAccountsByOwner('WALLET', TOKEN_2022_PROGRAM_ID);
    assert.equal(second.get('mintA'), 5);
    assert.deepEqual(hits, [dead, healthy, healthy]);
    assert.doesNotMatch(inspect(warning.mock.calls.map(call => call.arguments)), /max usage reached/i);
  });
}

test('SolanaRpcClient: credit-exhaustion delivered as HTTP 200 also retires the endpoint', async () => {
  const origFetch = globalThis.fetch;
  const hits: string[] = [];
  try {
    globalThis.fetch = (async (url: unknown) => {
      const u = String(url);
      hits.push(u);
      if (u.includes('e1')) return new Response(EXHAUSTED_BODY, { status: 200 });
      return new Response(okBody(), { status: 200 });
    }) as typeof fetch;

    const client = new SolanaRpcClient(['https://quota-200-e1.example', 'https://e2.example']);
    const m = await client.getTokenAccountsByOwner('WALLET', SPL_TOKEN_PROGRAM_ID);
    assert.equal(m.get('mintA'), 5);
    hits.length = 0;
    await client.getTokenAccountsByOwner('WALLET-SECOND', SPL_TOKEN_PROGRAM_ID);
    assert.deepEqual(hits, ['https://e2.example']);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SolanaRpcClient: an ordinary 429 (-32005 / plain text) still retries the SAME endpoint and does NOT retire it', async () => {
  const origFetch = globalThis.fetch;
  const hits: string[] = [];
  try {
    globalThis.fetch = (async (url: unknown) => {
      const u = String(url);
      hits.push(u);
      // (c) rate-limit 429 twice, then success — all on endpoint #1.
      if (u.includes('e1') && hits.filter((h) => h === u).length < 3) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32005, message: 'Too many requests' } }), {
          status: 429,
          headers: { 'retry-after': '0' },
        });
      }
      return new Response(okBody(), { status: 200 });
    }) as typeof fetch;

    const client = new SolanaRpcClient(['https://e1.example', 'https://e2.example'], 5_000, 0, [1, 1]);
    const m = await client.getTokenAccountsByOwner('WALLET', SPL_TOKEN_PROGRAM_ID);
    assert.equal(m.get('mintA'), 5);
    // Multi-key pool: an ordinary 429 on e1 puts e1 on a short per-key cooldown and fails over immediately to e2
    // without retrying e1 3x or tripping a global gate, and without retiring e1 for credit exhaustion.
    assert.deepEqual(hits, ['https://e1.example', 'https://e2.example']);
    assert.equal(client.getActiveEndpointCount(), 2);

    // Next call while e1 is on short cooldown goes straight to e2.
    hits.length = 0;
    await client.getTokenAccountsByOwner('WALLET-SECOND', SPL_TOKEN_PROGRAM_ID);
    assert.equal(hits[0], 'https://e2.example');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('one-shot slot recovery registers a real 429 gate but never retries or spends a second key', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const registry = new LimiterRegistry(buildSpecs(1));
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const endpoints = ['https://slot-a.invalid', 'https://slot-b.invalid'];
  const rpc = new SolanaRpcClient(endpoints, 5_000, 'fomo');
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    requests.push([url, JSON.parse(String(init.body))]);
    return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '2' } });
  });
  let paid = 0;
  const budget = { deadlineAt: start + 10_000, signal: new AbortController().signal };
  const rejected = assert.rejects(rpc.getBlockTime(42, budget, () => paid++), /getBlockTime: unavailable/);
  await nextTurn();
  assert.equal(registry.snapshot()['solana-rpc'].gateUntil, start + 2_000);
  assert.equal(registry.snapshot()['solana-rpc'].queued, 0);
  await rejected;
  // A different owner's attempt cannot pay during the cooldown or after its turn expires.
  await assert.rejects(rpc.getBlockTime(43, budget, () => paid++), /getBlockTime: unavailable/);
  t.mock.timers.tick(10_000);
  await assert.rejects(rpc.getBlockTime(44, budget, () => paid++), { name: 'SolanaFwBudgetError' });
  assert.deepEqual(requests, [[endpoints[0], { jsonrpc: '2.0', id: 1, method: 'getBlockTime', params: [42] }]]);
  assert.equal(paid, 1);
});

test('signature decoding preserves recoverable terminal slots and distinguishes missing from malformed times', async t => {
  const registry = new LimiterRegistry({ 'solana-rpc': {} });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient(['https://age-decode.invalid'], 5_000, 'fomo');
  const rows = [
    { signature: 'a', slot: 3, blockTime: null }, { signature: 'b', slot: 0 },
    { signature: 'c', slot: -1 }, { signature: 'd', slot: 3.5 }, { signature: 'e', slot: '4' },
    { signature: 'f', slot: 5, blockTime: '12' }, { signature: 'g', blockTime: 12 },
  ];
  const reply = (id: number) => ({ jsonrpc: '2.0', id, result: rows });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    return Response.json(Array.isArray(req) ? req.map(r => reply(r.id)) : reply(req.id));
  });
  const expected = [
    { signature: 'a', slot: 3, blockTime: null }, { signature: 'b', slot: 0, blockTime: null },
    { signature: 'c', blockTime: null }, { signature: 'd', blockTime: null }, { signature: 'e', blockTime: null },
    { signature: 'f', blockTime: 'invalid' }, { signature: 'g', blockTime: 12 },
  ];
  assert.deepEqual((await rpc.getSignaturesForAddressBatch(['owner'])).get('owner'), expected);
  assert.deepEqual(await rpc.getSignaturesForAddress('owner', { before: 'cursor' }), expected);
});

test('slot recovery distinguishes JSON null, malformed replies and RPC failures without coercion', async t => {
  const registry = new LimiterRegistry({ 'solana-rpc': {} });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient(['https://slot-read.invalid', 'https://no-replay.invalid'], 5_000, 'fomo');
  const budget = { deadlineAt: Date.now() + 10_000, signal: new AbortController().signal };
  let sends = 0, body: unknown;
  const wire = t.mock.method(globalThis, 'fetch', async () => Response.json(body));
  const read = () => rpc.getBlockTime(99, budget, () => sends++);
  for (const [value, expected] of [[null, null], ['12', 'invalid'], [0, 'invalid'], [12.5, 'invalid'], [12, 12]] as const) {
    body = { jsonrpc: '2.0', id: 1, result: value };
    assert.equal(await read(), expected);
  }
  body = { jsonrpc: '2.0', id: 7, result: 12 };
  assert.equal(await read(), 'invalid');
  body = { jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'private details' } };
  await assert.rejects(read(), { message: 'solana getBlockTime: unavailable' });
  assert.equal(sends, 7);
  assert.equal(wire.mock.callCount(), 7);
});

test('SolanaRpcClient: plain Too Many Requests waits for Retry-After and reuses the same key', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  // Fresh production limiter: virtual time must not affect later tests' queues or cooldowns.
  const isolated = new LimiterRegistry(buildSpecs(1));
  t.mock.method(limiters, 'run', isolated.run.bind(isolated));
  const endpoint = 'https://transient-429.invalid';
  const client = new SolanaRpcClient([endpoint], 5_000, 'fomo');
  const starts: Array<[string, number]> = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    starts.push([String(url), Date.now()]);
    return starts.length === 1 ? new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '3' } }) : new Response(okBody());
  });
  const result = client.getTokenAccountsByOwner('WALLET', SPL_TOKEN_PROGRAM_ID);
  await nextTurn();
  assert.equal(isolated.snapshot()['solana-rpc'].gateUntil, start + 3_000);
  t.mock.timers.tick(2_999);
  assert.deepEqual(starts, [[endpoint, start]]);
  t.mock.timers.tick(1);
  assert.equal((await result).get('mintA'), 5);
  assert.deepEqual(starts, [[endpoint, start], [endpoint, start + 3_000]]);
  assert.equal(client.getActiveEndpointCount(), 1);
});

test('SolanaRpcClient enforces six hours per exhausted key across clients, even when all keys are cooling', async t => {
  const start = Date.now();
  const sixHours = 6 * 3_600_000;
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const isolated = new LimiterRegistry({ 'solana-rpc': {} });
  t.mock.method(limiters, 'run', isolated.run.bind(isolated));
  t.mock.method(limiters, 'setMinIntervalMs', isolated.setMinIntervalMs.bind(isolated));
  const a = 'https://six-hour-a.invalid';
  const b = 'https://six-hour-b.invalid';
  const client = new SolanaRpcClient([a, b]);
  const exhausted = new Set([a]);
  const hits: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    hits.push(String(url));
    return exhausted.has(String(url)) ? new Response(EXHAUSTED_BODY, { status: 429 }) : new Response(okBody());
  });
  const read = (rpc: SolanaRpcClient, wallet: string) => rpc.getTokenAccountsByOwner(wallet, SPL_TOKEN_PROGRAM_ID);

  assert.equal((await read(client, 'FIRST')).get('mintA'), 5);
  assert.deepEqual(hits, [a, b]); // A's exhaustion does not delay healthy B
  assert.equal(client.getCreditCooldownUntil(), 0, 'a healthy key keeps FW available');
  t.mock.timers.tick(1_000);
  exhausted.add(b);
  await assert.rejects(read(client, 'SECOND'), /credit exhausted/);
  assert.deepEqual(hits, [a, b, b]);
  exhausted.clear();
  const other = new SolanaRpcClient([b, a], 5_000, 'fomo');
  assert.equal(other.getCreditCooldownUntil(), start + sixHours, 'use the earliest individual expiry across clients');
  t.mock.timers.tick(sixHours - 1_001);
  await assert.rejects(read(other, 'EARLY'), /all endpoints cooling/);
  assert.deepEqual(hits, [a, b, b]);
  t.mock.timers.tick(1);
  assert.equal(other.getCreditCooldownUntil(), 0);
  assert.equal((await read(other, 'AT-BOUNDARY')).get('mintA'), 5);
  assert.deepEqual(hits, [a, b, b, a]); // B's own deadline is still one second away
  t.mock.timers.tick(1_000);
  assert.equal((await read(other, 'B-ELIGIBLE')).get('mintA'), 5);
  assert.deepEqual(hits, [a, b, b, a, b]);
});

test('a queued RPC attempt cannot spend a key after another response reports 2xx credit exhaustion', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const isolated = new LimiterRegistry({ 'solana-rpc': { minIntervalMs: 25 } });
  t.mock.method(limiters, 'run', isolated.run.bind(isolated));
  const client = new SolanaRpcClient(['https://already-queued.invalid'], 5_000, 'fomo');
  const fetches = t.mock.method(globalThis, 'fetch', async () => new Response(EXHAUSTED_BODY));
  const first = assert.rejects(client.getTokenAccountsByOwner('FIRST', SPL_TOKEN_PROGRAM_ID), /credit exhausted/);
  const queued = assert.rejects(client.getTokenAccountsByOwner('QUEUED', SPL_TOKEN_PROGRAM_ID), /credit exhausted/);
  await first;
  assert.equal(isolated.snapshot()['solana-rpc'].queued, 1);
  t.mock.timers.tick(25);
  await queued;
  assert.equal(fetches.mock.callCount(), 1);
  const row = snapshotRpcUsage().find(row => row.provider === 'solana' && row.source === 'fomo' && row.endpointIndex === 0);
  assert.equal(row?.retiredReason, 'credit_exhausted');
  assert.equal(row?.lastSuccessfulAt ?? null, null);
});

test('an auth-retired fallback is still tried before expiry, but a credit-exhausted key never is', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const isolated = new LimiterRegistry({ 'solana-rpc': {} });
  t.mock.method(limiters, 'run', isolated.run.bind(isolated));
  const quota = 'https://mixed-quota.invalid';
  const auth = 'https://mixed-auth.invalid';
  const live = 'https://mixed-live.invalid';
  const client = new SolanaRpcClient([quota, auth, live], 5_000, 'fomo');
  const hits: string[] = [];
  let authOk = false;
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    hits.push(String(url));
    if (url === quota) return new Response(EXHAUSTED_BODY);
    if (url === auth && !authOk) return new Response(null, { status: 401 });
    return new Response(okBody());
  });
  const read = (wallet: string) => client.getTokenAccountsByOwner(wallet, SPL_TOKEN_PROGRAM_ID);
  await read('INITIAL');
  client.setEndpoints([quota, auth]); // every key is retired: only non-quota fallback is allowed
  await assert.rejects(read('FALLBACK'), /401/);
  client.setEndpoints([quota, auth, live]);
  authOk = true;
  t.mock.timers.tick(3_600_000 - 1);
  await read('BEFORE-AUTH-EXPIRY');
  assert.deepEqual(hits, [quota, auth, live, auth, live]);
  t.mock.timers.tick(1);
  assert.equal(client.getActiveEndpointCount(), 2); // six-hour quota still out, one-hour auth now eligible
  client.setEndpoints([quota, auth]);
  await read('AT-AUTH-EXPIRY');
  assert.deepEqual(hits, [quota, auth, live, auth, live, auth]);
});

test('SolanaRpcClient caches identical public reads and returns caller-owned Maps', async () => {
  const origFetch = globalThis.fetch;
  const hits: string[] = [];
  try {
    globalThis.fetch = (async (url: unknown) => {
      hits.push(String(url));
      return new Response(JSON.stringify(value([
        account('mintA', { uiAmountString: '5', amount: '5', decimals: 0 }),
      ])), { status: 200 });
    }) as typeof fetch;
    const client = new SolanaRpcClient(['https://solana-cache.test']);
    const sibling = new SolanaRpcClient(['https://solana-cache.test']);
    const [first, joined] = await Promise.all([
      client.getTokenAccountsByOwner('WALLET', SPL_TOKEN_PROGRAM_ID),
      sibling.getTokenAccountsByOwner('WALLET', SPL_TOKEN_PROGRAM_ID),
    ]);
    assert.equal(hits.length, 1, 'concurrent equivalent RPC reads use one admitted upstream call');
    first.set('caller-mutation', 9);
    assert.equal(joined.has('caller-mutation'), false);
    const cached = await client.getTokenAccountsByOwner('WALLET', SPL_TOKEN_PROGRAM_ID);
    assert.deepEqual([...cached], [['mintA', 5]]);
    assert.equal(hits.length, 1, 'the short public-data TTL avoids a repeated request');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SolanaRpcClient records source-tagged usage for each attempted endpoint', async () => {
  const originalFetch = globalThis.fetch;
  clearRpcUsage();
  try {
    globalThis.fetch = async (input) => {
      if (String(input).includes('telemetry-dead')) return new Response('unavailable', { status: 503 });
      return new Response(JSON.stringify(value([
        account('mintA', { uiAmountString: '5', amount: '5', decimals: 0 }),
      ])), { status: 200 });
    };
    const client = new SolanaRpcClient(
      ['https://solana-telemetry-dead', 'https://solana-telemetry-live'],
      30_000,
      'fomo',
    );
    const holdings = await client.getTokenAccountsByOwner('TELEMETRY_WALLET', { mint: 'TELEMETRY_MINT' });
    assert.equal(holdings.get('mintA'), 5);
    assert.deepEqual(
      snapshotRpcUsage().map(({ provider, source, chain, endpointIndex, requests, successes, failures, creditExhausted }) => ({
        provider, source, chain, endpointIndex, requests, successes, failures, creditExhausted,
      })),
      [
        { provider: 'solana', source: 'fomo', chain: 'solana', endpointIndex: 0, requests: 1, successes: 0, failures: 1, creditExhausted: 0 },
        { provider: 'solana', source: 'fomo', chain: 'solana', endpointIndex: 1, requests: 1, successes: 1, failures: 0, creditExhausted: 0 },
      ],
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearRpcUsage();
  }
});

test('parseRpcEndpoints ignores comments and deduplicates URLs', () => {
  const parsed = parseRpcEndpoints([
    '# primary key',
    'https://mainnet.helius-rpc.com/?api-key=k1',
    'https://mainnet.helius-rpc.com/?api-key=k1 # duplicate',
    'https://mainnet.helius-rpc.com/?api-key=k2',
    'not-a-url',
  ].join('\n'));
  assert.deepEqual(parsed, [
    'https://mainnet.helius-rpc.com/?api-key=k1',
    'https://mainnet.helius-rpc.com/?api-key=k2',
  ]);
});

function fwMintResult(programId: string, supply: string, slot: number) {
  const program = programId === SPL_TOKEN_PROGRAM_ID ? 'spl-token' : 'spl-token-2022';
  return { context: { slot }, value: { owner: programId, executable: false, data: {
    program, parsed: { type: 'mint', info: { supply, decimals: 6, isInitialized: true } },
  } } };
}

test('SolanaRpcClient retires 401 dead keys and hot-reloads added keys', async () => {
  const originalFetch = globalThis.fetch;
  let dynamicEndpoints = [
    'https://dead-key.example.com/?api-key=dead',
    'https://live-key-1.example.com/?api-key=live1',
  ];
  const calls: string[] = [];
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('dead-key')) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32401, message: 'invalid api key' } }), { status: 401 });
      }
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        result: fwMintResult(SPL_TOKEN_PROGRAM_ID, '1000', 100),
      }), { status: 200 });
    };

    const client = new SolanaRpcClient(dynamicEndpoints, 30_000, 'application', () => dynamicEndpoints);
    assert.equal(client.getTotalEndpointCount(), 2);
    assert.equal(client.getActiveEndpointCount(), 2);

    const mint = await client.getFwMint(SPL_TOKEN_PROGRAM_ID);
    assert.deepEqual(mint, { rawAmount: 1000n, programId: SPL_TOKEN_PROGRAM_ID, slot: 100, withheldAmount: 0n });
    assert.equal(client.getActiveEndpointCount(), 1);

    // Hot-add a second live key and refresh.
    dynamicEndpoints = [...dynamicEndpoints, 'https://live-key-2.example.com/?api-key=live2'];
    client.refreshEndpoints(true);
    assert.equal(client.getTotalEndpointCount(), 3);
    assert.equal(client.getActiveEndpointCount(), 2);

    // Next call must skip dead-key and hit only live keys.
    calls.length = 0;
    const nextMint = await client.getFwMint(TOKEN_2022_PROGRAM_ID);
    assert.deepEqual(nextMint, mint);
    assert.equal(calls.some((u) => u.includes('dead-key')), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const FW_MINT = '5Xd2vr3oY2YDhBeozvsZQto3rLiMzWDDBLadkgQspump';

function fwPageResult(programId: string, slot: number, paginationKey: string | null, address: string, amount: string) {
  const program = programId === SPL_TOKEN_PROGRAM_ID ? 'spl-token' : 'spl-token-2022';
  const accounts = [{ pubkey: address, account: { owner: programId, executable: false, data: {
    program, parsed: { type: 'account', info: {
      mint: FW_MINT, owner: FW_MINT, state: 'initialized', tokenAmount: { amount, decimals: 6 },
    } },
  } } }];
  return { context: { slot }, value: { count: accounts.length, paginationKey, accounts } };
}

test('FW reads the actual mint program and exhausts finalized V2 pages on the same capable endpoint', async t => {
  const primary = 'https://fw-v2-primary.invalid';
  const other = 'https://fw-v2-other.invalid';
  const rpc = new SolanaRpcClient([primary, other]);
  const program = TOKEN_2022_PROGRAM_ID;
  const calls: Array<{ url: string; method: string; params: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { method, params } = JSON.parse(String(init.body));
    calls.push({ url, method, params });
    if (method === 'getAccountInfo') return Response.json({ result: fwMintResult(program, '18446744073709551615', 400) });
    if (url === other) return Response.json({ error: { code: -32601, message: 'method not found' } });
    const more = params[1].paginationKey === undefined;
    return Response.json({ result: fwPageResult(program, more ? 405 : 406, more ? 'opaque-1' : null,
      more ? SPL_TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID, more ? '9007199254740993' : '0') });
  });

  const mint = await rpc.getFwMint(FW_MINT);
  assert.deepEqual(mint, { rawAmount: 18_446_744_073_709_551_615n, programId: program, slot: 400, withheldAmount: 0n });
  const pages = [];
  for await (const page of rpc.getFwHolderPages(FW_MINT, mint)) pages.push(page);
  assert.deepEqual(pages.map(p => [p.slot, p.paginationKey, p.accounts[0]?.amount]), [[405, 'opaque-1', 9_007_199_254_740_993n], [406, null, 0n]]);
  const options = { encoding: 'jsonParsed', commitment: 'finalized', withContext: true, filters: [{ memcmp: { offset: 0, bytes: FW_MINT } }], limit: 5000 };
  const firstPage = [program, { ...options, minContextSlot: 400 }];
  assert.deepEqual(calls, [
    { url: primary, method: 'getAccountInfo', params: [FW_MINT, { encoding: 'jsonParsed', commitment: 'finalized' }] },
    { url: primary, method: 'getProgramAccountsV2', params: firstPage },
    { url: primary, method: 'getProgramAccountsV2', params: [program, { ...options, minContextSlot: 405, paginationKey: 'opaque-1' }] },
  ]);
});

test('coverage retry requests the last holder slot on the endpoint that actually served the pages', async t => {
  const urls = ['https://mint.invalid', 'https://lag.invalid', 'https://holders.invalid'];
  const rpc = new SolanaRpcClient(urls);
  const mintReads: Array<[string, unknown]> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { method, params: [, options] } = JSON.parse(String(init.body));
    if (method === 'getAccountInfo') {
      mintReads.push([url, options]);
      return Response.json({ result: fwMintResult(SPL_TOKEN_PROGRAM_ID, '100', options.minContextSlot ?? 400) });
    }
    if (url !== urls[2]) return Response.json({ error: { code: -32601 } });
    return Response.json({ result: fwPageResult(SPL_TOKEN_PROGRAM_ID, 407, null, FW_MINT, '99') });
  });
  const mint = await rpc.getFwMint(FW_MINT);
  for await (const page of rpc.getFwHolderPages(FW_MINT, mint)) {
    await rpc.getFwMint(FW_MINT, undefined, { previous: mint, minContextSlot: page.slot });
  }
  assert.deepEqual(mintReads, [
    [urls[0], { encoding: 'jsonParsed', commitment: 'finalized' }],
    [urls[2], { encoding: 'jsonParsed', commitment: 'finalized', minContextSlot: 407 }],
  ]);
});

for (const recovery of ['alternate', 'delayed retry', 'none'] as const) {
  test(`FW uses one alternate then retries only its first page on persistent RPC slot lag (recovery: ${recovery})`, async t => {
    const endpoints = ['https://fw-lag-a.invalid', 'https://fw-lag-b.invalid', 'https://fw-lag-c.invalid'];
    const rpc = new SolanaRpcClient(endpoints);
    const calls: Array<[string, number]> = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const { params } = JSON.parse(String(init.body));
      calls.push([url, params[1].minContextSlot]);
      if (url === endpoints[1] && (recovery === 'alternate' || (recovery === 'delayed retry' && calls.length === 3))) {
        return Response.json({ result: fwPageResult(SPL_TOKEN_PROGRAM_ID, 401, null, FW_MINT, '1') });
      }
      return Response.json({ error: { code: -32016, message: `minContextSlot not reached on ${url}` } });
    });
    const state = { rawAmount: 1n, programId: SPL_TOKEN_PROGRAM_ID, slot: 400, withheldAmount: 0n };
    const page = rpc.getFwHolderPages(FW_MINT, state).next();
    if (recovery !== 'none') assert.equal((await page).value?.slot, 401);
    else await assert.rejects(page, { message: 'solana getProgramAccountsV2: holderPage=first HTTP 200 RPC -32016' });
    assert.deepEqual(calls, recovery === 'alternate' ? [[endpoints[0], 400], [endpoints[1], 400]]
      : [[endpoints[0], 400], [endpoints[1], 400], [endpoints[1], 400]]);
  });
}

for (const fault of ['rolling slot back', 'endpoint rejects continuation'] as const) {
  test(`V2 aborts on ${fault} without replaying the cursor against another key`, async t => {
    const endpoints = ['https://fw-v2-sticky.invalid', 'https://fw-v2-unused.invalid'];
    const rpc = new SolanaRpcClient(endpoints);
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      calls.push(url);
      if (calls.length === 1) return Response.json({ result: fwPageResult(SPL_TOKEN_PROGRAM_ID, 103, 'next', FW_MINT, '1') });
      if (fault === 'endpoint rejects continuation') return Response.json({ error: { code: -32602, message: `invalid cursor: ${url}` } });
      return Response.json({ result: fwPageResult(SPL_TOKEN_PROGRAM_ID, 102, null, TOKEN_2022_PROGRAM_ID, '1') });
    });
    const pages = rpc.getFwHolderPages(FW_MINT, { rawAmount: 2n, programId: SPL_TOKEN_PROGRAM_ID, slot: 101, withheldAmount: 0n });
    assert.equal((await pages.next()).value?.slot, 103);
    await assert.rejects(pages.next(), fault === 'rolling slot back' ? /invalid or stale holder page/ : /HTTP 200 RPC -32602$/);
    assert.deepEqual(calls, [endpoints[0], endpoints[0]]);
  });
}
