import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { config } from '../src/config.js';
import { getAlertMetricObservations, getDb, getWalletAges, getMetricPollCache, getTokenState, insertTrackedCa, open, reserveMetricPoll, saveMetricPollResponse } from '../src/db.js';
import { buildTokenDetail } from '../src/detail.js';
import { cacheGmgnFw } from '../src/gmgn-fw.js';
import { updateTokenMetrics } from '../src/ingest.js';
import { SolanaRpcClient, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '../src/providers/solana.js';
import type { FwMint } from '../src/providers/solana-raw.js';
import { readPublicFresh } from '../src/public-export.js';
import { assemblePublicCaSignal, assembleSignals, assembleTrackedCaSignal } from '../src/signals.js';
import { freshPercentageInRange } from '../../src/lib/signalMetrics.js';
import { fetchSolanaFw, isOnCurveAddress, SOLANA_FW_CACHE_KIND, solanaFwRefreshIntervalMs, solanaFwSweep } from '../src/solana-fw.js';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function toBase58(buf: Buffer): string {
  const digits = [0];
  for (const byte of buf) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '';
  for (const byte of buf) {
    if (byte !== 0) break;
    out += '1';
  }
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]];
  return out;
}

function makeOnCurveAddress(): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return toBase58(der.subarray(der.length - 32));
}

const MINT = '5Xd2vr3oY2YDhBeozvsZQto3rLiMzWDDBLadkgQspump';
const FRESH_WALLET = makeOnCurveAddress();
const ESTABLISHED_WALLET = makeOnCurveAddress();
const HIGH_TX_FRESH_WALLET = makeOnCurveAddress();
const HIGH_TX_OLD_WALLET = makeOnCurveAddress();
const KNOWN_CEX_WALLET = '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9';
const DUST_WALLET = makeOnCurveAddress();
const PDA_VAULT = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1'; // Raydium Authority V4 (off-curve PDA)
const DAY = 86_400_000;
const SLOT = 100;
// These fixtures represent a transaction already finalized before any holder request.
const recentSignature = { signature: 'recent', blockTime: Math.floor(Date.now() / 1000) - 1 };

function fwMint(rawAmount: bigint, programId: string = SPL_TOKEN_PROGRAM_ID, withheldAmount = 0n): FwMint {
  return { rawAmount, programId, slot: SLOT, withheldAmount };
}

function setMaxSupplyGap(t: TestContext, value: string | undefined) {
  const key = 'SOLANA_FW_MAX_SUPPLY_GAP_BPS';
  const previous = process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

function accountKey(id: number): string {
  const key = Buffer.alloc(32);
  key[0] = 1;
  key.writeUInt32BE(id, 28);
  return toBase58(key);
}

function oneHolderPage(holdings: Array<[string, bigint]>): SolanaRpcClient['getFwHolderPages'] {
  return async function* (_mint, { slot }) {
    const accounts = holdings.map(([owner, amount], i) => ({ address: accountKey(i), owner, amount }));
    yield { accounts, slot, paginationKey: null, withheldAmount: 0n };
  };
}

function wireHolder(id: number, owner: string, amount: bigint, programId: string = SPL_TOKEN_PROGRAM_ID, withheldAmount = 0n) {
  const info = {
    state: 'initialized', mint: MINT, owner, tokenAmount: { amount: String(amount), decimals: 6 },
    ...(withheldAmount === 0n ? {} : { extensions: [{ extension: 'transferFeeAmount', state: { withheldAmount: String(withheldAmount) } }] }),
  };
  return {
    pubkey: accountKey(id),
    account: { owner: programId, executable: false, data: {
      program: programId === SPL_TOKEN_PROGRAM_ID ? 'spl-token' : 'spl-token-2022', parsed: { type: 'account', info },
    } },
  };
}

function wirePage(accounts: readonly unknown[], paginationKey: string | null | undefined) {
  return { context: { slot: SLOT }, value: { accounts, paginationKey, count: accounts.length } };
}

function serveHolderPages(t: TestContext, ...pages: unknown[]) {
  const calls: Array<[string, string | undefined]> = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    const result = pages[calls.length];
    calls.push([method, params?.[1]?.paginationKey]);
    if (result instanceof Response) return result;
    return Response.json(method === 'getProgramAccountsV2' && result !== undefined
      ? { jsonrpc: '2.0', id, result }
      : { jsonrpc: '2.0', id, error: { code: -32602, message: 'No matching fixture page' } });
  });
  return calls;
}

test('isOnCurveAddress distinguishes Ed25519 wallets from off-curve PDAs', () => {
  assert.equal(isOnCurveAddress(FRESH_WALLET), true);
  assert.equal(isOnCurveAddress(ESTABLISHED_WALLET), true);
  assert.equal(isOnCurveAddress(PDA_VAULT), false);
  assert.equal(isOnCurveAddress('not-base58'), false);
  assert.equal(isOnCurveAddress('111'), false);
});

test('dashboard retains the last successful Solana FW at expiry and during a scan, until replaced', (t) => {
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  open(':memory:');
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  updateTokenMetrics(MINT, 'sol', { holders: 2_826 });
  const at = Date.parse('2026-11-30T12:54:05Z');
  const due = at + config.solanaFwIntervalMs;
  let now = due - 1;
  t.mock.method(Date, 'now', () => now);
  const history = [{ t: at - 1_000, value: 10 }, { t: at, value: 18.03 }];
  const row = () => assembleTrackedCaSignal(MINT, 'sol')?.gmgnFw;
  assert.equal(row(), undefined, 'no successful scan is not a zero');
  saveMetricPollResponse(MINT, 'sol', SOLANA_FW_CACHE_KIND, at, due, { dasPages: 2, history });
  assert.equal(row()?.current, true);
  now = due;
  const stale = { pct: 18.03, updatedAt: at, current: false, history };
  assert.deepEqual(assembleSignals(now, true).find(s => s.ca === MINT)?.gmgnFw, stale);
  assert.ok(reserveMetricPoll(MINT, 'sol', SOLANA_FW_CACHE_KIND, now, config.solanaFwIntervalMs).claimed);
  assert.deepEqual(row(), stale);
  assert.equal(freshPercentageInRange(row(), '10', '25'), false);
  assert.equal(assemblePublicCaSignal(MINT, 'sol', now)?.gmgnFw, undefined);
  const detail = buildTokenDetail(MINT, 'sol', 'gmgn');
  assert.equal(detail?.gmgnFreshPct, stale.pct);
  assert.equal(detail.gmgnFreshCurrent, false);
  assert.equal(detail.gmgnFreshUpdatedAt, at);
  now += 1_000;
  const nextHistory = [...history, { t: now, value: 0 }];
  saveMetricPollResponse(MINT, 'sol', SOLANA_FW_CACHE_KIND, now, now + config.solanaFwIntervalMs, { history: nextHistory });
  assert.deepEqual(row(), { pct: 0, current: true, updatedAt: now, history: nextHistory });
  assert.equal(freshPercentageInRange(row(), '0', '0'), true);
});

test('an overdue Solana FW does not displace a current provider or leak from shadow mode', (t) => {
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  open(':memory:');
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const now = Date.now();
  const at = now - config.solanaFwIntervalMs;
  const row = () => assembleTrackedCaSignal(MINT, 'sol', now)?.gmgnFw;
  saveMetricPollResponse(MINT, 'sol', SOLANA_FW_CACHE_KIND, at, now, { history: [{ t: at, value: 18 }] });
  assert.equal(assembleTrackedCaSignal(MINT, 'sol', at - 1)?.gmgnFw, undefined, 'future measurement');
  config.solanaFwMode = 'shadow';
  assert.equal(row(), undefined);
  config.solanaFwMode = 'prefer';
  cacheGmgnFw(MINT, 'sol', at - config.pollSetupMs, 6);
  assert.equal(row()?.pct, 18, 'older GMGN history must not hide the last Solana reading');
  cacheGmgnFw(MINT, 'sol', now, 8);
  assert.equal(row()?.pct, 8);
  assert.equal(row()?.current, true);
});

test('partial native Solana FW is not an exact dashboard, detail or export reading', t => {
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  open(':memory:');
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  updateTokenMetrics(MINT, 'sol', { holders: 100 });
  const state = getTokenState(MINT, 'sol')!;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const history = [{ t: now - 2_000, value: 23 }, { t: now, value: 0.05520663309550451 }];
  saveMetricPollResponse(MINT, 'sol', SOLANA_FW_CACHE_KIND, now, now + config.solanaFwIntervalMs,
    { history, unresolvedSupplyPct: 0.002873160162159595 });

  function checkReading(at: number | undefined, pct: number | undefined) {
    for (const row of [assembleTrackedCaSignal(MINT, 'sol', now), assemblePublicCaSignal(MINT, 'sol', now)]) {
      assert.ok(row);
      assert.equal(row.gmgnFw?.pct, pct);
      assert.equal(row.gmgnFw?.updatedAt, at);
      assert.ok(!row.gmgnFw?.history.some(point => point.t === now));
    }
    const detail = buildTokenDetail(MINT, 'sol', 'gmgn');
    assert.ok(detail);
    assert.equal(detail.gmgnFreshPct, pct);
    assert.equal(detail.gmgnFreshUpdatedAt, at);
    assert.deepEqual(readPublicFresh(state, now), at === undefined ? undefined : { t: at, value: pct });
  }
  checkReading(undefined, undefined); // Do not promote an earlier point of unverified coverage either.
  cacheGmgnFw(MINT, 'sol', now - 1_000, 0);
  checkReading(now - 1_000, 0); // A separately measured zero remains valid.
});

