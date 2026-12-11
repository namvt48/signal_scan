"""Bind a mint issuance and a publicly executable venue to finalized receipts."""
from . import decoder as dec
from .cutoff import snapshot_window
from .origin_pump import OriginUnknown, mode, open_after_transaction
from .origin_roles import DAMM_V2, DLMM
from .origin_trace import completed_prefix


def _movement(ix, program, vault, mint):
    parsed = ix.get('parsed') or {}
    if ix.get('programId') != program or parsed.get('type') not in ('transfer', 'transferChecked', 'transferCheckedWithFee'):
        return False
    info = parsed.get('info') or {}
    if vault not in (info.get('source'), info.get('destination')) or info.get('source') == info.get('destination'):
        return False
    raw = info.get('amount', (info.get('tokenAmount') or {}).get('amount'))
    return (info.get('mint', mint) == mint and isinstance(raw, str) and 1 <= len(raw) <= 20
            and raw.isascii() and raw.isdecimal() and 0 < int(raw) < 1 << 64)


def _direct_transfers(group, index, depth):
    if depth is None:
        return  # Unknown nesting cannot attribute a child to a particular CPI.
    for d, ix in group[index + 1:]:
        if d is None or d <= depth:
            return
        if d == depth + 1:
            yield ix


def _vaults(layout, accounts, mint, balances):
    for side, m, v in layout.sides:
        if max(m, v, layout.pool) >= len(accounts) or accounts[m] != mint:
            continue
        if layout.event == 'launch' and side != 'base':
            continue
        vault, pool = accounts[v], accounts[layout.pool]
        if vault == mint or pool in (mint, vault) or vault not in balances:
            continue
        amount, decimals, authority, token_program = balances[vault]
        if authority != layout.vault_authority(accounts):
            continue
        yield dict(mint=mint, pool=pool, vault=vault, amount=amount, decimals=decimals,
                   authority=authority, side=side, tokenProgram=token_program)


def _events(group, mint, balances, signers, proof):
    for i, (depth, ix) in enumerate(group):
        pid = ix.get('programId')
        if pid not in dec.IX:
            continue
        spec = dec.IX[pid].get(dec._disc(ix.get('data', '')))
        if spec is None:
            continue
        name, layout = spec
        trade = name.startswith(('buy', 'sell', 'swap'))
        if not trade and layout.event not in ('pool_create', 'launch'):
            continue
        a = ix.get('accounts') or []
        # DAMM-v2 permits exactly its whitelisted alpha-vault PDA to swap early.
        # A transaction-level signer is not that PDA. A CPI signer need not qualify.
        if trade and pid == DAMM_V2 and (len(a) <= 8 or a[8] not in signers):
            continue
        for row in _vaults(layout, a, mint, balances):
            if trade and not any(_movement(c, row['tokenProgram'], row['vault'], mint)
                                 for c in _direct_transfers(group, i, depth)):
                continue
            mayhem = mode(ix, name, mint, row['tokenProgram']) if pid == dec.PUMP and not trade else None
            yield dict(proof, **row, program=pid, kind=dec.KINDS[pid], instruction=name, mayhem=mayhem,
                       event='swap' if trade else 'create')


