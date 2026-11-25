import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once, setMaxListeners } from 'node:events';
import { createServer, get, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPublicApiApp } from '../src/public-api.js';
import type { Logger } from '../src/log.js';

interface Result { status?: number; body?: string; error?: NodeJS.ErrnoException }

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function fixture(t: TestContext) {
  const arrivals = new EventEmitter();
  const closures = new EventEmitter();
  setMaxListeners(0, arrivals, closures);
  const upstream = createServer((req, res) => {
    const offset = new URL(req.url!, 'http://localhost').searchParams.get('afterId');
    arrivals.emit(offset!, res);
  });
  const upstreamUrl = await listen(upstream);
  const service = createServer(createPublicApiApp({ internalUrl: upstreamUrl, internalToken: randomUUID() }));
  service.on('request', (req, res) => {
    const offset = new URL(req.url!, 'http://localhost').searchParams.get('offset');
    res.once('close', () => closures.emit(offset!));
  });
  const url = await listen(service);
  t.after(async () => {
    service.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([service, upstream].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });
  function request(offset: number) {
    const accepted = once(arrivals, String(offset)) as Promise<[ServerResponse]>;
    const closed = once(closures, String(offset));
    const client = get(`${url}/api/v1/tokens?limit=1&offset=${offset}`, { agent: false });
    const completed = new Promise<Result>((resolve) => {
      client.once('error', (error: NodeJS.ErrnoException) => resolve({ error }));
      client.once('response', (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => { body += chunk; });
        response.once('end', () => resolve({ status: response.statusCode, body }));
        response.once('error', (error: NodeJS.ErrnoException) => resolve({ error }));
      });
    });
    return { client, accepted, closed, completed };
  }
  return { url, request };
}

function respond(response: ServerResponse): void {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ generatedAt: 123, data: [], nextOffset: null }));
}

test('client disconnects release REST slots even before upstream responses finish', { timeout: 10_000 }, async (t) => {
  const service = await fixture(t);
  for (let offset = 0; offset < 24; offset++) {
    const call = service.request(offset);
    const [response] = await call.accepted;
    call.client.destroy();
    await call.closed;
    assert.equal((await call.completed).error?.code, 'ECONNRESET');
    respond(response);
  }
  const status = await fetch(`${service.url}/api/v1/status`);
  assert.equal(status.status, 200, 'disconnected clients must not permanently exhaust REST slots');
  assert.deepEqual(await status.json(), { status: 'ok', version: 'v1' });
});

test('finished responses release once and live requests still enforce the concurrency cap', { timeout: 10_000 }, async (t) => {
  const service = await fixture(t);
  for (let offset = 0; offset < 24; offset++) {
    const call = service.request(offset);
    const [response] = await call.accepted;
    respond(response);
    assert.equal((await call.completed).status, 200);
    await call.closed;
  }
  const pending = [];
  for (let offset = 24; offset < 48; offset++) {
    const call = service.request(offset);
    const [response] = await call.accepted;
    pending.push({ call, response });
  }
  const busy = await fetch(`${service.url}/api/v1/status`);
  assert.equal(busy.headers.get('retry-after'), '1');
  assert.deepEqual(await busy.json(), { error: 'service busy' });
  for (const { call, response } of pending) {
    respond(response);
    assert.equal((await call.completed).status, 200);
    await call.closed;
  }
  assert.equal((await fetch(`${service.url}/api/v1/status`)).status, 200);
});

for (const upstreamStatus of [404, 503]) {
  test(`upstream HTTP ${upstreamStatus} releases an unfinished error body`, { timeout: 5_000 }, async (t) => {
    let closed!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => { closed = resolve; });
    const upstream = createServer((_req, res) => {
      res.once('close', closed);
      res.writeHead(upstreamStatus, { 'content-type': 'text/plain' });
      res.write(Buffer.alloc(128 * 1024, 'x'));
      // The error producer never finishes; the API must stop reading it.
    });
    const upstreamUrl = await listen(upstream);
    const service = createServer(createPublicApiApp({ internalUrl: upstreamUrl, internalToken: randomUUID() }));
    const url = await listen(service);
    t.after(async () => {
      service.closeAllConnections();
      upstream.closeAllConnections();
      await Promise.all([service, upstream].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    });
    const response = await fetch(`${url}/api/v1/tokens/sol/missing-ca`);
    assert.equal(response.status, upstreamStatus === 404 ? 404 : 502);
    assert.deepEqual(await response.json(), { error: upstreamStatus === 404 ? 'token not found' : 'data source unavailable' });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        upstreamClosed,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('upstream error body was left open')), 1_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  });
}

