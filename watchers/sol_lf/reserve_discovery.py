"""Dated pool hints, independent of current TVL, and bounded retrospective role samples."""
from __future__ import annotations

from datetime import datetime
from urllib.parse import quote

from .reserve_history import BLOCK, WIDTH, cached_receipt, receipt, room, sample_block, signature_page
from .transport import ProviderError

GECKO = 'https://api.geckoterminal.com/api/v2/networks/solana/tokens/{}/pools?page=1'
DEX = 'https://api.dexscreener.com/token-pairs/v1/solana/{}'
LISTINGS = {
    'gecko': GECKO, 'dex': DEX,
    'damm': 'https://damm-v2.datapi.meteora.ag/pools?query={}&page=1&page_size=100&sort_by=pool_created_at%3Aasc',
    'dlmm': 'https://dlmm.datapi.meteora.ag/pools?query={}&page=1&page_size=100&sort_by=pool_created_at%3Aasc',
}
POOL_CAP = 10
MINT_SAMPLE = 3


def _stamp(value):
    if isinstance(value, str):
        try:
            stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
            return int(stamp.timestamp()) if stamp.tzinfo else None
        except (ValueError, OverflowError):
            return None
    return value // 1000 if type(value) is int and value >= 10**12 else value


def _lead(s, pool, stamp, source, side):
    if (not isinstance(pool, str) or not pool or pool == s['mint'] or type(stamp) is not int
            or not 0 < stamp < s['cutoff']):
        return
    leads = s.setdefault('leads', {})
    if pool not in leads or (side in ('base', 'quote') and leads[pool].get('side') not in ('base', 'quote')):
        leads[pool] = {**leads.get(pool, {}), 'time': stamp, 'source': source, 'side': side}
    if source in ('damm', 'dlmm'):
        # Keep the native clock hint even when Gecko or Dex already listed this pair.
        leads[pool]['listedAt'] = stamp


def _obj(value):
    return value if isinstance(value, dict) else {}


def _parse(s, source, data):
    m = s['mint']
    rows = data if source == 'dex' else _obj(data).get('data')
    if not isinstance(rows, list):
        return False
    for row in rows[:WIDTH]:
        if not isinstance(row, dict):
            continue
        if source == 'dex' and row.get('chainId') != 'solana':
            continue
        if source in ('damm', 'dlmm'):
            for field, side in (('token_x', 'base'), ('token_y', 'quote')):
                if _obj(row.get(field)).get('address') == m:
                    _lead(s, row.get('address'), _stamp(row.get('created_at')), source, side)
            continue
        for side in ('base', 'quote'):
            if source == 'dex':
                if _obj(row.get(side + 'Token')).get('address') == m:
                    _lead(s, row.get('pairAddress'), _stamp(row.get('pairCreatedAt')), source, side)
            else:
                attr, rel = _obj(row.get('attributes')), _obj(row.get('relationships'))
                if _obj(_obj(rel.get(side + '_token')).get('data')).get('id') == 'solana_' + m:
                    _lead(s, attr.get('address'), _stamp(attr.get('pool_created_at')), source, side)
    return True


def collect_leads(j, s):
    """Read at most one bounded page per source. Listings never establish historical custody."""
    origin_search = j.state.get('origin_search') or {}
    page_mint = origin_search.get('geckoPage1Mint')
    for item in origin_search.get('leads', []):
        if item.get('source') == 'gecko' and page_mint is not None and page_mint != j.m:
            continue
        _lead(s, item.get('pool'), item.get('time'), item.get('source'), item.get('side'))
    s.setdefault('leads', {}).pop(j.m, None)
    fetched = s.setdefault('listings', {})
    if page_mint == s['mint'] == j.m:
        fetched['gecko'] = 'read'  # Same page already charged; leads above still need historical proof.
    for source, template in LISTINGS.items():
        if fetched.get(source) == 'read' or not room(j, 'page') or not room(j, 'discovery'):
            continue
        try:
            data = j.get(template.format(quote(j.m, safe='')), page=True)
        except ProviderError as exc:
            fetched[source] = str(exc)
            if exc.retry_after:
                raise
            continue  # A missing optional registry must not block on-chain roles.
        fetched[source] = 'read' if _parse(s, source, data) else 'invalid_response'


