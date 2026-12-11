"""Compute a separate historical LF subtotal, never the Nansen score."""
from __future__ import annotations

import time

from . import origin, reserve
from .cutoff import POLICY, cutoff_after_release as cutoff_after_release, snapshot_window
from .settings import validate_mint
from .store import AlreadyStored, BudgetExceeded, RULE_VERSION, Store
from .transport import Job, ProviderError, Transport


def _measurement_window(store: Store, job: Job, now: int) -> tuple[dict, int]:
    state = job.state
    if not state and not job.count:
        # Pin before any provider read. Already-started hour-only jobs keep their
        # original rule, even if discovery or reserve proof is still incomplete.
        state.update(cutoffPolicy=POLICY, cutoffAsOfUTCSeconds=now)
        store.checkpoint(job.lease)
    state['rule'] = RULE_VERSION
    launch, cutoff = state.get('origin'), state.get('cutoff')
    if launch is not None and cutoff is not None:
        return launch, cutoff
    if launch is None:
        launch = state['origin'] = origin.discover(job)
    if cutoff is None:
        resolution, cutoff = snapshot_window(launch['time'], state.get('cutoffAsOfUTCSeconds'))
        state['cutoff'] = cutoff
        if 'cutoffPolicy' in state:
            state['cutoffResolution'] = resolution
    store.checkpoint(job.lease)
    return launch, cutoff


def _incomplete(store: Store, job: Job, reason: str) -> None:
    lease = job.lease
    # Retain proof checkpoints from optional branches; an error is not a zero.
    result = job.state.get('reserve', {}).get('result') or job.state.get('result')
    if result:
        job.state['result'] = result
    numeric = result is not None and result.get('totalUnits') is not None
    if job.phase == 'fast':
        status = 'partial_pending' if numeric else 'backfill'
        delay = job.retry_after
    else:
        status = 'partial_pending' if numeric else 'blocked'
        delay = max(job.retry_after, min(3600, 30 * 2 ** min(lease.attempts, 7)))
    stop = job.phase == 'backfill' and (reason == 'budget_exhausted' or lease.attempts >= 12)
    store.finish(lease, status, reason, None if stop else int(time.time()) + delay)


def _recover_publication(store: Store, mint: str | None) -> bool:
    # Verified work is terminal in the shadow DB, even if the worker died
    # before its market commit. Recovery needs no lease or new provider debit.
    pending = store.unpublished_mint(mint)
    if pending is None:
        return False
    row = store.show(pending)
    if row['accepted'] is not None:  # Another worker acknowledged this outbox row first.
        return True
    snapshot = public_result(dict(row, status=row['work_status'], reason=None, next_at=None))
    store.publish(snapshot)
    return True


def process_one(store: Store, transport: Transport, mint: str | None = None) -> bool:
    if mint is not None and (snapshot := store.market_result(mint)) is not None:
        store.remember(snapshot)
        return False
    if _recover_publication(store, mint):
        return True
    now = int(time.time())
    lease = store.claim(now, mint)
    if lease is None:
        return False
    if mint is None and (snapshot := store.market_result(lease.mint)) is not None:
        store.remember(snapshot)
        return True
    job = Job(transport, store, lease)
    try:
        try:
            validate_mint(job.m)
        except ValueError:
            store.finish(lease, 'blocked', 'invalid_mint', None)
            return True
        launch, cutoff = _measurement_window(store, job, now)
        if cutoff > int(time.time()):
            store.finish(lease, 'waiting_cutoff', None, cutoff)
            return True
        result = reserve.measure(job, launch)
        job.state['result'] = result
        if result['totalUnits'] is not None and not result['pending']:
            store.finish(lease, 'verified_subtotal', None, None)
            _recover_publication(store, lease.mint)
        else:
            _incomplete(store, job, ';'.join(result['pending'][:6]) or 'incomplete_proof')
    except AlreadyStored as exc:
        store.remember(exc.snapshot)
    except BudgetExceeded:
        _incomplete(store, job, 'budget_exhausted')
    except (origin.OriginUnknown, reserve.ReserveUnknown) as exc:
        _incomplete(store, job, exc.reason)
    except ProviderError as exc:
        _incomplete(store, job, str(exc))
    return True


def public_result(row: dict) -> dict:
    if row.get('accepted') is not None:
        return row['accepted']
    state = row['state']
    result = state.get('result') or {}
    metadata = ({'cutoffPolicy': state['cutoffPolicy'], 'cutoffAsOfUTCSeconds': state['cutoffAsOfUTCSeconds'],
                 'cutoffResolution': state.get('cutoffResolution')} if 'cutoffPolicy' in state else {})
    return {'chain': 'sol', 'mint': row['mint'], 'rule': RULE_VERSION,
            'status': row['status'], 'phase': row['phase'], 'reason': row['reason'],
            'retryAt': row['next_at'], 'counts': row['counts'],
            **metadata, 'cutoffExclusiveUTCSeconds': state.get('cutoff'), 'origin': state.get('origin'),
            'poolUnits': result.get('poolUnits'), 'mayhemUnits': result.get('mayhemUnits'),
            'totalUnits': result.get('totalUnits'), 'coverage': result.get('coverage', 'unknown'),
            'pending': result.get('pending', []), 'evidence': result or None}
