"""Chronological pool-role discovery must not use the listing or creation amount as LF."""
import unittest

from watchers.sol_lf import reserve, reserve_discovery
from watchers.test_sol_lf_reserve import Job, balance_tx, clmm_tx, origin, transaction


class ListingJob(Job):
    def __init__(self):
        super().__init__()
        self.state['origin'] = origin(slot=10, time=100)
        self.dex = [dict(chainId='solana', pairAddress='cp', baseToken={'address': self.m}, pairCreatedAt=140)]
        self.add(transaction('no-cpi', 98, extra_keys=['cp'], time=199), 'cp')
        self.add(balance_tx('canonical', 97, 'cv', 'cp', 432), 'cv')
        self.txs['canonical']['blockTime'] = 198
        role = clmm_tx('historical-role', 48)
        role['blockTime'] = 140
        self.add(role)
        # Full page sampled oldest first; role is neither the newest nor in its first three hits.
        self.pages['cp', 'near-listing'] = [dict(slot=50, signature=f'failed-{i}', blockTime=143, err='failed')
                                            for i in range(5)] + [dict(slot=48, signature='historical-role', blockTime=140, err=None)]

    def get(self, url, page=False):
        if 'dlmm.datapi' in url:
            return {'data': [{'address': 'cp', 'token_x': {'address': self.m}, 'created_at': 140}]}
        return super().get(url, page)

    def rpc(self, method, params):
        if method == 'getBlock' and params[1]['transactionDetails'] == 'signatures':
            self.count['history'] += 1
            self.calls.append((method, params))
            return dict(blockTime=144, signatures=['near-listing'], blockhash='hint')
        return super().rpc(method, params)


def setup():
    job = ListingJob()
    state = dict(mint=job.m, cutoff=200, boundary=dict(slot=100, time=200, anchor='anchor'),
                 targets={}, proofs={}, decimals=6, tokenProgram=origin()['tokenProgram'])
    reserve_discovery.collect_leads(job, state)
    return job, state


class ListingRoleTests(unittest.TestCase):
    def test_resume_saved_window_then_measure_canonical_balance_not_initializer(self):
        job, state = setup()
        job.count['history'] = 22
        self.assertEqual(list(reserve_discovery.pool_receipts(job, state, 'cp', {})), [])
        self.assertEqual(job.count['history'], 24)
        job.phase = 'backfill'
        for tx in reserve_discovery.pool_receipts(job, state, 'cp', {}):
            reserve._ingest(state, tx, 'cp', allow_new=False)
        self.assertIn('cv', state['targets'])
        reserve._measure_one(job, state, state['targets']['cv'])
        proof = state['proofs']['cv']
        self.assertEqual((proof['roleSig'], proof['sig'], proof['raw']), ('historical-role', 'canonical', '432'))
        self.assertEqual(sum(method == 'getBlock' and params[1]['transactionDetails'] == 'signatures'
                             for method, params in job.calls), 1)
        self.assertEqual(sum(method == 'getSignaturesForAddress' and params[1]['before'] == 'near-listing'
                             for method, params in job.calls), 1)

    def test_pruned_earliest_receipt_does_not_hide_later_valid_role(self):
        job, state = setup()
        job.pages['cp', 'near-listing'].append(dict(slot=47, signature='pruned', blockTime=139, err=None))
        for tx in reserve_discovery.pool_receipts(job, state, 'cp', {}):
            reserve._ingest(state, tx, 'cp', allow_new=False)
        self.assertEqual(state['targets']['cv']['sig'], 'historical-role')

    def test_bad_hint_or_out_of_window_receipt_never_binds(self):
        for bad_time in (99, 199, 201):
            with self.subTest(bad_time=bad_time):
                job, state = setup()
                job.txs['historical-role']['blockTime'] = bad_time
                for tx in reserve_discovery.pool_receipts(job, state, 'cp', {}):
                    reserve._ingest(state, tx, 'cp', allow_new=False)
                self.assertEqual(state['targets'], {})
