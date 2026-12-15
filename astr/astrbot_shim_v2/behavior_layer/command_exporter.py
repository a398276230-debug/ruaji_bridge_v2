"""Command metadata and execution use the same filter objects as the SDK."""
import inspect
import shlex

from astrbot.core.pipeline.context_utils import call_handler, EventExecutor
from astrbot.core.star.filter import CommandFilter, CommandGroupFilter, PermissionTypeFilter
from astrbot.core.star.star_handler import EventType as E


def command_filter(handler):
    return next((f for f in handler.event_filters if isinstance(f, (CommandFilter, CommandGroupFilter))), None)


def names(f):
    result = f.get_complete_command_names()
    if isinstance(f, CommandFilter):
        result += [f'{parent} {name}'.strip() for parent in f.parent_command_names for name in sorted(f.alias)]
    return result


def bind(fn, event, text):
    params = list(inspect.signature(fn).parameters.values())[1:]
    tokens = shlex.split(text)
    args, kwargs = [event], {}
    for i, p in enumerate(params):
        if p.kind == p.VAR_POSITIONAL:
            args.extend(tokens)
            break
        if not tokens or p.kind == p.VAR_KEYWORD:
            continue
        value = tokens.pop(0)
        if i == len(params) - 1 and tokens:
            value = ' '.join([value, *tokens])
        annotation = p.annotation
        convert = {'int': int, 'float': float, int: int, float: float}.get(annotation)
        if convert:
            value = convert(value)
        elif annotation in ('bool', bool):
            if value.lower() not in ('true', 'false', '1', '0'):
                raise ValueError('Expected boolean')
            value = value.lower() in ('true', '1')
        if p.kind == p.KEYWORD_ONLY:
            kwargs[p.name] = value
        else:
            args.append(value)
    return inspect.signature(fn).bind(*args, **kwargs)


class CommandExporter:
    def __init__(self, mapper, storage):
        self.mapper = mapper
        self.storage = storage
        mapper.commands = self

    def handlers(self):
        return self.mapper.registry.get_handlers_by_event_type(E.AdapterMessageEvent)

    def list_commands(self):
        rows = []
        for h in self.handlers():
            f = command_filter(h)
            if not f:
                continue
            command, *aliases = names(f)
            permission = next((p.permission_type.value for p in h.event_filters
                               if isinstance(p, PermissionTypeFilter)), 'member')
            rows.append(dict(pluginId=h.handler_module_path.split('.')[0], command=command,
                             aliases=aliases, permission=permission, desc=h.desc,
                             group=isinstance(f, CommandGroupFilter)))
        return rows

    async def invoke(self, event, handler, package):
        f = command_filter(handler)
        if not self.mapper.rules.allows(package, E.AdapterMessageEvent, event, command=bool(f)):
            return False
        if not f:
            return await EventExecutor._invoke(self.mapper, event, E.AdapterMessageEvent, handler, (), {})
        prefix = event.get_extra('command_prefix')
        if not prefix:
            return
        original = event.message_str
        text = original.lstrip().removeprefix(prefix).strip()
        match = next((name for name in names(f) if text == name or
                      (text.startswith(name) and text[len(name):len(name)+1].isspace())), None)
        if not match:
            return
        try:
            event.message_str = text
            if isinstance(f, CommandGroupFilter) and any(c.filter(event) for c in f.sub_command_filters):
                return
            if not handler.filter_event(event):
                return
            for parent in self.handlers():
                group = command_filter(parent)
                if (isinstance(group, CommandGroupFilter) and parent.star is handler.star and
                        any(match.startswith(n + ' ') for n in names(group)) and not parent.filter_event(event)):
                    return
        finally:
            event.message_str = original
        try:
            bound = bind(handler.handler, event, text[len(match):].strip())
        except (TypeError, ValueError):
            event.set_result('参数错误 /' + match)
            return
        async for _ in call_handler(event, handler.handler, *bound.args[1:], **bound.kwargs):
            pass
        return True

    async def check_reply_gate(self, payload):
        event = self.mapper.build(payload)
        checked = []
        for key, item in list(self.mapper.manager.loaded.items()):
            profile = self.mapper.rules.profile(key)
            method = profile.get('reply_preflight_method')
            if not method or not self.mapper.rules.allows(key, E.OnWaitingLLMRequestEvent, event):
                continue
            checked.append(key)
            with self.mapper.manager.scope(key):
                fn = getattr(item.instance, method, None)
                result = fn(event) if fn else self.storage.check(profile.get('storage_guardian'), event)
                if inspect.isawaitable(result):
                    result = await result
            if not result['allowed']:
                return dict(ok=True, checked=checked, **result)
        return dict(ok=True, checked=checked, allowed=True, reason='allowed')