test('solanaFwSweep batches RPC, paginates high-tx wallets until 30d/end, and logs credits/duration', async (t) => {
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  open(':memory:');
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const now = Date.now();
  cacheGmgnFw(MINT, 'sol', now - 1000, 44);

  let batchCalls = 0;
  let singleCalls = 0;
  const mockRpc = {
    getFwMint: async () => fwMint(1_000_000_000n),
    getFwHolderPages: oneHolderPage([
      [FRESH_WALLET, 150_000_000n],         // 15%
      [ESTABLISHED_WALLET, 450_000_000n],   // 45%
      [HIGH_TX_FRESH_WALLET, 100_000_000n], // 10% (1,200 txs all <=30d -> fresh)
      [HIGH_TX_OLD_WALLET, 50_000_000n],    // 5% (page 2 crosses >30d -> established)
      [KNOWN_CEX_WALLET, 50_000_000n],      // 5% (allowlisted -> 0 RPC, not in DB)
      [DUST_WALLET, 5_000n],                // 0.0005% (< 0.001% -> skipped)
      [PDA_VAULT, 199_995_000n],            // ~20% (off-curve PDA -> skipped)
    ]),
    async getSignaturesForAddressBatch(addresses: string[]) {
      batchCalls++;
      const out = new Map<string, Array<{ signature: string; blockTime: number | null }> | null>();
      for (const address of addresses) {
        if (address === FRESH_WALLET) {
          out.set(address, [{ signature: 'sig1', blockTime: Math.floor((now - 5 * DAY) / 1000) }]);
        } else if (address === ESTABLISHED_WALLET) {
          out.set(address, [{ signature: 'sig2', blockTime: Math.floor((now - 90 * DAY) / 1000) }]);
        } else if (address === HIGH_TX_FRESH_WALLET || address === HIGH_TX_OLD_WALLET) {
          out.set(address, Array.from({ length: 1000 }, (_, i) => ({
            signature: `${address}_p1_${i}`,
            blockTime: Math.floor((now - 2 * DAY) / 1000),
          })));
        }
      }
      return out;
    },
    async getSignaturesForAddress(address: string) {
      singleCalls++;
      if (address === HIGH_TX_FRESH_WALLET) {
        return [{ signature: 'fresh_oldest', blockTime: Math.floor((now - 10 * DAY) / 1000) }];
      }
      if (address === HIGH_TX_OLD_WALLET) {
        return Array.from({ length: 1000 }, (_, i) => ({
          signature: `old_p2_${i}`,
          blockTime: Math.floor((now - 45 * DAY) / 1000),
        }));
      }
      return [];
    },
  } as unknown as SolanaRpcClient;

  config.solanaFwMode = 'prefer';
  await solanaFwSweep(mockRpc);

  const row = getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND);
  assert.ok(row?.response_at != null);
  const payload = JSON.parse(row.response_json ?? '{}') as {
    pct: number;
    freshWallets: number;
    checkedWallets: number;
    highTxWallets: number;
    extraSigPages: number;
    holderPages: number;
    rpcCalls: number;
    credits: number;
    durationMs: number;
  };
  assert.equal(payload.pct, 25);
  assert.equal(payload.freshWallets, 2);
  assert.equal(payload.checkedWallets, 4);
  assert.equal(payload.highTxWallets, 2);
  assert.equal(payload.extraSigPages, 2);
  assert.equal(payload.holderPages, 1);
  assert.equal(payload.rpcCalls, 1 + 1 + 1 + 2); // mint, holder page, one age batch, two signature pages
  assert.equal(payload.credits, 1 + 1 + 4 + 2); // batched ages still cost one credit per wallet
  assert.ok(payload.durationMs >= 0);
  assert.equal(batchCalls, 1);
  assert.equal(singleCalls, 2);

  const ages = getWalletAges([FRESH_WALLET, ESTABLISHED_WALLET, HIGH_TX_FRESH_WALLET, HIGH_TX_OLD_WALLET, KNOWN_CEX_WALLET]);
  assert.ok(ages.get(FRESH_WALLET)?.firstTxMs != null);
  assert.equal(ages.get(FRESH_WALLET)?.established, false);
  assert.ok(ages.get(ESTABLISHED_WALLET)?.firstTxMs != null);
  assert.ok(ages.get(HIGH_TX_FRESH_WALLET)?.firstTxMs != null);
  assert.equal(ages.get(HIGH_TX_FRESH_WALLET)?.established, false);
  assert.equal(ages.get(HIGH_TX_OLD_WALLET)?.established, true);
  assert.equal(ages.get(HIGH_TX_OLD_WALLET)?.firstTxMs, null);
  assert.equal(ages.has(KNOWN_CEX_WALLET), false);

  const cached = await fetchSolanaFw(MINT, mockRpc);
  assert.equal(cached.pct, payload.pct);
  assert.equal(cached.uncachedWallets, 0);
  assert.equal(cached.rpcCalls, 2);
  assert.equal(cached.credits, 2);
  assert.equal(batchCalls, 1);
  assert.equal(singleCalls, 2);

  const signal = assembleSignals(now + 100, true).find((s) => s.ca === MINT);
  assert.equal(signal?.gmgnFw?.pct, 25);
});

test('fwWalletAgeDays controls both fresh cutoff and high-tx early stop', async (t) => {
  const mode = config.solanaFwMode;
  const ageDays = config.fwWalletAgeDays;
  t.after(() => {
    config.solanaFwMode = mode;
    config.fwWalletAgeDays = ageDays;
  });
  open(':memory:');
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const now = Date.now();
  let singleCalls = 0;

  const mockRpc = {
    getFwMint: async () => fwMint(1_000_000_000n),
    getFwHolderPages: oneHolderPage([
      [FRESH_WALLET, 200_000_000n],         // 20% (5 days old)
      [HIGH_TX_FRESH_WALLET, 300_000_000n], // 30% (1000 txs, oldest on p1 is 10d old)
      [PDA_VAULT, 500_000_000n],
    ]),
    async getSignaturesForAddressBatch(addresses: string[]) {
      const out = new Map<string, Array<{ signature: string; blockTime: number | null }> | null>();
      for (const address of addresses) {
        if (address === FRESH_WALLET) {
          out.set(address, [{ signature: 'sig1', blockTime: Math.floor((now - 5 * DAY) / 1000) }]);
        } else if (address === HIGH_TX_FRESH_WALLET) {
          out.set(address, Array.from({ length: 1000 }, (_, i) => ({
            signature: `p1_${i}`,
            blockTime: Math.floor((now - 10 * DAY) / 1000),
          })));
        }
      }
      return out;
    },
    async getSignaturesForAddress() {
      singleCalls++;
      return [];
    },
  } as unknown as SolanaRpcClient;

  config.solanaFwMode = 'prefer';
  config.fwWalletAgeDays = 7;
  await solanaFwSweep(mockRpc);

  const row = getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND);
  const payload = JSON.parse(row?.response_json ?? '{}') as { pct: number; freshWallets: number; highTxWallets: number; extraSigPages: number };
  // FRESH_WALLET (5d <= 7d) counts; HIGH_TX_FRESH_WALLET (10d > 7d) stops at page 1 with 0 extra RPC calls.
  assert.equal(payload.pct, 20);
  assert.equal(payload.freshWallets, 1);
  assert.equal(payload.highTxWallets, 1);
  assert.equal(payload.extraSigPages, 0);
  assert.equal(singleCalls, 0);
});

test('a full signature page at 30.5 days needs more history; exactly 31 days proves a wallet old', async t => {
  open(':memory:');
  const days = config.fwWalletAgeDays;
  t.after(() => { config.fwWalletAgeDays = days; });
  config.fwWalletAgeDays = 30;
  const now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => now);
  const fullPage = (ageDays: number) => Array.from({ length: 1000 }, (_, i) => ({
    signature: `sig-${i}`, blockTime: (now - ageDays * DAY) / 1000,
  }));
  const firstTxMs = now - 31 * DAY + 1000;
  const continuations: string[] = [];
  const rpc = {
    getFwMint: async () => fwMint(100n),
    getFwHolderPages: oneHolderPage([[FRESH_WALLET, 60n], [ESTABLISHED_WALLET, 40n]]),
    getSignaturesForAddressBatch: async () => new Map([
      [FRESH_WALLET, fullPage(30.5)], [ESTABLISHED_WALLET, fullPage(31)],
    ]),
    getSignaturesForAddress: async (address: string) => {
      continuations.push(address);
      return [{ signature: 'first', blockTime: firstTxMs / 1000 }];
    },
  } as unknown as SolanaRpcClient;
  const result = await fetchSolanaFw(MINT, rpc);
  assert.equal(result.pct, 60);
  assert.deepEqual(continuations, [FRESH_WALLET]);
  const ages = getWalletAges([FRESH_WALLET, ESTABLISHED_WALLET]);
  assert.deepEqual(ages.get(FRESH_WALLET), { address: FRESH_WALLET, firstTxMs, established: false });
  assert.deepEqual(ages.get(ESTABLISHED_WALLET), { address: ESTABLISHED_WALLET, firstTxMs: null, established: true });
});

test('resolveHighTxWallet caps extra pages at 10 and marks wallet established', async (t) => {
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  open(':memory:');
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const now = Date.now();
  let singleCalls = 0;
  const signatureLimits: Array<number | undefined> = [];

  const mockRpc = {
    getFwMint: async () => fwMint(1_000_000_000n),
    getFwHolderPages: oneHolderPage([[HIGH_TX_FRESH_WALLET, 500_000_000n], [PDA_VAULT, 500_000_000n]]),
    async getSignaturesForAddressBatch(addresses: string[], limit?: number) {
      signatureLimits.push(limit);
      const out = new Map<string, Array<{ signature: string; blockTime: number | null }> | null>();
      for (const address of addresses) {
        out.set(address, Array.from({ length: 1000 }, (_, i) => ({
          signature: `p1_${i}`,
          blockTime: Math.floor((now - 1 * DAY) / 1000),
        })));
      }
      return out;
    },
    async getSignaturesForAddress(_address: string, options: { limit?: number }) {
      signatureLimits.push(options.limit);
      singleCalls++;
      return Array.from({ length: 1000 }, (_, i) => ({
        signature: `extra_${singleCalls}_${i}`,
        blockTime: Math.floor((now - 2 * DAY) / 1000),
      }));
    },
  } as unknown as SolanaRpcClient;

  config.solanaFwMode = 'prefer';
  await solanaFwSweep(mockRpc);

  const row = getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND);
  const payload = JSON.parse(row?.response_json ?? '{}') as { pct: number; freshWallets: number; extraSigPages: number };
  assert.equal(singleCalls, 10);
  assert.deepEqual(signatureLimits, Array(11).fill(1000));
  assert.equal(payload.extraSigPages, 10);
  assert.equal(payload.pct, 0);
  assert.equal(payload.freshWallets, 0);
  const ages = getWalletAges([HIGH_TX_FRESH_WALLET]);
  assert.equal(ages.get(HIGH_TX_FRESH_WALLET)?.established, true);
  assert.equal(ages.get(HIGH_TX_FRESH_WALLET)?.firstTxMs, null);
});

