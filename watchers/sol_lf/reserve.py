"""Measure actual pool custody plus eligible Mayhem inventory at the exclusive cutoff."""
from __future__ import annotations

from .cutoff import snapshot_window
from .decoder import DECODER_VERSION, PUMP, TOKENS
from .reserve_discovery import LISTINGS, POOL_CAP, collect_leads, mint_receipts, ordered_leads, pool_receipts
from .reserve_history import boundary, last, ordered_receipt, receipt, room
from .transport import ProviderError

T22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'


class ReserveUnknown(ValueError):
    """An invalid evidence contract; retain this mint and let the worker continue."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def _units(raw, decimals):
    if raw is None:
        return None
    if not decimals:
        return str(raw)
    digits = str(raw).zfill(decimals + 1)
    return digits[:-decimals] + '.' + digits[-decimals:]


def _register(s, role):
    vault, pool = role['vault'], role['pool']
    if (role.get('mint') != s['mint'] or role.get('decimals') != s['decimals']
            or role.get('tokenProgram') != s['tokenProgram'] or not role.get('authority')
            or len({pool, vault, s['mint']}) != 3):
        return
    targets = s['targets']
    old = targets.get(vault)
    if old:
        if any(old[k] != role[k] for k in ('pool', 'authority', 'tokenProgram', 'program')):
            s.setdefault('conflicts', {})[vault] = role['sig']
        return
    pools = {v['pool'] for v in targets.values()} | set(s.get('attempted', []))
    if len(pools | {pool}) > POOL_CAP:
        s.setdefault('limited', {})[pool] = vault
        return
    targets[vault] = {k: role.get(k) for k in ('pool', 'vault', 'authority', 'tokenProgram', 'program',
                                                'mint', 'slot', 'sig', 'side', 'event', 'instruction', 'sourceVault')}


def _register_origin_witnesses(s, search, issuance):
    # These observations bind custody, not the balance at cutoff. The hint's
    # search window may extend beyond cutoff or before this mint's issuance.
    for event in ('create', 'swap'):
        for role in search.get(event, {}).values():
            if role['slot'] >= s['boundary']['slot'] or role['time'] >= s['cutoff']:
                continue
            if issuance and (role['slot'], role['tx_index']) < (issuance['slot'], issuance['tx_index']):
                continue
            _register(s, role)


def _ingest(s, tx, address, allow_new):
    """Sampled receipts may establish custody, never by themselves a cutoff amount."""
    if address not in tx['keys'] or type(tx['time']) is not int or tx['time'] >= s['cutoff']:
        return
    for row in tx['rows']:
        if (allow_new or row['pool'] == address or row['pool'] in s.get('leads', {})
                or row['sourceVault'] == address or row['vault'] in s['targets']):
            _register(s, row)
    for src, edges in tx['migrationEdges'].items():
        if src in s['targets'] or src == address or allow_new:
            s.setdefault('migrations', {}).setdefault(src, {})[tx['sig']] = edges


def _resolved(s, pools, source, dst):
    if not dst or dst['vault'] not in pools:
        return False
    target = s['targets'][dst['vault']]
    if (target['pool'], target['program']) != (dst['pool'], dst['program']):
        return False
    if 'retrySourcePool' not in dst:
        return True  # A linked nested create, not a retry.
    if source not in pools or (dst['decimals'], dst['tokenProgram']) != (s['decimals'], s['tokenProgram']):
        return False
    src = s['targets'][source]
    return (src['program'] == PUMP and src['side'] == target['side'] == 'base'
            and src['authority'] == src['pool'] == dst['retrySourcePool'] and target['authority'] == dst['pool'])


def _measure_one(j, s, target, mayhem=False):
    v = target['vault']
    if v in s['proofs']:
        return
    order = last(j, s, v)
    if not order or not target['slot'] <= order['slot'] < s['boundary']['slot']:
        return
    tx = ordered_receipt(j, s, order)
    if not tx or v not in tx['keys'] or tx['time'] != order['blockTime']:
        return
    _ingest(s, tx, v, allow_new=True)
    post, pre = tx['post'].get(v), tx['pre'].get(v)
    custody = (s['decimals'], target['authority'], target['tokenProgram'])
    if post and tuple(post[1:]) == custody:
        raw, method = int(post[0]), 'post_token_balance'
    elif v in tx['zero'] and pre and tuple(pre[1:]) == custody:
        raw, method = 0, 'closed_zero_lamports'
    elif mayhem and v in tx['zero'] and not pre:
        raw, method = 0, 'unallocated_zero_lamports'
    else:
        return
    s['proofs'][v] = dict(**order, vault=v, accountIndex=tx['keys'].index(v), mint=j.m, pool=target.get('pool'),
                          role='mayhem' if mayhem else 'pool', authority=custody[1], tokenProgram=custody[2],
                          program=target.get('program'), decimals=custody[0], raw=str(raw), method=method,
                          roleSig=target['sig'], roleSlot=target['slot'], side=target.get('side'),
                          instruction=target.get('instruction'), excludedSlot=s['boundary']['slot'],
                          decoderVersion=DECODER_VERSION)


def _mode(o, mint):
    mode = o.get('mayhem')
    creation = o.get('launch_creation') or o.get('venue_creation') or o
    if not mode:
        return ('unknown' if creation.get('program') == PUMP else 'not_applicable'), None
    if mode.get('applicable') is False:
        return 'not_applicable', None
    if (creation.get('program') != PUMP or type(mode.get('enabled')) is not bool or mode.get('mint') != mint
            or mode.get('tokenProgram') != T22 or creation.get('tokenProgram') != T22 or not mode.get('authority')
            or not mode.get('vault') or mode['vault'] in (creation.get('vault'), o['vault'])):
        return 'unknown', None
    # The origin decoder verified create_v2, its flag, canonical Token-2022 ATA and PDA authority.
    return ('enabled' if mode['enabled'] else 'disabled'), dict(mode, sig=creation['sig'], slot=creation['slot'],
                                                               program=PUMP, instruction='create_v2')


def _result(s, o, state, mayhem):
    p, targets = s['proofs'], s['targets']
    conflicts = set(s.get('conflicts', {}))
    mv = mayhem['vault'] if mayhem else None
    if mv in targets:
        conflicts.add(mv)
    pending = [] if s.get('boundary') else ['cutoff_boundary']
    pending.extend('custody_conflict:' + v for v in sorted(conflicts))
    pools = [v for v in targets if v in p and v not in conflicts and p[v]['role'] == 'pool']
    pending += ['vault:' + v for v in targets if v not in pools]
    if o['vault'] not in targets:
        pending.append('origin_role_missing')
    mproof = p.get(mv) if mv and mv not in conflicts else None
    physical = int(mproof['raw']) if mproof and mproof['role'] == 'mayhem' else None
    eligible = physical if state == 'enabled' else 0 if state in ('disabled', 'not_applicable') else None
    if state == 'unknown' or (mayhem and physical is None):
        pending.append('mayhem_mode' if state == 'unknown' else 'mayhem_physical')
    listings = s.get('listings', {})
    pending.extend('registry_page:' + name for name in LISTINGS if listings.get(name) != 'read')
    pending.extend('registry_pool:' + pool for pool in ordered_leads(s))
    pending.extend('pool_cap:' + pool for pool in s.get('limited', {}))
    if s.get('redecode'):
        pending.append('role_receipt_upgrade')
    for source, receipts in s.get('migrations', {}).items():
        if any(not _resolved(s, pools, source, edge['destination']) for edges in receipts.values() for edge in edges):
            pending.append('migration_destination_missing:' + source)
    raw = sum(int(p[v]['raw']) for v in pools) if pools else None
    if raw == 0 and pools == [o['vault']] and o.get('kind') in ('pump_curve', 'launchlab', 'dbc'):
        pending.append('origin_only_zero')
    if not s.get('mintScan', {}).get('finished'):
        pending.append('mint_role_sample')
    total = (raw or 0) + (eligible or 0)
    if not total and (raw is None or eligible is None or pending):
        total = None  # An unresolved zero subtree is not a zero LF.
    units = lambda raw: _units(raw, s['decimals'])
    details = {'vault:' + v: reason for v, reason in s.get('errors', {}).items()}
    details.update({'registry_pool:' + pool: lead['scan']['reason'] for pool, lead in s.get('leads', {}).items()
                    if lead.get('scan', {}).get('reason')})
    if s.get('mintScan', {}).get('reason'):
        details['mint_role_sample'] = s['mintScan']['reason']
    return dict(cutoff=s['cutoff'], boundary=s.get('boundary'), proofs=list(p.values()), pending=pending,
                coverage='partial' if total is not None else 'unknown', totalUnits=units(total),
                poolUnits=units(raw), mayhemUnits=units(physical), mayhemEligibleUnits=units(eligible),
                mayhemStatus=state if not mayhem else state + ('_physical_unknown' if physical is None else '_measured'),
                pendingDetails={k: v for k, v in details.items() if k in pending}, decoderVersion=DECODER_VERSION)


def _resume_refs(s):
    # Prior identifiers direct a re-read, never authorize a balance or a role.
    refs = [(r['pool'], r['sig'], r['slot']) for r in s.get('targets', {}).values()]
    for src, receipts in s.get('migrations', {}).items():
        for sig in receipts:
            old = s.get('receipts', {}).get(sig) or {}
            if type(old.get('slot')) is int:
                refs.append((src, sig, old['slot']))
    for pool, lead in s.get('leads', {}).items():
        refs.extend((pool, sig, slot) for sig, slot in lead.get('scan', {}).get('observed', {}).items())
        sig = lead.get('sampleSig')
        old = s.get('receipts', {}).get(sig) or {}
        if sig and type(old.get('slot')) is int:
            refs.append((pool, sig, old['slot']))
    refs.extend((s['mint'], sig, slot) for sig, slot in s.get('mintScan', {}).get('observed', {}).items())
    refs.extend(tuple(ref) for ref in s.get('redecode', []))
    return list(dict.fromkeys(refs))


def _checkpoint(j, o, cutoff):
    s = j.state.get('reserve') or {}
    if s and (s.get('mint'), s.get('cutoff'), s.get('decimals'), s.get('tokenProgram', o['tokenProgram'])) != (
            j.m, cutoff, o['decimals'], o['tokenProgram']):
        raise ReserveUnknown('checkpoint_origin_mismatch')
    if s.get('version') != DECODER_VERSION:
        # Invalidate derived roles, proofs and their cursors, including earlier negative results.
        # The job's independent ledger remains cumulative; raw responses belong to transport.
        refs = _resume_refs(s)
        leads = {p: {k: v for k, v in r.items() if k in ('source', 'side', 'time')}
                 for p, r in s.get('leads', {}).items() if p != j.m}
        attempted = [p for p in s.get('attempted', []) if p != j.m]
        s = dict(mint=j.m, cutoff=cutoff, decimals=o['decimals'], tokenProgram=o.get('tokenProgram'),
                 version=DECODER_VERSION, targets={}, proofs={}, leads=leads, attempted=attempted, redecode=refs)
        j.state['reserve'] = s
    return s


def measure(j, origin: dict) -> dict:
    """Resume historical measurement; published numbers are evidenced subtotals, not coverage."""
    o = origin
    if (not isinstance(o, dict) or o.get('mint') != j.m or not isinstance(o.get('tokenProgram'), str)
            or o['tokenProgram'] not in TOKENS or type(o.get('decimals')) is not int or not 0 <= o['decimals'] <= 255
            or type(o.get('time')) is not int or o['time'] <= 0 or type(o.get('slot')) is not int or o['slot'] < 0
            or not all(isinstance(o.get(k), str) and o[k] for k in ('sig', 'pool', 'vault', 'authority', 'program'))):
        raise ReserveUnknown('invalid_origin_evidence')
    cutoff = j.state.get('cutoff')
    if cutoff is None:
        _, cutoff = snapshot_window(o['time'], j.state.get('cutoffAsOfUTCSeconds'))
    s = _checkpoint(j, o, cutoff)
    for key in ('launch_creation', 'venue_creation'):
        if o.get(key):
            _register(s, o[key])
    _register(s, o)
    mode, mayhem = _mode(o, j.m)
    attempted = set()
    sample_gaps = {}

    def snapshot():
        s['result'] = _result(s, o, mode, mayhem)
        return s['result']

    def attempt_one(target, mayhem=False):
        errors = s.setdefault('errors', {})
        errors.pop(target['vault'], None)
        try:
            _measure_one(j, s, target, mayhem)
        except ProviderError as exc:
            errors[target['vault']] = str(exc)
            if exc.retry_after:
                raise

    def measure_targets():
        # Drain migrations iteratively, including newly enrolled destinations. No recursive retry.
        while (target := next((v for v in s['targets'] if v not in attempted and v not in s['proofs']), None)):
            attempted.add(target)
            attempt_one(s['targets'][target])
            snapshot()

    try:
        if not boundary(j, s):
            return snapshot()
        _register_origin_witnesses(s, j.state.get('origin_search', {}), o.get('issuance'))
        measure_targets()
        if mayhem and mayhem['vault'] not in s['targets']:
            attempt_one(mayhem, mayhem=True)
        for ref in list(s.get('redecode', [])):
            address, sig, slot = ref
            if slot < s['boundary']['slot'] and room(j) and (tx := receipt(j, s, sig, slot)):
                _ingest(s, tx, address, allow_new=address == j.m)
                s['redecode'].remove(ref)
                measure_targets()
        collect_leads(j, s)
        try:
            for tx in mint_receipts(j, s, sample_gaps):
                _ingest(s, tx, j.m, allow_new=True)
                measure_targets()
        except ProviderError as exc:
            s['mintScan']['reason'] = str(exc)
            if exc.retry_after:
                raise
        for pool in ordered_leads(s):
            try:
                for tx in pool_receipts(j, s, pool, sample_gaps):
                    _ingest(s, tx, pool, allow_new=False)
                    measure_targets()
            except ProviderError as exc:
                s['leads'][pool]['scan']['reason'] = str(exc)
                if exc.retry_after:
                    raise
    finally:
        snapshot()  # Even a budget or provider exception retains the latest verified subtotal.
    return s['result']
