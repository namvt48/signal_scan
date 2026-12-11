"""Exact ordering and receipt on the last cumulative RPC; full block is evidence, not discovery."""
import unittest

from watchers.sol_lf import reserve, reserve_history as history
from watchers.test_sol_lf_slot_sampling import SlotJob


class FinalDebitTests(unittest.TestCase):
    def case(self, count=47):
        j = SlotJob()
        j.phase = 'backfill'
        j.count['history'] = count
        target = dict(mint='target', vault='cv', pool='cp', authority='cp', tokenProgram=j.s['tokenProgram'],
                      program='clmm', slot=9, sig='a', instruction='swap_v2', side='input')
        j.s['targets']['cv'] = target
        # History found the latest successful slot, not necessarily its last signature.
        j.s['history'] = {'cv': {'hit': {'signature': 'a', 'slot': 9}}}
        return j, target

    def test_final_debit_proves_last_balance_not_first_signature(self):
        j, target = self.case()
        reserve._measure_one(j, j.s, target)
        proof = j.s['proofs']['cv']
        self.assertEqual((proof['raw'], proof['sig'], proof['txIndex'], proof['blockhash']), ('53', 'close', 4, 'h9'))
        self.assertEqual((j.count['history'], j.methods), (48, ['getBlock']))
        self.assertEqual(set(j.s['receipts']), {'close'})

    def test_cached_history_hit_is_not_necessarily_the_last_receipt(self):
        for cache in ('reserve', 'issuance'):
            with self.subTest(cache=cache):
                j, target = self.case(46)
                early = history.receipt(j, j.s, 'a', 9)
                if cache == 'issuance':
                    j.s['receipts'].clear()
                    j.state['origin_search'] = {'issuanceReceipt': dict(early, mint=j.m, blockhash='h9', txIndex=0)}
                reserve._measure_one(j, j.s, target)
                proof = j.s['proofs']['cv']
                self.assertEqual((proof['sig'], proof['txIndex'], proof['raw']), ('close', 4, '53'))
                self.assertEqual(j.count['history'], 48)
                self.assertEqual(j.calls[-1], ('getBlock', [9, history.FULL]))

    def test_never_infer_last_touch_on_partial_or_wrong_block(self):
        for defect in ('hash', 'missing_hit', 'bad_keys', 'unresolved_lookup', 'missing_receipt'):
            with self.subTest(defect=defect):
                j, target = self.case()
                records = j.block['transactions']
                if defect == 'hash': j.block['blockhash'] = 'other-fork'
                if defect == 'missing_hit': records.pop(0)
                if defect == 'bad_keys': records[1]['transaction']['message']['accountKeys'] = [None]
                if defect == 'unresolved_lookup':
                    records[-1]['transaction']['message']['addressTableLookups'] = [dict(writableIndexes=[0], readonlyIndexes=[])]
                if defect == 'missing_receipt': records[-1]['meta'].pop('postTokenBalances')
                reserve._measure_one(j, j.s, target)
                self.assertFalse(j.s['proofs'])
                self.assertEqual(j.count['history'], 48)

    def test_nonfinal_and_unenrolled_targets_do_not_trigger_full_block(self):
        for count, enrolled in ((46, True), (47, False)):
            with self.subTest(count=count, enrolled=enrolled):
                j, _ = self.case(count)
                if not enrolled: j.s['targets'].clear()
                self.assertEqual(history.last(j, j.s, 'cv')['sig'], 'close')
                self.assertEqual(j.calls[0][1][1]['transactionDetails'], 'accounts')
