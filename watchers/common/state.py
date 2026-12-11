"""State bền: cursor/watermark của feed + heartbeat beacon cho watchdog.

Tách từ scripts/wallet_watch.py (T7) — dời nguyên văn.
"""

import copy
import json
import os
import tempfile
import threading
import time
from contextlib import nullcontext

from watchers.common.config import HERE

# Liveness beacon cho watchdog.sh: block feed touch mỗi block kể cả khi không có
# trade (feed chết ⇒ mtime đứng ⇒ watchdog restart sau 300s).
HEARTBEAT = os.path.join(HERE, "heartbeat")
MONITOR_HEARTBEAT = os.environ.get(
    "MONITOR_HEARTBEAT_PATH", "/root/signal-scan-monitor/heartbeats/wallet"
)


def _beat() -> None:
    """Touch watchdog beacon and its private monitor mirror."""
    for path in (HEARTBEAT, MONITOR_HEARTBEAT):
        if not path:
            continue
        try:
            open(path, "w").close()
        except OSError:
            pass


STATE_PATH = os.path.join(HERE, "wallet_watch_state.json")

_save_lock = threading.Lock()
_state_dirty = False
_last_flush_mono = 0.0
_debounced_mode = False


def set_debounced_mode(enabled: bool) -> None:
    """Enable debounced background flushing during long-running WS daemon mode."""
    global _debounced_mode
    with _save_lock:
        _debounced_mode = bool(enabled)


def is_debounced_mode() -> bool:
    return _debounced_mode


def mark_state_dirty() -> None:
    global _state_dirty
    with _save_lock:
        _state_dirty = True


def load_state():
    try:
        return json.load(open(STATE_PATH))
    except Exception:
        return {"wallets": {}}


def save_state(st) -> None:
    global _state_dirty, _last_flush_mono
    directory = os.path.dirname(os.path.abspath(STATE_PATH))
    fd, tmp = tempfile.mkstemp(
        prefix=os.path.basename(STATE_PATH) + ".",
        suffix=".tmp",
        dir=directory,
    )
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(st, f, separators=(",", ":"))
        os.replace(tmp, STATE_PATH)
        with _save_lock:
            _state_dirty = False
            _last_flush_mono = time.monotonic()
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def request_state_save(st) -> None:
    """Mark state dirty in debounced daemon mode, or save immediately otherwise."""
    if _debounced_mode:
        mark_state_dirty()
    else:
        save_state(st)


def flush_state_if_dirty(st, state_lock=None, *, force: bool = False, min_interval_s: float = 5.0) -> bool:
    """Persist a snapshot of ``st`` if dirty and interval elapsed (or forced).

    Snapshots ``st`` briefly under ``state_lock`` then serializes & writes to disk
    OUTSIDE ``state_lock`` so live trade processing is never blocked by disk I/O.
    """
    global _state_dirty, _last_flush_mono
    with _save_lock:
        if not _state_dirty:
            return False
        now = time.monotonic()
        if not force and (now - _last_flush_mono) < min_interval_s:
            return False
        _state_dirty = False
    with state_lock if state_lock is not None else nullcontext():
        snapshot = copy.deepcopy(st)
    try:
        save_state(snapshot)
        return True
    except Exception:
        with _save_lock:
            _state_dirty = True
        raise
