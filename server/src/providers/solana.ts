// Solana JSON-RPC holdings and FW client. The wallet filter `{ mint }` costs one RPC
// per tracked (wallet, CA) pair; a program ID instead reads all that wallet's accounts.
// FW mint/holder/history reads share a deadline. The first holder page prefers the
// mint's endpoint; later pages cannot fail over because the cursor is endpoint-specific.
//
// Rate limiting (measured 2026-09-22 on Helius mainnet, paid key): the credit
// limiter is per METHOD and trips on bursts — 12 rps of getTokenAccountsByOwner
// gave 12/25 x 429 and stayed tripped (1/6 pass at 0.15s spacing), while 5 calls
// at 0.35s gave 5/5 x 200. The poller asks for 198 wallets x 2 programs per sweep
// with no gap, so nearly every call used to fail and the failure was logged as a
// bare `Error` (the status was thrown away to keep the token-bearing URL out of
// logs). Hence: requests on one client are SPACED (minIntervalMs) and a 429 is
// retried on the same endpoint with backoff before the next endpoint is burned.
//
// The residual 429s are Cloudflare edge rejections (`server=cloudflare`, body
// `Too Many Requests`, `retry-after: 1`), not Helius JSON-RPC errors, and that
// edge budget is shared with the DAS `getAsset` path on the same host — so it is
// the SUSTAINED rate from this box that matters: 300ms and 500ms both tripped it,
// 600ms (1.7 rps, ~17 req/10s) does not.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { config } from '../config.js';
import { log, timed } from '../log.js';
import { limiters } from '../ratelimit/index.js';
import { HttpError, LimiterUnavailableError } from '../ratelimit/types.js';
import { providerRequestCache } from './request-cache.js';
import { hasRegisteredRpcKey, syncRpcEndpoints, type RpcSource, type TrackedRpcEndpoint } from './rpc-usage.js';
import { firstFwRead, FwHistoryRpc, fwRequestTimeout, fwTimeLeft, HolderRpcSlotLag, HolderSlotNotReached, readFwBody, retryFwSlot, SafeRpcError, SharedFwAdmissionError, SolanaFwBudgetError, type SolanaFwBudget } from './solana-fw-control.js';
import { lfFailure, LfThrottle, lfWireReply, readLfWire, type LfRequest, type LfReply, type LfWire } from './solana-lf-rpc.js';
import {
  parseFwEnvelope, parseFwHolderPage, parseFwMint, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
  type FwHolderPage, type FwMint,
} from './solana-raw.js';

export { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID };
export { SafeRpcError, SolanaFwBudgetError, type SolanaFwBudget };

/** A single address/cursor was rejected again on retry, not an HTTP, transport or shared admission failure. */
export class RepeatedWalletHistoryError extends SafeRpcError {}

const FW_HOLDER_PAGE_LIMIT = 5_000;

/** Both programs are queried every sweep — omitting Token-2022 silently hides wallets. */
export const TOKEN_PROGRAM_IDS = [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID] as const;

/** Helius credit exhaustion: JSON-RPC -32429, message "max usage reached". Arrives
 *  as HTTP 429 (documented) or occasionally HTTP 200 (reported) — discriminate on
 *  the body, never on the status alone. The dead key must be RETIRED (retrying it
 *  only burns the 429 backoff budget), not rate-limit-retried. */
