"""The issuance receipt can save a debit, but cannot establish the last vault touch."""
import json
import unittest

from watchers import test_sol_lf_origin as launch
from watchers import test_sol_lf_reserve as ledger
from watchers.sol_lf import origin, reserve


class IssuanceReuseTests(unittest.TestCase):
    def setup_job(self):
        created = launch.pump(0)
        keys = created['transaction']['message']['accountKeys']
        created['meta']['postBalances'] = [0 if k == launch.MAY_ATA else 1 for k in keys]
        job = launch.Job({8: launch.block(7100, created)}, {None: [launch.row('create', 8)]})
        venue = origin.discover(job)
        j = ledger.Job()
        j.m = launch.MINT
        j.state = json.loads(json.dumps(job.state))  # Simulate reserve acquisition after restart.
        j.add(dict(created, slot=8, blockTime=7100), launch.MAY_ATA)
        s = {'mint': j.m, 'cutoff': 7200, 'boundary': {'slot': 20, 'anchor': 'anchor'},
             'decimals': 6, 'targets': {}, 'proofs': {}, 'tokenProgram': launch.T22}
        _, target = reserve._mode(venue, j.m)
        return j, s, target

    def run_with_block(self, j, s, target, blockhash='hash-7100'):
        original = j.rpc

        def rpc(method, params):
            result = original(method, params)
            if method == 'getTransaction' and params[0] == 'create':
                return None  # The transaction endpoint is pruned; the block endpoint is not.
            if method == 'getBlock':
                result['blockhash'] = blockhash
            return result

        j.rpc = rpc
        reserve._measure_one(j, s, target, mayhem=True)
        return [method for method, _ in j.calls]

    def test_pruned_transaction_still_proves_physical_zero_after_independent_order(self):
        j, s, target = self.setup_job()
        calls = self.run_with_block(j, s, target)
        proof = s['proofs'][launch.MAY_ATA]
        self.assertEqual((proof['raw'], proof['sig'], proof['method']), ('0', 'create', 'unallocated_zero_lamports'))
        self.assertEqual(calls, ['getSignaturesForAddress', 'getBlock'])

    def test_later_touch_in_same_slot_cannot_reuse_creation_balance(self):
        j, s, target = self.setup_job()
        newer = ledger.transaction('funded', 8, balances=[(launch.MAY_ATA, j.m, launch.MAY_AUTH, 423, 6, launch.T22)])
        j.add(newer)  # Address history lists 'create', but the finalized block has a later success.
        self.assertIn('getTransaction', self.run_with_block(j, s, target))
        proof = s['proofs'][launch.MAY_ATA]
        self.assertEqual((proof['raw'], proof['sig'], proof['txIndex']), ('423', 'funded', 1))

    def test_unmatched_block_hash_needs_a_separate_receipt(self):
        j, s, target = self.setup_job()
        self.assertIn('getTransaction', self.run_with_block(j, s, target, 'other-hash'))
        self.assertNotIn(launch.MAY_ATA, s['proofs'])

    def test_incompatible_checkpoint_never_supplies_a_balance(self):
        for field, value in [('mint', 'other'), ('roleVersion', 'older-decoder'), ('txIndex', 1), ('time', 7101)]:
            with self.subTest(field=field):
                j, s, target = self.setup_job()
                j.state['origin_search']['issuanceReceipt'][field] = value
                self.assertIn('getTransaction', self.run_with_block(j, s, target))
                self.assertNotIn(launch.MAY_ATA, s['proofs'])

    def test_missing_history_does_not_certify_launch_as_the_last_balance(self):
        j, s, target = self.setup_job()
        j.pages.clear()
        self.assertEqual(self.run_with_block(j, s, target), ['getSignaturesForAddress'])
        self.assertNotIn(launch.MAY_ATA, s['proofs'])
