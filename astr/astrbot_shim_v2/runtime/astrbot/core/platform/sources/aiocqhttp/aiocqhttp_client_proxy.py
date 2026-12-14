"""An injected OneBot action transport with a closed default write policy."""
from __future__ import annotations

import inspect
from functools import partial
from typing import Any, Callable, Iterable


class AiocqhttpClientProxy:
    READ_ACTIONS = frozenset({
        'get_group_member_list', 'get_group_member_info', 'get_group_info',
        'get_msg', 'get_forward_msg',
    })

    def __init__(self, action_callback: Callable | None = None, *,
                 allowed_bot_actions: Iterable[str] = (), shadow_mode: bool = True):
        self._callback = action_callback
        self._allowed = frozenset(allowed_bot_actions or ())
        self._shadow = shadow_mode is not False

    async def call_action(self, action: str, **params: Any) -> Any:
        if not isinstance(action, str) or not action.isidentifier() or action.startswith('_'):
            raise ValueError('Invalid action name')
        if action not in self.READ_ACTIONS and (self._shadow or action not in self._allowed):
            raise PermissionError(f'Action disabled: {action}')
        if self._callback is None:
            raise RuntimeError('No action callback configured')
        # Select the calling convention before invoking. A failing write must never be retried.
        signature = inspect.signature(self._callback)
        try:
            signature.bind(action, **params)
        except TypeError:
            signature.bind(action, params)
            result = self._callback(action, params)
        else:
            result = self._callback(action, **params)
        return await result if inspect.isawaitable(result) else result

    def __getattr__(self, action: str):
        if action.startswith('_') or not action.isidentifier():
            raise AttributeError(action)
        return partial(self.call_action, action)


__all__ = ['AiocqhttpClientProxy']
