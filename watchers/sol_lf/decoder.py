"""Pure decoder for successful mainnet Solana jsonParsed getTransaction receipts.

The caller selects finalized receipts and cutoffs. amount is a transaction-END
SPL token balance in integer base units, not pre-buy, net tradable liquidity,
a virtual curve reserve or a cutoff proof. [] means no qualifying witness.

Layouts: https://github.com/raydium-io/raydium-idl (raydium_launchpad,
raydium_cpmm); https://github.com/pump-fun/pump-public-docs/tree/main/idl
(pump.json, pump_amm.json). Unknown layouts are not guessed from log text.
"""
from __future__ import annotations

from collections.abc import Iterator
from hashlib import sha256
from typing import Any, NamedTuple

from .legacy_amm import AMM_V4, swap_base_in_role
from .origin_roles import DAMM_V2, DBC, METEORA_KINDS, METEORA_RULES
from .origin_trace import completed_prefix

# Bump when receipt interpretation changes; do not reuse derived negative results.
DECODER_VERSION = 'sol-lf-roles-7'
# Pinned IDL projections: pump / pump_amm 0.1.0 (a6c28543705f / b7d8c57a4d9c),
# raydium_clmm 0.1.0 (040a8c486631); Meteora versions are in origin_roles.py.

LAUNCH = 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj'
CPMM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'
CLMM = 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK'
PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'
SWAP = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'
WSOL = 'So11111111111111111111111111111111111111112'
KINDS = {LAUNCH: 'launchlab', CPMM: 'cpmm', CLMM: 'clmm', PUMP: 'pump_curve', SWAP: 'pump_swap', **METEORA_KINDS}
TOKENS = {'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'}
DIGITS = {c: n for n, c in enumerate('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz')}
Row = dict[str, Any]


class Layout(NamedTuple):
    pool: int
    authority: int | str  # Instruction account index, or the protocol's fixed PDA.
    # Tuples are (side, mint index, exact reserve token account index).
    sides: tuple[tuple[str, int, int], ...]
    event: str = 'activity'

    def vault_authority(self, accounts) -> str | None:
        if isinstance(self.authority, str):
            return self.authority
        return accounts[self.authority] if self.authority < len(accounts) else None


def pair(pool: int, auth: int, m0: int, v0: int, m1: int, v1: int,
         event: str = 'activity', labels: tuple[str, str] = ('base', 'quote')) -> Layout:
    return Layout(pool, auth, ((labels[0], m0, v0), (labels[1], m1, v1)), event)