test('Solana FW combines split accounts before the inclusive cutoff and finds a new owner past 5,000 accounts', async t => {
  open(':memory:');
  const cutoff = 100_000_000_000_000n;
  const supply = cutoff * 100_000n;
  const lateBalance = 9_007_199_254_740_993n;
  const lookedUp: string[] = [];
  const rpc = new SolanaRpcClient(['https://v2-fixture.invalid']);
  t.mock.method(rpc, 'getFwMint', async () => fwMint(supply));
  const first = Array.from({ length: 5000 }, (_, id) => {
    if (id === 0) return wireHolder(id, FRESH_WALLET, cutoff - 1n);
    if (id === 1) return wireHolder(id, DUST_WALLET, cutoff - 1n);
    return wireHolder(id, KNOWN_CEX_WALLET, 1n);
  });
  const excluded = supply - cutoff - (cutoff - 1n) - lateBalance - BigInt(first.length - 2);
  const calls = serveHolderPages(t, wirePage(first, 'next'), wirePage([
    wireHolder(5000, FRESH_WALLET, 1n),
    wireHolder(5001, HIGH_TX_FRESH_WALLET, lateBalance),
    wireHolder(5002, PDA_VAULT, excluded),
  ], null));
  t.mock.method(rpc, 'getSignaturesForAddressBatch', async (addresses: string[], limit?: number) => {
    assert.equal(limit, 1000);
    lookedUp.push(...addresses);
    return new Map(addresses.map(address => [address, [recentSignature]]));
  });
  const sample = await fetchSolanaFw(MINT, rpc);
  assert.deepEqual(calls, [['getProgramAccountsV2', undefined], ['getProgramAccountsV2', 'next']]);
  assert.deepEqual(lookedUp.sort(), [FRESH_WALLET, HIGH_TX_FRESH_WALLET].sort());
  assert.equal(sample.holderPages, 2);
  assert.equal(sample.credits, 1 + 2 + 2);
  assert.equal(sample.checkedWallets, 2);
  assert.equal(sample.freshWallets, 2);
  assert.equal(sample.pct, Number((cutoff + lateBalance) * 100n) / Number(supply));
});

test('Token-2022 fees on the mint and on different pages reconcile supply without becoming wallet balances', async t => {
  open(':memory:');
  const rpc = new SolanaRpcClient(['https://v2-fixture.invalid']);
  t.mock.method(rpc, 'getFwMint', async () => fwMint(10_000_000n, TOKEN_2022_PROGRAM_ID, 100_000n));
  serveHolderPages(t, wirePage([
    wireHolder(0, FRESH_WALLET, 2_500_000n, TOKEN_2022_PROGRAM_ID, 200_000n),
  ], 'next'), wirePage([
    wireHolder(1, DUST_WALLET, 99n, TOKEN_2022_PROGRAM_ID, 300_000n), // one raw unit below the cutoff
    wireHolder(2, KNOWN_CEX_WALLET, 6_899_901n, TOKEN_2022_PROGRAM_ID),
  ], null));
  const lookedUp: string[] = [];
  t.mock.method(rpc, 'getSignaturesForAddressBatch', async (addresses: string[]) => {
    lookedUp.push(...addresses);
    return new Map(addresses.map(address => [address, [recentSignature]]));
  });
  const sample = await fetchSolanaFw(MINT, rpc);
  assert.deepEqual(lookedUp, [FRESH_WALLET]);
  assert.equal(sample.pct, 25);
  assert.equal(sample.freshWallets, 1);
});

test('one raw unit added to a large supply makes the previously exact holder dust, without an age call', async () => {
  open(':memory:');
  const cutoff = 100_000_000_000_000n;
  const supply = cutoff * 100_000n + 1n;
  const lookedUp: string[] = [];
  const rpc = {
    getFwMint: async () => fwMint(supply),
    getFwHolderPages: oneHolderPage([
      [DUST_WALLET, cutoff], [FRESH_WALLET, cutoff + 1n], [PDA_VAULT, supply - 2n * cutoff - 1n],
    ]),
    async getSignaturesForAddressBatch(addresses: string[]) {
      lookedUp.push(...addresses);
      return new Map(addresses.map(address => [address, [recentSignature]]));
    },
  } satisfies Partial<SolanaRpcClient>;
  const sample = await fetchSolanaFw(MINT, rpc as SolanaRpcClient);
  assert.deepEqual(lookedUp, [FRESH_WALLET]);
  assert.equal(sample.checkedWallets, 1);
});

test('Solana FW drains every material age batch without queueing all batches concurrently', async () => {
  open(':memory:');
  const owners = Array.from({ length: 37 }, makeOnCurveAddress);
  const lookedUp: string[] = [];
  let inflight = 0;
  let maxInflight = 0;
  const rpc = {
    getActiveEndpointCount: () => 2,
    getFwMint: async () => fwMint(100_000n),
    getFwHolderPages: oneHolderPage([
      ...owners.map((address): [string, bigint] => [address, 1n]), [PDA_VAULT, 100_000n - BigInt(owners.length)],
    ]),
    async getSignaturesForAddressBatch(addresses: string[]) {
      assert.ok(addresses.length <= 10);
      lookedUp.push(...addresses);
      maxInflight = Math.max(maxInflight, ++inflight);
      await Promise.resolve();
      inflight--;
      return new Map(addresses.map(address => [address, [recentSignature]]));
    },
  } satisfies Partial<SolanaRpcClient>;
  const sample = await fetchSolanaFw(MINT, rpc as SolanaRpcClient);
  assert.deepEqual(lookedUp.sort(), owners.sort());
  assert.equal(sample.freshWallets, owners.length);
  assert.ok(maxInflight <= 2, `expected at most two concurrent age batches, got ${maxInflight}`);
});

test('TERMINUS-sized shortfall estimates the fresh share of accounted supply, not of mint supply', async t => {
  open(':memory:');
  setMaxSupplyGap(t, undefined);
  const mint = 999_970_358_046_544n, accounted = 999_828_839_016_671n;
  const fresh = 123_456_789_012_345n, mintFee = 900n;
  const dust = mint / 100_000n; // Material against accounted supply, but not against mint supply.
  const rpc = {
    getFwMint: async () => fwMint(mint, TOKEN_2022_PROGRAM_ID, mintFee),
    getFwHolderPages: oneHolderPage([[FRESH_WALLET, fresh], [DUST_WALLET, dust], [PDA_VAULT, accounted - fresh - dust - mintFee]]),
    getSignaturesForAddressBatch: async (addresses: string[]) => {
      assert.deepEqual(addresses, [FRESH_WALLET]);
      return new Map([[FRESH_WALLET, [recentSignature]]]);
    },
  } satisfies Partial<SolanaRpcClient>;
  const result = await fetchSolanaFw(MINT, rpc as SolanaRpcClient);
  assert.equal(result.supplyGapPct, Number((mint - accounted) * 100n) / Number(mint));
  assert.equal(result.pct, Number(fresh * 100n) / Number(accounted));
});

for (const [setting, bps] of [[undefined, 100n], ['0', 0n], ['200', 200n]] as const) {
  test(`Solana coverage cutoff is inclusive to the raw unit: ${setting ?? 'default'}`, async t => {
    open(':memory:');
    setMaxSupplyGap(t, setting);
    const supply = 10_000_000_000_000_000_000n, cutoff = supply * bps / 10_000n;
    const scan = (gap: bigint) => fetchSolanaFw(MINT, {
      getFwMint: async () => fwMint(supply), getFwHolderPages: oneHolderPage([[KNOWN_CEX_WALLET, supply - gap]]),
    } as SolanaRpcClient);
    const accepted = await scan(cutoff);
    if (bps === 0n) assert.ok(!('supplyGapPct' in accepted));
    else assert.equal(accepted.supplyGapPct, Number(bps) / 100);
    await assert.rejects(scan(cutoff + 1n), /Incomplete Solana holder coverage/);
    await assert.rejects(scan(-cutoff - 1n), /Incomplete Solana holder coverage/);
    if (bps !== 0n) assert.equal((await scan(-cutoff)).supplyGapPct, -Number(bps) / 100);
  });
}

test('mint-held fees cannot turn an empty terminal inventory into an estimate', async t => {
  setMaxSupplyGap(t, '200');
  const rpc = {
    getFwMint: async () => fwMint(100n, TOKEN_2022_PROGRAM_ID, 99n),
    getFwHolderPages: oneHolderPage([]),
  } satisfies Partial<SolanaRpcClient>;
  await assert.rejects(fetchSolanaFw(MINT, rpc as SolanaRpcClient), /accounts=0 .*complete=true/);
});

test('invalid supply-gap settings refuse the scan before RPC', async t => {
  setMaxSupplyGap(t, undefined);
  for (const setting of ['-1', '201', '1.5', '1e2', 'NaN', '', '100bps']) {
    process.env.SOLANA_FW_MAX_SUPPLY_GAP_BPS = setting;
    await assert.rejects(fetchSolanaFw(MINT, {} as SolanaRpcClient), /SOLANA_FW_MAX_SUPPLY_GAP_BPS/);
  }
});