def observe(st, mint, tx, slot, stamp, blockhash, tx_index):
    meta = tx.get('meta') or {}
    if meta.get('err', True) is not None:
        return
    transaction = tx.get('transaction') or {}
    msg = transaction.get('message') or {}
    key_rows = msg.get('accountKeys') or []
    keys = [k.get('pubkey') if isinstance(k, dict) else k for k in key_rows]
    if mint not in keys:
        return
    logs = meta.get('logMessages') or []
    if any(not isinstance(x, str) or x.startswith('Program ') and ' failed:' in x for x in logs):
        return  # A successful wrapper can catch a failed CPI.
    truncated = any(x.startswith('Log truncated') for x in logs)
    sigs = transaction.get('signatures')
    if not isinstance(sigs, list) or not sigs or not isinstance(sigs[0], str):
        raise OriginUnknown('missing transaction signature')
    proof = dict(slot=slot, time=stamp, sig=sigs[0], blockhash=blockhash, tx_index=tx_index)
    signers = {k['pubkey'] for k in key_rows if isinstance(k, dict) and k.get('signer') is True}
    balances = dec.balances(meta.get('postTokenBalances'), keys, mint)
    for group in completed_prefix(msg, meta) if truncated else dec._traces(msg, meta):
        _issuance(st, group, mint, proof)
        for row in _events(group, mint, balances, signers, proof):
            if row['event'] == 'swap' and (st.get('issuance') or {}).get('sig') == row['sig']:
                continue  # Independent callers cannot trade in the middle of issuance.
            table = st.setdefault(row['event'], {})
            prev = table.get(row['vault'])
            if prev is None or _position(row) < _position(prev):
                table[row['vault']] = row
    issue = st.get('issuance')
    if issue and issue['sig'] == proof['sig'] and issue['pump_invoked']:
        issue['public_after_transaction'] = not truncated and open_after_transaction(msg, meta, mint)


def _position(witness):
    return witness['slot'], witness['tx_index']


def _issuance(st, group, mint, proof):
    pump_invoked = any(ix.get('programId') == dec.PUMP for _, ix in group)
    for _, ix in group:
        if ix.get('programId') not in dec.TOKENS:
            continue
        parsed = ix.get('parsed') or {}
        info = parsed.get('info') or {}
        if parsed.get('type') not in ('initializeMint', 'initializeMint2') or info.get('mint') != mint:
            continue
        previous = st.get('issuance')
        if previous and previous['sig'] != proof['sig']:
            st['conflicting_issuance'] = proof
            raise OriginUnknown('multiple mint initializations: cannot establish unique issuance', 'ambiguous_cutoff')
        st['issuance'] = dict(proof, tokenProgram=ix['programId'], pump_invoked=pump_invoked)


def result(st, as_of: int | None = None, *, final: bool = False):
    if st.get('conflicting_issuance'):
        raise OriginUnknown('multiple mint initializations: cannot establish unique issuance', 'ambiguous_cutoff')
    issue = st.get('issuance')
    if not issue:
        return None
    creates = st.get('create', {})
    for c in creates.values():
        if (c['program'] == dec.PUMP and c['sig'] == issue['sig'] and c['amount'] > 0
                and issue.get('public_after_transaction') and c['tokenProgram'] == issue['tokenProgram']):
            return dict(c, proof='immediate_pump_curve_activation', exact_release=True, issuance=issue, activation=c)
    issue_window = snapshot_window(issue['time'], as_of)
    ambiguous = False
    for swap in sorted(st.get('swap', {}).values(), key=_position):
        if (_position(swap) < _position(issue) or swap['time'] < issue['time']
                or swap['tokenProgram'] != issue['tokenProgram']):
            continue
        c = creates.get(swap['vault'])
        if c and not (_position(issue) <= _position(c) <= _position(swap)):
            continue
        if swap['program'] == DLMM and (not c or c['instruction'] not in ('initialize_lb_pair', 'initialize_lb_pair2')):
            continue  # Customized/permissioned pairs allow privileged pre-activation swaps.
        launch = next((r for r in creates.values() if r['sig'] == issue['sig'] and r['program'] == dec.PUMP), None)
        if issue['pump_invoked'] and not launch:
            continue  # Never lose an unresolved Pump/Mayhem branch on a later venue.
        if swap['program'] == dec.PUMP and (not c or c['sig'] != issue['sig']):
            continue
        if snapshot_window(swap['time'], as_of) != issue_window:
            # Both endpoints must prove the same resolution AND exclusive instant.
            ambiguous = True
            continue
        return dict(swap, mayhem=launch['mayhem'] if launch else None, proof='issuance_to_successful_swap_same_cutoff',
                    issuance=issue, activation=swap, venue_creation=c, launch_creation=launch, exact_release=False)
    if final and ambiguous:
        raise OriginUnknown('issuance and verified swap span different measurement windows', 'ambiguous_cutoff')
    return None
