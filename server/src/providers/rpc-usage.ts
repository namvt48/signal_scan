import { rpcEndpointId, rpcKeyEntry } from '../shared/rpc-key.js';

export type RpcProvider = 'evm' | 'solana';
export type RpcSource = 'application' | 'fomo';

export interface RpcUsage {
  provider: RpcProvider;
  source: RpcSource;
  chain: string;
  endpointIndex: number;
  endpointId?: string;
  keyId?: string;
  requests: number;
  successes: number;
  failures: number;
  /** LF-only subsets of requests/successes; absent on credentials not used by LF. */
  lfRequests?: number;
  lfSuccesses?: number;
  creditExhausted: number;
  lastAt: number | null;
  retiredUntil?: number | null;
  retiredReason?: string | null;
  lastSuccessfulAt?: number;
  lastCreditExhaustedAt?: number;
}


const MAX_ENTRIES = 512;
const counters = new Map<string, RpcUsageCounter>();

// A dispatch keeps its counter, not a slot. Reordering updates the same row;
// removed/evicted rows can finish in flight but never re-enter the snapshot.
class RpcUsageCounter {
  constructor(readonly value: RpcUsage, private readonly key: string) {}

  attempt(lf = false): void {
    if (lf) this.value.lfRequests = (this.value.lfRequests ?? 0) + 1;
    this.value.requests += 1;
    this.value.lastAt = Date.now();
  }

  outcome(success: boolean, creditExhausted = false, lf = false): void {
    if (lf && success) this.value.lfSuccesses = (this.value.lfSuccesses ?? 0) + 1;
    if (success) this.value.successes += 1;
    else this.value.failures += 1;
    if (creditExhausted) this.value.creditExhausted += 1;
    this.value.lastAt = Date.now();
  }

  retire(retiredUntil: number, reason: string): void {
    this.value.retiredUntil = retiredUntil;
    this.value.retiredReason = reason;
    this.value.lastAt = Date.now();
    if (reason === 'credit_exhausted') this.value.lastCreditExhaustedAt = this.value.lastAt;
  }

  active(): void {
    this.value.retiredUntil = null;
    this.value.retiredReason = null;
    this.value.lastSuccessfulAt = Date.now();
  }

  get displayIndex(): number | undefined {
    return counters.get(this.key) === this ? this.value.endpointIndex + 1 : undefined;
  }
}

export interface TrackedRpcEndpoint {
  readonly url: string;
  readonly keyId: string;
  readonly usage: RpcUsageCounter;
}

function entry(
  provider: RpcProvider,
  source: RpcSource,
  chain: string,
  endpointIndex: number,
  identity?: { endpointId: string; keyId: string },
): RpcUsageCounter {
  const key = `${provider}\0${source}\0${chain}\0${identity?.endpointId ?? endpointIndex}`;
  const existing = counters.get(key);
  if (existing) {
    existing.value.endpointIndex = endpointIndex;
    return existing;
  }
  if (counters.size >= MAX_ENTRIES) counters.delete(counters.keys().next().value!);
  const counter = new RpcUsageCounter({
    provider, source, chain, endpointIndex, ...identity,
    requests: 0, successes: 0, failures: 0, creditExhausted: 0, lastAt: null,
  }, key);
  counters.set(key, counter);
  return counter;
}

/** Bind each configured URL to its source-local observation, hashing only at list sync. */
export function syncRpcEndpoints(
  provider: 'solana',
  source: RpcSource,
  chain: string,
  endpoints: readonly string[],
): TrackedRpcEndpoint[] {
  const active = new Set<string>();
  const identities = endpoints.map((url, index) => {
    const entry = rpcKeyEntry('sol', url, index + 1);
    const endpointId = entry?.endpointId ?? rpcEndpointId(url);
    active.add(endpointId);
    return { endpointId, keyId: entry?.keyId ?? endpointId };
  });
  for (const [key, { value }] of counters) {
    if (value.provider === provider && value.source === source && value.chain === chain && !active.has(value.endpointId!)) {
      counters.delete(key);
    }
  }
  return identities.map((id, index) => ({ url: endpoints[index]!, keyId: id.keyId, usage: entry(provider, source, chain, index, id) }));
}

export function hasRegisteredRpcKey(keyId: string): boolean {
  for (const { value } of counters.values()) if (value.keyId === keyId) return true;
  return false;
}

// EVM clients meter by configured slot; they do not register endpoint fingerprints.
export function recordRpcAttempt(provider: 'evm', source: RpcSource, chain: string, endpointIndex: number): void {
  entry(provider, source, chain, endpointIndex).attempt();
}

export function recordRpcOutcome(provider: 'evm', source: RpcSource, chain: string, endpointIndex: number, success: boolean, creditExhausted = false): void {
  entry(provider, source, chain, endpointIndex).outcome(success, creditExhausted);
}

export function snapshotRpcUsage(): RpcUsage[] {
  return Array.from(counters.values(), ({ value }) => ({ ...value }));
}

export function clearRpcUsage(): void {
  counters.clear();
}
