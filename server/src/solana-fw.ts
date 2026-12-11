import { config } from './config.js';
import {
  getWalletAges,
  getWalletAgeStats,
  getSetting,
  saveWalletAges,
  setSetting,
  type WalletAgeEntry,
} from './db.js';
import { readDashboardSolanaFw, readGmgnFw, type GmgnFw } from './gmgn-fw.js';
import { claimNativeFw, nativeFwFreshnessStats, nativeFwQueueHealth, publishNativeFw, retryNativeFw, type NativeFwClaim } from './native-fw-queue.js';
import { getSharedSolanaRpc, RepeatedWalletHistoryError, SolanaFwBudgetError, SolanaRpcClient, type SignatureRow, type SolanaFwBudget } from './providers/solana.js';
import type { FwMint } from './providers/solana-raw.js';
import { freshInWholeDays, isMaterialHolding } from './fw-rules.js';

export const SOLANA_FW_CACHE_KIND = 'solanaFw';
export const SOLANA_FW_POLL_MS = 15_000;
export const SOLANA_FW_ADAPTIVE_MEDIUM_PAGES = 20;
export const SOLANA_FW_ADAPTIVE_LARGE_PAGES = 50;

/** Stretch refresh cadence for mega-holder tokens (20..49 pages: 4x, >=50 pages: 8x). */
export function solanaFwRefreshIntervalMs(baseIntervalMs: number, holderPages: number): number {
  if (holderPages >= SOLANA_FW_ADAPTIVE_LARGE_PAGES) return Math.max(baseIntervalMs, 8 * baseIntervalMs);
  if (holderPages >= SOLANA_FW_ADAPTIVE_MEDIUM_PAGES) return Math.max(baseIntervalMs, 4 * baseIntervalMs);
  return baseIntervalMs;
}

/** Dashboard history keeps its measurement time; only the Solana scan interval decides freshness. */
export function solanaFwForDisplay(fw: GmgnFw | undefined, now: number): GmgnFw | undefined {
  if (!fw || !Number.isSafeInteger(fw.updatedAt) || fw.updatedAt <= 0 || fw.updatedAt > now) return undefined;
  const current = now - fw.updatedAt < config.solanaFwIntervalMs;
  return current === fw.current ? fw : { ...fw, current };
}

const MAX_RECENT_RUNS = 120;

export interface SolanaFwRunSample {
  ts: number;
  ca: string;
  durMs: number;
  credits: number;
  cacheHits: number;
  checked: number;
}

export interface SolanaFwHealthSnapshot {
  mode: 'off' | 'shadow' | 'prefer';
  intervalMs: number;
  tracked: number;
  due: number;
  staleCount: number;
  lastPublishedAt: number | null;
  oldestOverdueMs: number;
  checkedAt: number;
}

export interface SolanaFwStatsSnapshot {
  walletAgeTotal: number;
  walletAgeEstablished: number;
  recentRuns: SolanaFwRunSample[];
  health?: SolanaFwHealthSnapshot;
}

const recentSolanaFwRuns: SolanaFwRunSample[] = [];

/** Returns wallet_age DB counts and recent per-CA Solana FW execution stats for monitor telemetry. */
export function getSolanaFwStats(): SolanaFwStatsSnapshot {
  let walletAgeTotal = 0;
  let walletAgeEstablished = 0;
  let health: SolanaFwHealthSnapshot | undefined;
  try {
    const counts = getWalletAgeStats();
    walletAgeTotal = counts.total;
    walletAgeEstablished = counts.established;
    const now = Date.now();
    const queue = nativeFwQueueHealth('sol', SOLANA_FW_CACHE_KIND, config.solanaFwIntervalMs, now);
    const freshness = nativeFwFreshnessStats('sol', SOLANA_FW_CACHE_KIND, config.solanaFwIntervalMs, now);
    health = {
      mode: config.solanaFwMode === 'prefer' || config.solanaFwMode === 'shadow' ? config.solanaFwMode : 'off',
      intervalMs: config.solanaFwIntervalMs,
      tracked: queue.tracked,
      due: queue.due,
      staleCount: freshness.staleCount,
      lastPublishedAt: freshness.lastPublishedAt,
      oldestOverdueMs: queue.oldestOverdueMs,
      checkedAt: now,
    };
  } catch {
    // DB may not be initialized in isolated unit tests.
  }
  return {
    walletAgeTotal,
    walletAgeEstablished,
    recentRuns: [...recentSolanaFwRuns],
    ...(health ? { health } : {}),
  };
}

const THROTTLE_KEY = 'solanaFwThrottle';
type Lane = NativeFwClaim['lane'];
type Turn = SolanaFwBudget & { inventoryRpc: NonNullable<SolanaFwBudget['inventoryRpc']>; controller: AbortController; lane: Lane; stage: 'mint' | 'holders' | 'ages' | 'publish'; pagesRead: number; accountsRead: number };
const busy = { fast: false, slow: false };

