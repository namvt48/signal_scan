// EVM JSON-RPC wallet-holdings client (plan evm-base-bsc T5/D5) — the non-sol
// sibling of solana.ts, replacing the Nansen credit door (currentBalance,
// 1 credit per wallet×CA) for chain 'base'/'bsc'/'robinhood'/'eth'.
//
// ONE Multicall3 `eth_call` per wallet covers every asked (wallet, CA) pair:
// `balanceOf(wallet)` for all CAs plus `decimals()` for the CAs whose scale is
// not cached yet. Multicall3 sits at the SAME address on Base, BSC,
// Robinhood Chain and Ethereum (plan R6; robinhood verified live 2026-09-30):
//   0xcA11bde05977b3631167028862bE2a173976CA11
//   aggregate3((address target, bool allowFailure, bytes callData)[])
//     → (bool success, bytes returnData)[]
// Every sub-call sets allowFailure=true: one dead token must never take the
// whole batch down (a revert then decodes as success=false, balance 0).
//
// The ABI encode/decode below is hand-rolled on purpose (NO new dependency):
// selectors aggregate3 0x82ad56cb (verified against real captured calldata in
// celo-org/celo-monorepo + viem's aggregate3Signature), balanceOf(address)
// 0x70a08231, decimals() 0x313ce567 (uint8).
//
// Endpoint/retry discipline copied from solana.ts: endpoints tried in order
// (env primary → keyless fallback, plan R2), the LAST failure is rethrown, and
// error messages NEVER carry the endpoint URL — it can carry the shared Alchemy
// key (same reason solana.ts wraps thrown fetches in SafeRpcError).

import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { rpcProvider, type FwRpcSpan, type FwRpcStats } from '../evm-fw-telemetry.js';
import { FwAlchemyBudgetExceeded, reserveFwAlchemyCu } from './evm-fw-budget.js';
import { log, timed } from '../log.js';
import { limiters } from '../ratelimit/index.js';
import { HttpError } from '../ratelimit/types.js';
import type { Chain, EvmChain as EvmFwChain } from '../shared/chain.js';
import { chainSlugs } from '../shared/chain-slugs.js';
import type { WalletTokenHolding } from './provider.js';
import { providerRequestCache, RequestCache } from './request-cache.js';
import type { RpcSource } from './rpc-usage.js';
import type { TransferQuery } from './evm-fw-rpc-discovery.js';
import { recordRpcAttempt, recordRpcOutcome } from './rpc-usage.js';
export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
export const AGGREGATE3_SELECTOR = '82ad56cb';
export const BALANCE_OF_SELECTOR = '70a08231';
export const DECIMALS_SELECTOR = '313ce567';
export const DECIMALS_CALLDATA = `0x${DECIMALS_SELECTOR}`;
/** totalSupply() uint256 — the LF/holding-% denominator from the token contract. */
export const TOTAL_SUPPLY_SELECTOR = '18160ddd';
export const TOTAL_SUPPLY_CALLDATA = `0x${TOTAL_SUPPLY_SELECTOR}`;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** Keyless public endpoints (plan D3) — fail-over after the env primary. */
export const KEYLESS_RPC: Readonly<Partial<Record<Chain, string>>> = {
  base: 'https://mainnet.base.org',
  bsc: 'https://bsc-dataseed.binance.org',
  robinhood: 'https://rpc.mainnet.chain.robinhood.com',
  eth: 'https://ethereum-rpc.publicnode.com',
};

/** Only locally constructed messages are safe to log: both the endpoint URL and
 * a provider's JSON-RPC error text may contain the shared credential. */
export class SafeEvmError extends Error {}

/** Ordered, de-duplicated comma-separated env endpoints, then the public fallback. */
export function evmEndpointList(envUrls: string, keyless: string | undefined): string[] {
  const configured = envUrls.split(',').map((url) => url.trim()).filter(Boolean);
  return [...new Set([...configured, keyless?.trim() ?? ''].filter(Boolean))];
}

/** chainId (from the ONE map, shared/chain-slugs.ts — never a second copy) null
 *  ⇒ not an EVM chain ⇒ this client has no source for it. */
export function evmRpcEndpoints(chain: Chain): string[] {
  if (chainSlugs(chain).chainId === null) throw new Error(`evm rpc: chain ${chain} has no EVM RPC source`);
  const envUrl =
    chain === 'base'
      ? config.baseRpcUrl
      : chain === 'bsc'
        ? config.bscRpcUrl
        : chain === 'robinhood'
          ? config.robinhoodRpcUrl
          : chain === 'eth'
            ? config.ethRpcUrl
            : '';
  return evmEndpointList(envUrl, KEYLESS_RPC[chain]);
}

