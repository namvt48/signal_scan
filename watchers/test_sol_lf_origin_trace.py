import unittest

from watchers.sol_lf import decoder
from watchers.sol_lf.origin_proof import observe


class TruncatedIssuanceTest(unittest.TestCase):
    mint = 'target-mint'
    wrapper = decoder.PUMP
    token = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'

    def test_reserve_trace_retains_only_completed_direct_cpi_of_committed_outer(self):
        swap = decoder.SWAP
        outer = {'programId': self.wrapper}
        create = {'programId': swap, 'stackHeight': 2}
        event = {'programId': swap, 'stackHeight': 3}
        boost = {'programId': swap, 'stackHeight': 2}
        msg = {'instructions': [outer]}
        logs = [f'Program {self.wrapper} invoke [1]', f'Program {swap} invoke [2]',
                f'Program {swap} invoke [3]', f'Program {swap} success', f'Program {swap} success',
                f'Program {swap} invoke [2]']
        def retained(lines):
            meta = {'err': None, 'innerInstructions': [{'index': 0, 'instructions': [create, event, boost]}],
                    'logMessages': [*lines, 'Log truncated']}
            return list(decoder._traces(msg, meta))[0]
        self.assertEqual(retained(logs), [(1, outer), (2, create), (3, event)])
        self.assertEqual(retained(logs[:4]), [(1, outer)])
        self.assertEqual(retained([*logs[:4], f'Program {swap} failed: custom error']), [(1, outer)])
        self.assertEqual(retained([*logs[:2], 'Program log: ' + logs[2], *logs[3:]]), [(1, outer)])

    def observe(self, logs, *, depth=2):
        outer = {'programId': self.wrapper, 'accounts': [self.mint]}
        create = {'programId': self.token, 'stackHeight': depth, 'parsed': {
            'type': 'initializeMint2', 'info': {'mint': self.mint}}}
        meta = {'err': None, 'logMessages': logs + ['Log truncated'],
                'innerInstructions': [{'index': 0, 'instructions': [create]}]}
        tx = {'transaction': {'signatures': ['sig'], 'message': {
            'accountKeys': [self.mint], 'instructions': [outer, outer]}}, 'meta': meta}
        state = {}
        observe(state, self.mint, tx, 10, 101, 'hash', 2)
        return state

    def test_completed_creation_before_truncated_second_call(self):
        rows = [f'Program {self.wrapper} invoke [1]', f'Program {self.token} invoke [2]',
                f'Program {self.token} success', f'Program {self.wrapper} success',
                f'Program {self.wrapper} invoke [1]']
        issue = self.observe(rows)['issuance']
        self.assertEqual((issue['sig'], issue['tx_index'], issue['tokenProgram']), ('sig', 2, self.token))
        self.assertFalse(issue['public_after_transaction'])

    def test_unfinished_wrong_depth_wrong_program_and_swallowed_failure_are_not_proof(self):
        begin = f'Program {self.wrapper} invoke [1]'
        child = f'Program {self.token} invoke [2]'
        ok = f'Program {self.token} success'
        done = f'Program {self.wrapper} success'
        for lines, depth in (([begin, child, ok], 2), ([begin, child, ok, done], 3),
                             ([begin, child, f'Program {self.wrapper} success', done], 2),
                             ([begin, child, f'Program {self.token} failed: custom error', done], 2),
                             ([begin, done], 2), ([begin, 'Program log: ' + child, ok, done], 2)):
            with self.subTest(lines=lines, depth=depth):
                self.assertNotIn('issuance', self.observe(lines, depth=depth))