function newTurn(lane: Lane, start: number) {
  const ms = Math.max(1, Math.floor(Math.min(config.solanaFwIntervalMs, lane === 'fast' ? 60_000 : 300_000)));
  const deadlineAt = start + ms;
  const controller = new AbortController();
  const remaining = Math.max(0, Math.min(ms, deadlineAt - Date.now()));
  // Keep the controller alive even while a child is suspended reading a response body.
  const timer = setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), remaining);
  const turn: Turn = { lane, stage: 'mint', deadlineAt, signal: controller.signal, controller, inventoryRpc: { sends: 0, http429: 0, gates: 0 }, historyRpc: {}, pagesRead: 0, accountsRead: 0 };
  return { turn, timer };
}

function checkBudget(turn: Turn, error?: unknown): void {
  if (error instanceof SolanaFwBudgetError || turn.signal.aborted || Date.now() >= turn.deadlineAt) {
    // A queued read can decline early. Cancel its sibling age requests as well.
    turn.controller.abort();
    throw error instanceof SolanaFwBudgetError ? error : new SolanaFwBudgetError();
  }
}

const MAX_HIGH_TX_EXTRA_PAGES = 10;
const SIG_BATCH_SIZE = 10;
const MIN_WALLET_AGE_CONCURRENCY = 2;
const MAX_WALLET_AGE_CONCURRENCY = 16;

/** Well-known CEX, DEX/AMM authority, and system addresses excluded from FW% with 0 RPC. */
export const KNOWN_NON_FRESH_WALLETS: ReadonlySet<string> = new Set([
  // System / Wrapped SOL / Burn
  '11111111111111111111111111111111',
  'So11111111111111111111111111111111111111112',
  '1nc1nerator11111111111111111111111111111111',
  // Binance
  '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9',
  '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
  '2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S',
  'AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2',
  // Coinbase
  'H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS',
  'GJRs4FwHtemZ5ZE9x3FNvJ8TMwitKTh21yxdRPqn7npE',
  '2AQdpHJ2JpcEgPiATUXjQxA8QmafFegfQwSLWSprPicm',
  // OKX
  '5VCwKtCXgCJ6kit5FybXjvriW3xELsFDhYrPSqtJNmcD',
  'is6MTRvbgpazMsbf1g2jPs6j2N9a6J4y2h2P3v5sH6S',
  // Bybit
  '6F6Rg3kJ7n4z4vL1k1rH5Q5c9n2hP7e3rF2M4o7vB8vY',
  // Gate.io / KuCoin / MEXC / Kraken / Bitget
  'u6PJ8DtQuPFnfmwHbGFULQ4u4EgjDiyYKjVEsynXq2w',
  'BmFdpraQhkiDQE6SnfG5omcA1VwzqfXrwtNYBwWTymy6',
  'ASTyfSima4LLAdDgoFGkgqoKowG1LZFDr9fAQrg7iaJZ',
  'FWznbcNXWQuHTawe9RxvQ2LdCENssh12dsznf4RiouN5',
  'A77HErqtfN1hLLpvZ9pC56k6X3c2pS5q4G5K8p5t7K7a',
  // DEX / Router / Program Authorities
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
  'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
  'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
  'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
]);
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B58_MAP = new Map([...B58_ALPHABET].map((ch, idx) => [ch, idx]));
const ED25519_P = (1n << 255n) - 19n;
const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

export function getRpc(): SolanaRpcClient {
  return getSharedSolanaRpc();
}

function decodeBase58(input: string): Buffer | null {
  if (!BASE58.test(input)) return null;
  const bytes: number[] = [0];
  for (const ch of input) {
    const val = B58_MAP.get(ch);
    if (val === undefined) return null;
    let carry = val;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  while (bytes.length > 0 && bytes[bytes.length - 1] === 0) bytes.pop();
  for (const ch of input) {
    if (ch !== '1') break;
    bytes.push(0);
  }
  if (bytes.length !== 32) return null;
  return Buffer.from(bytes.reverse());
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let res = 1n;
  let b = ((base % mod) + mod) % mod;
  while (exp > 0n) {
    if (exp & 1n) res = (res * b) % mod;
    b = (b * b) % mod;
    exp >>= 1n;
  }
  return res;
}

/** Off-curve Solana addresses (PDAs / LP vaults / program accounts) are excluded from holder FW%. */
export function isOnCurveAddress(address: string): boolean {
  const raw = decodeBase58(address);
  if (!raw) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(raw[i]);
  y &= (1n << 255n) - 1n;
  if (y >= ED25519_P) return false;
  const y2 = (y * y) % ED25519_P;
  const u = (y2 - 1n + ED25519_P) % ED25519_P;
  const v = (ED25519_D * y2 + 1n) % ED25519_P;
  const v3 = (((v * v) % ED25519_P) * v) % ED25519_P;
  const v7 = (((v3 * v3) % ED25519_P) * v) % ED25519_P;
  const uv7 = (u * v7) % ED25519_P;
  const x = (((u * v3) % ED25519_P) * modPow(uv7, (ED25519_P - 5n) / 8n, ED25519_P)) % ED25519_P;
  const vx2 = (((v * x) % ED25519_P) * x) % ED25519_P;
  return vx2 === u || vx2 === (ED25519_P - u) % ED25519_P;
}

const ASSUMED_WALLET_AGE_DAYS = 30;

type AgeIssue = 'empty_history' | 'missing_or_invalid_time' | 'missing_time' | 'invalid_time' | 'future_time'
  | 'slot_time_unavailable' | 'slot_time_null' | 'slot_time_invalid' | 'slot_time_future'
  | 'repeating_cursor' | 'first_rpc' | 'continuation_rpc' | 'repeated_first_rpc' | 'repeated_continuation_rpc'
  | 'repeated_empty_history' | 'repeated_missing_time';
type AgeEvidence = WalletAgeEntry | AgeIssue;

type SignaturePage = SignatureRow[];
type AgeRecovery = { oldTxProofs: number; slotTimeSends: number; slotTimeRecovered: number };
type AgeLookup = {
  capturedAt: number; isFresh: (ms: number) => boolean; rpc: SolanaRpcClient; turn: Turn;
  recovery: AgeRecovery; onSlotSend: () => void; onPage: () => void; onAgeSend: () => void;
};

function observedTime(seconds: SignaturePage[number]['blockTime'], capturedAt: number) {
  if (seconds == null) return 'missing_time';
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isSafeInteger(seconds * 1000)) return 'invalid_time';
  const ms = seconds * 1000;
  return ms > capturedAt ? 'future_time' : ms;
}