function stripHex(hex: string): string {
  const body = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (body.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(body)) throw new SafeEvmError('evm rpc: invalid hex');
  return body.toLowerCase();
}

/** One 32-byte ABI word holding a non-negative integer. */
function uintWord(n: number | bigint): string {
  return n.toString(16).padStart(64, '0');
}

/** One 32-byte ABI word holding a 20-byte address, left-padded. */
function addressWord(addr: string): string {
  if (!ADDRESS_RE.test(addr)) throw new SafeEvmError(`evm rpc: not an EVM address: ${addr.slice(0, 10)}`);
  return addr.slice(2).toLowerCase().padStart(64, '0');
}

export function balanceOfCalldata(wallet: string): string {
  return `0x${BALANCE_OF_SELECTOR}${addressWord(wallet)}`;
}

export interface Multicall3Call {
  readonly target: string;
  readonly allowFailure: boolean;
  /** Even-length hex, 0x prefix optional. */
  readonly callData: string;
}

/**
 * aggregate3 calldata, canonical ABI head/tail layout:
 * selector · offset(0x20) · length · per-tuple offsets (relative to the offset
 * area) · per tuple: target · allowFailure · bytes-offset(0x60) · bytes-length ·
 * zero-padded bytes. Byte-identical to real captured aggregate3 calldata
 * (celo exec-upgrade.sh golden vector in evm.test.ts).
 */
export function encodeAggregate3(calls: readonly Multicall3Call[]): string {
  if (calls.length === 0) throw new SafeEvmError('evm rpc: aggregate3 with no calls');
  const tuples = calls.map((c) => {
    const data = stripHex(c.callData);
    const padTo = Math.ceil(data.length / 64) * 64;
    return [
      addressWord(c.target),
      uintWord(c.allowFailure ? 1 : 0),
      uintWord(0x60),
      uintWord(data.length / 2),
      data.padEnd(padTo, '0'),
    ].join('');
  });
  const offsets: string[] = [];
  let at = calls.length * 32;
  for (const t of tuples) {
    offsets.push(uintWord(at));
    at += t.length / 2;
  }
  return `0x${AGGREGATE3_SELECTOR}${uintWord(0x20)}${uintWord(calls.length)}${offsets.join('')}${tuples.join('')}`;
}

export interface Multicall3Result {
  readonly success: boolean;
  /** 0x-prefixed returnData ('0x' when the sub-call returned nothing). */
  readonly returnData: string;
}

/** Strict decoder for `(bool success, bytes returnData)[]` — malformed input
 *  throws (SafeEvmError) instead of yielding a short/empty list, so the caller
 *  can never read a truncated batch as "holds nothing". */
export function decodeAggregate3(hex: string, expectedCount?: number): Multicall3Result[] {
  const body = stripHex(hex);
  const size = body.length / 2;
  const malformed = (): never => { throw new SafeEvmError('evm rpc: malformed aggregate3 result'); };
  const wordAt = (at: number): bigint => {
    if (at > size - 32) return malformed();
    return BigInt(`0x${body.slice(at * 2, (at + 32) * 2)}`);
  };
  // Offsets and lengths are byte indices into this response, NOT token amounts.
  const indexAt = (at: number): number => {
    const value = wordAt(at);
    return value <= BigInt(size) ? Number(value) : malformed();
  };
  if (wordAt(0) !== 32n) return malformed();
  const n = indexAt(32);
  if (expectedCount !== undefined && n !== expectedCount) {
    throw new SafeEvmError(`evm rpc: aggregate3 returned ${n}/${expectedCount} results`);
  }
  const out: Multicall3Result[] = [];
  let next = n * 32;
  for (let i = 0; i < n; i++) {
    if (indexAt(64 + i * 32) !== next) return malformed();
    const tuple = 64 + next;
    const success = wordAt(tuple);
    if (success > 1n || wordAt(tuple + 32) !== 64n) return malformed();
    const len = indexAt(tuple + 64);
    const start = tuple + 96;
    const padded = Math.ceil(len / 32) * 32;
    if (padded > size - start || !/^0*$/.test(body.slice((start + len) * 2, (start + padded) * 2))) return malformed();
    out.push({ success: success === 1n, returnData: `0x${body.slice(start * 2, (start + len) * 2)}` });
    next += 96 + padded;
  }
  return 64 + next === size ? out : malformed();
}

