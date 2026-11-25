import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { runPublicApiWorkers } from '../src/public-api-workers.js';

test('rejects invalid PUBLIC_API_WORKERS before starting a worker', () => {
  const previous = process.env.PUBLIC_API_WORKERS;
  process.env.PUBLIC_API_WORKERS = '17';
  try {
    assert.throws(() => runPublicApiWorkers(() => assert.fail('worker must not start')), {
      name: 'RangeError',
      message: 'PUBLIC_API_WORKERS must be an integer from 1 to 16',
    });
  } finally {
    if (previous === undefined) delete process.env.PUBLIC_API_WORKERS;
    else process.env.PUBLIC_API_WORKERS = previous;
  }
});

test('starts the server directly when PUBLIC_API_WORKERS is one', () => {
  const previous = process.env.PUBLIC_API_WORKERS;
  process.env.PUBLIC_API_WORKERS = '1';
  let starts = 0;
  try {
    runPublicApiWorkers(() => { starts++; });
    assert.equal(starts, 1);
  } finally {
    if (previous === undefined) delete process.env.PUBLIC_API_WORKERS;
    else process.env.PUBLIC_API_WORKERS = previous;
  }
});
test('runs two shared-port workers and drains both on SIGTERM', { timeout: 15_000 }, async (t) => {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));

  const child = spawn(process.execPath, ['--import', 'tsx', 'test/fixtures/public-api-worker-fixture.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PUBLIC_API_WORKERS: '2', PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    // Bound cleanup for an integration process group if graceful shutdown is broken.
    const exitedGracefully = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
    ]);
    if (!exitedGracefully && child.pid !== undefined) {
      process.kill(-child.pid, 'SIGKILL');
      await exited;
    }
  });

  const responsePids = new Set<string>();
  const workerDeadline = Date.now() + 5_000;
  // A live cluster test must wait for child processes and sockets to become ready.
  while (responsePids.size < 2 && Date.now() < workerDeadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(500) });
      if (response.ok) responsePids.add(await response.text());
    } catch { /* retry while workers bind the shared port */ }
    if (responsePids.size < 2) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(responsePids.size, 2, `expected both workers to serve; saw ${[...responsePids].join(', ')}`);

  const [failedPid] = responsePids;
  assert.ok(failedPid);
  process.kill(Number(failedPid), 'SIGKILL');
  let replacementPid: string | undefined;
  const replacementDeadline = Date.now() + 5_000;
  while (replacementPid === undefined && Date.now() < replacementDeadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(500) });
      if (response.ok) {
        const pid = await response.text();
        if (!responsePids.has(pid)) replacementPid = pid;
      }
    } catch { /* retry while the supervisor replaces the failed worker */ }
    if (replacementPid === undefined) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(replacementPid, 'supervisor must restore the configured worker count after a worker crash');

  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const [code] = await exited as [number | null, NodeJS.Signals | null];
  assert.equal(code, 0, stderr);
});

test('exits non-zero after the worker crash budget is exhausted', { timeout: 10_000 }, async (t) => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'test/fixtures/public-api-worker-fixture.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PUBLIC_API_WORKERS: '2', PUBLIC_API_WORKER_FAIL: '1' },
    stdio: 'ignore',
    detached: true,
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
    process.kill(-child.pid, 'SIGKILL');
    await once(child, 'exit');
  });
  const [code] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
  assert.equal(code, 1);
});
