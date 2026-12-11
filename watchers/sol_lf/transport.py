"""Read-only, quota-accounted Solana calls. Provider secrets never enter job state."""
from __future__ import annotations

import hashlib
import http.client
import json
import logging
import time
from collections import OrderedDict
from email.utils import parsedate_to_datetime
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from .settings import GATEWAY_RPC, GET_SERVICES, Settings
from .slot_hint import from_rpc
from .transport_errors import ProviderError

RPC_METHODS = frozenset({'getSlot', 'getBlock', 'getBlocks', 'getBlocksWithLimit', 'getBlockTime',
                         'getTransaction', 'getSignaturesForAddress'})
MAX_BYTES = 32 * 1024 * 1024
CACHE_BYTES = 8 * 1024 * 1024
BLOCK_TIME_SLOTS = 1024
LOG = logging.getLogger(__name__)


class ExternalProxyOnly(ProxyHandler):
    def proxy_open(self, req, proxy, type):
        # A configured environment proxy must never receive internal credentials.
        if req.full_url == GATEWAY_RPC:
            return None
        return super().proxy_open(req, proxy, type)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # A redirect is neither an authorized host nor a debited second request.


def retry_delay(value: str | None) -> int:
    if value:
        try:
            return max(1, int(value) if value.isdecimal() else
                       int(parsedate_to_datetime(value).timestamp() - time.time()) + 1)
        except (TypeError, ValueError, OverflowError):
            pass
    return 30


class Transport:
    """One serial worker, bounded immutable-response cache and per-host pacing."""
    def __init__(self, settings: Settings):
        self.settings = settings
        self.open = build_opener(ExternalProxyOnly(), NoRedirect()).open
        self.host_rpm = settings.host_limits()
        self.next_at: dict[str, float] = {}
        self.cooldown: dict[str, float] = {}
        self.cache: OrderedDict[str, bytes] = OrderedDict()
        self.cache_size = 0
        # A multi-MB block must not evict cheap, reusable finalized slot timestamps.
        self.block_times: dict[str, int] = {}
        # Expiry (monotonic), finalized slot and chain timestamp; no mint-specific evidence.
        self.clock_seed: tuple[float, int, int] | None = None
        # Per transport/network, only cutoff -> slot; never reuse another mint's proof.
        self.cutoff_slots: dict[int, int] = {}

    def fetch(self, url: str, body: bytes | None) -> bytes:
        parts = urlsplit(url)
        host = parts.hostname or ''
        token = self.settings.gateway_token
        if token is not None:
            if body is not None and url != GATEWAY_RPC:
                raise ValueError('unsupported LF gateway POST target')
            if body is None and (parts.scheme != 'https' or parts.netloc not in GET_SERVICES or parts.fragment):
                raise ValueError('unsupported LF provider URL')
        wait = self.cooldown.get(host, 0) - time.monotonic()
        if wait > 0:
            raise ProviderError('provider_cooldown', int(wait) + 1)
        time.sleep(max(0, self.next_at.get(host, 0) - time.monotonic()))
        self.next_at[host] = time.monotonic() + 60 / self.host_rpm[host]
        req = Request(url, data=body, headers={'Content-Type': 'application/json',
                      'Accept': 'application/json', 'User-Agent': 'SignalScan-SolanaLF/1'})
        if token is not None and body is not None:
            req.add_unredirected_header('Authorization', f'Bearer {token}')
        try:
            with self.open(req, timeout=12) as response:
                data = response.read(MAX_BYTES + 1)
        except HTTPError as exc:
            exc.close()
            if exc.code in (429, 503, 529):
                delay = retry_delay(exc.headers.get('Retry-After'))
                self.cooldown[host] = time.monotonic() + delay
                raise ProviderError(f'http_{exc.code}', delay, exc.code) from None
            raise ProviderError(f'http_{exc.code}', status=exc.code) from None
        except (URLError, OSError, http.client.HTTPException):
            raise ProviderError('transport_unavailable') from None
        if len(data) > MAX_BYTES:
            raise ProviderError('response_too_large')
        return data

    def call(self, store, lease, url, method, params, kinds):
        # Chain, endpoint (possibly containing a key), and all params identify bytes;
        # only the digest, never the endpoint, goes into persistent accounting.
        key = hashlib.sha256(json.dumps(['sol', url, method, params], sort_keys=True,
                             separators=(',', ':')).encode()).hexdigest()
        cooling = self.cooldown.get(urlsplit(url).hostname, 0) > time.monotonic()
        stamp = self.block_times.get(key) if method == 'getBlockTime' else None
        source = 'cache' if stamp is not None or key in self.cache else 'cooldown' if cooling else 'wire_attempt'
        store.charge(lease, kinds, method, key, source)
        if stamp is not None:
            return stamp
        raw = self.cache.get(key)
        try:
            if raw is not None:
                self.cache.move_to_end(key)
            else:
                body = None if method == 'GET' else json.dumps(dict(jsonrpc='2.0', id=1,
                                                       method=method, params=params)).encode()
                raw = self.fetch(url, body)
            result = self._decode(url, method, raw)
        except ProviderError as exc:
            if str(exc) != 'provider_cooldown' and key not in self.cache:
                host = urlsplit(url).hostname
                label = host if host in GET_SERVICES or host in {'gateway', 'mainnet.helius-rpc.com',
                                                                  'api.mainnet-beta.solana.com'} else 'configured-rpc'
                LOG.warning('LF fetch failed host=%s method=%s status=%s', label,
                            method if method in RPC_METHODS or method == 'GET' else 'unknown', exc)
            raise
        if method == 'getBlockTime' and type(result) is int and result > 0:
            if len(self.block_times) >= BLOCK_TIME_SLOTS:
                del self.block_times[next(iter(self.block_times))]
            self.block_times[key] = result
        if (key not in self.cache and method in {'getTransaction', 'getBlock'}
                and result is not None and len(raw) <= CACHE_BYTES):
            while self.cache_size + len(raw) > CACHE_BYTES:
                self.cache_size -= len(self.cache.popitem(last=False)[1])
            self.cache[key] = raw
            self.cache_size += len(raw)
        return result

    def _decode(self, url, method, raw):
        try:
            obj = json.loads(raw)
        except (UnicodeError, ValueError, RecursionError):
            raise ProviderError('invalid_json') from None
        if method == 'GET':
            return obj
        if not isinstance(obj, dict):
            raise ProviderError('invalid_rpc_envelope')
        if self.settings.gateway_token is not None and (obj.get('jsonrpc') != '2.0' or
                type(obj.get('id')) is not int or obj['id'] != 1 or ('error' in obj) == ('result' in obj)):
            raise ProviderError('invalid_rpc_envelope')
        if 'result' not in obj or 'error' in obj:
            error = obj.get('error')
            code = error.get('code') if isinstance(error, dict) else None
            if type(code) is not int or not -(2**31) <= code < 2**31:
                raise ProviderError('invalid_rpc_envelope')
            if code in (429, -32429):
                self.cooldown[urlsplit(url).hostname] = time.monotonic() + 30
                raise ProviderError(f'rpc_{code}', 30)
            raise ProviderError(f'rpc_{code}')
        return obj['result']