def _witnessed_leads(s, leads, receipts):
    """Rank, never register: retained successful finalized receipts have mint-filtered post balances."""
    witnessed = set()
    boundary = s.get('boundary')
    if not boundary:
        return witnessed
    decimals = s.get('decimals')
    for tx in receipts.values():
        if tx['slot'] >= boundary['slot'] or type(tx.get('time')) is not int or tx['time'] >= s['cutoff']:
            continue
        for vault, (raw, scale, pool, program) in tx['post'].items():
            if (pool in leads and pool not in witnessed and raw > 0 and program == s['tokenProgram']
                    and (decimals is None or scale == decimals) and vault != pool and vault != s['mint']
                    and pool in tx['keys']):
                witnessed.add(pool)
    return witnessed


def ordered_leads(s):
    known = {t['pool'] for t in s['targets'].values()}
    leads = s.get('leads', {})
    queues = {'quote': [], 'base': [], None: []}
    for pool, lead in leads.items():
        if pool not in known or lead.get('scan', {}).get('queue'):
            side = lead.get('side')
            queues[side if side in queues else None].append(pool)
    count, tail = -1, None
    while any(queues.values()):
        for queue in queues.values():
            if not queue:
                continue
            receipts = s.get('receipts', {})
            newest = next(reversed(receipts.values()), None)
            # A consumer can append (or invalidate and re-fetch) a receipt between yields.
            if len(receipts) != count or newest is not tail:
                witnessed = _witnessed_leads(s, leads, receipts)
                for remaining in queues.values():
                    remaining.sort(key=lambda p: (p not in witnessed, leads[p]['time'], p), reverse=True)
                count, tail = len(receipts), newest
            yield queue.pop()


def _sample_receipt(j, s, key, gaps):
    if key not in gaps:
        try:
            tx = receipt(j, s, *key)
        except ProviderError as exc:
            if not exc.is_slot_unavailable:
                raise
            gaps[key] = str(exc)
        else:
            if tx is not None:
                return tx
            gaps[key] = 'history_gap'
    return None


def _sample(j, s, address, scan, limit, gaps):
    """Persist page before receipt requests; never skip an unexamined hit on resume."""
    queue = scan.get('queue')
    if scan.get('finished') or (not room(j) and (not queue or not cached_receipt(s, *queue[0][:2]))):
        return
    scan.pop('reason', None)
    if not scan.get('queue'):
        before = scan.get('before', s['boundary']['anchor'])
        page = signature_page(j, address, before, limit)
        if not page or page[-1]['signature'] in scan.get('visited', ()):
            scan['reason'] = 'history_gap'
            return
        scan.setdefault('visited', []).append(page[-1]['signature'])
        scan['matched'] = False
        scan['invalid'] = False
        scan['queue'] = [[r['signature'], r['slot'], r.get('blockTime'), r.get('transactionIndex')] for r in page
                         if r['err'] is None and r['slot'] < s['boundary']['slot']]
        scan['before'] = page[-1]['signature']
        if not scan['queue']:
            scan['reason'] = 'no_successful_precutoff_signature'
    queue = scan['queue']
    sample_block(j, s, address, queue, gaps)
    # One pass per page. Rotate missing entries behind untouched ones; if a debit
    # or provider error interrupts a request, its entry is still at the head.
    for _ in range(len(queue)):
        sig, slot, *witness = queue[0]
        key = (sig, slot)
        if not room(j) and not cached_receipt(s, sig, slot):
            break
        tx = _sample_receipt(j, s, key, gaps)
        if tx is None:
            scan['reason'] = gaps[key]
            queue.append(queue.pop(0))
            continue
        queue.pop(0)
        scan.setdefault('observed', {})[sig] = slot
        if (address in tx['keys'] and type(tx['time']) is int and tx['time'] < s['cutoff']
                and (not witness or witness[0] is None or tx['time'] == witness[0])
                and (not witness or witness[1] is None or 'txIndex' not in tx or tx['txIndex'] == witness[1])):
            if any(address == s['mint'] or r['pool'] == address for r in tx['rows']):
                scan['matched'] = True
            else:
                scan.setdefault('reason', 'unsupported_program_or_instruction')
            yield tx
        else:
            scan.setdefault('reason', 'address_or_time_mismatch')
            scan['invalid'] = True


def mint_receipts(j, s, gaps):
    """Look for pools *using* this mint (including LaunchLab quote) absent from current listings."""
    scan = s.setdefault('mintScan', {})
    for _ in range(2 if j.phase == 'backfill' else 1):
        if scan.get('finished') or (not room(j) and not scan.get('queue')):
            break
        for tx in _sample(j, s, j.m, scan, MINT_SAMPLE, gaps):
            if not scan['queue'] and scan.get('matched') and not scan.get('invalid'):
                # Vault measurement can exhaust its budget or hit a cooldown during this yield.
                scan['finished'] = True  # This bounded role page, not a census of all vaults.
            yield tx
        if scan.get('reason') == 'history_gap' or scan.get('queue'):
            break