async function recoverSlotTime(address: string, slot: number, ctx: AgeLookup): Promise<AgeEvidence> {
  try {
    checkBudget(ctx.turn);
    const seconds = await ctx.rpc.getBlockTime(slot, ctx.turn, ctx.onSlotSend);
    checkBudget(ctx.turn);
    const time = observedTime(seconds, ctx.capturedAt);
    if (time === 'missing_time') return 'slot_time_null';
    if (time === 'invalid_time') return 'slot_time_invalid';
    if (time === 'future_time') return 'slot_time_future';
    ctx.recovery.slotTimeRecovered++;
    return { address, firstTxMs: time, established: !ctx.isFresh(time) };
  } catch (err) {
    checkBudget(ctx.turn, err);
    return 'slot_time_unavailable';
  }
}

/** Confirm a wallet-specific missing result once. Transport errors and contradictory evidence do not assign an age. */
async function confirmMissingAge(address: string, before: string | undefined, oldest: SignatureRow | undefined,
  issue: AgeIssue, ctx: AgeLookup): Promise<AgeEvidence> {
  let confirmation: SignaturePage;
  try {
    checkBudget(ctx.turn);
    confirmation = await ctx.rpc.getSignaturesForAddress(address, { limit: 1000, before, confirmSend: ctx.onAgeSend }, ctx.turn);
    checkBudget(ctx.turn);
  } catch (err) {
    checkBudget(ctx.turn, err);
    return issue;
  }
  const terminal = confirmation.at(-1);
  if (!terminal) return oldest ? issue : 'repeated_empty_history';
  if (confirmation.length >= 1000 || (oldest && terminal.signature !== oldest.signature)) return issue;
  if (!oldest || terminal.blockTime !== null || terminal.slot !== oldest.slot) {
    return resolveWalletAge(address, confirmation, ctx, false);
  }
  for (const row of confirmation) {
    const time = observedTime(row.blockTime, ctx.capturedAt);
    if (time === 'invalid_time' || time === 'future_time') return issue;
    if (typeof time === 'number' && !ctx.isFresh(time)) {
      ctx.recovery.oldTxProofs++;
      return { address, firstTxMs: null, established: true };
    }
  }
  return 'repeated_missing_time';
}

async function resolveWalletAge(address: string, page: SignaturePage, ctx: AgeLookup, confirm = true): Promise<AgeEvidence> {
  if (!page.length) return confirm ? confirmMissingAge(address, undefined, undefined, 'empty_history', ctx) : 'empty_history';
  let before: string | undefined;
  let cursors: Set<string> | undefined;
  for (;;) {
    const oldest = page[page.length - 1]!;
    const time = observedTime(oldest.blockTime, ctx.capturedAt);
    if (typeof time === 'number' && !ctx.isFresh(time)) {
      return page.length < 1000
        ? { address, firstTxMs: time, established: cursors !== undefined }
        : { address, firstTxMs: null, established: true };
    }
    // A non-terminal row can disprove freshness, but it is never an exact first transaction.
    for (let i = page.length - 2; i >= 0; i--) {
      const other = observedTime(page[i]!.blockTime, ctx.capturedAt);
      if (typeof other === 'number' && !ctx.isFresh(other)) {
        ctx.recovery.oldTxProofs++;
        return { address, firstTxMs: null, established: true };
      }
    }
    if (page.length >= 1000) {
      cursors ??= new Set();
      if (cursors.has(oldest.signature)) return 'repeating_cursor';
      if (cursors.size >= MAX_HIGH_TX_EXTRA_PAGES) return { address, firstTxMs: null, established: true };
      cursors.add(oldest.signature);
      try {
        checkBudget(ctx.turn);
        const next = await ctx.rpc.getSignaturesForAddress(address, { limit: 1000, before: oldest.signature, onWalletRejection: ctx.onAgeSend }, ctx.turn);
        ctx.onPage();
        if (next.length) { before = oldest.signature; page = next; continue; }
        // An empty continuation proves the previous full page ended exactly at the first transaction.
      } catch (err) {
        checkBudget(ctx.turn, err);
        return err instanceof RepeatedWalletHistoryError ? 'repeated_continuation_rpc' : 'continuation_rpc';
      }
    }
    if (typeof time === 'number') return { address, firstTxMs: time, established: !ctx.isFresh(time) };
    if (time !== 'missing_time') return time;
    const evidence = typeof oldest.slot === 'number' && Number.isSafeInteger(oldest.slot) && oldest.slot >= 0
      ? await recoverSlotTime(address, oldest.slot, ctx) : time;
    if (!confirm || page.length >= 1000 || (evidence !== 'missing_time' && evidence !== 'slot_time_null')) return evidence;
    if (page.some(row => { const t = observedTime(row.blockTime, ctx.capturedAt); return t === 'invalid_time' || t === 'future_time'; })) return evidence;
    return confirmMissingAge(address, before, oldest, evidence, ctx);
  }
}

