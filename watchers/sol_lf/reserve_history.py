"""Bounded finalized evidence. All provider I/O and debits belong to the job."""
from __future__ import annotations

from . import decoder
from .store import _BUDGETS
from .transport_errors import ProviderError

FINAL = {'commitment': 'finalized'}
TX = {**FINAL, 'encoding': 'jsonParsed', 'maxSupportedTransactionVersion': 1}
BLOCK = {**FINAL, 'transactionDetails': 'signatures', 'rewards': False, 'maxSupportedTransactionVersion': 1}
ACCOUNTS = {**TX, 'transactionDetails': 'accounts', 'rewards': False}
FULL = {**TX, 'transactionDetails': 'full', 'rewards': False}
SQD = 'https://portal.sqd.dev/datasets/solana-mainnet/timestamps/{}/block'
WIDTH = 100


def room(j, key='history'):
    return j.count[key] < _BUDGETS[j.phase][key]


def boundary(j, s):
    """The anchor is the first signature in the first excluded finalized block."""
    if s.get('boundary'):
        return s['boundary']
    c = s.setdefault('mapping', {})
    cutoff = s['cutoff']
    hints = getattr(getattr(j, 'transport', None), 'cutoff_slots', None)
    if 'slot' not in c and hints is not None and cutoff in hints:
        c['slot'] = hints[cutoff]  # A starting point only: the normal child/parent checks still run.
    if 'slot' not in c and room(j):
        result = j.get(SQD.format(cutoff))
        slot = result.get('block_number') if isinstance(result, dict) else None
        if type(slot) is int and slot > 0:
            c['slot'] = slot
    for _ in range(12):
        if 'slot' not in c or not room(j):
            break
        slot = c['slot']
        if 'child' not in c:
            b = j.rpc('getBlock', [slot, BLOCK])
            if not (isinstance(b, dict) and type(b.get('blockTime')) is int and isinstance(b.get('signatures'), list)
                    and b['signatures'] and isinstance(b['signatures'][0], str) and b['signatures'][0]
                    and b.get('blockhash') and b.get('previousBlockhash') and type(b.get('parentSlot')) is int
                    and 0 <= b['parentSlot'] < slot):
                break
            c['child'] = dict(slot=slot, time=b['blockTime'], parent=b['parentSlot'], anchor=b['signatures'][0],
                              hash=b['blockhash'], parentHash=b['previousBlockhash'])
        child = c['child']
        if child['time'] >= cutoff:
            parent = child['parent']
            prev = c.get('prev', {})
            if prev.get('slot') == parent and prev['hash'] == child['parentHash']:
                t = prev['time']
            elif room(j):
                t = j.rpc('getBlockTime', [parent])
            else:
                break
            if type(t) is not int:
                break
            if t < cutoff:
                s['boundary'] = {**child, 'parentTime': t, 'cutoff': cutoff}
                if hints is not None:
                    if cutoff not in hints and len(hints) >= 64:
                        del hints[next(iter(hints))]
                    hints[cutoff] = slot
                return s['boundary']
            c['slot'] = parent
        elif room(j):
            nxt = j.rpc('getBlocksWithLimit', [slot + 1, 1, FINAL])
            if not nxt or type(nxt[0]) is not int or nxt[0] <= slot:
                break
            c['prev'], c['slot'] = child, nxt[0]
        else:
            break
        del c['child']
    return None


def account_keys(keys):
    return [key.get('pubkey') if isinstance(key, dict) else key for key in keys]


def signature_page(j, address, before, limit):
    page = j.rpc('getSignaturesForAddress', [address, {**FINAL, 'before': before, 'limit': limit}])
    if not isinstance(page, list) or len(page) > limit:
        return None
    seen = {before}
    prev = None
    for row in page:
        if not isinstance(row, dict):
            return None
        sig, slot = row.get('signature'), row.get('slot')
        if (type(slot) is not int or slot < 0 or not isinstance(sig, str) or not sig or sig in seen
                or 'err' not in row or row.get('confirmationStatus') not in (None, 'finalized')
                or any(row.get(k) is not None and (type(row[k]) is not int or row[k] < 0)
                       for k in ('blockTime', 'transactionIndex'))
                or (prev is not None and prev < slot)):
            return None
        seen.add(sig)
        prev = slot
    return page


