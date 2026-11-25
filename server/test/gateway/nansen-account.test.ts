import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NansenAccountPoller } from '../../src/gateway/nansen-account.js';
import { createGatewayApp } from '../../src/gateway/app.js';

type Fetcher = typeof fetch;
function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('accepts zero and rejects absent, null, negative, fractional, unsafe, and string balances', async () => {
  for (const [body, expected] of [
    [{ credits_remaining: 0 }, 0],
    [{}, null],
    [{ credits_remaining: null }, null],
    [{ credits_remaining: -1 }, null],
    [{ credits_remaining: 1.5 }, null],
    [{ credits_remaining: Number.MAX_SAFE_INTEGER + 1 }, null],
    [{ credits_remaining: '0' }, null],
  ] as const) {
    const poller = new NansenAccountPoller('secret', (async () => response(body)) as Fetcher);
    const result = await poller.snapshot();
    assert.equal(result.remaining, expected);
    assert.equal(result.error, expected === null ? 'invalid_response' : null);
    assert.equal(result.checkedAt !== null, expected !== null);
  }
});

test('sanitizes HTTP and transport failures and recovers after the poll interval', async () => {
  let time = 1_000;
  let calls = 0;
  const fetcher = (async () => {
    calls += 1;
    if (calls === 1) return response({ secret: 'private-user-data' }, 503);
    if (calls === 2) throw new Error('secret user id in exception');
    return response({ credits_remaining: 42, user_id: 'private-user-id' });
  }) as Fetcher;
  const poller = new NansenAccountPoller('api-secret', fetcher, () => time, 60);
  assert.deepEqual(await poller.snapshot(), { remaining: null, checkedAt: null, error: 'http_503' });
  time += 60;
  assert.deepEqual(await poller.snapshot(), { remaining: null, checkedAt: null, error: 'request_failed' });
  time += 60;
  assert.deepEqual(await poller.snapshot(), { remaining: 42, checkedAt: new Date(time).toISOString(), error: null });
  assert.equal(calls, 3);
});

test('caches successful snapshots and coalesces concurrent polls', async () => {
  let time = 10_000;
  let calls = 0;
  let release!: (value: Response) => void;
  const fetcher = (() => {
    calls += 1;
    return new Promise<Response>((resolve) => { release = resolve; });
  }) as Fetcher;
  const poller = new NansenAccountPoller('key', fetcher, () => time, 60);
  const first = poller.snapshot();
  const second = poller.snapshot();
  assert.equal(calls, 1);
  release(response({ credits_remaining: 9 }));
  assert.deepEqual(await first, await second);
  assert.equal((await poller.snapshot()).remaining, 9);
  assert.equal(calls, 1);
  time += 60;
  const refreshed = poller.snapshot();
  assert.equal(calls, 2);
  release(response({ credits_remaining: 8 }));
  assert.equal((await refreshed).remaining, 8);
});

test('missing key is unavailable without fetching', async () => {
  let calls = 0;
  const poller = new NansenAccountPoller('', (async () => { calls += 1; return response({ credits_remaining: 3 }); }) as Fetcher);
  assert.deepEqual(await poller.snapshot(), { remaining: null, checkedAt: null, error: 'missing_api_key' });
  assert.equal(calls, 0);
});

const MONITOR_TOKEN = 'monitor-token';
let server: Server;
let base = '';
let fetchCalls = 0;
before(async () => {
  server = createGatewayApp({
    monitorToken: MONITOR_TOKEN,
    nansenAccount: {
      async snapshot() {
        fetchCalls += 1;
        return { remaining: 1234, checkedAt: '2026-10-30T00:00:00.000Z', error: null };
      },
    },
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  server.closeAllConnections();
});

test('monitor endpoint authorizes before polling and reports actual balance without account identity', async () => {
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal(fetchCalls, 0);
  const unauthorized = await fetch(`${base}/monitor/metrics`);
  assert.equal(unauthorized.status, 401);
  assert.equal(fetchCalls, 0);
  const response = await fetch(`${base}/monitor/metrics`, { headers: { authorization: `Bearer ${MONITOR_TOKEN}` } });
  const body = await response.json() as Record<string, unknown>;
  assert.deepEqual(body.nansenAccount, { remaining: 1234, checkedAt: '2026-10-30T00:00:00.000Z', error: null });
  assert.equal(body.credits !== undefined, true);
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes('user_id'), false);
  assert.equal(serialized.includes('api-secret'), false);
  assert.equal(fetchCalls, 1);
});
