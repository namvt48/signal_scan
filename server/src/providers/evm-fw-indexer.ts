import { setTimeout as sleep } from 'node:timers/promises';
import { HttpError } from '../ratelimit/types.js';
import { EVM_ADDRESS, type EvmChain as EvmFwChain } from '../shared/chain.js';
import { chainSlugs } from '../shared/chain-slugs.js';

type Vendor = 'Chainbase' | 'Blockscout';
type JsonObject = Record<string, unknown>;
export type HolderPage = { addresses: string[]; state: 'more' | 'end' | 'invalid' };
type AgeCandidate = { hash: string; exact: boolean };

// Unordered account history remains bounded to 500 normal transactions per wallet.
const MAX_HISTORY_PAGES = 5;
const CHAINBASE_SIZE = 100;
const BLOCKSCOUT_SIZE = 50;
const REQUEST_MS = 15_000; // includes admission, response headers and body
const MAX_BYTES = 4 * 1024 * 1024; // transaction input and explorer metadata can be large
const HASH = /^0x[0-9a-fA-F]{64}$/;
const UINT = /^(?:0|[1-9]\d*)$/;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/i;

// The unit of quota is a provider key, NOT a chain, CA or scan. The shared
// scheduler's queue cannot eject aborted work; do not enqueue stale FW requests.
const gates = {
  Chainbase: { interval: 1_000, next: 0, blockedUntil: 0 }, // free tier: 3 credits/sec
  Blockscout: { interval: 200, next: 0, blockedUntil: 0 },  // free tier: 5 requests/sec
};

export function vendorFor(chain: EvmFwChain): Vendor {
  if (chain === 'robinhood') return 'Blockscout';
  if (chain === 'eth' || chain === 'base' || chain === 'bsc') return 'Chainbase';
  throw new Error('evm fw indexer: unsupported chain');
}

function credential(vendor: Vendor): string | null {
  const key = (vendor === 'Chainbase' ? process.env.CHAINBASE_API_KEY : process.env.BLOCKSCOUT_API_KEY)?.trim();
  return key && /^[!-~]+$/.test(key) ? key : null;
}

export function evmFwIndexerConfigured(chain: EvmFwChain): boolean {
  return credential(vendorFor(chain)) !== null;
}

function invalid(part: string): never {
  throw new Error(`evm fw indexer: invalid ${part}`);
}

function record(value: unknown): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid('object');
  return value as JsonObject;
}

function address(value: unknown): string {
  if (typeof value !== 'string' || !EVM_ADDRESS.test(value)) invalid('address');
  return value.toLowerCase();
}

function uint(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid('integer');
  return value;
}

function decimal(value: unknown): number {
  if (typeof value !== 'string' || !UINT.test(value)) invalid('decimal integer');
  return uint(Number(value));
}

/** The scheduler can persist a shared vendor gate without retaining a raw header, URL or credential. */
export class FwIndexerThrottle extends HttpError {
  constructor(readonly vendor: Vendor, readonly retryAt: number) {
    super(429, null, `evm fw indexer: ${vendor} HTTP 429`);
  }
}

function httpError(vendor: Vendor, status: number): HttpError {
  if (status === 429) return new FwIndexerThrottle(vendor, gates[vendor].blockedUntil);
  return new HttpError(status, null, `evm fw indexer: ${vendor} HTTP ${status}`);
}

function note429(vendor: Vendor, retryAfter: string | null): void {
  const now = Date.now();
  const value = retryAfter?.trim();
  const date = value && /GMT$/i.test(value) ? Date.parse(value) : NaN;
  const until = value && /^\d+$/.test(value) ? Math.min(Number.MAX_SAFE_INTEGER, now + Number(value) * 1000)
    : Number.isFinite(date) ? date : now + 30_000;
  gates[vendor].blockedUntil = Math.max(gates[vendor].blockedUntil, until);
}

async function admit(vendor: Vendor, signal: AbortSignal): Promise<void> {
  const gate = gates[vendor];
  for (;;) {
    if (signal.aborted) throw new Error('evm fw indexer: request aborted');
    const now = Date.now();
    if (now < gate.blockedUntil) throw httpError(vendor, 429);
    if (now >= gate.next) {
      gate.next = now + gate.interval;
      return;
    }
    // Re-check both clocks upon waking: another waiter may have started, or
    // another scan on the same key may have received a 429 in the meantime.
    await sleep(gate.next - now, undefined, { signal }).catch(() => { throw new Error('evm fw indexer: request aborted'); });
  }
}