def _full_block_keys(tx):
    msg = tx.get('message')
    if not isinstance(msg, dict) or not isinstance(keys := msg.get('accountKeys'), list) or not keys:
        return None
    names = account_keys(keys)
    if not all(isinstance(k, str) and k for k in names):
        return None
    lookups = msg.get('addressTableLookups') or []
    if lookups:
        if not isinstance(lookups, list) or any(not isinstance(t, dict) or
                not all(isinstance(t.get(k), list) for k in ('writableIndexes', 'readonlyIndexes')) for t in lookups):
            return None
        loaded = sum(len(t['writableIndexes']) + len(t['readonlyIndexes']) for t in lookups)
        if loaded != sum(isinstance(k, dict) and k.get('source') == 'lookupTable' for k in keys):
            return None  # Cannot rule out a later vault touch through an unresolved address table.
    return names


def _ordered(j, s, address, hit):
    """Enumerate every successful touch *in ledger order*, not provider signature order."""
    # At the last backfill debit an accounts-only block leaves no room for the
    # final receipt. Only widen an already-enrolled vault's precise order lookup.
    # A signature-index hit identifies the slot, not the last touch inside it.
    full = j.phase == 'backfill' and j.count['history'] == 47 and address in s.get('targets', {})
    block = j.rpc('getBlock', [hit['slot'], FULL if full else ACCOUNTS])
    if not (isinstance(block, dict) and block.get('blockhash') and isinstance(block.get('transactions'), list)
            and type(block.get('blockTime')) is int and block['blockTime'] < s['cutoff']):
        return None
    last, found, n = None, False, 0
    for index, record in enumerate(block['transactions']):
        if not isinstance(record, dict) or not isinstance(record.get('transaction'), dict) or not isinstance(record.get('meta'), dict):
            return None
        tx, meta = record.get('transaction') or {}, record.get('meta') or {}
        keys = _full_block_keys(tx) if full else tx.get('accountKeys')
        if ('err' not in meta or not isinstance(keys, list) or not _primary(record)):
            return None  # Never skip unknown transactions in the last slot.
        if meta['err'] is None and address in (keys if full else account_keys(keys)):
            sig = tx['signatures'][0]
            n += 1
            found |= sig == hit['signature']
            last = dict(sig=sig, slot=hit['slot'], txIndex=index, blockhash=block['blockhash'],
                        blockTime=block['blockTime'], canonicalCandidates=n)
    if found and full:
        projected = _project(s, address, hit['slot'], last['blockTime'], {last['sig']: last['txIndex']}, block)
        if not projected:
            return None
        s.setdefault('receipts', {}).update(projected)
    return last if found else None


def last(j, s, address):
    """Locate newest successful slot, then independently establish its last transaction."""
    b = s['boundary']
    h = s.setdefault('history', {}).setdefault(address, {'before': b['anchor']})
    if 'canonical' in h:
        return _checked_order(s, h['canonical'])
    while 'hit' not in h and room(j):
        page = signature_page(j, address, h['before'], WIDTH)
        if (not page or page[-1]['signature'] in h.get('visited', ())
                or (type(h.get('oldestSlot')) is int and page[0]['slot'] > h['oldestSlot'])):
            return None  # Empty/pruned archive is not a zero.
        hit = next((r for r in page if r['err'] is None and r['slot'] < b['slot']), None)
        if hit:
            h['hit'] = {'signature': hit['signature'], 'slot': hit['slot']}
        else:
            h.setdefault('visited', []).append(page[-1]['signature'])
            h['before'], h['oldestSlot'] = page[-1]['signature'], page[-1]['slot']
    if 'hit' in h and room(j):
        canonical = _ordered(j, s, address, h['hit'])
        if canonical:
            h['canonical'] = canonical
    return _checked_order(s, h['canonical']) if 'canonical' in h else None


def _checked_order(s, order):
    # Full-block role samples never supersede the independent last-vault-touch proof.
    sample = s.get('receipts', {}).get(order['sig'])
    if sample and 'txIndex' in sample and (sample['txIndex'], sample['blockhash'], sample['time']) != (
            order['txIndex'], order['blockhash'], order['blockTime']):
        del s['receipts'][order['sig']]  # Require a separate getTransaction for this canonical signature.
    return order


