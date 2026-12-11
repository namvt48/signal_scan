"""Solana LF shadow lifecycle: partial is not final, and retries are never free."""
import json
import tempfile
import time
import unittest
from dataclasses import replace
from io import BytesIO
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

from watchers.sol_lf import worker
from watchers.sol_lf.reserve_history import signature_page
from watchers.sol_lf.settings import Settings, validate_mint
from watchers.sol_lf.store import BudgetExceeded, Store
from watchers.sol_lf.transport import Job, ProviderError, Transport

MINT = 'So11111111111111111111111111111111111111112'


class ShadowWorkerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.cfg = Settings(root/'source.db', root/'shadow.db', ('https://main.invalid', 'https://archive.invalid'))
        self.store = Store(str(self.cfg.database))
        self.addCleanup(self.store.close)
        self.store.admit(MINT)
        self.net = Transport(self.cfg)

    def test_future_cutoff_schedules_without_measuring(self):
        now = int(time.time())
        origin = {'time': now, 'vault': 'not-yet-measured'}
        with patch.object(worker.origin, 'discover', return_value=origin), patch.object(worker.reserve, 'measure') as measure:
            self.assertTrue(worker.process_one(self.store, self.net, MINT))
        row = self.store.show(MINT)
        self.assertEqual(row['status'], 'waiting_cutoff')
        self.assertEqual(row['next_at'], worker.cutoff_after_release(now))
        self.assertIsNone(worker.public_result(row)['totalUnits'])
        measure.assert_not_called()
        self.assertFalse(worker.process_one(self.store, self.net, MINT))
        self.assertEqual(worker.cutoff_after_release(7200), 10800)
        self.assertEqual(worker.cutoff_after_release(7201), 14400)

    def test_partial_backfills_without_changing_origin_or_dropping_dust(self):
        launch = {'time': 3600, 'vault': 'first-vault'}
        dust = {'poolUnits': '0.000000003', 'totalUnits': '0.000000003', 'pending': ['registry_pool:x']}
        recovered = {'totalUnits': '834412547.305772096', 'pending': [], 'coverage': 'partial'}
        with patch.object(worker.origin, 'discover', return_value=launch) as find, patch.object(
                worker.reserve, 'measure', side_effect=[dust, recovered]):
            worker.process_one(self.store, self.net, MINT)
            first = self.store.show(MINT)
            self.assertEqual((first['status'], first['state']['result']), ('partial_pending', dust))
            worker.process_one(self.store, self.net, MINT)
            find.assert_called_once()
        last = worker.public_result(self.store.show(MINT))
        self.assertEqual((last['status'], last['totalUnits'], last['coverage']),
                         ('verified_subtotal', recovered['totalUnits'], 'partial'))

    def test_age_threshold_and_utc_midnight_at_exact_release(self):
        week = 7 * 86400
        for stamp, age, cutoff, resolution in (
            (86400, week - 1, 90000, 'first_full_hour'),
            (86400, week, 90000, 'first_full_hour'),
            (86400, week + 1, 172800, 'deploy_day_close'),
            (86399, week + 1, 86400, 'deploy_day_close'),
        ):
            with self.subTest(stamp=stamp, age=age), tempfile.TemporaryDirectory() as tmp:
                store = Store(str(Path(tmp) / 'job.db'))
                self.addCleanup(store.close)
                store.admit(MINT)
                with patch('time.time', return_value=stamp + age), patch.object(
                    worker.origin, 'discover', return_value={'time': stamp}
                ), patch.object(worker.reserve, 'measure', return_value={'totalUnits': '0', 'pending': []}):
                    worker.process_one(store, self.net, MINT)
                snapshot = worker.public_result(store.show(MINT))
                self.assertEqual((snapshot['cutoffExclusiveUTCSeconds'], snapshot['cutoffResolution'],
                                  snapshot['cutoffAsOfUTCSeconds'], snapshot['cutoffPolicy']),
                                 (cutoff, resolution, stamp + age, 'age_aware_v1'))

    def test_crash_before_origin_does_not_reclassify_mint_on_retry(self):
        release, first = 86400, 86400 * 8
        with patch('time.time', return_value=first), patch.object(worker.origin, 'discover',
                                                                  side_effect=RuntimeError('worker died')):
            with self.assertRaisesRegex(RuntimeError, 'worker died'):
                worker.process_one(self.store, self.net, MINT)
        with patch('time.time', return_value=first + 3600), patch.object(
            worker.origin, 'discover', return_value={'time': release}
        ), patch.object(worker.reserve, 'measure', return_value={'totalUnits': '0', 'pending': []}):
            worker.process_one(self.store, self.net, MINT)
        snapshot = worker.public_result(self.store.show(MINT))
        self.assertEqual((snapshot['cutoffAsOfUTCSeconds'], snapshot['cutoffResolution'],
                          snapshot['cutoffExclusiveUTCSeconds']), (first, 'first_full_hour', 90000))

    def test_legacy_checkpoints_preserve_proven_origin_cutoff_and_debits(self):
        for saved_cutoff in (None, 14400):
            with self.subTest(saved_cutoff=saved_cutoff), tempfile.TemporaryDirectory() as tmp:
                store = Store(str(Path(tmp) / 'job.db'))
                self.addCleanup(store.close)
                store.admit(MINT)
                lease = store.claim(100, MINT)
                lease.state['origin'] = {'time': 3600}
                if saved_cutoff is not None:
                    lease.state['cutoff'] = saved_cutoff
                store.charge(lease, ['history'], 'getBlock', 'prior-proof')
                store.finish(lease, 'backfill', 'history_gap', 200)
                with patch.object(worker.origin, 'discover', side_effect=AssertionError('origin re-read')), patch.object(
                    worker.reserve, 'measure', return_value={'totalUnits': '0', 'pending': []}
                ):
                    worker.process_one(store, self.net, MINT)
                snapshot = worker.public_result(store.show(MINT))
                self.assertEqual((snapshot['counts'], snapshot['cutoffExclusiveUTCSeconds'], snapshot['totalUnits']),
                                 ({'history': 1}, saved_cutoff or 7200, '0'))
                self.assertNotIn('cutoffPolicy', snapshot)

    def test_archive_and_exact_cache_both_debit_before_returning(self):
        lease = self.store.claim(int(time.time()), MINT)
        job = Job(self.net, self.store, lease)
        options = {'commitment': 'finalized', 'maxSupportedTransactionVersion': 1}
        response = json.dumps({'result': {'version': 1}}).encode()
        # Only archive has the original slot. Second invocation incurs both
        # primary lookup and archive cache hit, even though one call hits wire.
        with patch.object(self.net, 'fetch', side_effect=[b'{"result":null}', response, b'{"result":null}']) as fetch:
            self.assertEqual(job.rpc('getBlock', [3, options]), {'version': 1})
            self.assertEqual(job.rpc('getBlock', [3, dict(reversed(list(options.items())))]), {'version': 1})
            self.assertEqual(fetch.call_count, 3)
        self.assertEqual(self.store.show(MINT)['counts']['history'], 4)
        with patch.object(self.net, 'fetch', return_value=b'{"result":{"different":true}}') as fetch:
            self.assertEqual(job.rpc('getBlock', [3, dict(options, transactionDetails='signatures')]), {'different': True})
            fetch.assert_called_once()

    def test_slot_time_survives_large_receipts_without_hiding_budget_or_archive_miss(self):
        job = Job(self.net, self.store, self.store.claim(int(time.time()), MINT))
        with patch('watchers.sol_lf.transport.CACHE_BYTES', 32), patch('watchers.sol_lf.transport.BLOCK_TIME_SLOTS', 2), patch.object(
                self.net, 'fetch', side_effect=[b'{"result":null}', b'{"result":100}', b'{"result":101}',
                                               b'{"result":"abcdefghijklmnopq"}', b'{"result":102}', b'{"result":103}']) as wire:
            self.assertEqual(job.rpc('getBlockTime', [1]), 100)  # archive only
            self.assertEqual(job.rpc('getBlockTime', [1]), 101)  # now available on primary
            job.rpc('getBlock', [5, {'commitment': 'finalized'}])
            self.assertEqual(job.rpc('getBlockTime', [1]), 101)  # block did not evict timestamp
            self.assertEqual(job.rpc('getBlockTime', [2]), 102)
            self.assertEqual(job.rpc('getBlockTime', [1]), 101)
            self.assertEqual(job._call(self.cfg.rpc_urls[1], 'getBlockTime', [1], ['history']), 103)
            self.assertEqual(wire.call_count, 6)
        self.assertEqual(self.store.show(MINT)['counts']['history'], 8)

    def test_rate_limit_in_rpc_envelope_cools_only_that_host(self):
        lease = self.store.claim(int(time.time()), MINT)
        for code in (429, -32429):
            with self.subTest(code=code), patch('watchers.sol_lf.transport.time') as clock:
                clock.monotonic.return_value = 100.0
                net = Transport(self.cfg)
                job = Job(net, self.store, lease)
                with patch.object(net, 'open', side_effect=[BytesIO(json.dumps({'error': {'code': code}}).encode()),
                                                          BytesIO(b'{"result":101}'), BytesIO(b'{"result":102}')]) as wire:
                    self.assertEqual(job.rpc('getBlockTime', [1]), 101)
                    with self.assertRaisesRegex(ProviderError, 'provider_cooldown'):
                        job._call(self.cfg.rpc_urls[0], 'getBlockTime', [2], ['history'])
                    clock.monotonic.return_value = 130.0
                    self.assertEqual(job.rpc('getBlockTime', [2]), 102)
                    self.assertEqual(wire.call_count, 3)

    def test_empty_primary_signature_page_recovers_same_cursor_from_archive(self):
        job = Job(self.net, self.store, self.store.claim(int(time.time()), MINT))
        page = [{'signature': 'before-cutoff', 'slot': 91, 'err': None}]
        with patch.object(self.net, 'fetch', side_effect=[b'{"result":[]}', json.dumps({'result': page}).encode()]) as fetch:
            self.assertEqual(signature_page(job, MINT, 'exclusive', 5), page)
        params = [MINT, {'commitment': 'finalized', 'before': 'exclusive', 'limit': 5}]
        requests = [(url, json.loads(body)) for (url, body), _ in fetch.call_args_list]
        self.assertEqual([(url, req['method'], req['params']) for url, req in requests],
                         [(url, 'getSignaturesForAddress', params) for url in self.cfg.rpc_urls])
        self.assertEqual(self.store.show(MINT)['counts']['history'], 2)

    def test_signature_fallback_stops_at_usable_page_or_last_endpoint(self):
        lease = self.store.claim(int(time.time()), MINT)
        signatures = 'getSignaturesForAddress'
        page = [{'signature': 'present', 'slot': 91, 'err': None}]
        for method, urls, result, attempts in (
                (signatures, self.cfg.rpc_urls, page, 1),
                (signatures, self.cfg.rpc_urls[:1], [], 1),
                (signatures, self.cfg.rpc_urls, [], 2),
                ('getBlocks', self.cfg.rpc_urls, [], 1)):
            with self.subTest(method=method, endpoints=len(urls), result=result):
                net = Transport(replace(self.cfg, rpc_urls=urls))
                params = [10, 12] if method == 'getBlocks' else [MINT, {'limit': 5}]
                with patch.object(net, 'fetch', return_value=json.dumps({'result': result}).encode()) as fetch:
                    self.assertEqual(Job(net, self.store, lease).rpc(method, params), result)
                self.assertEqual([call.args[0] for call in fetch.call_args_list], list(urls[:attempts]))

    def test_empty_page_propagates_archive_failure(self):
        job = Job(self.net, self.store, self.store.claim(int(time.time()), MINT))
        with patch.object(self.net, 'fetch', side_effect=[b'{"result":[]}', ProviderError('http_429', 30)]):
            with self.assertRaisesRegex(ProviderError, 'http_429'):
                signature_page(job, MINT, 'exclusive', 5)
        self.assertEqual(job.retry_after, 30)
        self.assertEqual(self.store.show(MINT)['counts']['history'], 2)

    def test_empty_page_does_not_dispatch_archive_without_budget(self):
        lease = self.store.claim(int(time.time()), MINT)
        for i in range(23):
            self.store.charge(lease, ['history'], 'getBlock', str(i))
        with patch.object(self.net, 'fetch', return_value=b'{"result":[]}') as fetch:
            with self.assertRaises(BudgetExceeded):
                signature_page(Job(self.net, self.store, lease), MINT, 'exclusive', 5)
        self.assertEqual([call.args[0] for call in fetch.call_args_list], [self.cfg.rpc_urls[0]])
        self.assertEqual(self.store.show(MINT)['counts']['history'], 24)

    def test_provider_failures_never_become_zero_or_leak_endpoint(self):
        with patch.object(worker.origin, 'discover', side_effect=ProviderError('http_429', 30)):
            worker.process_one(self.store, self.net, MINT)
        row = worker.public_result(self.store.show(MINT))
        self.assertIsNone(row['totalUnits'])
        self.assertEqual(row['reason'], 'http_429')
        self.assertNotIn('http://', json.dumps(row))

    def test_failed_index_resolves_cutoff_hint_with_two_history_calls_left(self):
        lease = self.store.claim(int(time.time()), MINT)
        for i in range(22):
            self.store.charge(lease, ['history'], 'getBlock', str(i))
        job = Job(self.net, self.store, lease)
        job.state['origin'] = {'slot': 1000, 'time': 5000}

        def archive(url, body):
            if body is None:
                raise ProviderError('http_529', 25, 529)
            req = json.loads(body)
            self.assertEqual(req['method'], 'getBlockTime')
            stamp = 5000 + (req['params'][0] - 1000) * 2 // 5
            return json.dumps({'result': stamp}).encode()

        with patch.object(self.net, 'fetch', side_effect=archive):
            hint = job.get('https://portal.sqd.dev/datasets/solana-mainnet/timestamps/5060/block')
        self.assertEqual(hint, {'block_number': 1150, 'source': 'finalized_rpc_hint'})
        self.assertEqual(self.store.show(MINT)['counts']['history'], 24)
        self.assertNotIn('boundary', job.state)

    def test_second_launch_hint_uses_prior_probe_with_two_history_calls_left(self):
        lease = self.store.claim(int(time.time()), MINT)
        for i in range(22):
            self.store.charge(lease, ['history'], 'getBlock', str(i))
        job = Job(self.net, self.store, lease)
        job.state['slot_hints'] = {'4990': {'100': 4600, '1000': 5000}, '7000': {'6000': 7000}}
        with patch.object(self.net, 'fetch', side_effect=[ProviderError('http_529', 25, 529),
                                                          b'{"result":5060}']) as fetch:
            hint = job.get('https://portal.sqd.dev/datasets/solana-mainnet/timestamps/5060/block')
        req = json.loads(fetch.call_args.args[1])
        self.assertEqual((req['method'], req['params']), ('getBlockTime', [1150]))
        self.assertEqual(hint, {'block_number': 1150, 'source': 'finalized_rpc_hint'})
        self.assertEqual(self.store.show(MINT)['counts']['history'], 24)
        self.assertNotIn('origin', job.state)
        self.assertNotIn('boundary', job.state)

    def test_unavailable_interpolated_slot_uses_observed_neighbour_time(self):
        from types import SimpleNamespace
        from unittest.mock import Mock, call
        from watchers.sol_lf.slot_hint import from_rpc

        state = {'origin': {'slot': 1000, 'time': 5000}}
        rpc = Mock(side_effect=[ProviderError('rpc_-32009'), [1152], 5061])
        self.assertEqual(from_rpc(SimpleNamespace(state=state, rpc=rpc), 5060), 1152)
        self.assertEqual(rpc.call_args_list, [call('getBlockTime', [1150]),
                         call('getBlocksWithLimit', [1150, 1, {'commitment': 'finalized'}]),
                         call('getBlockTime', [1152])])
        self.assertEqual(state['slot_hints']['5060'], {'1000': 5000, '1152': 5061})
        self.assertNotIn('boundary', state)

    def test_time_probe_cooldown_does_not_request_a_neighbour(self):
        from types import SimpleNamespace
        from unittest.mock import Mock
        from watchers.sol_lf.slot_hint import from_rpc

        rpc = Mock(side_effect=ProviderError('http_429', 30, 429))
        job = SimpleNamespace(state={'origin': {'slot': 1000, 'time': 5000}}, rpc=rpc)
        with self.assertRaisesRegex(ProviderError, 'http_429'):
            from_rpc(job, 5060)
        rpc.assert_called_once_with('getBlockTime', [1150])

    def test_sixth_observation_is_checked_without_a_seventh_probe(self):
        from types import SimpleNamespace
        from watchers.sol_lf.slot_hint import from_rpc

        # Recorded CYPHERCAT search. Its sixth finalized sample landed on the requested second.
        stamp = 1789749417
        for offset in (0, 1, 2):
            with self.subTest(offset=offset):
                times = {460408730: 1792751251, 446401928: 1789207359, 448544346: 1789857411,
                         448188423: 1789762518, 448139283: 1789749383, 448139410: stamp + offset}
                calls = []

                def sample(method, params):
                    self.assertEqual(method, 'getBlockTime')
                    calls.append(params[0])
                    return times[params[0]]

                job = SimpleNamespace(state={'slot_hints': {str(stamp): {'476574793': 1796215842}}}, rpc=sample)
                if offset <= 1:
                    self.assertEqual(from_rpc(job, stamp), 448139410)
                else:
                    with self.assertRaisesRegex(ProviderError, 'timestamp_hint_unresolved'):
                        from_rpc(job, stamp)
                self.assertEqual(calls, list(times))

    def test_separate_jobs_share_only_a_live_finalized_network_clock(self):
        from types import SimpleNamespace
        from unittest.mock import Mock
        from watchers.sol_lf.slot_hint import from_rpc

        def resolve(target, replies):
            rpc = Mock(side_effect=replies)
            job = SimpleNamespace(transport=self.net, state={}, rpc=rpc)
            slot = from_rpc(job, target)
            self.assertEqual(set(job.state), {'slot_hints'})
            return slot, [c.args for c in rpc.call_args_list]

        with patch('watchers.sol_lf.slot_hint.time.monotonic', return_value=10):
            self.assertEqual(resolve(5000, [1001, 5000])[0], 1001)
            self.assertEqual(resolve(4990, [4990]), (976, [('getBlockTime', [976])]))
            self.assertEqual(resolve(5010, [1026, 5010])[1][0][0], 'getSlot')
        with patch('watchers.sol_lf.slot_hint.time.monotonic', return_value=3610):
            self.assertEqual(resolve(5000, [1031, 5012, 5000])[1][0][0], 'getSlot')

    def test_service_pacing_is_shared_by_host_but_independent_across_services(self):
        cfg = Settings.from_env({'SOL_LF_RPC_URL': 'https://node.invalid/primary',
                                 'SOL_LF_ARCHIVE_RPC_URL': 'https://node.invalid/archive',
                                 'SOL_LF_REQUESTS_PER_MINUTE': '20', 'SOL_LF_ARCHIVE_RPM': '4',
                                 'SOL_LF_GECKO_RPM': '6', 'SOL_LF_DEXSCREENER_RPM': '300'})
        net = Transport(cfg)
        gecko, dex = 'https://api.geckoterminal.com', 'https://api.dexscreener.com'
        now = 100.0
        sent = []

        def sleep(seconds):
            nonlocal now
            now += seconds

        def send(request, timeout):
            sent.append(now)
            return BytesIO(b'[]')

        with patch('watchers.sol_lf.transport.time') as clock, patch.object(net, 'open', side_effect=send):
            clock.monotonic.side_effect = lambda: now
            clock.sleep.side_effect = sleep
            for url in (gecko + '/one', dex, dex, gecko + '/two', *cfg.rpc_urls):
                net.fetch(url, None)
        self.assertEqual(sent, [100, 100, 103, 110, 110, 125])

    def test_provider_cooldown_blocks_wire_until_retry_after_without_stalling_other_hosts(self):
        gecko, dex = 'https://api.geckoterminal.com', 'https://api.dexscreener.com'
        for status in (429, 503, 529):
            with self.subTest(status=status), patch('watchers.sol_lf.transport.time') as clock:
                net = Transport(self.cfg)
                clock.monotonic.return_value = 100.0
                responses = [HTTPError(gecko, status, 'busy', {'Retry-After': '20'}, None),
                             BytesIO(b'dex'), BytesIO(b'recovered')]
                with patch.object(net, 'open', side_effect=responses) as wire:
                    with self.assertRaises(ProviderError) as first:
                        net.fetch(gecko, None)
                    self.assertEqual(first.exception.retry_after, 20)
                    clock.monotonic.return_value = 119.0
                    with self.assertRaisesRegex(ProviderError, 'provider_cooldown'):
                        net.fetch(gecko, None)
                    self.assertEqual(net.fetch(dex, None), b'dex')
                    clock.monotonic.return_value = 120.0
                    self.assertEqual(net.fetch(gecko, None), b'recovered')
                    self.assertEqual(wire.call_count, 3)

    def test_rpm_settings_reject_invalid_values_and_bound_public_rpc(self):
        for service, value in [('RPC', '0'), ('GECKO', '11'), ('JUPITER', '31'),
                               ('DEXSCREENER', '301'), ('ARCHIVE', 'nan')]:
            name = f'SOL_LF_{service}_RPM'
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, name):
                Settings.from_env({name: value})
        limits = Settings.from_env({'SOL_LF_REQUESTS_PER_MINUTE': '600', 'SOL_LF_RPC_RPM': '600'}).host_limits()
        self.assertEqual(limits['api.mainnet-beta.solana.com'], 240)

    def test_mints_paths_and_env_limits(self):
        self.assertEqual(validate_mint(MINT), MINT)
        for s in ('SOL', '0'*44, '1'*44):
            with self.assertRaises(ValueError):validate_mint(s)
        for env in ({'SOL_LF_SOURCE_DB':'x','SOL_LF_STATE_DB':'x'}, {'SOL_LF_REQUESTS_PER_MINUTE':'0'},
                    {'SOL_LF_RPC_URL':'http://external.invalid'}, {'SOL_LF_RPC_URL':'https://user:secret@example.org'}):
            with self.assertRaises(ValueError):Settings.from_env(env)
        self.assertNotIn('secret', repr(Settings.from_env({'SOL_LF_RPC_URL':'https://example.org/?key=secret'})))
