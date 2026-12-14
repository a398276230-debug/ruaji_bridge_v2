"""Bidirectional bridge events, using the SDK's filters, waiter and segment codecs."""
from collections import OrderedDict, deque
from contextvars import ContextVar
from types import SimpleNamespace

from astrbot.core.agent.run_context import ContextWrapper
from astrbot.core.astr_agent_context import AstrAgentContext
from astrbot.core.message import MessageChain
from astrbot.core.pipeline.context_utils import EventExecutor
from astrbot.core.pipeline.waking import WakingStage
from astrbot.core.provider import LLMResponse
from astrbot.core.star.register import llm_tools
from astrbot.core.star.star_handler import EventType as E

EVENTS = {
    'host.ready': E.OnAstrBotLoadedEvent, 'platform.loaded': E.OnPlatformLoadedEvent,
    'plugin.loaded': E.OnPluginLoadedEvent, 'plugin.unloaded': E.OnPluginUnloadedEvent,
    'plugin.error': E.OnPluginErrorEvent, 'message.received': E.AdapterMessageEvent,
    'context.waiting': E.OnWaitingLLMRequestEvent, 'context.enrich': E.OnLLMRequestEvent,
    'agent.begin': E.OnAgentBeginEvent, 'agent.done': E.OnAgentDoneEvent,
    'tool.calling': E.OnCallingFuncToolEvent, 'tool.using': E.OnUsingLLMToolEvent,
    'tool.respond': E.OnLLMToolRespondEvent, 'llm.response': E.OnLLMResponseEvent,
    'result.decorate': E.OnDecoratingResultEvent, 'message.sent': E.OnAfterMessageSentEvent,
}
NAMES = {kind: key for key, kind in EVENTS.items()}
startup = ContextVar('startup', default=False)


def wrapper(context, event):
    return ContextWrapper(context=AstrAgentContext(context=context, event=event))


def replies(event):
    chains = [*event.sent_chains, *event.result_history]
    return {'reply': '\n'.join(c.get_plain_text() for c in chains),
            'replySegments': [part for c in chains for part in c.to_segments()]}


class EventMapper(EventExecutor):
    def __init__(self, manager, rules, timeout=20):
        self.manager = manager
        self.context = manager.context
        self.rules = rules
        self.errors = deque(maxlen=100)
        self.windows = OrderedDict()
        self.commands = None
        super().__init__(self.context.get_config(), timeout=timeout)
        manager.listeners.append(self.lifecycle)

    def build(self, payload):
        data = {**payload, **(payload.get('payload') or {})}
        incoming = {**data, **(data.get('inbound') or {})}
        event = self.context.platform.build_event(incoming, self.context.get_self_id())
        event.set_extra('_bridge_trigger_type', data.get('triggerType', data.get('trigger_type', '')))
        event.set_extra('is_final_pass', data.get('isFinalPass', True))
        event.set_extra('correlation_id', data.get('correlationId'))
        WakingStage(self.context.get_config(event.unified_msg_origin)).process(event)
        return event

    def remember(self, event):
        if not event.is_group_chat() or not event.message_str:
            return
        limit = self.rules.defaults.get('group_window_size', 0)
        if not limit:
            return
        key = event.unified_msg_origin
        rows = self.windows.setdefault(key, OrderedDict())
        self.windows.move_to_end(key)
        if len(self.windows) > 512:
            self.windows.popitem(last=False)
        rows[event.get_message_id() or str(event.created_at)] = (
            f'{event.get_sender_name()}: {event.message_str[:2000]}')
        while len(rows) > limit:
            rows.popitem(last=False)

    def recent(self, event):
        rows = self.windows.get(event.unified_msg_origin, {})
        return '\n'.join(text for key, text in rows.items() if key != event.get_message_id())

    @staticmethod
    def serialize(kind, event):
        if not hasattr(event, 'get_messages'):
            return {'event': NAMES[kind], 'payload': vars(event)}
        return dict(event=NAMES[kind], sessionId=event.session.to_session_id(),
                    messageId=event.get_message_id(), userId=event.get_sender_id(),
                    groupId=event.get_group_id(), isPrivate=event.is_private_chat(),
                    text=event.message_str, segments=MessageChain(event.get_messages()).to_segments(),
                    triggerType=event.get_extra('_bridge_trigger_type'))

    async def lifecycle(self, name, data):
        token = startup.set(name in ('platform.loaded', 'host.ready', 'plugin.loaded'))
        try:
            await self.dispatch(SimpleNamespace(**data), EVENTS[name])
        finally:
            startup.reset(token)

    async def _invoke(self, event, hook_type, handler, args, kwargs):
        package = handler.handler_module_path.partition('.')[0]
        if package not in self.manager.loaded:
            return
        if hook_type is E.OnCallingFuncToolEvent and any(
                handler.handler == t['handler'] for t in llm_tools.values()):
            return  # @llm_tool also registers a hook, never execute it as an observer.
        with self.manager.scope(package):
            if hook_type is E.AdapterMessageEvent and self.commands:
                return await self.commands.invoke(event, handler, package)
            if self.rules.allows(package, hook_type, event):
                await super()._invoke(event, hook_type, handler, args, kwargs)

    async def _report(self, event, handler, exc):
        self.errors.append((handler.handler_full_name, type(exc).__name__))
        await super()._report(event, handler, exc)

    async def handle(self, name, payload, *args):
        kind = EVENTS[name]
        if name.startswith(('host.', 'platform.', 'plugin.')):
            await self.lifecycle(name, payload)
            return {'ok': True}
        data = {**payload, **(payload.get('payload') or {})}
        if data.get('origin') == 'shim' or data.get('selfGenerated'):
            return {'ok': True, 'dispatched': False}
        if kind is E.OnAfterMessageSentEvent and data.get('status', 'success') != 'success':
            return {'ok': True, 'dispatched': False}
        event = self.build(data)
        if kind is E.AdapterMessageEvent:
            self.remember(event)
        if kind is E.OnLLMResponseEvent:
            response = LLMResponse(completion_text=data.get('completionText', data.get('text', '')))
            await self.dispatch(event, kind, response)
            await self.dispatch(event, E.OnAgentDoneEvent, wrapper(self.context, event))
            for package, item in list(self.manager.loaded.items()):
                if not self.rules.allows(package, kind, event):
                    continue
                for method in self.rules.profile(package).get('post_response_hooks', []):
                    with self.manager.scope(package):
                        await getattr(item.instance, method)(event, response)
            return {'ok': True, 'completionText': response.completion_text}
        if kind in (E.OnDecoratingResultEvent, E.OnAfterMessageSentEvent):
            text = data.get('text', data.get('content', ''))
            event.set_result(event.llm_result(text).continue_event())
            await self.dispatch(event, kind)
            result = event.get_result()
            return dict(ok=True, text=result.get_plain_text() if result else '', originalText=text,
                        blocked=event.is_stopped() or not result)
        if kind in (E.OnAgentBeginEvent, E.OnAgentDoneEvent) and not args:
            args = (wrapper(self.context, event),)
        await self.dispatch(event, kind, *args)
        return dict(ok=True, dispatched=True, **replies(event))
