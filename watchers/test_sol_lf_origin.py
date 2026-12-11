"""Offline mint-only discovery. Registry times are intentionally unrelated to release."""
import json
import unittest
from collections import Counter
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from watchers.sol_lf.origin import OriginUnknown, discover
from watchers.sol_lf.settings import Settings
from watchers.sol_lf.store import BudgetExceeded, LeaseLost, Store
from watchers.sol_lf.transport import Job as LedgerJob, ProviderError, Transport

MINT = '4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw'  # bytes 1..32; independent PDA fixture
CURVE = 'HycbmCe1QKCrobbdjZf7NGicxYPV6NRCQZYwGJv8u54d'
CURVE_ATA = '8p8nkwPZA7tmqWLokiCizeMirHN1XBiPmhJJDco1fcEw'
MAY_AUTH = 'BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s'
MAY_STATE = 'H6gaHAwntSG5hQf58JruKkmgnzeU3toSnX7Ps8wYqBRD'
MAY_ATA = '3WmgLVYazLHKjGA2PprNezzgyEKxEpNtYbGtycFGy77h'
PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'
MAY = 'MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e'
ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
T22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
SPL = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
CPMM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'


def encode(data):
    digits = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
    n, out = int.from_bytes(data, 'big'), ''
    while n:
        n, r = divmod(n, 58)
        out = digits[r] + out
    return '1' * (len(data) - len(data.lstrip(b'\0'))) + out


def issuance(program):
    return {'programId': program, 'stackHeight': 2, 'parsed': {'type': 'initializeMint2', 'info': {'mint': MINT}}}


def receipt(sig, outer, inner=(), balance=None, token=SPL):
    keys = list(dict.fromkeys([MINT, *(key for ix in (outer, *inner)
                                       for key in [ix['programId'], *ix.get('accounts', [])])]))
    balances = []
    if balance:
        owner, vault = balance
        balances = [dict(mint=MINT, owner=owner, accountIndex=keys.index(vault), programId=token,
                         uiTokenAmount={'amount': '9876543210123456789', 'decimals': 6})]
    logs = [f"Program {outer['programId']} invoke [1]", f"Program {outer['programId']} success"]
    return {'transaction': {'signatures': [sig], 'message': {'instructions': [outer], 'accountKeys': keys}},
            'meta': {'err': None, 'logMessages': logs, 'postTokenBalances': balances,
                     'innerInstructions': [{'index': 0, 'instructions': list(inner)}]}}


def pump(flag=1, bad_role=False):
    args = b''.join(len(s).to_bytes(4, 'little') + s for s in ('têst'.encode(), b'S', b'ipfs://x'))
    data = encode(sha256(b'global:create_v2').digest()[:8] + args + bytes(32) + bytes([flag, 0]))
    accounts = [MINT, 'mint_auth', CURVE, CURVE_ATA, 'global', 'payer', '1' * 32, T22, ATA, MAY,
                'params', MAY_AUTH, MAY_STATE, CURVE_ATA if bad_role else MAY_ATA, 'event_auth', PUMP]
    outer = dict(programId=PUMP, accounts=accounts, data=data)
    return receipt('create', outer, [issuance(T22)], (CURVE, CURVE_ATA), T22)


def swap(program=CPMM, amount='1', depth=2):
    accounts = ['payer', 'pool_auth', 'config', 'pool', 'in', 'out', 'vault-in', 'vault-out', SPL, SPL, MINT, 'other']
    outer = dict(programId=program, accounts=accounts, data='E73fXHPWvSQzftQ7PsdSSZGBWS9ioxeUP')
    child = dict(programId=SPL, stackHeight=depth, parsed={'type': 'transferChecked', 'info': {
        'mint': MINT, 'source': 'in', 'destination': 'vault-in', 'tokenAmount': {'amount': amount}}})
    return receipt('swap', outer, [child], ('pool_auth', 'vault-in'))


def block(stamp, *txs):
    return {'blockTime': stamp, 'blockhash': f'hash-{stamp}', 'transactions': list(txs)}


def row(sig, slot, err=None):
    return dict(signature=sig, slot=slot, err=err)


class Temporary(Exception):
    status = 429
    retry_after = 20


class Job:
    m = MINT
    phase = 'fast'

    def __init__(self, blocks=None, pages=None):
        self.state = {}
        self.count = Counter()
        self.block_reads = []
        self.blocks, self.pages = blocks or {}, pages or {}
        self.cursors, self.http = [], []
        self.pump_hint = None

    def rpc(self, method, params):
        arg, options = params
        if options['commitment'] != 'finalized':
            raise AssertionError('non-final receipt')
        if method == 'getBlock' and options['maxSupportedTransactionVersion'] == 1:
            self.block_reads.append(arg)
            value = self.blocks[arg]
        elif method == 'getSignaturesForAddress' and arg == MINT and options['limit'] <= 1000:
            self.cursors.append(options.get('before'))
            value = self.pages.get(options.get('before'), [])
        else:
            raise AssertionError((method, params))
        if isinstance(value, Exception):
            raise value
        return value

    def get(self, url, page=False):
        self.http.append(url)
        if 'pump.fun' in url and isinstance(self.pump_hint, Exception):
            raise self.pump_hint
        if 'pump.fun' in url:
            return self.pump_hint
        return None


