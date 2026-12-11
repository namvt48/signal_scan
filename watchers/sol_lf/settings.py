"""Configuration for the opt-in Solana LF shadow worker; no global env reads."""
from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

GATEWAY_ORIGIN = 'http://gateway:8130'
GATEWAY_RPC = f'{GATEWAY_ORIGIN}/v1/solana/lf-rpc'
GATEWAY_RPM = 60

# Service: (local default RPM, maximum configurable RPM). Unknown upstream
# quotas use an operational default, not a claimed provider guarantee.
RATE_POLICY = {
    'RPC': (30, 600), 'ARCHIVE': (30, 600), 'SQD': (10, 600),
    'PUMP': (10, 600), 'JUPITER': (20, 30), 'RAYDIUM': (10, 600),
    'GECKO': (8, 10), 'DEXSCREENER': (30, 300),
    'METEORA': (10, 600),
}
GET_SERVICES = {
    'portal.sqd.dev': 'SQD', 'frontend-api-v3.pump.fun': 'PUMP',
    'api.jup.ag': 'JUPITER', 'launch-mint-v1.raydium.io': 'RAYDIUM',
    'api.geckoterminal.com': 'GECKO', 'api.dexscreener.com': 'DEXSCREENER',
    'dlmm.datapi.meteora.ag': 'METEORA', 'damm-v2.datapi.meteora.ag': 'METEORA',
}


@dataclass(frozen=True)
class Settings:
    source: Path
    database: Path
    rpc_urls: tuple[str, ...] = field(repr=False)
    requests_per_minute: int = 30
    poll_seconds: int = 30
    service_rpm: Mapping[str, int] = field(default_factory=dict)
    market: Path | None = None
    gateway_token: str | None = field(default=None, repr=False)

    def host_limits(self) -> dict[str, int]:
        limits: dict[str, int] = {}

        def register(host: str, service: str) -> None:
            rpm = self.service_rpm.get(service, RATE_POLICY[service][0])
            limits[host] = min(limits.get(host, self.requests_per_minute), rpm)

        for host, service in GET_SERVICES.items():
            register(host, service)
        if self.gateway_token is not None:
            limits['gateway'] = min(self.requests_per_minute, self.service_rpm.get('RPC', GATEWAY_RPM), GATEWAY_RPM)
            return limits
        for url, service in zip(self.rpc_urls, ('RPC', 'ARCHIVE')):
            host = urlsplit(url).hostname
            if host:
                register(host, service)
                if host == 'api.mainnet-beta.solana.com':
                    limits[host] = min(limits[host], 240)  # 40 requests per method per 10s.
        return limits

    @classmethod
    def from_env(cls, env: Mapping[str, str] = os.environ) -> Settings:
        def number(name: str, default: int, maximum: int) -> int:
            try:
                n = int(env.get(name, str(default)))
            except ValueError:
                raise ValueError(f'{name} must be an integer') from None
            if not 1 <= n <= maximum:
                raise ValueError(f'{name} must be in [1, {maximum}]')
            return n

        source = Path(env.get('SOL_LF_SOURCE_DB', 'server/data/signal_scan.db')).expanduser().resolve()
        database = Path(env.get('SOL_LF_STATE_DB', 'server/data/solana-lf-shadow.db')).expanduser().resolve()
        if source == database or (source.exists() and database.exists() and source.samefile(database)):
            raise ValueError('SOL_LF_STATE_DB must not point to SOL_LF_SOURCE_DB')
        configured_market = env.get('SOL_LF_MARKET_DB') or env.get('MARKET_DB_PATH')
        market = Path(configured_market).expanduser().resolve() if configured_market else None
        if market and (market == database or (market.exists() and database.exists() and market.samefile(database))):
            raise ValueError('LF market and state must be different files')
        urls, token = _rpc_config(env)
        rpc_default = GATEWAY_RPM if token is not None else RATE_POLICY['RPC'][0]
        return cls(source, database, urls, number('SOL_LF_REQUESTS_PER_MINUTE', rpc_default, 600),
                   number('SOL_LF_POLL_SECONDS', 30, 3600),
                   {svc: number(f'SOL_LF_{svc}_RPM', rpc_default if svc == 'RPC' else default, maximum)
                    for svc, (default, maximum) in RATE_POLICY.items()}, market, token)


def _rpc_config(env: Mapping[str, str]) -> tuple[tuple[str, ...], str | None]:
    if 'SOL_LF_GATEWAY_URL' in env or 'SOL_LF_GATEWAY_TOKEN' in env:
        if env.get('SOL_LF_GATEWAY_URL') != GATEWAY_ORIGIN:
            raise ValueError('SOL_LF_GATEWAY_URL must be the internal gateway origin')
        token = env.get('SOL_LF_GATEWAY_TOKEN', '')
        if not token or not all('!' <= c <= '~' for c in token):
            raise ValueError('SOL_LF_GATEWAY_TOKEN must be a nonempty header-safe token')
        return (GATEWAY_RPC,), token

    primary = env.get('SOL_LF_RPC_URL', 'https://api.mainnet-beta.solana.com')
    fallback = env.get('SOL_LF_ARCHIVE_RPC_URL', '')
    urls = tuple(dict.fromkeys((primary, fallback) if fallback else (primary,)))
    for url in urls:
        parts = urlsplit(url)
        local = parts.hostname in {'localhost', '127.0.0.1', '::1'}
        if (not parts.hostname or parts.username or parts.password or parts.fragment or
                not (parts.scheme == 'https' or (local and parts.scheme == 'http'))):
            raise ValueError('RPC endpoint requires HTTPS (HTTP allowed for loopback only)')
    return urls, None


def validate_mint(mint: str) -> str:
    """Reject symbols, URLs and noncanonical base58 addresses before admission."""
    alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
    if 32 <= len(mint) <= 44 and all(c in alphabet for c in mint):
        n = 0
        for c in mint:
            n = n * 58 + alphabet.index(c)
        if len(mint) - len(mint.lstrip('1')) + (n.bit_length() + 7) // 8 == 32:
            return mint
    raise ValueError('expected a 32-byte base58 Solana mint address')
