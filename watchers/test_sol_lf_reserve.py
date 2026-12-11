"""Offline reserve regressions: synthetic accounts/amounts, no RPC/network or prior job state."""
import unittest
from collections import Counter
from copy import deepcopy
from itertools import product
from hashlib import sha256
from types import SimpleNamespace

from watchers.sol_lf import decoder as d
from watchers.sol_lf import reserve, reserve_discovery, reserve_history

TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
# Instruction bytes retained from a finalized Raydium swap_v2 regression. Both mint/vault pairs
# and same pool-as-authority layout are preserved below; all account identities and amounts are replaced.
CLMM_SWAP = 'ASCsAbe1UnEVjyq46NeZaLeBeQsZDKMgjYfi2YH7izkaAaPt8Dpawx9N'


def encoded(name):
    data = sha256(('global:' + name).encode()).digest()[:8]
    digits = list(d.DIGITS)
    n, chars = int.from_bytes(data, 'big'), ''
    while n:
        n, r = divmod(n, 58)
        chars = digits[r] + chars
    return '1' * (len(data) - len(data.lstrip(b'\0'))) + chars


def ix(program, name, accounts, depth=1):
    return dict(programId=program, accounts=accounts, stackHeight=depth, data=encoded(name))


def transaction(sig, slot, instructions=(), balances=(), inner=(), extra_keys=(), time=7100):
    keys = list(dict.fromkeys([*extra_keys, *(a for i in [*instructions, *inner] for a in [i['programId'], *i['accounts']]),
                              *(row[0] for row in balances)]))
    rows = [dict(accountIndex=keys.index(v), mint=m, owner=owner, programId=program,
                 uiTokenAmount={'amount': str(raw), 'decimals': decimals}) for v, m, owner, raw, decimals, program in balances]
    return dict(slot=slot, blockTime=time, transaction=dict(signatures=[sig], message=dict(accountKeys=keys,
                instructions=list(instructions))), meta=dict(err=None, postTokenBalances=rows, preTokenBalances=[],
                postBalances=[123] * len(keys), innerInstructions=[dict(index=0, instructions=list(inner))] if inner else []))


def origin(**extra):
    return dict(dict(mint='target', vault='curve-vault', pool='curve', authority='curve', tokenProgram=TOKEN,
                     decimals=6, program=d.LAUNCH, kind='launchlab', sig='open', slot=1, time=3,
                     instruction='initialize', side='base'), **extra)


def clmm_tx(sig='role', slot=9):
    a = [f'c{i}' for i in range(16)]
    a[2], a[5], a[6], a[11], a[12] = 'cp', 'cv', 'other-vault', 'target', 'other'
    instruction = {'programId': d.CLMM, 'data': CLMM_SWAP, 'accounts': a}
    return transaction(sig, slot, [instruction], [('cv', 'target', 'cp', 17, 6, TOKEN),
                                                 ('other-vault', 'other', 'cp', 93, 9, reserve.T22)])


def pump_retry(name='migrate'):
    if name == 'migrate_v2':
        a = [f'm{i}' for i in range(27)]
        a[2:6] = ['target', d.WSOL, 'curve', 'curve-vault']
        a[9:11] = [d.SWAP, 'pool']
        a[17], a[19:22], a[26] = 'reserve', [TOKEN, TOKEN, reserve.T22], d.PUMP
    else:
        a = [f'm{i}' for i in range(20)]
        a[2:5] = ['target', 'curve', 'curve-vault']
        a[7:10] = [TOKEN, d.SWAP, 'pool']
        a[14], a[17], a[19] = d.WSOL, 'reserve', reserve.T22
    tx = transaction('retry', 8, [ix(d.PUMP, name, a)],
                     [('curve-vault', 'target', 'curve', 0, 6, TOKEN), ('reserve', 'target', 'pool', 25, 6, TOKEN)])
    tx['meta'].update(preTokenBalances=deepcopy(tx['meta']['postTokenBalances']), logMessages=[
        f'Program {d.PUMP} invoke [1]', 'Program log: Instruction: ' + ('MigrateV2' if name == 'migrate_v2' else 'Migrate'),
        'Program log: Bonding curve already migrated', f'Program {d.PUMP} consumed 12 of 100 compute units',
        f'Program {d.PUMP} success'])
    return tx


