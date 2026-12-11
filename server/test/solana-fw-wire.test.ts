import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SolanaRpcClient } from '../src/providers/solana.js';
import {
  parseFwEnvelope, parseFwHolderPage, parseFwMint, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
} from '../src/providers/solana-raw.js';

const PROGRAMS = [TOKEN_2022_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID];
const MINT = '5Xd2vr3oY2YDhBeozvsZQto3rLiMzWDDBLadkgQspump';
const OWNER = '11111111111111111111111111111111';
const ADDRESS = '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9';
const OTHER_ADDRESS = 'So11111111111111111111111111111111111111112';
const CONTEXT = { slot: 77 };
const U64_MAX = '18446744073709551615';
const BIG = '9007199254740993';

function token(programId: string, type: 'account' | 'mint', info: Record<string, unknown>) {
  return { owner: programId, executable: false, data: {
    program: programId === SPL_TOKEN_PROGRAM_ID ? 'spl-token' : 'spl-token-2022', parsed: { type, info },
  } };
}

function mint(supply: unknown, extra: Record<string, unknown> = {}, programId = TOKEN_2022_PROGRAM_ID) {
  return { context: CONTEXT, value: token(programId, 'mint', { supply, ...extra }) };
}

function row(amount: unknown, extra: Record<string, unknown> = {}, programId = TOKEN_2022_PROGRAM_ID, address = ADDRESS) {
  return { pubkey: address, account: token(programId, 'account', {
    mint: MINT, owner: OWNER, tokenAmount: { amount, uiAmount: null }, state: 'initialized', ...extra,
  }) };
}

function page(accounts: unknown[], paginationKey: string | null = null, count = accounts.length) {
  return { context: CONTEXT, value: { accounts, count, paginationKey } };
}

function fee(extension: 'transferFeeAmount' | 'transferFeeConfig', withheldAmount: unknown) {
  return { extension, state: { withheldAmount } };
}

// Insert a literal into actual wire text. Passing it through Number before JSON.stringify would lose the low bits.
function withFeeLiteral(result: unknown, literal: string): unknown {
  return parseFwEnvelope(JSON.stringify({ result }).replace('"RAW_FEE_LITERAL"', literal))?.result;
}

test('a dense slow-lane scan reads the same inventory with fewer finalized holder requests', async t => {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const rows = Array.from({ length: 7_500 }, (_, i) => row('1', {}, SPL_TOKEN_PROGRAM_ID,
    ADDRESS.slice(0, -3) + alphabet[Math.floor(i / 3364)] + alphabet[Math.floor(i / 58) % 58] + alphabet[i % 58]));
  const calls: Array<{ start: number; filters: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { limit, paginationKey, filters } = JSON.parse(String(init.body)).params[1];
    const start = Number(paginationKey ?? 0);
    calls.push({ start, filters });
    return Response.json({ result: page(rows.slice(start, start + limit), start + limit < rows.length ? String(start + limit) : null) });
  });
  const rpc = new SolanaRpcClient(['https://holder-pages.invalid']);
  for (const lane of ['fast', 'slow'] as const) {
    calls.length = 0;
    const state = { rawAmount: 7_500n, withheldAmount: 0n, slot: CONTEXT.slot, programId: SPL_TOKEN_PROGRAM_ID };
    const budget = { lane, deadlineAt: Date.now() + 60_000, signal: new AbortController().signal };
    let total = 0n;
    const seen = new Set<string>();
    for await (const p of rpc.getFwHolderPages(MINT, state, budget)) {
      for (const account of p.accounts) { total += account.amount; seen.add(account.address); }
    }
    assert.equal(total, state.rawAmount);
    assert.equal(seen.size, rows.length);
    assert.deepEqual(calls, (lane === 'fast' ? [0, 5000] : [0]).map(start => ({
      start, filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: MINT } }],
    })));
  }
});