def cached_receipt(s, sig, slot):
    found = s.get('receipts', {}).get(sig)
    if (found and found.get('roleVersion') == decoder.DECODER_VERSION and found.get('sig') == sig
            and type(found.get('slot')) is int and found['slot'] == slot):
        return found
    return None


def receipt(j, s, sig, slot):
    """Cache derived rows only under the decoder that produced them. Refetch on upgrade."""
    found = cached_receipt(s, sig, slot)
    if found or not room(j):
        return found
    derived = _derive(j.m, sig, slot, j.rpc('getTransaction', [sig, TX]))
    if derived:
        s.setdefault('receipts', {})[sig] = derived
    return derived


def _derive(mint, sig, slot, tx):
    if (not isinstance(tx, dict) or type(tx.get('slot')) is not int or tx['slot'] != slot
            or type(tx.get('blockTime')) is not int or not isinstance(tx.get('meta'), dict)
            or tx['meta'].get('err', True) is not None or _primary(tx) != sig):
        return None
    msg, meta = tx['transaction'].get('message'), tx['meta']
    if (not isinstance(msg, dict) or not isinstance(msg.get('accountKeys'), list)
            or not isinstance(msg.get('instructions'), list) or any(meta.get(k) is not None and not isinstance(meta[k], list)
                                                                   for k in ('logMessages', 'innerInstructions'))):
        return None
    keys = account_keys(msg['accountKeys'])
    if not keys or not all(isinstance(k, str) and k for k in keys) or len(set(keys)) != len(keys):
        return None
    for field in ('preTokenBalances', 'postTokenBalances'):
        rows = meta.get(field)
        if rows is not None and (not isinstance(rows, list) or any(not isinstance(r, dict)
                or type(r.get('accountIndex')) is not int or not 0 <= r['accountIndex'] < len(keys) for r in rows)
                or len({r['accountIndex'] for r in rows}) != len(rows)):
            return None
    post = decoder.balances(meta.get('postTokenBalances'), keys, mint)
    pre = decoder.balances(meta.get('preTokenBalances'), keys, mint)
    zero = []
    if (isinstance(meta.get('postTokenBalances'), list) and isinstance(meta.get('postBalances'), list)
            and len(meta['postBalances']) == len(keys)):
        occupied = {r['accountIndex'] for r in meta['postTokenBalances']}
        zero = [k for i, k in enumerate(keys) if i not in occupied
                and type(meta['postBalances'][i]) is int and meta['postBalances'][i] == 0]
    roles, edges = decoder.receipt_roles(tx, mint, set(keys), post)
    rows = [dict(r, tokenProgram=post[r['vault']][3], sig=sig) for r in roles]
    return dict(roleVersion=decoder.DECODER_VERSION, slot=slot, sig=sig, time=tx.get('blockTime'),
                keys=keys, pre=pre, post=post, zero=zero, rows=rows, migrationEdges=edges)


def remember_issuance(search, mint, slot, block):
    """Retain one decoded Pump issuance from the already-read finalized launch block."""
    issue = search.get('issuance')
    if not issue or not issue.get('pump_invoked') or issue['slot'] != slot:
        return
    index = issue['tx_index']
    if not 0 <= index < len(block['transactions']):
        return
    record = block['transactions'][index]
    stamp = block['blockTime']
    if (block['blockhash'] != issue['blockhash'] or stamp != issue['time']
            or record.get('slot', slot) != slot or record.get('blockTime', stamp) != stamp
            or record.get('transactionIndex', index) != index):
        return
    tx = _derive(mint, issue['sig'], slot, dict(record, slot=slot, blockTime=stamp))
    if tx:
        search['issuanceReceipt'] = dict(tx, mint=mint, txIndex=index, blockhash=block['blockhash'])


def ordered_receipt(j, s, order):
    """A cached launch record is usable only at the exact independently proven last touch."""
    search = j.state.get('origin_search') or {}
    saved = search.get('issuanceReceipt')
    if (saved and saved.get('mint') == j.m and saved.get('roleVersion') == decoder.DECODER_VERSION
            and saved['time'] == order['blockTime']
            and all(saved[k] == order[k] for k in ('slot', 'sig', 'blockhash', 'txIndex'))):
        s.setdefault('receipts', {})[order['sig']] = search.pop('issuanceReceipt')
        return saved
    return receipt(j, s, order['sig'], order['slot'])


