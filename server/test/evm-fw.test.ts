import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test, type TestContext } from 'node:test';
import { config } from '../src/config.js';
import { getAlertMetricObservations, getDb, getMetricPollCache, insertTrackedCa, open } from '../src/db.js';
import { fetchEvmFw, evmFwSweep } from '../src/evm-fw.js';
import { EVM_FW_CACHE_KIND, getPreferredEvmFw } from '../src/evm-fw-policy.js';
import { createLogger, log } from '../src/log.js';
import { HttpError } from '../src/ratelimit/types.js';
import { FwAlchemyBudgetExceeded } from '../src/providers/evm-fw-budget.js';
import { FwIndexerThrottle, vendorFor, type HolderPage } from '../src/providers/evm-fw-indexer.js';
import { cachedAgeProofs, saveAgeProofs } from '../src/evm-fw-store.js';
import { EVM_CHAINS, type EvmChain as EvmFwChain } from '../src/shared/chain.js';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const ca = addr(900), a = addr(10), b = addr(11), c = addr(12), pool = addr(13), dust = addr(14);
const hash = (address: string) => `0x${address.slice(2).padStart(64, '0')}`;
const day = 86_400;
const asOf = Math.floor(Date.now() / 1000) - 90;

function captureFwLogs(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(log, 'info', createLogger({ level: 'info', dedupeMs: 60_000, sink: line => lines.push(line) }).info);
  const events = () => lines.filter(line => line.includes('[evm-fw] ')).map(line => JSON.parse(line.split('[evm-fw] ')[1]));
  return { lines, events };
}

beforeEach(t => {
  const saved = { fwWalletAgeDays: config.fwWalletAgeDays, evmFwIntervalMs: config.evmFwIntervalMs, evmFwMode: config.evmFwMode };
  t.after(() => { Object.assign(config, saved); });
  Object.assign(config, { fwWalletAgeDays: 30, evmFwIntervalMs: 10_800_000 });
});

async function* holderPages(...pages: HolderPage[]) { yield* pages; }

function provider(amounts: Record<string, bigint | null>, supply: bigint, timestampSec = asOf) {
  const block = {
    blockNumber: 999, timestampSec, blockHash: hash(ca),
    supply: async (_ca: string) => supply,
    balances: async (_ca: string, addresses: string[]) => addresses.map(address => amounts[address]),
    code: async (address: string): Promise<string> => address === pool ? '0x6000' : '0x',
    verifySender: async (_hash: string, address: string): Promise<{ timestampSec: number; nonce: bigint } | null> => {
      if (address === a) return { timestampSec: timestampSec - 31 * day + 1, nonce: 0n };
      if (address === b) return { timestampSec: timestampSec - 31 * day, nonce: 543n };
      return { timestampSec: timestampSec - day, nonce: 0n };
    },
    nonceBefore: async (_address: string, _cutoff: number): Promise<bigint | null> => null,
    verifyCanonical: async () => true,
  };
  const deps = {
    snapshot: async (_chain: EvmFwChain) => block,
    holders: () => holderPages({ addresses: Object.keys(amounts), state: 'end' }),
    age: async (_chain: EvmFwChain, address: string): Promise<{ hash: string; exact: boolean } | null> => ({ hash: hash(address), exact: false }),
    configured: (_chain: EvmFwChain) => true,
  };
  return { block, deps };
}

test('every EVM chain weights finalized balances against total supply with the Solana share and whole-day boundaries', async () => {
  open(':memory:');
  const unit = 10n ** 30n;
  const { deps } = provider({ [a]: 30_000n * unit, [b]: 50_000n * unit, [c]: unit, [dust]: unit - 1n,
    [pool]: 19_997n * unit + 1n, [addr(0)]: unit }, 100_000n * unit);
  deps.holders = () => holderPages({ addresses: [a, b, c, dust, pool, addr(0), a.toUpperCase().replace('0X', '0x')], state: 'end' });
  const firstLookup = new Map<EvmFwChain, string>();
  const age = deps.age;
  deps.age = (chain, address) => {
    if (!firstLookup.has(chain)) firstLookup.set(chain, address);
    return age(chain, address);
  };
  for (const chain of EVM_CHAINS) {
    const sample = await fetchEvmFw(chain, ca, deps);
    assert.equal(firstLookup.get(chain), b, 'largest finalized balance first, not index response order');
    assert.deepEqual([sample.pct, sample.freshWallets, sample.checkedWallets, sample.coveragePct], [30.001, 2, 3, 100]);
    assert.equal(sample.freshSupplyRaw, (30_001n * unit).toString());
    assert.equal(sample.totalSupplyRaw, (100_000n * unit).toString());
    assert.equal(sample.unresolvedSupplyPct, 0);
  }
});

