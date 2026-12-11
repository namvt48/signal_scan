import { config } from './config.js';
import { getSetting, setSetting } from './db.js';
import { EVM_FW_CACHE_KIND } from './evm-fw-policy.js';
import { cachedAgeProofs, previousScan, saveAgeProofs, type AgeProof } from './evm-fw-store.js';
import { FwEvidenceError, FwScanTrace, failureClass, logFw, type CandidateSource } from './evm-fw-telemetry.js';
import { FW_DAY_MS, freshInWholeDays, isMaterialHolding } from './fw-rules.js';
import { claimNativeFw, nativeFwQueueHealth, publishNativeFw, retryNativeFw } from './native-fw-queue.js';
import { FwAlchemyBudgetExceeded } from './providers/evm-fw-budget.js';
import { evmFwSnapshot, type EvmFwSnapshot as Snapshot } from './providers/evm.js';
import { evmFwAgeCandidate, evmFwHolders, evmFwIndexerConfigured, FwIndexerThrottle, vendorFor } from './providers/evm-fw-indexer.js';
import { rpcAgeCandidate, rpcDiscoveryEnabled, rpcHolderCandidates } from './providers/evm-fw-rpc-discovery.js';
import { Gate } from './ratelimit/gate.js';
import { HttpError, LimiterUnavailableError } from './ratelimit/types.js';
import { EVM_ADDRESS, type EvmChain as EvmFwChain } from './shared/chain.js';

interface Sources {
  snapshot: typeof evmFwSnapshot;
  holders: typeof evmFwHolders;
  age: typeof evmFwAgeCandidate;
  configured: typeof evmFwIndexerConfigured;
  indexerVendor?: typeof vendorFor;
  rpcDiscovery?: { enabled: typeof rpcDiscoveryEnabled; holders: typeof rpcHolderCandidates; age: typeof rpcAgeCandidate };
}
const sources: Sources = { snapshot: evmFwSnapshot, holders: evmFwHolders, age: evmFwAgeCandidate,
  configured: evmFwIndexerConfigured, indexerVendor: vendorFor,
  rpcDiscovery: { enabled: rpcDiscoveryEnabled, holders: rpcHolderCandidates, age: rpcAgeCandidate } };

function sourceFor(chain: EvmFwChain, deps: Sources): CandidateSource | null {
  if (deps.configured(chain)) return deps.indexerVendor?.(chain) ?? 'indexer';
  return deps.rpcDiscovery?.enabled() ? 'rpc' : null;
}
type Holder = { address: string; balance: bigint };
type Discovery = NonNullable<Sources['rpcDiscovery']>;
const BURN = ['0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead'];
const DELEGATED_EOA = /^0xef0100[\da-f]{40}$/i;
export const EVM_FW_POLL_MS = 15_000;
const PROOF_BATCH = 128; // A checkpoint, not a limit. The scan continues with the next eligible wallet.

function scanTimeoutMs(): number {
  // A flat 3-minute timeout repeatedly discarded the same prefix at the indexer's 1 req/s rate.
  // A scan can use its freshness window; per-request timeouts, the limiter and the CU budget still apply.
  return Math.max(1, Math.min(2_147_483_647, Math.floor(config.evmFwIntervalMs)));
}

function requireFreshSnapshot(snap: Snapshot): void {
  const at = snap.timestampSec * 1000, now = Date.now();
  if (!Number.isSafeInteger(at) || at <= 0 || at > now || now - at >= config.evmFwIntervalMs) {
    throw new FwEvidenceError('invalid_snapshot', 'Stale or invalid finalized EVM FW block');
  }
}

function supplyPct(amount: bigint, supply: bigint): number {
  // Divide before converting to Number. Only the final display percentage loses sub-nanopercent dust.
  return Number((amount * 100_000_000_000n) / supply) / 1_000_000_000;
}

interface Holdings { seen: Set<string>; material: Holder[]; covered: bigint; excluded: bigint }

async function addBalances(state: Holdings, snap: Snapshot, ca: string, candidates: string[], supply: bigint) {
  const unseen: string[] = [];
  for (const candidate of candidates) {
    if (!EVM_ADDRESS.test(candidate)) throw new FwEvidenceError('invalid_candidates', 'Invalid EVM FW candidate address');
    const address = candidate.toLowerCase();
    if (!state.seen.has(address)) { state.seen.add(address); unseen.push(address); }
  }
  if (!unseen.length) return;
  const balances = await snap.balances(ca, unseen);
  if (balances.length !== unseen.length) throw new FwEvidenceError('invalid_balance', 'Incomplete balance response');
  for (const [i, address] of unseen.entries()) {
    const balance = balances[i];
    if (balance === null) continue; // Its weight remains in supply - covered.
    if (balance < 0n || (state.covered += balance) > supply) throw new FwEvidenceError('invalid_balance', 'Balances exceed snapshot supply');
    if (!isMaterialHolding(balance, supply)) continue;
    if (BURN.includes(address) || address === ca) state.excluded += balance;
    else state.material.push({ address, balance });
  }
}