async function readJson(response: Response): Promise<JsonObject> {
  const reader = response.body?.getReader();
  if (!reader) invalid('empty response');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks: string[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) invalid('response size');
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return record(JSON.parse(chunks.join('')));
  } catch {
    void reader.cancel().catch(() => {});
    // Neither a JSON parse excerpt nor the original transport exception is safe to log.
    throw new Error('evm fw indexer: unreadable response');
  } finally {
    reader.releaseLock();
  }
}

// Some gateways return quota/auth failures inside an HTTP-200 API envelope.
function applicationError(vendor: Vendor, body: JsonObject): number | null {
  if (vendor === 'Chainbase' && (body.code === 401 || body.code === 402 || body.code === 403 || body.code === 429)) return body.code;
  if (vendor === 'Chainbase' ? body.code === 0 : body.status !== '0') return null;
  const msg = `${typeof body.message === 'string' ? body.message.slice(0, 256) : ''} ${typeof body.result === 'string' ? body.result.slice(0, 256) : ''}`;
  if (/rate[ -]?limit|too many requests/i.test(msg)) return 429;
  if (/api[ -]?key|unauthori[sz]ed|forbidden/i.test(msg)) return 403;
  return null;
}

async function get(vendor: Vendor, url: URL, caller: AbortSignal): Promise<JsonObject> {
  const key = credential(vendor);
  if (!key) throw httpError(vendor, 401);
  const signal = AbortSignal.any([caller, AbortSignal.timeout(REQUEST_MS)]);
  await admit(vendor, signal);
  const headers = new Headers({ accept: 'application/json' });
  if (vendor === 'Chainbase') headers.set('x-api-key', key);
  else headers.set('authorization', `Bearer ${key}`);
  let response: Response;
  try {
    response = await fetch(url, { headers, signal, redirect: 'error' });
  } catch {
    throw new Error(`evm fw indexer: ${vendor} request failed`);
  }
  const retryAfter = response.headers.get('retry-after');
  if (!response.ok) {
    if (response.status === 429) note429(vendor, retryAfter);
    void response.body?.cancel().catch(() => {});
    throw httpError(vendor, response.status);
  }
  const body = await readJson(response);
  if (signal.aborted) throw new Error('evm fw indexer: request aborted');
  const status = applicationError(vendor, body);
  if (status !== null) {
    if (status === 429) note429(vendor, retryAfter);
    throw httpError(vendor, status);
  }
  return body;
}

function apiUrl(base: string, params: Record<string, string>): URL {
  const url = new URL(base);
  url.search = new URLSearchParams(params).toString();
  return url;
}

// Chainbase Web3 OpenAPI: /v1/token/top-holders and /v1/account/txs. There is
// no documented transaction sort parameter. Never treat page 1 as oldest-first.
async function chainbasePage(chain: EvmFwChain, path: '/token/top-holders' | '/account/txs', params: Record<string, string>, page: number, signal: AbortSignal) {
  const url = apiUrl(`https://api.chainbase.online/v1${path}`, {
    ...params, chain_id: String(chainSlugs(chain).chainId), page: String(page), limit: String(CHAINBASE_SIZE),
  });
  const body = await get('Chainbase', url, signal);
  if (body.code !== 0 || !Array.isArray(body.data) || body.data.length > CHAINBASE_SIZE) invalid('Chainbase page');
  return { rows: body.data as unknown[], next: body.next_page, count: body.count };
}

function chainbaseState(next: unknown, reported: unknown, expected: unknown, page: number, length: number, seen: number,
  kind: 'holders' | 'history'): HolderPage['state'] {
  if (reported != null && expected != null && reported !== expected) return 'invalid';
  const count = reported ?? expected;
  if (count != null && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < seen)) return 'invalid';
  if (next != null && next !== 0 && next !== -1) {
    return next === page + 1 && length > 0 && count !== seen ? 'more' : 'invalid';
  }
  if (count != null) {
    if (count === seen) return 'end';
    // The cursor is optional. A missing cursor can use the documented page offset;
    // a claimed terminal cursor and a still-incomplete count contradict each other.
    return next === undefined && length > 0 ? 'more' : 'invalid';
  }
  // With no metadata, even a short nonempty ranked page needs an offset probe.
  // Account history keeps its existing full-page probe and per-wallet budget.
  return next === undefined && (kind === 'holders' ? length > 0 : length === CHAINBASE_SIZE) ? 'more' : 'end';
}

