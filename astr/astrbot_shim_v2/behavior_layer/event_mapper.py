"""Bidirectional bridge events, using the SDK's filters, waiter and segment codecs."""
from collections import OrderedDict, deque
from contextvars import ContextVar
from datetime import datetime
from types import SimpleNamespace
from time import monotonic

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

    def remember(self, event, content=None):
        text = (content if isinstance(content, str) and content else event.message_str).strip()
        if not event.is_group_chat() or not text or text == '@某人':
            return
        limit = self.rules.defaults.get('group_window_size', 0)
        if not limit:
            return
        key = event.unified_msg_origin
        rows = self.windows.setdefault(key, OrderedDict())
        self.windows.move_to_end(key)
        if len(self.windows) > 512:
            self.windows.popitem(last=False)
        timestamp = event.message_obj.timestamp
        try:
            when = datetime.fromtimestamp(timestamp / 1000 if timestamp > 1e12 else timestamp)
            stamp = when.strftime(f"%Y-%m-%d 周{'一二三四五六日'[when.weekday()]} %H:%M:%S")
        except (ValueError, OSError, OverflowError):
            stamp = str(timestamp)
        sender = event.get_sender_id()
        prefix = f"[时间:{stamp}] {event.get_sender_name() or '群友'}(ID:{sender}): "
        rows[event.get_message_id() or str(event.created_at)] = (sender, text[:2000], prefix)
        while len(rows) > limit:
            rows.popitem(last=False)

    def recent(self, event):
        rows = self.windows.get(event.unified_msg_origin, {})
        return '\n'.join(prefix + text for key, (sender, text, prefix) in rows.items()
                         if key != event.get_message_id()
                         and (sender != event.get_sender_id() or text != event.message_str.strip()))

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

    async def reported(self, event, kind, *args):
        # Bound to the event, never the shared mapper (concurrent HTTP requests).
        reports = []
        event._dispatch_report = (kind, reports)
        try:
            await self.dispatch(event, kind, *args)
        finally:
            del event._dispatch_report
        return reports

    @staticmethod
    def grouped(reports):
        groups = {}
        for report in reports:
            name = report['plugin']
            row = groups.setdefault(name, dict(plugin=name, handlers=0, reports=[]))
            row['handlers'] += 1
            row['reports'].append(report)
        return list(groups.values())

    async def _invoke(self, event, hook_type, handler, args, kwargs):
        package = handler.handler_module_path.partition('.')[0]
        if package not in self.manager.loaded:
            return
        if hook_type is E.OnCallingFuncToolEvent and any(
                handler.handler == t['handler'] for t in llm_tools.values()):
            return  # @llm_tool also registers a hook, never execute it as an observer.
        commands = hook_type is E.AdapterMessageEvent and self.commands
        if not commands and not self.rules.allows(package, hook_type, event):
            return
        kind, reports = getattr(event, '_dispatch_report', (None, None))
        start = monotonic()
        executed = failed = False
        try:
            with self.manager.scope(package):
                if commands:
                    executed = await self.commands.invoke(event, handler, package)
                else:
                    executed = await super()._invoke(event, hook_type, handler, args, kwargs)
        except BaseException:
            failed = True
            raise
        finally:
            if kind is hook_type and (executed or failed or (commands and executed is not False)):
                name = self.rules.profile(package).get('wire_name', package)
                report = dict(plugin=name, handler=handler.handler_name, ok=not failed,
                              elapsedMs=round((monotonic() - start) * 1000, 2))
                if not executed and not failed:
                    report['skipped'] = True
                reports.append(report)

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
            reports = await self.reported(event, kind, response)
            await self.dispatch(event, E.OnAgentDoneEvent, wrapper(self.context, event))
            for package, item in list(self.manager.loaded.items()):
                if not self.rules.allows(package, kind, event):
                    continue
                for method in self.rules.profile(package).get('post_response_hooks', []):
                    with self.manager.scope(package):
                        await getattr(item.instance, method)(event, response)
            return dict(ok=True, completionText=response.completion_text, dispatched=self.grouped(reports))
        if kind in (E.OnDecoratingResultEvent, E.OnAfterMessageSentEvent):
            text = data.get('text', data.get('content', ''))
            event.set_result(event.llm_result(text).continue_event())
            reports = await self.reported(event, kind)
            result = event.get_result()
            return dict(ok=True, text=result.get_plain_text() if result else '', originalText=text,
                        reports=reports, dispatched=self.grouped(reports), blocked=event.is_stopped() or not result)
        if kind in (E.OnAgentBeginEvent, E.OnAgentDoneEvent) and not args:
            args = (wrapper(self.context, event),)
        await self.dispatch(event, kind, *args)
        return dict(ok=True, dispatched=True, **replies(event))
