import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AlertMetricObservation } from '../src/alert-feed.js';
import { createApp } from '../src/api.js';
import { config } from '../src/config.js';
import {
  acknowledgeMarketAlertDelivery,
  appendAlertMetricObservation,
  getDb,
  open,
  replaceMarketSubscriptions,
  sharedAlertMetricImportCursor,
} from '../src/db.js';
import { evmFwSweep } from '../src/evm-fw.js';
import { cacheGmgnFw } from '../src/gmgn-fw.js';
import { metricSweep } from '../src/poller.js';
import { MockProvider } from '../src/providers/mock.js';
import { SolanaRpcClient, SPL_TOKEN_PROGRAM_ID } from '../src/providers/solana.js';
import { solanaFwSweep } from '../src/solana-fw.js';
import { createTestAuth } from './auth-testkit.js';

const SOL = { address: '11111111111111111111111111111111', chain: 'sol' } as const;
const BASE = { address: '0x0000000000000000000000000000000000000001', chain: 'base' } as const;

async function collectFresh(t: TestContext, at: number): Promise<void> {
  const modes = { solanaFwMode: config.solanaFwMode, evmFwMode: config.evmFwMode };
  t.after(() => { Object.assign(config, modes); });
  Object.assign(config, { solanaFwMode: 'prefer', evmFwMode: 'prefer' });

  const removed = { address: 'So11111111111111111111111111111111111111112', chain: 'sol' } as const;
  replaceMarketSubscriptions('a', [removed]);
  replaceMarketSubscriptions('a', [SOL, BASE]);
  const rpc = new SolanaRpcClient(['http://127.0.0.1:1']);
  t.mock.method(rpc, 'getFwMint', async () => ({ rawAmount: 1n, programId: SPL_TOKEN_PROGRAM_ID, slot: 1, withheldAmount: 0n }));
  t.mock.method(rpc, 'getFwHolderPages', async function* () {
    // Complete supply held by an off-curve vault: an exact 0%, not a missing FW sample.
    yield { accounts: [{ address: SOL.address, owner: '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1', amount: 1n }],
      slot: 1, paginationKey: null, withheldAmount: 0n };
  });
  await solanaFwSweep(rpc);
  await solanaFwSweep(rpc); // The removed subscription must not produce a second observation.

  const blockSec = Math.floor(at / 1000);
  await evmFwSweep('base', {
    configured: () => true,
    holders: async function* () { yield { addresses: ['0x0000000000000000000000000000000000000002'], state: 'end' }; },
    age: async () => ({ hash: `0x${'a'.repeat(64)}`, exact: true }),
    snapshot: async () => ({ blockNumber: 1, blockHash: `0x${'b'.repeat(64)}`, timestampSec: blockSec,
      supply: async () => 1n, balances: async () => [1n], code: async () => '0x',
      verifySender: async () => ({ timestampSec: blockSec, nonce: 0n }), nonceBefore: async () => null,
      verifyCanonical: async () => true }),
  });

  const provider = new MockProvider();
  t.mock.method(provider, 'metric', async () => ({ nansenFreshPct: 34 }));
  await metricSweep(provider, 'gini', 60_000, [SOL]);
  cacheGmgnFw(SOL.address, SOL.chain, at, 42);
}

interface FeedPayload {
  observations: AlertMetricObservation[];
  nextId: number;
}

interface ApiFeedRead {
  payload: FeedPayload;
  sharedCursor: number;
}

