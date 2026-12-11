import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { SolanaRpcClient, SPL_TOKEN_PROGRAM_ID, type SolanaFwBudget } from '../src/providers/solana.js';
import { limiters } from '../src/ratelimit/index.js';
import { LimiterRegistry } from '../src/ratelimit/registry.js';
import { HttpError } from '../src/ratelimit/types.js';

const endpoints = ['https://fw-budget-a.invalid', 'https://fw-budget-b.invalid'];
const expired = { name: 'SolanaFwBudgetError', message: 'Solana FW: time budget exhausted' };
const state = { rawAmount: 1n, withheldAmount: 0n, slot: 10, programId: SPL_TOKEN_PROGRAM_ID };
const calls = [
  (rpc: SolanaRpcClient, budget: SolanaFwBudget) => rpc.getFwMint('mint', budget),
  (rpc: SolanaRpcClient, budget: SolanaFwBudget) => rpc.getFwHolderPages('mint', state, budget).next(),
  (rpc: SolanaRpcClient, budget: SolanaFwBudget) => rpc.getSignaturesForAddress('owner', undefined, budget),
  (rpc: SolanaRpcClient, budget: SolanaFwBudget) => rpc.getSignaturesForAddressBatch(['owner'], 1000, budget),
];

test('FW calls reject at the deadline without sending or probing another endpoint', async t => {
  const rpc = new SolanaRpcClient(endpoints, 30_000, 'fomo');
  const fetches = t.mock.method(globalThis, 'fetch', async () => Response.json({ result: [] }));
  const budget = { deadlineAt: Date.now(), signal: new AbortController().signal };
  for (const call of calls) await assert.rejects(call(rpc, budget), expired);
  assert.equal(fetches.mock.callCount(), 0);
});

test('FW limiter admission declines a pacing delay past the deadline and never sends later', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const registry = new LimiterRegistry({ 'solana-rpc': { minIntervalMs: 1_000 } });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient(endpoints, 30_000, 'fomo');
  const fetches = t.mock.method(globalThis, 'fetch', async () => Response.json({ result: [] }));
  await rpc.getSignaturesForAddress('owner');
  const rejected = assert.rejects(rpc.getSignaturesForAddress('owner', undefined,
    { deadlineAt: start + 100, signal: new AbortController().signal }), expired);
  await nextTurn();
  assert.equal(registry.snapshot()['solana-rpc'].queued, 0);
  t.mock.timers.tick(1_000);
  await rejected;
  assert.equal(fetches.mock.callCount(), 1);
});

test('FW cancellation frees its queued slot immediately, without a later send', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const registry = new LimiterRegistry({ 'solana-rpc': { minIntervalMs: 100 } });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient(endpoints, 30_000, 'fomo');
  const fetches = t.mock.method(globalThis, 'fetch', async () => Response.json({ result: [] }));
  await rpc.getSignaturesForAddress('owner');
  const controller = new AbortController();
  const rejected = assert.rejects(rpc.getSignaturesForAddressBatch(['owner'], 1000,
    { deadlineAt: start + 1_000, signal: controller.signal }), expired);
  await nextTurn();
  assert.equal(registry.snapshot()['solana-rpc'].queued, 1);
  controller.abort(new Error('private cancellation reason'));
  assert.equal(registry.snapshot()['solana-rpc'].queued, 0);
  t.mock.timers.tick(100);
  await rejected;
  assert.equal(fetches.mock.callCount(), 1);
});

test('FW in-flight cancellation aborts transport without failover or retiring a healthy endpoint', async t => {
  const registry = new LimiterRegistry({ 'solana-rpc': {} });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient(endpoints, 30_000, 'fomo');
  let controller: AbortController;
  const wireAborted: boolean[] = [];
  const fetches = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    controller.abort(new Error('private cancellation reason'));
    wireAborted.push(init.signal?.aborted === true);
    throw init.signal!.reason;
  });
  for (let i = 0; i < 6; i++) {
    controller = new AbortController();
    await assert.rejects(calls[i % calls.length]!(rpc, { deadlineAt: Date.now() + 60_000, signal: controller.signal }), expired);
  }
  assert.equal(fetches.mock.callCount(), 6);
  assert.ok(wireAborted.every(Boolean), 'caller cancellation reaches the actual fetch signal');
  assert.equal(rpc.getActiveEndpointCount(), endpoints.length);
});

