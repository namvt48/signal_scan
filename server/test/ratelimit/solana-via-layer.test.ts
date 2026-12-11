import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limiters } from '../../src/ratelimit/index.js';
import { Limiter } from '../../src/ratelimit/limiter.js';
import { buildSpecs } from '../../src/ratelimit/spec.js';

test('registry: solana-rpc min-interval is observable in the snapshot', () => {
  const s = limiters.snapshot();
  assert.ok('solana-rpc' in s);
});

test('consecutive holder pages are paced independently of ordinary Solana RPC calls', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const limiter = new Limiter('solana-rpc', buildSpecs(1)['solana-rpc']);
  limiter.setMinIntervalMs(25); // shared pool with multiple healthy keys
  const holder = { path: 'getProgramAccountsV2', priority: 2 } as const;
  const starts: string[] = [];
  await limiter.run(holder, async () => { starts.push('page 1'); });
  const second = limiter.run(holder, async () => { starts.push('page 2'); });
  const ordinary = limiter.run({ priority: 1 }, async () => { starts.push('ordinary'); });
  t.mock.timers.tick(25);
  await ordinary;
  t.mock.timers.tick(1_074);
  assert.deepEqual(starts, ['page 1', 'ordinary']);
  t.mock.timers.tick(1);
  await second;
  assert.deepEqual(starts, ['page 1', 'ordinary', 'page 2']);
});
