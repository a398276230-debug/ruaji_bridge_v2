"""Non-blocking confirmation callbacks for successive incoming events."""
from __future__ import annotations

import asyncio
import logging
from contextvars import Context
from functools import wraps
from typing import Any

logger = logging.getLogger(__name__)
_WAITERS: list[SessionController] = []


def _key(event):
    session = (getattr(event, 'unified_msg_origin', None) or getattr(event, 'session_id', None)
               or getattr(event, 'get_session_id', lambda: '')())
    sender = getattr(event, 'get_sender_id', lambda: getattr(event, 'sender_id', ''))()
    return str(session or ''), str(sender or '')


class SessionController:
    def __init__(self, callback, event, timeout, record_history_chains):
        self.callback = callback
        self.key = _key(event)
        self.stopped = False
        self.history_chains = []
        self._record = record_history_chains
        self._timeout = float(timeout)
        self._loop = asyncio.get_running_loop()
        self._timer = None
        self.keep()

    def stop(self) -> None:
        self.stopped = True
        if self in _WAITERS:
            _WAITERS.remove(self)
        if self._timer:
            self._timer.cancel()
            self._timer = None

    def keep(self, timeout=None, reset_timeout=False) -> None:
        if self.stopped:
            return
        if self._timer is None or reset_timeout or timeout is not None:
            if self._timer:
                self._timer.cancel()
            delay = self._timeout if timeout is None else float(timeout)
            self._timer = self._loop.call_later(max(0, delay), self.stop, context=Context())
        if self not in _WAITERS:
            _WAITERS.append(self)

    def get_history_chains(self):
        return list(self.history_chains)


def _prune():
    for waiter in list(_WAITERS):
        if waiter._loop.is_closed() or waiter._timer.when() <= waiter._loop.time():
            waiter.stop()


def session_waiter(timeout: float = 30, record_history_chains: bool = True, **kwargs):
    def decorate(fn):
        @wraps(fn)
        async def register(event: Any) -> None:
            _prune()
            SessionController(fn, event, timeout, record_history_chains)
        return register
    return decorate


async def feed(event: Any) -> bool:
    """Consume one matching waiter. A callback can call keep() to wait again."""
    _prune()
    key = _key(event)
    loop = asyncio.get_running_loop()
    for waiter in list(_WAITERS):
        if waiter._loop is not loop or waiter.key != key:
            continue
        _WAITERS.remove(waiter)
        try:
            if waiter._record:
                waiter.history_chains.append(getattr(event, 'get_messages', lambda: [])())
            await waiter.callback(waiter, event)
        except asyncio.CancelledError:
            waiter.stop()
            raise
        except Exception:
            waiter.stop()
            logger.exception('Session callback failed')
        finally:
            if waiter not in _WAITERS:
                waiter.stop()
        return True
    return False


def pending_count() -> int:
    _prune()
    return len(_WAITERS)


def clear() -> None:
    for waiter in list(_WAITERS):
        waiter.stop()


__all__ = ['SessionController', 'session_waiter', 'feed', 'pending_count', 'clear']