class Job:
    def __init__(self, transport: Transport, store, lease):
        self.transport, self.store, self.lease = transport, store, lease
        self.m, self.phase, self.state, self.count = lease.mint, lease.phase, lease.state, lease.counts
        self.retry_after = 0

    def _call(self, url, method, params, kinds):
        try:
            return self.transport.call(self.store, self.lease, url, method, params, kinds)
        except ProviderError as exc:
            self.retry_after = max(self.retry_after, exc.retry_after)
            raise

    def rpc(self, method, params):
        if method not in RPC_METHODS or not isinstance(params, list):
            raise ValueError('unsupported LF RPC request')
        endpoints = self.transport.settings.rpc_urls
        for i, url in enumerate(endpoints):
            try:
                result = self._call(url, method, params, ['history'])
                # A pruned endpoint can return an empty page at a valid historical cursor.
                empty_history = method == 'getSignaturesForAddress' and isinstance(result, list) and not result
                if i == len(endpoints) - 1 or (result is not None and not empty_history):
                    return result
            except ProviderError:
                if i == len(endpoints) - 1:
                    raise

    def get(self, url: str, page: bool = False):
        p = urlsplit(url)
        if p.scheme != 'https' or p.netloc not in GET_SERVICES or p.fragment:
            raise ValueError('unsupported LF provider URL')
        historical = p.hostname == 'portal.sqd.dev' and '/timestamps/' in p.path
        kinds = ['history' if historical else 'discovery'] + (['page'] if page else [])
        try:
            return self._call(url, 'GET', None, kinds)
        except ProviderError:
            if not historical or not p.path.endswith('/block'):
                raise
            return {'block_number': from_rpc(self, int(p.path.split('/')[-2])), 'source': 'finalized_rpc_hint'}