async function resolveBatch(
  addresses: string[],
  capturedAt: number,
  isFresh: (firstTxMs: number) => boolean,
  rpc: SolanaRpcClient,
  turn: Turn,
  recovery: AgeRecovery,
): Promise<{
  entries: Map<string, AgeEvidence>;
  rpcCalls: number;
  credits: number;
  highTxWallets: number;
  extraPages: number;
}> {
  const entries = new Map<string, AgeEvidence>();
  let rpcCalls = 0;
  let credits = 0;
  let highTxWallets = 0;
  let extraPages = 0;

  const ctx: AgeLookup = {
    capturedAt, isFresh, rpc, turn, recovery,
    onSlotSend() { rpcCalls++; credits++; recovery.slotTimeSends++; },
    onPage() { rpcCalls++; credits++; extraPages++; },
    onAgeSend() { rpcCalls++; credits++; },
  };
  let batchMap: Map<string, SignaturePage | null> | null = null;
  if (typeof rpc.getSignaturesForAddressBatch === 'function') {
    try {
      batchMap = await rpc.getSignaturesForAddressBatch(addresses, 1000, turn);
      rpcCalls++;
      credits += addresses.length;
    } catch (err) {
      checkBudget(turn, err);
      batchMap = null;
    }
  }

  const lookups = await Promise.allSettled(addresses.map(async (address) => {
    let sigs = batchMap?.get(address) ?? null;
    if (sigs === null) {
      try {
        checkBudget(turn);
        sigs = await rpc.getSignaturesForAddress(address, { limit: 1000, onWalletRejection: ctx.onAgeSend }, turn);
        rpcCalls++;
        credits++;
      } catch (err) {
        checkBudget(turn, err);
        entries.set(address, err instanceof RepeatedWalletHistoryError ? 'repeated_first_rpc' : 'first_rpc');
        return;
      }
    }

    if (sigs.length >= 1000) highTxWallets++;
    entries.set(address, await resolveWalletAge(address, sigs, ctx));
  }));
  for (const lookup of lookups) if (lookup.status === 'rejected') throw lookup.reason;

  return { entries, rpcCalls, credits, highTxWallets, extraPages };
}

const COVERAGE_RETRY_PAGES = 2;
// All unresolved material owners combined may hold at most one basis point of mint supply.
const MAX_UNRESOLVED_AGE_BPS = 1n;

function readMaxSupplyGapBps(): bigint {
  const raw = process.env.SOLANA_FW_MAX_SUPPLY_GAP_BPS;
  if (raw === undefined) return 100n;
  const bps = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(bps) || bps > 200) {
    throw new Error('SOLANA_FW_MAX_SUPPLY_GAP_BPS must be an integer from 0 to 200');
  }
  return BigInt(bps);
}

class HolderSupplyGap extends Error {
  constructor(message: string, readonly pages: number, readonly lastSlot: number, readonly canRetry: boolean) {
    super(message);
  }
}