test('a disconnected coalesced caller does not cancel the remaining subscriber', { timeout: 10_000 }, async (t) => {
  const service = await sharedFlightFixture(t);
  const firstArrival = once(service.arrivals, 'arrival') as Promise<[ServerResponse]>;
  const first = service.request('first');
  const [upstreamResponse] = await firstArrival;
  const joined = once(service.joins, 'join');
  const second = service.request('second');
  await joined;

  const firstClosed = once(service.closures, 'first');
  first.client.destroy();
  await firstClosed;
  assert.equal(service.upstreamClosed, 0, 'upstream flight remains live while one subscriber is connected');

  respond(upstreamResponse);
  assert.equal((await second.completed).status, 200);
  await second.closed;
  assert.equal(service.arrivalCount, 1, 'coalesced subscribers share one upstream request');
});

test('the last disconnect aborts its flight so an immediate retry creates a new fetch', { timeout: 10_000 }, async (t) => {
  const service = await sharedFlightFixture(t);
  const firstArrival = once(service.arrivals, 'arrival') as Promise<[ServerResponse]>;
  const first = service.request('first');
  await firstArrival;

  const firstClosed = once(service.closures, 'first');
  first.client.destroy();
  await firstClosed;

  const retryArrival = once(service.arrivals, 'arrival') as Promise<[ServerResponse]>;
  const retry = service.request('retry');
  const [retryResponse] = await retryArrival;
  assert.equal(service.arrivalCount, 2, 'retry does not join a flight aborted by its prior subscriber');
  respond(retryResponse);
  assert.equal((await retry.completed).status, 200);
  await retry.closed;
});

async function sharedFlightFixture(t: TestContext) {
  const arrivals = new EventEmitter();
  const closures = new EventEmitter();
  const joins = new EventEmitter();
  setMaxListeners(0, arrivals, closures, joins);
  let arrivalCount = 0;
  let upstreamClosed = 0;
  const upstream = createServer((_req, res) => {
    arrivalCount++;
    arrivals.emit('arrival', res);
    res.once('close', () => { upstreamClosed++; });
  });
  const upstreamUrl = await listen(upstream);
  const logger: Logger = {
    info(...args: unknown[]) {
      const [event, fields] = args;
      if (event === 'public_api_cache' && typeof fields === 'object' && fields !== null &&
          Reflect.get(fields, 'outcome') === 'join') joins.emit('join');
    },
    warn() {}, error() {}, debug() {},
  };
  const service = createServer(createPublicApiApp({
    internalUrl: upstreamUrl, internalToken: randomUUID(), logger,
  }));
  service.on('request', (req, res) => {
    const consumer = req.headers['x-consumer'];
    res.once('close', () => closures.emit(String(consumer)));
  });
  const url = await listen(service);
  t.after(async () => {
    service.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([service, upstream].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });
  function request(consumer: string) {
    const client = get(`${url}/api/v1/tokens?limit=1&offset=0`, { agent: false, headers: { 'x-consumer': consumer } });
    const completed = new Promise<Result>((resolve) => {
      client.once('error', (error: NodeJS.ErrnoException) => resolve({ error }));
      client.once('response', (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => { body += chunk; });
        response.once('end', () => resolve({ status: response.statusCode, body }));
        response.once('error', (error: NodeJS.ErrnoException) => resolve({ error }));
      });
    });
    const closed = once(closures, consumer);
    return { client, completed, closed };
  }
  return {
    arrivals, joins, closures, request,
    get arrivalCount() { return arrivalCount; },
    get upstreamClosed() { return upstreamClosed; },
  };
}
