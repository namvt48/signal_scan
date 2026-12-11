"""Mint-only integration: real CLI, SQLite, origin and reserve decoders; synthetic archive."""
import io
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from watchers.sol_lf.__main__ import main
from watchers.sol_lf.transport import Transport
from watchers.test_sol_lf_origin import MINT, SPL, block, issuance, receipt, row, swap
from watchers.test_sol_lf_publication import initialize_market
from watchers.test_sol_lf_reserve import transaction


class ColdCalculateTest(unittest.TestCase):
    def test_cli_returns_last_vault_post_not_launch_balance_and_show_is_offline(self):
        # An issuance followed by an independent swap in the same UTC bucket.
        issued, trade = receipt('issued', issuance(SPL)), swap()
        blocks = {10: block(7192, issued), 11: block(7199, trade)}
        last_tx = transaction('later', 30, balances=[('vault-in', MINT, 'pool_auth',
                              9007199254740993, 6, SPL)], extra_keys=[MINT], time=85000)

        def fetch(url, body):
            if body is None:
                if 'timestamps/86400/block' in url:
                    return b'{"block_number":44}'
                return b'{"data":[]}' if 'geckoterminal' in url or '.datapi.meteora.ag/' in url else b'[]'
            request = json.loads(body)
            method, params = request['method'], request['params']
            if method == 'getSignaturesForAddress':
                if 'before' not in params[1]:
                    self.assertEqual(params[0], MINT)
                    data = [row('later', 30), row('swap', 11), row('issued', 10)]
                else:
                    self.assertEqual(params[1]['before'], 'exclusive')
                    data = [row('later', 30)]
                    if params[0] == MINT:
                        data.extend([row('swap', 11), row('issued', 10)])
            elif method == 'getBlock' and params[0] in blocks:
                data = blocks[params[0]]
            elif method == 'getBlock' and params[0] == 44:
                data = dict(blockTime=86400, parentSlot=43, blockhash='h44', previousBlockhash='h43',
                            signatures=['exclusive'])
            elif method == 'getBlockTime' and params == [43]:
                data = 86399
            elif method == 'getBlock' and params[0] == 30:
                data = block(85000, {'meta': {'err': None}, 'transaction': {
                    'signatures': ['later'], 'accountKeys': last_tx['transaction']['message']['accountKeys']}})
                self.assertEqual(params[1]['transactionDetails'], 'accounts')
            elif method == 'getTransaction' and params[0] == 'later':
                data = last_tx
            elif method == 'getTransaction' and params[0] in ('swap', 'issued'):
                data = (dict(trade, slot=11, blockTime=7199) if params[0] == 'swap' else
                        dict(issued, slot=10, blockTime=7192))
            else:
                self.fail(f'unexpected archive request: {method} {params}')
            return json.dumps({'jsonrpc': '2.0', 'result': data, 'id': 1}).encode()

        with tempfile.TemporaryDirectory() as tmp, patch.dict('os.environ', {
            'SOL_LF_STATE_DB': str(Path(tmp)/'shadow.db'), 'SOL_LF_RPC_URL': 'https://test.invalid',
            'SOL_LF_SOURCE_DB': str(Path(tmp)/'combined.db')}, clear=True):
            market = Path(tmp)/'combined.db'
            initialize_market(market)
            output = io.StringIO()
            with patch('time.time', return_value=1000000), patch.object(Transport, 'fetch', side_effect=fetch), \
                    redirect_stdout(output):
                self.assertEqual(main(['calculate', MINT]), 0, output.getvalue())
            found = json.loads(output.getvalue())
            self.assertEqual((found['status'], found['totalUnits'], found['cutoffExclusiveUTCSeconds']),
                             ('verified_subtotal', '9007199254.740993', 86400))
            self.assertEqual((found['cutoffPolicy'], found['cutoffResolution'], found['cutoffAsOfUTCSeconds']),
                             ('age_aware_v1', 'deploy_day_close', 1000000))
            self.assertEqual(found['origin']['proof'], 'issuance_to_successful_swap_same_cutoff')
            self.assertEqual(found['evidence']['boundary']['cutoff'], found['cutoffExclusiveUTCSeconds'])
            proof, = found['evidence']['proofs']
            self.assertEqual((proof['roleSig'], proof['sig'], proof['vault'], proof['excludedSlot']),
                             ('swap', 'later', 'vault-in', 44))
            with closing(sqlite3.connect(market)) as db, db:
                display, snapshot = db.execute("SELECT genesis_bal,sol_lf_json FROM token_state WHERE ca=? AND chain='sol'",
                                               (MINT,)).fetchone()
                self.assertEqual((display, json.loads(snapshot)), (float(found['totalUnits']), found))
                db.executescript('''CREATE TRIGGER deny_rewrite BEFORE UPDATE ON token_state
                    BEGIN SELECT RAISE(ABORT,'result was rewritten'); END;
                    CREATE TRIGGER deny_reinsert BEFORE INSERT ON token_state
                    BEGIN SELECT RAISE(ABORT,'result was reinserted'); END;''')
            with patch.object(Transport, 'fetch', side_effect=AssertionError('unexpected network')):
                for command, state in [('show', 'shadow.db'), ('calculate', 'shadow.db'), ('calculate', 'readmitted.db')]:
                    output = io.StringIO()
                    with patch.dict('os.environ', {'SOL_LF_STATE_DB': str(Path(tmp)/state)}), redirect_stdout(output):
                        self.assertEqual(main([command, MINT]), 0)
                    self.assertEqual(json.loads(output.getvalue()), found)