async function materialHolders(mint: string, state: FwMint, rpc: SolanaRpcClient, turn: Turn, maxGapBps: bigint, retry: boolean) {
  const ownerAmounts = new Map<string, bigint>();
  const seenAccounts = new Set<string>();
  let holderPages = 0;
  let firstHolderSlot = 0;
  let pageFees = 0n;
  let complete = false;
  let lastHolderSlot = state.slot;
  let capturedAt = 0;
  // Withheld transfer fees count toward mint supply, but never toward a wallet's holding.
  const maxGapRaw = state.rawAmount * maxGapBps / 10_000n;
  let accountedAmount = state.withheldAmount;
  for await (const page of rpc.getFwHolderPages(mint, state, turn)) {
    capturedAt = Date.now();
    checkBudget(turn);
    lastHolderSlot = page.slot;
    holderPages++;
    turn.pagesRead++;
    turn.accountsRead += page.accounts.length;
    if (holderPages === 1) firstHolderSlot = page.slot;
    if (retry && holderPages === COVERAGE_RETRY_PAGES && page.paginationKey !== null) throw new Error('coverage retry reached page cap');
    pageFees += page.withheldAmount;
    accountedAmount += page.withheldAmount;
    for (const { address, owner, amount } of page.accounts) {
      if (seenAccounts.has(address)) throw new Error('Solana holder scan repeated a token account');
      seenAccounts.add(address);
      if (amount === 0n) continue;
      accountedAmount += amount;
      ownerAmounts.set(owner, (ownerAmounts.get(owner) ?? 0n) + amount);
    }
    complete = page.paginationKey === null;
    const gap = state.rawAmount - accountedAmount;
    // For mega-holder tokens (>=20 pages), stop early once accounted supply is within the 1% gap budget.
    if (!complete && holderPages >= SOLANA_FW_ADAPTIVE_MEDIUM_PAGES && gap >= 0n && gap <= maxGapRaw) {
      complete = true;
      break;
    }
    // Balances only accumulate. A small intermediate excess still needs the terminal page.
    if ((complete && gap !== 0n) || gap < -maxGapRaw) {
      const nonempty = complete && seenAccounts.size > 0;
      const canRetry = !retry && nonempty && lastHolderSlot > state.slot && holderPages <= COVERAGE_RETRY_PAGES;
      // Always prefer the bounded fresh scan. Only its own terminal inventory may be used if it succeeds.
      if (canRetry || !nonempty || gap < -maxGapRaw || gap > maxGapRaw) {
        const message = `Incomplete Solana holder coverage: accounted for ${accountedAmount} of ${state.rawAmount} raw units`
          + ` gapRaw=${gap} program=${state.programId} mintSlot=${state.slot}`
          + ` holderSlots=${firstHolderSlot}..${lastHolderSlot} pages=${holderPages} accounts=${seenAccounts.size}`
          + ` mintFeesRaw=${state.withheldAmount} accountFeesRaw=${pageFees} complete=${complete}`;
        throw new HolderSupplyGap(message, holderPages, lastHolderSlot, canRetry);
      }
    }
  }
  if (!holderPages) throw new Error('Incomplete Solana holder coverage: no finalized page');
  if (!complete) throw new Error('Incomplete Solana holder coverage: missing terminal page');

  const holders: Array<{ address: string; amount: bigint }> = [];
  let visited = 0;
  for (const [address, amount] of ownerAmounts) {
    if (++visited % 256 === 0) checkBudget(turn);
    if (isMaterialHolding(amount, state.rawAmount) && !KNOWN_NON_FRESH_WALLETS.has(address) && isOnCurveAddress(address)) {
      holders.push({ address, amount });
    }
  }
  return { holders, holderPages, lastHolderSlot, capturedAt, accountedAmount };
}

async function readHolderSnapshot(mint: string, rpc: SolanaRpcClient, turn: Turn, start: number) {
  const maxGapBps = readMaxSupplyGapBps();
  let firstGap: HolderSupplyGap | undefined;
  let previousMint: FwMint | undefined;
  for (;;) {
    try {
      turn.stage = 'mint';
      checkBudget(turn);
      const supply = await rpc.getFwMint(mint, turn, firstGap && previousMint
        ? { previous: previousMint, minContextSlot: firstGap.lastSlot } : undefined);
      const mintAt = Date.now();
      checkBudget(turn);
      if (mintAt < start) throw new Error('Solana FW clock moved back during mint discovery');
      if (supply.rawAmount <= 0n) throw new Error('Solana token supply unavailable');
      if (firstGap && (supply.slot < firstGap.lastSlot || supply.programId !== previousMint?.programId)) {
        throw new Error(`stale mint or program changed: slot=${supply.slot} program=${supply.programId}`);
      }
      previousMint = supply;
      turn.stage = 'holders';
      const inventory = await materialHolders(mint, supply, rpc, turn, maxGapBps, firstGap !== undefined);
      if (inventory.capturedAt < mintAt) throw new Error('Solana FW clock moved back during holder discovery');
      if (firstGap) console.info(`[solana-fw] ${mint}: coverage ${inventory.accountedAmount === supply.rawAmount ? 'reconciled' : 'estimated'}: ${firstGap.message};`
        + ` retrySupplyRaw=${supply.rawAmount} retryMintSlot=${supply.slot} retryMintFeesRaw=${supply.withheldAmount}`
        + ` retryAccountedRaw=${inventory.accountedAmount} retryLastHolderSlot=${inventory.lastHolderSlot} retryPages=${inventory.holderPages}`);
      return { supply, inventory, discardedReads: firstGap ? 1 + firstGap.pages : 0 };
    } catch (error) {
      checkBudget(turn, error);
      if (firstGap) throw new Error(`${firstGap.message}; coverage retry: ${error instanceof Error ? error.message : String(error)}`);
      if (!(error instanceof HolderSupplyGap) || !error.canRetry) throw error;
      firstGap = error;
    }
  }
}

export async function fetchSolanaFw(mint: string, rpc: SolanaRpcClient = getRpc(), turn?: Turn) {
  if (turn) return scanSolanaFw(mint, rpc, turn);
  const owned = newTurn('fast', Date.now());
  try {
    return await scanSolanaFw(mint, rpc, owned.turn);
  } finally {
    clearTimeout(owned.timer);
  }
}

