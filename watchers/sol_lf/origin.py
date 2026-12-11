"""Bounded acquisition of launch evidence. All provider reads go through the job ledger."""
from datetime import datetime
from urllib.parse import quote

from .origin_pump import ABC, OriginUnknown
from .origin_proof import observe, result
from .reserve_history import remember_issuance, room
from .transport_errors import ProviderError

FINAL = {'commitment': 'finalized'}
FMT = {**FINAL, 'encoding': 'jsonParsed', 'maxSupportedTransactionVersion': 1}
TS = 'https://portal.sqd.dev/datasets/solana-mainnet/timestamps/{}/block'
HISTORY_PAGE_LIMIT = 1000


def _stamp(value):
    if isinstance(value, str) and not value.isdecimal():
        try:
            dt = datetime.fromisoformat(value.replace('Z', '+00:00'))
            return int(dt.timestamp()) if dt.tzinfo else None
        except (ValueError, OverflowError):
            return None
    if type(value) is int or isinstance(value, str) and len(value) <= 16 and value.isascii() and value.isdecimal():
        t = int(value)
        return t // 1000 if t >= 10**12 else t if t > 0 else None
    return None


def _lead(st, source, time, pool=None, sig=None, *, side=None):
    t = _stamp(time)
    if t and (pool is None or isinstance(pool, str)):
        item = {'source': source, 'time': t, 'pool': pool}
        if side is not None:
            item['side'] = side
        if isinstance(sig, str) and 84 <= len(sig) <= 88 and all(c in ABC for c in sig):
            item['sig'] = sig
        if item not in st['leads']:
            st['leads'].append(item)


def _parse(st, source, data, m):
    if source == 'pump' and isinstance(data, dict) and data.get('mint') == m:
        _lead(st, source, data.get('created_timestamp'), data.get('bonding_curve'), data.get('creation_tx'))
    elif source == 'jupiter' and isinstance(data, list):
        for x in data[:100]:
            if isinstance(x, dict) and x.get('id') == m and isinstance(p := x.get('firstPool'), dict):
                _lead(st, source, p.get('createdAt'), p.get('id'))
    elif source == 'gecko' and isinstance(data, dict) and isinstance(data.get('data'), list):
        before = len(st['leads'])
        for x in data['data'][:100]:
            if not isinstance(x, dict):
                continue
            rel = x.get('relationships') or {}
            if not isinstance(rel, dict):
                continue
            for side in ('base', 'quote'):
                relation = rel.get(side + '_token')
                item = relation.get('data') if isinstance(relation, dict) else None
                attrs = x.get('attributes')
                if isinstance(item, dict) and item.get('id') == 'solana_' + m and isinstance(attrs, dict):
                    _lead(st, source, attrs.get('pool_created_at'), attrs.get('address'), side=side)
                    break
        if any(st['leads'][i].get('pool') for i in range(before, len(st['leads']))):
            st['geckoPage1Mint'] = m  # A successful, nonempty page with base/quote roles retained.
    elif source == 'raydium' and isinstance(data, dict):
        rows = data.get('data') or []
        if isinstance(rows, dict):
            rows = rows.get('rows', [rows])
        if not isinstance(rows, list):
            return
        for r in rows[:100]:
            if isinstance(r, dict) and r.get('mint') == m:
                _lead(st, source, r.get('createAt') or r.get('createTime') or r.get('createdAt'), r.get('poolId'))


def _optional(get, url, errors, **options):
    try:
        return True, get(url, **options)
    except RuntimeError:  # Budget/lease exceptions are not provider misses.
        raise
    except Exception as exc:
        if getattr(exc, 'status', None) in (404, 410):
            return True, None
        errors.append(exc)  # Do not mark the source visited or advance its cursor.
        return False, None