test('classic mint and frozen holder on a nonempty final page keep exact raw units', () => {
  const account = row(BIG, { state: 'frozen' }, SPL_TOKEN_PROGRAM_ID);
  assert.deepEqual(parseFwMint(mint(U64_MAX, { isInitialized: true }, SPL_TOKEN_PROGRAM_ID), PROGRAMS), {
    rawAmount: 18_446_744_073_709_551_615n, programId: SPL_TOKEN_PROGRAM_ID, slot: 77, withheldAmount: 0n,
  });
  assert.deepEqual(parseFwHolderPage(page([account], null, 18_502), MINT, SPL_TOKEN_PROGRAM_ID, 5000), {
    accounts: [{ address: ADDRESS, owner: OWNER, amount: 9_007_199_254_740_993n }],
    slot: 77, paginationKey: null, withheldAmount: 0n,
  });
});

test('Token-2022 mint and page account for fees separately, even on zero-balance rows', () => {
  const config = mint(U64_MAX, { extensions: [fee('transferFeeConfig', 'RAW_FEE_LITERAL')] });
  assert.equal(parseFwMint(withFeeLiteral(config, BIG), PROGRAMS)?.withheldAmount, 9_007_199_254_740_993n);
  assert.equal(parseFwMint(withFeeLiteral(config, '0'), PROGRAMS)?.withheldAmount, 0n);

  const cursor = 'next: "withheldAmount":99, "amount":1';
  const first = row('0', { extensions: [{ extension: 'immutableOwner' }, fee('transferFeeAmount', 'RAW_FEE_LITERAL')] });
  const second = row('4', { extensions: [fee('transferFeeAmount', '7')] }, TOKEN_2022_PROGRAM_ID, OTHER_ADDRESS);
  const raw = withFeeLiteral(page([first, second], cursor), BIG);
  assert.deepEqual(parseFwHolderPage(raw, MINT, TOKEN_2022_PROGRAM_ID, 2), {
    accounts: [{ address: ADDRESS, owner: OWNER, amount: 0n }, { address: OTHER_ADDRESS, owner: OWNER, amount: 4n }],
    slot: 77, paginationKey: cursor, withheldAmount: 9_007_199_254_741_000n,
  });
});

test('mint codec denies ambiguous identity, data, supply or context', () => {
  const valid = mint('420');
  const { value } = valid;
  const failures = {
    notAnAccount: { ...valid, value: null },
    unavailableSlot: { ...valid, context: {} },
    unsupportedOwner: { ...valid, value: { ...value, owner: OWNER } },
    conflictingProgram: { ...valid, value: { ...value, data: { ...value.data, program: 'spl-token' } } },
    wrongType: { ...valid, value: row('420').account },
    base64: { ...valid, value: { ...value, data: ['AQ==', 'base64'] } },
    executable: { ...valid, value: { ...value, executable: true } },
    notInitialized: mint('420', { isInitialized: false }),
    numericSupply: mint(420),
    u64Overflow: mint('18446744073709551616'),
    feeGreaterThanSupply: mint('420', { extensions: [fee('transferFeeConfig', '421')] }),
  };
  for (const [reason, raw] of Object.entries(failures)) assert.equal(parseFwMint(raw, PROGRAMS), null, reason);
  assert.equal(parseFwMint(valid, [SPL_TOKEN_PROGRAM_ID]), null, 'configured allowlist still applies to known programs');
});

test('a malformed or wrong token row invalidates the whole page; UI amounts are not a fallback', () => {
  const valid = row('5');
  const { account } = valid;
  const failures = {
    wrongMint: row('5', { mint: OTHER_ADDRESS }),
    invalidOwner: row('5', { owner: 'not-a-key' }),
    invalidPubkey: { ...valid, pubkey: '1'.repeat(33) },
    wrongProgram: row('5', {}, SPL_TOKEN_PROGRAM_ID),
    wrongParsedProgram: { ...valid, account: { ...account, data: { ...account.data, program: 'other' } } },
    executable: { ...valid, account: { ...account, executable: true } },
    mintInAccountList: { ...valid, account: mint('5').value },
    unsupportedEncoding: { ...valid, account: { ...account, data: ['AQ==', 'base64'] } },
    conflictingSize: { ...valid, account: { ...account, space: 165, data: { ...account.data, space: 166 } } },
    wrongState: row('5', { state: 'uninitialized' }),
    noState: row('5', { state: undefined }),
    missingRawAmount: row('5', { tokenAmount: { uiAmount: 5, uiAmountString: '5', decimals: 0 } }),
    numericRawAmount: row(5, { extensions: [fee('transferFeeAmount', 0)] }),
    fractionalRawAmount: row('1.1'),
    u64Overflow: row('18446744073709551616'),
  };
  for (const [reason, bad] of Object.entries(failures)) {
    const raw = parseFwEnvelope(JSON.stringify({ result: page([row('0', {}, TOKEN_2022_PROGRAM_ID, OTHER_ADDRESS), bad]) }));
    assert.equal(parseFwHolderPage(raw?.result, MINT, TOKEN_2022_PROGRAM_ID, 2), null, reason);
  }
});