ORDER = ('token0', 'token1')
BASE = lambda p, a, m, v, e='activity': Layout(p, a, (('base', m, v),), e)
QUOTE = lambda p, a, m, v: Layout(p, a, (('quote', m, v),))
RULES = {
    # raydium-io/raydium-idl: raydium_clmm/raydium_clmm.json. Swap roles
    # follow the actual input/output, not a presumed mint0/mint1 order.
    CLMM: {
        'create_pool': pair(2, 2, 3, 5, 4, 6, 'pool_create', ORDER),
        'swap_v2': pair(2, 2, 11, 5, 12, 6, labels=('input', 'output')),
        'increase_liquidity_v2': pair(2, 2, 13, 9, 14, 10, labels=ORDER),
        'decrease_liquidity_v2': pair(3, 3, 14, 5, 15, 6, labels=ORDER),
        'collect_fund_fee collect_protocol_fee': pair(1, 1, 5, 3, 6, 4, labels=ORDER),
    },
    LAUNCH: {
        'initialize initialize_v2 initialize_with_token_2022': pair(5, 4, 6, 8, 7, 9, 'launch'),
        'buy_exact_in buy_exact_out sell_exact_in sell_exact_out': pair(4, 1, 9, 7, 10, 8),
        'collect_fee collect_migrate_fee': QUOTE(2, 1, 5, 4),
        'claim_platform_fee': QUOTE(2, 1, 6, 4),
        'claim_vested_token': BASE(2, 1, 6, 4),
        'migrate_to_cpswap': pair(17, 16, 1, 19, 2, 20, 'migration_source'),
        'migrate_to_amm': pair(23, 22, 1, 25, 2, 26, 'migration_source'),
    },
    CPMM: {
        'initialize': pair(3, 2, 4, 10, 5, 11, 'pool_create', ORDER),
        'initialize_with_permission': pair(4, 3, 5, 11, 6, 12, 'pool_create', ORDER),
        'deposit withdraw': pair(2, 1, 10, 6, 11, 7, labels=ORDER),
        'collect_creator_fee collect_protocol_fee collect_fund_fee': pair(2, 1, 6, 4, 7, 5, labels=ORDER),
        'swap_base_input swap_base_output': pair(3, 1, 10, 6, 11, 7, labels=('input', 'output')),
    },
    PUMP: {
        'create': BASE(2, 2, 0, 3, 'launch'),
        # create_v2's optional SPL quote adds remaining accounts after the 16 fixed keys.
        'create_v2': pair(2, 2, 0, 3, 16, 17, 'launch'),
        'buy buy_exact_sol_in sell': BASE(3, 3, 2, 4),
        'buy_v2 buy_exact_quote_in_v2 sell_v2': pair(10, 10, 1, 11, 2, 12),
        'buy_v3 buy_exact_quote_in_v3 sell_v3': pair(5, 5, 1, 6, 2, 7),
        'sweep_protocol_fee sweep_creator_fee': QUOTE(7, 7, 3, 8),
        'migrate': BASE(3, 3, 2, 4, 'migration_source'),
        'migrate_v2': pair(4, 4, 2, 5, 3, 6, 'migration_source'),
    },
    SWAP: {
        'create_pool': pair(0, 0, 3, 9, 4, 10, 'pool_create'),
        'deposit withdraw': pair(0, 0, 3, 9, 4, 10),
        'buy buy_exact_quote_in sell buy_v2 buy_exact_quote_in_v2 sell_v2': pair(0, 0, 3, 7, 4, 8),
        'init_boost': pair(0, 0, 3, 5, 4, 6),
    },
}
RULES.update({p: {n: Layout(*layout) for n, layout in rules.items()} for p, rules in METEORA_RULES.items()})
RULES[DBC]['migration_damm_v2'] = pair(0, 3, 13, 17, 14, 18, 'migration_source')
IX = {p: {sha256(f'global:{n}'.encode()).digest()[:8]: (n, l)
          for ns, l in rules.items() for n in ns.split()} for p, rules in RULES.items()}
# The receiving CPI must create that exact pool using that mint and vault.
# (destination program, program index, pool index, base mint/vault, quote mint/vault)
MIGRATIONS = {
    (LAUNCH, 'migrate_to_cpswap'): (CPMM, 4, 5, 1, 8, 2, 9),
    (PUMP, 'migrate'): (SWAP, 8, 9, 2, 17, 14, 18),
    (PUMP, 'migrate_v2'): (SWAP, 9, 10, 2, 17, 3, 18),
    (DBC, 'migration_damm_v2'): (DAMM_V2, 12, 4, 13, 15, 14, 16),
}
RANK = {'activity': 0, 'pool_create': 1, 'migration_source': 2, 'migration_destination': 3, 'launch': 4}


