"""Serial hook dispatch using the SDK handler registry."""
from __future__ import annotations

import asyncio
import inspect
import logging
from typing import Any

from astrbot.core.message import MessageChain
from astrbot.core.provider import ProviderRequest
from astrbot.core.star import context as star_context
from astrbot.core.star.filter import CommandFilter, CommandGroupFilter
from astrbot.core.star.star_handler import EventType, star_handlers_registry
from astrbot.core.utils import session_waiter
from .waking import WakingStage

logger = logging.getLogger(__name__)
_error_tasks: set[asyncio.Task] = set()


async def _outputs(value):
    if inspect.isawaitable(value):
        value = await value
    if inspect.isasyncgen(value):
        async for item in value:
            yield item
    elif inspect.isgenerator(value):
        for item in value:
            yield item
    else:
        yield value


async def call_handler(event, handler, *args, **kwargs):
    """Exhaust generators and apply every yielded result in order."""
    emitted = False
    async for item in _outputs(handler(event, *args, **kwargs)):
        emitted = True
        if isinstance(item, MessageChain) or (isinstance(item, str) and hasattr(event, 'set_result')):
            event.set_result(item)
            yield None
        else:
            yield item
    if not emitted:
        yield None


def _stopped(event):
    return bool(getattr(event, 'is_stopped', lambda: False)())


def _hook_args(fn, event, hook_type, args, kwargs):
    # Lifecycle hooks may declare only their payload, or no arguments at all.
    if hook_type in (EventType.OnAstrBotLoadedEvent, EventType.OnPlatformLoadedEvent,
                     EventType.OnPluginLoadedEvent, EventType.OnPluginUnloadedEvent,
                     EventType.OnPluginErrorEvent):
        signature = inspect.signature(fn)
        for variant in ((event, *args), args, (event,), ()):
            try:
                signature.bind(*variant, **kwargs)
            except TypeError:
                continue
            return variant
    return (event, *args)


class EventExecutor:
    def __init__(self, config=None, *, registry=None, guard=None, timeout=None, on_error=None):
        self.registry = star_handlers_registry if registry is None else registry
        self.waking = WakingStage(config)
        self.guard = guard
        self.timeout = timeout
        self.on_error = on_error

    async def _report(self, event, handler, exc):
        try:
            if self.on_error is not None:
                result = self.on_error(event, handler, exc)
                if inspect.isawaitable(result):
                    await result
            else:
                await self.dispatch(event, EventType.OnPluginErrorEvent, handler, exc)
        except Exception:
            logger.exception('Error notification failed')

    async def _invoke(self, event, hook_type, handler, args, kwargs):
        if self.guard:
            allowed = self.guard(event, handler)
            if inspect.isawaitable(allowed):
                allowed = await allowed
            if not allowed:
                return
        command = any(isinstance(f, (CommandFilter, CommandGroupFilter))
                      for f in handler.event_filters)
        if command and (prefix := event.get_extra('command_prefix')):
            # The registry's command filters accept '/' or no prefix. Keep the
            # original message intact for handlers and unrelated listeners.
            original = event.message_str
            try:
                event.message_str = original.lstrip().removeprefix(prefix).lstrip()
                matches = handler.filter_event(event)
            finally:
                event.message_str = original
        else:
            matches = handler.filter_event(event)
        if not matches:
            return
        fn = handler.handler
        params = _hook_args(fn, event, hook_type, args, kwargs)
        if params and params[0] is event:
            async for item in call_handler(event, fn, *params[1:], **kwargs):
                if isinstance(item, ProviderRequest):
                    event.set_extra('provider_request', item)
                    event.should_call_llm(True)
        else:
            async for item in _outputs(fn(*params, **kwargs)):
                if isinstance(item, MessageChain) and hasattr(event, 'set_result'):
                    event.set_result(item)
        return True  # Distinguish execution from a filter miss for dispatch observers.

    async def dispatch(self, event: Any, hook_type: EventType, *args, **kwargs) -> bool:
        if hook_type is EventType.AdapterMessageEvent:
            if await session_waiter.feed(event):
                event.stop_event()
                return True
            self.waking.process(event)
        if hook_type in (EventType.OnDecoratingResultEvent, EventType.OnAfterMessageSentEvent):
            # A reply carried over from dispatch can have STOP as its default.
            # Each result-processing stage must be allowed to run independently.
            result = getattr(event, 'get_result', lambda: None)()
            if result is not None and not getattr(event, '_force_stopped', False):
                result.continue_event()
        handlers = self.registry.get_handlers_by_event_type(
            hook_type, plugins_name=getattr(event, 'plugins_name', None))
        package_var = getattr(star_context, 'current_package', None)
        for handler in handlers:
            if hook_type is not EventType.OnPluginErrorEvent and _stopped(event):
                break
            package = handler.handler_module_path.split('.')[0]
            token = package_var.set(package) if package_var is not None else None
            try:
                timeout = handler.extras_configs.get('timeout', self.timeout)
                async with asyncio.timeout(timeout):
                    await self._invoke(event, hook_type, handler, args, kwargs)
            except Exception as exc:
                logger.error('Hook %s failed in %s (%s)', hook_type.name,
                             handler.handler_full_name, type(exc).__name__)
                if hook_type is not EventType.OnPluginErrorEvent:
                    task = asyncio.create_task(self._report(event, handler, exc))
                    _error_tasks.add(task)
                    task.add_done_callback(_error_tasks.discard)
            finally:
                if token is not None:
                    package_var.reset(token)
        return _stopped(event)


async def call_event_hook(event, hook_type: EventType, *args, **kwargs) -> bool:
    return await EventExecutor().dispatch(event, hook_type, *args, **kwargs)


__all__ = ['EventExecutor', 'call_event_hook', 'call_handler']
