import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CaExportCache } from '../src/ca-export-cache.js';

test('publishes an immutable export with worker capture time and daily retention', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ca-export-cache-'));
  const workerPath = join(directory, 'worker.mjs');
  await writeFile(workerPath, `
    import { parentPort, workerData } from 'node:worker_threads';
    import { writeFileSync } from 'node:fs';
    const capturedAt = Date.now();
    writeFileSync(workerData.temporary, '\\uFEFFsnapshot_utc,ca\\n2026-11-12T00:00:00.000Z,sol:one\\n');
    parentPort.postMessage({caCount: 1, capturedAt});
  `);
  const cache = new CaExportCache({ directory, workerPath: pathToFileURL(workerPath), maxAgeMs: 60_000 });
  t.after(async () => {
    await cache.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const requestedAt = Date.now();
  await cache.refresh(requestedAt);
  const latest = cache.latest();
  assert.ok(latest);
  assert.equal(latest.caCount, 1);
  assert.ok(latest.capturedAt >= requestedAt);
  const chunks: Buffer[] = [];
  for await (const chunk of cache.open(latest)) chunks.push(Buffer.from(chunk));
  assert.equal(Buffer.concat(chunks).toString('utf8'), '\uFEFFsnapshot_utc,ca\n2026-11-12T00:00:00.000Z,sol:one\n');

  await cache.refresh(Date.now(), true);
  const manifest = JSON.parse(await readFile(cache.manifestPath, 'utf8')) as {
    daily: Array<{ capturedAt: number; file: string; caCount: number }>;
  };
  assert.equal(manifest.daily.length, 1);
  assert.equal(manifest.daily[0]?.caCount, 1);
  assert.ok(manifest.daily[0]!.capturedAt >= requestedAt);
  assert.ok((await readFile(join(directory, manifest.daily[0]!.file))).length > 0);
});
test('startup catches up a missing UTC daily snapshot after an overnight restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ca-export-restart-'));
  const workerPath = join(directory, 'worker.mjs');
  await writeFile(workerPath, `
    import { parentPort, workerData } from 'node:worker_threads';
    import { writeFileSync } from 'node:fs';
    const capturedAt = Date.now();
    writeFileSync(workerData.temporary, '\\uFEFFsnapshot_utc,ca\\n2026-11-12T00:00:00.000Z,sol:one\\n');
    parentPort.postMessage({caCount: 1, capturedAt});
  `);
  const today = new Date();
  const todayStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const priorFile = 'daily-prior.csv';
  const priorContents = '\\uFEFFsnapshot_utc,ca\\n2026-11-11T00:00:00.000Z,sol:one\\n';
  await writeFile(join(directory, priorFile), priorContents);
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({
    latest: null,
    daily: [{
      file: priorFile,
      caCount: 1,
      capturedAt: todayStart - 1,
      builtAt: todayStart - 1,
      bytes: Buffer.byteLength(priorContents),
      etag: '"prior"',
    }],
  }));

  const cache = new CaExportCache({ directory, workerPath: pathToFileURL(workerPath), refreshMs: 60_000, maxAgeMs: 60_000 });
  t.after(async () => {
    await cache.stop();
    await rm(directory, { recursive: true, force: true });
  });
  await cache.start();
  const manifest = JSON.parse(await readFile(cache.manifestPath, 'utf8')) as {
    daily: Array<{ capturedAt: number; caCount: number }>;
  };
  assert.ok(manifest?.daily.some((item) => utcDayStart(item.capturedAt) === todayStart));
  assert.ok(manifest?.daily.some((item) => utcDayStart(item.capturedAt) === todayStart - 24 * 60 * 60_000));
  assert.equal(cache.latest()?.caCount, 1);
});

function utcDayStart(time: number): number {
  const date = new Date(time);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}