async function scanSolanaFw(mint: string, rpc: SolanaRpcClient, turn: Turn) {
  if (!BASE58.test(mint)) throw new Error('Invalid Solana mint');
  const startedAt = Date.now();
  const { supply, inventory, discardedReads } = await readHolderSnapshot(mint, rpc, turn, startedAt);
  const { holders, holderPages, lastHolderSlot, capturedAt: now } = inventory;
  checkBudget(turn);
  turn.stage = 'ages';
  const freshDays = config.fwWalletAgeDays;
  const isFresh = (firstTxMs: number) => freshInWholeDays(firstTxMs, now, freshDays);

  const cachedAges = getWalletAges(holders.map((h) => h.address));

  let freshAmount = 0n;
  let freshWallets = 0;
  let rpcCalls = discardedReads + 1 + holderPages;
  let credits = rpcCalls;
  let highTxWallets = 0;
  let extraSigPages = 0;
  let unresolvedAmount = 0n;
  let unresolvedWallets = 0;
  let assumedAmount = 0n, assumedWallets = 0;
  const ageReasons: Partial<Record<AgeIssue, number>> = {};
  const ageRecovery = { oldTxProofs: 0, slotTimeSends: 0, slotTimeRecovered: 0 };
  const uncached: typeof holders = [];

  for (const holder of holders) {
    const cached = cachedAges.get(holder.address);
    if (cached && typeof cached.firstTxMs === 'number' && Number.isSafeInteger(cached.firstTxMs) && cached.firstTxMs > 0 && cached.firstTxMs <= now) {
      if (isFresh(cached.firstTxMs)) {
        freshAmount += holder.amount;
        freshWallets++;
      }
      continue;
    }
    if (cached?.established === true && cached.firstTxMs === null) continue;
    uncached.push(holder);
  }

  let nextHolder = 0;
  const activeKeys = typeof rpc.getActiveEndpointCount === 'function' ? rpc.getActiveEndpointCount() : 6;
  const concurrency = Math.max(MIN_WALLET_AGE_CONCURRENCY, Math.min(MAX_WALLET_AGE_CONCURRENCY, activeKeys));
  const workerCount = Math.min(turn.lane === 'slow' ? 1 : concurrency, Math.ceil(uncached.length / SIG_BATCH_SIZE));
  const workers = await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      while (nextHolder < uncached.length) {
        checkBudget(turn);
        const chunk = uncached.slice(nextHolder, nextHolder + SIG_BATCH_SIZE);
        nextHolder += SIG_BATCH_SIZE;
        const res = await resolveBatch(chunk.map((h) => h.address), now, isFresh, rpc, turn, ageRecovery);
        checkBudget(turn);
        rpcCalls += res.rpcCalls;
        credits += res.credits;
        highTxWallets += res.highTxWallets;
        extraSigPages += res.extraPages;
        const toSave: WalletAgeEntry[] = [];
        for (const holder of chunk) {
          const entry = res.entries.get(holder.address)!; // Every settled lookup has an entry or a bounded issue.
          if (typeof entry !== 'string' && (entry.firstTxMs === null ? entry.established : Number.isSafeInteger(entry.firstTxMs) && entry.firstTxMs > 0 && entry.firstTxMs <= now)) {
            toSave.push(entry);
            if (entry.firstTxMs !== null && isFresh(entry.firstTxMs)) {
              freshAmount += holder.amount;
              freshWallets++;
            }
          } else {
            unresolvedAmount += holder.amount;
            unresolvedWallets++;
            const issue = typeof entry === 'string' ? entry : 'missing_or_invalid_time';
            ageReasons[issue] = (ageReasons[issue] ?? 0) + 1;
            if (issue === 'repeated_first_rpc' || issue === 'repeated_continuation_rpc' || issue === 'repeated_empty_history' || issue === 'repeated_missing_time') {
              assumedAmount += holder.amount;
              assumedWallets++;
            }
          }
        }
        if (toSave.length > 0) saveWalletAges(toSave, Date.now());
      }
    }),
  );
  for (const result of workers) if (result.status === 'rejected') throw result.reason;

  const finishedAt = Date.now(), durationMs = finishedAt - startedAt;
  recentSolanaFwRuns.push({
    ts: now,
    ca: mint,
    durMs: durationMs,
    credits,
    cacheHits: Math.max(0, holders.length - uncached.length),
    checked: holders.length,
  });
  if (recentSolanaFwRuns.length > MAX_RECENT_RUNS) {
    recentSolanaFwRuns.splice(0, recentSolanaFwRuns.length - MAX_RECENT_RUNS);
  }

  checkBudget(turn);
  if (finishedAt < now) throw new Error('Solana FW clock moved back during age discovery');
  const rawAgePct = Number(unresolvedAmount * 100n) / Number(supply.rawAmount);
  if ((unresolvedAmount - assumedAmount) * 10_000n > supply.rawAmount * MAX_UNRESOLVED_AGE_BPS) {
    const reasons = Object.entries(ageReasons).sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => `${reason}:${count}`);
    throw new Error(`Incomplete Solana FW wallet age evidence unresolvedWallets=${unresolvedWallets} unresolvedSupplyPct=${rawAgePct} ageReasons=${reasons.join(',')}`);
  }
  // Preserve the exact integer admission boundary in its floating-point representation.
  const unresolvedSupplyPct = assumedWallets ? rawAgePct : Math.min(rawAgePct, Number(MAX_UNRESOLVED_AGE_BPS) / 100);
  const countAssumedFresh = ASSUMED_WALLET_AGE_DAYS <= freshDays;
  const shareOfInventory = (amount: bigint) => amount === inventory.accountedAmount ? 100 : Math.min(100, Number(amount * 100n) / Number(inventory.accountedAmount));
  return {
    generatedAt: now,
    pct: shareOfInventory(freshAmount + (countAssumedFresh ? assumedAmount : 0n)),
    ...(assumedWallets ? { ageLowerPct: shareOfInventory(freshAmount), assumed30dSupplyPct: Number(assumedAmount * 100n) / Number(supply.rawAmount), assumedWallets } : {}),
    ...(unresolvedWallets ? { ageUpperPct: shareOfInventory(freshAmount + unresolvedAmount), unresolvedWallets, ageReasons } : {}),
    ...(inventory.accountedAmount === supply.rawAmount ? {} : {
      supplyGapPct: Number((supply.rawAmount - inventory.accountedAmount) * 100n) / Number(supply.rawAmount),
    }),
    checkedWallets: holders.length,
    uncachedWallets: uncached.length,
    freshWallets: freshWallets + (countAssumedFresh ? assumedWallets : 0),
    highTxWallets,
    extraSigPages,
    holderPages,
    lastHolderSlot,
    unresolvedSupplyPct,
    ageRecovery,
    rpcCalls,
    credits,
    durationMs,
  };
}