/** balanceOf returnData → raw uint256; null when it is not exactly one ABI word
 *  (a non-standard token returning garbage must never become a fake balance). */
export function decodeUint256(returnData: string): bigint | null {
  try {
    const body = stripHex(returnData);
    return body.length === 64 ? BigInt(`0x${body}`) : null;
  } catch {
    return null;
  }
}

/** decimals() returnData → uint8 (0..255); null when absent or out of range. */
export function decodeDecimals(returnData: string): number | null {
  const v = decodeUint256(returnData);
  return v !== null && v <= 255n ? Number(v) : null;
}

/** Raw uint256 → token units — the SAME unit the sol path yields
 *  (uiAmountString). BigInt string walk, so the integer part never floats. */
export function rawToTokenUnits(raw: bigint, decimals: number): number {
  if (decimals === 0) return Number(raw);
  const s = raw.toString().padStart(decimals + 1, '0');
  const cut = s.length - decimals;
  return Number(`${s.slice(0, cut)}.${s.slice(cut)}`);
}

function decimalsKey(chain: Chain, ca: string): string {
  return `${chain}:${ca.toLowerCase()}`;
}

type FwRpc = (method: string, params: unknown[]) => Promise<unknown>;
type VerifiedSender = { timestampSec: number; nonce: bigint };

interface FwBlock {
  readonly blockNumber: number;
  readonly timestampSec: number;
  readonly blockHash: string;
  readonly parentHash: string | null;
  readonly miner: string | null;
  readonly transactions: unknown;
}

export interface EvmFwSnapshot {
  readonly blockNumber: number;
  readonly timestampSec: number;
  readonly blockHash: string;
  /** Optional indexed RPC extension. Rows are hints, never state or age proofs. */
  assetTransfers?(query: TransferQuery): Promise<unknown>;
  supply(ca: string): Promise<bigint>;
  balances(ca: string, addresses: string[]): Promise<(bigint | null)[]>;
  code(address: string): Promise<string>;
  verifySender(hash: string, address: string): Promise<VerifiedSender | null>;
  nonceBefore(address: string, cutoffSec: number): Promise<bigint | null>;
  verifyCanonical(): Promise<boolean>;
}

const FW_BALANCE_BATCH = 100;
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
// A successful empty aggregate3 has one exact ABI response (offset and zero length).
const EMPTY_AGGREGATE = { to: MULTICALL3_ADDRESS, data: `0x${AGGREGATE3_SELECTOR}${uintWord(32)}${uintWord(0)}` };
const EMPTY_AGGREGATE_RESULT = `0x${uintWord(32)}${uintWord(0)}`;
// Parlia's IsSystemTransaction destination set (bnb-chain/bsc/consensus/parlia).
const BSC_SYSTEM_TARGET = /^0x0{36}(?:100[0-7]|200[02456]|3000)$/;

class UnavailableFwHistory extends SafeEvmError {}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function quantity(value: unknown): bigint | null {
  return typeof value === 'string' && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(value) ? BigInt(value) : null;
}

function safeIndex(value: unknown): number | null {
  const n = quantity(value);
  return n !== null && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
}

function hash32(value: unknown): string | null {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value) ? value.toLowerCase() : null;
}

async function fwBlock(rpc: FwRpc, tag: string): Promise<FwBlock | null> {
  const raw = await rpc('eth_getBlockByNumber', [tag, false]);
  if (!record(raw)) return null;
  const blockNumber = safeIndex(raw.number);
  const timestampSec = safeIndex(raw.timestamp);
  const blockHash = hash32(raw.hash);
  if (blockNumber === null || timestampSec === null || blockHash === null) return null;
  if (tag !== 'finalized' && tag !== `0x${blockNumber.toString(16)}`) return null;
  const miner = typeof raw.miner === 'string' && ADDRESS_RE.test(raw.miner) ? raw.miner.toLowerCase() : null;
  return { blockNumber, timestampSec, blockHash, parentHash: hash32(raw.parentHash), miner, transactions: raw.transactions };
}

function signatureScalar(value: unknown, max: bigint): boolean {
  // Clients return both padded 32-byte DATA and unpadded hex QUANTITY for r/s.
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) return false;
  const n = BigInt(value);
  return n > 0n && n <= max;
}

/** A canonical block's node already verified the ECDSA signature of these
 * ordinary envelopes. Rollup deposits/retries/system messages can have a `from`
 * and a nonce too; neither is evidence that the account signed a transaction. */
