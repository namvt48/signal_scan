"""Historical token-account hints rank only pre-existing leads, never prove a role."""
import unittest

from watchers.sol_lf import reserve, reserve_discovery, reserve_history
from watchers.test_sol_lf_reserve import TOKEN, transaction


def state():
    return dict(mint='target', tokenProgram=TOKEN, decimals=6, cutoff=200, boundary={'slot': 100},
                targets={}, receipts={}, leads={'old': {'time': 20, 'side': 'base'},
                                                'new': {'time': 30, 'side': 'base'}})


def observe(s, owner='new', mint='target', raw=1, decimals=6, program=TOKEN, vault='vault',
            slot=99, time=199, keys=('new',), err=None, sig='observation'):
    tx = transaction(sig, slot, balances=[(vault, mint, owner, raw, decimals, program)],
                     extra_keys=keys, time=time)
    tx['meta']['err'] = err
    if receipt := reserve_history._derive(s['mint'], sig, slot, tx):
        s['receipts'][sig] = receipt


class WitnessPriorityTests(unittest.TestCase):
    def test_rotate_sides_then_prioritize_binary_witness_then_age_and_address(self):
        s = state()
        s['leads'].update({'quote': {'time': 99, 'side': 'quote'}, 'unknown': {'time': 60},
                           'also-new': {'time': 30, 'side': 'base'}, 'latest': {'time': 40, 'side': 'base'}})
        for pool, raw in [('new', 500), ('also-new', 1), ('latest', 9000), ('unlisted', 99999)]:
            observe(s, owner=pool, raw=raw, keys=(pool,), sig=pool)
        self.assertEqual(list(reserve_discovery.ordered_leads(s)),
                         ['quote', 'also-new', 'unknown', 'new', 'latest', 'old'])
        self.assertEqual(s['targets'], {})

    def test_ignore_nonqualifying_postbalances(self):
        for kwargs in (dict(owner='shared-authority'), dict(keys=('router',)), dict(mint='other'),
                       dict(program=reserve.T22), dict(decimals=9), dict(raw=0), dict(slot=100),
                       dict(time=200), dict(vault='target'), dict(vault='new'), dict(err='failed')):
            with self.subTest(kwargs=kwargs):
                s = state()
                observe(s, **kwargs)
                self.assertEqual(list(reserve_discovery.ordered_leads(s)), ['old', 'new'])

    def test_new_evidence_reorders_only_remaining_addresses_during_dispatch(self):
        s = state()
        s['leads']['first'] = {'time': 10, 'side': 'base'}
        queue = iter(reserve_discovery.ordered_leads(s))
        self.assertEqual(next(queue), 'first')
        observe(s)
        self.assertEqual(list(queue), ['new', 'old'])
