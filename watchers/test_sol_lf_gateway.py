"""Exercise LF gateway wire, quota, cooldown and credential boundaries offline."""
import json
import os
import sqlite3
import time
import unittest
from contextlib import closing
from email.message import Message
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.response import addinfourl

from watchers.sol_lf.settings import Settings
from watchers.sol_lf.store import Store
from watchers.sol_lf.transport import Job, ProviderError, Transport

MINT = 'So11111111111111111111111111111111111111112'
TOKEN = 'test-only-LF-5d1b9bfc-do-not-persist'
ORIGIN = 'http://gateway:8130'
ENDPOINT = ORIGIN + '/v1/solana/lf-rpc'
REGISTRY = 'https://api.dexscreener.com/pairs'
ENV = {'SOL_LF_GATEWAY_URL': ORIGIN, 'SOL_LF_GATEWAY_TOKEN': TOKEN,
       'SOL_LF_RPC_URL': 'https://primary.invalid/?key=unused-primary',
       'SOL_LF_ARCHIVE_RPC_URL': 'https://archive.invalid/?key=unused-archive'}


def response(**fields):
    return BytesIO(json.dumps({'jsonrpc': '2.0', 'id': 1, **fields}).encode())


class GatewayTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cfg = Settings.from_env({**ENV, 'SOL_LF_STATE_DB': str(Path(tmp.name) / 'lf.db')})
        self.store = Store(str(self.cfg.database))
        self.addCleanup(self.store.close)
        self.store.admit(MINT)
        self.lease = self.store.claim(int(time.time()), MINT)
        self.net = Transport(self.cfg)
        self.job = Job(self.net, self.store, self.lease)

    def test_malformed_or_partial_config_never_selects_direct(self):
        for url in ('', 'https://attacker.invalid', 'http://gateway:80', 'http://gateway:8130.invalid',
                    ORIGIN + '/', ENDPOINT, ORIGIN + '?token=' + TOKEN, ORIGIN + '#fragment',
                    'http://gateway:8130@attacker.invalid', 'http://' + TOKEN + '@gateway:8130'):
            with self.subTest(url=url), self.assertRaises(ValueError) as exc:
                Settings.from_env({**ENV, 'SOL_LF_GATEWAY_URL': url})
            self.assertNotIn(TOKEN, str(exc.exception))
        for env in ({'SOL_LF_GATEWAY_URL': ORIGIN}, {'SOL_LF_GATEWAY_TOKEN': TOKEN},
                    {'SOL_LF_GATEWAY_URL': ''}, {'SOL_LF_GATEWAY_TOKEN': ''},
                    {**ENV, 'SOL_LF_GATEWAY_TOKEN': ''}, {**ENV, 'SOL_LF_GATEWAY_TOKEN': TOKEN + '\r\nunsafe'}):
            with self.subTest(fields=list(env)), self.assertRaises(ValueError) as exc:
                Settings.from_env(env)
            self.assertNotIn(TOKEN, str(exc.exception))

    def test_only_fixed_post_gets_bearer_and_debits_stay_secret_free(self):
        slot = {'commitment': 'finalized'}
        with patch.object(self.net, 'open', side_effect=[response(result=71), BytesIO(b'[]'),
                                                       response(result={'slot': 71})]) as wire, patch('time.sleep'):
            self.assertEqual(self.job.rpc('getSlot', [slot]), 71)
            self.assertEqual(self.job.get(REGISTRY), [])
            for _ in range(2):
                self.assertEqual(self.job.rpc('getBlock', [71]), {'slot': 71})
        sent = [call.args[0] for call in wire.call_args_list]
        self.assertEqual([(req.get_method(), req.full_url) for req in sent],
                         [('POST', ENDPOINT), ('GET', REGISTRY), ('POST', ENDPOINT)])
        self.assertEqual(json.loads(sent[0].data), dict(jsonrpc='2.0', id=1, method='getSlot', params=[slot]))
        for req in (sent[0], sent[2]):
            self.assertEqual(req.get_header('Authorization'), 'Bearer ' + TOKEN)
            self.assertNotIn(TOKEN, req.data.decode())
        self.assertNotIn(TOKEN, repr(sent[1].header_items()))
        self.assertEqual([r['source'] for r in self.store.show(MINT)['ledger']],
                         ['wire_attempt', 'wire_attempt', 'wire_attempt', 'cache'])
        with closing(sqlite3.connect(self.cfg.database)) as db:
            self.assertNotIn(TOKEN, '\n'.join(db.iterdump()))
        self.assertNotIn(TOKEN, repr(self.cfg) + repr(self.net.cache))
        with patch.object(self.net, 'open', side_effect=AssertionError('unauthorized destination')):
            for target, body in ((ORIGIN + '/other', b'{}'), (REGISTRY, b'{}'), (ENDPOINT, None),
                                 ('https://primary.invalid', b'{}'), ('https://archive.invalid', None)):
                with self.subTest(target=target), self.assertRaises(ValueError):
                    self.net.fetch(target, body)

    def test_gateway_cap_does_not_change_registry_limits(self):
        limits = self.cfg.host_limits()
        self.assertEqual(limits.pop('gateway'), 60)
        direct = Settings.from_env({}).host_limits()
        direct.pop('api.mainnet-beta.solana.com')
        self.assertEqual(limits, direct)
        lower = Settings.from_env({**ENV, 'SOL_LF_RPC_RPM': '12', 'SOL_LF_GECKO_RPM': '5'}).host_limits()
        self.assertEqual((lower['gateway'], lower['api.geckoterminal.com']), (12, 5))
        raised = Settings.from_env({**ENV, 'SOL_LF_RPC_RPM': '100', 'SOL_LF_REQUESTS_PER_MINUTE': '100'})
        self.assertEqual(raised.host_limits()['gateway'], 60)

    def test_actual_wire_errors_distinct_from_local_cooldown(self):
        for first, reason, status, delay in (
                (HTTPError(ENDPOINT, 429, TOKEN, {'Retry-After': '45'}, BytesIO(TOKEN.encode())), 'http_429', 429, 45),
                (response(error={'code': 429, 'message': TOKEN}), 'rpc_429', None, 30),
                (response(error={'code': -32429, 'data': TOKEN}), 'rpc_-32429', None, 30)):
            net = Transport(self.cfg)
            job = Job(net, self.store, self.lease)
            with self.subTest(reason=reason), patch('watchers.sol_lf.transport.time') as clock, patch.object(
                    net, 'open', side_effect=[first, BytesIO(b'[]'), response(result=15)]) as wire, self.assertLogs(
                    'watchers.sol_lf.transport', level='WARNING') as logs:
                clock.monotonic.return_value = 100.0
                with self.assertRaises(ProviderError) as exc:
                    job.rpc('getBlockTime', [8])
                self.assertEqual((str(exc.exception), exc.exception.status, exc.exception.retry_after), (reason, status, delay))
                with self.assertRaisesRegex(ProviderError, '^provider_cooldown$') as local:
                    job.rpc('getBlockTime', [8])
                self.assertIsNone(local.exception.status)
                self.assertEqual(job.get(REGISTRY), [])
                clock.monotonic.return_value += delay
                self.assertEqual(job.rpc('getBlockTime', [8]), 15)
            self.assertEqual(wire.call_count, 3)
            self.assertEqual([r['source'] for r in self.store.show(MINT)['ledger'][-4:]],
                             ['wire_attempt', 'cooldown', 'wire_attempt', 'wire_attempt'])
            self.assertEqual(len(logs.output), 1)
            self.assertIn(f'host=gateway method=getBlockTime status={reason}', logs.output[0])
            self.assertNotIn(TOKEN, logs.output[0])
        with closing(sqlite3.connect(self.cfg.database)) as db:
            self.assertNotIn(TOKEN, '\n'.join(db.iterdump()))

    def test_malformed_responses_and_non_throttle_errors_do_not_fallback(self):
        for reply, reason in ((BytesIO(TOKEN.encode()), 'invalid_json'),
                              (response(id=True, result=7), 'invalid_rpc_envelope'),
                              (response(jsonrpc='1.0', result=7), 'invalid_rpc_envelope'),
                              (response(result=None, error={'code': 1}), 'invalid_rpc_envelope'),
                              (response(error={'code': TOKEN}), 'invalid_rpc_envelope'),
                              (response(error={'code': -32009, 'message': TOKEN}), 'rpc_-32009'),
                              (HTTPError(ENDPOINT, 401, TOKEN, {}, None), 'http_401'),
                              (URLError(TOKEN), 'transport_unavailable')):
            with self.subTest(reason=reason), patch.object(self.net, 'open', side_effect=[reply]) as wire, patch(
                    'time.sleep'), self.assertLogs('watchers.sol_lf.transport') as logs, self.assertRaises(ProviderError) as exc:
                self.job.rpc('getBlock', [1])
            self.assertEqual(str(exc.exception), reason)
            self.assertEqual(exc.exception.is_slot_unavailable, reason == 'rpc_-32009')
            self.assertNotIn(TOKEN, repr(exc.exception) + repr(logs.output) + repr(self.net.cache))
            self.assertEqual(wire.call_count, 1)

    def test_proxy_and_redirect_cannot_receive_bearer(self):
        headers = Message()
        headers['Location'] = 'http://other.invalid/leak?' + TOKEN
        reply = addinfourl(BytesIO(b''), headers, ENDPOINT, 302)
        reply.msg = 'Moved'
        with patch.dict(os.environ, {'http_proxy': 'http://proxy.invalid:81'}, clear=True):
            job = Job(Transport(self.cfg), self.store, self.lease)
            with patch('urllib.request.HTTPHandler.http_open', autospec=True, side_effect=[reply]) as sent, self.assertLogs(
                    'watchers.sol_lf.transport') as logs, self.assertRaisesRegex(ProviderError, '^http_302$'):
                job.rpc('getSlot', [])
        self.assertEqual(sent.call_count, 1)
        request = sent.call_args.args[1]
        self.assertEqual((request.host, request.selector), ('gateway:8130', '/v1/solana/lf-rpc'))
        self.assertEqual(request.get_header('Authorization'), 'Bearer ' + TOKEN)
        self.assertNotIn(TOKEN, repr(logs.output))
