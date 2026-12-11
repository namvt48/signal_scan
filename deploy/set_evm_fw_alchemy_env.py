#!/usr/bin/env python3
"""Activate the shadow producer without copying secrets off the production host."""

import os
import re
import stat
import tempfile
from pathlib import Path

SOURCE = Path('/opt/fomo-wallet-watch/alchemy-fallback.env')
TARGET = Path('/root/signal-scan-gateway/gateway.env')
HOSTS = {'BASE': 'base-mainnet', 'BSC': 'bnb-mainnet', 'ETH': 'eth-mainnet', 'ROBINHOOD': 'robinhood-mainnet'}
ASSIGN = re.compile(r'^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=(.*)$')


def settings(text: str) -> dict[str, str]:
    return {m[1]: m[2].strip().strip('\"\'') for line in text.splitlines() if (m := ASSIGN.match(line))}


def shadow_env(source: str, target: str) -> str:
    """Select exactly one known Alchemy endpoint per chain. Never evaluate an env file."""
    source_values, current = settings(source), settings(target)
    updates = {'EVM_FW_MODE': 'shadow', 'EVM_FW_RPC_DISCOVERY': '1'}
    for chain, host in HOSTS.items():
        allowed = re.compile(rf'https://{host}\.g\.alchemy\.com/v2/[a-zA-Z0-9_-]+')
        choices = [url for url in re.split(r'[,\s]+', source_values.get(f'{chain}_RPC_URL', '')) if allowed.fullmatch(url)]
        if len(choices) != 1:
            raise ValueError(f'{chain}: expected one verified Alchemy endpoint')
        updates[f'EVM_FW_{chain}_RPC_URL'] = choices[0]
    for name, default in [('EVM_FW_ALCHEMY_DAILY_CU', '600000'), ('EVM_FW_INTERVAL_MS', '10800000')]:
        value = current.get(name, default)
        if not re.fullmatch(r'\d{1,12}', value) or (name.endswith('_MS') and int(value) == 0):
            raise ValueError(f'invalid numeric {name}')
        updates[name] = value
    kept = [line for line in target.splitlines() if not ((m := ASSIGN.match(line)) and m[1] in updates)]
    return '\n'.join([*kept, *(f'{name}={value}' for name, value in updates.items())]) + '\n'


def main() -> None:
    for path in (SOURCE, TARGET):
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            raise ValueError(f'{path.name} must be a root-owned private regular file')
    old = TARGET.read_text()
    new = shadow_env(SOURCE.read_text(), old)
    if new != old:
        fd, name = tempfile.mkstemp(dir=TARGET.parent, prefix='.evm-fw-')
        try:
            with os.fdopen(fd, 'w') as out:
                out.write(new)
                out.flush()
                os.fsync(out.fileno())
            os.replace(name, TARGET)
        finally:
            Path(name).unlink(missing_ok=True)
    print('FW producer: 4 private Alchemy endpoints, shadow mode; reader and watcher routing unchanged')


if __name__ == '__main__':
    main()