export function isCreditExhausted(json: unknown): boolean {
  const err = (json as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (err === null || typeof err !== 'object') return false;
  return err.code === -32429 || (typeof err.message === 'string' && /max usage reached/i.test(err.message));
}

function containsCreditExhaustion(json: unknown): boolean {
  return Array.isArray(json) ? json.some(isCreditExhausted) : isCreditExhausted(json);
}

function isExhausted429Body(body: string, history?: FwHistoryRpc): boolean {
  const text = body.trim();
  if (text === 'max usage reached') return true;
  if (!text.startsWith('{') && !text.startsWith('[')) return false;
  let json: unknown;
  try { json = JSON.parse(text); } catch { history?.failure('decode', 429); return false; }
  history?.reply(json, 429);
  return containsCreditExhaustion(json);
}

/** Dead, revoked, or unauthorized key: HTTP 401/403 or JSON-RPC auth errors.
 *  Must be retired so dead keys don't waste round-robin cycles. */
export function isAuthOrDeadKeyError(status: number, json: unknown): boolean {
  if (status === 401 || status === 403) return true;
  const err = (json as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (err === null || typeof err !== 'object') return false;
  if (err.code === -32401 || err.code === -32403) return true;
  return typeof err.message === 'string' && /invalid api key|unauthorized|forbidden|api key.*not found|key.*disabled/i.test(err.message);
}

/** Comma/whitespace/newline separated endpoint list (# comments ignored, deduplicated). */
export function parseRpcEndpoints(raw: string): string[] {
  const cleaned = raw
    .split('\n')
    .map((line) => line.replace(/#.*$/, ''))
    .join('\n');
  const valid = cleaned
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .filter((s) => {
      try {
        const u = new URL(s);
        return u.protocol === 'https:' || u.protocol === 'http:';
      } catch {
        return false;
      }
    });
  return [...new Set(valid)];
}

export function solanaRpcEndpoints(): string[] {
  const hasExplicitEnv = Boolean(process.env.SOLANA_RPC_URL?.trim() || process.env.RPC_HTTP?.trim());
  const fromEnv = parseRpcEndpoints(config.solanaRpcUrl);
  const filePath = config.solanaRpcFile.trim();
  if (!filePath || !existsSync(filePath)) return fromEnv;
  try {
    const fromFile = parseRpcEndpoints(readFileSync(filePath, 'utf8'));
    if (fromFile.length === 0) return fromEnv;
    return hasExplicitEnv ? [...new Set([...fromFile, ...fromEnv])] : fromFile;
  } catch {
    return fromEnv;
  }
}

/**
 * getTokenAccountsByOwner(jsonParsed) → mint → summed ui amount.
 *
 * - `account.data.parsed.info.mint` identifies the mint.
 * - `tokenAmount.uiAmountString` is a string and always present for jsonParsed;
 *   `uiAmount` can be null so it is never used directly.
 * - fallback: `tokenAmount.amount / 10^decimals` when uiAmountString is absent.
 * - several accounts can share one mint (rare) → SUM, never `[0]`.
 * - amount <= 0 or malformed rows are skipped (no empty rows).
 *
 * A malformed BODY (no result / result.value not an array) throws: the caller
 * treats it as a transport failure and tries the next endpoint rather than
 * returning an empty holdings set that would silently drop the wallet.
 */
export function parseTokenAccounts(json: unknown): Map<string, number> {
  const result = (json as { result?: unknown } | null)?.result;
  if (result === null || typeof result !== 'object' || !Array.isArray((result as { value?: unknown }).value)) {
    throw new SafeRpcError('solana rpc: malformed getTokenAccountsByOwner body');
  }
  const out = new Map<string, number>();
  let parsed = 0;
  for (const acct of (result as { value: unknown[] }).value) {
    const accountData = (acct as { account?: { data?: unknown } })?.account?.data;
    if (Array.isArray(accountData)) {
      throw new SafeRpcError('solana rpc: getTokenAccountsByOwner returned no parsed token info for raw token account data');
    }

    const info = (acct as { account?: { data?: { parsed?: { info?: { mint?: unknown; tokenAmount?: { uiAmountString?: unknown; amount?: unknown; decimals?: unknown } } } } } })
      ?.account?.data?.parsed?.info;
    const mint = info?.mint;
    if (typeof mint !== 'string' || mint === '') continue;
    parsed += 1; // a valid mint IS a parsed entry, even when amount <= 0
    const ta = info?.tokenAmount;
    let amount: number;
    if (typeof ta?.uiAmountString === 'string' && ta.uiAmountString !== '') {
      amount = Number(ta.uiAmountString);
    } else {
      // uiAmountString absent → raw integer amount scaled by decimals.
      const decimals = Number(ta?.decimals);
      amount = Number(ta?.amount) / 10 ** (Number.isFinite(decimals) ? decimals : 0);
    }
    if (!Number.isFinite(amount) || amount <= 0) continue;
    out.set(mint, (out.get(mint) ?? 0) + amount);
  }
  // Any raw/base64 account row fails in the loop above, including mixed responses:
  // treating a partially parsed list as complete could erase a wallet's holdings.
  // A non-empty list with no parsed mint also fails; an empty value array is the
  // legitimate "holds none of these" case.
  if (parsed === 0 && (result as { value: unknown[] }).value.length > 0) {
    throw new SafeRpcError('solana rpc: getTokenAccountsByOwner returned accounts with no parsed token info');
  }
  return out;
}

/** DAS `getAsset` payload path: `result.content.metadata.symbol`. Empty/absent → undefined. */
export function parseAssetSymbol(json: unknown): string | undefined {
  const symbol = (json as { result?: { content?: { metadata?: { symbol?: unknown } } } } | null)?.result
    ?.content?.metadata?.symbol;
  if (typeof symbol !== 'string') return undefined;
  const trimmed = symbol.trim();
  return trimmed === '' ? undefined : trimmed;
}

export interface AssetInfo {
  symbol?: string;
  /** UI units — `token_state.supply` is UI (it feeds the LF denominator + Holding %). */
  supply?: number;
  price?: number;
}

/**
 * DAS `getAsset` → symbol + supply + price from ONE call. `token_info.supply`
 * arrives RAW (972680569746476) while Nansen's circulatingSupply is UI
 * (972680569.75), and the two share the `supply` column — so this is the single
 * conversion point. Non-positive/absent values are OMITTED, never 0: a metric
 * sweep writing 0 would zero the LF denominator and Holding %.
 */
export function parseAssetInfo(json: unknown): AssetInfo {
  const ti = (json as { result?: { token_info?: Record<string, unknown> } } | null)?.result?.token_info;
  const symbol = parseAssetSymbol(json);
  const decimals = Number(ti?.decimals);
  const supplyRaw = Number(ti?.supply);
  const rawPrice = Number((ti?.price_info as { price_per_token?: unknown } | undefined)?.price_per_token);
  const supply =
    Number.isInteger(decimals) && decimals >= 0 && decimals <= 30 && Number.isFinite(supplyRaw)
      ? supplyRaw / 10 ** decimals
      : undefined;
  return {
    ...(symbol !== undefined ? { symbol } : {}),
    ...(supply !== undefined && supply > 0 ? { supply } : {}),
    ...(Number.isFinite(rawPrice) && rawPrice > 0 ? { price: rawPrice } : {}),
  };
}

/** getTokenSupply(jsonParsed) → UI supply. Non-positive/absent → null (never a fake denominator). */
export function parseTokenSupply(json: unknown): number | null {
  const value = (json as { result?: { value?: { uiAmountString?: unknown; amount?: unknown; decimals?: unknown } } } | null)
    ?.result?.value;
  if (value === null || typeof value !== 'object') return null;
  const decimals = Number(value.decimals);
  const amount =
    typeof value.uiAmountString === 'string' && value.uiAmountString !== ''
      ? Number(value.uiAmountString)
      : Number(value.amount) / 10 ** (Number.isFinite(decimals) ? decimals : 0);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

/**
 * getTransaction(jsonParsed) → the trader's wallet. Prefers the SPL-transfer
 * instruction's `authority`/`owner` (the account that AUTHORISED the transfer);
 * falls back to accountKeys[0] (the fee payer/signer). null when the tx is
 * unknown, unparseable, or carries no usable account key — the caller then
 * fabricates nothing.
 */
export function parseSolanaTransferOwner(json: unknown): string | null {
  const result = (json as { result?: unknown } | null)?.result;
  if (result === null || typeof result !== 'object') return null;
  const message = (result as { transaction?: { message?: { accountKeys?: unknown; instructions?: unknown } } })
    .transaction?.message;
  if (message === null || message === undefined || typeof message !== 'object') return null;
  const instructions = Array.isArray(message.instructions) ? message.instructions : [];
  for (const ix of instructions) {
    const programId = (ix as { programId?: unknown }).programId;
    if (typeof programId !== 'string' || !(TOKEN_PROGRAM_IDS as readonly string[]).includes(programId)) continue;
    const parsed = (ix as { parsed?: { type?: unknown; info?: Record<string, unknown> } }).parsed;
    if (typeof parsed?.type !== 'string' || !parsed.type.startsWith('transfer')) continue;
    const owner = parsed.info?.authority ?? parsed.info?.owner;
    if (typeof owner === 'string' && owner !== '') return owner;
  }
  const keys = message.accountKeys;
  if (!Array.isArray(keys) || keys.length === 0) return null;
  const first = keys[0];
  if (typeof first === 'string' && first !== '') return first;
  const pubkey = (first as { pubkey?: unknown })?.pubkey;
  return typeof pubkey === 'string' && pubkey !== '' ? pubkey : null;
}

// Quota belongs to a credential across clients and URL aliases. Never store URLs here.
// Once eligible, a known exhausted credential admits just one in-flight probe.
const creditGates = new Map<string, { until: number; probing: boolean }>();

function creditCooling(keyId: string, now: number): boolean {
  const gate = creditGates.get(keyId);
  return gate !== undefined && (gate.until > now || gate.probing);
}

type RpcReply = { status: number; ok: boolean; json: unknown };
type BlockTime = number | null | 'invalid';
export type SignatureRow = { signature: string; blockTime: BlockTime; slot?: number };
type FwMethod = 'getAccountInfo' | 'getProgramAccountsV2';
type FwPost = { budget?: SolanaFwBudget; method?: FwMethod; path?: 'getProgramAccountsV2'; continuation?: boolean; decode?: (text: string) => unknown; onSingleSend?: () => void; history?: FwHistoryRpc };

export class SolanaRpcClient {
  readonly name = 'solana-rpc';
  private endpoints: TrackedRpcEndpoint[];
  private readonly retiredUntil = new Map<string, number>();
  private readonly rateLimitedUntil = new Map<string, number>();
  private readonly consecutiveFailures = new Map<string, number>();
  private readonly requestCache = providerRequestCache;
  private cacheScope: string;
  private endpointCursor = 0;
  private lfCursor = 0;
  private readonly mintEndpoint = new WeakMap<FwMint, TrackedRpcEndpoint>();
  private lastRefreshAt = 0;

  constructor(
    endpoints: readonly string[],
    private readonly timeoutMs = 30_000,
    private readonly source: RpcSource = 'application',
    private readonly endpointLoader?: () => string[],
  ) {
    const urls = [...new Set(endpoints)];
    if (urls.length === 0) throw new Error('solana rpc: no endpoints configured');
    this.cacheScope = createHash('sha256').update(urls.join('\0')).digest('hex');
    this.endpoints = syncRpcEndpoints('solana', this.source, 'solana', urls);
    this.syncLimiterRate();
  }

  /** Reloads endpoints from endpointLoader (throttled to every 10s unless forced). */
  refreshEndpoints(force = false): void {
    if (!this.endpointLoader) return;
    const now = Date.now();
    if (!force && now - this.lastRefreshAt < 10_000) return;
    this.lastRefreshAt = now;
    try {
      const next = this.endpointLoader();
      if (next.length > 0) this.setEndpoints(next);
    } catch {
      // keep existing endpoints if loader fails transiently
    }
  }

  /** Updates the active endpoint list in-place, registering new keys and adapting rate limits. */
  setEndpoints(nextEndpoints: readonly string[]): void {
    const deduped = [...new Set(nextEndpoints)];
    if (deduped.length === 0) return;
    if (deduped.length === this.endpoints.length && deduped.every((ep, i) => ep === this.endpoints[i].url)) {
      this.syncLimiterRate();
      return;
    }
    const nextSet = new Set(deduped);
    for (const ep of this.retiredUntil.keys()) {
      if (!nextSet.has(ep)) this.retiredUntil.delete(ep);
    }
    for (const ep of this.rateLimitedUntil.keys()) {
      if (!nextSet.has(ep)) this.rateLimitedUntil.delete(ep);
    }
    for (const ep of this.consecutiveFailures.keys()) {
      if (!nextSet.has(ep)) this.consecutiveFailures.delete(ep);
    }
    this.endpoints = syncRpcEndpoints('solana', this.source, 'solana', deduped);
    this.cacheScope = createHash('sha256').update(deduped.join('\0')).digest('hex');
    this.syncLimiterRate();
    log.info({ total: this.endpoints.length, active: this.getActiveEndpointCount() }, 'solana-rpc endpoints updated');
  }

  getTotalEndpointCount(): number {
    return this.endpoints.length;
  }

  getActiveEndpointCount(): number {
    const now = Date.now();
    let count = 0;
    for (const { url, keyId } of this.endpoints) {
      if (!creditCooling(keyId, now) && (this.retiredUntil.get(url) ?? 0) <= now) count++;
    }
    return count;
  }

  /** First eligible instant only if *every* endpoint is credit-exhausted. Other retirements allow fallback. */
  getCreditCooldownUntil(now = Date.now()): number {
    let earliest = Infinity;
    for (const { keyId } of this.endpoints) {
      const until = creditGates.get(keyId)?.until ?? 0;
      if (until <= now) return 0;
      earliest = Math.min(earliest, until);
    }
    return earliest;
  }

  /** Scales the shared solana-rpc limiter interval inversely with active healthy keys. */
  private syncLimiterRate(): void {
    if (this.source !== 'application') return;
    const active = Math.max(1, this.getActiveEndpointCount());
    const intervalMs = Math.max(25, Math.round(config.solanaRpcPerKeyMinIntervalMs / active));
    limiters.setMinIntervalMs('solana-rpc', intervalMs);
  }

  /** Retires an endpoint (credit exhaustion, auth failure, or repeated errors) and adapts rate limits. */
  private retire(endpoint: TrackedRpcEndpoint, durationMs = config.solanaRpcRetireMs, reason = 'credit_exhausted'): void {
    const now = Date.now();
    const prev = this.retiredUntil.get(endpoint.url) ?? 0;
    const next = now + durationMs;
    if (reason === 'credit_exhausted') {
      // Keep an expired gate for the next probe while any client still has this credential registered.
      for (const [id, gate] of creditGates) {
        if (gate.until <= now && !gate.probing && !hasRegisteredRpcKey(id)) creditGates.delete(id);
      }
      creditGates.set(endpoint.keyId, { until: next, probing: false });
    } else if ((creditGates.get(endpoint.keyId)?.until ?? 0) > now) {
      return; // a late non-quota failure must not overwrite the quota retirement
    }
    this.retiredUntil.set(endpoint.url, next);
    endpoint.usage.retire(next, reason);
    if (prev <= now) {
      log.warn(
        { endpointIndex: endpoint.usage.displayIndex, reason, durationSec: Math.round(durationMs / 1000), active: this.getActiveEndpointCount(), total: this.endpoints.length },
        'solana-rpc endpoint retired',
      );
    }
    this.syncLimiterRate();
  }

  private recordTransportFailure(endpoint: TrackedRpcEndpoint): void {
    const count = (this.consecutiveFailures.get(endpoint.url) ?? 0) + 1;
    this.consecutiveFailures.set(endpoint.url, count);
    if (count >= 3) {
      const backoffMs = Math.min(300_000, 30_000 * 2 ** (count - 3));
      this.retire(endpoint, backoffMs, `consecutive_failures_${count}`);
    }
  }

  private recordSuccess(endpoint: TrackedRpcEndpoint): void {
    if (creditCooling(endpoint.keyId, Date.now())) return; // late response to a request already in flight
    const recovered = creditGates.delete(endpoint.keyId);
    this.consecutiveFailures.delete(endpoint.url);
    this.rateLimitedUntil.delete(endpoint.url);
    endpoint.usage.active();
    if (this.retiredUntil.delete(endpoint.url) || recovered) {
      this.syncLimiterRate();
    }
  }

  /** Quota is a hard exclusion. Other retirements and short per-key 429 cooldowns are best-effort:
   *  prefer keys that are neither retired nor rate-limited; fall back soonest-expiring-first. */
  private activeEndpoints(): TrackedRpcEndpoint[] {
    this.refreshEndpoints();
    const now = Date.now();
    const notRetired = this.endpoints.filter(({ url, keyId }) => !creditCooling(keyId, now) && (this.retiredUntil.get(url) ?? 0) <= now);
    const healthy = notRetired.filter(({ url }) => (this.rateLimitedUntil.get(url) ?? 0) <= now);
    if (healthy.length > 0) return healthy;
    if (notRetired.length > 0) {
      return notRetired.sort((a, b) => (this.rateLimitedUntil.get(a.url) ?? 0) - (this.rateLimitedUntil.get(b.url) ?? 0));
    }
    return this.endpoints.filter(({ keyId }) => !creditCooling(keyId, now))
      .sort((a, b) => (this.retiredUntil.get(a.url) ?? 0) - (this.retiredUntil.get(b.url) ?? 0));
  }

  private roundRobinEndpoints(preferred?: TrackedRpcEndpoint): TrackedRpcEndpoint[] {
    const active = this.activeEndpoints();
    if (active.length <= 1) return active;
    if (preferred && (this.retiredUntil.get(preferred.url) ?? 0) <= Date.now()) {
      const index = active.findIndex(ep => ep.url === preferred.url);
      if (index >= 0) return index === 0 ? active : [...active.slice(index), ...active.slice(0, index)];
    }
    const offset = this.endpointCursor % active.length;
    this.endpointCursor = (this.endpointCursor + 1) % active.length;
    return [...active.slice(offset), ...active.slice(0, offset)];
  }

  /** POST wrapped in the shared rate-control layer (the layer owns pacing + retry).
   *  A credit-EXHAUSTED 429 or 401/403 is different: retire the endpoint and throw a SafeRpcError —
   *  the layer only retries HttpError, so exhaustion/auth must not burn the retry budget. */
  private async post(endpoint: TrackedRpcEndpoint, payload: unknown, fw?: FwPost): Promise<RpcReply> {
    const budget = fw?.budget;
    fwTimeLeft(budget);
    const opts = fw ? {
      priority: 2 as const, path: fw.path ? `${fw.path}:${endpoint.keyId}` : undefined, deadlineAt: budget?.deadlineAt, signal: budget?.signal,
      waitForGate: fw.method !== undefined && budget !== undefined,
      retry: fw.onSingleSend ? false as const : undefined,
    } : { priority: 1 as const };
    return limiters.run('solana-rpc', opts, () => this.withCreditGate(endpoint, () => this.send(endpoint, payload, fw), fw?.history));
  }

  private async withCreditGate<T>(endpoint: TrackedRpcEndpoint, send: () => Promise<T>, history?: FwHistoryRpc): Promise<T> {
    const gate = creditGates.get(endpoint.keyId);
    if (!gate) return send();
    if (gate.until > Date.now() || gate.probing) {
      history?.failure('credit_cooling');
      throw new SafeRpcError('solana rpc credit exhausted (endpoint cooling)');
    }
    gate.probing = true;
    try { return await send(); } finally { gate.probing = false; }
  }

  /** Choose at dispatch, never while queueing. Rotates to another active endpoint on credit/auth retirement. */
  async readLfRpc(payload: LfRequest, signal: AbortSignal): Promise<LfReply> {
    const budget = { signal, deadlineAt: Date.now() + Math.min(this.timeoutMs, 11_000) };
    try {
      return await limiters.run('solana-rpc', { ...budget, priority: 2, retry: false }, async () => {
        this.refreshEndpoints();
        const start = this.lfCursor;
        let lastRetiredReply: LfReply | undefined;
        let earliest = Infinity;
        for (let i = 0; i < this.endpoints.length; i++) {
          if (budget.signal.aborted || Date.now() >= budget.deadlineAt) break;
          const now = Date.now();
          const index = (start + i) % this.endpoints.length;
          const ep = this.endpoints[index];
          const gate = creditGates.get(ep.keyId);
          const until = Math.max(this.retiredUntil.get(ep.url) ?? 0, gate?.until ?? 0);
          if (gate?.probing || until > now) { earliest = Math.min(earliest, Math.max(now + 1000, until)); continue; }
          this.lfCursor = (index + 1) % this.endpoints.length;
          const result = await this.withCreditGate(ep, () => this.sendLfRpc(ep, payload, budget));
          if (result.success) {
            this.recordSuccess(ep);
            return result.reply;
          }
          if (result.retired) {
            lastRetiredReply = result.reply;
            const retiredUntil = Math.max(this.retiredUntil.get(ep.url) ?? 0, creditGates.get(ep.keyId)?.until ?? 0);
            if (retiredUntil > now) earliest = Math.min(earliest, Math.max(now + 1000, retiredUntil));
            continue;
          }
          return result.reply;
        }
        return lastRetiredReply ?? lfFailure(503, Number.isFinite(earliest) ? Math.ceil((earliest - Date.now()) / 1000) : 1);
      });
    } catch (err) {
      if (err instanceof LfThrottle) return err.reply;
      if (err instanceof LimiterUnavailableError) return lfFailure(err.reason === 'gate' ? 429 : 503,
        err.retryAt === null ? 1 : Math.max(1, Math.ceil((err.retryAt - Date.now()) / 1000)));
      return lfFailure(502);
    }
  }

  private async sendLfRpc(ep: TrackedRpcEndpoint, payload: LfRequest, budget: SolanaFwBudget): Promise<{ success: boolean; retired?: boolean; reply: LfReply }> {
    const timer = fwRequestTimeout(this.timeoutMs, budget);
    let wire: LfWire;
    try {
      ep.usage.attempt(true);
      wire = await readLfWire(ep.url, payload, timer.signal);
    } catch (err) {
      ep.usage.outcome(false);
      if (!budget.signal.aborted) this.recordTransportFailure(ep);
      throw err;
    } finally { timer.dispose(); }
    const parsed = lfWireReply(wire);
    const exhausted = isCreditExhausted(wire.json) || (wire.status === 429 && wire.text.trim() === 'max usage reached');
    const auth = isAuthOrDeadKeyError(wire.status, wire.json);
    const success = parsed.success && !exhausted && !auth;
    ep.usage.outcome(success, exhausted, true);
    if (exhausted) {
      this.retire(ep, Math.max(config.solanaRpcRetireMs, (wire.retryAfter ?? 0) * 1000));
      return { success: false, retired: true, reply: lfFailure(wire.ok && parsed.code !== undefined ? 200 : 429, wire.retryAfter, parsed.code ?? -32429) };
    }
    if (auth) {
      this.retire(ep, config.solanaRpcAuthRetireMs, 'auth_error');
      return { success: false, retired: true, reply: lfFailure(wire.ok && parsed.code !== undefined ? 200 : 502, undefined, parsed.code) };
    }
    if (wire.status === 429 || parsed.code === 429) {
      throw new LfThrottle({ ...parsed.reply, retryAfter: wire.retryAfter ?? 30 });
    }
    if (wire.status >= 500 && wire.retryAfter) this.retire(ep, wire.retryAfter * 1000, 'upstream_cooldown');
    else if (wire.status >= 500) this.recordTransportFailure(ep);
    return parsed;
  }

  private async send(endpoint: TrackedRpcEndpoint, payload: unknown, fw?: FwPost): Promise<RpcReply> {
    if (fw?.continuation) this.checkPaginationEndpoint(endpoint);
    const body = JSON.stringify(payload);
    const wire = fw && fwRequestTimeout(this.timeoutMs, fw.budget);
    try {
      return await this.readReply(endpoint, body, wire?.signal ?? AbortSignal.timeout(Math.ceil(this.timeoutMs)), fw);
    } finally {
      wire?.dispose(); // after the body settles, not just the headers
    }
  }

  private async readReply(endpoint: TrackedRpcEndpoint, body: string, signal: AbortSignal, fw?: FwPost): Promise<RpcReply> {
    endpoint.usage.attempt();
    let res: Response | undefined;
    let json: unknown;
    let exhausted = false;
    let phase: 'fetch' | 'body_read' | 'decode' = 'fetch';
    const stats = fw?.method ? fw.budget?.inventoryRpc : undefined;
    if (stats) stats.sends++;
    fw?.onSingleSend?.();
    const history = fw?.history;
    let bodySettled = false;
    try {
      history?.send();
      res = await fetch(endpoint.url, {
        method: 'POST',
        // A 307/308 must not resend a one-shot paid request to another endpoint.
        redirect: fw?.onSingleSend ? 'error' : 'follow',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal,
      });
      phase = 'body_read';
      history?.headers(res.status);
      if (stats && res.status === 429) stats.http429++;
      if (!fw && res.status >= 500) this.recordTransportFailure(endpoint);
      if (res.status === 429) {
        const text = await (fw ? readFwBody(res, signal) : res.text()).catch(() => { history?.failure('body', 429); return ''; });
        exhausted = isExhausted429Body(text, history);
      } else if (res.status === 401 || res.status === 403) {
        // No body is needed for auth retirement. Don't leave it open when the FW timer is cleared.
        if (fw) await res.body?.cancel().catch(() => {});
      } else {
        if (fw) {
          const text = await readFwBody(res, signal);
          phase = 'decode';
          if (fw.decode) json = fw.decode(text);
          else {
            try { json = JSON.parse(text); } catch { history?.failure('decode', res.status); }
            if (json !== undefined) history?.reply(json, res.status);
            else json = null;
          }
        } else json = await res.json().catch(() => null);
        exhausted = containsCreditExhaustion(json);
      }
      bodySettled = true;
      if (!res.ok) history?.failure('http', res.status);
      // Definitive quota responses retire the key even if caller cancellation raced the body.
      if (fw && !exhausted && res.status !== 401 && res.status !== 403) {
        signal.throwIfAborted(); // body helpers may normalize invalid JSON or unreadable 429 text
        fwTimeLeft(fw.budget);
      }
    } catch (error) {
      if (!bodySettled) history?.failure(res ? 'body' : 'transport', res?.status);
      fwTimeLeft(fw?.budget, signal.aborted ? signal.reason : error);
      endpoint.usage.outcome(false);
      if (!res || (fw && (res.status >= 500 || signal.aborted))) this.recordTransportFailure(endpoint);
      if (fw?.method) {
        throw new SafeRpcError(`solana ${fw.method}: category=${phase} dispatched=true`
          + (res ? ` httpStatus=${res.status}` : '') + (signal.aborted ? ' wireTimedOut=true (solana rpc request timed out)' : ''));
      }
      if (fw) signal.throwIfAborted(); // do not expose undici or caller-supplied error text
      throw error;
    }
    if (fw && res.status >= 500) this.recordTransportFailure(endpoint);
    if (exhausted) {
      endpoint.usage.outcome(false, true);
      this.retire(endpoint);
      throw new SafeRpcError(`solana rpc ${res.status} credit exhausted (endpoint retired)`);
    }
    if (res.status === 429) {
      endpoint.usage.outcome(false);
      if (!fw && this.getActiveEndpointCount() > 1) {
        const retryAfterRaw = Number(res.headers.get('retry-after'));
        const cooldownMs = Number.isFinite(retryAfterRaw) && retryAfterRaw > 0
          ? Math.min(15_000, Math.max(2_000, Math.round(retryAfterRaw * 1_000)))
          : 3_000;
        this.rateLimitedUntil.set(endpoint.url, Date.now() + cooldownMs);
        throw new SafeRpcError(`solana rpc 429 rate limited (cooldown ${Math.round(cooldownMs / 1000)}s)`);
      }
      throw new HttpError(res.status, res.headers.get('retry-after'), `solana rpc ${res.status}`);
    }
    if (res.status === 401 || res.status === 403) {
      endpoint.usage.outcome(false);
      this.retire(endpoint, config.solanaRpcAuthRetireMs, `http_${res.status}`);
      throw new SafeRpcError(`solana rpc ${res.status} unauthorized (endpoint retired)`);
    }
    endpoint.usage.outcome(res.ok);
    return { status: res.status, ok: res.ok, json };
  }

  /**
   * Holdings (mint → summed token amount) for one wallet. `filter` is either a
   * token-program id — the whole account list of that program — or `{ mint }` for
   * ONE (CA, wallet) pair, which is the cheap call the sweeps use: measured 766 B /
   * 1 account / 126 ms against ~40 kB for a program scan, and the mint filter picks
   * SPL vs Token-2022 on its own, so a pair needs no second call.
   */
  async getTokenAccountsByOwner(
    wallet: string,
    filter: string | { mint: string },
  ): Promise<Map<string, number>> {
    const kind = typeof filter === 'string' ? 'program' : 'mint';
    const key = `${this.cacheScope}|solana|getTokenAccountsByOwner|${JSON.stringify([wallet, filter])}`;
    return timed('solana getTokenAccountsByOwner', { wallet: wallet.slice(0, 6), kind }, () =>
      this.requestCache.run(key, 2_000, () => this.fetchOwnerAccounts(wallet, filter))
        .then((result) => new Map(result)),
    );
  }

  private async fetchOwnerAccounts(wallet: string, filter: string | { mint: string }): Promise<Map<string, number>> {
    const rpcFilter = typeof filter === 'string' ? { programId: filter } : filter;
    let last = 'all endpoints cooling after credit exhaustion';
    for (const endpoint of this.roundRobinEndpoints()) {
      try {
        const res = await this.post(endpoint, {
          jsonrpc: '2.0',
          id: 1,
          method: 'getTokenAccountsByOwner',
          params: [wallet, rpcFilter, { encoding: 'jsonParsed' }],
        });
        const json = res.json;
        if (isAuthOrDeadKeyError(res.status, json)) {
          this.retire(endpoint, config.solanaRpcAuthRetireMs, 'auth_error');
          throw new SafeRpcError(`solana rpc ${res.status} auth error (endpoint retired)`);
        }
        const rpcError = (json as { error?: unknown } | null)?.error;
        if (!res.ok || !json || rpcError) {
          throw new SafeRpcError(`solana rpc ${res.status}${rpcError ? ` ${JSON.stringify(rpcError).slice(0, 80)}` : ''}`);
        }
        const accounts = parseTokenAccounts(json);
        this.recordSuccess(endpoint);
        return accounts;
      } catch (e) {
        // Keep only a safe classification: a syntactically invalid endpoint makes
        // Node throw "Failed to parse URL from <endpoint>", which would echo the
        // configured URL (possibly a paid endpoint carrying an API token) into logs.
        last = e instanceof SafeRpcError || e instanceof HttpError ? e.message : e instanceof Error ? e.name : 'error';
        if (e instanceof LimiterUnavailableError) break;
      }
    }
    throw new Error(`solana rpc getTokenAccountsByOwner failed (${wallet.slice(0, 6)}): ${String(last).slice(0, 160)}`);
  }

  /**
   * Contract: never throws — these are the FLOOR for fields Nansen may omit or a
   * mint Nansen has not indexed yet, so a non-DAS endpoint must not take the whole
   * TokenInfo down. Returns {} when no endpoint yields anything.
   */
  async getAssetInfo(mint: string): Promise<AssetInfo> {
    const key = `${this.cacheScope}|solana|getAsset|${mint}`;
    return timed('solana getAsset', { mint: mint.slice(0, 6) }, () =>
      this.requestCache.run(key, 15_000, () => this.fetchAssetInfo(mint),
        (info) => Object.keys(info).length > 0)
        .then((info) => ({ ...info })),
    );
  }

  private async fetchAssetInfo(mint: string): Promise<AssetInfo> {
    for (const endpoint of this.roundRobinEndpoints()) {
      try {
        const res = await this.post(endpoint, { jsonrpc: '2.0', id: 1, method: 'getAsset', params: { id: mint } });
        const json = res.json;
        if (!res.ok || !json || (json as { error?: unknown }).error) continue;
        const info = parseAssetInfo(json);
        if (info.symbol !== undefined || info.supply !== undefined || info.price !== undefined) {
          this.recordSuccess(endpoint);
          return info;
        }
      } catch {
        // floor only — next endpoint, then give up
      }
    }
    return {};
  }

  /** getTransaction → the trader's wallet via parseSolanaTransferOwner. Opportunistic:
   *  null on every failure (unknown tx, parse gap, dead endpoints) — never throws. */
  async getTransactionOwner(signature: string): Promise<string | null> {
    const key = `${this.cacheScope}|solana|getTransaction|${signature}`;
    return this.requestCache.run(key, 300_000, async () => {
      for (const endpoint of this.roundRobinEndpoints()) {
        try {
          const res = await this.post(endpoint, {
            jsonrpc: '2.0',
            id: 1,
            method: 'getTransaction',
            params: [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }],
          });
          const json = res.json;
          if (!res.ok || !json || typeof json !== 'object' || !('result' in json) || ('error' in json && json.error != null)) continue;
          const owner = parseSolanaTransferOwner(json);
          if (owner !== null || json.result === null) this.recordSuccess(endpoint);
          return owner;
        } catch {
          // next endpoint, then give up
        }
      }
      return null;
    }, (owner) => owner !== null);
  }

  /** getTokenSupply(mint) → UI total supply; null when unavailable. */
  async getTokenSupply(mint: string): Promise<number | null> {
    const key = `${this.cacheScope}|solana|getTokenSupply|${mint}`;
    return this.requestCache.run(key, 30_000, async () => {
      for (const endpoint of this.roundRobinEndpoints()) {
        try {
          const res = await this.post(endpoint, { jsonrpc: '2.0', id: 1, method: 'getTokenSupply', params: [mint] });
          const json = res.json;
          const rpcError = (json as { error?: unknown } | null)?.error;
          if (!res.ok || !json || rpcError) continue;
          const supply = parseTokenSupply(json);
          if (supply !== null) {
            this.recordSuccess(endpoint);
            return supply;
          }
        } catch {
          // next endpoint, then give up
        }
      }
      return null;
    }, (supply) => supply !== null);
  }

  private async fwResult(endpoint: TrackedRpcEndpoint, method: 'getAccountInfo' | 'getProgramAccountsV2', params: unknown[], budget?: SolanaFwBudget, continuation = false): Promise<unknown> {
    try {
      const path = method === 'getProgramAccountsV2' ? method : undefined;
      const res = await this.post(endpoint, { jsonrpc: '2.0', id: 1, method, params }, { method, budget, path, continuation, decode: parseFwEnvelope });
      const json = res.json as { result?: unknown; error?: unknown } | null;
      if (isAuthOrDeadKeyError(res.status, json)) {
        this.retire(endpoint, config.solanaRpcAuthRetireMs, 'auth_error');
        throw new SafeRpcError(`solana ${method}: auth_error (endpoint retired)`);
      }
      if (res.ok && !json) throw new SafeRpcError(`solana ${method}: category=decode dispatched=true httpStatus=${res.status}`);
      if (!res.ok || !json || json.error != null || json.result === undefined) {
        const code = (json?.error as { code?: unknown } | undefined)?.code;
        if (path && code === -32016) throw new HolderRpcSlotLag(`solana ${method}: holderPage=${continuation ? 'continuation' : 'first'} HTTP ${res.status} RPC -32016`);
        throw new SafeRpcError(`solana ${method}: HTTP ${res.status}${Number.isSafeInteger(code) ? ` RPC ${code}` : ''}`);
      }
      return json.result;
    } catch (err) {
      if (err instanceof LimiterUnavailableError && err.reason === 'gate' && budget?.inventoryRpc) budget.inventoryRpc.gates++;
      fwTimeLeft(budget, err);
      if (err instanceof SafeRpcError || err instanceof HttpError) throw err;
      if (err instanceof LimiterUnavailableError) {
        const wait = err.retryAt === null ? '' : ` gateRemainingMs=${Math.max(0, err.retryAt - Date.now())}`;
        throw new SharedFwAdmissionError(`solana ${method}: category=pre_dispatch reason=${err.reason}${wait}`);
      }
      throw new SafeRpcError(`solana ${method}: category=unclassified`);
    }
  }

  private checkPaginationEndpoint(endpoint: TrackedRpcEndpoint): void {
    this.refreshEndpoints();
    if (!this.endpoints.some(ep => ep.url === endpoint.url) || (this.retiredUntil.get(endpoint.url) ?? 0) > Date.now()) {
      throw new SafeRpcError('Solana FW: holder pagination endpoint no longer active');
    }
  }

  /** One finalized read supplies both the raw denominator and the program that owns this mint. */
  async getFwMint(mint: string, budget?: SolanaFwBudget, retry?: { previous: FwMint; minContextSlot: number }): Promise<FwMint> {
    const preferred = retry && this.mintEndpoint.get(retry.previous);
    const options = { encoding: 'jsonParsed', commitment: 'finalized', ...(retry && { minContextSlot: retry.minContextSlot }) };
    const { endpoint, value } = await firstFwRead(this.roundRobinEndpoints(preferred), async endpoint => {
      const raw = await this.fwResult(endpoint, 'getAccountInfo', [mint, options], budget);
      const state = parseFwMint(raw, TOKEN_PROGRAM_IDS);
      if (!state) throw new SafeRpcError('Solana FW: invalid mint account');
      if (retry && state.slot < retry.minContextSlot) throw new HolderSlotNotReached('Solana FW: stale retry mint');
      this.recordSuccess(endpoint);
      return state;
    }, budget);
    this.mintEndpoint.set(value, endpoint);
    return value;
  }

  /** A paginationKey belongs to a single scan. Fail over only BEFORE the first accepted page. */
  async *getFwHolderPages(mint: string, state: FwMint, budget?: SolanaFwBudget): AsyncGenerator<FwHolderPage> {
    const byMint = { memcmp: { offset: 0, bytes: mint } };
    // Classic token accounts are exactly 165 bytes; Token-2022 extensions are variable length.
    const filters = state.programId === SPL_TOKEN_PROGRAM_ID ? [{ dataSize: 165 }, byMint] : [byMint];
    // Slow-lane CAs previously exceeded a turn. Use the documented V2 maximum
    // from the first request; never change the paging contract for a live cursor.
    const limit = budget?.lane === 'slow' ? 10_000 : FW_HOLDER_PAGE_LIMIT;
    const options = { commitment: 'finalized', withContext: true, encoding: 'jsonParsed', limit, filters };
    const read = async (endpoint: TrackedRpcEndpoint, minContextSlot: number, key?: string): Promise<FwHolderPage> => {
      const params = [state.programId, { ...options, minContextSlot, ...(key === undefined ? {} : { paginationKey: key }) }];
      const raw = await this.fwResult(endpoint, 'getProgramAccountsV2', params, budget, key !== undefined);
      const page = parseFwHolderPage(raw, mint, state.programId, limit);
      if (!page) throw new SafeRpcError('Solana FW: invalid or stale holder page');
      if (page.slot < minContextSlot) throw new HolderSlotNotReached('Solana FW: invalid or stale holder page');
      this.recordSuccess(endpoint);
      return page;
    };
    const candidates = this.roundRobinEndpoints(this.mintEndpoint.get(state));
    let { endpoint, value: page } = await firstFwRead(candidates, target => read(target, state.slot), budget);
    // All continuation pages stay on this endpoint, even when the first page failed over from the mint read.
    this.mintEndpoint.set(state, endpoint);
    const seen = new Set<string>();
    for (;;) {
      fwTimeLeft(budget);
      const { paginationKey, slot } = page;
      if (paginationKey !== null) {
        if (seen.has(paginationKey)) throw new SafeRpcError('Solana FW: repeated holder pagination key');
        seen.add(paginationKey);
      }
      yield page;
      if (paginationKey === null) return;
      fwTimeLeft(budget);
      this.checkPaginationEndpoint(endpoint);
      try {
        page = await read(endpoint, slot, paginationKey);
      } catch (err) {
        page = await retryFwSlot(err, () => read(endpoint, slot, paginationKey), budget);
      }
    }
  }

  /** Recover only the terminal signature's timestamp. No retry or endpoint failover after admission. */
  async getBlockTime(slot: number, budget: SolanaFwBudget, onSend: () => void): Promise<BlockTime> {
    fwTimeLeft(budget);
    if (!Number.isSafeInteger(slot) || slot < 0) throw new SafeRpcError('solana getBlockTime: invalid slot');
    const endpoint = this.roundRobinEndpoints()[0];
    if (!endpoint) throw new SafeRpcError('solana getBlockTime: unavailable');
    try {
      const res = await this.post(endpoint, { jsonrpc: '2.0', id: 1, method: 'getBlockTime', params: [slot] }, { budget, onSingleSend: onSend });
      const json = res.json as { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown } | null;
      if (isAuthOrDeadKeyError(res.status, json)) this.retire(endpoint, config.solanaRpcAuthRetireMs, 'auth_error');
      if (!res.ok || json?.error != null) throw new SafeRpcError('solana getBlockTime: unavailable');
      if (json?.jsonrpc !== '2.0' || json.id !== 1 || json.result === undefined) return 'invalid';
      const time = parseBlockTime(json.result);
      if (time !== 'invalid') this.recordSuccess(endpoint);
      return time;
    } catch (err) {
      fwTimeLeft(budget, err);
      throw new SafeRpcError('solana getBlockTime: unavailable');
    }
  }

  /** Standard Solana RPC getSignaturesForAddress(address, { limit, before }). */
  async getSignaturesForAddress(
    address: string,
    opts?: { limit?: number; before?: string; confirmSend?: () => void; onWalletRejection?: () => void },
    budget?: SolanaFwBudget,
  ): Promise<SignatureRow[]> {
    fwTimeLeft(budget);
    let last = 'all endpoints cooling after credit exhaustion';
    let previousRejection: number | undefined;
    const params: [string, { limit: number; before?: string }] = [
      address,
      { limit: opts?.limit ?? 1000, ...(opts?.before ? { before: opts.before } : {}) },
    ];
    const endpoints = this.roundRobinEndpoints();
    const history = !opts?.before ? FwHistoryRpc.page(budget, 'single', 1) : undefined;
    if (!endpoints.length) history?.failure('no_endpoint');
    // Failover already repeats the same page. With a lone endpoint, retry a wallet rejection once.
    for (let i = 0; i < endpoints.length || (i === 1 && endpoints.length === 1 && previousRejection !== undefined); i++) {
      if (i > 0 && opts?.confirmSend) break;
      const endpoint = endpoints[i] ?? endpoints[0]!;
      let rejection: number | undefined;
      try {
        const res = await this.post(endpoint, {
          jsonrpc: '2.0',
          id: 1,
          method: 'getSignaturesForAddress',
          params,
        }, { budget, onSingleSend: opts?.confirmSend, history });
        const json = res.json as { id?: unknown; jsonrpc?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } } | null;
        if (isAuthOrDeadKeyError(res.status, json)) {
          this.retire(endpoint, config.solanaRpcAuthRetireMs, 'auth_error');
          throw new SafeRpcError(`solana rpc ${res.status} auth error (endpoint retired)`);
        }
        if (!res.ok || !json || json.error || !Array.isArray(json.result) || (budget && (json.jsonrpc !== '2.0' || json.id !== 1 || 'error' in json))) {
          const code = json?.error?.code;
          // -32010 names an excluded key; generic invalid params, unavailable history and node errors are ambiguous.
          if (budget && res.ok && json?.jsonrpc === '2.0' && json.id === 1 && !('result' in json) && typeof json.error?.message === 'string' &&
              (code === -32010 || (code === -32602 && /\b(?:invalid|malformed) (?:address|pubkey|cursor|signature)\b/i.test(json.error.message)))) {
            rejection = code;
            opts?.onWalletRejection?.();
          }
          throw new SafeRpcError(`solana rpc ${res.status}${Number.isSafeInteger(code) ? ` RPC ${code}` : ''}`);
        }
        const rows = parseSignatureRows(json.result, !!budget);
        if (!rows) {
          history?.failure('malformed', res.status);
          throw new SafeRpcError('solana rpc invalid signature history');
        }
        fwTimeLeft(budget);
        this.recordSuccess(endpoint);
        return rows;
      } catch (e) {
        if (e instanceof LimiterUnavailableError) history?.failure(e.reason);
        fwTimeLeft(budget, e);
        if (rejection !== undefined && rejection === previousRejection) {
          throw new RepeatedWalletHistoryError('Solana FW: repeated wallet history rejection');
        }
        previousRejection = rejection; // A transport or unrelated failure breaks the streak.
        last = e instanceof SafeRpcError || e instanceof HttpError ? e.message : e instanceof Error ? e.name : 'error';
      }
    }
    throw new Error(`solana rpc getSignaturesForAddress failed (${address.slice(0, 6)}): ${String(last).slice(0, 160)}`);
  }

  /** JSON-RPC batch getSignaturesForAddress for multiple addresses in one HTTP request. */
  async getSignaturesForAddressBatch(
    addresses: string[],
    limit = 1000,
    budget?: SolanaFwBudget,
  ): Promise<Map<string, SignatureRow[] | null>> {
    fwTimeLeft(budget);
    const out = new Map<string, SignatureRow[] | null>();
    if (addresses.length === 0) return out;
    let last = 'all endpoints cooling after credit exhaustion';
    const body = addresses.map((address, idx) => ({
      jsonrpc: '2.0',
      id: idx + 1,
      method: 'getSignaturesForAddress',
      params: [address, { limit }],
    }));
    const endpoints = this.roundRobinEndpoints();
    const history = FwHistoryRpc.page(budget, 'batch', addresses.length);
    if (!endpoints.length) history?.failure('no_endpoint');
    for (const endpoint of endpoints) {
      try {
        const res = await this.post(endpoint, body, { budget, history });
        const json = res.json;
        if (isAuthOrDeadKeyError(res.status, json) || (Array.isArray(json) && json.some((item) => isAuthOrDeadKeyError(res.status, item)))) {
          this.retire(endpoint, config.solanaRpcAuthRetireMs, 'auth_error');
          throw new SafeRpcError(`solana rpc ${res.status} auth error (endpoint retired)`);
        }
        if (!res.ok || !Array.isArray(json)) {
          throw new SafeRpcError(`solana rpc batch ${res.status}`);
        }
        const byId = new Map<number, SignatureRow[] | null>();
        for (const item of json as Array<{ jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown }>) {
          if (typeof item?.id !== 'number') continue;
          if (!item.error && Array.isArray(item.result) && (!budget || (item.jsonrpc === '2.0' && !('error' in item) && !byId.has(item.id)))) {
            const rows = parseSignatureRows(item.result, !!budget);
            if (!rows && item.id >= 1 && item.id <= addresses.length && Number.isInteger(item.id)) history?.failure('malformed', res.status);
            byId.set(item.id, rows);
          } else {
            byId.set(item.id, null);
          }
        }
        fwTimeLeft(budget);
        if (json.length === addresses.length && byId.size === addresses.length &&
            addresses.every((_, i) => byId.get(i + 1) != null)) this.recordSuccess(endpoint);
        addresses.forEach((address, idx) => {
          out.set(address, byId.get(idx + 1) ?? null);
        });
        return out;
      } catch (e) {
        if (e instanceof LimiterUnavailableError) history?.failure(e.reason);
        fwTimeLeft(budget, e);
        last = e instanceof SafeRpcError || e instanceof HttpError ? e.message : e instanceof Error ? e.name : 'error';
      }
    }
    throw new Error(`solana rpc getSignaturesForAddressBatch failed (${addresses.length}): ${String(last).slice(0, 160)}`);
  }
}

let sharedApplicationRpc: SolanaRpcClient | undefined;

/** Shared application Solana RPC client so all callers share round-robin cursor,
 *  per-key cooldowns, and automatic hot-reload from SOLANA_RPC_FILE. */
export function getSharedSolanaRpc(): SolanaRpcClient {
  return (sharedApplicationRpc ??= new SolanaRpcClient(solanaRpcEndpoints(), 30_000, 'application', solanaRpcEndpoints));
}

function parseBlockTime(value: unknown): BlockTime {
  if (value == null) return null;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 'invalid';
}

function parseSignatureRows(rows: unknown[], fw: boolean): SignatureRow[] | null {
  const out: SignatureRow[] = [];
  for (const row of rows) {
    const item = row as { signature?: unknown; blockTime?: unknown; slot?: unknown } | null;
    // Dropping a malformed row makes a full page look terminal and can invent a wallet's first transaction.
    if (typeof item?.signature !== 'string' || !item.signature) return null;
    const blockTime = parseBlockTime(item.blockTime);
    // Only a genuinely missing time needs a slot. Malformed/future times are not silently overwritten.
    const slot = item.slot;
    if (fw && slot !== undefined && (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0)) return null;
    out.push(blockTime === null && typeof slot === 'number' && Number.isSafeInteger(slot) && slot >= 0
      ? { signature: item.signature, blockTime, slot } : { signature: item.signature, blockTime });
  }
  return out;
}

