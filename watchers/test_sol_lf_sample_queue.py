"""Offline role-page traversal: missing responses are pending, not a barrier to later evidence."""
import json
import unittest

from watchers.sol_lf import reserve
from watchers.sol_lf.transport import ProviderError
from watchers.test_sol_lf_reserve import Job, balance_tx, clmm_tx, origin


class ArchiveJob(Job):
    def __init__(self):
        super().__init__()
        self.failures = {}
        self.add(balance_tx('dust', 3, raw=3), 'curve-vault')
        self.add(clmm_tx('available', 9))
        self.add(balance_tx('cutoff-cv', 12, 'cv', 'cp', 125), 'cv')

    def rpc(self, method, params):
        result = super().rpc(method, params)  # Debit even a missing or refused receipt.
        if method == 'getTransaction' and params[0] in self.failures:
            raise self.failures[params[0]]
        return result

    def requested_txs(self):
        return [params[0] for method, params in self.calls if method == 'getTransaction']

    def resume(self):
        self.state = json.loads(json.dumps(self.state))
        self.phase = 'backfill'
        self.calls.clear()  # Only the call trace resets; the debits stay cumulative.


PAGE = [{'signature': 'missing', 'slot': 10, 'err': None},
        {'signature': 'available', 'slot': 9, 'err': None}]


class SampleQueueTests(unittest.TestCase):
    def test_missing_mint_receipt_does_not_hide_later_role_and_retries_after_resume(self):
        j = ArchiveJob()
        j.pages[j.m, 'anchor'] = PAGE
        first = reserve.measure(j, origin())
        self.assertEqual(first['poolUnits'], '0.000128')
        self.assertEqual(first['pendingDetails']['mint_role_sample'], 'history_gap')
        self.assertEqual(j.requested_txs().count('missing'), 1)
        before = j.count['history']

        j.resume()
        j.add(clmm_tx('missing', 10))
        recovered = reserve.measure(j, origin())
        self.assertEqual(recovered['pending'], [])
        self.assertEqual(j.requested_txs(), ['missing'])
        self.assertEqual(j.count['history'], before + 1)

    def test_same_slot_gap_is_not_debited_twice_or_lost_when_pool_is_recognized(self):
        j = ArchiveJob()
        j.dex = [dict(chainId='solana', pairAddress='cp', pairCreatedAt=5000, baseToken={'address': j.m})]
        j.pages[j.m, 'anchor'] = PAGE[:1]
        j.pages['cp', 'anchor'] = PAGE
        j.failures['missing'] = ProviderError('rpc_-32009')
        first = reserve.measure(j, origin())
        self.assertEqual(first['poolUnits'], '0.000128')
        self.assertEqual(set(first['pending']), {'mint_role_sample', 'registry_pool:cp'})
        self.assertEqual(first['pendingDetails']['registry_pool:cp'], 'rpc_-32009')
        self.assertEqual(j.requested_txs().count('missing'), 1)
        before = j.count['history']

        j.resume()
        j.failures.clear()
        j.add(clmm_tx('missing', 10))
        recovered = reserve.measure(j, origin())
        self.assertEqual(recovered['pending'], [])
        self.assertEqual(j.requested_txs(), ['missing'])
        self.assertEqual(j.count['history'], before + 1)

    def test_retry_after_interrupts_without_discarding_unexamined_or_missing_receipts(self):
        j = ArchiveJob()
        j.pages[j.m, 'anchor'] = PAGE
        j.failures['available'] = ProviderError('http_429', 30, 429)
        with self.assertRaises(ProviderError) as caught:
            reserve.measure(j, origin())
        self.assertEqual(caught.exception.retry_after, 30)
        self.assertEqual(j.requested_txs(), ['dust', 'missing', 'available'])
        self.assertEqual(j.state['reserve']['result']['pendingDetails']['mint_role_sample'], 'http_429')

        j.resume()
        j.failures.clear()
        j.add(clmm_tx('missing', 10))
        recovered = reserve.measure(j, origin())
        self.assertEqual(recovered['poolUnits'], '0.000128')
        self.assertEqual(recovered['pending'], [])
        self.assertCountEqual(j.requested_txs(), ['missing', 'available', 'cutoff-cv'])
        self.assertFalse(any(method == 'getSignaturesForAddress' and params[0] == j.m for method, params in j.calls))

    def test_fast_history_cap_leaves_later_receipt_first_in_durable_queue(self):
        j = ArchiveJob()
        j.count['history'] = 16
        j.pages[j.m, 'anchor'] = PAGE
        fast = reserve.measure(j, origin())
        self.assertEqual(j.count['history'], 24)
        self.assertEqual(fast['pendingDetails']['mint_role_sample'], 'history_gap')
        self.assertEqual(j.requested_txs(), ['dust', 'missing'])

        j.resume()
        result = reserve.measure(j, origin())
        self.assertEqual(j.requested_txs(), ['available', 'cutoff-cv', 'missing'])
        self.assertEqual(result['poolUnits'], '0.000128')
        self.assertIn('mint_role_sample', result['pending'])
        self.assertLessEqual(j.count['history'], 48)

    def test_enriched_pool_lead_keeps_gap_that_can_reveal_another_vault(self):
        j = ArchiveJob()
        j.state['origin_search'] = {'leads': [{'pool': 'cp', 'time': 5000, 'source': 'registry'}]}
        j.pages['cp', 'anchor'] = PAGE
        first = reserve.measure(j, origin())
        self.assertEqual(first['poolUnits'], '0.000128')
        self.assertIn('registry_pool:cp', first['pending'])

        j.resume()
        j.state['origin_search']['leads'][0]['side'] = 'base'
        tx = clmm_tx('missing', 10)
        message = tx['transaction']['message']
        for accounts in (message['accountKeys'], message['instructions'][0]['accounts']):
            accounts[accounts.index('cv')] = 'another-cv'
        j.add(tx)
        j.add(balance_tx('another-end', 15, 'another-cv', 'cp', 35), 'another-cv')
        result = reserve.measure(j, origin())
        self.assertEqual(result['poolUnits'], '0.000163')
        self.assertNotIn('registry_pool:cp', result['pending'])
        self.assertEqual(j.requested_txs(), ['missing', 'another-end'])

    def test_cooldown_measuring_last_sampled_vault_does_not_reopen_a_drained_page(self):
        j = ArchiveJob()
        j.pages[j.m, 'anchor'] = PAGE[1:]
        j.failures['cutoff-cv'] = ProviderError('http_429', 30, 429)
        with self.assertRaises(ProviderError):
            reserve.measure(j, origin())
        self.assertIn('vault:cv', j.state['reserve']['result']['pending'])

        j.resume()
        j.failures.clear()
        result = reserve.measure(j, origin())
        self.assertEqual(result['poolUnits'], '0.000128')
        self.assertEqual(result['pending'], [])
        self.assertEqual([(method, params[0]) for method, params in j.calls], [('getTransaction', 'cutoff-cv')])
