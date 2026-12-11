import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { config, DEFAULT_SOLANA_RPC_URL } from '../src/config.js';
import { snapshotRpcKeys } from '../src/providers/rpc-key-inventory.js';
import { EVM_CHAINS } from '../src/shared/chain.js';

const helius = 'https://mainnet.helius-rpc.com/?api-key=fixture-shared';
const solAlchemy = 'https://solana-mainnet.g.alchemy.com/v2/fixture-shared';
const baseAlchemy = 'https://base-mainnet.g.alchemy.com/v2/fixture-shared';
const rotatedAlchemy = 'https://base-mainnet.g.alchemy.com/v2/fixture-rotated';
const generic = 'https://fixture-user:fixture-password@fixture-tenant.example/private-route';

function isolateRpcConfig(t: TestContext): void {
  const upstream = t.mock.method(globalThis, 'fetch', () => { throw new Error('inventory must not contact a provider'); });
  t.after(() => assert.equal(upstream.mock.callCount(), 0));
  const defaults = {
    solanaRpcFile: '', solanaRpcUrl: DEFAULT_SOLANA_RPC_URL,
    baseRpcUrl: '', bscRpcUrl: '', robinhoodRpcUrl: '', ethRpcUrl: '',
  };
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    const saved = config[key];
    t.after(() => { config[key] = saved; });
    config[key] = defaults[key];
  }
  for (const name of ['SOLANA_RPC_URL', 'RPC_HTTP', ...EVM_CHAINS.map(chain => `EVM_FW_${chain.toUpperCase()}_RPC_URL`)]) {
    const saved = process.env[name];
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
    delete process.env[name];
  }
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

test('idle holdings and FW report exact endpoint fingerprints and provider-scoped key identity on all EVM chains', t => {
  isolateRpcConfig(t);
  // Even when explicitly selected as an override, the built-in keyless RPC is not a new key.
  process.env.EVM_FW_ETH_RPC_URL = 'https://ethereum-rpc.publicnode.com/';
  assert.deepEqual(snapshotRpcKeys(), []);

  config.solanaRpcUrl = [DEFAULT_SOLANA_RPC_URL, helius, solAlchemy].join(',');
  config.baseRpcUrl = `${baseAlchemy},${rotatedAlchemy}`;
  config.bscRpcUrl = 'https://bsc.alchemyapi.io/v2/%66ixture-shared';
  config.robinhoodRpcUrl = generic;
  config.ethRpcUrl = 'https://eth-mainnet.g.alchemy.com/?apiKey=fixture-shared';
  for (const chain of EVM_CHAINS) process.env[`EVM_FW_${chain.toUpperCase()}_RPC_URL`] = `https://fixture-${chain}.example`;

  const rows = snapshotRpcKeys();
  assert.deepEqual(rows.map(r => [r.chain, r.endpointIndex, r.vendor, r.endpointId]), [
    ['sol', 2, 'Helius', hash(helius)], ['sol', 3, 'Alchemy', hash(solAlchemy)],
    ['base', 1, 'Alchemy', hash(baseAlchemy)], ['base', 2, 'Alchemy', hash(rotatedAlchemy)],
    ['base', 1, 'RPC', hash('https://fixture-base.example')],
    ['bsc', 1, 'Alchemy', hash(config.bscRpcUrl)], ['bsc', 1, 'RPC', hash('https://fixture-bsc.example')],
    ['robinhood', 1, 'RPC', hash(generic)], ['robinhood', 1, 'RPC', hash('https://fixture-robinhood.example')],
    ['eth', 1, 'Alchemy', hash(config.ethRpcUrl)], ['eth', 1, 'RPC', hash('https://fixture-eth.example')],
  ]);
  const byEndpoint = new Map(rows.map(r => [r.endpointId, r.keyId]));
  const shared = byEndpoint.get(hash(solAlchemy));
  for (const endpoint of [baseAlchemy, config.bscRpcUrl, config.ethRpcUrl]) assert.equal(byEndpoint.get(hash(endpoint)), shared);
  assert.notEqual(byEndpoint.get(hash(helius)), shared, 'same literal issued by a different vendor');
  assert.notEqual(byEndpoint.get(hash(rotatedAlchemy)), shared, 'second credential on the same host');
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['chain', 'endpointId', 'endpointIndex', 'keyId', 'vendor']);
    assert.match(row.keyId, /^[0-9a-f]{64}$/);
  }
  assert.doesNotMatch(JSON.stringify(rows), /fixture|https?:|alchemy\.com|alchemyapi\.io|helius-rpc\.com|private-route/);
});

test('file hot reload changes occurrence slots, not key identity; spoofed vendor hosts stay opaque', t => {
  isolateRpcConfig(t);
  const tmp = mkdtempSync(join(tmpdir(), 'rpc-key-inventory-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  config.solanaRpcFile = join(tmp, 'endpoints');
  // The real loader prepends file entries to an explicit URL, collapsing exact duplicates.
  process.env.SOLANA_RPC_URL = config.solanaRpcUrl = solAlchemy;
  const spoof = 'https://mainnet.helius-rpc.com.fixture.example/?api-key=fixture-shared';
  const fakeAlchemy = 'https://notalchemy.com/v2/fixture-shared';
  writeFileSync(config.solanaRpcFile, [helius, spoof, solAlchemy, fakeAlchemy, helius].join('\n'));
  const initial = snapshotRpcKeys();
  assert.deepEqual(initial.map(r => [r.vendor, r.endpointIndex]), [['Helius', 1], ['RPC', 2], ['Alchemy', 3], ['RPC', 4]]);
  assert.equal(new Set(initial.map(r => r.keyId)).size, 4);

  const sameHeliusKey = 'https://rpc.helius.xyz/?cluster=fixture&api-key=fixture-shared';
  const newHelius = 'https://mainnet.helius-rpc.com/?api-key=fixture-replacement';
  const newGeneric = spoof.replace('fixture-shared', 'fixture-replacement');
  writeFileSync(config.solanaRpcFile, [fakeAlchemy, newGeneric, newHelius, sameHeliusKey].join('\n'));
  const after = snapshotRpcKeys();
  assert.deepEqual(after.map(r => r.endpointId), [fakeAlchemy, newGeneric, newHelius, sameHeliusKey, solAlchemy].map(hash));
  assert.deepEqual(after.map(r => r.endpointIndex), [1, 2, 3, 4, 5]);
  assert.equal(after[0]!.keyId, initial[3]!.keyId);
  assert.equal(after[3]!.keyId, initial[0]!.keyId);
  assert.equal(after[4]!.keyId, initial[2]!.keyId);
  assert.notEqual(after[1]!.keyId, initial[1]!.keyId, 'generic key rotation on one private host');
  assert.notEqual(after[2]!.keyId, initial[0]!.keyId, 'Helius key rotation on one host');
  assert.doesNotMatch(JSON.stringify(after), /fixture|notalchemy|helius\.xyz/);
});