function previousSolanaScan(claim: NativeFwClaim): { history: GmgnFw['history']; lastHolderSlot?: number } {
  const row = claim.previous;
  if (row?.response_at == null || !row.response_json) return { history: [] };
  try {
    const payload = JSON.parse(row.response_json);
    if (payload.ageUpperPct === undefined && Number.isFinite(payload.unresolvedSupplyPct) && payload.unresolvedSupplyPct > 0 && payload.unresolvedSupplyPct <= 100) {
      // Legacy age coverage described only the latest point. Preserve the earlier exact series,
      // never the partial tail, its slot, or anything from an estimatedHistory on this row.
      const at = row.response_at;
      const legacy = readGmgnFw({ history: payload.history }, at, claim.startedAt);
      return { history: legacy?.history.filter((p, i, points) => i < points.length - 1 &&
        Number.isSafeInteger(p?.t) && p.t > 0 && p.t < at && Number.isFinite(p.value) &&
        p.value >= 0 && p.value <= 100 && p.supplyGapPct === undefined && p.ageUpperPct === undefined && !p.unresolvedSupplyPct) ?? [] };
    }
    const previous = readDashboardSolanaFw(payload, row.response_at, claim.startedAt);
    if (!previous) return { history: [] };
    return { history: previous.history, lastHolderSlot: Number.isSafeInteger(payload.lastHolderSlot) ? payload.lastHolderSlot : undefined };
  } catch { return { history: [] }; }
}

function appendSolanaHistory(previous: GmgnFw['history'], latest: GmgnFw['history'][number]) {
  // Old public readers inspect only history. They must never see an estimated point as exact.
  const history: GmgnFw['history'] = [], estimatedHistory: GmgnFw['history'] = [];
  for (let i = Math.max(0, previous.length - 335); i < previous.length; i++) {
    const point = previous[i];
    (point.supplyGapPct === undefined && point.ageUpperPct === undefined ? history : estimatedHistory).push(point);
  }
  (latest.supplyGapPct === undefined && latest.ageUpperPct === undefined ? history : estimatedHistory).push(latest);
  return estimatedHistory.length ? { history, estimatedHistory } : { history };
}

function turnOutcome(turn: Turn, outcome: 'published' | 'fenced' | 'failed', unresolved = false): string {
  const { sends, http429, gates } = turn.inventoryRpc;
  const showHistory = turn.historyFirst || ((unresolved || (outcome === 'failed' && turn.stage === 'ages'))
    && turn.historyRpc && Object.keys(turn.historyRpc).length > 0);
  return `outcome=${outcome} inventorySends=${sends} inventory429=${http429} inventoryGateRejects=${gates}`
    + ` pagesRead=${turn.pagesRead} accountsRead=${turn.accountsRead}`
    + (turn.historyFirst ? ` historyFirst=${JSON.stringify(turn.historyFirst)}` : '')
    + (showHistory ? ` historyRpc=${JSON.stringify(turn.historyRpc)}` : '');
}