for (const outcome of ['exact', 'stable-supply', 'short', 'terminus-excess', 'over-limit', 'stale-mint', 'expanding-retry'] as const) {
  test(`slot-shifted holder coverage: ${outcome}`, async t => {
    setMaxSupplyGap(t, undefined);
    open(':memory:');
    const original = 999_970_358_046_544n, observed = 999_828_839_016_671n;
    const retrySupply = outcome === 'terminus-excess' ? 999_969_480_379_420n : observed;
    let mints = 0, scans = 0, pages = 0, ages = 0;
    const rpc = {
      getFwMint: async () => ++mints === 1 ? fwMint(original)
        : { ...fwMint(outcome === 'stable-supply' ? original : retrySupply), slot: outcome === 'stale-mint' ? SLOT : SLOT + 2 },
      getFwHolderPages: async function* (_mint: string, state: FwMint) {
        const first = ++scans === 1;
        const amount = first ? observed : outcome === 'terminus-excess' ? 1_001_998_106_372_794n
          : outcome === 'short' ? observed - 1n : outcome === 'over-limit' ? observed / 2n : state.rawAmount;
        const owner = first ? DUST_WALLET : FRESH_WALLET;
        const count = first ? 1 : outcome === 'expanding-retry' ? 3 : outcome === 'terminus-excess' ? 2 : 1;
        for (let i = 0; i < count; i++) {
          pages++;
          yield { accounts: [{ address: accountKey(i), owner, amount: i === 0 ? amount : 0n }],
            withheldAmount: 0n, slot: state.slot + 1, paginationKey: i + 1 < count ? 'more' + i : null };
        }
      },
      getSignaturesForAddressBatch: async (owners: string[]) => {
        ages++;
        assert.deepEqual(owners, [FRESH_WALLET]); // failed inventory must not leak into the accepted snapshot
        return new Map([[FRESH_WALLET, [recentSignature]]]);
      },
    } satisfies Partial<SolanaRpcClient>;
    const scan = fetchSolanaFw(MINT, rpc as SolanaRpcClient);
    if (outcome === 'exact' || outcome === 'stable-supply' || outcome === 'short' || outcome === 'terminus-excess') {
      const result = await scan;
      assert.equal(result.pct, 100);
      if (outcome === 'short') assert.equal(result.supplyGapPct, 100 / Number(observed));
      else if (outcome === 'terminus-excess') assert.equal(result.supplyGapPct, Number(-2_028_625_993_374n * 100n) / Number(retrySupply));
      else assert.ok(!('supplyGapPct' in result));
      assert.equal(result.credits, outcome === 'terminus-excess' ? 6 : 5);
      assert.equal(result.lastHolderSlot, SLOT + 3);
    } else {
      await assert.rejects(scan, error => error instanceof Error && error.message.includes('gapRaw=141519029873') &&
        error.message.includes(outcome === 'over-limit' ? `gapRaw=${observed - observed / 2n} ` : outcome === 'stale-mint' ? 'stale mint' : 'page cap'));
      assert.equal(ages, 0);
    }
    assert.equal(mints, 2);
    assert.equal(pages, outcome === 'stale-mint' ? 1 : outcome === 'expanding-retry' || outcome === 'terminus-excess' ? 3 : 2);
  });
}

const beforeFault = wirePage([wireHolder(0, FRESH_WALLET, 99_990n)], 'next');
const lastAccount = wireHolder(1, FRESH_WALLET, 10n);
const zeroAccount = wireHolder(2, DUST_WALLET, 0n);
for (const [fault, ...pages] of [
  ['a repeated cursor', beforeFault, wirePage([lastAccount], 'next')],
  ['a missing cursor', beforeFault, wirePage([lastAccount], undefined)],
  ['an overlapping token account', beforeFault, wirePage([wireHolder(0, FRESH_WALLET, 10n)], null)],
  ['a repeated zero-balance account in one page', beforeFault, wirePage([lastAccount, zeroAccount, zeroAccount], null)],
  ['a truncated HTTP response', beforeFault, new Response('{"jsonrpc":"2.0","result":{"context":{"slot":123},"value":{"accounts":[')],
  ['contradictory page metadata', beforeFault, { ...wirePage([lastAccount], null), count: 2 }],
  ['a malformed account', beforeFault, wirePage([wireHolder(1, 'invalid owner', 10n)], null)],
  ['a raw token amount exceeding u64', beforeFault, wirePage([wireHolder(1, FRESH_WALLET, 1n << 64n)], null)],
  ['a one-unit overcount in exact-only mode', beforeFault, wirePage([wireHolder(1, FRESH_WALLET, 11n)], null)],
  ['a one-unit undercount in exact-only mode', beforeFault, wirePage([wireHolder(1, FRESH_WALLET, 9n)], null)],
  ['an empty scan with positive supply', wirePage([], null)],
] as const) {
  test(`Solana FW keeps the last good measurement on ${fault}`, async t => {
    if (fault.endsWith('in exact-only mode')) setMaxSupplyGap(t, '0');
    open(':memory:');
    const mode = config.solanaFwMode;
    t.after(() => { config.solanaFwMode = mode; });
    config.solanaFwMode = 'prefer';
    insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
    const at = Date.now() - config.solanaFwIntervalMs - 10_000;
    const previous = { pct: 34, dasPages: 3, history: [{ t: at - 2000, value: 18 }, { t: at, value: 34 }] };
    saveMetricPollResponse(MINT, 'sol', SOLANA_FW_CACHE_KIND, at, at + 1, previous);
    const rpc = new SolanaRpcClient(['https://v2-fixture.invalid']);
    t.mock.method(rpc, 'getFwMint', async () => fwMint(100_000n));
    const ages = t.mock.method(rpc, 'getSignaturesForAddressBatch', async (addresses: string[]) => new Map(addresses.map(a => [a, []])));
    const calls = serveHolderPages(t, ...pages);
    await solanaFwSweep(rpc);
    const retained = getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND);
    assert.equal(retained?.response_at, at);
    assert.deepEqual(JSON.parse(retained?.response_json ?? 'null'), previous);
    assert.deepEqual(calls, pages.length === 1 ? [['getProgramAccountsV2', undefined]]
      : [['getProgramAccountsV2', undefined], ['getProgramAccountsV2', 'next']]);
    assert.equal(ages.mock.callCount(), 0);
  });
}

test('Solana FW uses the final holder observation, neither the earlier mint time nor the later signature lookup', async t => {
  open(':memory:');
  const mintAt = Math.floor(Date.now() / 1000) * 1000;
  const holderAt = mintAt + 2_000;
  let clock = mintAt, firstTx = holderAt + 1_000;
  t.mock.method(Date, 'now', () => clock);
  const rpc = {
    getFwMint: async () => fwMint(1n),
    getFwHolderPages: async function* () {
      clock = holderAt;
      yield* oneHolderPage([[FRESH_WALLET, 1n]])(MINT, { ...fwMint(1n), slot: SLOT + 1 });
    },
    getSignaturesForAddress: async () => {
      clock = holderAt + 2_000;
      return [{ signature: 'first', blockTime: firstTx / 1000 }];
    },
  } as unknown as SolanaRpcClient;
  await assert.rejects(fetchSolanaFw(MINT, rpc), /Incomplete Solana FW wallet age evidence/);
  assert.equal(getWalletAges([FRESH_WALLET]).size, 0);
  clock = mintAt; firstTx = holderAt;
  const result = await fetchSolanaFw(MINT, rpc);
  assert.equal(result.generatedAt, holderAt);
  assert.equal(result.pct, 100);
});

test('unknown-age tolerance aggregates owners on mint supply, keeps lower/upper on accounted supply, and never caches an unknown age', async t => {
  open(':memory:');
  setMaxSupplyGap(t, '100');
  const supply = 10_000_000_000_000_000n, cap = supply / 10_000n, a = makeOnCurveAddress(), b = makeOnCurveAddress();
  const scan = (unknown: bigint, gap: bigint) => {
    const inventory = supply - gap, fresh = supply / 4n;
    return fetchSolanaFw(MINT, { getFwMint: async () => fwMint(supply),
      getFwHolderPages: oneHolderPage([[a, cap / 2n], [b, unknown - cap / 2n], [FRESH_WALLET, fresh], [KNOWN_CEX_WALLET, inventory - fresh - unknown]]),
      getSignaturesForAddress: async (owner: string) => {
        if (owner === FRESH_WALLET) return [recentSignature];
        throw new Error('unattributed RPC failure');
      },
    } as unknown as SolanaRpcClient);
  };
  for (const gap of [0n, supply / 100n, -supply / 100n]) {
    const r = await scan(cap, gap);
    assert.equal(r.unresolvedSupplyPct, 0.01);
    assert.equal(r.unresolvedWallets, 2);
    assert.equal(r.pct, Number(supply / 4n * 100n) / Number(supply - gap));
    assert.equal(r.ageUpperPct, Number((supply / 4n + cap) * 100n) / Number(supply - gap));
    await assert.rejects(scan(cap + 1n, gap), /Incomplete Solana FW wallet age evidence unresolvedWallets=2/);
  }
  assert.equal(getWalletAges([a, b]).size, 0);
});

for (const days of [29, 30]) test(`repeated first/continuation wallet rejections use age 30D at a ${days}D cutoff without caching it`, async t => {
  open(':memory:');
  const { fwWalletAgeDays, solanaFwMode } = config;
  t.after(() => { Object.assign(config, { fwWalletAgeDays, solanaFwMode }); });
  Object.assign(config, { fwWalletAgeDays: days, solanaFwMode: 'prefer' });
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  updateTokenMetrics(MINT, 'sol', { holders: 5 });
  cacheGmgnFw(MINT, 'sol', Date.now() - 1_000, 7);
  const rpc = new SolanaRpcClient(Array.from({ length: days === 30 ? 17 : 1 }, (_, i) => `https://wallet-rejection-${i}.invalid`));
  t.mock.method(rpc, 'getFwMint', async () => fwMint(100_000n));
  t.mock.method(rpc, 'getFwHolderPages', oneHolderPage([[FRESH_WALLET, 25_000n], [HIGH_TX_FRESH_WALLET, 500n],
    [ESTABLISHED_WALLET, 200n], [DUST_WALLET, 10n], [KNOWN_CEX_WALLET, 74_290n]]));
  const page = Array.from({ length: 1000 }, (_, i) => ({ ...recentSignature, signature: `sig-${i}` }));
  t.mock.method(rpc, 'getSignaturesForAddressBatch', async () => new Map([
    [FRESH_WALLET, [recentSignature]], [HIGH_TX_FRESH_WALLET, page], [ESTABLISHED_WALLET, null], [DUST_WALLET, []],
  ]));
  const cursors: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const { id, params } = JSON.parse(String(init.body));
    cursors.push(params[1].before ?? null);
    return Response.json({ jsonrpc: '2.0', id, error: { code: -32010, message: 'key excluded' } });
  });
  await solanaFwSweep(rpc);
  assert.deepEqual(cursors.sort(), [null, null, null, 'sig-999', 'sig-999']);
  const row = getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!;
  const sample = JSON.parse(row.response_json!);
  const value = days === 30 ? 25.7 : 25;
  const point = { t: row.response_at, value, ageLowerPct: 25, ageUpperPct: 25.71, assumed30dSupplyPct: 0.7, unresolvedSupplyPct: 0.71 };
  assert.equal(sample.pct, value);
  assert.equal(sample.freshWallets, days === 30 ? 3 : 1);
  assert.deepEqual(sample.estimatedHistory, [point]);
  assert.deepEqual(sample.history, []);
  assert.ok(!getAlertMetricObservations(0, 10).some(o => o.snapshot.freshSource === 'solanaFw'), '30D estimate is not an alert baseline');
  assert.deepEqual(sample.ageReasons, { repeated_continuation_rpc: 1, repeated_first_rpc: 1, empty_history: 1 });
  assert.equal(getWalletAges([HIGH_TX_FRESH_WALLET, ESTABLISHED_WALLET, DUST_WALLET]).size, 0);
  const detail = buildTokenDetail(MINT, 'sol', 'gmgn');
  assert.equal(detail?.gmgnFreshPct, value);
  assert.equal(detail?.gmgnFreshAgeLowerPct, 25);
  assert.equal(detail?.gmgnFreshAssumed30dSupplyPct, 0.7);
  assert.equal(assemblePublicCaSignal(MINT, 'sol')?.gmgnFw?.pct, 7);
});

