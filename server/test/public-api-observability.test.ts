import type { Logger } from '../src/log.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPublicApiApp } from '../src/public-api.js';
import { createPublicExportApp } from '../src/public-export-server.js';

let exportServer: Server;
let apiServer: Server;
let apiUrl = '';
let exportUrl = '';
const forwardedIds: string[] = [];
const logEvents: string[] = [];
const logger: Logger = {
  debug: (...args) => { logEvents.push(JSON.stringify(args)); },
  info: (...args) => { logEvents.push(JSON.stringify(args)); },
  warn: (...args) => { logEvents.push(JSON.stringify(args)); },
  error: (...args) => { logEvents.push(JSON.stringify(args)); },
};

before(async () => {
  const source = express();
  source.get('/api/internal/public-export', (req, res) => {
    forwardedIds.push(String(req.headers['x-request-id'] ?? ''));
    if (req.query.resource === 'tokens' && req.query.afterId === '99') {
      res.status(503).json({ error: 'UPSTREAM-SECRET: ' + String(req.query.leak ?? '') });
      return;
    }
    res.json({ data: [], nextOffset: null });
  });
  exportServer = source.listen(0);
  await new Promise((resolve) => exportServer.once('listening', resolve));
  exportUrl = `http://127.0.0.1:${(exportServer.address() as AddressInfo).port}`;
  const app = createPublicApiApp({ internalUrl: exportUrl, internalToken: 'never-log-this-token', fomoInternalUrl: exportUrl, logger });
  apiServer = app.listen(0);
  await new Promise((resolve) => apiServer.once('listening', resolve));
  apiUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;
});

after(async () => {
  await Promise.all([
    new Promise<void>((resolve) => {
      apiServer.close(() => resolve());
      apiServer.closeAllConnections();
    }),
    new Promise<void>((resolve) => {
      exportServer.close(() => resolve());
      exportServer.closeAllConnections();
    }),
  ]);
});

test('returns and propagates validated request ID and logs bounded access completion', async () => {
  const start = logEvents.length;
  const response = await fetch(`${apiUrl}/api/v1/tokens?limit=4`, { headers: { 'x-request-id': 'client-controlled-secret' } });
  assert.equal(response.status, 200);
  const requestId = response.headers.get('x-request-id');
  assert.ok(requestId && /^[0-9a-f-]{36}$/i.test(requestId));
  assert.ok(forwardedIds.includes(requestId));
  await fetch(`${apiUrl}/api/v1/tokens?limit=4`);
  const output = logEvents.slice(start).join('\n');
  assert.ok(output.includes('public_api_request'));
  assert.ok(output.includes(requestId));
  assert.ok(output.includes('complete'));
  assert.ok(output.includes('public_api_cache'));
  assert.ok(output.includes('hit'));
});

test('does not expose query, token, or upstream error text in failure logs', async () => {
  const start = logEvents.length;
  const response = await fetch(`${apiUrl}/api/v1/tokens?offset=99&leak=QUERY-SECRET`);
  assert.equal(response.status, 502);
  assert.ok(!response.headers.get('x-request-id')?.includes('SECRET'));
  const output = logEvents.slice(start).join('\n');
  assert.ok(output.includes('public_api_upstream'));
  assert.ok(!output.includes('QUERY-SECRET'));
  assert.ok(!output.includes('never-log-this-token'));
  assert.ok(!output.includes('UPSTREAM-SECRET'));
});

test('unknown routes receive a correlated response without reflecting user input', async () => {
  const response = await fetch(`${apiUrl}/unknown/HEADER-SECRET?token=QUERY-SECRET`);
  assert.equal(response.status, 404);
  assert.ok(response.headers.get('x-request-id'));
  assert.equal(response.headers.get('www-authenticate'), null);
});

test('logs client disconnect when an HTTP request is aborted', async () => {
  let entered!: () => void;
  let finishUpstream!: () => void;
  const upstreamStarted = new Promise<void>((resolve) => { entered = resolve; });
  const upstreamRelease = new Promise<void>((resolve) => { finishUpstream = resolve; });
  const source = express();
  source.get('/api/internal/public-export', async (_req, res) => {
    entered();
    await upstreamRelease;
    res.json({ data: [], nextOffset: null });
  });
  const upstream = source.listen(0);
  await new Promise((resolve) => upstream.once('listening', resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const events: string[] = [];
  let disconnected!: () => void;
  const disconnectedLog = new Promise<void>((resolve) => { disconnected = resolve; });
  const abortLogger: Logger = {
    debug: (...args) => { events.push(JSON.stringify(args)); },
    info: (...args) => {
      const line = JSON.stringify(args);
      events.push(line);
      if (line.includes('client_disconnect')) disconnected();
    },
    warn: (...args) => { events.push(JSON.stringify(args)); },
    error: (...args) => { events.push(JSON.stringify(args)); },
  };
  const local = createPublicApiApp({ internalUrl: upstreamUrl, internalToken: 'abort-test-token', logger: abortLogger }).listen(0);
  await new Promise((resolve) => local.once('listening', resolve));
  const url = `http://127.0.0.1:${(local.address() as AddressInfo).port}/api/v1/tokens`;
  try {
    const controller = new AbortController();
    const response = fetch(url, { signal: controller.signal }).catch(() => undefined);
    await upstreamStarted;
    controller.abort();
    await response;
    await disconnectedLog;
  } finally {
    finishUpstream();
    await Promise.all([
      new Promise<void>((resolve) => local.close(() => resolve())),
      new Promise<void>((resolve) => upstream.close(() => resolve())),
    ]);
  }
  const output = events.join('\n');
  assert.ok(output.includes('client_disconnect'));
  assert.match(output, /"status":(?:null|200)/);
  assert.ok(!output.includes('abort-test-token'));
});
test('export reader accepts and returns validated internal correlation IDs', async () => {
  const reader = createPublicExportApp({ token: 'reader-secret', logger });
  const local = reader.listen(0);
  await new Promise((resolve) => local.once('listening', resolve));
  const url = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
  const requestId = '12345678-1234-4123-8123-123456789abc';
  const start = logEvents.length;
  try {
    const response = await fetch(`${url}/healthz`, { headers: { 'x-request-id': requestId, connection: 'close' } });
    assert.equal(response.headers.get('x-request-id'), requestId);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    const output = logEvents.slice(start).join('\n');
    assert.ok(output.includes('public_export_request'));
    assert.ok(output.includes(requestId));
  } finally {
    await new Promise<void>((resolve) => {
      local.close(() => resolve());
      local.closeAllConnections();
    });
  }
});