async function readAndAckFeed(dbPath: string, marketPath: string, tokenAmount: number): Promise<ApiFeedRead> {
  open(dbPath, marketPath);
  const db = getDb();
  const ca = SOL.address;
  const walletId = `wallet-${tokenAmount}`;
  db.prepare('INSERT INTO wallets (id, address, name, chain, source) VALUES (?, ?, ?, ?, ?)')
    .run(walletId, `wallet-address-${tokenAmount}`, `watch-${tokenAmount}`, 'sol', 'watch');
  db.prepare('INSERT INTO wallet_token_state (wallet_id, ca, chain, token_amount) VALUES (?, ?, ?, ?)')
    .run(walletId, ca, 'sol', tokenAmount);
  db.prepare(`INSERT INTO wallet_trades (wallet_id, ca, chain, tx, ts, side, source)
    VALUES (?, ?, ?, ?, ?, 'buy', 'watch')`)
    .run(walletId, ca, 'sol', `tx-${tokenAmount}`, Date.now());

  const auth = await createTestAuth();
  auth.deps.monitorToken = 'monitor-feed-secret';
  const server = createApp('shared-alert-feed-test', auth.deps).listen(0);
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test API has no TCP address');
  try {
    const headers = { authorization: 'Bearer monitor-feed-secret' };
    const response = await fetch(`http://127.0.0.1:${address.port}/api/monitor/alerts`, { headers });
    assert.equal(response.status, 200);
    const payload = await response.json() as FeedPayload;
    const first = payload.observations[0];
    assert.ok(first);
    const page = await fetch(`http://127.0.0.1:${address.port}/api/monitor/alerts?afterId=${first.id}&limit=2`, { headers });
    assert.equal(page.status, 200);
    const next = await page.json() as FeedPayload;
    assert.deepEqual(next.observations, payload.observations.slice(1, 3));
    assert.equal(next.nextId, next.observations[1]?.id);

    const ack = await fetch(`http://127.0.0.1:${address.port}/api/monitor/alerts/ack`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ throughId: payload.nextId }),
    });
    const replay = await fetch(
      `http://127.0.0.1:${address.port}/api/monitor/alerts?afterId=${payload.nextId}`,
      { headers },
    );
    assert.equal(replay.status, 200);
    assert.deepEqual((await replay.json() as FeedPayload).observations, [], 're-poll does not re-import an acknowledged source row');
    assert.equal(ack.status, 204);
    return { payload, sharedCursor: sharedAlertMetricImportCursor() };
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
    getDb().close();
  }
}

test('A imports every FW source once with its measured metadata and compacts only after acknowledgement', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'signal-scan-shared-alert-'));
  let market: ReturnType<typeof getDb> | undefined;
  try {
    const marketPath = join(dir, 'market.db');
    open(marketPath);
    market = getDb();
    const at = Date.now();
    t.mock.method(Date, 'now', () => at);
    market.prepare(`INSERT INTO token_state (ca, chain, supply, symbol, holders, market_cap, fetched_at)
      VALUES (?, 'sol', 1_000, 'SHARED', 612, 72_000, ?)`).run(SOL.address, at);
    // A wallet event advances the shared import cursor without consuming an A feed ID.
    appendAlertMetricObservation(market, SOL.address, 'sol', 'trackerBuy', 100, at);
    await collectFresh(t, at);
    appendAlertMetricObservation(market, SOL.address, 'sol', 't100', 1.5, at);
    market.prepare("UPDATE token_state SET holders=1, market_cap=1 WHERE ca=? AND chain='sol'").run(SOL.address);

    const a = await readAndAckFeed(join(dir, 'a.db'), marketPath, 10);
    assert.ok(a.sharedCursor > a.payload.nextId, 'gateway acknowledgement uses the source cursor, not the A feed ID');
    open(marketPath);
    const gatewayA = getDb();
    assert.equal(acknowledgeMarketAlertDelivery('a', a.sharedCursor), true);
    assert.equal((gatewayA.prepare('SELECT COUNT(*) AS n FROM alert_metric_observations').get() as { n: number }).n, 0,
      'A acknowledgement compacts source events on single-caller gateway');
    gatewayA.close();

    assert.deepEqual(a.payload.observations.map(({ ca, chain, metric, value, snapshot, origin, responseAt }) =>
      [ca, chain, metric, snapshot.freshSource, value, snapshot.trackedHoldingPct, origin, responseAt]), [
      [SOL.address, 'sol', 'fresh', 'solanaFw', 0, 1, 'market', at],
      [BASE.address, 'base', 'fresh', 'evmFw', 100, null, 'market', Math.floor(at / 1000) * 1000],
      [SOL.address, 'sol', 'fresh', 'nansen', 34, 1, 'market', at],
      [SOL.address, 'sol', 'fresh', 'gmgn', 42, 1, 'market', at],
      [SOL.address, 'sol', 't100', undefined, 1.5, 1, 'market', at],
    ]);
    const native = a.payload.observations[0]!.snapshot;
    assert.deepEqual([native.freshPct, native.holders, native.marketCap, native.symbol, native.capturedAt],
      [0, 612, 72_000, 'SHARED', at], 'import enriches holdings, not the measurement-time snapshot');
  } finally {
    market?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