async function eligibleWallets(snap: Snapshot, material: Holder[], signal: AbortSignal) {
  let excluded = 0n;
  const wallets: Holder[] = [];
  for (let start = 0; start < material.length; start += 4) {
    signal.throwIfAborted();
    requireFreshSnapshot(snap);
    const batch = material.slice(start, start + 4);
    // Observe every in-flight read before releasing the lane (including when one sibling fails).
    const reads = await Promise.allSettled(batch.map(h => snap.code(h.address)));
    const codes = reads.map(read => { if (read.status === 'rejected') throw read.reason; return read.value; });
    for (const [i, h] of batch.entries()) {
      // As on Solana, program-controlled balances do not count. A 7702 delegation is not a contract wallet.
      if (codes[i] === '0x' || DELEGATED_EOA.test(codes[i])) wallets.push(h);
      else excluded += h.balance;
    }
  }
  // Cache age evidence for the largest verified positions first; index ranking may refer to a different block.
  wallets.sort((left, right) => left.balance > right.balance ? -1 : left.balance < right.balance ? 1 : 0);
  return { wallets, excluded };
}

async function snapshotHoldings(chain: EvmFwChain, ca: string, deps: Sources, discovery: Discovery | undefined,
  signal: AbortSignal, trace?: FwScanTrace) {
  const open = async () => {
    trace?.enter('snapshot');
    const snap = await deps.snapshot(chain, signal, trace?.rpc);
    if (trace) { trace.blockNumber = snap.blockNumber; trace.snapshotAt = snap.timestampSec * 1000; }
    requireFreshSnapshot(snap);
    return snap;
  };
  // An indexer rejection on its first page costs no RPCs. Alchemy transfer discovery needs the pinned head first.
  let snap = discovery ? await open() : undefined;
  const pages = discovery && snap ? discovery.holders(chain, ca, snap, signal) : deps.holders(chain, ca, signal);
  const state: Holdings = { seen: new Set(), material: [], covered: 0n, excluded: 0n };
  let supply = 0n, truncated = true;
  trace?.enter('holders');
  for await (const page of pages) {
    signal.throwIfAborted();
    snap ??= await open();
    requireFreshSnapshot(snap);
    if (!supply) {
      trace?.enter('supply');
      supply = await snap.supply(ca);
      if (supply <= 0n) throw new FwEvidenceError('invalid_supply', 'No positive EVM FW supply');
    }
    trace?.enter('holdings');
    await addBalances(state, snap, ca, page.addresses, supply);
    if (trace) trace.candidates = state.seen.size;
    truncated = page.state !== 'end';
    // Neither latest-ranked pages nor historical transfers guarantee descending balances at this block.
    // A dust row cannot terminate the scan. Only proof that not even ONE more wallet can qualify can.
    if (page.state !== 'more' || !isMaterialHolding(supply - state.covered, supply)) break;
    trace?.enter('holders');
  }
  if (!snap || !supply) throw new FwEvidenceError('invalid_candidates', 'Holder source returned no page');
  const { wallets, excluded } = await eligibleWallets(snap, state.material, signal);
  if (trace) trace.checkedWallets = wallets.length;
  return { snap, supply, wallets, covered: state.covered, excluded: state.excluded + excluded, candidates: state.seen.size, truncated };
}

async function lookupProof(chain: EvmFwChain, address: string, snap: Snapshot, cutoff: number, lookup: Sources['age'], signal: AbortSignal): Promise<AgeProof | undefined> {
  const candidate = await lookup(chain, address, snap.blockNumber, cutoff, signal);
  if (!candidate) return undefined;
  const tx = await snap.verifySender(candidate.hash, address);
  if (!tx || !Number.isSafeInteger(tx.timestampSec) || tx.timestampSec <= 0 || tx.timestampSec > snap.timestampSec) return undefined;
  // A signed nonce-zero transaction proves the first send even if the indexer did not exhaust its pages.
  return { address, tx_hash: candidate.hash, tx_sec: tx.timestampSec, proven_at_block: snap.blockNumber, exact: tx.nonce === 0n ? 1 : 0 };
}

async function commitCanonicalProofs(chain: EvmFwChain, snap: Snapshot, proofs: AgeProof[], signal: AbortSignal) {
  signal.throwIfAborted();
  if (!await snap.verifyCanonical()) throw new FwEvidenceError('reorg', 'EVM FW snapshot no longer canonical');
  signal.throwIfAborted();
  requireFreshSnapshot(snap);
  saveAgeProofs(chain, proofs);
}