function ordinarySigned(tx: Record<string, unknown>, chainId: bigint): boolean {
  const type = quantity(tx.type);
  if (type === null || type > 4n || !signatureScalar(tx.r, SECP256K1_ORDER - 1n)) return false;
  // Typed envelopes all postdate EIP-2; only historical legacy sends could have a high s.
  if (!signatureScalar(tx.s, type === 0n ? SECP256K1_ORDER - 1n : SECP256K1_ORDER / 2n)) return false;
  if (tx.sourceHash != null || tx.isSystemTx === true || tx.isSystemTransaction === true) return false;
  const v = quantity(tx.v);
  const parity = quantity(tx.yParity);
  if (tx.yParity != null && parity !== 0n && parity !== 1n) return false;
  const declaredChain = quantity(tx.chainId);
  if (type !== 0n) {
    const bit = tx.v != null ? v : parity;
    return declaredChain === chainId && (bit === 0n || bit === 1n) && (parity === null || bit === parity);
  }
  if (v === null) return false;
  if (v === 27n || v === 28n) { // pre-EIP-155 legacy
    return (tx.chainId == null || declaredChain === 0n || declaredChain === chainId) && (parity === null || parity === v - 27n);
  }
  return v >= 35n && (v - 35n) / 2n === chainId && (tx.chainId == null || declaredChain === chainId)
    && (parity === null || parity === (v - 35n) % 2n);
}

async function fwSender(rpc: FwRpc, chainId: bigint, head: FwBlock, hash: string, address: string): Promise<VerifiedSender | null> {
  const want = hash32(hash);
  if (!want || !ADDRESS_RE.test(address)) return null;
  const tx = await rpc('eth_getTransactionByHash', [want]);
  if (!record(tx) || hash32(tx.hash) !== want || typeof tx.from !== 'string' || tx.from.toLowerCase() !== address.toLowerCase()) return null;
  if (!ordinarySigned(tx, chainId)) return null;
  const height = safeIndex(tx.blockNumber);
  const blockHash = hash32(tx.blockHash);
  const index = safeIndex(tx.transactionIndex);
  const nonce = quantity(tx.nonce);
  if (height === null || height > head.blockNumber || !blockHash || index === null || nonce === null || nonce >= (1n << 64n) - 1n) return null;
  // A lookup by hash alone can return a pending or orphaned transaction.
  // Check its inclusion by index in the CANONICAL block at that height.
  const block = height === head.blockNumber ? head : await fwBlock(rpc, `0x${height.toString(16)}`);
  if (!block || block.blockHash !== blockHash || block.timestampSec > head.timestampSec) return null;
  if (!Array.isArray(block.transactions) || hash32(block.transactions[index]) !== want) return null;
  // BSC validator system calls CAN carry real signatures and an ordinary type:
  // Parlia also checks the beneficiary, system destination and zero effective gas price.
  if (Number(chainId) === chainSlugs('bsc').chainId && typeof tx.to === 'string' && BSC_SYSTEM_TARGET.test(tx.to)
      && (block.miner === null || block.miner === address.toLowerCase()) && (quantity(tx.gasPrice) ?? 0n) === 0n) return null;
  // No success/receipt filter: a reverted top-level send consumed the sender's nonce.
  return { timestampSec: block.timestampSec, nonce };
}

async function fwCanonical(rpc: FwRpc, chainId: bigint, snapshot: FwBlock): Promise<boolean> {
  if (quantity(await rpc('eth_chainId', [])) !== chainId) return false;
  const finalized = await fwBlock(rpc, 'finalized');
  if (!finalized || finalized.blockNumber < snapshot.blockNumber || finalized.timestampSec < snapshot.timestampSec) return false;
  if (finalized.blockNumber === snapshot.blockNumber && finalized.blockHash !== snapshot.blockHash) return false;
  const block = await fwBlock(rpc, `0x${snapshot.blockNumber.toString(16)}`);
  return block !== null && block.blockHash === snapshot.blockHash && block.timestampSec === snapshot.timestampSec;
}

/** Find adjacent canonical blocks on opposite sides of the cutoff. In particular,
 * a zero nonce at just ANY older block is not proof of freshness. Timestamps
 * can repeat on rollups. At most ceil(log2(height + 1)) + 1 header reads. */