def _listing_anchor(j, s, born, window):
    """Interpolate from finalized observations; only the returned block is a cursor."""
    origin, end = j.state.get('origin') or {}, s['boundary']
    start = origin.get('time')
    if type(start) is not int or not start <= born < s['cutoff'] or not start < end['time']:
        return None
    if born + 4 >= end['time']:
        return end['anchor']
    points = {start: origin['slot'], end['time']: end['slot']}
    for tx in s.get('receipts', {}).values():
        if type(tx.get('time')) is int and start <= tx['time'] < end['time']:
            points.setdefault(tx['time'], tx['slot'])
    target = born + 4
    for stamp, slot in window.get('probes', []):
        points[stamp] = slot
    times = sorted(points, key=lambda stamp: abs(stamp - target))
    a, b = times[:2]
    slot = points[a] + round((target - a) * (points[b] - points[a]) / (b - a))
    if not origin['slot'] <= slot < end['slot'] or any(slot == p[1] for p in window.get('probes', [])):
        return None
    try:
        block = j.rpc('getBlock', [slot, BLOCK])
    except ProviderError as exc:
        if not exc.is_slot_unavailable:
            raise
        return None
    stamp, sigs = _obj(block).get('blockTime'), _obj(block).get('signatures')
    if type(stamp) is not int or not isinstance(sigs, list) or not sigs or not isinstance(sigs[0], str) or not sigs[0]:
        return None
    window.setdefault('probes', []).append([stamp, slot])
    return sigs[0] if born < stamp <= born + 30 else None


def _listing_receipts(j, s, pool, lead, scan, gaps):
    """One creation-window page, at most three oldest successful receipt candidates."""
    w = scan.setdefault('listingWindow', {})
    born = lead['listedAt']
    while 'anchor' not in w and room(j):
        count = len(w.get('probes', []))
        if anchor := _listing_anchor(j, s, born, w):
            w['anchor'] = anchor
        elif len(w.get('probes', [])) == count or count >= 1:
            w['done'] = True
            return
    if 'queue' not in w and room(j):
        page = signature_page(j, pool, w['anchor'], WIDTH)
        w['queue'] = [[r['signature'], r['slot'], r['blockTime']] for r in reversed(page or [])
                      if r['err'] is None and r['slot'] < s['boundary']['slot'] and type(r.get('blockTime')) is int
                      and abs(r['blockTime'] - born) <= 30 and r['blockTime'] < s['cutoff']][:3]
    for _ in range(len(w.get('queue', ()))):
        if not room(j):
            return
        sig, slot, stamp = w['queue'][0]
        tx = _sample_receipt(j, s, (sig, slot), gaps)
        if tx is None:
            scan['reason'] = gaps[sig, slot]
            w['queue'].append(w['queue'].pop(0))
            continue
        w['queue'].pop(0)
        scan.setdefault('observed', {})[sig] = slot
        if tx['time'] == stamp and pool in tx['keys'] and any(r['pool'] == pool for r in tx['rows']):
            w['done'] = scan['matched'] = True
            scan.pop('reason', None)
            yield tx  # Only binds a role; canonical last-vault-touch measurement is still mandatory.
            return
    if w.get('queue') == []:
        w['done'] = True


def pool_receipts(j, s, pool, gaps):
    """Use older receipts for roles only. Continue bounded failed-only pages on backfill."""
    lead = s['leads'][pool]
    scan = lead.setdefault('scan', {})
    known = {t['pool'] for t in s['targets'].values()}
    attempted = s.setdefault('attempted', [])
    if pool not in attempted:
        if not room(j) or len(known | set(attempted) | {pool}) > POOL_CAP:
            return
        attempted.append(pool)
    if (pool not in known and 'listedAt' in lead and not scan.get('queue')
            and not scan.get('listingWindow', {}).get('done')):
        yield from _listing_receipts(j, s, pool, lead, scan, gaps)
        if scan.get('matched') or not scan.get('listingWindow', {}).get('done'):
            return
    # No pagination during fast beyond a single short sample.
    pages = 3 if j.phase == 'backfill' else 1
    for _ in range(pages):
        if not room(j) and not scan.get('queue'):
            break
        yield from _sample(j, s, pool, scan, 3, gaps)
        if pool in known or scan.get('matched') or scan.get('reason') == 'history_gap' or scan.get('queue'):
            break