for (const adjacent of [true, false]) test(`wallet-specific rejections after failover must be consecutive (adjacent=${adjacent})`, async t => {
  open(':memory:');
  const rpc = new SolanaRpcClient(Array.from({ length: 4 }, (_, i) => `https://streak-${adjacent}-${i}.invalid`));
  t.mock.method(rpc, 'getFwMint', async () => fwMint(1n));
  t.mock.method(rpc, 'getFwHolderPages', oneHolderPage([[FRESH_WALLET, 1n]]));
  t.mock.method(rpc, 'getSignaturesForAddressBatch', async () => new Map([[FRESH_WALLET, null]]));
  let sends = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    sends++;
    if (sends === (adjacent ? 1 : 2)) throw new TypeError('connection closed');
    return Response.json({ jsonrpc: '2.0', id: 1, ...(sends === 4 ? { result: [recentSignature] }
      : { error: { code: -32010, message: 'key excluded' } }) });
  });
  const sample = await fetchSolanaFw(MINT, rpc);
  assert.equal(sends, adjacent ? 3 : 4);
  assert.equal(sample.assumed30dSupplyPct, adjacent ? 100 : undefined);
  assert.equal(getWalletAges([FRESH_WALLET]).get(FRESH_WALLET)?.firstTxMs, adjacent ? undefined : recentSignature.blockTime * 1000);
});

for (const outcome of ['recover', 'cooldown', 'unattributed'] as const) test(`a wallet retry does not impute on ${outcome}`, async t => {
  open(':memory:');
  const rpc = new SolanaRpcClient(Array.from({ length: outcome === 'recover' ? 3 : 1 }, (_, i) => `https://wallet-${outcome}-${i}.invalid`));
  t.mock.method(rpc, 'getFwMint', async () => fwMint(1n));
  t.mock.method(rpc, 'getFwHolderPages', oneHolderPage([[FRESH_WALLET, 1n]]));
  t.mock.method(rpc, 'getSignaturesForAddressBatch', async () => new Map([[FRESH_WALLET, null]]));
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    reads++;
    const reply = outcome === 'unattributed' ? { error: { code: -32603, message: 'internal error' } }
      : reads === 1 ? { error: { code: -32010, message: 'key excluded' } }
      : outcome === 'cooldown' ? { error: { code: -32429, message: 'max usage reached' } } : { result: [recentSignature] };
    return Response.json({ jsonrpc: '2.0', id: 1, ...reply });
  });
  if (outcome === 'recover') {
    const sample = await fetchSolanaFw(MINT, rpc);
    assert.equal(sample.ageUpperPct, undefined);
    assert.equal(sample.pct, 100);
    assert.equal(getWalletAges([FRESH_WALLET]).get(FRESH_WALLET)?.firstTxMs, recentSignature.blockTime * 1000);
  } else {
    await assert.rejects(fetchSolanaFw(MINT, rpc), /ageReasons=first_rpc:1/);
    assert.equal(getWalletAges([FRESH_WALLET]).size, 0);
  }
  assert.equal(reads, outcome === 'unattributed' ? 1 : 2);
});

for (const outcome of ['empty', 'missing time', 'new signature', 'wrong id', 'bad slot', 'recovered time'] as const) {
  test(`a single wallet confirmation distinguishes ${outcome} after a valid missing result`, async t => {
    open(':memory:');
    const rpc = new SolanaRpcClient(['https://missing-0.invalid', 'https://missing-1.invalid']);
    t.mock.method(rpc, 'getFwMint', async () => fwMint(1n));
    t.mock.method(rpc, 'getFwHolderPages', oneHolderPage([[FRESH_WALLET, 1n]]));
    const missing = { ...recentSignature, blockTime: null, slot: 77 };
    let confirmations = 0, slots = 0;
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      const req = JSON.parse(String(init.body));
      if (Array.isArray(req)) return Response.json([{ jsonrpc: '2.0', id: 1, result: outcome === 'empty' || outcome === 'wrong id' ? [] : [missing] }]);
      if (req.method === 'getBlockTime') { slots++; return Response.json({ jsonrpc: '2.0', id: 1, result: null }); }
      confirmations++;
      const result = outcome === 'new signature' ? [{ ...missing, signature: 'other' }] : outcome === 'recovered time' ? [recentSignature]
        : outcome === 'bad slot' ? [{ ...missing, slot: -1 }] : outcome === 'missing time' ? [missing] : [];
      return Response.json({ jsonrpc: '2.0', id: outcome === 'wrong id' ? 99 : 1, result });
    });
    if (outcome === 'empty' || outcome === 'missing time') {
      const sample = await fetchSolanaFw(MINT, rpc);
      assert.equal(sample.pct, config.fwWalletAgeDays >= 30 ? 100 : 0);
      assert.deepEqual([sample.assumed30dSupplyPct, sample.ageLowerPct, sample.ageUpperPct], [100, 0, 100]);
      assert.deepEqual(sample.ageReasons, { [outcome === 'empty' ? 'repeated_empty_history' : 'repeated_missing_time']: 1 });
    } else if (outcome === 'recovered time') {
      const sample = await fetchSolanaFw(MINT, rpc);
      assert.equal(sample.pct, 100);
      assert.equal(sample.ageUpperPct, undefined);
    } else {
      await assert.rejects(fetchSolanaFw(MINT, rpc), /Incomplete Solana FW wallet age evidence/);
    }
    assert.equal(confirmations, 1);
    assert.equal(slots, outcome === 'empty' || outcome === 'wrong id' ? 0 : 1);
    assert.equal(getWalletAges([FRESH_WALLET]).get(FRESH_WALLET)?.firstTxMs, outcome === 'recovered time' ? recentSignature.blockTime * 1000 : undefined);
  });
}

test('tiny unresolved owner publishes an age estimate, waits a full interval, and never appears in later exact history', async t => {
  open(':memory:');
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  let now = Date.now(), resolved = false, slot = SLOT;
  t.mock.method(Date, 'now', () => now);
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const rpc = { getFwMint: async () => ({ ...fwMint(1_000_000n), slot }),
    getFwHolderPages: oneHolderPage([[FRESH_WALLET, 28n], [KNOWN_CEX_WALLET, 999_972n]]),
    getSignaturesForAddress: async () => {
      if (resolved) return [recentSignature];
      throw new Error('unattributed RPC failure');
    },
  } as unknown as SolanaRpcClient;
  const read = () => getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!;
  await solanaFwSweep(rpc);
  const at = now, est = { t: at, value: 0, unresolvedSupplyPct: 0.0028, ageUpperPct: 0.0028 };
  assert.deepEqual(JSON.parse(read().response_json!).estimatedHistory, [est]);
  assert.deepEqual(JSON.parse(read().response_json!).history, []);
  now += config.solanaFwIntervalMs - 1;
  assert.equal(await solanaFwSweep(rpc), undefined);
  now++; slot++; resolved = true;
  await solanaFwSweep(rpc);
  const exact = JSON.parse(read().response_json!);
  assert.deepEqual(exact.estimatedHistory, [est]);
  assert.deepEqual(exact.history, [{ t: now, value: 0.0028 }]);
  assert.equal(exact.unresolvedSupplyPct, 0);
  assert.equal(exact.ageUpperPct, undefined);
  assert.deepEqual(getAlertMetricObservations(0, 10).map(o => [o.snapshot.freshSource, o.value, o.responseAt]), [['solanaFw', 0.0028, now]]);
});

test('a legacy age partial retains earlier exact history, not its partial tail or any estimate metadata', async t => {
  open(':memory:');
  setMaxSupplyGap(t, '200');
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const now = Date.now(), at = now - config.solanaFwIntervalMs - 10_000;
  t.mock.method(Date, 'now', () => now);
  saveMetricPollResponse(MINT, 'sol', SOLANA_FW_CACHE_KIND, at, at + 1, {
    history: [{ t: at - 1000, value: 27 }, { t: at, value: 14 }], unresolvedSupplyPct: 0.01,
    estimatedHistory: [{ t: at - 500, value: 13, supplyGapPct: 1 }],
  });
  const rpc = { getFwMint: async () => fwMint(100n), getFwHolderPages: oneHolderPage([[KNOWN_CEX_WALLET, 99n]]) };
  await solanaFwSweep(rpc as SolanaRpcClient);
  const row = getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!;
  assert.equal(row.response_at, now);
  const data = JSON.parse(row.response_json!);
  assert.deepEqual(data.history, [{ t: at - 1000, value: 27 }]);
  assert.deepEqual(data.estimatedHistory, [{ t: now, value: 0, supplyGapPct: 1 }]);
});

test('a new estimate evicts the oldest point across both histories without exposing estimates to exact readers', async t => {
  open(':memory:');
  setMaxSupplyGap(t, '100');
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const now = Date.now(), at = now - config.solanaFwIntervalMs - 10_000;
  t.mock.method(Date, 'now', () => now);
  const history = [], estimatedHistory = [];
  for (let i = 0; i < 336; i++) {
    const point = { t: at - 335 + i, value: i % 100 };
    if (i % 2) history.push(point);
    else estimatedHistory.push({ ...point, supplyGapPct: 0.5 });
  }
  saveMetricPollResponse(MINT, 'sol', SOLANA_FW_CACHE_KIND, at, at + 1, { history, estimatedHistory });
  const rpc = { getFwMint: async () => fwMint(100n), getFwHolderPages: oneHolderPage([[KNOWN_CEX_WALLET, 99n]]) };
  await solanaFwSweep(rpc as SolanaRpcClient);
  const row = getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!;
  assert.equal(row.response_at, now);
  const data = JSON.parse(row.response_json!);
  assert.deepEqual(data.history, history);
  assert.deepEqual(data.estimatedHistory, [...estimatedHistory.slice(1), { t: now, value: 0, supplyGapPct: 1 }]);
});