type ScoutCursor = { address_hash: string; value: string; items_count?: string };

function scoutCursor(value: unknown, last: JsonObject | undefined, seen: number, previous: ScoutCursor | null): ScoutCursor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !last) return null;
  const cursor = record(value);
  if (Object.keys(cursor).some(k => k !== 'address_hash' && k !== 'value' && k !== 'items_count')) return null;
  if (typeof cursor.address_hash !== 'string' || !EVM_ADDRESS.test(cursor.address_hash) ||
      cursor.address_hash.toLowerCase() !== address(record(last.address).hash) ||
      typeof cursor.value !== 'string' || cursor.value.length > 78 || !UINT.test(cursor.value) || cursor.value !== last.value) return null;
  if (previous && BigInt(cursor.value) > BigInt(previous.value)) return null;
  if (cursor.items_count !== undefined && cursor.items_count !== seen && cursor.items_count !== String(seen)) return null;
  return { address_hash: cursor.address_hash, value: cursor.value, ...(cursor.items_count === undefined ? {} : { items_count: String(seen) }) };
}

// A ranked list has one row per address. A repeat (including a replayed cursor
// boundary) makes its claimed exhaustion unreliable; keep only the new candidates.
function rankedAddresses(rows: unknown[], seen: Set<string>, wallet: (row: unknown) => string): string[] {
  const addresses: string[] = [];
  for (const row of rows) {
    const addr = wallet(row);
    if (!seen.has(addr)) {
      seen.add(addr);
      addresses.push(addr);
    }
  }
  return addresses;
}

async function* scoutHolders(ca: string, signal: AbortSignal): AsyncGenerator<HolderPage> {
  const seen = new Set<string>();
  let cursor: ScoutCursor | null = null;
  for (;;) {
    const url = apiUrl(`https://api.blockscout.com/${chainSlugs('robinhood').chainId}/api/v2/tokens/${ca}/holders`, cursor ?? {});
    const body = await get('Blockscout', url, signal);
    if (!Array.isArray(body.items) || body.items.length > BLOCKSCOUT_SIZE) invalid('Blockscout holder page');
    const addresses = rankedAddresses(body.items, seen, row => address(record(record(row).address).hash));
    cursor = scoutCursor(body.next_page_params, body.items.at(-1), seen.size, cursor);
    const state = addresses.length !== body.items.length || (body.next_page_params !== null && !cursor)
      ? 'invalid' : cursor ? 'more' : 'end';
    yield { addresses, state };
    if (state !== 'more') return;
  }
}

/** Discovery only. Never trust an indexer balance as a block-pinned ERC-20 balance. */
export async function* evmFwHolders(chain: EvmFwChain, ca: string, signal: AbortSignal): AsyncGenerator<HolderPage> {
  const contract = address(ca);
  if (vendorFor(chain) === 'Blockscout') return yield* scoutHolders(contract, signal);
  const seen = new Set<string>();
  let expected: unknown;
  for (let page = 1; ; page++) {
    const { rows, next, count } = await chainbasePage(chain, '/token/top-holders', { contract_address: contract }, page, signal);
    const addresses = rankedAddresses(rows, seen, row => address(record(row).wallet_address));
    const state = addresses.length !== rows.length ? 'invalid' : chainbaseState(next, count, expected, page, rows.length, seen.size, 'holders');
    yield { addresses, state };
    if (state !== 'more') return;
    expected ??= count;
  }
}

interface Tx { hash: string; sender: string; block: number; index: number; sec: number; nonce: number }