class OriginTests(unittest.TestCase):
    def test_create_v2_post_transaction_activation_and_mode(self):
        for flag in (0, 1):
            with self.subTest(enabled=flag):
                j = Job({25: block(7200, pump(flag))}, {None: [row('create', 25)]})
                actual = discover(j)
                self.assertEqual((actual['time'], actual['exact_release'], actual['blockhash'], actual['tx_index']),
                                 (7200, True, 'hash-7200', 0))
                self.assertEqual((actual['authority'], actual['vault'], actual['tokenProgram']), (CURVE, CURVE_ATA, T22))
                self.assertEqual(actual['amount'], 9876543210123456789)
                self.assertEqual((actual['mayhem']['enabled'], actual['mayhem']['authority'], actual['mayhem']['vault']),
                                 (bool(flag), MAY_AUTH, MAY_ATA))

    def test_atomic_buy_requires_real_reserves_after_last_trade(self):
        import struct

        for remaining in (0, 137):
            with self.subTest(remaining=remaining):
                launch = pump()
                buy = dict(programId=PUMP, accounts=['global', 'fees', MINT, CURVE, CURVE_ATA],
                           data=encode(sha256(b'global:buy').digest()[:8] + bytes(16)))
                event = (bytes.fromhex('e445a52e51cb9a1d') + sha256(b'event:TradeEvent').digest()[:8]
                         + bytes(range(1, 33)) + struct.pack('<QQ?', 100, 50, True) + bytes(32)
                         + struct.pack('<qQQQQ', 7200, 11, 22, 33, remaining))
                launch['transaction']['message']['instructions'].append(buy)
                launch['meta']['innerInstructions'].append({'index': 1, 'instructions': [
                    dict(programId=PUMP, stackHeight=2, accounts=['event-authority'], data=encode(event))]})
                j = Job({25: block(7200, launch)}, {None: [row('create', 25)]})
                if remaining:
                    self.assertTrue(discover(j)['issuance']['public_after_transaction'])
                else:
                    with self.assertRaises(OriginUnknown):
                        discover(j)  # Physical curve tokens include inventory reserved for migration.

    def test_cpi_swap_and_misdated_registry(self):
        trade = swap(depth=3)
        outer = trade['transaction']['message']['instructions'][0]
        trade['transaction']['message']['instructions'] = [dict(programId='router', accounts=[MINT])]
        trade['meta']['innerInstructions'][0]['instructions'].insert(0, dict(outer, stackHeight=2))
        j = Job({10: block(7192, receipt('mint', issuance(SPL))), 11: block(7199, trade)},
                {None: [row('swap', 11), row('mint', 10)]})
        j.pump_hint = {'mint': MINT, 'created_timestamp': 1800000000000, 'bonding_curve': 'wrong'}
        actual = discover(j)
        self.assertEqual((actual['time'], actual['pool'], actual['program']), (7199, 'pool', CPMM))

    def test_pump_invalid_mode_or_alias_rejected(self):
        for bad in (pump(2), pump(bad_role=True)):
            with self.subTest(bad=bad['transaction']['signatures']):
                j = Job({25: block(7200, bad)}, {None: [row('create', 25)]})
                with self.assertRaises(OriginUnknown) as e:
                    discover(j)
                self.assertEqual(e.exception.reason, 'unsupported_program')

    def test_verified_bracket_and_rejected_witnesses(self):
        issue = receipt('issued', issuance(SPL))
        for end, trade, expected in [(7199, swap(), 'bracket'), (7201, swap(), 'ambiguous_cutoff'),
                                      (7199, swap(program='other_dex'), 'history_gap'),
                                      (7199, swap(amount='0'), 'history_gap'), (7199, swap(depth=3), 'history_gap')]:
            with self.subTest(end=end, reason=expected):
                j = Job({10: block(7192, issue), 11: block(end, trade)}, {None: [row('swap', 11), row('issued', 10)]})
                if expected == 'bracket':
                    r = discover(j)
                    self.assertEqual((r['issuance']['time'], r['time'], r['exact_release'], r['mayhem']),
                                     (7192, 7199, False, None))
                else:
                    with self.assertRaises(OriginUnknown) as e:
                        discover(j)
                    self.assertEqual(e.exception.reason, expected)

    def test_age_aware_bracket_requires_one_resolution_and_one_cutoff(self):
        issue = receipt('issued', issuance(SPL))
        week = 7 * 86400
        # WDYT's actual issuance and first proven swap are hours apart on the same UTC day.
        wdyt_issue, wdyt_swap = 1790944515, 1790968938
        for start, end, as_of, accepted in (
            (wdyt_issue, wdyt_swap, wdyt_swap + week + 1, True),
            (wdyt_issue, wdyt_swap, wdyt_swap + 1, False),
            (86399, 86400, 86400 + week + 1, False),  # Midnight belongs to the new day.
            (80000, 80001, 80001 + week, False),  # Day/hour cutoffs both 86400, but different resolutions.
        ):
            with self.subTest(start=start, end=end, as_of=as_of):
                j = Job({10: block(start, issue), 11: block(end, swap())},
                        {None: [row('swap', 11), row('issued', 10)]})
                j.state.update(cutoffPolicy='age_aware_v1', cutoffAsOfUTCSeconds=as_of)
                j.pump_hint = Temporary()  # An optional listing outage must not hide a proven ambiguous bracket.
                if accepted:
                    launch = discover(j)
                    self.assertEqual((launch['issuance']['time'], launch['time'], launch['exact_release']),
                                     (start, end, False))
                else:
                    with self.assertRaises(OriginUnknown) as exc:
                        discover(j)
                    self.assertEqual(exc.exception.reason, 'ambiguous_cutoff')

    def test_full_page_skips_only_its_scanned_tail_slot_and_keeps_the_gap(self):
        from watchers.sol_lf.origin import HISTORY_PAGE_LIMIT, _block

        dense = [row(f'new-{n}', 90) for n in reversed(range(1, HISTORY_PAGE_LIMIT + 1))]
        page = [row('create', 60)]
        old = receipt('old-first', {'programId': SPL})
        newest = [receipt('new-first', {'programId': SPL}),
                  *(receipt(r['signature'], {'programId': SPL}) for r in reversed(dense))]
        for cached_tail in (True, False):
            with self.subTest(cached_tail=cached_tail):
                cursor = 'new-first' if cached_tail else dense[-1]['signature']
                j = Job({30: block(300, old), 60: block(600, pump()), 90: block(900, *newest)},
                        {None: dense, cursor: page})
                st = {'sources': {}, 'blocks': [], 'leads': []}
                _block(j, st, 30)
                if cached_tail:
                    _block(j, st, 90)
                j.state['origin_search'] = json.loads(json.dumps(st))
                self.assertEqual(discover(j)['issuance']['slot'], 60)
                self.assertEqual(j.cursors, [None, cursor])

    def test_paginate_failed_history_and_resume_interrupted_block(self):
        from watchers.sol_lf.origin import HISTORY_PAGE_LIMIT

        bad = [row(f'fail-{i}', 40, {'InstructionError': [0, 'Custom']}) for i in range(HISTORY_PAGE_LIMIT)]
        last_sig = f'fail-{HISTORY_PAGE_LIMIT - 1}'
        j = Job({25: Temporary()}, {None: bad, last_sig: [row('create', 25)]})
        with self.assertRaises(Temporary):
            discover(j)
        saved = json.dumps(j.state)
        restarted = Job({25: block(9000, pump())})
        restarted.state = json.loads(saved)
        restarted.phase = 'backfill'
        self.assertEqual(discover(restarted)['issuance']['slot'], 25)
        self.assertEqual(j.cursors, [None, last_sig])
        self.assertEqual(restarted.cursors, [])

    def test_hint_outage_falls_back_without_poisoning_provider(self):
        j = Job()
        j.pump_hint = Temporary()
        with self.assertRaises(Temporary):
            discover(j)
        self.assertNotIn('pump', j.state['origin_search']['sources'])
        self.assertEqual(j.cursors, [None])
        j.pages[None] = [row('create', 25)]
        j.blocks[25] = block(9000, pump())
        self.assertEqual(discover(j)['vault'], CURVE_ATA)

    def test_registry_caps_leave_history_available_but_global_cap_stops_dispatch(self):
        for kinds, spent, registry_calls in ((['discovery'], 18, 0), (['discovery', 'page'], 15, 1),
                                             (['history'], 96, 0)):
            with self.subTest(kinds=kinds), TemporaryDirectory() as tmp, closing(Store(tmp + '/job.db')) as store:
                store.admit(MINT)
                store.finish(store.claim(1, MINT), 'backfill', 'history_gap', 2)
                lease = store.claim(2, MINT)
                for _ in range(spent):
                    store.charge(lease, kinds, 'GET', 'prior-request')
                net = Transport(Settings(Path(tmp) / 'source.db', Path(tmp) / 'job.db', ('https://rpc.invalid',)))
                job = LedgerJob(net, store, lease)
                with patch.object(net, 'fetch', side_effect=[b'null'] * registry_calls + [
                    json.dumps({'result': [row('create', 25)]}).encode(),
                    json.dumps({'result': block(7200, pump())}).encode(),
                ]) as fetch:
                    if kinds == ['history']:
                        with self.assertRaises(BudgetExceeded):
                            discover(job)
                        fetch.assert_not_called()
                        self.assertEqual(store.show(MINT)['counts'], {'history': spent})
                    else:
                        self.assertEqual(discover(job)['issuance']['slot'], 25)
                        self.assertEqual(store.show(MINT)['counts'],
                                         {**dict.fromkeys(kinds, spent), 'discovery': spent + registry_calls, 'history': 2})
                        self.assertNotIn('jupiter', job.state['origin_search']['sources'])

    def hinted_job(self, error):
        j = Job({40: error, 25: block(7200, pump())}, {None: [row('create', 25)]})
        j.state['origin_search'] = {'sources': {}, 'leads': [{'time': 9000}], 'blocks': [],
                                    'anchors': {'9000': {'slot': 40, 'slots': [40]}}}
        return j

    def test_missing_hinted_slot_falls_back_to_verified_mint_history(self):
        j = self.hinted_job(ProviderError('rpc_-32009'))
        self.assertEqual(discover(j)['issuance']['slot'], 25)
        self.assertEqual(j.block_reads, [40, 25])
        self.assertEqual(j.state['origin_search']['blocks'], [25])

    def test_hint_fallback_does_not_suppress_provider_or_admission_errors(self):
        for error in (ProviderError('http_429', 90, 429), ProviderError('provider_cooldown', 30),
                      ProviderError('rpc_-32009', 90), ProviderError('rpc_-32009', status=429),
                      ProviderError('rpc_-32015'), BudgetExceeded('budget_exhausted'), LeaseLost('lease_lost')):
            with self.subTest(error=str(error)):
                j = self.hinted_job(error)
                with self.assertRaises(type(error)) as raised:
                    discover(j)
                self.assertIs(raised.exception, error)
                self.assertEqual(j.cursors, [])

    def test_missing_authoritative_slot_remains_pending(self):
        error = ProviderError('rpc_-32009')
        j = Job({25: error}, {None: [row('create', 25)]})
        with self.assertRaises(ProviderError) as raised:
            discover(j)
        self.assertIs(raised.exception, error)
        self.assertEqual(j.state['origin_search']['history']['pending'], [25])

    def test_missing_hint_does_not_mask_error_at_authoritative_cursor(self):
        j = self.hinted_job(ProviderError('rpc_-32009'))
        error = ProviderError('provider_cooldown', 60)
        j.pages = {None: [row('failed', 80, 'failed')], 'failed': error}
        with self.assertRaises(ProviderError) as raised:
            discover(j)
        self.assertIs(raised.exception, error)
        j.pages['failed'] = [row('create', 25)]
        self.assertEqual(discover(j)['issuance']['slot'], 25)
        self.assertEqual(j.cursors, [None, 'failed', 'failed'])

    def test_repeated_cursor_is_gap_not_proof(self):
        failed = [row('repeated', 8, 'failed')]
        j = Job(pages={None: failed, 'repeated': failed})
        with self.assertRaisesRegex(OriginUnknown, 'cursor did not advance'):
            discover(j)

    def test_hints_prioritize_jupiter_and_skip_pump_on_match(self):
        j = Job({25: block(7200, pump())}, {None: [row('create', 25)]})
        orig_get = j.get

        def fake_get(url, page=False):
            j.http.append(url)
            if 'api.jup.ag' in url:
                return [{'id': MINT, 'firstPool': {'id': CURVE, 'createdAt': 7200}}]
            return orig_get(url, page=page)

        j.get = fake_get
        orig_rpc = j.rpc

        def fake_rpc(method, params):
            if method == 'getBlocks':
                lo, hi, _ = params
                self.assertEqual((lo, hi), (23, 27))
                return [23, 24, 25, 26, 27]
            return orig_rpc(method, params)

        j.rpc = fake_rpc
        j.blocks = {s: block(7200, receipt(f'noop-{s}', {'programId': SPL})) for s in (23, 24, 26, 27)}
        j.blocks[25] = block(7200, pump())
        orig_get_sqd = j.get

        def fake_get_with_sqd(url, page=False):
            if 'portal.sqd.dev' in url:
                j.http.append(url)
                return {'block_number': 25}
            return orig_get_sqd(url, page=page)

        j.get = fake_get_with_sqd
        self.assertEqual(discover(j)['issuance']['slot'], 25)
        self.assertFalse(any('pump.fun' in u for u in j.http))
        self.assertEqual(j.block_reads, [25])


if __name__ == '__main__':
    unittest.main()