async function classifyAges(chain: EvmFwChain, snap: Snapshot, wallets: Holder[], lookup: Sources['age'], signal: AbortSignal, trace?: FwScanTrace) {
  const cached = cachedAgeProofs(chain, wallets.map(h => h.address));
  const proofs: AgeProof[] = [];
  let fresh = 0n, unknown = 0n, freshWallets = 0, unknownWallets = 0, lookups = 0;
  const cutoff = snap.timestampSec + 1 - (Math.floor(config.fwWalletAgeDays) + 1) * (FW_DAY_MS / 1000);
  const asOf = snap.timestampSec * 1000;
  for (const { address, balance } of wallets) {
    signal.throwIfAborted();
    requireFreshSnapshot(snap);

    if (proofs.length >= PROOF_BATCH) {
      // Persist only verified witnesses, never an intermediate FW percentage. A later quota failure
      // must not force large tokens to redo the same cold wallet lookups every sweep.
      await commitCanonicalProofs(chain, snap, proofs, signal);
      proofs.length = 0;
    }
    let proof = cached.get(address);
    if (proof && (proof.proven_at_block > snap.blockNumber || proof.tx_sec > snap.timestampSec)) proof = undefined;
    // Cache the signed witness, never the freshness verdict at a previous rolling cutoff.
    const needsEarlier = proof && !proof.exact && proof.tx_sec >= cutoff;
    const nonceBefore = needsEarlier ? await snap.nonceBefore(address, cutoff) : undefined;
    const needsLookup = !proof || (needsEarlier && nonceBefore !== 0n);
    if (needsLookup) {
      lookups++;
      if (trace) trace.ageLookups = lookups;
      const p = await lookupProof(chain, address, snap, cutoff, lookup, signal);
      if (p && (!proof || p.exact || p.tx_sec < proof.tx_sec)) { proof = p; proofs.push(p); }
    }
    if (!proof) { unknown += balance; unknownWallets++; }
    else if (freshInWholeDays(proof.tx_sec * 1000, asOf, config.fwWalletAgeDays)) {
      const freshAtCutoff = proof.exact || (nonceBefore === undefined ? await snap.nonceBefore(address, cutoff) : nonceBefore) === 0n;
      if (freshAtCutoff) { fresh += balance; freshWallets++; }
      else { unknown += balance; unknownWallets++; }
    }
  }
  return { fresh, freshWallets, unknown, unknownWallets, proofs, lookups };
}

/** Holder lists discover addresses only. Their order, reported balances and freshness are never used as chain evidence. */
export async function fetchEvmFw(chain: EvmFwChain, ca: string, deps: Sources = sources,
  signal = AbortSignal.timeout(scanTimeoutMs()), trace?: FwScanTrace) {
  if (!EVM_ADDRESS.test(ca)) throw new FwEvidenceError('invalid_candidates', 'Invalid EVM FW token');
  const token = ca.toLowerCase();
  const provider = trace?.provider ?? sourceFor(chain, deps);
  if (!provider) throw new FwEvidenceError('no_source', 'No EVM FW candidate source');
  const discovery = provider === 'rpc' ? deps.rpcDiscovery : undefined;
  const { snap, supply, wallets, covered, excluded, candidates, truncated } = await snapshotHoldings(chain, token, deps, discovery, signal, trace);
  const generatedAt = snap.timestampSec * 1000;
  trace?.enter('ages');
  const age: Sources['age'] = discovery
    ? (network, wallet, _block, cutoff, abort) => discovery.age(network, wallet, snap, cutoff, abort) : deps.age;
  const ages = await classifyAges(chain, snap, wallets, age, signal, trace);
  trace?.enter('canonical');
  await commitCanonicalProofs(chain, snap, ages.proofs, signal);
  const unseen = supply - covered;
  // A latest-only or truncated index cannot attest completeness at this block. A mass smaller than ONE
  // qualifying holder cannot hide such a holder, even when several candidate balances could not be read.
  const missingMaterial = isMaterialHolding(unseen, supply);
  const publishable = ages.unknown === 0n && !missingMaterial;
  const partialReasons = [
    ...(candidates === 0 ? ['empty_candidates'] : []),
    ...(missingMaterial ? ['unseen_material_supply'] : []),
    ...(ages.unknownWallets ? ['unresolved_age'] : []),
  ];
  const confirmedFreshPct = supplyPct(ages.fresh, supply);
  return {
    generatedAt, blockNumber: snap.blockNumber, blockHash: snap.blockHash, totalSupplyRaw: supply.toString(),
    freshSupplyRaw: ages.fresh.toString(), publishable, pct: publishable ? confirmedFreshPct : null, confirmedFreshPct,
    coveragePct: supplyPct(covered, supply), unseenSupplyPct: supplyPct(unseen, supply),
    unresolvedSupplyPct: supplyPct(ages.unknown + unseen, supply), excludedSupplyPct: supplyPct(excluded, supply),
    checkedWallets: wallets.length, freshWallets: ages.freshWallets, ageLookups: ages.lookups,
    unknownWallets: ages.unknownWallets, provider, partialReasons, holderListTruncated: truncated,
  };
}

