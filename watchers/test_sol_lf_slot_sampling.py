"""Same-slot role sampling must not change final vault order or enroll unsampled roles."""
import unittest
from copy import deepcopy

from watchers.sol_lf import reserve, reserve_discovery as discovery, reserve_history as history
from watchers.sol_lf.transport import ProviderError
from watchers.test_sol_lf_reserve import Job, balance_tx, clmm_tx


class SlotJob(Job):
    def __init__(self):
        super().__init__()
        for sig in ('a', 'other', 'b', 'c'):
            self.add(clmm_tx(sig))
        closing = balance_tx('close', 9, 'cv', 'cp', 53)
        self.add(closing, 'cv')
        self.page = [dict(signature=sig, slot=9, blockTime=7100, transactionIndex=i, err=None)
                     for sig, i in [('b', 2), ('c', 3), ('a', 0)]]
        self.pages['target', 'anchor'] = self.page
        self.block = dict(parentSlot=8, previousBlockhash='h8', blockhash='h9', blockTime=7100,
                          transactions=[{k: v for k, v in tx.items() if k in ('transaction', 'meta')}
                                        for tx in self.txs.values()])
        self.s = dict(boundary={'anchor': 'anchor', 'slot': 10, 'parent': 9, 'parentHash': 'h9', 'parentTime': 7100},
                      mint=self.m, cutoff=7200, targets={}, proofs={}, decimals=6,
                      tokenProgram=closing['meta']['postTokenBalances'][0]['programId'])

    def rpc(self, method, params):
        if method == 'getBlock' and params[1]['transactionDetails'] == 'full':
            self.calls.append((method, params))
            self.count['history'] += 1
            if isinstance(self.block, Exception):
                raise self.block
            return self.block
        return super().rpc(method, params)

    def sample(self):
        return list(discovery.mint_receipts(self, self.s, {}))

    @property
    def methods(self):
        return [method for method, _ in self.calls]