test('age cache is chain-scoped, recomputes whole days, and never turns a non-first recent sighting into fresh', async () => {
  open(':memory:');
  const { block, deps } = provider({ [a]: 100n }, 100n);
  assert.equal((await fetchEvmFw('base', ca, deps)).pct, 100);
  block.verifySender = async () => ({ timestampSec: asOf - day, nonce: 24n });
  deps.age = async () => ({ hash: hash(a), exact: true }); // indexer's first result is not nonce-zero evidence
  const incomplete = await fetchEvmFw('eth', ca, deps);
  assert.equal(incomplete.pct, null);
  assert.equal(incomplete.unresolvedSupplyPct, 100);
  block.timestampSec++;
  deps.age = async () => { throw new Error('cached exact first tx should not need new history'); };
  assert.equal((await fetchEvmFw('base', ca, deps)).pct, 0); // now exactly day 31
});

test('a delegated EOA with a recent signed witness and zero pre-cutoff nonce is fresh only for that cutoff', async () => {
  open(':memory:');
  const { block, deps } = provider({ [a]: 1n }, 1n);
  block.code = async () => `0xef0100${pool.slice(2)}`;
  block.verifySender = async () => ({ timestampSec: asOf - day, nonce: 3n });
  block.nonceBefore = async (_, cutoff) => cutoff === asOf - 31 * day + 1 ? 0n : 2n;
  assert.equal((await fetchEvmFw('base', ca, deps)).pct, 100);
  block.timestampSec++;
  assert.equal((await fetchEvmFw('base', ca, deps)).pct, null);
  // A finalized RPC can lag a previous finalized snapshot with the very same block timestamp.
  block.blockNumber--;
  block.nonceBefore = async () => 0n;
  deps.age = async () => null;
  assert.equal((await fetchEvmFw('base', ca, deps)).pct, null);
});

test('an omitted holder, failed balance, receive-only wallet or unverified sender never yields a published zero', async () => {
  open(':memory:');
  const { block, deps } = provider({ [a]: 500n, [b]: null, [c]: 100n }, 1000n);
  deps.holders = () => holderPages({ addresses: [a, b, c], state: 'invalid' });
  const candidate = deps.age;
  deps.age = async (chain, address) => address === c ? null : candidate(chain, address);
  const partial = await fetchEvmFw('robinhood', ca, deps);
  assert.deepEqual([partial.pct, partial.confirmedFreshPct, partial.unseenSupplyPct, partial.unresolvedSupplyPct], [null, 50, 40, 50]);
  block.balances = async () => [500n, 400n, 100n];
  block.verifySender = async () => null;
  const unknown = await fetchEvmFw('robinhood', ca, deps);
  assert.equal(unknown.coveragePct, 100);
  assert.equal(unknown.unresolvedSupplyPct, 50);
  assert.equal(unknown.publishable, false);
});

test('even a truncated address list is sufficient only if unseen raw supply cannot contain one material holder', async () => {
  open(':memory:');
  const unit = 10n ** 25n, supply = 100_000n * unit;
  const { deps, block } = provider({ [a]: supply - unit + 1n }, supply);
  deps.holders = () => holderPages({ addresses: [a], state: 'invalid' });
  assert.equal((await fetchEvmFw('base', ca, deps)).publishable, true);
  block.balances = async () => [supply - unit]; // exactly the inclusive holder cutoff
  assert.equal((await fetchEvmFw('base', ca, deps)).publishable, false);
});

