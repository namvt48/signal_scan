import { isSolanaAddress } from '../shared/chain.js';

export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

const MAX_U64 = (1n << 64n) - 1n;

/** jsonParsed supply and tokenAmount.amount are canonical decimal strings, never JS numbers. */
export function parseRawU64(value: unknown): bigint | null {
  if (value === '0') return 0n;
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value)) return null;
  const amount = BigInt(value);
  return amount <= MAX_U64 ? amount : null;
}

export interface FwMint {
  rawAmount: bigint;
  programId: string;
  slot: number;
  withheldAmount: bigint;
}

export interface FwHolderPage {
  accounts: Array<{ address: string; owner: string; amount: bigint }>;
  slot: number;
  paginationKey: string | null;
  withheldAmount: bigint;
}

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

// Unlike token balances, Agave's transfer-fee withheldAmount is a JSON u64 number.
// Node 20 rounds it before a JSON.parse reviver can see it. Quote only that field's
// number tokens; consume whole strings so field-like text inside them is untouched.
const FEE_NUMBER_OR_STRING = /"withheldAmount"([ \t\r\n]*:[ \t\r\n]*)(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)|"(?:[^"\\]|\\.)*"/g;

export function parseFwEnvelope(text: string): { result?: unknown; error?: unknown } | null {
  try {
    const source = text.includes('"withheldAmount"') ? text.replace(FEE_NUMBER_OR_STRING, (token, separator, raw) =>
      raw === undefined ? token : `"withheldAmount"${separator}"${raw}"`) : text;
    return object(JSON.parse(source));
  } catch {
    return null;
  }
}

function unsignedSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function contextSlot(result: JsonObject, value: JsonObject): number | null {
  const slot = object(result.context)?.slot;
  if (!unsignedSafeInteger(slot) || slot === 0 || ('slot' in result && result.slot !== slot)
    || ('slot' in value && value.slot !== slot) || ('context' in value && object(value.context)?.slot !== slot)) return null;
  return slot;
}

function parsedProgram(programId: string): string | null {
  if (programId === SPL_TOKEN_PROGRAM_ID) return 'spl-token';
  if (programId === TOKEN_2022_PROGRAM_ID) return 'spl-token-2022';
  return null;
}

function tokenInfo(account: JsonObject | null, programId: string, program: string, type: 'mint' | 'account'): JsonObject | null {
  if (!account || account.owner !== programId || account.executable !== false) return null;
  const data = object(account.data);
  if (!data || data.program !== program) return null;
  if (account.space !== undefined && data.space !== undefined && account.space !== data.space) return null;
  const space = account.space === undefined ? data.space : account.space;
  // Extended Token-2022 data follows a 165-byte base area and an account type byte;
  // both token programs reserve 355 bytes for a multisig, not a mint or token account.
  if (space !== undefined && space !== (type === 'mint' ? 82 : 165)
    && !(programId === TOKEN_2022_PROGRAM_ID && unsignedSafeInteger(space) && space >= 166 && space !== 355)) return null;
  const parsed = object(data.parsed);
  return parsed?.type === type ? object(parsed.info) : null;
}

function transferFee(extensions: unknown, programId: string, expected: 'transferFeeConfig' | 'transferFeeAmount'): bigint | null {
  if (extensions === undefined) return 0n;
  if (!Array.isArray(extensions) || (programId === SPL_TOKEN_PROGRAM_ID && extensions.length !== 0)) return null;
  let withheld: bigint | null = null;
  for (const item of extensions) {
    const ext = object(item);
    if (!ext || typeof ext.extension !== 'string' || !ext.extension.trim() || ext.extension === 'unparseableExtension') return null;
    if (ext.extension !== 'transferFeeConfig' && ext.extension !== 'transferFeeAmount') {
      // An unknown (e.g. confidential) fee state is not evidence of zero withheld.
      if (object(ext.state)?.withheldAmount !== undefined) return null;
      continue;
    }
    if (ext.extension !== expected || withheld !== null) return null;
    const raw = object(ext.state)?.withheldAmount;
    withheld = unsignedSafeInteger(raw) ? BigInt(raw) : parseRawU64(raw);
    if (withheld === null) return null;
  }
  return withheld ?? 0n;
}

/** Decode the contextual getAccountInfo result for a token mint, not a JSON-RPC envelope. */
export function parseFwMint(raw: unknown, allowedPrograms: readonly string[]): FwMint | null {
  const result = object(raw);
  const account = object(result?.value);
  if (!result || !account || typeof account.owner !== 'string' || !allowedPrograms.includes(account.owner)) return null;
  const programId = account.owner;
  const program = parsedProgram(programId);
  const slot = contextSlot(result, account);
  if (slot === null || program === null) return null;
  const info = tokenInfo(account, programId, program, 'mint');
  if (!info || ('isInitialized' in info && info.isInitialized !== true)) return null;
  const rawAmount = parseRawU64(info.supply);
  const withheldAmount = transferFee(info.extensions, programId, 'transferFeeConfig');
  if (rawAmount === null || withheldAmount === null || withheldAmount > rawAmount) return null;
  return { rawAmount, programId, slot, withheldAmount };
}

/** Helius documents accounts + paginationKey; count is optional metadata, not the page length or an end signal. */
export function parseFwHolderPage(raw: unknown, mint: string, programId: string, limit: number): FwHolderPage | null {
  const result = object(raw);
  const value = object(result?.value);
  if (!result || !value || 'accounts' in result || 'value' in value) return null;
  const slot = contextSlot(result, value);
  const { accounts: rows, count, paginationKey } = value;
  const program = parsedProgram(programId);
  if (slot === null || !program || !unsignedSafeInteger(limit) || limit === 0 || !isSolanaAddress(mint)
    || !Array.isArray(rows) || rows.length > limit || (count !== undefined && !unsignedSafeInteger(count))
    || ('count' in result && result.count !== count) || !Object.hasOwn(value, 'paginationKey')
    || (paginationKey !== null && (typeof paginationKey !== 'string' || !/\S/.test(paginationKey)))
    || ('paginationKey' in result && result.paginationKey !== paginationKey)) return null;

  const accounts: FwHolderPage['accounts'] = [];
  let withheldAmount = 0n;
  for (const item of rows) {
    const row = object(item);
    const address = row?.pubkey;
    const info = tokenInfo(object(row?.account), programId, program, 'account');
    if (!info || info.mint !== mint || (info.state !== 'initialized' && info.state !== 'frozen')
      || typeof address !== 'string' || !isSolanaAddress(address)
      || typeof info.owner !== 'string' || !isSolanaAddress(info.owner)) return null;
    const amount = parseRawU64(object(info.tokenAmount)?.amount);
    const fee = transferFee(info.extensions, programId, 'transferFeeAmount');
    if (amount === null || fee === null) return null;
    if (fee !== 0n) withheldAmount += fee; // Even a zero balance can still hold fees.
    accounts.push({ address, owner: info.owner, amount });
  }
  return { accounts, slot, paginationKey, withheldAmount };
}
