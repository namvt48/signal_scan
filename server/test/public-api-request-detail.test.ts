import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPublicApiApp } from '../src/public-api.js';
import type { Logger } from '../src/log.js';

type Event = { level: string; name: unknown; fields: Record<string, unknown> };
function capture(events: Event[]): Logger {
  const sink = (level: string) => (name: unknown, fields: unknown) => events.push({ level, name, fields: fields as Record<string, unknown> });
  return { debug: sink('debug'), info: sink('info'), warn: sink('warn'), error: sink('error') };
}
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
}
function url(server: Server): string { return `http://127.0.0.1:${(server.address() as AddressInfo).port}`; }
async function listening(server: Server): Promise<void> { await new Promise((resolve) => server.once('listening', resolve)); }

test('page logs retain pagination and distinguish upstream HTTP and parse failures without leaking payloads', async () => {
  const source = express();
  source.get('/api/internal/public-export', (req, res) => {
    if (req.query.afterId === '200') { res.status(503).json({ error: 'PRIVATE-ERROR' }); return; }
    if (req.query.afterId === '300') { res.type('json').send('INVALID-PRIVATE-JSON'); return; }
    res.json({ generatedAt: 123, data: [{ metrics: { score: 0 } }], nextOffset: 200 });
  });
  const upstream = source.listen(0);
  await listening(upstream);
  const events: Event[] = [];
  const api = createPublicApiApp({ internalUrl: url(upstream), internalToken: 'PRIVATE-TOKEN', logger: capture(events) }).listen(0);
  await listening(api);
  try {
    for (const [offset, status] of [[100, 200], [100, 200], [200, 502], [300, 502]]) {
      const response = await fetch(`${url(api)}/api/v1/tokens?limit=100&offset=${offset}&secret=PRIVATE-QUERY`);
      assert.equal(response.status, status);
      await response.arrayBuffer();
      const completion = events.find((event) => event.name === 'public_api_request' && event.fields.requestId === response.headers.get('x-request-id'));
      assert.equal(completion?.fields.limit, 100);
      assert.equal(completion?.fields.offset, offset);
    }
    const upstreamLogs = events.filter((event) => event.name === 'public_api_upstream');
    const ok = upstreamLogs.find((event) => event.fields.outcome === 'success');
    assert.equal(ok?.fields.offset, 100);
    assert.equal(ok?.fields.limit, 100);
    for (const key of ['headersMs', 'bodyMs', 'parseMs', 'decodedBodyBytes']) assert.equal(typeof ok?.fields[key], 'number');
    const httpError = upstreamLogs.find((event) => event.fields.outcome === 'http_error');
    assert.equal(httpError?.fields.status, 503);
    assert.equal(httpError?.fields.errorStage, 'http');
    const parseError = upstreamLogs.find((event) => event.fields.outcome === 'parse_error');
    assert.equal(parseError?.fields.status, 200);
    assert.equal(parseError?.fields.errorStage, 'parse');
    assert.equal(parseError?.fields.errorName, 'SyntaxError');
    assert.ok(events.some((event) => event.name === 'public_api_cache' && event.level === 'info' && event.fields.outcome === 'hit' && event.fields.offset === 100));
    assert.ok(!JSON.stringify(events).includes('PRIVATE-'));
  } finally { await Promise.all([close(api), close(upstream)]); }
});

test('concurrent page requests link to one shared fetch and report coalesced wait', async () => {
  let enter!: () => void;
  let release!: () => void;
  let joined!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const joinLogged = new Promise<void>((resolve) => { joined = resolve; });
  const source = express();
  let calls = 0;
  source.get('/api/internal/public-export', async (_req, res) => { calls++; enter(); await released; res.json({ data: [], nextOffset: null }); });
  const upstream = source.listen(0);
  await listening(upstream);
  const events: Event[] = [];
  const logger = capture(events);
  const originalInfo = logger.info;
  logger.info = (...args) => { originalInfo(...args); if (args[0] === 'public_api_cache' && (args[1] as Record<string, unknown>).outcome === 'join') joined(); };
  const api = createPublicApiApp({ internalUrl: url(upstream), internalToken: 'secret', logger }).listen(0);
  await listening(api);
  let first: Promise<Response> | undefined;
  let second: Promise<Response> | undefined;
  try {
    first = fetch(`${url(api)}/api/v1/tokens?limit=100&offset=400`);
    await entered;
    second = fetch(`${url(api)}/api/v1/tokens?limit=100&offset=400`);
    // This guard only prevents a broken local HTTP test from hanging indefinitely.
    await Promise.race([joinLogged, new Promise((_, reject) => { const guard = setTimeout(() => reject(new Error('missing coalesced join log')), 1000); guard.unref(); })]);
    release();
    const responses = await Promise.all([first, second]);
    await Promise.all(responses.map((response) => response.arrayBuffer()));
    assert.equal(calls, 1);
    const fetched = events.find((event) => event.name === 'public_api_upstream');
    const join = events.find((event) => event.name === 'public_api_cache' && event.fields.outcome === 'join');
    const settled = events.find((event) => event.name === 'public_api_cache' && event.fields.outcome === 'joined');
    assert.equal(join?.fields.sharedFetchId, fetched?.fields.sharedFetchId);
    assert.equal(settled?.fields.sharedFetchId, fetched?.fields.sharedFetchId);
    assert.equal(typeof settled?.fields.waitMs, 'number');
    assert.equal(settled?.fields.requestId, responses[1].headers.get('x-request-id'));
    assert.notEqual(settled?.fields.requestId, fetched?.fields.requestId);
  } finally {
    release();
    await Promise.allSettled([first, second].filter((promise): promise is Promise<Response> => promise !== undefined));
    await Promise.all([close(api), close(upstream)]);
  }
});