test('a dust row in a moving ranking cannot hide a later exact-threshold wallet; only proven residual can end paging early', async () => {
  open(':memory:');
  const { deps } = provider({ [a]: 199_997n, [dust]: 1n, [c]: 2n }, 200_000n);
  const asked: string[] = [];
  deps.holders = async function* () {
    yield { addresses: [a, dust], state: 'more' };
    yield { addresses: [a, c], state: 'more' }; // previous page overlaps; never count a twice
    throw Error('no need to fetch another page once remaining supply is below one eligible wallet');
  };
  deps.age = async (_, address) => { asked.push(address); return { hash: hash(address), exact: false }; };
  const sample = await fetchEvmFw('base', ca, deps);
  assert.deepEqual(asked.sort(), [a, c].sort());
  assert.deepEqual([sample.publishable, sample.freshSupplyRaw, sample.checkedWallets, sample.coveragePct], [true, '199999', 2, 100]);
});

test('age cache lookup supports more qualifying wallets than SQLite bind parameters', () => {
  open(':memory:');
  const addresses = Array.from({ length: 33_000 }, (_, i) => addr(i + 1));
  const last = addresses.at(-1)!;
  const proof = { address: last, tx_hash: hash(last), tx_sec: asOf, proven_at_block: 999, exact: 1 as const };
  saveAgeProofs('eth', [proof]);
  assert.deepEqual([...cachedAgeProofs('eth', addresses).values()], [proof]);
});

test('zero supply, stale snapshots, failed lookups and inconsistent/reorged balances do not seed age cache', async () => {
  open(':memory:');
  const { deps, block } = provider({ [a]: 1n }, 0n);
  await assert.rejects(fetchEvmFw('base', ca, deps), /supply/);
  block.supply = async () => 2n;
  block.balances = async () => [3n];
  await assert.rejects(fetchEvmFw('base', ca, deps), /exceed/);
  block.balances = async () => [2n];
  block.verifyCanonical = async () => false;
  await assert.rejects(fetchEvmFw('base', ca, deps), /canonical/);
  block.verifyCanonical = async () => true;
  deps.age = async () => { throw new Error('quota'); };
  await assert.rejects(fetchEvmFw('base', ca, deps), /quota/);
  block.timestampSec -= 3 * day;
  await assert.rejects(fetchEvmFw('base', ca, deps), /Stale/);
  assert.deepEqual(getDb().prepare('SELECT address FROM evm_fw_wallet_age').all(), []);
});

test('a long scan cannot publish or cache new proofs if the snapshot expires before completion', async t => {
  open(':memory:');
  const { block, deps } = provider({ [a]: 1n }, 1n);
  let now = asOf * 1000;
  t.mock.method(Date, 'now', () => now);
  block.verifyCanonical = async () => { now += config.evmFwIntervalMs; return true; };
  await assert.rejects(fetchEvmFw('base', ca, deps), /Stale/);
  assert.equal(cachedAgeProofs('base', [a]).size, 0);
});

test('every qualifying wallet is checked in the same scan, including after earlier unresolved senders', async () => {
  open(':memory:');
  const accounts = Array.from({ length: 501 }, (_, i) => addr(2001 + i));
  const { deps } = provider(Object.fromEntries(accounts.map(address => [address, 1n])), 501n);
  deps.age = async (_, address) => address === accounts.at(-1) ? { hash: hash(address), exact: false } : null;
  const first = await fetchEvmFw('bsc', ca, deps);
  assert.deepEqual([first.checkedWallets, first.ageLookups, first.unknownWallets, first.freshSupplyRaw], [501, 501, 500, '1']);
  assert.equal(first.publishable, false);
});