test('FW does not retry a 429 whose Retry-After exceeds the turn deadline', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const registry = new LimiterRegistry({ 'solana-rpc': {
    maxConcurrency: 1,
    gate: { statuses: [429], header: 'retry-after' },
    retry: { retries: 2, backoff: 'exp', baseMs: 100, retryOn: status => status === 429 },
  } });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient(endpoints, 30_000, 'fomo');
  const fetches = t.mock.method(globalThis, 'fetch', async () =>
    new Response('Busy', { status: 429, headers: { 'retry-after': '5' } }));
  const budget = { deadlineAt: start + 1_000, signal: new AbortController().signal };
  const first = assert.rejects(rpc.getFwMint('mint', budget), expired);
  const waiting = assert.rejects(rpc.getFwMint('queued-before-gate', budget), expired);
  await first;
  assert.equal(registry.snapshot()['solana-rpc'].gateUntil, start + 5_000);
  assert.equal(registry.snapshot()['solana-rpc'].queued, 0);
  await waiting;
  await assert.rejects(rpc.getFwMint('after-gate', budget), expired);
  t.mock.timers.tick(6_000);
  assert.equal(fetches.mock.callCount(), 1);
});

for (const budgetMs of [100, 60_000]) {
  test(`a stalled wire read uses the shorter timeout (turn budget ${budgetMs}ms)`, async t => {
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
    // The FW request timer and limiter share this virtual clock.
    const registry = new LimiterRegistry({ 'solana-rpc': {} });
    t.mock.method(limiters, 'run', registry.run.bind(registry));
    const rpc = new SolanaRpcClient(endpoints, 30_000, 'fomo');
    const urls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      urls.push(url);
      if (urls.length === 1) {
        await once(init.signal!, 'abort');
        throw init.signal!.reason;
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: [{ signature: 'tx', blockTime: 1 }] });
    });
    const result = rpc.getSignaturesForAddress('owner', undefined,
      { deadlineAt: start + budgetMs, signal: new AbortController().signal });
    t.mock.timers.tick(Math.min(30_000, budgetMs));
    if (budgetMs < 30_000) {
      await assert.rejects(result, expired);
      assert.deepEqual(urls, [endpoints[0]]);
    } else {
      assert.deepEqual(await result, [{ signature: 'tx', blockTime: 1 }]);
      assert.deepEqual(urls, endpoints);
    }
  });
}

for (const detachAfterHeaders of [false, true]) test(`FW wire timeout closes incomplete 200 text, 200 JSON and 429 sockets (detached bridge: ${detachAfterHeaders})`, async t => {
  const registry = new LimiterRegistry({ 'solana-rpc': {} });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  if (detachAfterHeaders) {
    // Fault injection only: relay the signal through headers, then drop that relay.
    // All HTTP, stream parsing and cancellation below still use real native fetch.
    const nativeFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const forwarded = new AbortController();
      const abort = () => forwarded.abort(init.signal!.reason);
      init.signal!.addEventListener('abort', abort, { once: true });
      try { return await nativeFetch(url, { ...init, signal: forwarded.signal }); }
      finally { init.signal!.removeEventListener('abort', abort); }
    });
  }
  let requests = 0;
  let closed: Promise<unknown> | undefined;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(++requests === 3 ? 429 : 200);
    res.write(' ');
    // Exercise native fetch against a live trickling socket; virtual timers cannot drive that I/O.
    const trickle = setInterval(() => res.write(' '), 15);
    closed = once(res, 'close').finally(() => clearInterval(trickle));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const rpc = new SolanaRpcClient([`http://127.0.0.1:${address.port}`], 250, 'fomo');
  const controller = new AbortController();
  // Bound even a regression that leaves both the body and its socket pending.
  const guard = setTimeout(() => { controller.abort(); server.closeAllConnections(); }, 4_000);
  try {
    for (const call of [calls[0]!, calls[3]!, calls[0]!]) {
      closed = undefined;
      await assert.rejects(call(rpc, { deadlineAt: Date.now() + 10_000, signal: controller.signal }), /solana rpc request timed out/);
      assert.ok(closed, 'the server began the response body');
      await closed;
    }
    assert.equal(controller.signal.aborted, false, 'the wire timer, not the test guard, closed the sockets');
    assert.equal(requests, 3, 'an incomplete 429 body did not trigger a retry');
    assert.equal(rpc.getActiveEndpointCount(), 0, 'three actual wire timeouts count as three transport failures');
    assert.equal(rpc.getCreditCooldownUntil(), 0, 'no complete credit exhaustion response was observed');
  } finally {
    clearTimeout(guard);
    controller.abort();
    const stopped = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await stopped;
  }
});

