"""Find a nearby finalized slot when the timestamp index is unavailable.

The returned slot is a search hint. Only verified transactions or a finalized
parent/child time bracket can establish the actual release/cutoff.
"""
from __future__ import annotations

import time

from .transport_errors import ProviderError


def from_rpc(job, stamp: int) -> int:
    hints = job.state.setdefault('slot_hints', {})
    seen = hints.setdefault(str(stamp), {})
    if not seen:
        launch = job.state.get('origin') or {}
        slot, block_time = launch.get('slot'), launch.get('time')
        if type(slot) is int and slot >= 0 and type(block_time) is int and block_time > 0:
            # The finalized origin already binds this slot to its block time.
            seen[str(slot)] = block_time
        else:
            # Registry launch times can differ by minutes. Reuse the nearest
            # finalized observation of this job, not a registry's estimated slot.
            nearest = min((item for samples in hints.values() for item in samples.items()),
                          key=lambda item: abs(item[1] - stamp), default=None)
            if nearest is None:
                _seed_from_tip(job, seen, stamp)
            else:
                seen[nearest[0]] = nearest[1]
    for probes_left in range(6, -1, -1):
        pairs = sorted(((int(k), t) for k, t in seen.items()), key=lambda pair: abs(pair[1] - stamp))
        slot, block_time = pairs[0]
        delta = stamp - block_time
        if abs(delta) <= 1:
            return slot
        if not probes_left:
            break  # Check the sixth observation, but never dispatch a seventh probe.
        # Initial guess: ~400 ms/slot. Re-estimate with observed spacing; no
        # acceptance based on this approximation or on the local wall clock.
        step = delta * 5 // 2
        other = next(((s, t) for s, t in pairs[1:] if t != block_time and (s-slot)*(t-block_time)>0), None)
        if other:
            s, t = other
            step = delta * (s - slot) // (t - block_time)
        guess = max(0, slot + (step or (1 if delta > 0 else -1)))
        if str(guess) in seen or len(seen) >= 9:
            break
        _sample(job, seen, guess)
    raise ProviderError('timestamp_hint_unresolved')


def _seed_from_tip(job, seen: dict, target: int) -> None:
    seed = job.transport.clock_seed
    if seed is not None:
        expires, slot, chain_time = seed
        if time.monotonic() < expires and target <= chain_time:
            seen[str(slot)] = chain_time
            return
    slot = _sample(job, seen, job.rpc('getSlot', [{'commitment': 'finalized'}]))
    job.transport.clock_seed = (time.monotonic() + 3600, slot, seen[str(slot)])


def _sample(job, seen: dict, slot: int) -> int:
    if type(slot) is not int or slot < 0:
        raise ProviderError('invalid_slot_hint')
    try:
        stamp = job.rpc('getBlockTime', [slot])
    except ProviderError as exc:
        if not exc.is_slot_unavailable:
            raise
        stamp = None  # A missing block is not a timestamp. Sample a finalized neighbour.
    if stamp is None:
        slots = job.rpc('getBlocksWithLimit', [slot, 1, {'commitment': 'finalized'}])
        if not slots or type(slots[0]) is not int or slots[0] < slot:
            raise ProviderError('timestamp_history_gap')
        slot = slots[0]
        stamp = job.rpc('getBlockTime', [slot])
    if type(stamp) is not int or stamp <= 0:
        raise ProviderError('timestamp_history_gap')
    seen[str(slot)] = stamp
    return slot