test('Solana uses its full configured interval; a replay or unresolved wallet survives reopen as retry work, not history', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sol-fw-')), path = join(dir, 'market.sqlite');
  setMaxSupplyGap(t, undefined);
  open(path);
  const saved = { solanaFwMode: config.solanaFwMode, solanaFwIntervalMs: config.solanaFwIntervalMs };
  t.after(() => { Object.assign(config, saved); getDb().close(); rmSync(dir, { recursive: true }); });
  config.solanaFwIntervalMs = 3_600_000;
  let now = Date.now(), slot = SLOT, owner = KNOWN_CEX_WALLET, resolveAge = false, scans = 0;
  t.mock.method(Date, 'now', () => now);
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const read = () => getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND);
  const rpc = {
    getFwMint: async () => { scans++; return { ...fwMint(100n), slot }; },
    getFwHolderPages: async function* () { yield* oneHolderPage([[owner, resolveAge ? 100n : 99n]])(MINT, { ...fwMint(100n), slot }); },
    getSignaturesForAddress: async () => {
      if (resolveAge) return [{ signature: 'recent', blockTime: Math.floor(now / 1000) }];
      throw new Error('unattributed RPC failure');
    },
  } as unknown as SolanaRpcClient;
  config.solanaFwMode = 'off';
  await solanaFwSweep(rpc);
  assert.equal(read(), undefined);
  config.solanaFwMode = 'shadow';
  await solanaFwSweep(rpc);
  const first = now, full = read()!.response_json;
  assert.equal(JSON.parse(full!).supplyGapPct, 1);
  assert.deepEqual(JSON.parse(full!).history, []); // Old readers only know this array.
  assert.deepEqual(JSON.parse(full!).estimatedHistory, [{ t: first, value: 0, supplyGapPct: 1 }]);
  now += config.solanaFwIntervalMs - 1;
  await solanaFwSweep(rpc);
  assert.equal(scans, 1, 'no precomputation queries');
  now++;
  await solanaFwSweep(rpc); // finalized holder data did not advance
  assert.equal(read()!.response_json, full);
  const retryAt = read()!.next_allowed_at;
  assert.ok(retryAt > now && retryAt < now + config.solanaFwIntervalMs);
  getDb().close(); open(path);
  now = retryAt - 1;
  await solanaFwSweep(rpc);
  assert.equal(scans, 2);
  now++; slot++; owner = FRESH_WALLET;
  await solanaFwSweep(rpc);
  assert.equal(read()!.response_at, first, 'missing material age evidence cannot become 0%');
  assert.equal(read()!.response_json, full);
  resolveAge = true; now = read()!.next_allowed_at;
  await solanaFwSweep(rpc);
  const exact = JSON.parse(read()!.response_json!);
  assert.ok(!('supplyGapPct' in exact));
  assert.deepEqual(exact.history, [{ t: now, value: 100 }]);
  assert.deepEqual(exact.estimatedHistory, [{ t: first, value: 0, supplyGapPct: 1 }]);
});

test('overdue Solana claims and older admissions drain ahead of new arrivals; a slow scan never overlaps or publishes stale data', async t => {
  open(':memory:');
  const saved = { solanaFwMode: config.solanaFwMode, solanaFwIntervalMs: config.solanaFwIntervalMs };
  t.after(() => Object.assign(config, saved));
  config.solanaFwMode = 'prefer'; config.solanaFwIntervalMs = 3_600_000;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const hot = accountKey(1), cold = accountKey(2), retired = accountKey(3);
  for (const address of [MINT, cold, retired]) insertTrackedCa({ address, chain: 'sol', note: '' });
  getDb().prepare('UPDATE tracked_cas SET added_at=?').run(new Date(now - 60_000).toISOString());
  getDb().prepare("UPDATE tracked_cas SET status='inactive' WHERE address=?").run(retired);
  reserveMetricPoll(MINT, 'sol', SOLANA_FW_CACHE_KIND, now - 900_000, config.solanaFwIntervalMs); // legacy interrupted reservation
  const calls: string[] = [];
  const gate = new EventEmitter();
  const blocked = once(gate, 'release');
  const rpc = {
    getFwMint: async (mint: string) => { calls.push(mint); return fwMint(1n); },
    getFwHolderPages: async function* (mint: string, state: FwMint) {
      if (calls.length === 1) await blocked;
      yield* oneHolderPage([[KNOWN_CEX_WALLET, 1n]])(mint, state);
    },
  } as unknown as SolanaRpcClient;
  const first = solanaFwSweep(rpc);
  try {
    await Promise.resolve(); // mint was captured; its holder read is still pending
    now += config.solanaFwIntervalMs;
    insertTrackedCa({ address: hot, chain: 'sol', note: '' });
    getDb().prepare('UPDATE tracked_cas SET added_at=? WHERE address=?').run(new Date(now).toISOString(), hot);
    await solanaFwSweep(rpc);
    assert.deepEqual(calls, [MINT]);
  } finally { gate.emit('release'); await first; }
  assert.equal(getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!.response_at, null);
  await solanaFwSweep(rpc);
  await solanaFwSweep(rpc);
  now = getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!.next_allowed_at;
  await solanaFwSweep(rpc, 'slow'); // The timed-out mint now has its own longer turn.
  assert.deepEqual(calls, [MINT, cold, hot, MINT]);
  assert.equal(getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!.response_at, now);
  assert.equal(getMetricPollCache(retired, 'sol', SOLANA_FW_CACHE_KIND), undefined);
});

test('an all-key credit cooldown survives reopening; unserved and interrupted Solana CAs resume in due order', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fw-credit-')), path = join(dir, 'market.sqlite');
  open(path);
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; getDb().close(); rmSync(dir, { recursive: true }); });
  config.solanaFwMode = 'prefer';
  let now = Date.now(), blockedUntil = 0;
  const expiry = now + config.solanaRpcRetireMs;
  t.mock.method(Date, 'now', () => now);
  const missed = accountKey(17), calls: string[] = [];
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const rpc = {
    getCreditCooldownUntil: () => blockedUntil,
    getFwMint: async (mint: string) => {
      calls.push(mint);
      if (calls.length === 1) { blockedUntil = expiry; throw new Error('fixture credit exhaustion'); }
      return fwMint(1n);
    },
    getFwHolderPages: oneHolderPage([[KNOWN_CEX_WALLET, 1n]]),
  } as unknown as SolanaRpcClient;
  await solanaFwSweep(rpc);
  insertTrackedCa({ address: missed, chain: 'sol', note: '' });
  getDb().prepare('UPDATE tracked_cas SET added_at=? WHERE address=?').run(new Date(now).toISOString(), missed);
  getDb().close(); open(path);
  blockedUntil = 0; // the restarted RPC client has no process-local cooldown observation
  now = expiry - 1;
  await solanaFwSweep(rpc);
  assert.deepEqual(calls, [MINT]);
  assert.equal(getMetricPollCache(missed, 'sol', SOLANA_FW_CACHE_KIND), undefined);
  now++; await solanaFwSweep(rpc);
  assert.equal(getMetricPollCache(missed, 'sol', SOLANA_FW_CACHE_KIND)?.response_at, expiry);
  await solanaFwSweep(rpc);
  assert.deepEqual(calls, [MINT, missed, MINT]);
  assert.deepEqual(JSON.parse(getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!.response_json!).history, [{ t: now, value: 0 }]);
});

for (const outcome of ['published', 'fenced', 'failed'] as const) {
  test(`a ${outcome} claim logs one terminal event with its actual inventory sends`, async t => {
    open(':memory:');
    const mode = config.solanaFwMode;
    t.after(() => { config.solanaFwMode = mode; });
    config.solanaFwMode = 'prefer';
    insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
    const rpc = new SolanaRpcClient(['https://terminal-fixture.invalid']);
    t.mock.method(rpc, 'getFwMint', async () => {
      if (outcome === 'fenced') getDb().prepare("UPDATE tracked_cas SET status='inactive' WHERE address=?").run(MINT);
      return fwMint(100n);
    });
    const calls = serveHolderPages(t, wirePage([wireHolder(1, KNOWN_CEX_WALLET, outcome === 'failed' ? 103n : 100n)], null));
    const logs: string[] = [];
    const record = (message: string) => {
      if (!message.startsWith(`[solana-fw] ${MINT}:`)) return;
      if (message.includes(': ok pct=')) assert.ok(getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)?.response_at);
      logs.push(message);
    };
    t.mock.method(console, 'info', record);
    t.mock.method(console, 'warn', record);
    await solanaFwSweep(rpc);
    assert.equal(calls.length, 1);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].startsWith(`[solana-fw] ${MINT}: ok pct=`), outcome === 'published');
    assert.match(logs[0], / lane=fast\b/);
    assert.ok(logs[0].includes(` outcome=${outcome} `));
    assert.match(logs[0], / inventorySends=1 inventory429=0 inventoryGateRejects=0\b/);
    assert.doesNotMatch(logs[0], /history(?:First|Rpc)=/);
    assert.equal(getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)?.response_at != null, outcome === 'published');
  });
}