function transaction(row: unknown, vendor: Vendor, head: number): Tx {
  const r = record(row);
  const cb = vendor === 'Chainbase';
  const hash = cb ? r.transaction_hash : r.hash;
  if (typeof hash !== 'string' || !HASH.test(hash)) invalid('transaction hash');
  const block = cb ? uint(r.block_number) : decimal(r.blockNumber);
  if (block > head) invalid('transaction beyond pinned block');
  const sec = cb ? typeof r.block_timestamp === 'string' && ISO_TIME.test(r.block_timestamp)
    ? uint(Math.floor(Date.parse(r.block_timestamp) / 1000)) : invalid('transaction timestamp') : decimal(r.timeStamp);
  return { hash: hash.toLowerCase(), sender: address(cb ? r.from_address : r.from), block, sec,
    index: cb ? uint(r.transaction_index) : decimal(r.transactionIndex), nonce: cb ? uint(r.nonce) : decimal(r.nonce) };
}

function earlier(a: Tx, b: Tx): boolean {
  return a.block < b.block || (a.block === b.block && a.index < b.index);
}

async function scoutAge(wallet: string, head: number, cutoff: number, signal: AbortSignal): Promise<AgeCandidate | null> {
  // The PRO RPC OpenAPI spells it `filterby` (NOT filter_by). Unlike Chainbase,
  // this endpoint guarantees asc order: page 1 starts at the earliest outbound tx.
  const url = apiUrl('https://api.blockscout.com/v2/api', {
    chain_id: String(chainSlugs('robinhood').chainId), module: 'account', action: 'txlist', address: wallet,
    filterby: 'from', startblock: '0', endblock: String(head), sort: 'asc', page: '1', offset: '2',
  });
  const body = await get('Blockscout', url, signal);
  if (body.status === '0' && body.message === 'No transactions found' && Array.isArray(body.result) && !body.result.length) return null;
  if (body.status !== '1' || !Array.isArray(body.result) || body.result.length > 2) invalid('Blockscout history');
  const txs = body.result.map(row => transaction(row, 'Blockscout', head));
  if (txs.some(tx => tx.sender !== wallet) || (txs.length === 2 && (!earlier(txs[0], txs[1]) || txs[0].hash === txs[1].hash))) invalid('Blockscout transaction order or sender');
  const first = txs[0];
  return first ? { hash: first.hash, exact: first.sec >= cutoff } : null;
}

/** A pre-cutoff outbound witness is enough to establish age. A recent candidate
 * is NOT proof of freshness: the caller checks the mined tx, sender, nonce zero
 * and canonical block/timestamp independently, even when the index was exhausted. */
export async function evmFwAgeCandidate(chain: EvmFwChain, addr: string, blockNumber: number, cutoffSec: number, signal: AbortSignal): Promise<AgeCandidate | null> {
  const wallet = address(addr);
  const head = uint(blockNumber);
  const cutoff = uint(cutoffSec);
  if (vendorFor(chain) === 'Blockscout') return scoutAge(wallet, head, cutoff, signal);
  const params = { address: wallet, from_block: '0', to_block: String(head) };
  const hashes = new Set<string>();
  const positions = new Set<string>();
  let oldest: Tx | null = null;
  let seen = 0;
  let expected: unknown;
  for (let page = 1; page <= MAX_HISTORY_PAGES; page++) {
    const { rows, next, count } = await chainbasePage(chain, '/account/txs', params, page, signal);
    let witness: Tx | null = null;
    let zero: Tx | null = null;
    for (const row of rows) {
      const tx = transaction(row, 'Chainbase', head);
      const position = `${tx.block}:${tx.index}`;
      if (hashes.has(tx.hash) || positions.has(position)) invalid('repeated transaction');
      hashes.add(tx.hash);
      positions.add(position);
      if (tx.sender !== wallet) continue;
      if (!oldest || earlier(tx, oldest)) oldest = tx;
      if (tx.sec < cutoff) witness = tx;
      if (tx.nonce === 0) zero = tx;
    }
    seen += rows.length;
    const state = chainbaseState(next, count, expected, page, rows.length, seen, 'history');
    expected ??= count;
    if (witness) return { hash: witness.hash, exact: false };
    if (state === 'invalid') invalid('Chainbase history pagination');
    if (state === 'end') return oldest ? { hash: oldest.hash, exact: true } : null;
    if (zero) return { hash: zero.hash, exact: false }; // only RPC nonce zero can upgrade this hint
  }
  return oldest ? { hash: oldest.hash, exact: false } : null;
}
