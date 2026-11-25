import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PublicExportPool } from '../src/public-export-pool.js';
import type { PublicExportSnapshotData } from '../src/public-export-snapshot.js';
import type { Logger } from '../src/log.js';

const poolErrors: string[] = [];
const quietLogger: Logger = {
  info() {}, warn() {}, error(...args: unknown[]) { poolErrors.push(JSON.stringify(args)); }, debug() {},
};
const snapshot: PublicExportSnapshotData = {
  generatedAt: Date.now(), tokens: [], fomoTokens: [],
};

test('bounds queued work, cancels a blocked worker, and replaces it for the next request', { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'public-export-pool-'));
  const workerPath = join(directory, 'worker.mjs');
  await writeFile(workerPath, `
    import { parentPort } from 'node:worker_threads';
    let generatedAt = 0;
    parentPort.postMessage({ type: 'ready' });
    parentPort.on('message', (message) => {
      if (message.type === 'snapshot') { generatedAt = message.data.generatedAt; return; }
      if (message.type !== 'work') return;
      if (message.query.hang) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
      parentPort.postMessage({ type: 'result', id: message.id, result: { status: 200, body: { generatedAt, value: message.query.value } } });
    });
  `);
  const pool = new PublicExportPool({ workers: 1, maxQueue: 1, workerUrl: pathToFileURL(workerPath), logger: quietLogger });
  t.after(async () => { await pool.stop(); await rm(directory, { recursive: true, force: true }); });

  const run = (query: Record<string, unknown>, signal = new AbortController().signal) =>
    pool.run(query, { snapshot, signal, deadline: Date.now() + 5_000 });
  const initialized = await run({ value: 'ready' });
  assert.deepEqual(initialized.result.body, { generatedAt: snapshot.generatedAt, value: 'ready' });
  assert.equal(pool.isReady(), true);

  const controller = new AbortController();
  const blocked = run({ hang: true }, controller.signal);
  const queued = run({ value: 'queued' });
  await assert.rejects(run({ value: 'overflow' }), /export queue full/);
  controller.abort();
  await assert.rejects(blocked, /disconnect/);
  const queuedResult = await queued;
  assert.deepEqual(queuedResult.result.body, { generatedAt: snapshot.generatedAt, value: 'queued' });

  const recovered = await run({ value: 'ok' });
  assert.deepEqual(recovered.result.body, { generatedAt: snapshot.generatedAt, value: 'ok' });
});