test('an unresolved first-page fallback logs only aggregate batch and single wire evidence on the terminal event', async t => {
  open(':memory:');
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const endpoint = 'https://terminal-history-fixture.invalid';
  const secret = 'api-key=synthetic-private-history-token';
  const rpc = new SolanaRpcClient([endpoint]);
  t.mock.method(rpc, 'getFwMint', async () => fwMint(1n));
  t.mock.method(rpc, 'getFwHolderPages', oneHolderPage([[FRESH_WALLET, 1n]]));
  const fetches = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    const error = { jsonrpc: '2.0', id: 1, error: { code: Array.isArray(req) ? -32010 : -32005, message: secret, data: endpoint } };
    return Response.json(Array.isArray(req) ? [error] : error);
  });
  const warnings = t.mock.method(console, 'warn', () => {});
  await solanaFwSweep(rpc);
  assert.equal(fetches.mock.callCount(), 2);
  const terminal = warnings.mock.calls.map(c => String(c.arguments[0])).filter(s => s.startsWith(`[solana-fw] ${MINT}:`));
  assert.equal(terminal.length, 1);
  assert.match(terminal[0], /ageReasons=first_rpc:1\b/);
  for (const sensitive of [secret, endpoint, FRESH_WALLET]) assert.ok(!terminal[0].includes(sensitive));
  const first = terminal[0].match(/ historyFirst=(\S+) historyRpc=/)?.[1];
  assert.ok(first, 'the HTTP and RPC fields must come from the same observed failure');
  assert.deepEqual(JSON.parse(first), {
    batch: { reason: 'item_error', http: 200, rpc: -32010 }, single: { reason: 'rpc', http: 200, rpc: -32005 },
  });
  const counts = terminal[0].match(/ historyRpc=(\{.*\})$/)?.[1];
  assert.ok(counts, 'terminal event must finish with the history counters');
  assert.deepEqual(JSON.parse(counts), {
    'batch.send': 1, 'batch.http.200': 1, 'batch.item_error': 1, 'batch.rpc.-32010': 1,
    'single.send': 1, 'single.http.200': 1, 'single.rpc.-32005': 1,
  });
  assert.equal(getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)?.response_at, null);
});

test('incomplete wallet-age evidence reports each unresolved owner once against original mint supply', async t => {
  open(':memory:');
  setMaxSupplyGap(t, '100');
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const unresolved = Array.from({ length: 7 }, makeOnCurveAddress);
  const [emptyA, emptyB, missing, future, replay, firstRpc, continuation] = unresolved;
  const page = Array.from({ length: 1000 }, (_, i) => ({ ...recentSignature, signature: `sig-${i}` }));
  const secret = 'sensitive-provider-detail';
  const rpc = {
    getFwMint: async () => fwMint(1000n),
    getFwHolderPages: oneHolderPage([...unresolved.map((a): [string, bigint] => [a, 10n]), [FRESH_WALLET, 100n], [KNOWN_CEX_WALLET, 829n]]),
    getSignaturesForAddressBatch: async () => new Map([
      [emptyA, []], [emptyB, []], [missing, [{ ...recentSignature, blockTime: null }]],
      [future, [{ ...recentSignature, blockTime: Math.ceil(Date.now() / 1000) + 60 }]],
      [replay, page], [firstRpc, null], [continuation, page], [FRESH_WALLET, [recentSignature]],
    ]),
    getSignaturesForAddress: async (address: string) => {
      if (address === replay) return page;
      throw new Error(`${address} ${secret}`);
    },
  } as unknown as SolanaRpcClient;
  const warnings = t.mock.method(console, 'warn', () => {});
  await solanaFwSweep(rpc);
  const terminal = warnings.mock.calls.map(c => String(c.arguments[0])).filter(s => s.startsWith(`[solana-fw] ${MINT}:`));
  assert.equal(terminal.length, 1);
  const [line] = terminal;
  assert.match(line, /Incomplete Solana FW wallet age evidence unresolvedWallets=7 unresolvedSupplyPct=7(?:\.0+)? /);
  const reasons = line.match(/ageReasons=([^ ]+)/)?.[1];
  assert.deepEqual(reasons?.split(',').sort(), ['empty_history:2', 'first_rpc:1', 'continuation_rpc:1', 'missing_time:1', 'future_time:1', 'repeating_cursor:1'].sort());
  for (const value of [...unresolved, FRESH_WALLET, secret]) assert.ok(!line.includes(value));
  assert.equal(getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)?.response_at, null);
  assert.equal(getWalletAges(unresolved).size, 0);
  assert.ok(getWalletAges([FRESH_WALLET]).has(FRESH_WALLET));
});

test('a retained old transaction proves established without inventing firstTx; only the terminal missing slot costs one read', async t => {
  open(':memory:');
  const sec = Math.floor(Date.now() / 1000);
  t.mock.method(Date, 'now', () => sec * 1000);
  const days = config.fwWalletAgeDays;
  const cutoff = sec - (days + 1) * (DAY / 1000);
  const row = (signature: string, blockTime: number | null, slot = 0) => ({ signature, blockTime, slot });
  const full = Array.from({ length: 999 }, (_, i) => row(`recent-${i}`, cutoff + 1));
  const slots: number[] = [], continuations: string[] = [];
  const rpc = {
    getFwMint: async () => fwMint(100n),
    getFwHolderPages: oneHolderPage([[ESTABLISHED_WALLET, 30n], [HIGH_TX_OLD_WALLET, 30n], [FRESH_WALLET, 40n]]),
    getSignaturesForAddressBatch: async () => new Map([
      [ESTABLISHED_WALLET, [row('old', cutoff), row('missing', null, 1)]],
      [HIGH_TX_OLD_WALLET, [row('old', cutoff), ...full.slice(1), row('future', sec + 1, 2)]],
      [FRESH_WALLET, [...full, row('before', null, 7)]],
    ]),
    getSignaturesForAddress: async (_owner: string, opts: { before: string }) => { continuations.push(opts.before); return []; },
    getBlockTime: async (slot: number, _turn: unknown, onSend: () => void) => { slots.push(slot); onSend(); return cutoff + 1; },
  } as unknown as SolanaRpcClient;
  const sample = await fetchSolanaFw(MINT, rpc);
  assert.deepEqual(continuations, ['before']);
  assert.deepEqual(slots, [7]);
  assert.equal(sample.pct, 40);
  assert.equal(sample.rpcCalls, 5); // mint + holders + batch + empty continuation + slot time
  assert.equal(sample.credits, 7);
  assert.deepEqual(sample.ageRecovery, { oldTxProofs: 2, slotTimeSends: 1, slotTimeRecovered: 1 });
  const ages = getWalletAges([ESTABLISHED_WALLET, HIGH_TX_OLD_WALLET, FRESH_WALLET]);
  for (const address of [ESTABLISHED_WALLET, HIGH_TX_OLD_WALLET]) {
    assert.deepEqual(ages.get(address), { address, firstTxMs: null, established: true });
  }
  assert.equal(ages.get(FRESH_WALLET)?.firstTxMs, (cutoff + 1) * 1000);
});

test('a recent terminal timestamp on a short page cannot override an observed non-fresh transaction', async t => {
  open(':memory:');
  const sec = Math.floor(Date.now() / 1000);
  t.mock.method(Date, 'now', () => sec * 1000);
  const cutoff = sec - (config.fwWalletAgeDays + 1) * (DAY / 1000);
  const row = (signature: string, blockTime: number) => ({ signature, blockTime });
  const terminal = row('terminal', cutoff + 1);
  const rpc = {
    getFwMint: async () => fwMint(100n),
    getFwHolderPages: oneHolderPage([[ESTABLISHED_WALLET, 60n], [FRESH_WALLET, 40n]]),
    getSignaturesForAddressBatch: async () => new Map([
      [ESTABLISHED_WALLET, [row('old', cutoff), terminal]],
      [FRESH_WALLET, [row('recent', sec), terminal]],
    ]),
  } as unknown as SolanaRpcClient;
  const sample = await fetchSolanaFw(MINT, rpc);
  assert.equal(sample.pct, 40);
  assert.deepEqual(sample.ageRecovery, { oldTxProofs: 1, slotTimeSends: 0, slotTimeRecovered: 0 });
  const ages = getWalletAges([ESTABLISHED_WALLET, FRESH_WALLET]);
  assert.deepEqual(ages.get(ESTABLISHED_WALLET), { address: ESTABLISHED_WALLET, firstTxMs: null, established: true });
  assert.equal(ages.get(FRESH_WALLET)?.firstTxMs, (cutoff + 1) * 1000);
});

test('recent-only evidence cannot prove fresh: unavailable, null, malformed and post-capture slot times stay unresolved', async t => {
  open(':memory:');
  const sec = Math.floor(Date.now() / 1000);
  let clock = sec * 1000;
  t.mock.method(Date, 'now', () => clock);
  const owners = Array.from({ length: 6 }, makeOnCurveAddress);
  const calls: number[] = [];
  const rpc = {
    getFwMint: async () => fwMint(100_000n),
    getFwHolderPages: oneHolderPage([...owners.map((a): [string, bigint] => [a, 1n]), [KNOWN_CEX_WALLET, 99_994n]]),
    getSignaturesForAddressBatch: async () => new Map(owners.map((a, i) => [a, [
      { signature: 'recent', slot: 99, blockTime: sec },
      { signature: 'oldest', slot: i - 1, blockTime: i === 5 ? sec + 1 : null },
    ]])),
    getBlockTime: async (slot: number, _turn: unknown, onSend: () => void) => {
      onSend(); calls.push(slot); clock = (sec + 2) * 1000;
      if (slot === 0) throw new Error('private unavailable detail');
      return [null, null, 'invalid', sec + 1][slot];
    },
  } as unknown as SolanaRpcClient;
  const result = await fetchSolanaFw(MINT, rpc);
  assert.deepEqual(calls.sort(), [0, 1, 2, 3]);
  assert.deepEqual(result.ageReasons, {
    missing_time: 1, slot_time_unavailable: 1, slot_time_null: 1, slot_time_invalid: 1, slot_time_future: 1, future_time: 1,
  });
  assert.equal(result.pct, 0);
  assert.equal(result.credits, 12); // mint + holders + six wallets + four actual slot sends (including error)
  assert.equal(result.ageRecovery.slotTimeRecovered, 0);
  assert.equal(getWalletAges(owners).size, 0);
});

test('a signature-page replay is not a high-activity proof, but a genuinely empty terminal page resolves the oldest transaction', async () => {
  open(':memory:');
  const sec = Math.floor(Date.now() / 1000) - 1;
  const page = Array.from({ length: 1000 }, (_, i) => ({ signature: `sig-${i}`, blockTime: sec }));
  let replay = true, extra = 0;
  const rpc = {
    getFwMint: async () => fwMint(1n), getFwHolderPages: oneHolderPage([[FRESH_WALLET, 1n]]),
    getSignaturesForAddressBatch: async () => new Map([[FRESH_WALLET, page]]),
    getSignaturesForAddress: async () => { extra++; return replay ? page : []; },
  } as unknown as SolanaRpcClient;
  await assert.rejects(fetchSolanaFw(MINT, rpc), /Incomplete/);
  assert.equal(getWalletAges([FRESH_WALLET]).size, 0);
  replay = false;
  assert.equal((await fetchSolanaFw(MINT, rpc)).pct, 100);
  assert.equal(extra, 2);
  assert.equal(getWalletAges([FRESH_WALLET]).get(FRESH_WALLET)?.firstTxMs, sec * 1000);
});