test('FW streaming preserves split UTF-8 and never exposes malformed response text', async t => {
  const registry = new LimiterRegistry({ 'solana-rpc': {} });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient([endpoints[0]!], 30_000, 'fomo');
  const budget = { deadlineAt: Date.now() + 10_000, signal: new AbortController().signal };
  const data = Buffer.from('\uFEFF{"jsonrpc":"2.0","id":1,"result":[{"signature":"sig-é","blockTime":1}]}');
  const split = data.indexOf(0xc3) + 1;
  let first = true;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!first) return new Response('private malformed response');
    first = false;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(data.subarray(0, split));
      controller.enqueue(data.subarray(split));
      controller.close();
    } }));
  });
  assert.deepEqual(await rpc.getSignaturesForAddress('owner', undefined, budget), [{ signature: 'sig-é', blockTime: 1 }]);
  await assert.rejects(rpc.getSignaturesForAddressBatch(['owner'], 1, budget), /solana rpc batch 200$/);
  await assert.rejects(rpc.getFwMint('mint', budget), { message: 'solana getAccountInfo: category=decode dispatched=true httpStatus=200' });
});

test('FW distinguishes pre-dispatch gate from fetch and body errors without leaking provider text', async t => {
  const registry = new LimiterRegistry({ 'solana-rpc': { queueMaxAgeMs: 2_000, gate: { statuses: [429], header: 'retry-after' } } });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient([endpoints[0]!], 30_000, 'fomo');
  const budget = { deadlineAt: Date.now() + 60_000, signal: new AbortController().signal, inventoryRpc: { sends: 0, http429: 0, gates: 0 } };
  const fetches = t.mock.method(globalThis, 'fetch', async (): Promise<Response> => { throw new Error('private endpoint URL'); });
  await assert.rejects(rpc.getFwMint('mint', budget), { message: 'solana getAccountInfo: category=fetch dispatched=true' });
  fetches.mock.mockImplementation(async () => new Response(new ReadableStream({ start(c) { c.error(new Error('private body')); } })));
  await assert.rejects(rpc.getFwHolderPages('mint', state, budget).next(), { message: 'solana getProgramAccountsV2: category=body_read dispatched=true httpStatus=200' });
  fetches.mock.mockImplementation(async () => new Response('Busy', { status: 429, headers: { 'retry-after': '4' } }));
  await assert.rejects(rpc.getFwMint('mint', budget), /solana rpc 429/);
  await assert.rejects(rpc.getFwMint('mint', budget), /^Error: solana getAccountInfo: category=pre_dispatch reason=gate gateRemainingMs=\d+$/);
  assert.deepEqual(budget.inventoryRpc, { sends: 3, http429: 1, gates: 1 });
  assert.equal(fetches.mock.callCount(), 3);
});