def _primary(record):
    body = record.get('transaction') if isinstance(record, dict) else None
    sigs = body.get('signatures') if isinstance(body, dict) else None
    return sigs[0] if isinstance(sigs, list) and sigs and isinstance(sigs[0], str) and sigs[0] else None


def _project(s, address, slot, stamp, wanted, block):
    """Only project requested primary signatures, preserving independently reported positions when present."""
    b = s['boundary']
    if (not isinstance(block, dict) or type(block.get('slot', slot)) is not int or block.get('slot', slot) != slot
            or type(block.get('blockTime')) is not int or block['blockTime'] != stamp
            or type(block.get('parentSlot')) is not int or not 0 <= block['parentSlot'] < slot
            or not all(isinstance(block.get(k), str) and block[k] for k in ('blockhash', 'previousBlockhash'))
            or not isinstance(block.get('transactions'), list)
            or block['blockhash'] == block['previousBlockhash']
            or (b.get('parent') == slot and (b.get('parentHash'), b.get('parentTime')) != (block['blockhash'], stamp))):
        return None
    for checkpoint in s.get('history', {}).values():
        order = checkpoint.get('canonical')
        if order and order['slot'] == slot:
            index = order['txIndex']
            if ((order['blockhash'], order['blockTime']) != (block['blockhash'], stamp)
                    or not 0 <= index < len(block['transactions'])
                    or _primary(block['transactions'][index]) != order['sig']):
                return None
    projected, seen = {}, set()
    for index, record in enumerate(block['transactions']):
        sig = _primary(record)
        if sig is None or sig in seen:
            return None
        seen.add(sig)
        if sig not in wanted:
            continue
        if (wanted[sig] not in (None, index) or type(record.get('transactionIndex', index)) is not int
                or record.get('transactionIndex', index) != index or type(record.get('blockTime', stamp)) is not int
                or record.get('blockTime', stamp) != stamp or type(record.get('slot', slot)) is not int
                or record.get('slot', slot) != slot):
            return None
        tx = _derive(s['mint'], sig, slot, {**record, 'slot': slot, 'blockTime': stamp})
        if not tx or address not in tx['keys']:
            return None
        projected[sig] = dict(tx, blockhash=block['blockhash'], txIndex=index)
    return projected if len(projected) == len(wanted) else None


def sample_block(j, s, address, queue, gaps):
    """Optional shortcut for an already-enqueued role page; never enumerate new candidates from a block."""
    # Backfill RPC can try the archive after the primary. Reserve both possible debits below the
    # ordinary ceiling; the store itself fences even an endpoint fallback at 24 during fast.
    remaining = 24 - j.count['history']
    if (len(queue) < 3 or remaining < (2 if j.phase == 'backfill' else 1)
            or s.get('sampleBlockFailed') or s.get('sampleBlockCalls', 0) >= 3):
        return
    slot = queue[0][1]
    if any(len(row) != 4 or row[1] != slot or type(row[2]) is not int or row[2] != queue[0][2]
           or (row[3] is not None and (type(row[3]) is not int or row[3] < 0)) for row in queue):
        return  # Legacy queued pairs, mixed slots or missing clocks still use exact transactions.
    stamp = queue[0][2]
    if slot >= s['boundary']['slot'] or stamp >= s['cutoff']:
        return
    wanted = {sig: index for sig, _, _, index in queue if (sig, slot) not in gaps and not cached_receipt(s, sig, slot)}
    if len(wanted) < 3:
        return
    # Transport bounds response bytes and debits each endpoint/cache hit. Cap wide probes across resumes;
    # one failure (including a cooldown interruption) disables further speculation for this mint.
    s['sampleBlockCalls'] = s.get('sampleBlockCalls', 0) + 1
    s['sampleBlockFailed'] = 'interrupted'
    try:
        block = j.rpc('getBlock', [slot, FULL])
    except ProviderError as exc:
        s['sampleBlockFailed'] = str(exc)
        if exc.retry_after:
            raise
        return
    projected = _project(s, address, slot, stamp, wanted, block)
    if projected:
        s.setdefault('receipts', {}).update(projected)
        del s['sampleBlockFailed']
    else:
        s['sampleBlockFailed'] = 'unavailable_or_noncanonical'