test('invalid or duplicate fee extensions never become zero fees', () => {
  const config = fee('transferFeeConfig', 0);
  for (const extensions of [null, [null], [{}], [{ extension: 'unparseableExtension' }], [config, config],
    [{ extension: 'transferFeeConfig' }], [{ extension: 'transferFeeConfig', state: {} }],
    [fee('transferFeeAmount', '0')], [fee('transferFeeConfig', '01')], [fee('transferFeeConfig', Number.MAX_SAFE_INTEGER + 1)]]) {
    assert.equal(parseFwMint(mint(U64_MAX, { extensions }), PROGRAMS), null);
  }
  assert.equal(parseFwMint(mint(U64_MAX, { extensions: [config] }, SPL_TOKEN_PROGRAM_ID), PROGRAMS), null);
  const acc = fee('transferFeeAmount', '0');
  for (const extensions of [[config], [acc, acc], [fee('transferFeeAmount', null)]]) {
    assert.equal(parseFwHolderPage(page([row('0', { extensions })]), MINT, TOKEN_2022_PROGRAM_ID, 1), null);
  }
  const numeric = page([row('0', { extensions: [fee('transferFeeAmount', 'RAW_FEE_LITERAL')] })]);
  for (const literal of ['1.00000000000000001', '1e-999', '-1', '18446744073709551616']) {
    assert.equal(parseFwHolderPage(withFeeLiteral(numeric, literal), MINT, TOKEN_2022_PROGRAM_ID, 1), null, literal);
  }
});

test('documented V2 pages without count are usable and a short page with a cursor is not terminal', () => {
  const raw = { context: CONTEXT, value: { accounts: [row('17')], paginationKey: 'keep-going' } };
  assert.deepEqual(parseFwHolderPage(raw, MINT, TOKEN_2022_PROGRAM_ID, 5000), {
    accounts: [{ address: ADDRESS, owner: OWNER, amount: 17n }], slot: CONTEXT.slot, paginationKey: 'keep-going', withheldAmount: 0n,
  });
});

test('only the nested page with an explicit end or continuation and a consistent, positive safe slot is usable', () => {
  const valid = page([]);
  const { value } = valid;
  const failures = {
    flatPage: { ...value, context: CONTEXT },
    valueArray: { context: CONTEXT, value: [], paginationKey: null },
    missingAccounts: { ...valid, value: { count: 0, paginationKey: null } },
    missingCursor: { ...valid, value: { accounts: [], count: 0 } },
    invalidCount: { ...valid, value: { ...value, count: -1 } },
    blankCursor: page([], ' \n'),
    conflictingCursor: { ...valid, paginationKey: 'more' },
    ambiguousAccounts: { ...valid, accounts: [] },
    overLimit: page([row('0'), row('0', {}, TOKEN_2022_PROGRAM_ID, OTHER_ADDRESS)]),
    missingContext: { value },
    zeroSlot: { value, context: { slot: 0 } },
    unsafeSlot: { value, context: { slot: 2 ** 53 } },
    conflictingSlot: { ...valid, value: { ...value, context: { slot: CONTEXT.slot + 1 } } },
  };
  for (const [reason, raw] of Object.entries(failures)) assert.equal(parseFwHolderPage(raw, MINT, TOKEN_2022_PROGRAM_ID, 1), null, reason);
});
