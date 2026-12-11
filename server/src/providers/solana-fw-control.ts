import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, LimiterUnavailableError, SharedGateHttpError } from '../ratelimit/types.js';
import type { TrackedRpcEndpoint } from './rpc-usage.js';

/** Only locally constructed errors may reach logs; fetch and provider messages can contain credentials. */
export class SafeRpcError extends Error {}
export class HolderSlotNotReached extends SafeRpcError {}
/** Only an explicit RPC -32016 is retryable; a successful response below the slot floor is not. */
export class HolderRpcSlotLag extends HolderSlotNotReached {}
export class SharedFwAdmissionError extends SafeRpcError {}

export type SolanaFwBudget = {
  deadlineAt: number;
  signal: AbortSignal;
  lane?: 'fast' | 'slow';
  /** Mint + holder attempts only, shared by all failovers/retries in one scan. */
  inventoryRpc?: { sends: number; http429: number; gates: number };
  /** Page-one signature reads only. Never include endpoint, wallet, ID, or provider text. */
  historyRpc?: Record<string, number>;
  historyFirst?: Partial<Record<HistoryKind, { reason: HistoryReason; http?: number; rpc?: number }>>;
};

type HistoryKind = 'batch' | 'single';
type HistoryReason = 'gate' | 'queue-full' | 'queue-expired' | 'no_endpoint' | 'credit_cooling'
  | 'transport' | 'body' | 'decode' | 'http' | 'malformed' | 'unmatched_id' | 'duplicate_id' | 'missing_id'
  | 'rpc' | 'item_error' | 'top_error';
type HistoryEnvelope = { id?: unknown; jsonrpc?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };

// Expose Solana server and standard JSON-RPC codes, plus the known provider-specific codes.
// Unrecognized integer codes share one counter; the first failure still preserves its exact number.
function historyCode(code: number): number | 'other' {
  return (code >= -32099 && code <= -32000) || (code >= -32603 && code <= -32600) || code === -32700
    || code === 429 || code === -32401 || code === -32403 || code === -32429 ? code : 'other';
}

export class FwHistoryRpc {
  static page(budget: SolanaFwBudget | undefined, kind: HistoryKind, size: number) {
    return budget?.historyRpc && new FwHistoryRpc(budget, budget.historyRpc, kind, size);
  }

  private constructor(private readonly budget: SolanaFwBudget, private readonly counts: Record<string, number>,
    private readonly kind: HistoryKind, private readonly size: number) {}

  private count(label: string, n = 1) {
    const key = `${this.kind}.${label}`;
    this.counts[key] = (this.counts[key] ?? 0) + n;
  }

  send() { this.count('send'); }
  headers(status: number) { this.count(`http.${status >= 100 && status <= 599 && Number.isInteger(status) ? status : 'other'}`); }

  failure(reason: HistoryReason, http?: number, rpc?: number, n = 1) {
    if (reason !== 'rpc' && reason !== 'http') this.count(reason, n);
    if (rpc !== undefined) this.count(`rpc.${historyCode(rpc)}`);
    const first = this.budget.historyFirst ??= {};
    first[this.kind] ??= { reason, ...(http !== undefined && { http }), ...(rpc !== undefined && { rpc }) };
  }

  private envelope(item: HistoryEnvelope | null, http: number, topError = false) {
    if (item?.jsonrpc === '2.0') {
      const code = item.error?.code;
      if (typeof code === 'number' && Number.isSafeInteger(code) && typeof item.error?.message === 'string' && !('result' in item)) {
        this.failure(this.kind === 'single' ? 'rpc' : topError ? 'top_error' : 'item_error', http, code);
        return;
      }
      if (!topError && !('error' in item) && Array.isArray(item.result)) return;
    }
    this.failure('malformed', http);
  }

  /** Inspect only envelopes, not wallet histories. Missing/duplicate/unrequested IDs never supply a code. */
  reply(json: unknown, http: number) {
    if (!Array.isArray(json) || this.kind === 'single') {
      const item = json as HistoryEnvelope | null;
      const id = item?.id;
      if (this.kind === 'batch' && id === null) this.envelope(item, http, true);
      else if (typeof id !== 'number' || !Number.isSafeInteger(id)) this.failure('malformed', http);
      else if (id < 1 || id > this.size) this.failure('unmatched_id', http);
      else this.envelope(item, http, this.kind === 'batch');
      return;
    }
    // The usual ordered response needs no per-ID allocation. An unordered tail still matches by ID.
    let prefix = 0;
    let tail: Set<number> | undefined;
    for (const item of json) {
      const id: unknown = item?.id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) this.failure('malformed', http);
      else if (id < 1 || id > this.size) this.failure('unmatched_id', http);
      else if (id <= prefix || tail?.has(id)) this.failure('duplicate_id', http);
      else {
        if (!tail && id === prefix + 1) prefix++;
        else (tail ??= new Set()).add(id);
        this.envelope(item, http);
      }
    }
    const missing = this.size - prefix - (tail?.size ?? 0);
    if (missing) this.failure('missing_id', http, undefined, missing);
  }
}