def _disc(s: str) -> bytes:
    if not isinstance(s, str) or not 8 <= len(s) <= 20000:
        return b''
    value = 0
    for c in s:
        if c not in DIGITS:
            return b''
        value = value * 58 + DIGITS[c]
    leading = len(s) - len(s.lstrip('1'))
    return (bytes(min(8, leading)) + value.to_bytes((value.bit_length() + 7) // 8, 'big'))[:8]


def balances(rows, keys: list, mint: str) -> dict:
    """Map exact token-account addresses to (raw, decimals, authority, token program)."""
    out = {}
    for b in rows or ():
        if not isinstance(b, dict) or not isinstance(b.get('uiTokenAmount'), dict):
            continue
        i, amount = b.get('accountIndex'), b.get('uiTokenAmount') or {}
        raw, decimals = amount.get('amount'), amount.get('decimals')
        if type(i) is not int or not 0 <= i < len(keys) or b.get('mint') != mint:
            continue
        if (not isinstance(b.get('programId'), str) or b['programId'] not in TOKENS
                or not isinstance(b.get('owner'), str) or not b['owner'] or type(decimals) is not int
                or not 0 <= decimals <= 255):
            continue
        if not isinstance(raw, str) or not 1 <= len(raw) <= 20 or not raw.isascii() or not raw.isdecimal():
            continue
        value = int(raw)
        if value < 1 << 64:
            out[keys[i]] = (value, decimals, b['owner'], b['programId'])
    return out


def _traces(msg: Row, meta: Row) -> Iterator[list]:
    # jsonParsed account keys already include lookup-table accounts. Inner instructions
    # are in preorder; explicit stackHeight is needed only for nested migration linkage.
    children = {g['index']: g['instructions'] for g in meta.get('innerInstructions') or ()
                if isinstance(g, dict) and type(g.get('index')) is int and isinstance(g.get('instructions'), list)}
    logs = meta.get('logMessages') or ()
    failed_inner = not logs or any(not isinstance(s, str) or (s.startswith('Program ') and ' failed:' in s)
                                   for s in logs)
    truncated = 'Log truncated' in logs
    prefix = iter(completed_prefix(msg, meta, committed_children=True)) if truncated and not failed_inner else None
    for i, outer in enumerate(msg.get('instructions') or ()):
        if not isinstance(outer, dict):
            continue
        group = [(1, outer)]
        if prefix is not None:
            group = next(prefix, group)
        elif not failed_inner and not truncated:
            group.extend((ix.get('stackHeight'), ix) for ix in children.get(i, ()) if isinstance(ix, dict)
                         and (ix.get('stackHeight') is None or type(ix.get('stackHeight')) is int))
        yield group


def _roles(group: list, mint: str, keys: set) -> Iterator[tuple[int, int | None, Row]]:
    ancestors = {}
    for call, (depth, ix) in enumerate(group):
        ancestors = {k: v for k, v in ancestors.items() if k < (depth or 2)}
        program, accounts = ix.get('programId'), ix.get('accounts') or ()
        if not isinstance(program, str) or not isinstance(accounts, (list, tuple)) or not all(isinstance(a, str) for a in accounts):
            continue
        if program not in IX or not (spec := IX[program].get(_disc(ix.get('data', '')))):
            continue
        name, layout = spec
        authority = layout.vault_authority(accounts)
        if not authority or (isinstance(layout.authority, int) and authority not in keys):
            continue
        for side, m, v in layout.sides:
            if max(m, v, layout.pool) >= len(accounts) or accounts[m] != mint:
                continue
            if program == PUMP and side == 'quote' and mint == WSOL:
                continue  # Legacy native SOL does not imply a WSOL reserve.
            pool, vault = accounts[layout.pool], accounts[v]
            if len({mint, pool, vault}) != 3:
                continue
            event = layout.event
            parent = source = None
            if event == 'pool_create':
                for dst, src, ancestor in reversed(ancestors.values()):
                    if dst == (program, pool, mint, vault):
                        parent, source, event = ancestor, src, 'migration_destination'
                        break
            dest = MIGRATIONS.get((program, name))
            if dest and depth:
                target, pi, dp, bm, bv, qm, qv = dest
                if max(dest[1:]) < len(accounts) and accounts[pi] == target:
                    for mi, vi in ((bm, bv), (qm, qv)):
                        if accounts[mi] == mint:
                            ancestors[depth] = ((target, accounts[dp], mint, accounts[vi]), vault, call)
            yield call, parent, dict(pool=pool, vault=vault, authority=authority, kind=KINDS[program],
                                     program=program, event=event, instruction=name, side=side, mint=mint,
                                     sourceVault=source, is_origin=(event == 'launch' and side == 'base'),
                                     is_migration=event == 'migration_destination')


def _sibling_swap_delta(msg, meta, outer, mint, pool, source, vault, src, dst, keys):
    """A later PumpSwap transfer must explain the receiver delta, not the retry."""
    ordered = [a.get('pubkey') if isinstance(a, dict) else a for a in msg['accountKeys']]
    pre = balances(meta.get('preTokenBalances'), ordered, mint)
    before = pre.get(vault)
    if pre.get(source) != src or not before or before[1:] != dst[1:] or before[0] == dst[0]:
        return False
    delta = dst[0] - before[0]
    for group in meta['innerInstructions']:
        i = group['index']
        if not outer < i < len(msg['instructions']):
            continue
        ix = msg['instructions'][i]
        if ix.get('programId') != SWAP or not any(
            (r['side'], r['pool'], r['vault']) == ('base', pool, vault) and r['instruction'].startswith(('buy', 'sell'))
            for _, _, r in _roles([(1, ix)], mint, keys)
        ):
            continue
        for child in group['instructions']:
            if not isinstance(child, dict) or child.get('programId') != dst[3] or child.get('stackHeight') != 2:
                continue
            parsed = child.get('parsed')
            if not isinstance(parsed, dict) or parsed.get('type') != 'transferChecked':
                continue
            info = parsed.get('info')
            if not isinstance(info, dict) or info.get('mint') != mint:
                continue
            amount = info.get('tokenAmount')
            if (isinstance(amount, dict) and amount.get('decimals') == dst[1] and amount.get('amount') == str(abs(delta))
                    and (info.get('source') == vault) == (delta < 0) and (info.get('destination') == vault) == (delta > 0)):
                return True
    return False


def _unchanged_retry_balances(msg, meta, accounts, mints):
    pre, post = meta.get('preTokenBalances'), meta.get('postTokenBalances')
    if not isinstance(pre, list) or not isinstance(post, list):
        return False
    if pre == post:
        return True
    # Another top-level instruction can transfer a third mint. Keep every row
    # for either migration mint OR any account named in the migration itself.
    keys = msg['accountKeys']
    touched = set(accounts)

    def relevant(rows):
        selected = {}
        for row in rows:
            i = row.get('accountIndex') if isinstance(row, dict) else None
            if type(i) is not int or not 0 <= i < len(keys) or not isinstance(row.get('mint'), str):
                return None
            key = keys[i].get('pubkey') if isinstance(keys[i], dict) else keys[i]
            if key in touched or row['mint'] in mints:
                if i in selected:
                    return None
                selected[i] = row
        return selected

    before = relevant(pre)
    return before is not None and before == relevant(post)


def _retry_destination(msg, meta, outer, a, post, keys, name):
    """Bind a direct Pump base-side retry; the receiver still needs independent custody proof."""
    inner, logs = meta.get('innerInstructions'), meta.get('logMessages')
    if (not isinstance(inner, list) or any(not isinstance(g, dict) or type(g.get('index')) is not int
            or not isinstance(g.get('instructions'), list) or g['index'] == outer and g['instructions'] for g in inner)
            or not isinstance(logs, list) or not all(isinstance(line, str) for line in logs)):
        return None
    # Align runtime top-level frames with message instructions, not a transaction-wide log substring.
    starts = [i for i, line in enumerate(logs) if line.startswith('Program ') and line.endswith(' invoke [1]')
              and len(line.split()) == 4]
    ixs = msg['instructions']
    if len(starts) != len(ixs) or any(not isinstance(ix, dict) or logs[i] != f"Program {ix.get('programId')} invoke [1]"
                                      for i, ix in zip(starts, ixs)):
        return None
    frame = logs[starts[outer]+1:starts[outer+1] if outer+1 < len(starts) else len(logs)]
    instruction = 'MigrateV2' if name == 'migrate_v2' else 'Migrate'
    if (len(frame) not in (3, 4) or frame[:2] != [f'Program log: Instruction: {instruction}',
                                                 'Program log: Bonding curve already migrated']
            or frame[-1] != f'Program {PUMP} success' or len(frame) == 4 and not frame[2].startswith(f'Program {PUMP} consumed ')):
        return None
    if name == 'migrate_v2':
        if (len(a) < 27 or a[9] != SWAP or a[26] != PUMP or a[2] == a[3] or a[19] not in TOKENS
                or a[20] not in TOKENS or a[21] != 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
                or not set(a[:27]) <= keys):
            return None
        curve, source, pool = a[4], a[5], a[10]
    else:
        if (len(a) <= 19 or a[8] != SWAP or a[14] != WSOL or {a[7], a[19]} != TOKENS
                or not {PUMP, *a[:20]} <= keys):
            return None
        curve, source, pool = a[3], a[4], a[9]
    src, dst = post.get(source), post.get(a[17])
    if (len({a[2], curve, source, pool, a[17]}) != 5 or not src or not dst or src[0] != 0
            or src[2] != curve or dst[2] != pool or src[1] != dst[1] or src[3] != dst[3]
            or name == 'migrate_v2' and src[3] != a[19]):
        return None
    if not _unchanged_retry_balances(msg, meta, a, (a[2], a[3] if name == 'migrate_v2' else WSOL)) and not _sibling_swap_delta(
        msg, meta, outer, a[2], pool, source, a[17], src, dst, keys
    ):
        return None
    return dict(vault=a[17], pool=pool, program=SWAP, retrySourcePool=curve, tokenProgram=src[3], decimals=src[1])


def receipt_roles(tx: Row, mint: str, keys: set, post: dict) -> tuple[list, dict]:
    """Validated successful receipt. Keep every migration invocation, even with a closed source."""
    msg, meta = tx['transaction']['message'], tx['meta']
    rows, edges = {}, {}
    for outer, group in enumerate(_traces(msg, meta)):
        if AMM_V4 in keys:
            for _, ix in group:
                role = swap_base_in_role(ix, mint, keys, post, tx['slot'])
                if role is not None:
                    rows.setdefault(role['vault'], role)
        calls = {}
        for call, parent, r in _roles(group, mint, keys):
            v = r['vault']
            if r['event'] == 'migration_source':
                edge = {'destination': None, 'outer': outer, 'call': call}
                if call == 0 and r['program'] == PUMP and r['side'] == 'base' and r['instruction'] in ('migrate', 'migrate_v2'):
                    edge['destination'] = _retry_destination(msg, meta, outer, group[0][1]['accounts'], post, keys, r['instruction'])
                edges.setdefault(v, []).append(edge)
                calls[call, v] = edge
            balance = post.get(v)
            if (not balance or r['authority'] != balance[2]
                    or any(r[k] not in keys for k in ('mint', 'pool', 'vault', 'program'))):
                continue
            if parent is not None:
                calls[parent, r['sourceVault']]['destination'] = {k: r[k] for k in ('vault', 'pool', 'program')}
            if v not in rows or RANK[r['event']] > RANK[rows[v]['event']]:
                rows[v] = dict(r, slot=tx['slot'], amount=balance[0], decimals=balance[1])
    return list(rows.values()), edges


def discover(tx: Row, mint: str) -> list[dict]:
    """Return exact target-mint vaults once, preserving the strongest event per vault.

    Accepts unwrapped getTransaction or its JSON-RPC envelope, not getBlock.
    Requires explicit successful meta.err and slot. No post balance, no row;
    never infer zero from missing metadata, closed accounts or absent instructions.
    """
    tx = tx.get('result', tx) if isinstance(tx, dict) else None
    if not isinstance(tx, dict) or type(tx.get('slot')) is not int or tx['slot'] < 0:
        return []
    meta = tx.get('meta') or {}
    if meta.get('err', True) is not None:
        return []
    msg = (tx.get('transaction') or {}).get('message', {})
    keys = [a.get('pubkey') if isinstance(a, dict) else a for a in msg.get('accountKeys') or ()]
    post = balances(meta.get('postTokenBalances'), keys, mint)
    return receipt_roles(tx, mint, set(keys), post)[0] if post else []
