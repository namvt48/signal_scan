"""Snapshot A's shared market owner without stopping any writer; verify legacy winners."""
import json
import shutil
import sqlite3
import sys
from pathlib import Path


SCALARS = "SELECT ca, genesis_bal FROM token_state WHERE chain='sol' AND genesis_bal IS NOT NULL"
METRICS = """SELECT ca, json_extract(response_json, '$.total') FROM metric_poll_cache
             WHERE chain='sol' AND kind='lf' AND json_type(response_json, '$.total') IN ('real','integer')"""


def readonly(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=10)


def backup(market: Path, state: Path, legacy: Path) -> None:
    dst = state / 'market.before.db'
    if dst.exists():
        raise SystemExit('Refusing to overwrite existing market snapshot')
    with readonly(market / 'market.db') as src, sqlite3.connect(dst) as copy:
        src.backup(copy, pages=1024)
        if copy.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
            raise SystemExit('Market snapshot quick_check failed')
        saved = copy.execute(f'SELECT count(*) FROM ({SCALARS})').fetchone()[0]
        if saved < 15446:
            raise SystemExit(f'Fewer than the observed 15446 saved scalars: {saved}')
    for key, cache in [('shared', market / 'nansen-cache.json'), ('A', legacy)]:
        shutil.copyfile(cache, state / f'{key}.before.json')  # owner writes by atomic rename
    print(f'Online backup: quick_check ok; {saved} saved Solana scalars')


def verify(market: Path, state: Path) -> None:
    with readonly(state / 'market.before.db') as old, readonly(market / 'market.db') as live:
        live.execute('BEGIN')
        if live.execute("SELECT value FROM settings WHERE key='solLfCacheReadyV1'").fetchone() != ('1',):
            raise SystemExit('Owner readiness marker missing')
        live.execute('SELECT sol_lf_json FROM token_state LIMIT 0')
        expected = dict(old.execute(SCALARS))
        saved = len(expected)
        for ca, value in old.execute(METRICS):
            expected.setdefault(ca, value)
        for key in ('shared', 'A'):
            cache = json.loads((state / f'{key}.before.json').read_bytes())
            for entry in cache['entries']:
                if entry['chain'] == 'sol' and entry.get('genesis_bal') is not None:
                    expected.setdefault(entry['ca'], entry['genesis_bal'])
        actual = dict(live.execute(SCALARS))
        changed = sum(actual.get(ca) != value for ca, value in expected.items())
        if changed:
            raise SystemExit(f'{changed} missing/changed Solana LF winners')
        print(f'Owner column+marker ready; {saved} original scalars, {len(expected)-saved} cache-only winners, '
              f'{len(actual)} total; 0 missing or changed')


if __name__ == '__main__':
    mode, root, stage, legacy_cache = sys.argv[1:]
    if mode == 'backup':
        backup(Path(root), Path(stage), Path(legacy_cache))
    elif mode == 'verify':
        verify(Path(root), Path(stage))
    else:
        raise SystemExit('Expected backup or verify')