async function pollSolanaFw(claim: NativeFwClaim, activeRpc: SolanaRpcClient, turn: Turn): Promise<void> {
  const ca = claim.address;
  const previous = previousSolanaScan(claim);
  const sample = await fetchSolanaFw(ca, activeRpc, turn);
  turn.stage = 'publish';
  checkBudget(turn);
  if ((claim.previous?.response_at ?? 0) >= sample.generatedAt || (previous.lastHolderSlot ?? 0) >= sample.lastHolderSlot) {
    throw new Error('Solana FW finalized holder snapshot has not advanced');
  }
  const histories = appendSolanaHistory(previous.history, { t: sample.generatedAt, value: sample.pct,
    ...(sample.ageUpperPct === undefined ? {} : { ageUpperPct: sample.ageUpperPct, unresolvedSupplyPct: sample.unresolvedSupplyPct }),
    ...(sample.ageLowerPct === undefined ? {} : { ageLowerPct: sample.ageLowerPct, assumed30dSupplyPct: sample.assumed30dSupplyPct }),
    ...(sample.supplyGapPct === undefined ? {} : { supplyGapPct: sample.supplyGapPct }) });
  const activeKeyCount = typeof activeRpc.getActiveEndpointCount === 'function' ? activeRpc.getActiveEndpointCount() : 1;
  const totalKeyCount = typeof activeRpc.getTotalEndpointCount === 'function' ? activeRpc.getTotalEndpointCount() : 1;
  const exact = sample.supplyGapPct === undefined && sample.ageUpperPct === undefined && sample.unresolvedSupplyPct === 0;
  const nextIntervalMs = solanaFwRefreshIntervalMs(claim.interval, sample.holderPages);
  if (!publishNativeFw(claim, sample.generatedAt, { ...sample, ...histories }, exact ? sample.pct : undefined, nextIntervalMs)) {
    console.warn(`[solana-fw] ${ca}: unpublished lane=${turn.lane} stage=publish durMs=${Date.now() - claim.startedAt} ${turnOutcome(turn, 'fenced', !!sample.unresolvedWallets)}`);
    return;
  }
  console.info(
    `[solana-fw] ${ca}: ok pct=${sample.pct.toFixed(2)}% fresh=${sample.freshWallets}/${sample.checkedWallets}`
    + (sample.supplyGapPct === undefined ? '' : ` supplyGapPct=${sample.supplyGapPct}`)
    + (sample.ageUpperPct === undefined ? '' : ` ageUpperPct=${sample.ageUpperPct} unresolvedSupplyPct=${sample.unresolvedSupplyPct} unresolvedWallets=${sample.unresolvedWallets}`)
    + (sample.ageLowerPct === undefined ? '' : ` ageLowerPct=${sample.ageLowerPct} assumed30dSupplyPct=${sample.assumed30dSupplyPct} assumedWallets=${sample.assumedWallets}`)
    + ` oldTxProofs=${sample.ageRecovery.oldTxProofs} slotTimeSends=${sample.ageRecovery.slotTimeSends} slotTimeRecovered=${sample.ageRecovery.slotTimeRecovered}`
    + ` uncached=${sample.uncachedWallets} highTx=${sample.highTxWallets} extraPages=${sample.extraSigPages}`
    + ` holderPages=${sample.holderPages} rpc=${sample.rpcCalls} credits=${sample.credits} durMs=${sample.durationMs}`
    + ` keys=${activeKeyCount}/${totalKeyCount} lane=${turn.lane} ${turnOutcome(turn, 'published', !!sample.unresolvedWallets)}`,
  );
}

/** Each lane owns one scan. Only real quota cooldowns persist across lanes and restarts. */
export async function solanaFwSweep(rpc?: SolanaRpcClient, lane: Lane = 'fast'): Promise<'drain' | void> {
  if (busy[lane] || (config.solanaFwMode !== 'prefer' && config.solanaFwMode !== 'shadow')) return;
  const now = Date.now();
  if (now < Number(getSetting(THROTTLE_KEY) ?? 0)) return;
  const activeRpc = rpc ?? getRpc();
  activeRpc.refreshEndpoints?.();
  const quotaUntil = activeRpc.getCreditCooldownUntil?.(now) ?? 0;
  if (quotaUntil > now) { setSetting(THROTTLE_KEY, String(quotaUntil)); return; }
  const claim = claimNativeFw('sol', SOLANA_FW_CACHE_KIND, config.solanaFwIntervalMs, now, lane);
  if (!claim) return;
  const { turn, timer } = newTurn(lane, now);
  // Only log a turn which is still outstanding after cancellation; this is not a retry or release of its fence.
  const overdue = setTimeout(() => console.warn(`[solana-fw-stall] ${claim.address}: lane=${lane} stage=${turn.stage}`
    + ` aborted=${turn.signal.aborted} elapsedMs=${Date.now() - now}`), Math.max(0, turn.deadlineAt - Date.now()) + 5_000);
  busy[lane] = true;
  try {
    await pollSolanaFw(claim, activeRpc, turn);
  } catch (err) {
    const timedOut = err instanceof SolanaFwBudgetError || turn.signal.aborted || Date.now() >= turn.deadlineAt;
    console.warn(`[solana-fw] ${claim.address}: ${err instanceof Error ? err.message : String(err)}`
      + ` lane=${lane} stage=${turn.stage} timedOut=${timedOut} durMs=${Date.now() - now}`
      + ` ${turnOutcome(turn, 'failed')}`);
    retryNativeFw(claim, timedOut);
  } finally {
    clearTimeout(timer);
    clearTimeout(overdue);
    busy[lane] = false;
    const until = activeRpc.getCreditCooldownUntil?.(Date.now()) ?? 0;
    if (until > Date.now()) setSetting(THROTTLE_KEY, String(until));
  }
  return 'drain';
}
