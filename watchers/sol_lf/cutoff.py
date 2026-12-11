"""Exclusive measurement boundaries in Unix seconds (UTC)."""

POLICY = 'age_aware_v1'
DAY = 86400
HOUR = 3600


def cutoff_after_release(timestamp: int) -> int:
    """End of the first full UTC hour after (or starting at) release."""
    return ((timestamp + HOUR - 1) // HOUR + 1) * HOUR


def snapshot_window(release: int, as_of: int | None) -> tuple[str, int]:
    """A missing observation time denotes the legacy hour-only policy."""
    if as_of is not None and as_of - release > 7 * DAY:
        return 'deploy_day_close', (release // DAY + 1) * DAY
    return 'first_full_hour', cutoff_after_release(release)