test('FW history distinguishes batch item errors, unmatched IDs, and whole-batch errors without attributing them to singles', async t => {
  const registry = new LimiterRegistry({ 'solana-rpc': {} });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient([endpoints[0]!], 30_000, 'fomo');
  const budget: SolanaFwBudget = { deadlineAt: Date.now() + 60_000, signal: new AbortController().signal, historyRpc: {} };
  const message = 'api-key=synthetic-private-history-token';
  const error = (id: number | null, code: number) => ({ jsonrpc: '2.0', id, error: { code, message, data: message } });
  const fetches = t.mock.method(globalThis, 'fetch', async () => Response.json([
    error(2, -32010), error(99, -32016), { jsonrpc: '2.0', id: 1, result: [] },
  ]));
  const result = await rpc.getSignaturesForAddressBatch(['present', 'rejected', 'absent'], 1, budget);
  assert.deepEqual([...result], [['present', []], ['rejected', null], ['absent', null]]);
  fetches.mock.mockImplementation(async () => Response.json(error(null, -32600), { status: 400 }));
  await assert.rejects(rpc.getSignaturesForAddressBatch(['rejected'], 1, budget), /solana rpc batch 400/);
  fetches.mock.mockImplementation(async () => Response.json(error(1, -32005)));
  await assert.rejects(rpc.getSignaturesForAddress('rejected', undefined, budget), /solana rpc 200 RPC -32005/);
  // Same method and provider response, but this request is not page one.
  await assert.rejects(rpc.getSignaturesForAddress('rejected', { before: 'cursor' }, budget), /solana rpc 200 RPC -32005/);
  assert.equal(fetches.mock.callCount(), 4);
  assert.deepEqual(budget.historyFirst, {
    batch: { reason: 'item_error', http: 200, rpc: -32010 }, single: { reason: 'rpc', http: 200, rpc: -32005 },
  });
  assert.deepEqual({ ...budget.historyRpc }, {
    'batch.send': 2, 'batch.http.200': 1, 'batch.item_error': 1, 'batch.rpc.-32010': 1,
    'batch.unmatched_id': 1, 'batch.missing_id': 1,
    'batch.http.400': 1, 'batch.top_error': 1, 'batch.rpc.-32600': 1,
    'single.send': 1, 'single.http.200': 1, 'single.rpc.-32005': 1,
  });
});

for (const blocked of ['gate', 'no_endpoint'] as const) test(`FW history reports ${blocked} on both request paths without a wire send`, async t => {
  const registry = new LimiterRegistry({ 'solana-rpc': { gate: { statuses: [429], header: 'retry-after' } } });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient(blocked === 'gate' ? endpoints : ['https://fw-credit-fixture.invalid'], 30_000, 'fomo');
  const fetches = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { code: -32429, message: 'max usage reached' } }, { status: 429 }));
  const budget: SolanaFwBudget = { deadlineAt: Date.now() + 60_000, signal: new AbortController().signal, historyRpc: {} };
  if (blocked === 'gate') {
    await assert.rejects(registry.run('solana-rpc', { retry: false }, async () => { throw new HttpError(429, '4', 'limited'); }), /limited/);
  } else {
    await assert.rejects(rpc.getFwMint('mint', budget), /credit exhausted/);
  }
  const priorSends = fetches.mock.callCount();
  const reason = blocked === 'gate' ? /LimiterUnavailableError/ : /all endpoints cooling/;
  await assert.rejects(rpc.getSignaturesForAddressBatch(['owner'], 1, budget), reason);
  await assert.rejects(rpc.getSignaturesForAddress('owner', undefined, budget), reason);
  assert.equal(fetches.mock.callCount(), priorSends);
  const attempts = blocked === 'gate' ? endpoints.length : 1;
  assert.deepEqual(budget.historyFirst, { batch: { reason: blocked }, single: { reason: blocked } });
  assert.deepEqual({ ...budget.historyRpc }, { [`batch.${blocked}`]: attempts, [`single.${blocked}`]: attempts });
});