test('a quota interruption retains canonical age proofs for the next sweep, never a half-computed FW point', async t => {
  open(':memory:');
  config.evmFwMode = 'prefer';
  captureFwLogs(t);
  insertTrackedCa({ address: ca, chain: 'eth', note: '' });
  const accounts = Array.from({ length: 300 }, (_, i) => addr(4001 + i));
  const { deps } = provider(Object.fromEntries(accounts.map(wallet => [wallet, 1n])), 300n);
  const lookup = deps.age;
  deps.age = async (chain, wallet) => {
    if (wallet === accounts.at(-1)) throw new HttpError(429, null, 'quota');
    return lookup(chain, wallet);
  };
  await assert.rejects(evmFwSweep('eth', deps), /http_429/);
  assert.equal(getPreferredEvmFw(ca, 'eth', Date.now()), undefined);
  const saved = cachedAgeProofs('eth', accounts).size;
  assert.ok(saved > 0 && saved < accounts.length);
  deps.age = lookup;
  const result = await fetchEvmFw('eth', ca, deps);
  assert.deepEqual([result.pct, result.ageLookups], [100, accounts.length - saved]);
});

test('sweep honors mode, credentials and reservation, retaining only verified history after a partial or failed scan', async t => {
  open(':memory:');
  const { lines, events } = captureFwLogs(t);
  insertTrackedCa({ address: ca, chain: 'base', note: '' });
  const { block, deps } = provider({ [a]: 100n }, 100n);
  const read = () => getMetricPollCache(ca, 'base', EVM_FW_CACHE_KIND);
  let now = asOf * 1000 + 1_000;
  t.mock.method(Date, 'now', () => now);
  config.evmFwMode = 'off';
  await evmFwSweep('base', deps);
  assert.equal(lines.length, 0, 'off must consume neither a reservation nor scan telemetry');
  config.evmFwMode = 'shadow';
  deps.configured = () => false;
  await evmFwSweep('base', deps);
  assert.deepEqual(events().map(e => [e.event, e.reason, e.due]), [['evm_fw_health', 'missing_candidate_source', 1]]);
  assert.equal(read(), undefined);
  deps.configured = () => true;
  await evmFwSweep('base', deps);
  const history = [{ t: asOf * 1000, value: 100, publishable: true }];
  assert.deepEqual(JSON.parse(read()!.response_json!).history, history);
  const visible = () => getPreferredEvmFw(ca, 'base', Date.now())?.pct;
  assert.equal(visible(), undefined, 'shadow scan must not replace the display source');
  config.evmFwMode = 'prefer';
  assert.equal(visible(), 100, 'the reader must accept the measured sample produced by the sweep');
  const full = read()!.response_json;
  now = asOf * 1000 + config.evmFwIntervalMs - 1;
  block.timestampSec = Math.floor(now / 1000);
  block.blockNumber++;
  block.blockHash = hash(b);
  block.balances = async () => [90n];
  await evmFwSweep('base', deps);
  assert.equal(read()!.response_at, asOf * 1000);
  now++;
  await evmFwSweep('base', deps);
  assert.equal(read()!.response_json, full, 'a partial is telemetry, not a replacement measurement');
  assert.equal(read()!.response_at, asOf * 1000);
  assert.equal(visible(), undefined, 'the previous sample is overdue');
  const retryAt = read()!.next_allowed_at;
  assert.ok(retryAt > now && retryAt < now + config.evmFwIntervalMs);
  now = retryAt;
  deps.holders = async function* () { throw new HttpError(429, 'secret-header', `https://private.invalid/v2/fixture-key?wallet=${a}`); };
  await assert.rejects(evmFwSweep('base', deps), { message: 'EVM FW scan failed: http_429' });
  assert.deepEqual(getAlertMetricObservations(0, 10).map(o => [o.snapshot.freshSource, o.value, o.responseAt]),
    [['evmFw', 100, asOf * 1000]], 'only the published measurement enters the feed, independently of display preference');
  const scans = events().filter(e => e.event !== 'evm_fw_health');
  assert.deepEqual(scans.map(e => e.event), ['evm_fw_attempt', 'evm_fw_result', 'evm_fw_attempt', 'evm_fw_partial', 'evm_fw_attempt', 'evm_fw_failure']);
  assert.ok(scans.every(e => e.ca === ca && e.chain === 'base' && e.queueMs >= 0));
  assert.deepEqual([scans[1].coveragePct, scans[1].blockNumber, scans[1].ageLookups, scans[1].persisted], [100, 999, 1, true]);
  assert.deepEqual([scans[3].coveragePct, scans[3].partialReasons], [90, ['unseen_material_supply']]);
  assert.deepEqual([scans[5].stage, scans[5].errorClass, scans[5].blockNumber, scans[5].rpc], ['holders', 'http_429', null, []]);
  assert.ok(scans[1].snapshotAgeMs >= 0 && scans[1].elapsedMs >= 0 && scans[1].stageMs.canonical >= 0);
  for (const sensitive of ['fixture-key', 'secret-header', 'private.invalid', a, hash(a), 'ageCursor', 'blockHash']) {
    assert.ok(!lines.join('\n').includes(sensitive), `unexpected telemetry field or value: ${sensitive}`);
  }
  assert.equal(read()!.response_json, full);
  assert.equal(getMetricPollCache(ca, 'base', 'gmgnFw'), undefined);
});