class SlotSamplingTests(unittest.TestCase):
    def test_projection_equals_receipts_and_final_balance_still_needs_last_touch(self):
        j = SlotJob()
        control = SlotJob()
        rows = j.sample()
        self.assertEqual([r['sig'] for r in rows], ['b', 'c', 'a'])
        self.assertEqual(j.methods, ['getSignaturesForAddress', 'getBlock'])
        self.assertEqual(set(j.s['receipts']), {'a', 'b', 'c'})
        for r in rows:
            single = history.receipt(control, control.s, r['sig'], 9)
            self.assertEqual({k: r[k] for k in single}, single)
        for r in rows:
            reserve._ingest(j.s, r, j.m, allow_new=True)
        reserve._measure_one(j, j.s, j.s['targets']['cv'])
        proof = j.s['proofs']['cv']
        self.assertEqual((proof['sig'], proof['txIndex'], proof['raw']), ('close', 4, '53'))
        self.assertEqual(j.methods[-3:], ['getSignaturesForAddress', 'getBlock', 'getTransaction'])

    def test_cap_can_drain_only_exact_cached_receipts(self):
        j = SlotJob()
        j.count['history'] = 22
        self.assertEqual([r['sig'] for r in j.sample()], ['b', 'c', 'a'])
        self.assertEqual(j.count['history'], 24)
        self.assertTrue(j.s['mintScan']['finished'])

    def test_exact_cache_hit_does_not_justify_a_wide_request_for_two_misses(self):
        j = SlotJob()
        history.receipt(j, j.s, 'a', 9)
        j.sample()
        self.assertEqual(j.methods.count('getBlock'), 0)
        self.assertEqual(j.methods.count('getTransaction'), 3)

    def test_noncanonical_or_unavailable_block_falls_back_without_partial_cache(self):
        for defect in ('slot', 'parent', 'hash', 'time', 'order', 'duplicate', 'address', 'err', 'missing',
                       'response_too_large', 'rpc_-32009', 'rpc_-32601'):
            with self.subTest(defect=defect):
                j = SlotJob()
                b = j.block = deepcopy(j.block)
                if defect == 'slot': b['slot'] = 8
                if defect == 'parent': b['parentSlot'] = 9
                if defect == 'hash': b['blockhash'] = 'fork'
                if defect == 'time': b['blockTime'] -= 1
                if defect == 'order': b['transactions'].reverse()
                if defect == 'duplicate': b['transactions'].append(b['transactions'][3])
                if defect == 'address': b['transactions'][0]['transaction']['message']['accountKeys'] = ['elsewhere']
                if defect == 'err': b['transactions'][0]['meta']['err'] = 'failed'
                if defect == 'missing': b['transactions'].pop(0)
                if defect in ('response_too_large', 'rpc_-32009', 'rpc_-32601'):
                    j.block = ProviderError(defect)
                self.assertEqual([r['sig'] for r in j.sample()], ['b', 'c', 'a'])
                self.assertEqual(j.methods, ['getSignaturesForAddress', 'getBlock'] + ['getTransaction'] * 3)

    def test_retry_after_preserves_queue_and_falls_back_on_resume(self):
        j = SlotJob()
        j.block = ProviderError('http_429', retry_after=30)
        with self.assertRaises(ProviderError):
            j.sample()
        self.assertEqual([x[0] for x in j.s['mintScan']['queue']], ['b', 'c', 'a'])
        self.assertNotIn('finished', j.s['mintScan'])
        self.assertEqual([r['sig'] for r in j.sample()], ['b', 'c', 'a'])
        self.assertEqual(j.methods.count('getBlock'), 1)
        self.assertEqual(j.methods.count('getTransaction'), 3)

    def test_known_canonical_order_pins_block_and_later_conflict_refetches_only_exact_receipt(self):
        j = SlotJob()
        order = dict(sig='c', slot=9, txIndex=1, blockhash='h9', blockTime=7100)
        j.s['history'] = {'vault': {'canonical': order}}
        j.sample()
        self.assertEqual(j.methods.count('getTransaction'), 3)
        fresh = SlotJob()
        fresh.sample()
        fresh.s['history'] = {'vault': {'canonical': order}}
        self.assertEqual(history.last(fresh, fresh.s, 'vault'), order)
        self.assertEqual(set(fresh.s['receipts']), {'a', 'b'})
        self.assertEqual(history.receipt(fresh, fresh.s, 'c', 9)['sig'], 'c')
        self.assertEqual(fresh.methods[-1], 'getTransaction')

    def test_failed_or_excluded_entries_never_count_toward_wide_sample(self):
        for field, value, expected in [('err', 'failed', ['c', 'a']), ('confirmationStatus', 'processed', []),
                                       ('slot', 10, ['c', 'a']), ('blockTime', 7200, ['c', 'a'])]:
            with self.subTest(field=field):
                j = SlotJob()
                j.page[0][field] = value
                self.assertEqual([r['sig'] for r in j.sample()], expected)
                self.assertNotIn('getBlock', j.methods)

    def test_unavailable_final_debit_keeps_every_signature_for_next_phase(self):
        j = SlotJob()
        j.count['history'] = 22
        j.block = None
        self.assertEqual(j.sample(), [])
        self.assertEqual(j.count['history'], 24)
        self.assertEqual([r[0] for r in j.s['mintScan']['queue']], ['b', 'c', 'a'])
        j.phase = 'backfill'
        self.assertEqual([r['sig'] for r in j.sample()], ['b', 'c', 'a'])
        self.assertEqual(j.methods, ['getSignaturesForAddress', 'getBlock'] + ['getTransaction'] * 3)

    def test_backfill_does_not_spend_an_extended_debit_on_speculative_blocks(self):
        j = SlotJob()
        j.phase = 'backfill'
        j.count['history'] = 23
        self.assertEqual([r['sig'] for r in j.sample()], ['b', 'c', 'a'])
        self.assertNotIn('getBlock', j.methods)
        self.assertEqual(j.methods.count('getTransaction'), 3)