def _hints(j, st, errors):
    m = quote(j.m, safe='')
    # Query Jupiter and Gecko before Pump (frontend-api-v3.pump.fun/coins returns 404).
    sources = [('jupiter', f'https://api.jup.ag/tokens/v2/search?query={m}', True),
               ('gecko', f'https://api.geckoterminal.com/api/v2/networks/solana/tokens/{m}/pools?page=1', True),
               ('raydium', f'https://launch-mint-v1.raydium.io/get/by/mints?ids={m}', True),
               ('pump', f'https://frontend-api-v3.pump.fun/coins/{m}', False)]
    for source, url, page in sources:
        if not room(j, 'discovery') or not room(j):
            return
        if source in st['sources'] or (page and not room(j, 'page')):
            continue
        obtained, data = _optional(j.get, url, errors, page=page)
        if not obtained:
            continue
        before = len(st['leads'])
        _parse(st, source, data, j.m)
        match = len(st['leads']) > before
        st['sources'][source] = 'hint' if match else 'no matching timestamp'
        if match:
            return


class _BlockUnavailable(OriginUnknown):
    """A missing block in a speculative index window is not a mint-history miss."""


def _block(j, st, slot):
    if slot in st['blocks']:
        return
    b = j.rpc('getBlock', [slot, {**FMT, 'transactionDetails': 'full', 'rewards': False}])
    if (not isinstance(b, dict) or type(b.get('blockTime')) is not int or b['blockTime'] <= 0
            or not isinstance(b.get('blockhash'), str) or not b['blockhash']
            or not isinstance(b.get('transactions'), list)):
        raise _BlockUnavailable(f'finalized parsed block unavailable: {slot}')
    for index, tx in enumerate(b['transactions']):
        if not isinstance(tx, dict):
            raise _BlockUnavailable(f'invalid finalized receipt in slot {slot}')
        observe(st, j.m, tx, slot, b['blockTime'], b['blockhash'], index)
    # Record coverage only after every target transaction was examined.
    remember_issuance(st, j.m, slot, b)
    if b['transactions']:
        first = (b['transactions'][0].get('transaction') or {}).get('signatures')
        if isinstance(first, list) and first and isinstance(first[0], str) and first[0]:
            st.setdefault('block_first', {})[str(slot)] = first[0]
    st['blocks'].append(slot)
    return b['transactions']


def _proven_origin(j, st, *, final=False):
    return result(st, j.state.get('cutoffAsOfUTCSeconds'), final=final)


def _anchor(j, st, hint, errors):
    anchor = st.setdefault('anchors', {}).setdefault(str(hint['time']), {})
    if hint.get('sig') and 'tx_slot' not in anchor:
        tx = j.rpc('getTransaction', [hint['sig'], FMT])
        if (isinstance(tx, dict) and type(tx.get('slot')) is int and tx['slot'] >= 0
                and ((tx.get('transaction') or {}).get('signatures') or [None])[0] == hint['sig']):
            anchor['tx_slot'] = tx['slot']
    if 'tx_slot' in anchor:
        _block(j, st, anchor['tx_slot'])
        if _proven_origin(j, st):
            return
    if 'slot' not in anchor:
        _, b = _optional(j.get, TS.format(hint['time']), errors)
        if not isinstance(b, dict) or type(b.get('block_number')) is not int or b['block_number'] < 0:
            return  # Untrusted timestamp lead; fall back to mint history.
        anchor['slot'] = b['block_number']
    slot = anchor['slot']
    if 'slots' not in anchor:
        lo, hi = max(slot - 2, 0), slot + 2
        slots = j.rpc('getBlocks', [lo, hi, FINAL])
        if not slots or not isinstance(slots, list) or not all(type(s) is int and lo <= s <= hi for s in slots):
            return
        anchor['slots'] = sorted(set(slots), key=lambda s: (abs(s - slot), -s))
    max_anchor_blocks = 3 if j.phase == 'fast' else 5
    for candidate in anchor['slots']:
        if len(st['blocks']) >= max_anchor_blocks:
            break
        rows = _block(j, st, candidate)
        if rows and candidate > st.get('anchor_tail_slot', -1):
            sigs = (rows[-1].get('transaction') or {}).get('signatures') or []
            if sigs:
                st.update(anchor_tail_slot=candidate, anchor_before=sigs[0])
        if _proven_origin(j, st):
            return


