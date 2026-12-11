"""Run with python3 -m watchers.sol_lf. No implicit deployment or scoring."""
from __future__ import annotations

import argparse
import json
import time

from .settings import Settings, validate_mint
from .store import LeaseLost, Store
from .transport import Transport
from .worker import process_one, public_result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Solana LF from finalized historical balances')
    cmds = parser.add_subparsers(dest='cmd', required=True)
    for name in ('calculate', 'show'):
        cmds.add_parser(name).add_argument('mint', type=validate_mint)
    cmds.add_parser('run', help='continuously reconcile Solana tracked CAs and run due jobs')
    args = parser.parse_args(argv)
    settings = Settings.from_env()
    store = Store(str(settings.database), market=settings.market or settings.source,
                  optional_market=settings.market is None and args.cmd != 'run')
    try:
        if args.cmd == 'run':
            return run_forever(settings, store)
        if args.cmd == 'calculate':
            store.admit(args.mint)
            transport = Transport(settings)
            # One fast attempt and at most one already-due backfill. Never reset or
            # busy-wait through a future cutoff, a lease or provider Retry-After.
            if process_one(store, transport, args.mint):
                row = store.show(args.mint)
                if row['phase'] == 'backfill' and row['next_at'] is not None:
                    process_one(store, transport, args.mint)
        elif (snapshot := store.market_result(args.mint)) is not None:
            print(json.dumps(snapshot, separators=(',', ':'), allow_nan=False))
            return 0
        row = store.show(args.mint)
        if not row:
            print(json.dumps({'chain': 'sol', 'mint': args.mint, 'status': 'not_admitted'}))
            return 1
        snapshot = public_result(row)
        print(json.dumps(snapshot, separators=(',', ':'), allow_nan=False))
        return 0 if args.cmd == 'show' or snapshot['status'] in {'verified_subtotal', 'stored_lf'} else 2
    finally:
        store.close()


def run_forever(settings: Settings, store: Store) -> int:
    transport = Transport(settings)
    reconcile_at = 0.0
    while True:
        if time.monotonic() >= reconcile_at:
            store.reconcile(str(settings.source))
            reconcile_at = time.monotonic() + settings.poll_seconds
        try:
            worked = process_one(store, transport)
        except LeaseLost:
            continue
        if not worked:
            time.sleep(min(settings.poll_seconds, max(0.1, reconcile_at - time.monotonic())))


if __name__ == '__main__':
    raise SystemExit(main())