test('a malformed age page cannot be shortened into positive first-transaction evidence', async t => {
  open(':memory:');
  const rpc = new SolanaRpcClient(['https://malformed-fw-age.invalid']);
  t.mock.method(rpc, 'getFwMint', async () => fwMint(1n));
  t.mock.method(rpc, 'getFwHolderPages', oneHolderPage([[FRESH_WALLET, 1n]]));
  const result = [{ signature: 'recent', blockTime: Math.floor(Date.now() / 1000) - 1 }, { blockTime: null }];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body));
    const reply = (call: { id: number }) => ({ jsonrpc: '2.0', id: call.id, result });
    return Response.json(Array.isArray(req) ? req.map(reply) : reply(req));
  });
  await assert.rejects(fetchSolanaFw(MINT, rpc), /Incomplete/);
  assert.equal(getWalletAges([FRESH_WALLET]).size, 0);
});

test('a timed-out holder scan retries from page one on the slow lane while the fast lane serves another CA', async t => {
  open(':memory:');
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const other = accountKey(99);
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const gate = new EventEmitter();
  const blocked = once(gate, 'blocked'), slowStarted = once(gate, 'slow-started');
  const releaseSlow = once(gate, 'release-slow');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const starts: string[] = [];
  const rpc = {
    getFwMint: async () => fwMint(2n),
    getFwHolderPages: async function* (mint, state, budget) {
      starts.push(mint);
      if (mint === other) { yield* oneHolderPage([[KNOWN_CEX_WALLET, 2n]])(mint, state); return; }
      yield { accounts: [{ address: accountKey(1), owner: KNOWN_CEX_WALLET, amount: 1n }],
        withheldAmount: 0n, slot: state.slot, paginationKey: 'scan-local' };
      if (starts.length === 1) {
        const aborted = once(budget!.signal, 'abort');
        gate.emit('blocked', budget!.signal);
        await aborted;
        throw new Error('request aborted');
      } else {
        gate.emit('slow-started');
        await releaseSlow;
      }
      yield { accounts: [{ address: accountKey(2), owner: KNOWN_CEX_WALLET, amount: 1n }],
        withheldAmount: 0n, slot: state.slot, paginationKey: null };
    } satisfies SolanaRpcClient['getFwHolderPages'],
  } as unknown as SolanaRpcClient;
  const fast = solanaFwSweep(rpc);
  const [childSignal] = await blocked;
  now += 60_000;
  t.mock.timers.tick(60_000);
  assert.equal(childSignal.aborted, true, 'the turn deadline must interrupt the pending holder read');
  assert.equal(await fast, 'drain');
  const row = getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!;
  assert.equal(row.response_at, null, 'a partial first page is not FW evidence');
  assert.equal(row.response_json, null);
  now = row.next_allowed_at;
  const slow = solanaFwSweep(rpc, 'slow');
  await slowStarted;
  try {
    insertTrackedCa({ address: other, chain: 'sol', note: '' });
    await solanaFwSweep(rpc, 'slow');
    assert.equal(await solanaFwSweep(rpc), 'drain');
    assert.equal(getMetricPollCache(other, 'sol', SOLANA_FW_CACHE_KIND)?.response_at, now);
    now += 90_000; // Too long for the fast lane, valid on the bounded slow lane.
  } finally { gate.emit('release-slow'); await slow; }
  const sample = JSON.parse(getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!.response_json!);
  assert.equal(sample.holderPages, 2);
  assert.equal(sample.pct, 0);
  assert.deepEqual(starts, [MINT, MINT, other]);
});

test('both lanes enforce their full-scan deadline and never replace a prior measurement on expiry', async t => {
  open(':memory:');
  const mode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = mode; });
  config.solanaFwMode = 'prefer';
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  insertTrackedCa({ address: MINT, chain: 'sol', note: '' });
  const oldAt = now - config.solanaFwIntervalMs - 1, prior = { pct: 18, history: [{ t: oldAt, value: 18 }] };
  saveMetricPollResponse(MINT, 'sol', SOLANA_FW_CACHE_KIND, oldAt, now - 1, prior);
  const durations: number[] = [];
  const rpc = {
    getFwMint: async () => fwMint(1n),
    getFwHolderPages: oneHolderPage([[FRESH_WALLET, 1n]]),
    getSignaturesForAddressBatch: (async (_addresses, _limit, budget) => {
      durations.push(budget!.deadlineAt - now);
      now = budget!.deadlineAt;
      return new Map([[FRESH_WALLET, [recentSignature]]]);
    }) satisfies SolanaRpcClient['getSignaturesForAddressBatch'],
  } as unknown as SolanaRpcClient;
  for (const lane of ['fast', 'slow'] as const) {
    await solanaFwSweep(rpc, lane);
    const row = getMetricPollCache(MINT, 'sol', SOLANA_FW_CACHE_KIND)!;
    assert.equal(row.response_at, oldAt);
    assert.deepEqual(JSON.parse(row.response_json!), prior);
    assert.equal(getWalletAges([FRESH_WALLET]).size, 0);
    assert.ok(row.next_allowed_at > now);
    now = row.next_allowed_at;
  }
  assert.deepEqual(durations, [60_000, 300_000]);
});

test('standalone FW releases its deadline after success and after an RPC failure', async t => {
  open(':memory:');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals: AbortSignal[] = [];
  const rpc = {
    getFwMint: (async (_mint, budget) => {
      signals.push(budget!.signal);
      if (signals.length === 2) throw new Error('mint unavailable');
      return fwMint(1n);
    }) satisfies SolanaRpcClient['getFwMint'],
    getFwHolderPages: oneHolderPage([[KNOWN_CEX_WALLET, 1n]]),
  } as unknown as SolanaRpcClient;
  assert.equal((await fetchSolanaFw(MINT, rpc)).pct, 0);
  await assert.rejects(fetchSolanaFw(MINT, rpc), /mint unavailable/);
  t.mock.timers.tick(60_000);
  assert.deepEqual(signals.map(signal => signal.aborted), [false, false]);
});

test('solanaFwRefreshIntervalMs scales cadence by holderPages and materialHolders early-stops at >=20 pages within 1% gap', async () => {
  const H3 = 3 * 3_600_000;
  assert.equal(solanaFwRefreshIntervalMs(H3, 1), H3);
  assert.equal(solanaFwRefreshIntervalMs(H3, 19), H3);
  assert.equal(solanaFwRefreshIntervalMs(H3, 20), 4 * H3);
  assert.equal(solanaFwRefreshIntervalMs(H3, 49), 4 * H3);
  assert.equal(solanaFwRefreshIntervalMs(H3, 50), 8 * H3);
  assert.equal(solanaFwRefreshIntervalMs(H3, 201), 8 * H3);

  open(':memory:');
  let yielded = 0;
  const supply = 10_000n;
  const rpc = {
    getFwMint: (async () => fwMint(supply)) satisfies SolanaRpcClient['getFwMint'],
    async *getFwHolderPages() {
      // 25 total pages available; by page 20 we have accounted for 9,950 / 10,000 (0.5% gap <= 1%).
      for (let i = 1; i <= 25; i++) {
        yielded++;
        const amount = i === 1 ? 9_931n : 1n; // after 20 pages: 9931 + 19 = 9950 (gap = 50 = 0.5% <= 1%)
        yield {
          slot: 100,
          withheldAmount: 0n,
          paginationKey: i < 25 ? `cursor-${i}` : null,
          accounts: [{ address: `acc-${i}`, owner: KNOWN_CEX_WALLET, amount }],
        };
      }
    },
  } as unknown as SolanaRpcClient;

  const sample = await fetchSolanaFw(MINT, rpc);
  assert.equal(yielded, 20);
  assert.equal(sample.holderPages, 20);
  assert.equal(sample.supplyGapPct, 0.5);
  assert.equal(sample.pct, 0);
});

test('cacheGmgnFw skips writes when solanaFw is fresh and never emits gmgn alerts in solana prefer mode', t => {
  open(':memory:');
  const prevMode = config.solanaFwMode;
  t.after(() => { config.solanaFwMode = prevMode; });
  config.solanaFwMode = 'prefer';
  const now = Date.now();

  // 1. Fresh solanaFw exists -> cacheGmgnFw must NOT write gmgnFw or emit any alert observation.
  saveMetricPollResponse(MINT, 'sol', SOLANA_FW_CACHE_KIND, now - 60_000, now + config.solanaFwIntervalMs, {
    history: [{ t: now - 60_000, value: 32.9 }],
    unresolvedSupplyPct: 0,
  });
  cacheGmgnFw(MINT, 'sol', now, 14.5);
  assert.equal(getMetricPollCache(MINT, 'sol', 'gmgnFw'), undefined);
  assert.deepEqual(getAlertMetricObservations(0, 10), []);

  // 2. When solanaFw is expired/missing -> cacheGmgnFw writes dashboard fallback, but still does NOT emit gmgn alerts.
  const expiredAt = now - config.solanaFwIntervalMs - 1_000;
  saveMetricPollResponse(MINT, 'sol', SOLANA_FW_CACHE_KIND, expiredAt, now, {
    history: [{ t: expiredAt, value: 32.9 }],
    unresolvedSupplyPct: 0,
  });
  cacheGmgnFw(MINT, 'sol', now, 22.86);
  const fallback = getMetricPollCache(MINT, 'sol', 'gmgnFw');
  assert.ok(fallback && fallback.response_at === now);
  assert.deepEqual(getAlertMetricObservations(0, 10), []);

  // 3. Non-Solana chains still write gmgnFw and emit gmgn alert observations as usual.
  cacheGmgnFw('0xabc', 'eth', now, 19.5);
  const obs = getAlertMetricObservations(0, 10);
  assert.equal(obs.length, 1);
  assert.equal(obs[0]?.chain, 'eth');
  assert.equal(obs[0]?.snapshot.freshSource, 'gmgn');
});