test('with 95 tracked tokens a stalled 40-token BSC lane cannot block two rounds on the other chains', async t => {
  open(':memory:');
  config.evmFwMode = 'prefer';
  const sizes = { base: 3, bsc: 40, eth: 5, robinhood: 47 };
  const { events } = captureFwLogs(t);
  const { deps: base } = provider({ [a]: 100n }, 100n);
  // The same CAs on several networks exercise both the lane key and durable (chain,token) evidence key.
  const first = addr(3000), second = addr(3001);
  for (const chain of EVM_CHAINS) {
    for (let i = 0; i < sizes[chain]; i++) insertTrackedCa({ address: addr(3000 + i), chain, note: '' });
  }
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  const deps = { ...base, holders: async function* (chain: EvmFwChain, token: string) {
    if (chain === 'bsc' && token === first) await blocked;
    yield* base.holders();
  } };
  const slow = evmFwSweep('bsc', deps);
  try {
    const others = EVM_CHAINS.filter(c => c !== 'bsc');
    for (const token of [first, second]) {
      await Promise.all(others.map(chain => evmFwSweep(chain, deps)));
      for (const chain of others) assert.equal(getPreferredEvmFw(token, chain, Date.now())?.pct, 100);
    }
    await evmFwSweep('bsc', deps); // A re-entrant tick on the same lane cannot claim the next token.
    assert.equal(getMetricPollCache(second, 'bsc', EVM_FW_CACHE_KIND), undefined);
    assert.equal(getPreferredEvmFw(first, 'bsc', Date.now()), undefined);
    assert.deepEqual(events().filter(e => e.event === 'evm_fw_attempt' && e.chain === 'bsc').map(e => e.ca), [first]);
  } finally { release(); await slow; }
  assert.equal(getPreferredEvmFw(first, 'bsc', Date.now())?.pct, 100);
  assert.equal(events().filter(e => e.event === 'evm_fw_result' && e.persisted).length, 7);
});

test('missing prerequisites and oldest due backlog are reported periodically without making a request or hot-looping logs', async t => {
  open(':memory:');
  config.evmFwMode = 'shadow';
  const { events } = captureFwLogs(t);
  const { deps } = provider({}, 1n);
  deps.configured = () => false;
  deps.holders = async function* () { throw new Error('unexpected network call'); };
  insertTrackedCa({ address: ca, chain: 'eth', note: '' });
  getDb().prepare('UPDATE tracked_cas SET added_at=?').run(new Date(asOf * 1000).toISOString());
  let now = asOf * 1000 + 3_600_000;
  t.mock.method(Date, 'now', () => now);
  await evmFwSweep('eth', deps);
  now += 60_000;
  await evmFwSweep('eth', deps);
  now += 240_000;
  await evmFwSweep('eth', deps);
  assert.deepEqual(events().map(e => [e.event, e.chain, e.reason, e.due, e.tracked, e.oldestOverdueMs]), [
    ['evm_fw_health', 'eth', 'missing_candidate_source', 1, 1, 3_600_000],
    ['evm_fw_health', 'eth', 'missing_candidate_source', 1, 1, 3_900_000],
  ]);
  assert.equal(getMetricPollCache(ca, 'eth', EVM_FW_CACHE_KIND), undefined);
});

