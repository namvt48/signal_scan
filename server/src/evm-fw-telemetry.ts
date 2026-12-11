import { log } from './log.js';
import { HttpError, LimiterUnavailableError } from './ratelimit/types.js';
import { FwAlchemyBudgetExceeded } from './providers/evm-fw-budget.js';
import type { EvmChain } from './shared/chain.js';

export type CandidateSource = 'Chainbase' | 'Blockscout' | 'indexer' | 'rpc';
type Stage = 'reservation' | 'holders' | 'snapshot' | 'supply' | 'holdings' | 'ages' | 'canonical' | 'persist';
type Provider = 'alchemy' | 'public_rpc' | 'configured_rpc';
type Route = 'primary' | 'fallback';
const METHODS: Record<string, true> = { eth_chainId: true, eth_getBlockByNumber: true, eth_call: true,
  eth_getCode: true, eth_getTransactionByHash: true, eth_getTransactionCount: true, alchemy_getAssetTransfers: true };

export function rpcProvider(endpoint: string, keyless: boolean): Provider {
  if (keyless) return 'public_rpc';
  try {
    if (/(^|\.)(alchemy\.com|alchemyapi\.io)$/i.test(new URL(endpoint).hostname)) return 'alchemy';
  } catch { /* An invalid configured endpoint still gets a safe label. */ }
  return 'configured_rpc';
}

type HttpClass = 'http_401' | 'http_402' | 'http_403' | 'http_429' | 'http_5xx' | 'http_4xx' | 'http_error';
function httpClass(status: number): HttpClass {
  if (status === 401 || status === 403 || status === 402 || status === 429) return `http_${status}` as const;
  if (status >= 500 && status <= 599) return 'http_5xx';
  if (status >= 400 && status <= 499) return 'http_4xx';
  return 'http_error';
}

export class FwEvidenceError extends Error {
  constructor(readonly reason: 'invalid_candidates' | 'invalid_balance' | 'invalid_snapshot' | 'invalid_supply' | 'reorg' | 'no_source', message: string) {
    super(message);
  }
}

export function failureClass(error: unknown, aborted: boolean) {
  if (aborted) return 'scan_deadline';
  if (error instanceof FwAlchemyBudgetExceeded) return 'budget';
  if (error instanceof HttpError) return httpClass(error.status);
  if (error instanceof LimiterUnavailableError) return 'limiter_unavailable';
  if (error instanceof FwEvidenceError) return error.reason;
  return 'operation_failed'; // Never copy Error.name/message, abort reasons, or an upstream JSON error.
}

type RpcStatus = HttpClass | 'ok' | 'rpc_error' | 'invalid_response' | 'transport' | 'timeout'
  | 'aborted' | 'not_admitted' | 'incomplete' | 'budget';
export interface FwRpcSpan {
  readonly deadlineAt: number;
  dispatch(): void;
  http(status: number): void;
  record(status: RpcStatus): void;
  reject(error: unknown, aborted: boolean): void;
}
type RpcTotal = { method: string; provider: Provider; route: Route; status: RpcStatus;
  count: number; sent: number; elapsedMs: number; queueMs: number; maxMs: number };

/** Scan-local physical RPC attempts (retries and fallback routes included); never capture params, URLs or responses. */
export class FwRpcStats {
  private readonly totals = new Map<string, RpcTotal>();
  constructor(readonly deadlineAt: number) {}
  rows(): RpcTotal[] { return [...this.totals.values()]; }

  begin(method: string, provider: Provider, route: Route): FwRpcSpan {
    const safeMethod = Object.hasOwn(METHODS, method) ? method : 'other';
    let queuedAt = performance.now(), sentAt: number | null = null, recorded = false, httpFailed = false, closed = false;
    const record = (status: RpcStatus) => {
      if (closed) return;
      const now = performance.now();
      const elapsed = Math.round(now - queuedAt);
      const key = `${safeMethod}:${provider}:${route}:${status}`;
      let row = this.totals.get(key);
      if (!row) {
        row = { method: safeMethod, provider, route, status, count: 0, sent: 0, elapsedMs: 0, queueMs: 0, maxMs: 0 };
        this.totals.set(key, row);
      }
      row.count++; row.sent += Number(sentAt !== null);
      row.elapsedMs += elapsed; row.queueMs += Math.round((sentAt ?? now) - queuedAt);
      row.maxMs = Math.max(row.maxMs, elapsed);
      queuedAt = now; sentAt = null; recorded = true;
    };
    return {
      deadlineAt: this.deadlineAt,
      dispatch() { sentAt = performance.now(); recorded = false; httpFailed = false; },
      http(status: number) { record(httpClass(status)); httpFailed = true; },
      record,
      reject(error: unknown, aborted: boolean) {
        // A final HTTP error is already counted. A deadline during retry backoff is a separate, unsent wait.
        if (error instanceof FwAlchemyBudgetExceeded) record('budget');
        else if (aborted && (!recorded || (httpFailed && !(error instanceof HttpError)))) record('aborted');
        else if (!recorded) record(sentAt === null ? 'not_admitted' : 'incomplete');
        closed = true; // an aborted limiter job may still unwind after the terminal scan log
      },
    };
  }
}

/** A single JSON payload after the standard prefix. The text logger truncates nested objects but not strings. */
export function logFw(event: 'attempt' | 'result' | 'partial' | 'failure' | 'health', fields: Record<string, unknown>): void {
  log.info('[evm-fw]', JSON.stringify({ event: `evm_fw_${event}`, ...fields }));
}

export class FwScanTrace {
  readonly rpc: FwRpcStats;
  stage: Stage = 'reservation';
  blockNumber: number | null = null;
  snapshotAt: number | null = null;
  candidates: number | null = null;
  checkedWallets: number | null = null;
  ageLookups = 0;
  private readonly stageMs: Partial<Record<Stage, number>> = {};
  private readonly started = performance.now();
  private entered = this.started;
  constructor(readonly chain: EvmChain, readonly ca: string, readonly provider: CandidateSource,
    readonly attemptAt: number, readonly queueMs: number, timeoutMs: number) {
    this.rpc = new FwRpcStats(attemptAt + timeoutMs);
  }
  enter(stage: Stage): void {
    const tick = performance.now();
    this.stageMs[this.stage] = (this.stageMs[this.stage] ?? 0) + Math.round(tick - this.entered);
    this.stage = stage; this.entered = tick;
  }
  identity() { return { chain: this.chain, ca: this.ca, provider: this.provider, attemptAt: this.attemptAt, queueMs: this.queueMs }; }
  fields() {
    const tick = performance.now();
    return { ...this.identity(), stage: this.stage, elapsedMs: Math.round(tick - this.started),
      stageMs: { ...this.stageMs, [this.stage]: (this.stageMs[this.stage] ?? 0) + Math.round(tick - this.entered) },
      blockNumber: this.blockNumber, snapshotAgeMs: this.snapshotAt === null ? null : Date.now() - this.snapshotAt,
      candidates: this.candidates, checkedWallets: this.checkedWallets, ageLookups: this.ageLookups, rpc: this.rpc.rows() };
  }
}