async function cutoffParentHash(rpc: FwRpc, head: FwBlock, cutoff: number): Promise<string | null> {
  let before: FwBlock | null = null;
  let after = head;
  for (;;) {
    const lo: number = before?.blockNumber ?? -1;
    if (after.blockNumber - lo <= 1) break;
    const mid: number = lo + Math.floor((after.blockNumber - lo) / 2);
    const block = await fwBlock(rpc, `0x${mid.toString(16)}`);
    if (!block || block.timestampSec > after.timestampSec || (before && block.timestampSec < before.timestampSec)) return null;
    if (block.timestampSec < cutoff) before = block;
    else after = block;
  }
  return before && after.parentHash === before.blockHash ? before.blockHash : null;
}

function historicalNonces(rpc: FwRpc, head: FwBlock): EvmFwSnapshot['nonceBefore'] {
  // Each scan has one rolling cutoff for all holders. Share the in-flight
  // binary search too, without caching balances or caller-specific failures.
  const boundaries = new Map<number, Promise<string | null>>();
  return async (address, cutoff) => {
    if (!ADDRESS_RE.test(address) || !Number.isSafeInteger(cutoff) || cutoff <= 0 || cutoff > head.timestampSec) return null;
    try {
      let lookup = boundaries.get(cutoff);
      if (!lookup) {
        lookup = cutoffParentHash(rpc, head, cutoff);
        boundaries.set(cutoff, lookup);
      }
      const blockHash = await lookup;
      if (!blockHash) return null; // before genesis, incomplete or inconsistent headers
      const nonce = quantity(await rpc('eth_getTransactionCount', [address, { blockHash, requireCanonical: true }]));
      return nonce !== null && nonce < (1n << 64n) ? nonce : null;
    } catch (err) {
      if (!(err instanceof UnavailableFwHistory)) throw err; // never swallow abort, quota or transport failures
      boundaries.set(cutoff, Promise.resolve(null)); // no archive state for this proof
      return null;
    }
  };
}

function finalizedFwReads(rpc: FwRpc, chainId: bigint, head: FwBlock): EvmFwSnapshot {
  // EIP-1898: an endpoint must serve this exact canonical state or return an
  // error. Never retry these reads against `latest` or a different backend.
  const ref = { blockHash: head.blockHash, requireCanonical: true };
  async function call(to: string, data: string): Promise<string> {
    if (!ADDRESS_RE.test(to)) throw new SafeEvmError('evm rpc: invalid contract address');
    const result = await rpc('eth_call', [{ to, data }, ref]);
    if (typeof result !== 'string' || !result.startsWith('0x')) throw new SafeEvmError('evm rpc: malformed eth_call result');
    return result;
  }
  return {
    blockNumber: head.blockNumber, timestampSec: head.timestampSec, blockHash: head.blockHash,
    assetTransfers: query => rpc('alchemy_getAssetTransfers', [{ ...query,
      fromBlock: '0x0', toBlock: `0x${head.blockNumber.toString(16)}`, withMetadata: false,
    }]),
    async supply(ca) {
      const raw = decodeUint256(await call(ca, TOTAL_SUPPLY_CALLDATA));
      if (raw === null) throw new SafeEvmError('evm rpc: totalSupply is not a uint256');
      return raw;
    },
    async balances(ca, addresses) {
      if (!ADDRESS_RE.test(ca)) throw new SafeEvmError('evm rpc: invalid token address');
      const out: (bigint | null)[] = [];
      for (let i = 0; i < addresses.length; i += FW_BALANCE_BATCH) {
        const calls = addresses.slice(i, i + FW_BALANCE_BATCH).map(address => ({
          target: ca, allowFailure: true, callData: balanceOfCalldata(address),
        }));
        const results = decodeAggregate3(await call(MULTICALL3_ADDRESS, encodeAggregate3(calls)), calls.length);
        for (const result of results) out.push(result.success ? decodeUint256(result.returnData) : null);
      }
      return out;
    },
    async code(address) {
      if (!ADDRESS_RE.test(address)) throw new SafeEvmError('evm rpc: invalid account address');
      const result = await rpc('eth_getCode', [address, ref]);
      if (typeof result !== 'string' || !result.startsWith('0x')) throw new SafeEvmError('evm rpc: malformed eth_getCode result');
      return `0x${stripHex(result)}`;
    },
    verifySender: (hash, address) => fwSender(rpc, chainId, head, hash, address),
    nonceBefore: historicalNonces(rpc, head),
    verifyCanonical: () => fwCanonical(rpc, chainId, head),
  };
}

