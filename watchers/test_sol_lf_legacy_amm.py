"""Raydium SwapBaseIn projections from finalized MOBY receipts; no network fixtures."""
import unittest

from watchers.sol_lf.decoder import discover
from watchers.sol_lf.legacy_amm import AMM_V4, AUTHORITY, SPL

POOL = 'AemYRZmJryzAQ9Z4RLfUBLnPRUY5ecooc94EJvemfti4'
MOBY = 'Cy1GS2FqefgaMbi45UunrUzin1rfEmTUYnomddzBpump'
WSOL = 'So11111111111111111111111111111111111111112'
COIN = '4YAgjfFQYjqezqco9y6ZtHN2idDgazFC6ivPLmsMSEQU'
PC = 'EqmuG7mdMjLfdGxXDEasm3gc16RGhZ3dAgcVfPmkAJSC'
T22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
# slot, primary signature, packed data, user accounts, end balances (coin, pc).
VECTORS = {
    17: (313775793, '5W2Gd8iqapLWPa3afJxyijpNN5C3kuhg8QjQABEgWcqu4LbdhUN5vC3nitL9p7jP9xXMPyD3m9Rvwe4bYA3WWNSQ',
         '6BRmvfN1eyQk2TNyPCHW76X', ('FSfYmYtKiE94annEkYF3BBM6bARHS89nkjY9hpZGFirJ',
         'ByAF6A3E7sgQdDjn8xs7VCYpYELpZfMMoe11hLaWtT9n', 'GXZqFrG2cLuDjqZuroRujK1vtdeq5YsAUoPoKNvJUtTq'),
         86987359138, 187958632782949),
    18: (313775794, '5jDq8cerGdFd2u16tdK9Eyw8eDT51xySZRmupBBeP23hiL6XUxRh4sGWNVryuCSX2mtvCEUjMiCLh3pFxHjFQcyo',
         '63SfuT4qF7xK35jRTGqxuUT', ('9X1TBgkwWqVyKiKhQBAZJrWD71WLUdrN3g2moCfHxCys',
         '5RcgY6VnSHN6s2UF5no15XJrB59SYKxfjd6KFaSLkPek', '71t6Y5Kkiewq12jm2RFZf3Jxg9NzVMkre6Eh3okPYS44'),
         86735538649, 188586434163335),
}


def projection(count=18):
    """Keep actual ABI accounts, data and both post rows; reindex into a minimal message."""
    slot, signature, data, user, coin_units, pc_units = VECTORS[count]
    accounts = [SPL, POOL, AUTHORITY, POOL] + [POOL] * (count - 17) + [COIN, PC] + [POOL] * 8 + list(user)
    keys = list(dict.fromkeys([AMM_V4, *accounts]))  # The target mint is metadata, not a message key.
    ix = dict(programId=AMM_V4, accounts=accounts, data=data)
    post = [dict(accountIndex=keys.index(v), mint=m, owner=AUTHORITY, programId=SPL,
                 uiTokenAmount=dict(amount=str(n), decimals=dec))
            for v, m, n, dec in ((COIN, WSOL, coin_units, 9), (PC, MOBY, pc_units, 6))]
    return dict(slot=slot, transaction=dict(signatures=[signature], message=dict(accountKeys=keys, instructions=[ix])),
                meta=dict(err=None, postTokenBalances=post))


class LegacyAmmCustodyTest(unittest.TestCase):
    def test_both_layouts_and_mints_report_only_amm_vault_activity(self):
        for count, (slot, _, _, _, coin_units, pc_units) in VECTORS.items():
            tx = projection(count)
            for mint, side, vault, amount, decimals in (
                (WSOL, 'base', COIN, coin_units, 9), (MOBY, 'quote', PC, pc_units, 6)
            ):
                with self.subTest(count=count, mint=mint):
                    role, = discover(tx, mint)
                    self.assertEqual((role['pool'], role['vault'], role['mint'], role['side'], role['authority']),
                                     (POOL, vault, mint, side, AUTHORITY))
                    self.assertEqual((role['amount'], role['decimals'], role['slot']), (amount, decimals, slot))
                    self.assertEqual((role['instruction'], role['event'], role['is_origin'], role['is_migration']),
                                     ('swap_base_in', 'activity', False, False))

    def test_only_exact_program_payload_and_account_count(self):
        for field, value in [('programId', SPL), ('data', None), ('data', '0' * 23),
                             ('data', '6BRmvfN1eyQk2TNyPCHW76'), ('data', '16BRmvfN1eyQk2TNyPCHW76X'),
                             ('data', '71iiE1bXaRrYbSyGzYAB9TD'), ('accounts', None)]:
            with self.subTest(field=field, value=value):
                tx = projection(); tx['transaction']['message']['instructions'][0][field] = value
                self.assertEqual(discover(tx, MOBY), [])
        for count, change in ((17, -1), (18, 1)):
            tx = projection(count); accounts = tx['transaction']['message']['instructions'][0]['accounts']
            if change == -1:
                accounts.pop()
            else:
                accounts.append(POOL)
            self.assertEqual(discover(tx, MOBY), [])

    def test_no_wrong_authority_token_program_mint_or_bad_raw_units(self):
        for changes in ({'owner': POOL}, {'programId': T22}, {'mint': WSOL},
                        {'uiTokenAmount': {'amount': '0.2', 'decimals': 6}}):
            with self.subTest(changes=changes):
                tx = projection(); tx['meta']['postTokenBalances'][1].update(changes)
                self.assertEqual(discover(tx, MOBY), [])
        for pos, replacement in ((0, T22), (2, POOL), (5, PC)):
            tx = projection(); msg = tx['transaction']['message']; msg['instructions'][0]['accounts'][pos] = replacement
            if replacement not in msg['accountKeys']:
                msg['accountKeys'].append(replacement)
            self.assertEqual(discover(tx, MOBY), [])
        tx = projection(); tx['meta']['postTokenBalances'][0]['mint'] = MOBY
        self.assertEqual(discover(tx, MOBY), [])  # Contradictory two-sided match.

    def test_nonreserve_accounts_are_not_selected_by_shared_owner(self):
        for index in (3, 4, 12, 13, 15, 16, None):  # Orders, market vaults, trader, unrelated fee/LP account.
            with self.subTest(index=index):
                tx = projection(); msg = tx['transaction']['message']; extra = 'unrelated-account'
                msg['accountKeys'].append(extra)
                if index is not None:
                    msg['instructions'][0]['accounts'][index] = extra
                tx['meta']['postTokenBalances'][1]['accountIndex'] = msg['accountKeys'].index(extra)
                self.assertEqual(discover(tx, MOBY), [])

    def test_no_pre_only_closed_failed_or_unresolved_receipt(self):
        tx = projection(); meta = tx['meta']; meta['preTokenBalances'] = meta.pop('postTokenBalances')
        meta['postBalances'] = [0] * len(tx['transaction']['message']['accountKeys'])
        self.assertEqual(discover(tx, MOBY), [])
        tx = projection(); tx['meta']['err'] = {'InstructionError': [0, 'Custom']}
        self.assertEqual(discover(tx, MOBY), [])
        tx = projection(); msg = tx['transaction']['message']; msg['instructions'][0]['accounts'][3] = 'absent-from-message'
        self.assertEqual(discover(tx, MOBY), [])