def _page(j, h, block_first):
    before = h.get('before', h['starting_before'])
    query = {**FINAL, 'limit': HISTORY_PAGE_LIMIT, **({'before': before} if before else {})}
    rows = j.rpc('getSignaturesForAddress', [j.m, query])
    if not isinstance(rows, list) or len(rows) > HISTORY_PAGE_LIMIT or any(
            not isinstance(r, dict) or type(r.get('slot')) is not int or r['slot'] < 0
            or not isinstance(r.get('signature'), str) or not r['signature'] or 'err' not in r for r in rows):
        raise OriginUnknown('invalid mint history page')
    next_before = rows[-1]['signature'] if rows else None
    if rows and (next_before == before or next_before in h.get('cursors', ())):
        raise OriginUnknown('mint history cursor did not advance')
    if len(rows) == HISTORY_PAGE_LIMIT:
        # Only skip the rest of the page's last slot, never a gap between sampled windows.
        first = block_first.get(str(rows[-1]['slot']))
        if first and first != before and first not in h.get('cursors', ()):
            next_before = first
    slots = list(dict.fromkeys(r['slot'] for r in reversed(rows) if r['err'] is None))
    # On a short page, inspect its successful slots oldest first. Then its
    # adjacent newer page (issuance may be on one page and a swap on the next).
    # A short, even failed-only, page is NOT proof we reached the mint birth.
    pending = list(dict.fromkeys(slots + h.get('adjacent', []))) if len(rows) < HISTORY_PAGE_LIMIT else []
    if slots:
        h['adjacent'] = slots
    h.update(pending=pending, next_before=next_before)
    h.setdefault('coverage', []).append({'newest': rows[0]['slot'] if rows else None,
                                         'oldest': rows[-1]['slot'] if rows else None, 'rows': len(rows)})


def _history(j, st):
    h = st.setdefault('history', {'starting_before': st.get('anchor_before')})
    if j.phase != 'fast' and h.get('empty') and h['starting_before']:
        st['anchored_history'] = h
        h = st['history'] = {'starting_before': None}
    for _ in range(2 if j.phase == 'fast' else 4):
        if 'pending' not in h:
            _page(j, h, st.get('block_first', {}))
        while h['pending']:
            slot = h['pending'][0]
            _block(j, st, slot)
            h['pending'].pop(0)
            if _proven_origin(j, st):
                return
        del h['pending']
        cursor = h.pop('next_before')
        if cursor is None:
            h['empty'] = True  # An archive gap; may retry this cursor on resume.
            return
        h['empty'] = False
        h['before'] = cursor
        h.setdefault('cursors', []).append(cursor)


def discover(j) -> dict:
    """Return a finalized launch or same-cutoff interval; never infer release from a listing.

    For an inexact release, issuance and activation bound an interval in which
    every possible release implies the same pinned resolution and cutoff.
    """
    st = j.state.setdefault('origin_search', {'sources': {}, 'leads': [], 'blocks': []})
    if found := _proven_origin(j, st):
        return found
    if st.get('history', {}).get('pending'):
        _history(j, st)  # Resume a partially inspected page before any new listing reads.
        if found := _proven_origin(j, st):
            return found
    errors = []
    if not st['leads'] or j.phase != 'fast':
        _hints(j, st, errors)
    by_time = {h['time']: h for h in reversed(st['leads'])}
    for stamp in sorted(by_time)[:1 if j.phase == 'fast' else 2]:
        try:
            _anchor(j, st, by_time[stamp], errors)
        except _BlockUnavailable as exc:
            errors.append(exc)
        except ProviderError as exc:
            if not exc.is_slot_unavailable:
                raise
            errors.append(exc)
            break  # A missing hinted slot is not evidence against the mint's own history.
        if found := _proven_origin(j, st):
            return found
    _history(j, st)
    if found := _proven_origin(j, st, final=True):
        return found
    if errors:
        raise max(errors, key=lambda exc: getattr(exc, 'retry_after', 0) or 0)
    raise OriginUnknown('no verified public activation in inspected finalized history')