for (const removed of [false, true]) test(`FW waits for a cursor on its original endpoint only; age calls do not join (removed: ${removed})`, async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const registry = new LimiterRegistry({ 'solana-rpc': { gate: { statuses: [429], header: 'retry-after' } } });
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const rpc = new SolanaRpcClient(endpoints, 30_000, 'fomo');
  const budget = { deadlineAt: start + 1_001, signal: new AbortController().signal, inventoryRpc: { sends: 0, http429: 0, gates: 0 } };
  const sent: Array<[string, string | undefined, number]> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { paginationKey, minContextSlot } = JSON.parse(String(init.body)).params[1];
    sent.push([url, paginationKey, minContextSlot]);
    return Response.json({ result: { context: { slot: 12 }, value: { accounts: [], paginationKey: paginationKey ? null : 'cursor' } } });
  });
  const pages = rpc.getFwHolderPages(SPL_TOKEN_PROGRAM_ID, state, budget);
  assert.equal((await pages.next()).value?.paginationKey, 'cursor');
  await assert.rejects(registry.run('solana-rpc', {}, async () => { throw new HttpError(429, '1', 'limited'); }), /limited/);
  for (const call of calls.slice(2)) await assert.rejects(call(rpc, budget), /LimiterUnavailableError/);
  const next = pages.next(); await nextTurn();
  assert.equal(registry.snapshot()['solana-rpc'].queued, 1);
  t.mock.timers.tick(999);
  assert.equal(sent.length, 1);
  if (removed) rpc.setEndpoints([endpoints[1]!]);
  t.mock.timers.tick(1);
  if (removed) {
    await assert.rejects(next, /pagination endpoint no longer active/);
    assert.deepEqual(sent, [[endpoints[0], undefined, state.slot]]);
    assert.deepEqual(budget.inventoryRpc, { sends: 1, http429: 0, gates: 0 });
    return;
  }
  assert.equal((await next).value?.paginationKey, null);
  assert.equal((await pages.next()).done, true);
  assert.deepEqual(sent, [[endpoints[0], undefined, state.slot], [endpoints[0], 'cursor', 12]]);
  assert.deepEqual(budget.inventoryRpc, { sends: 2, http429: 0, gates: 0 });
});

for (const outcome of ['recover', 'persistent', 'abort', 'insufficient budget'] as const) {
  test(`FW continuation RPC slot lag waits once, without changing its cursor, slot floor or endpoint: ${outcome}`, async t => {
    const registry = new LimiterRegistry({ 'solana-rpc': {} });
    const admissions = t.mock.method(limiters, 'run', registry.run.bind(registry));
    const rpc = new SolanaRpcClient(endpoints, 30_000, 'fomo');
    const controller = new AbortController();
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const budget = { deadlineAt: start + (outcome === 'insufficient budget' ? 100 : 60_000), signal: controller.signal,
      inventoryRpc: { sends: 0, http429: 0, gates: 0 } };
    const sent: Array<[string, string]> = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      sent.push([url, String(init.body)]);
      if (sent.length === 1 || (sent.length === 3 && outcome === 'recover')) {
        return Response.json({ result: { context: { slot: 15 }, value: { accounts: [], paginationKey: sent.length === 1 ? 'cursor' : null } } });
      }
      return Response.json({ error: { code: -32016, message: 'private provider message' } });
    });
    const pages = rpc.getFwHolderPages(SPL_TOKEN_PROGRAM_ID, state, budget);
    assert.equal((await pages.next()).value?.paginationKey, 'cursor');
    const pending = pages.next();
    if (outcome === 'recover') {
      await nextTurn();
      assert.equal(sent.length, 2); // No immediate replay.
      assert.equal((await pending).value?.paginationKey, null);
    } else if (outcome === 'persistent') {
      await assert.rejects(pending, { message: 'solana getProgramAccountsV2: holderPage=continuation HTTP 200 RPC -32016' });
    } else {
      const rejected = assert.rejects(pending, expired);
      if (outcome === 'abort') {
        await nextTurn();
        assert.equal(sent.length, 2);
        controller.abort(new Error('private cancellation reason'));
      }
      await rejected;
    }
    assert.equal((await pages.next()).done, true);
    assert.equal(sent[1]![0], endpoints[0]);
    const [, options] = JSON.parse(sent[1]![1]).params;
    assert.equal(options.paginationKey, 'cursor');
    assert.equal(options.minContextSlot, 15);
    const count = outcome === 'recover' || outcome === 'persistent' ? 3 : 2;
    assert.equal(sent.length, count);
    if (count === 3) assert.deepEqual(sent[2], sent[1]);
    assert.equal(admissions.mock.callCount(), count);
    assert.deepEqual(budget.inventoryRpc, { sends: count, http429: 0, gates: 0 });
  });
}