test('RPC discovery is opt-in and pinned; all qualifying wallets get age evidence without waiting for a later sweep', async t => {
  open(':memory:');
  const { events } = captureFwLogs(t);
  config.evmFwMode = 'prefer';
  insertTrackedCa({ address: ca, chain: 'robinhood', note: '' });
  const accounts = Array.from({ length: 9 }, (_, i) => addr(201 + i));
  const { block, deps: keyed } = provider(Object.fromEntries(accounts.map(wallet => [wallet, 1n])), 9n);
  let enabled = false, hasKey = false;
  const attempts: string[] = [];
  const deps = { ...keyed, configured: () => hasKey, snapshot: async () => { attempts.push('snapshot'); return block; },
    holders: () => { attempts.push('indexer'); return keyed.holders(); },
    rpcDiscovery: { enabled: () => enabled,
      holders: (_chain: EvmFwChain, _ca: string, pinned: unknown) => {
        assert.equal(pinned, block); attempts.push('rpc'); return holderPages({ addresses: accounts, state: 'end' });
      },
      age: async (_chain: EvmFwChain, wallet: string, pinned: unknown) => {
        assert.equal(pinned, block); return { hash: hash(wallet), exact: true };
      },
    } };
  await evmFwSweep('robinhood', deps);
  assert.deepEqual(attempts, []);
  enabled = true;
  await evmFwSweep('robinhood', deps);
  assert.deepEqual(attempts, ['snapshot', 'rpc']);
  const complete = events().find(e => e.event === 'evm_fw_result');
  assert.deepEqual([complete.provider, complete.ageLookups, complete.unknownWallets, complete.partialReasons], ['rpc', 9, 0, []]);
  assert.equal(getPreferredEvmFw(ca, 'robinhood', Date.now())?.pct, 100);
  const nextAt = block.timestampSec * 1000 + config.evmFwIntervalMs;
  t.mock.method(Date, 'now', () => nextAt);
  block.timestampSec = Math.floor(nextAt / 1000);
  block.blockNumber++;
  block.blockHash = hash(b);
  await evmFwSweep('robinhood', deps);
  assert.equal(getPreferredEvmFw(ca, 'robinhood', Date.now())?.pct, 100);
  assert.deepEqual(events().filter(e => e.event === 'evm_fw_result').map(e => [e.provider, e.ageLookups]), [['rpc', 9], ['rpc', 0]]);
  hasKey = true;
  await fetchEvmFw('robinhood', ca, deps);
  assert.deepEqual(attempts.slice(-2), ['indexer', 'snapshot'], 'a configured key wins without burning RPC discovery');
});

test('an empty candidate set is a measured partial, never a published zero', async () => {
  open(':memory:');
  const { deps } = provider({}, 100n);
  const sample = await fetchEvmFw('base', ca, deps);
  assert.deepEqual([sample.publishable, sample.pct, sample.coveragePct, sample.partialReasons],
    [false, null, 0, ['empty_candidates', 'unseen_material_supply']]);
});

test('an overdue rescan keeps its place ahead of newly tracked tokens in the same lane', async t => {
  open(':memory:');
  config.evmFwMode = 'prefer';
  const { events } = captureFwLogs(t);
  const newcomer = addr(901);
  const { block, deps } = provider({ [c]: 100n }, 100n);
  insertTrackedCa({ address: ca, chain: 'bsc', note: '' });
  await evmFwSweep('bsc', deps);
  const now = asOf * 1000 + config.evmFwIntervalMs + 60_000;
  t.mock.method(Date, 'now', () => now);
  insertTrackedCa({ address: newcomer, chain: 'bsc', note: '' });
  getDb().prepare('UPDATE tracked_cas SET added_at=? WHERE address=?').run(new Date(now).toISOString(), newcomer);
  block.timestampSec = Math.floor(now / 1000);
  block.blockNumber++;
  block.blockHash = hash(b);
  await evmFwSweep('bsc', deps);
  assert.equal(getMetricPollCache(ca, 'bsc', EVM_FW_CACHE_KIND)?.response_at, block.timestampSec * 1000);
  assert.equal(getMetricPollCache(newcomer, 'bsc', EVM_FW_CACHE_KIND), undefined);
  await evmFwSweep('bsc', deps);
  assert.equal(getPreferredEvmFw(newcomer, 'bsc', Date.now())?.pct, 100);
  assert.deepEqual(events().filter(e => e.event === 'evm_fw_attempt').map(e => e.ca), [ca, ca, newcomer]);
});

