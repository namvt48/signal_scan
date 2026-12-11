import io
import os
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from watchers.common import config


class SolRpcCreditTests(unittest.TestCase):
    def test_each_key_waits_six_hours_from_its_own_quota_error(self):
        first, second = 'https://quota-first.invalid', 'https://quota-second.invalid'
        replies = [
            {'error': {'code': -32429, 'message': 'max usage reached'}},
            {'result': 7},
            HTTPError(second, 429, 'Too Many Requests', {}, io.BytesIO(b'max usage reached')),
            {'result': 8},
        ]
        with (
            patch.object(config, 'RPCS', [first, second]), patch.object(config, 'RPC_DEFAULTS', []),
            patch.object(config, '_rpc_rr', 0), patch.object(config, '_rpc_credit_until', {}),
            patch.object(config, 'http_json', side_effect=replies) as transport,
            patch.object(config, '_rpc_meter'), patch.object(config, 'time') as clock,
            patch.dict(os.environ, {'SOLANA_RPC_RETIRE_MS': ''}),
        ):
            start = 1_000
            clock.monotonic.return_value = start
            self.assertEqual(config.rpc('getSlot', []), 7)
            clock.monotonic.return_value += 1
            with self.assertRaisesRegex(RuntimeError, 'credit exhausted'):
                config.rpc('getSlot', [])

            clock.monotonic.return_value = start + 6 * 3_600 - 0.001
            with self.assertRaisesRegex(RuntimeError, 'credit cooldown'):
                config.rpc('getSlot', [])
            self.assertEqual(transport.call_count, 3)
            clock.monotonic.return_value = start + 6 * 3_600
            self.assertEqual(config.rpc('getSlot', []), 8)
            self.assertEqual([call.args[0] for call in transport.call_args_list], [first, second, second, first])
            clock.sleep.assert_not_called()

    def test_helius_aliases_share_one_retry_while_another_key_stays_eligible(self):
        first = 'https://mainnet.helius-rpc.com/?api-key=fixture-shared'
        alias = 'https://rpc.helius.xyz/?cluster=test&api-key=fixture-shared'
        healthy = 'https://mainnet.helius-rpc.com/?api-key=fixture-other'
        ws_alias = 'wss://rpc.helius.xyz/?api-key=%66ixture-shared'
        cooldown = 6 * 3_600

        def respond(endpoint, _payload):
            return {'result': 7} if endpoint == healthy else {'error': {'code': -32429}}

        with (
            patch.object(config, 'RPCS', [first, alias, healthy]), patch.object(config, 'RPC_DEFAULTS', []),
            patch.object(config, '_rpc_rr', 0), patch.object(config, '_rpc_credit_until', {}),
            patch.object(config, 'http_json', side_effect=respond) as transport,
            patch.object(config, '_rpc_meter'), patch.object(config, 'time') as clock,
            patch.dict(os.environ, {'SOLANA_RPC_RETIRE_MS': ''}),
        ):
            clock.monotonic.return_value = 1_000
            self.assertEqual(config.rpc('getSlot', []), 7)
            self.assertEqual(config.rpc_credit_wait(ws_alias), cooldown)
            clock.monotonic.return_value += cooldown - 1
            for _ in range(2):  # round-robin past both aliases before expiry
                self.assertEqual(config.rpc('getSlot', []), 7)
            clock.monotonic.return_value += 1
            for _ in range(2):  # first retry still reports quota; the alias must not retry
                self.assertEqual(config.rpc('getSlot', []), 7)
            self.assertEqual(config.rpc_credit_wait(ws_alias), cooldown)
            self.assertEqual([c.args[0] for c in transport.call_args_list],
                             [first, healthy, healthy, healthy, first, healthy, healthy])
            for stored_id in config._rpc_credit_until:
                self.assertRegex(stored_id, r'^[a-f0-9]{64}$')
            clock.sleep.assert_not_called()

    def test_alchemy_scope_requires_a_real_host_and_recognized_credential(self):
        path_key = 'wss://solana-mainnet.g.alchemy.com/v2/%66ixture-shared/'
        query_key = 'https://ALCHEMYAPI.IO./?API_KEY=fixture-shared'
        isolated = (
            'https://mainnet.helius-rpc.com/?api-key=fixture-shared',
            'https://alchemy.com/v2/fixture-other',
            'https://notalchemy.com/v2/fixture-shared',
            'https://alchemy.com.private.example/v2/fixture-shared',
            'https://alchemy.com@private.example/v2/fixture-shared',
            'https://alchemy.com/proxy/v2/fixture-shared',
            'https://alchemy.com/v2/%ZZ?apiKey=fixture-shared',
        )
        with patch.object(config, '_rpc_credit_until', {}), patch.dict(os.environ, {'SOLANA_RPC_RETIRE_MS': ''}):
            self.assertTrue(config.retire_rpc_credit(path_key, {'code': -32429}))
            self.assertGreater(config.rpc_credit_wait(query_key), 0)
            for endpoint in isolated:
                with self.subTest(endpoint=endpoint):
                    self.assertEqual(config.rpc_credit_wait(endpoint), 0)

    def test_unrecognized_endpoints_share_only_their_http_ws_pair(self):
        endpoints = (
            'https://private.example/?api-key=fixture-shared',
            'https://mainnet.helius-rpc.com.private.example/?api-key=fixture-shared',
            'https://nothelius.xyz/?api-key=fixture-shared',
            'https://mainnet.helius-rpc.com/?apiKey=fixture-shared',
            'https://helius.xyz/?api-key=&api-key=fixture-shared',
        )
        for endpoint in endpoints:
            with (
                self.subTest(endpoint=endpoint), patch.object(config, '_rpc_credit_until', {}),
                patch.dict(os.environ, {'SOLANA_RPC_RETIRE_MS': ''}),
            ):
                self.assertTrue(config.retire_rpc_credit(endpoint.replace('https://', 'wss://'), {'code': -32429}))
                self.assertGreater(config.rpc_credit_wait(endpoint), 0)
                self.assertEqual(config.rpc_credit_wait(endpoint + '&region=2'), 0)
                self.assertEqual(config.rpc_credit_wait('https://helius.xyz/?api-key=fixture-shared'), 0)

    def test_plain_429_does_not_block_a_credential_alias(self):
        first = 'https://mainnet.helius-rpc.com/?api-key=fixture-shared'
        alias = 'https://helius.xyz/?api-key=fixture-shared'
        limit = HTTPError(first, 429, 'Too Many Requests', {}, io.BytesIO(b'rate limited'))
        with (
            patch.object(config, 'RPCS', [first, alias]), patch.object(config, 'RPC_DEFAULTS', []),
            patch.object(config, '_rpc_rr', 0), patch.object(config, '_rpc_credit_until', {}),
            patch.object(config, 'http_json', side_effect=[limit, {'result': 7}]) as transport,
            patch.object(config, '_rpc_meter'), patch.object(config, 'time'),
        ):
            self.assertEqual(config.rpc('getSlot', []), 7)
            self.assertEqual([c.args[0] for c in transport.call_args_list], [first, alias])

    def test_concurrent_http_alias_uses_healthy_key_and_stale_probe_cannot_clear_new_quota(self):
        first = 'https://mainnet.helius-rpc.com/?api-key=fixture-shared'
        alias = 'https://helius.xyz/?api-key=fixture-shared'
        healthy = 'https://mainnet.helius-rpc.com/?api-key=fixture-other'
        overlapping_results = []

        def respond(endpoint, payload):
            if payload['method'] == 'probe':
                overlapping_results.append(config.rpc('overlap', []))
                config.retire_rpc_credit(alias, {'code': -32429})  # a late quota report beats this reply
            return {'result': endpoint}

        with (
            patch.object(config, 'RPCS', [first, alias, healthy]), patch.object(config, 'RPC_DEFAULTS', []),
            patch.object(config, '_rpc_rr', 0), patch.object(config, '_rpc_credit_until', {}),
            patch.object(config, 'http_json', side_effect=respond), patch.object(config, '_rpc_meter'),
            patch.object(config, 'time') as clock, patch.dict(os.environ, {'SOLANA_RPC_RETIRE_MS': ''}),
        ):
            clock.monotonic.return_value = 1_000
            config.retire_rpc_credit(first, {'code': -32429})
            clock.monotonic.return_value += 6 * 3_600
            self.assertEqual(config.rpc('probe', []), first)
            self.assertEqual(overlapping_results, [healthy])
            self.assertEqual(config.rpc_credit_wait(first), 6 * 3_600)

    def test_mask_does_not_log_userinfo_or_a_trailing_slash_path_key(self):
        self.assertEqual(config._mask('https://fixture-user:fixture-password@alchemy.com/v2/fixture-shared/'),
                         'https://alchemy.com/v2/***')
