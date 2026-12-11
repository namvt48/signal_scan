import { createHash } from 'node:crypto';
import { EVM_ADDRESS, type EvmChain } from '../shared/chain.js';
import type { EvmFwSnapshot } from './evm.js';
import type { HolderPage } from './evm-fw-indexer.js';

type Snapshot = Pick<EvmFwSnapshot, 'assetTransfers' | 'blockNumber'>;
type Obj = Record<string, unknown>;
const HASH = /^0x[0-9a-f]{64}$/i;
export type TransferQuery =
  | { category: ['erc20']; contractAddresses: [string]; order: 'asc'; maxCount: '0x3e8'; excludeZeroValue: true; pageKey?: string }
  | { category: ['external']; fromAddress: string; order: 'asc'; maxCount: '0x1'; excludeZeroValue: false };

export function rpcDiscoveryEnabled(): boolean {
  return process.env.EVM_FW_RPC_DISCOVERY === '1';
}

function invalid(): never { throw new Error('EVM FW: invalid transfer index response'); }
function object(value: unknown): Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : invalid();
}
function address(value: unknown): string {
  return typeof value === 'string' && EVM_ADDRESS.test(value) ? value.toLowerCase() : invalid();
}

async function transferPage(snap: Snapshot, query: TransferQuery, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!snap.assetTransfers) throw new Error('EVM FW: indexed transfer RPC unavailable');
  const result = object(await snap.assetTransfers(query));
  signal.throwIfAborted();
  if (!Array.isArray(result.transfers) || result.transfers.length > Number(query.maxCount)) invalid();
  const next = result.pageKey;
  if (next != null && (typeof next !== 'string' || !next.length)) invalid();
  const rows = result.transfers.map(value => {
    const row = object(value);
    if (row.category !== query.category[0] || typeof row.blockNum !== 'string'
      || !/^0x[\da-f]{1,14}$/i.test(row.blockNum) || Number(row.blockNum) > snap.blockNumber) invalid();
    return row;
  });
  return { rows, next: typeof next === 'string' ? next : undefined };
}

// A provider can replay a page under a fresh key, even in a different order
// within a block. Compare events, not wallets: distinct logs can have identical participants.
function pageFingerprint(rows: Obj[]): string {
  const events = rows.map(row => typeof row.uniqueId === 'string' && row.uniqueId.length ? row.uniqueId
    : JSON.stringify([row.blockNum, row.hash, row.from, row.to, object(row.rawContract).value]));
  return createHash('sha256').update(JSON.stringify(events.sort())).digest('base64');
}

/** Transfers discover addresses, not their current balances. A token can hold its own undistributed supply. */
export async function* rpcHolderCandidates(_chain: EvmChain, ca: string, snap: Snapshot, signal: AbortSignal): AsyncGenerator<HolderPage> {
  const contract = address(ca);
  const cursors = new Set<string>(), pages = new Set<string>();
  let pageKey: string | undefined;
  let lastBlock = -1;
  for (;;) {
    const { rows, next } = await transferPage(snap, { category: ['erc20'], contractAddresses: [contract], order: 'asc',
      maxCount: '0x3e8', excludeZeroValue: true, ...(pageKey === undefined ? {} : { pageKey }) }, signal);
    if (next !== undefined && !next.trim()) invalid();
    let state: HolderPage['state'] = next === undefined ? 'end' : cursors.has(next) ? 'invalid' : 'more';
    const holders = new Set<string>();
    if (pageKey === undefined) holders.add(contract);
    for (const row of rows) {
      if (address(object(row.rawContract).address) !== contract || (row.from == null && row.to == null)) invalid();
      const block = Number(row.blockNum);
      if (block < lastBlock) state = 'invalid';
      lastBlock = block;
      for (const value of [row.from, row.to]) {
        if (value == null) continue;
        const wallet = address(value);
        if (wallet !== contract) holders.add(wallet);
      }
    }
    if (next !== undefined || (pageKey !== undefined && rows.length > 0)) {
      const id = pageFingerprint(rows);
      if (pages.has(id)) state = 'invalid';
      else pages.add(id);
    }
    yield { addresses: [...holders], state };
    if (state !== 'more' || next === undefined) return;
    cursors.add(next);
    pageKey = next;
  }
}

/** An external transfer hash is only a candidate: the index can omit reverted or zero-value sends. */
export async function rpcAgeCandidate(_chain: EvmChain, addr: string, snap: Snapshot, _cutoffSec: number, signal: AbortSignal) {
  const wallet = address(addr);
  const { rows } = await transferPage(snap, { category: ['external'], fromAddress: wallet, order: 'asc',
    maxCount: '0x1', excludeZeroValue: false }, signal);
  if (!rows.length) return null;
  const { hash, from } = rows[0];
  if (address(from) !== wallet || typeof hash !== 'string' || !HASH.test(hash)) invalid();
  return { hash: hash.toLowerCase(), exact: false };
}
