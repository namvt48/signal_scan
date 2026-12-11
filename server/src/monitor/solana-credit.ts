import type { RpcKeyEntry, RpcKeyVendor } from '../shared/rpc-key.js';
import type { RpcKeyInventory } from './rpc-key-inventory.js';
import type { SolanaRpcEndpointStatus } from './types.js';

export interface SolanaCreditGroup {
  keyId: string;
  /** Undefined when no Solana inventory identifies the vendor; null when sources disagree. */
  vendor?: RpcKeyVendor | null;
  /** Latest positive fetch per project explicitly mapped to this credential (-1 for zero-only). */
  billing?: Map<string, number>;
  endpointIds: Set<string>;
  lastSuccessfulAt: number;
  exhaustion: SolanaRpcEndpointStatus | null;
  retryFrom: number;
}

function observe(group: SolanaCreditGroup, ep: SolanaRpcEndpointStatus, now: number): void {
  group.endpointIds.add(ep.endpointId);
  group.lastSuccessfulAt = Math.max(group.lastSuccessfulAt, ep.lastSuccessfulAt ?? 0);
  const retryFrom = ep.retiredReason === 'credit_exhausted' ? ep.retiredUntil ?? 0 : 0;
  group.retryFrom = Math.max(group.retryFrom, retryFrom);
  const legacyExhausted = ep.creditExhausted > 0 || retryFrom > now;
  if (ep.lastCreditExhaustedAt == null && !legacyExhausted) return;

  // Name the slot that reported the newest event. Break ties consistently, including counter-only samples.
  const previous = group.exhaustion;
  const at = ep.lastCreditExhaustedAt ?? -1;
  const previousAt = previous?.lastCreditExhaustedAt ?? -1;
  if (!previous || at > previousAt || (at === previousAt && ep.endpointIndex < previous.endpointIndex)) {
    group.exhaustion = ep;
  }
}

export function solanaCreditGroups(
  endpoints: readonly SolanaRpcEndpointStatus[], inventories: readonly RpcKeyInventory[], now: number,
  previousKeyId: (endpointId: string) => string,
) {
  const solanaKeys = new Map<string, RpcKeyEntry>();
  const groups = new Map<string, SolanaCreditGroup>();
  const groupFor = (keyId: string): SolanaCreditGroup => {
    let group = groups.get(keyId);
    if (!group) {
      group = { keyId, endpointIds: new Set(), lastSuccessfulAt: 0, exhaustion: null, retryFrom: 0 };
      groups.set(keyId, group);
    }
    return group;
  };

  const projectZero = new Map<string, number>();
  for (const { keys, billing } of inventories) {
    for (const key of keys ?? []) {
      if (key.chain !== 'sol') continue;
      solanaKeys.set(key.endpointId, key);
      // An idle alias can still own the old URL-scoped delivery latch.
      const group = groupFor(key.keyId);
      group.endpointIds.add(key.endpointId);
      group.vendor = group.vendor === undefined || group.vendor === key.vendor ? key.vendor : null;
    }
    // The collector has joined each row to this source's Helius key and project slot.
    for (const row of billing ?? []) {
      const group = groups.get(row.keyId);
      if (!group) continue;
      const projects = group.billing ??= new Map<string, number>();
      projects.set(row.projectId, Math.max(projects.get(row.projectId) ?? -1, row.remaining > 0 ? row.fetchedAtMs : -1));
      if (row.remaining === 0 && row.fetchedAtMs <= now) {
        projectZero.set(row.projectId, Math.max(projectZero.get(row.projectId) ?? -1, row.fetchedAtMs));
      }
    }
  }
  for (const ep of endpoints) {
    const keyId = ep.keyId ?? solanaKeys.get(ep.endpointId)?.keyId ?? previousKeyId(ep.endpointId);
    observe(groupFor(keyId), ep, now);
  }
  return { groups, solanaKeys, projectZero };
}