const busy = new Set<EvmFwChain>();
const nextHealth = new Map<EvmFwChain, number>();
const HEALTH_MS = 5 * 60_000;

function rememberCooldown(chain: EvmFwChain, error: unknown): void {
  const now = Date.now();
  let scope: string = chain, until: number;
  if (error instanceof FwIndexerThrottle) {
    scope = error.vendor; until = error.retryAt;
  } else if (error instanceof FwAlchemyBudgetExceeded) {
    until = (Math.floor(now / FW_DAY_MS) + 1) * FW_DAY_MS; // the metered UTC day, only on lanes that hit it
  } else if (error instanceof LimiterUnavailableError && error.retryAt !== null) {
    until = error.retryAt;
  } else if (error instanceof HttpError && error.status === 429) {
    const gate = new Gate({ statuses: [429], header: 'retry-after', fallbackCooldownMs: 30_000 });
    gate.note(429, error.header, now);
    until = gate.until;
  } else return;
  const key = `evmFwCooldown:${scope}`;
  if (until > Number(getSetting(key) ?? 0)) setSetting(key, String(until));
}

/** Independent, bounded lane for each of the four chains; SQLite owns per-token reservations across restarts. */
export async function evmFwSweep(chain: EvmFwChain, deps: Sources = sources): Promise<void> {
  if (config.evmFwMode !== 'shadow' && config.evmFwMode !== 'prefer') return;
  const now = Date.now(), interval = config.evmFwIntervalMs;
  const provider = sourceFor(chain, deps);
  if (now >= (nextHealth.get(chain) ?? 0)) {
    const health = nativeFwQueueHealth(chain, EVM_FW_CACHE_KIND, interval, now);
    logFw('health', { chain, mode: config.evmFwMode, provider, ...health, busy: busy.has(chain),
      reason: !provider ? 'missing_candidate_source' : health.oldestOverdueMs > EVM_FW_POLL_MS ? 'overdue' : 'ready' });
    nextHealth.set(chain, now + HEALTH_MS);
  }
  if (!provider || busy.has(chain) || now < Number(getSetting(`evmFwCooldown:${chain}`) ?? 0)
    || now < Number(getSetting(`evmFwCooldown:${provider}`) ?? 0)) return;
  const claim = claimNativeFw(chain, EVM_FW_CACHE_KIND, interval, now);
  if (!claim) return;
  const { address, dueAt } = claim;
  const timeoutMs = scanTimeoutMs();
  const trace = new FwScanTrace(chain, address, provider, now, Math.max(0, now - dueAt), timeoutMs);
  const signal = AbortSignal.timeout(timeoutMs);
  busy.add(chain);
  try {
    logFw('attempt', { ...trace.identity(), mode: config.evmFwMode, timeoutMs });
    const previous = previousScan(claim.previous);
    const sample = await fetchEvmFw(chain, address, deps, signal, trace);
    trace.enter('persist');
    let discarded: string | null = null;
    if (sample.pct === null) discarded = 'partial';
    else if ((previous.history.at(-1)?.t ?? 0) >= sample.generatedAt || (previous.blockNumber ?? -1) >= sample.blockNumber
      || previous.blockHash === sample.blockHash) discarded = 'unchanged_snapshot';
    if (discarded) retryNativeFw(claim);
    else {
      const history = [...previous.history.slice(-335), { t: sample.generatedAt, value: sample.pct, publishable: true }];
      if (!publishNativeFw(claim, sample.generatedAt, { ...sample, history }, sample.pct ?? undefined)) discarded = 'inactive_or_superseded';
    }
    logFw(sample.publishable ? 'result' : 'partial', { ...trace.fields(), persisted: !discarded, discardReason: discarded,
      publishable: sample.publishable, pct: sample.pct, confirmedFreshPct: sample.confirmedFreshPct,
      coveragePct: sample.coveragePct, unresolvedSupplyPct: sample.unresolvedSupplyPct, unseenSupplyPct: sample.unseenSupplyPct,
      freshWallets: sample.freshWallets, unknownWallets: sample.unknownWallets,
      holderListTruncated: sample.holderListTruncated, partialReasons: sample.partialReasons });
  } catch (error) {
    rememberCooldown(chain, error);
    retryNativeFw(claim);
    const reason = failureClass(error, signal.aborted);
    logFw('failure', { ...trace.fields(), errorClass: reason });
    // The generic poller logs rejected errors. Never hand it an upstream message/URL, even for an injected source.
    throw new Error(`EVM FW scan failed: ${reason}`);
  } finally { busy.delete(chain); }
}