class Job:
    """Ledger and canonical block independent from signature-index responses."""

    def __init__(self):
        self.m, self.phase = 'target', 'fast'
        self.count, self.state = Counter(), {}
        self.txs, self.order, self.pages = {}, {}, {}
        self.dex, self.gecko = [], {'data': []}
        self.calls = []

    def add(self, tx, *addresses):
        slot, sig = tx['slot'], tx['transaction']['signatures'][0]
        self.txs[sig] = tx
        self.order.setdefault(slot, []).append(sig)
        for address in addresses:
            self.pages[address, 'anchor'] = [dict(slot=slot, signature=sig, err=None)]

    def rpc(self, method, params):
        self.count['history'] += 1
        self.calls.append((method, params))
        arg = params[0]
        if method == 'getBlock' and params[1]['transactionDetails'] == 'signatures':
            return dict(blockTime=7200, parentSlot=19, signatures=['anchor'], blockhash='boundary', previousBlockhash='p')
        if method == 'getBlockTime':
            return 7199
        if method == 'getSignaturesForAddress':
            return self.pages.get((arg, params[1]['before']), [])
        if method == 'getTransaction':
            return self.txs.get(arg)
        if method == 'getBlock':
            txs = [self.txs[sig] for sig in self.order[arg]]
            return dict(blockTime=txs[0]['blockTime'], blockhash=f'h{arg}', transactions=[dict(meta={'err': tx['meta']['err']},
                        transaction={'signatures': tx['transaction']['signatures'],
                                     'accountKeys': tx['transaction']['message']['accountKeys']}) for tx in txs])
        raise AssertionError(method)

    def get(self, url, page=False):
        if url.startswith('https://portal.sqd.dev/'):
            self.count['history'] += 1
            return {'block_number': 20}
        self.count['discovery'] += 1
        self.count['page'] += int(page)
        if '.datapi.meteora.ag/' in url:
            return {'data': []}
        return self.gecko if 'geckoterminal' in url else self.dex


def balance_tx(sig, slot, vault='curve-vault', owner='curve', raw=9, program=TOKEN):
    return transaction(sig, slot, balances=[(vault, 'target', owner, raw, 6, program)])