test('FW mint rejects an unfit shared gate once without trying alternate credentials', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const registry = new LimiterRegistry({ 'solana-rpc': { queueMaxAgeMs: 1_000, gate: { statuses: [429], header: 'retry-after' } } });
  await assert.rejects(registry.run('solana-rpc', {}, async () => { throw new HttpError(429, '2', 'limited'); }), /limited/);
  const admissions = t.mock.method(limiters, 'run', registry.run.bind(registry));
  const fetches = t.mock.method(globalThis, 'fetch', async () => Response.json({ result: [] }));
  const rpc = new SolanaRpcClient(endpoints, 30_000, 'fomo');
  const budget = { deadlineAt: start + 2_001, signal: new AbortController().signal, inventoryRpc: { sends: 0, http429: 0, gates: 0 } };
  await assert.rejects(rpc.getFwMint('mint', budget), { message: 'solana getAccountInfo: category=pre_dispatch reason=gate gateRemainingMs=2000' });
  await assert.rejects(rpc.getFwMint('mint', { ...budget, deadlineAt: start + 2_000 }), expired);
  t.mock.timers.tick(2_001);
  assert.equal(admissions.mock.callCount(), 2);
  assert.equal(fetches.mock.callCount(), 0);
  assert.deepEqual(budget.inventoryRpc, { sends: 0, http429: 0, gates: 2 });
  assert.equal(rpc.getActiveEndpointCount(), endpoints.length);
});

test('FW does not start another retry sequence on an alternate after its last gated wire 429', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const registry = new LimiterRegistry({ 'solana-rpc': { gate: { statuses: [429], header: 'retry-after' },
    retry: { retries: 1, baseMs: 100, backoff: 'exp', retryOn: s => s === 429 } } });
  const admissions = t.mock.method(limiters, 'run', registry.run.bind(registry));
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url); return new Response('Busy', { status: 429, headers: { 'retry-after': '1' } });
  });
  const rpc = new SolanaRpcClient(endpoints, 30_000, 'fomo');
  const budget = { deadlineAt: start + 5_000, signal: new AbortController().signal, inventoryRpc: { sends: 0, http429: 0, gates: 0 } };
  const result = assert.rejects(rpc.getFwMint('mint', budget), /solana rpc 429/);
  await nextTurn();
  t.mock.timers.tick(1_000);
  await result;
  assert.equal(admissions.mock.callCount(), 1);
  assert.deepEqual(urls, [endpoints[0], endpoints[0]]);
  assert.deepEqual(budget.inventoryRpc, { sends: 2, http429: 2, gates: 0 });
  assert.equal(rpc.getCreditCooldownUntil(), 0);
});

for (const status of [403, 429]) test(`mint admitted after reset still fails over on credential-specific HTTP ${status}`, async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const registry = new LimiterRegistry({ 'solana-rpc': { gate: { statuses: [429], header: 'retry-after' } } });
  await assert.rejects(registry.run('solana-rpc', {}, async () => { throw new HttpError(429, '1', 'limited'); }), /limited/);
  t.mock.method(limiters, 'run', registry.run.bind(registry));
  const keys = [`https://fw-busy-${status}.invalid`, `https://fw-alternate-${status}.invalid`];
  const rpc = new SolanaRpcClient(keys, 30_000, 'fomo');
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url);
    if (url === keys[0]) return new Response('max usage reached', { status, headers: { 'retry-after': '5' } });
    return Response.json({ result: { context: { slot: state.slot }, value: { owner: state.programId, executable: false,
      data: { program: 'spl-token', parsed: { type: 'mint', info: { supply: '1' } } } } } });
  });
  const budget = { deadlineAt: start + 2_000, signal: new AbortController().signal, inventoryRpc: { sends: 0, http429: 0, gates: 0 } };
  const pending = rpc.getFwMint('mint', budget);
  assert.equal(registry.snapshot()['solana-rpc'].queued, 1);
  assert.deepEqual(urls, []);
  t.mock.timers.tick(1_000);
  assert.deepEqual(await pending, state);
  assert.deepEqual(urls, keys);
  assert.deepEqual(budget.inventoryRpc, { sends: 2, http429: status === 429 ? 1 : 0, gates: 0 });
  assert.equal(registry.snapshot()['solana-rpc'].gateUntil, start + 1_000, 'credential failure must not rearm the shared gate');
  assert.equal(rpc.getActiveEndpointCount(), 1);
});
