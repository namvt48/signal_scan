import { CHAINS, type Chain } from '../shared/chain.js';
import type { RpcKeyEntry } from '../shared/rpc-key.js';

export interface RpcKeyInventory {
  source: string;
  /** Null is an unavailable or invalid observation, never evidence of removal. */
  keys: RpcKeyEntry[] | null;
  /** Successful Helius Admin API samples joined to credentials within this source's own RPC pool. */
  billing?: readonly { keyId: string; projectId: string; remaining: number; fetchedAtMs: number }[];
}

type KnownKeys = Record<string, string[]>;

export interface RpcKeyJournal {
  sources: KnownKeys;
  pending: RpcKeyEntry[];
}
const HEX_ID = /^[a-f0-9]{64}$/;

/** Only persist the wire allowlist; an upstream may include private fields. */
export function parseRpcKeys(raw: unknown): RpcKeyEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const keys: RpcKeyEntry[] = [];
  for (const row of raw as unknown[]) {
    if (row === null || typeof row !== 'object') return null;
    const { keyId, endpointId, vendor, chain, endpointIndex } = row as Record<string, unknown>;
    if (typeof keyId !== 'string' || !HEX_ID.test(keyId) || typeof endpointId !== 'string' || !HEX_ID.test(endpointId)
      || (vendor !== 'Helius' && vendor !== 'Alchemy' && vendor !== 'RPC') || !CHAINS.includes(chain as Chain)
      || typeof endpointIndex !== 'number' || !Number.isSafeInteger(endpointIndex) || endpointIndex < 1) return null;
    keys.push({ keyId, endpointId, vendor, chain: chain as Chain, endpointIndex });
  }
  return keys;
}

const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseHeliusBilling(keys: RpcKeyInventory['keys'], raw: unknown, now: number): RpcKeyInventory['billing'] {
  if (!keys || !Array.isArray(raw) || !raw.length) return undefined;
  // Usage indexes are zero-based; inventory indexes are one-based within each chain.
  const slots = new Map<number, RpcKeyEntry>();
  const endpointKeys = new Map<string, string>();
  for (const key of keys) {
    if (key.chain !== 'sol') continue;
    const index = key.endpointIndex - 1;
    const previous = endpointKeys.get(key.endpointId);
    if (slots.has(index) || (previous !== undefined && previous !== key.keyId)) return undefined;
    endpointKeys.set(key.endpointId, key.keyId);
    slots.set(index, key);
  }
  const projects = new Set<string>();
  const keyProjects = new Map<string, string>();
  const billing: NonNullable<RpcKeyInventory['billing']>[number][] = [];
  for (const row of raw as unknown[]) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return undefined;
    const { projectId, endpointIndexes, error, remaining, fetchedAtMs } = row as Record<string, unknown>;
    if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId) || !Array.isArray(endpointIndexes) || !endpointIndexes.length) return undefined;
    const project = projectId.toLowerCase();
    if (projects.has(project)) return undefined;
    projects.add(project);
    for (const index of endpointIndexes as unknown[]) {
      if (typeof index !== 'number') return undefined;
      const key = slots.get(index);
      if (!key || key.vendor !== 'Helius') return undefined;
      slots.delete(index); // A slot cannot be claimed twice, even by a failed poll.
      const previous = keyProjects.get(key.keyId);
      if (previous !== undefined && previous !== project) return undefined;
      if (previous !== undefined) continue;
      keyProjects.set(key.keyId, project);
      // Without a recognized credential the producer falls back to the URL fingerprint.
      if (key.keyId !== key.endpointId && error === null && typeof remaining === 'number' && Number.isFinite(remaining) && remaining >= 0 &&
          typeof fetchedAtMs === 'number' && Number.isSafeInteger(fetchedAtMs) && fetchedAtMs > 0 && fetchedAtMs <= now) {
        billing.push({ keyId: key.keyId, projectId: project, remaining, fetchedAtMs });
      }
    }
  }
  // A complete producer snapshot accounts for every Helius slot, including failed projects.
  for (const key of slots.values()) if (key.vendor === 'Helius') return undefined;
  return billing.length ? billing : undefined;
}

export function changesInRpcKeys(inventories: readonly RpcKeyInventory[], journal: RpcKeyJournal): RpcKeyJournal {
  const previous = journal.sources;
  const known = new Set(Object.values(previous).flat());
  const current: KnownKeys = {};
  const added = new Map<string, RpcKeyEntry>();
  for (const { source, keys } of inventories) {
    if (keys === null) {
      if (previous[source] !== undefined) current[source] = previous[source];
      continue;
    }
    const ids = new Set<string>();
    for (const key of keys) {
      ids.add(key.keyId);
      // A producer's first valid snapshot is a silent baseline, including an empty one.
      if (previous[source] !== undefined && !known.has(key.keyId) && !added.has(key.keyId)) added.set(key.keyId, key);
    }
    current[source] = [...ids].sort();
  }
  return { sources: current, pending: added.size ? [...journal.pending, ...added.values()] : journal.pending };
}

const CHAIN_LABEL: Record<Chain, string> = { sol: 'Solana', eth: 'Ethereum', base: 'Base', bsc: 'BSC', robinhood: 'Robinhood' };

export function rpcKeyAddedMessage(batch: readonly RpcKeyEntry[], total: number, time: string): string {
  return [
    '🔑 Đã thêm key RPC',
    ...batch.map(key => `• ${key.vendor} · ${CHAIN_LABEL[key.chain]} RPC #${key.endpointIndex} (${key.keyId.slice(0, 8)})`),
    `Tổng số key trong cấu hình đã ghi nhận: ${total}`,
    `Thời gian: ${time}`,
  ].join('\n');
}
