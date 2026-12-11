import type { Logger } from '../src/log.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { config } from '../src/config.js';
import { getDb, insertTrackedCa, open, saveMetricPollResponse } from '../src/db.js';
import { EVM_FW_CACHE_KIND } from '../src/evm-fw-policy.js';
import { diagnosePublicExportNotFound } from '../src/public-export-route.js';
import type { PublicExportSnapshot } from '../src/public-export-snapshot.js';
import { createPublicExportApp } from '../src/public-export-server.js';

const token = 'public-export-404-test-secret';
const requestId = '12345678-1234-4123-8123-123456789abc';
const logEvents: Array<{ level: string; args: unknown[] }> = [];
const logger: Logger = {
  debug: (...args) => { logEvents.push({ level: 'debug', args }); },
  info: (...args) => { logEvents.push({ level: 'info', args }); },
  warn: (...args) => { logEvents.push({ level: 'warn', args }); },
  error: (...args) => { logEvents.push({ level: 'error', args }); },
};
const emptySnapshot = async (): Promise<PublicExportSnapshot> => ({
  generatedAt: Date.now(),
  tokens: [],
  fomoTokens: [],
  findToken: () => undefined,
  findFomoToken: () => undefined,
});
let server: Server;
let base = '';

before(async () => {
  open(':memory:');
  insertTrackedCa({ address: 'diagnostic-test-ca', chain: 'sol', note: 'test', entryUsd: 100 });
  server = createPublicExportApp({ token, logger, snapshot: emptySnapshot }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

test('404 details log diagnostic metadata without changing the public response', async () => {
  const start = logEvents.length;
  const response = await fetch(
    `${base}/api/internal/public-export?resource=detail&chain=sol&ca=diagnostic-test-ca`,
    { headers: { authorization: `Bearer ${token}`, 'x-request-id': requestId, connection: 'close' } },
  );
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'token not found' });
  assert.equal(response.headers.get('x-request-id'), requestId);

  const completion = logEvents.slice(start).find(({ level, args }) =>
    level === 'info' && args[0] === 'public_export_request',
  );
  assert.ok(completion, 'request completion should be logged');
  const metadata = completion.args[1] as Record<string, unknown>;
  assert.equal(metadata.requestId, requestId);
  assert.equal(metadata.status, 404);
  assert.equal(metadata.resource, 'detail');
  assert.equal(metadata.chain, 'sol');
  assert.equal(metadata.ca, 'diagnostic-test-ca');
  assert.equal(metadata.reason, 'incomplete');
  assert.deepEqual(metadata.missingFields, ['token_state']);
});

test('diagnostics do not report a current EVM observation stale at the GMGN TTL', (t) => {
  const settings = { evmFwMode: config.evmFwMode, evmFwIntervalMs: config.evmFwIntervalMs, pollSetupMs: config.pollSetupMs };
  t.after(() => { Object.assign(config, settings); });
  Object.assign(config, { evmFwMode: 'prefer', evmFwIntervalMs: 120_000, pollSetupMs: 60_000 });
  const now = Date.now();
  const at = now - config.pollSetupMs;
  const ca = 'diagnostic-evm';
  getDb().prepare('INSERT INTO token_state (ca, chain) VALUES (?, ?)').run(ca, 'eth');
  saveMetricPollResponse(ca, 'eth', EVM_FW_CACHE_KIND, at, now, {
    publishable: true, pct: 0, history: [{ t: at, value: 0, publishable: true }],
  });
  const result = diagnosePublicExportNotFound('eth', ca, 'detail', now);
  assert.equal(result.reason, 'incomplete');
  assert.deepEqual(result.missingFields, ['symbol', 'supply', 'price', 't100', 'genesis']);
});