export class SolanaFwBudgetError extends SafeRpcError {
  constructor() {
    super('Solana FW: time budget exhausted');
    this.name = 'SolanaFwBudgetError';
  }
}

/** One cutoff for admission, fetch, retry and failover. Never propagate arbitrary signal.reason. */
export function fwTimeLeft(budget?: SolanaFwBudget, error?: unknown): number {
  if (!budget) return Infinity;
  if (error instanceof SolanaFwBudgetError) throw error;
  const remaining = budget.deadlineAt - Date.now();
  if (!(remaining > 0) || budget.signal.aborted || (error instanceof LimiterUnavailableError &&
    (error.reason === 'queue-expired' || (error.retryAt !== null && error.retryAt >= budget.deadlineAt)))) {
    throw new SolanaFwBudgetError();
  }
  return remaining;
}

/** An actual timer keeps its controller alive even after Node 20 fetch returns headers. */
export function fwRequestTimeout(timeoutMs: number, budget?: SolanaFwBudget) {
  const remaining = fwTimeLeft(budget); // recompute at dispatch, including limiter retries
  const controller = new AbortController();
  const cancel = () => controller.abort(new SolanaFwBudgetError());
  budget?.signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(remaining <= timeoutMs ? cancel :
    () => controller.abort(new SafeRpcError('solana rpc request timed out')), Math.ceil(Math.min(timeoutMs, remaining)));
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      budget?.signal.removeEventListener('abort', cancel);
    },
  };
}

/** Cancel the actual response stream on expiry, independently of fetch forwarding the request signal after headers. */
export async function readFwBody(response: Response, signal: AbortSignal, maxBytes = Infinity): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  // cancel() completes pending reads and tells Undici to destroy the connection. An already-errored stream can reject it.
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) { cancel(); signal.throwIfAborted(); }
    let bytes = 0;
    const decoder = new TextDecoder('utf-8', { fatal: Number.isFinite(maxBytes) });
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted(); // a cancelled reader reports EOF, not a complete RPC response
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new SafeRpcError('solana rpc response too large');
      text += decoder.decode(value, { stream: true });
    }
  } catch (err) {
    cancel();
    throw err;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/** Give the node one slot to catch up, outside the limiter; the new read must seek admission again. */
export async function retryFwSlot<T>(error: unknown, read: () => Promise<T>, budget?: SolanaFwBudget): Promise<T> {
  if (!(error instanceof HolderRpcSlotLag)) throw error;
  const slotDelayMs = 400;
  if (fwTimeLeft(budget) <= slotDelayMs) throw new SolanaFwBudgetError();
  try {
    await delay(slotDelayMs, undefined, { signal: budget?.signal });
  } catch (err) {
    fwTimeLeft(budget); // normalize cancellation; never expose signal.reason
    throw err;
  }
  fwTimeLeft(budget);
  const value = await read();
  fwTimeLeft(budget);
  return value;
}

/** A slot miss gets one alternate. Only call before accepting the first page of a scan. */
export async function firstFwRead<T>(
  endpoints: readonly TrackedRpcEndpoint[],
  read: (endpoint: TrackedRpcEndpoint) => Promise<T>,
  budget?: SolanaFwBudget,
): Promise<{ endpoint: TrackedRpcEndpoint; value: T }> {
  let last: unknown;
  for (const endpoint of endpoints) {
    fwTimeLeft(budget);
    try {
      const value = await read(endpoint);
      fwTimeLeft(budget);
      return { endpoint, value };
    } catch (err) {
      fwTimeLeft(budget, err);
      if (budget && (err instanceof SharedFwAdmissionError || err instanceof SharedGateHttpError)) throw err;
      const wasSlotProbe = last instanceof HolderSlotNotReached;
      last = err;
      if (wasSlotProbe || endpoint === endpoints.at(-1)) {
        // Prefer the existing immediate alternate. If it too is behind (or there is no
        // alternate), retry just this last first-page request, not the endpoint list.
        if (err instanceof HolderRpcSlotLag) return { endpoint, value: await retryFwSlot(err, () => read(endpoint), budget) };
        break;
      }
    }
  }
  fwTimeLeft(budget);
  if (last instanceof SafeRpcError || last instanceof HttpError) throw last;
  throw new SafeRpcError('Solana FW: no usable RPC endpoint');
}