test('daily budget interruption survives reopen without cycling through unserved CAs or holding another chain', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fw-budget-lane-')), path = join(dir, 'market.sqlite');
  open(path);
  t.after(() => { getDb().close(); rmSync(dir, { recursive: true }); });
  config.evmFwMode = 'prefer';
  captureFwLogs(t);
  let now = Date.parse('2026-11-30T10:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const second = addr(901);
  for (const address of [ca, second]) insertTrackedCa({ address, chain: 'bsc', note: '' });
  insertTrackedCa({ address: ca, chain: 'base', note: '' });
  getDb().prepare('UPDATE tracked_cas SET added_at=?').run(new Date(now).toISOString());
  const { block, deps } = provider({ [pool]: 1n }, 1n, now / 1000);
  const attempts: string[] = [];
  const source = { ...deps, holders: async function* (chain: EvmFwChain, token: string) {
    attempts.push(`${chain}:${token}`);
    if (attempts.length === 1) throw new FwAlchemyBudgetExceeded();
    yield* deps.holders();
  } };
  await assert.rejects(evmFwSweep('bsc', source), /budget/);
  getDb().close(); open(path);
  now = Date.parse('2026-11-30T23:59:59Z');
  block.timestampSec = now / 1000;
  await evmFwSweep('bsc', source);
  await evmFwSweep('base', source);
  assert.equal(getMetricPollCache(second, 'bsc', EVM_FW_CACHE_KIND), undefined);
  assert.equal(getPreferredEvmFw(ca, 'base', now)?.pct, 0);
  now += 1_000;
  block.timestampSec++;
  await evmFwSweep('bsc', source);
  await evmFwSweep('bsc', source);
  assert.deepEqual(attempts, [`bsc:${ca}`, `base:${ca}`, `bsc:${second}`, `bsc:${ca}`]);
  assert.equal(getPreferredEvmFw(ca, 'bsc', now)?.updatedAt, now);
  assert.equal(getPreferredEvmFw(second, 'bsc', now)?.updatedAt, now);
});

test('shared indexer quota parks only its own lanes, and removed targets cannot publish a delayed response', async t => {
  open(':memory:');
  config.evmFwMode = 'prefer';
  captureFwLogs(t);
  let now = asOf * 1000, throttle = true;
  const retryAt = now + 900_000;
  t.mock.method(Date, 'now', () => now);
  for (const chain of EVM_CHAINS) insertTrackedCa({ address: ca, chain, note: '' });
  const { block, deps } = provider({ [pool]: 1n }, 1n);
  const calls: string[] = [];
  const source = { ...deps, indexerVendor: vendorFor, holders: async function* (chain: EvmFwChain) {
    calls.push(chain);
    if (throttle && chain !== 'robinhood') throw new FwIndexerThrottle('Chainbase', retryAt);
    if (chain === 'eth') getDb().prepare("UPDATE tracked_cas SET status='inactive' WHERE address=? AND chain=?").run(ca, chain);
    yield* deps.holders();
  } };
  await assert.rejects(evmFwSweep('base', source), /http_429/);
  throttle = false; now = retryAt - 1;
  for (const chain of ['bsc', 'eth', 'robinhood'] as const) await evmFwSweep(chain, source);
  assert.deepEqual(calls, ['base', 'robinhood']);
  assert.equal(getPreferredEvmFw(ca, 'robinhood', now)?.updatedAt, asOf * 1000);
  now++; block.timestampSec = now / 1000;
  for (const chain of ['bsc', 'eth', 'base'] as const) await evmFwSweep(chain, source);
  for (const chain of ['bsc', 'base'] as const) assert.equal(getPreferredEvmFw(ca, chain, now)?.pct, 0);
  assert.equal(getMetricPollCache(ca, 'eth', EVM_FW_CACHE_KIND)?.response_at, null);
});
