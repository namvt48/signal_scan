"""Bounded HTTP discovery lanes; the journal stores heights, never inferred freshness."""

from __future__ import annotations

from dataclasses import dataclass


# The head is already confirmation-adjusted. Older discoveries are for history,
# even during replay of a once-recent lane after an outage.
RECENT_BLOCKS = 32
MAX_RECENT_AGE_SECONDS = 300


@dataclass(frozen=True)
class Lane:
    name: str
    cursor: str
    live_cursor: str
    live_from: str
    origin: str


LOGS = Lane("logs", "last_block", "live_log_block", "live_log_from", "log_scan_from")
TX = Lane("tx", "last_tx_block", "live_tx_block", "live_tx_from", "tx_scan_from")


@dataclass(frozen=True)
class Scan:
    field: str
    start: int
    end: int
    units: int | None
    historical: bool = False


def plan(lane, state, first, head, limit, width, durable):
    """Return bounded work and scheduling metadata (never a scanned watermark).

    A shadow scan is safe only with persistent candidate/outbox deduplication.
    Anchor BEFORE I/O, so a failed first fetch, restart or advancing head cannot
    skip a failed block. The original cursor always walks from the oldest gap.
    """
    if first > head:
        return [], {}
    anchor = state.get(lane.live_from)
    live = state.get(lane.live_cursor)
    if not durable or (anchor is None and head - first < RECENT_BLOCKS):
        return [Scan(lane.cursor, first, head, limit)], {}
    changes = {}
    if anchor is None:
        # Start close enough to reach the confirmed head in one live slice.
        lookback = min(RECENT_BLOCKS, width * max(1, limit - 1))
        anchor = max(first, head - lookback + 1)
        changes[lane.live_from] = anchor
    live_next = anchor if live is None else max(anchor, live + 1)
    if first >= anchor and first >= live_next:
        # The contiguous scanner already covers the live frontier. A successful
        # scan here advances both; do not fetch the same range twice.
        return [Scan(lane.cursor, first, head, limit)], changes
    # Keep historical work to one unit so a deep backlog cannot monopolize the
    # next head check. The live slice can use the rest of the configured budget.
    history = Scan(lane.cursor, first, min(head, live_next - 1), 1, historical=True)
    if live_next > head:
        return [history], changes
    recent = Scan(lane.live_cursor, live_next, head, max(1, limit - 1))
    if limit == 1:
        turn = f"{lane.name}_history_next"
        history_next = state.get(turn, False)
        changes[turn] = not history_next
        return [history if history_next else recent], changes
    return [recent, history], changes


def provenance(block, confirmed_head):
    return "cursor" if confirmed_head is not None and 0 <= confirmed_head - block < RECENT_BLOCKS else "historical"


def progress(lane, state, head, enabled, outcomes):
    cursor = state.get(lane.cursor)
    anchor = state.get(lane.live_from) if enabled else None
    live = state.get(lane.live_cursor) if anchor is not None else cursor if enabled else None
    mode = "disabled" if not enabled else "separate" if anchor is not None else "shared"
    return {
        "mode": mode,
        "cursor": cursor,
        "backlog_blocks": max(0, head - cursor) if enabled and head is not None and cursor is not None else None,
        "live_from": anchor,
        "live_cursor": live,
        "live_backlog_blocks": max(0, head - live) if head is not None and live is not None else None,
        "outcome": outcomes if enabled else "disabled",
    }