function unlessAborted<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  if (!signal) return run();
  const stopped = () => new SafeEvmError('evm rpc: snapshot aborted');
  if (signal.aborted) return Promise.reject(stopped());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(stopped());
    signal.addEventListener('abort', onAbort, { once: true });
    run().then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export class EvmRpcClient {
  readonly name = 'evm-rpc';
  private readonly decimalsCache = new Map<string, number>();
  private readonly endpointScopes = new Map<Chain, string>();
  private readonly requestCache: RequestCache;

  constructor(
    private readonly endpointsFor: (chain: Chain) => readonly string[] = evmRpcEndpoints,
    private readonly timeoutMs = 30_000,
    requestCache = providerRequestCache,
    private readonly source: RpcSource = 'application',
  ) {
    this.requestCache = requestCache;
  }

  /**
   * Holdings in TOKEN UNITS for the (wallet, CA) pairs asked for. A successful
   * balanceOf returning zero is a real zero; a reverted call or unknown scale
   * is omitted so callers preserve their last known value rather than inventing
   * a zero. Non-uint256 balanceOf data is omitted for the same reason.
   */
  async walletTokenHoldings(wallet: string, chain: Chain, cas: readonly string[]): Promise<WalletTokenHolding[]> {
    if (!ADDRESS_RE.test(wallet)) throw new Error(`evm rpc: wallet is not an EVM address (${wallet.slice(0, 10)})`);
    const valid = cas.filter((ca) => {
      if (ADDRESS_RE.test(ca)) return true;
      log.warn(`[evm] ${chain}: tracked CA is not an EVM address — skipped`, ca.slice(0, 12));
      return false;
    });
    if (valid.length === 0) return [];
    return timed('evm aggregate3', { chain, wallet: wallet.slice(0, 6), pairs: valid.length }, () =>
      this.fetchHoldings(wallet, chain, valid),
    );
  }

  private async fetchHoldings(wallet: string, chain: Chain, cas: readonly string[]): Promise<WalletTokenHolding[]> {
    const needDecimals = cas.filter((ca) => !this.decimalsCache.has(decimalsKey(chain, ca)));
    const calls: Multicall3Call[] = [
      ...cas.map((ca) => ({ target: ca, allowFailure: true, callData: balanceOfCalldata(wallet) })),
      ...needDecimals.map((ca) => ({ target: ca, allowFailure: true, callData: DECIMALS_CALLDATA })),
    ];
    const results = decodeAggregate3(await this.ethCall(chain, encodeAggregate3(calls)));
    if (results.length !== calls.length) {
      throw new SafeEvmError(`evm rpc: aggregate3 returned ${results.length}/${calls.length} results`);
    }
    needDecimals.forEach((ca, i) => {
      const r = results[cas.length + i];
      if (r === undefined || !r.success) return;
      const d = decodeDecimals(r.returnData);
      if (d !== null) this.decimalsCache.set(decimalsKey(chain, ca), d);
    });
    const rows: WalletTokenHolding[] = [];
    cas.forEach((ca, i) => {
      const r = results[i];
      if (r === undefined) return;
      if (!r.success) {
        log.warn(`[evm] ${chain} ${ca.slice(0, 10)}: balanceOf reverted — skipped`);
        return;
      }
      const raw = decodeUint256(r.returnData);
      if (raw === null) {
        log.warn(`[evm] ${chain} ${ca.slice(0, 10)}: balanceOf returned non-uint256 data — skipped`);
        return;
      }
      if (raw === 0n) {
        rows.push({ ca, amount: 0 });
        return;
      }
      const d = this.decimalsCache.get(decimalsKey(chain, ca));
      if (d === undefined) {
        log.warn(`[evm] ${chain} ${ca.slice(0, 10)}: decimals unavailable — balance skipped (never guess a scale)`);
        return;
      }
      rows.push({ ca, amount: rawToTokenUnits(raw, d) });
    });
    return rows;
  }

  /** eth_call(Multicall3, data) — endpoints in order; the last failure is
   *  rethrown with a URL-free message (may carry the Alchemy key). */
  private async ethCall(chain: Chain, data: string): Promise<string> {
    const result = await this.rpc(chain, 'eth_call', [{ to: MULTICALL3_ADDRESS, data }, 'latest']);
    if (typeof result !== 'string') throw new SafeEvmError('evm rpc: malformed eth_call body');
    return result;
  }

  /** Total supply of `ca` in TOKEN UNITS via ONE Multicall3 eth_call: totalSupply()
   *  plus decimals() only while the scale is uncached. null when the CA is not a
   *  contract, totalSupply reverts, or decimals is unknowable — never a guessed
   *  number (the caller leaves holding pct null on null). */
  async tokenSupply(ca: string, chain: Chain): Promise<number | null> {
    if (!ADDRESS_RE.test(ca)) return null;
    const needDecimals = !this.decimalsCache.has(decimalsKey(chain, ca));
    const calls: Multicall3Call[] = [
      { target: ca, allowFailure: true, callData: TOTAL_SUPPLY_CALLDATA },
      ...(needDecimals ? [{ target: ca, allowFailure: true, callData: DECIMALS_CALLDATA }] : []),
    ];
    const results = decodeAggregate3(await this.ethCall(chain, encodeAggregate3(calls)));
    const sup = results[0];
    if (sup === undefined || !sup.success) return null;
    const raw = decodeUint256(sup.returnData);
    if (raw === null || raw === 0n) return null;
    let decimals = this.decimalsCache.get(decimalsKey(chain, ca));
    if (decimals === undefined) {
      const dec = results[1];
      const decoded = dec !== undefined && dec.success ? decodeDecimals(dec.returnData) : null;
      if (decoded === null) return null;
      decimals = decoded;
      this.decimalsCache.set(decimalsKey(chain, ca), decoded);
    }
    return rawToTokenUnits(raw, decimals);
  }

  /** eth_getTransactionByHash → the sender (tx.from, lowercased) or null when the
   *  hash is unknown or carries no valid `from`. */
  async transactionFrom(txHash: string, chain: Chain): Promise<string | null> {
    const result = await this.rpc(chain, 'eth_getTransactionByHash', [txHash]);
    const from = (result as { from?: unknown } | null)?.from;
    return typeof from === 'string' && ADDRESS_RE.test(from) ? from.toLowerCase() : null;
  }

  /** Fail over only while opening. Every read afterwards, including the final
   * chain/finality check, stays on the one endpoint that attested this header. */
  async fwSnapshot(chain: EvmFwChain, signal?: AbortSignal, stats?: FwRpcStats): Promise<EvmFwSnapshot> {
    const id = chainSlugs(chain).chainId;
    if (id === null) throw new SafeEvmError('evm rpc: not an EVM chain');
    const chainId = BigInt(id);
    let last = 'no endpoint';
    for (const [index, endpoint] of this.endpointsFor(chain).entries()) {
      const provider = rpcProvider(endpoint, endpoint === KEYLESS_RPC[chain]);
      const rpc: FwRpc = (method, params) => {
        const span = stats?.begin(method, provider, index === 0 ? 'primary' : 'fallback');
        return unlessAborted(signal, () => this.requestAt(chain, index, endpoint, method, params, 2, signal, provider === 'alchemy', span))
          .catch(error => { span?.reject(error, signal?.aborted === true); throw error; });
      };
      try {
        if (quantity(await rpc('eth_chainId', [])) !== chainId) throw new SafeEvmError('chain ID mismatch');
        const head = await fwBlock(rpc, 'finalized');
        if (!head) throw new SafeEvmError('missing or malformed finalized header');
        // Some nodes serve finalized headers but only support numbered state tags.
        // Discover this BEFORE binding the scan; a later read must never swap forks.
        const probe = await rpc('eth_call', [EMPTY_AGGREGATE, { blockHash: head.blockHash, requireCanonical: true }]);
        if (probe !== EMPTY_AGGREGATE_RESULT) throw new SafeEvmError('finalized Multicall3 state unavailable');
        return finalizedFwReads(rpc, chainId, head);
      } catch (err) {
        if (err instanceof FwAlchemyBudgetExceeded) throw err; // a different endpoint is not a new spend allowance
        if (signal?.aborted) throw new SafeEvmError('evm rpc: snapshot aborted');
        last = err instanceof SafeEvmError || err instanceof HttpError ? err.message : 'transport failure';
      }
    }
    throw new SafeEvmError(`evm rpc: no finalized ${chain} snapshot (${last})`);
  }

  /** One JSON-RPC POST — endpoints in order; the LAST failure is rethrown with a
   *  URL-free message (may carry the Alchemy key). A null result (e.g. unknown tx)
   *  is a legitimate answer and is returned as-is. */
  private async rpc(chain: Chain, method: string, params: unknown[]): Promise<unknown> {
    const endpoints = this.endpointsFor(chain);
    if (endpoints.length === 0) {
      throw new Error(`evm rpc: no endpoint for ${chain} (set BASE_RPC_URL/BSC_RPC_URL/ROBINHOOD_RPC_URL/ETH_RPC_URL)`);
    }
    const scope = this.endpointScopes.get(chain) ?? createHash('sha256').update(endpoints.join('\0')).digest('hex');
    this.endpointScopes.set(chain, scope);
    const key = `${scope}|evm|${chain}|${method}|${JSON.stringify(params)}`;
    const ttlMs = method === 'eth_call' && params[1] === 'latest' ? 2_000
      : method === 'eth_getTransactionByHash' ? 300_000 : 0;
    return this.requestCache.run(key, ttlMs, async () => {
      let last = 'error';
      for (const [index, endpoint] of endpoints.entries()) {
        try {
          return await this.requestAt(chain, index, endpoint, method, params, 1);
        } catch (e) {
          last = e instanceof SafeEvmError || e instanceof HttpError ? e.message : 'transport failure';
        }
      }
      throw new Error(`evm rpc ${method} failed (${chain}): ${last.slice(0, 160)}`);
    }, (result) => result !== null);
  }

  /** Shared, metered transport for both endpoint failover and pinned FW reads.
   * Raw URLs, upstream messages, fetch errors and AbortSignal reasons stay private. */
  private async requestAt(chain: Chain, index: number, endpoint: string, method: string, params: unknown[], priority: 1 | 2,
    signal?: AbortSignal, fwAlchemy = false, span?: FwRpcSpan): Promise<unknown> {
    const limiter = index === 0 ? 'evm-rpc' : 'evm-rpc-fallback';
    const opts = priority === 2 ? { priority, caller: `evm_fw:${chain}`, deadlineAt: span?.deadlineAt } : { priority };
    const res = await limiters.run(limiter, opts, async () => {
      if (signal?.aborted) throw new SafeEvmError('evm rpc: snapshot aborted'); // also checked when a queued retry finally runs
      if (fwAlchemy) reserveFwAlchemyCu(method); // physical attempt, including retries, never charge an unsent queued read
      span?.dispatch();
      recordRpcAttempt('evm', this.source, chain, index);
      let response: Response;
      const timeout = AbortSignal.timeout(this.timeoutMs);
      try {
        response = await fetch(endpoint, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch {
        span?.record(signal?.aborted ? 'aborted' : timeout.aborted ? 'timeout' : 'transport');
        recordRpcOutcome('evm', this.source, chain, index, false);
        throw new SafeEvmError('evm rpc: transport failure');
      }
      if (!response.ok) {
        span?.http(response.status);
        void response.body?.cancel().catch(() => {});
        recordRpcOutcome('evm', this.source, chain, index, false, response.status === 402);
        throw new HttpError(response.status, response.headers.get('retry-after'), `evm rpc ${response.status}`);
      }
      return response;
    });
    const json: unknown = await res.json().catch(() => null);
    if (!record(json) || json.error != null || json.result === undefined) {
      recordRpcOutcome('evm', this.source, chain, index, false);
      const err = record(json) && record(json.error) ? json.error : null;
      span?.record(err ? 'rpc_error' : 'invalid_response');
      if (err && (method === 'eth_getBlockByNumber' || method === 'eth_getTransactionCount')) {
        // EIP-1474 not found / unsupported, or a client reporting a pruned trie
        // via its generic execution error. Do not echo upstream text/URLs.
        const unavailable = err.code === -32001 || err.code === -32004 || err.code === -32601 || err.code === -32602
          || ((err.code === -32000 || err.code === -32603) && typeof err.message === 'string'
            && /pruned|missing trie node|historical state|archive node|header not found|not canonical|state (?:is )?(?:unavailable|not available)/i.test(err.message));
        if (unavailable) throw new UnavailableFwHistory('evm rpc: historical state unavailable');
      }
      const code = err && Number.isSafeInteger(err.code) ? ` (code ${err.code})` : '';
      throw new SafeEvmError(`evm rpc: invalid ${method} response${code}`);
    }
    span?.record('ok');
    recordRpcOutcome('evm', this.source, chain, index, true);
    return json.result;
  }
}

export function evmFwRpcOverride(chain: Chain): string | undefined {
  return process.env[`EVM_FW_${chain.toUpperCase()}_RPC_URL`]?.trim() || undefined;
}

const fwRpcClient = new EvmRpcClient(chain => {
  // An explicit producer endpoint must not reroute other gateway reads or spill paid discovery onto a public node.
  const endpoint = evmFwRpcOverride(chain);
  return endpoint ? [endpoint] : evmRpcEndpoints(chain);
});

export function evmFwSnapshot(chain: EvmFwChain, signal?: AbortSignal, stats?: FwRpcStats): Promise<EvmFwSnapshot> {
  return fwRpcClient.fwSnapshot(chain, signal, stats);
}