class ReserveProofTests(unittest.TestCase):
    def test_same_cutoff_hint_rechecks_both_blocks_and_never_supplies_an_anchor(self):
        transport = SimpleNamespace(cutoff_slots={})
        first = Job()
        first.transport = transport
        self.assertEqual(reserve_history.boundary(first, {'cutoff': 7200})['slot'], 20)
        for cutoff, funds, expected, charged in [(7200, 0, True, 2), (7200, 23, False, 1),
                                                (7199, 23, False, 1)]:
            with self.subTest(cutoff=cutoff, funds=funds):
                other = Job()
                other.m, other.transport = 'second-mint', transport
                other.count['history'] = funds
                proof = reserve_history.boundary(other, {'cutoff': cutoff})
                self.assertEqual(bool(proof), expected)
                self.assertEqual(other.count['history'] - funds, charged)
                if expected:
                    self.assertEqual([m for m, _ in other.calls], ['getBlock', 'getBlockTime'])
                elif cutoff == 7199:
                    self.assertEqual(other.calls, [])  # Distinct cutoff spends its last call on lookup.

    def test_gecko_origin_page_preserves_quote_candidates_and_never_proves_a_reserve(self):
        from watchers.sol_lf.origin import _parse

        for origin_mint, page in [('target', True), ('other', True), ('target', False)]:
            with self.subTest(origin_mint=origin_mint, valid_page=page):
                j = Job()
                st = j.state['origin_search'] = {'leads': []}
                rows = [dict(attributes={'address': pool, 'pool_created_at': stamp},
                             relationships={'quote_token': {'data': {'id': 'solana_' + origin_mint}}})
                        for pool, stamp in [('quote-pool', '1970-01-01T01:00:00Z'),
                                            ('late-pool', '1970-01-02T01:00:00Z')]]
                _parse(st, 'gecko', {'data': rows} if page else {}, origin_mint)
                s = dict(mint=j.m, cutoff=7200)
                seen = []
                get = j.get
                def track(url, page=False):
                    seen.append(url)
                    return get(url, page)
                j.get = track
                reserve_discovery.collect_leads(j, s)
                reuse = origin_mint == j.m and page
                self.assertEqual(reserve_discovery.GECKO.format(j.m) in seen, not reuse)
                self.assertEqual(s['leads'], {'quote-pool': {'time': 3600, 'source': 'gecko', 'side': 'quote'}} if reuse else {})

    def test_native_registry_discovers_omitted_quote_pool_without_trusting_its_balance(self):
        j = Job()
        payload = {'data': [dict(address='historical', token_y={'address': j.m}, created_at=7100,
                                 token_y_amount=999999),
                            dict(address='later', token_x={'address': j.m}, created_at=7200),
                            dict(address='unrelated', token_y={'address': 'other'}, created_at=7100)]}
        j.add(balance_tx('last', 9), 'curve-vault')
        original = j.get
        j.get = lambda url, page=False: payload if 'damm-v2.datapi' in url else original(url, page)
        result = reserve.measure(j, origin())
        self.assertIn('registry_pool:historical', result['pending'])
        self.assertNotIn('registry_pool:later', result['pending'])
        self.assertNotIn('registry_pool:unrelated', result['pending'])
        self.assertEqual(result['totalUnits'], '0.000009')

    def test_damm_deposit_needs_exact_fixed_vault_owner_not_depositor(self):
        accounts = [f'key{i}' for i in range(14)]
        accounts[0], accounts[4], accounts[6] = 'pool', 'reserve', 'target'
        authority = 'HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC'
        tx = transaction('deposit', 9, [ix(d.DAMM_V2, 'add_liquidity', accounts)],
                         [('reserve', 'target', authority, 133616341786, 6, TOKEN)])
        row, = d.discover(tx, 'target')
        self.assertEqual((row['pool'], row['vault'], row['authority'], row['is_origin']),
                         ('pool', 'reserve', authority, False))
        tx['meta']['postTokenBalances'][0]['owner'] = accounts[9]
        self.assertEqual(d.discover(tx, 'target'), [])

    def test_clmm_both_sides_exact_pool_authority_and_program(self):
        tx = clmm_tx()
        for m, expected, side in [('target', 'cv', 'input'), ('other', 'other-vault', 'output')]:
            row, = d.discover(tx, m)
            self.assertEqual((row['pool'], row['vault'], row['side'], row['authority']), ('cp', expected, side, 'cp'))
        for missing in ('owner', 'programId'):
            bad = deepcopy(tx)
            bad['meta']['postTokenBalances'][0].pop(missing)
            self.assertEqual(d.discover(bad, 'target'), [])
        tx['transaction']['message']['instructions'][0]['programId'] = d.CPMM
        self.assertEqual(d.discover(tx, 'target'), [])

    def test_last_successful_order_and_failed_page_then_recreated_balance(self):
        j = Job()
        early = balance_tx('closed', 8)
        early['meta'].update(preTokenBalances=early['meta']['postTokenBalances'], postTokenBalances=[], postBalances=[0])
        j.add(early)
        j.add(balance_tx('recreated', 8, raw=23))
        j.add(transaction('elsewhere', 8, extra_keys=['other-address']))
        j.pages['curve-vault', 'anchor'] = [dict(slot=12, signature='failed', err='failure')]
        j.pages['curve-vault', 'failed'] = [dict(slot=8, signature='closed', err=None)]
        result = reserve.measure(j, origin())
        proof, = result['proofs']
        self.assertEqual((result['poolUnits'], proof['sig'], proof['txIndex'], proof['blockhash'], proof['canonicalCandidates']),
                         ('0.000023', 'recreated', 1, 'h8', 2))
        self.assertTrue(all(params[1]['maxSupportedTransactionVersion'] == 1 for method, params in j.calls
                            if method in ('getBlock', 'getTransaction')))

    def test_unrelated_history_or_changed_custody_cannot_be_a_cutoff_balance(self):
        for tx in (balance_tx('bad', 8, vault='wrong'), balance_tx('bad', 8, owner='wallet'),
                   balance_tx('bad', 8, program=reserve.T22)):
            j = Job()
            j.add(tx, 'curve-vault')
            result = reserve.measure(j, origin())
            self.assertIsNone(result['totalUnits'])
            self.assertIn('vault:curve-vault', result['pending'])

    def test_closed_requires_no_post_state_and_zero_lamports(self):
        for lamports, expected in ((42, None), (0, '0.000000')):
            j = Job()
            tx = balance_tx('close', 8)
            tx['meta'].update(preTokenBalances=tx['meta']['postTokenBalances'], postTokenBalances=[], postBalances=[lamports])
            j.add(tx, 'curve-vault')
            result = reserve.measure(j, origin())
            self.assertEqual(result['poolUnits'], expected)
            self.assertIsNone(result['totalUnits'])  # A closed curve does not identify its receiver.

    def test_positive_dust_keeps_dated_real_candidate_and_resumes_older_role(self):
        j = Job()
        j.add(balance_tx('dust', 8, raw=3), 'curve-vault')
        listed = dict(chainId='solana', pairAddress='cp', pairCreatedAt=5000, baseToken={'address': 'target'})
        j.dex = [listed, dict(listed, pairAddress='target'), dict(listed, pairAddress='late', pairCreatedAt=7200)]
        j.add(transaction('unrecognized', 11, extra_keys=['cp']), 'cp')
        fast = reserve.measure(j, origin())
        self.assertEqual(fast['totalUnits'], '0.000003')
        self.assertIn('registry_pool:cp', fast['pending'])
        self.assertNotIn('registry_pool:target', fast['pending'])
        self.assertNotIn('registry_pool:late', fast['pending'])
        j.phase = 'backfill'
        j.add(clmm_tx('earlier', 9))
        j.pages['cp', 'unrecognized'] = [dict(slot=9, signature='earlier', err=None)]
        j.add(balance_tx('latest', 12, 'cv', 'cp', 125), 'cv')
        result = reserve.measure(j, origin())
        self.assertEqual(result['totalUnits'], '0.000128')
        self.assertEqual(result['coverage'], 'partial')
        self.assertNotIn('registry_pool:cp', result['pending'])
        proof = next(p for p in result['proofs'] if p['vault'] == 'cv')
        self.assertEqual((proof['roleSig'], proof['sig']), ('earlier', 'latest'))

    def test_stale_negative_receipt_is_not_used_at_a_budget_ceiling(self):
        j, s = Job(), {'receipts': {'role': dict(sig='role', slot=9, roleVersion='old', rows=[])}}
        j.count['history'] = 24
        self.assertIsNone(reserve_history.receipt(j, s, 'role', 9))
        j.phase = 'backfill'
        j.add(clmm_tx())
        receipt = reserve_history.receipt(j, s, 'role', 9)
        self.assertEqual(receipt['rows'][0]['vault'], 'cv')
        self.assertEqual(receipt['roleVersion'], d.DECODER_VERSION)

    def test_mint_history_finds_unlisted_launchlab_quote_not_other_authority_accounts(self):
        j = Job()
        j.add(balance_tx('origin-end', 10), 'curve-vault')
        a = ['payer', 'shared', 'config', 'platform', 'new-pool', 'user-a', 'user-b', 'base-vault',
             'quote-vault', 'other-mint', 'target']
        tx = transaction('quote-swap', 12, [ix(d.LAUNCH, 'buy_exact_in', a)],
                         [('quote-vault', 'target', 'shared', 85, 6, TOKEN), ('fee', 'target', 'shared', 950, 6, TOKEN)])
        j.add(tx, 'target', 'quote-vault')
        result = reserve.measure(j, origin())
        self.assertEqual(result['totalUnits'], '0.000094')
        self.assertEqual({(p['vault'], p['side']) for p in result['proofs']}, {('curve-vault', 'base'), ('quote-vault', 'quote')})
        self.assertEqual(result['coverage'], 'partial')

    def test_mayhem_eligibility_distinct_from_physical_and_pool_custody(self):
        for enabled, total in ((True, '0.000039'), (False, '0.000009')):
            j = Job()
            j.add(balance_tx('curve-end', 8, program=reserve.T22), 'curve-vault')
            j.add(balance_tx('inventory-end', 10, 'inventory', 'may-pda', 30, reserve.T22), 'inventory')
            mode = dict(enabled=enabled, vault='inventory', authority='may-pda', tokenProgram=reserve.T22,
                        applicable=True, mint=j.m)
            o = origin(program=d.PUMP, kind='pump_curve', tokenProgram=reserve.T22, mayhem=mode)
            r = reserve.measure(j, o)
            self.assertEqual((r['mayhemUnits'], r['totalUnits']), ('0.000030', total))
            self.assertEqual(r['mayhemEligibleUnits'], '0.000030' if enabled else '0.000000')
        self.assertEqual(reserve._mode(origin(), 'target'), ('not_applicable', None))
        self.assertEqual(reserve._mode(origin(program=d.PUMP), 'target'), ('unknown', None))

    def test_nested_migration_requires_matching_receiver_within_ancestor(self):
        src = [f'm{i}' for i in range(21)]
        src[1:3] = ['target', 'q']
        src[4], src[5], src[8], src[9] = d.CPMM, 'next', 'next-v', 'qv'
        src[16], src[17], src[19], src[20] = 'curve', 'old', 'curve-vault', 'old-qv'
        dst = [f'd{i}' for i in range(12)]
        dst[2:6] = ['cp-auth', 'next', 'q', 'target']
        dst[10:12] = ['qv', 'next-v']
        migrate = ix(d.LAUNCH, 'migrate_to_cpswap', src, 2)
        create = ix(d.CPMM, 'initialize', dst, 3)
        holdings = [('curve-vault', 'target', 'curve', 0, 6, TOKEN), ('next-v', 'target', 'cp-auth', 20, 6, TOKEN)]
        for inner, linked in (([migrate, create], True),
                              ([migrate, ix('wrapper', 'unrelated', [], 2), create], False),
                              ([dict(migrate, accounts=[*src[:8], 'wrong', *src[9:]]), create], False)):
            tx = transaction('migration', 8, [ix('wrapper', 'outer', [])], holdings, inner)
            tx['meta']['logMessages'] = [f'Program {pid} success' for pid in (d.CPMM, d.LAUNCH, 'wrapper')]
            row = next(r for r in d.discover(tx, 'target') if r['vault'] == 'next-v')
            self.assertEqual(row['is_migration'], linked)
            j = Job()
            j.add(tx, 'curve-vault', 'next-v')
            result = reserve.measure(j, origin(pool='old'))
            self.assertEqual('migration_destination_missing:curve-vault' in result['pending'], not linked)
            if linked:
                self.assertEqual(result['totalUnits'], '0.000020')

    def test_real_pump_migration_uses_linked_create_not_a_retry_log(self):
        j, tx = Job(), pump_retry()
        a = [f's{i}' for i in range(11)]
        a[0], a[3], a[4], a[9], a[10] = 'pool', 'target', d.WSOL, 'reserve', 'quote-vault'
        tx = transaction('fund', 8, tx['transaction']['message']['instructions'],
                         [('curve-vault', 'target', 'curve', 0, 6, TOKEN), ('reserve', 'target', 'pool', 25, 6, TOKEN)],
                         [ix(d.SWAP, 'create_pool', a, 2)])
        tx['meta']['logMessages'] = [f'Program {d.PUMP} invoke [1]', f'Program {d.SWAP} invoke [2]',
                                     f'Program {d.SWAP} success', f'Program {d.PUMP} success']
        j.add(tx, 'curve-vault')
        j.add(balance_tx('canonical', 10, 'reserve', 'pool', 40), 'reserve')
        result = reserve.measure(j, origin(program=d.PUMP, kind='pump_curve'))
        self.assertNotIn('migration_destination_missing:curve-vault', result['pending'])
        self.assertEqual(result['poolUnits'], '0.000040')
        dest, = (p for p in result['proofs'] if p['vault'] == 'reserve')
        self.assertEqual((dest['roleSig'], dest['instruction'], dest['sig']), ('fund', 'create_pool', 'canonical'))

    def test_upgrade_replays_previously_negative_mint_observation_with_existing_debits(self):
        j = Job()
        j.count['history'] = 2
        j.state['reserve'] = dict(version='sol-lf-roles-1', mint=j.m, cutoff=7200, decimals=6, tokenProgram=TOKEN,
                                  mintScan={'finished': True, 'observed': {'old-negative': 9}},
                                  receipts={'old-negative': {'slot': 9, 'roleVersion': 'sol-lf-roles-1', 'rows': []}})
        j.add(balance_tx('last-origin', 8), 'curve-vault')
        j.add(clmm_tx('old-negative', 9))  # No listing or new signature-page hint to rediscover it.
        j.add(balance_tx('canonical', 10, 'cv', 'cp', 31), 'cv')
        result = reserve.measure(j, origin())
        self.assertEqual(result['poolUnits'], '0.000040')
        self.assertEqual(j.count['history'], 2 + len(j.calls) + 1)  # SQD boundary lookup is charged too.
        self.assertLessEqual(j.count['history'], 24)

    def test_pump_retry_needs_its_own_trace_and_independent_pumpswap_proof(self):
        cases = ('valid', 'missing_role', 'missing_measurement', 'wrong_pool', 'wrong_side', 'wrong_program',
                 'changed_balance', 'unrelated_mint', 'protected_mint', 'protected_account',
                 'absent_inner_metadata', 'spoofed_log', 'separate_unresolved', 'other_discriminator_log')
        for name, case in product(('migrate', 'migrate_v2'), cases):
            with self.subTest(name=name, case=case):
                j, tx = Job(), pump_retry(name)
                meta, msg = tx['meta'], tx['transaction']['message']
                if case == 'other_discriminator_log':
                    meta['logMessages'][1] = 'Program log: Instruction: ' + ('Migrate' if name == 'migrate_v2' else 'MigrateV2')
                if case == 'changed_balance':
                    meta['preTokenBalances'][1]['uiTokenAmount']['amount'] = '24'
                if case in ('unrelated_mint', 'protected_mint', 'protected_account'):
                    a = msg['instructions'][0]['accounts']
                    if case == 'protected_account':
                        idx = msg['accountKeys'].index(a[0])
                    else:
                        idx = len(msg['accountKeys'])
                        msg['accountKeys'].append('unrelated-token-account')
                    mint = (a[3] if name == 'migrate_v2' else d.WSOL) if case == 'protected_mint' else 'third-mint'
                    row = dict(deepcopy(meta['postTokenBalances'][1]), accountIndex=idx, mint=mint)
                    meta['preTokenBalances'].append(deepcopy(row))
                    row['uiTokenAmount']['amount'] = '999'
                    meta['postTokenBalances'].append(row)
                if case == 'absent_inner_metadata':
                    meta['innerInstructions'] = None
                if case == 'spoofed_log':
                    meta['logMessages'][1:1] = ['Program wrapper invoke [2]']
                    meta['logMessages'].insert(4, 'Program wrapper success')
                if case == 'separate_unresolved':
                    msg['instructions'].append(deepcopy(msg['instructions'][0]))
                    meta['logMessages'] += [f'Program {d.PUMP} invoke [1]', f'Program {d.PUMP} success']
                j.add(tx, 'curve-vault')
                role = origin(pool='other-pool' if case == 'wrong_pool' else 'pool', vault='reserve',
                              authority='pool', side='quote' if case == 'wrong_side' else 'base',
                              program=d.CLMM if case == 'wrong_program' else d.SWAP, slot=9, time=7100, sig='swap')
                if case != 'missing_role':
                    j.state['origin_search'] = {'swap': {'reserve': role}}
                if case != 'missing_measurement':
                    j.add(balance_tx('canonical', 10, 'reserve', 'pool', 33), 'reserve')
                result = reserve.measure(j, origin(program=d.PUMP, kind='pump_curve'))
                valid = case in ('valid', 'unrelated_mint')
                self.assertEqual('migration_destination_missing:curve-vault' in result['pending'], not valid)
                if valid:
                    self.assertEqual(result['poolUnits'], '0.000033')
                    self.assertEqual({p['sig'] for p in result['proofs']}, {'retry', 'canonical'})

    def test_retry_with_later_swap_needs_reconciled_transfer_to_same_vault(self):
        for case in ('valid', 'wrong_delta', 'unrelated_pool', 'unrelated_transfer', 'source_changed'):
            with self.subTest(case=case):
                retry = pump_retry('migrate_v2')
                first = retry['transaction']['message']['instructions'][0]
                swap = ix(d.SWAP, 'buy', ['other' if case == 'unrelated_pool' else 'pool', 'u', 'g', 'target',
                                         d.WSOL, 'user-base', 'user-quote', 'reserve', 'other-reserve'])
                tx = transaction('retry', 8, [first, swap], [('curve-vault', 'target', 'curve', 0, 6, TOKEN),
                                                             ('reserve', 'target', 'pool', 21, 6, TOKEN)])
                meta = tx['meta']; meta['preTokenBalances'] = deepcopy(meta['postTokenBalances'])
                meta['preTokenBalances'][0]['uiTokenAmount']['amount'] = '1' if case == 'source_changed' else '0'
                meta['preTokenBalances'][1]['uiTokenAmount']['amount'] = '25'
                info = dict(mint='target', source='user-base' if case == 'unrelated_transfer' else 'reserve',
                            destination='user-base', tokenAmount={'amount': '3' if case == 'wrong_delta' else '4', 'decimals': 6})
                meta['innerInstructions'] = [dict(index=1, instructions=[dict(programId=TOKEN, stackHeight=2,
                            parsed={'type': 'transferChecked', 'info': info})])]
                meta['logMessages'] = retry['meta']['logMessages'] + [f'Program {d.SWAP} invoke [1]', f'Program {d.SWAP} success']
                j = Job(); j.add(tx, 'curve-vault'); j.add(balance_tx('later', 9, 'reserve', 'pool', 17), 'reserve')
                result = reserve.measure(j, origin(program=d.PUMP, kind='pump_curve'))
                self.assertEqual('migration_destination_missing:curve-vault' in result['pending'], case != 'valid')
                if case == 'valid':
                    self.assertEqual(result['poolUnits'], '0.000017')

    def test_listed_routed_role_uses_its_own_canonical_last_touch(self):
        for listed in (True, False):
            with self.subTest(listed=listed):
                j = Job()
                j.add(balance_tx('dust', 8), 'curve-vault')
                j.dex = [dict(chainId='solana', pairAddress=p, pairCreatedAt=10, baseToken={'address': 'target'})
                         for p in (('bp', 'cp') if listed else ('bp',))]
                routed = clmm_tx()
                routed['transaction']['message']['accountKeys'].append('bp')
                j.add(routed, 'bp')
                j.add(balance_tx('canonical', 11, 'cv', 'cp', 33), 'cv')
                result = reserve.measure(j, origin())
                self.assertEqual(result['poolUnits'], '0.000042' if listed else '0.000009')
                self.assertIn('registry_pool:bp', result['pending'])

    def test_dlmm_liquidity_and_fee_roles_require_exact_reserve_and_authority(self):
        from watchers.sol_lf.origin_roles import DLMM

        for name, pi, xi, yi in [('remove_liquidity_by_range2', 1, 5, 6), ('claim_fee2', 0, 3, 4)]:
            with self.subTest(name=name):
                a = [f'a{i}' for i in range(15)]
                a[pi], a[xi], a[yi], a[7], a[8] = 'pair', 'rx', 'ry', 'x', 'y'
                tx = transaction('role', 10, [ix(DLMM, name, a)], [('rx', 'x', 'pair', 11, 6, TOKEN),
                                 ('ry', 'y', 'pair', 21, 9, TOKEN), ('wallet', 'x', 'pair', 99, 6, TOKEN)])
                for mint, vault in [('x', 'rx'), ('y', 'ry')]:
                    row, = d.discover(tx, mint)
                    self.assertEqual((row['vault'], row['pool'], row['instruction']), (vault, 'pair', name))
                tx['meta']['postTokenBalances'][0]['owner'] = 'other-authority'
                self.assertEqual(d.discover(tx, 'x'), [])

    def test_unknown_origin_is_persistable_worker_reason(self):
        with self.assertRaises(reserve.ReserveUnknown) as err:
            reserve.measure(Job(), origin(mint='different'))
        self.assertEqual(err.exception.reason, 'invalid_origin_evidence')

    def test_separate_backfill_can_find_pool_after_origin_used_all_fast_history(self):
        j = Job()
        j.count.update(history=24, discovery=6, page=5)
        j.phase = 'backfill'
        j.add(balance_tx('dust', 4, raw=3), 'curve-vault')
        j.dex = [dict(chainId='solana', pairAddress='cp', pairCreatedAt=5000, quoteToken={'address': 'target'})]
        j.add(clmm_tx(), 'cp', 'cv')
        r = reserve.measure(j, origin())
        self.assertEqual(r['totalUnits'], '0.000020')
        self.assertLessEqual(j.count['history'], 48)
        self.assertNotIn('registry_pool:cp', r['pending'])

    def test_mint_sample_failed_or_unbound_page_remains_pending(self):
        for row, why in [(dict(signature='bad', slot=9, err='failure'), 'no_successful_precutoff_signature'),
                         (dict(signature='bad', slot=9, err=None), 'address_or_time_mismatch')]:
            j = Job()
            j.add(transaction('bad', 9, extra_keys=['not-mint']))
            j.pages['target', 'anchor'] = [row]
            result = reserve.measure(j, origin())
            self.assertIn('mint_role_sample', result['pending'])
            self.assertEqual(j.state['reserve']['mintScan']['reason'], why)
            self.assertEqual(j.state['reserve']['mintScan']['before'], 'bad')

    def test_secondary_origin_witness_uses_cutoff_balance_and_lifetime_bounds(self):
        j = Job()
        o = origin(issuance={'slot': 1, 'tx_index': 2})
        role = origin(pool='cp', vault='cv', authority='cp', program=d.CLMM,
                      sig='custody', slot=6, tx_index=0, time=6500, amount=999_999)
        j.state['origin_search'] = {'swap': {
            'cv': role,
            'old': dict(role, vault='old', slot=1, tx_index=1),
            'later': dict(role, vault='later', slot=20),
            'next-hour': dict(role, vault='next-hour', time=7200),
        }, 'create': {'cv': dict(role, sig='create-cp', slot=5)}}
        j.add(balance_tx('origin-end', 8), 'curve-vault')
        j.add(balance_tx('end', 11, vault='cv', owner='cp', raw=41), 'cv')
        result = reserve.measure(j, o)
        self.assertEqual(result['poolUnits'], '0.000050')
        self.assertEqual({p['vault'] for p in result['proofs']}, {'curve-vault', 'cv'})
        self.assertEqual(set(j.state['reserve']['targets']), {'curve-vault', 'cv'})
        proof, = (p for p in result['proofs'] if p['vault'] == 'cv')
        self.assertEqual((proof['roleSig'], proof['sig'], proof['raw']), ('create-cp', 'end', '41'))

    def test_known_unmeasured_and_capped_origin_vaults_remain_pending(self):
        j = Job()
        j.add(balance_tx('origin-end', 8), 'curve-vault')
        roles = {f'v{i}': origin(pool=f'p{i}', vault=f'v{i}', slot=3, time=5000)
                 for i in range(10)}
        j.state['origin_search'] = {'create': roles}
        result = reserve.measure(j, origin())
        self.assertEqual(result['poolUnits'], '0.000009')
        self.assertEqual({p for p in result['pending'] if p.startswith(('vault:', 'pool_cap:'))},
                         {*(f'vault:v{i}' for i in range(9)), 'pool_cap:p9'})

    def test_cross_venue_swap_keeps_original_curve_and_mayhem_creation_signature(self):
        j = Job()
        mode = dict(enabled=True, vault='inventory', authority='may-pda', tokenProgram=reserve.T22,
                    applicable=True, mint=j.m)
        create = origin(program=d.PUMP, kind='pump_curve', tokenProgram=reserve.T22, mayhem=mode,
                        instruction='create_v2')
        swap = origin(program=d.CLMM, kind='clmm', pool='other-pool', vault='other-vault', authority='other-pool',
                      tokenProgram=reserve.T22, sig='later-swap', slot=4, launch_creation=create, mayhem=mode)
        j.add(balance_tx('curve-end', 8, program=reserve.T22), 'curve-vault')
        j.add(balance_tx('other-end', 9, 'other-vault', 'other-pool', 13, reserve.T22), 'other-vault')
        j.add(balance_tx('inventory-end', 10, 'inventory', 'may-pda', 30, reserve.T22), 'inventory')
        result = reserve.measure(j, swap)
        mproof, = (r for r in result['proofs'] if r['role'] == 'mayhem')
        self.assertEqual((result['poolUnits'], result['totalUnits'], mproof['roleSig']), ('0.000022', '0.000052', 'open'))
