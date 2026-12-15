"""Bridge v2 and stdio MCP wire contracts, including the standalone World Info mount."""
import asyncio
import shlex
from collections import OrderedDict
from time import monotonic

from aiohttp import web
from astrbot.core.star.star_handler import EventType
from behavior_layer.event_mapper import replies
from lorebook_service import LorebookMessage, LorebookService, LorebookStore, build_lorebook_tools
from lorebook_service.http_routes import mount_routes

from .contracts import body, fail


def _elapsed(start):
    return round((monotonic() - start) * 1000, 2)


def _object(value, key):
    if value is None:
        return {}
    if not isinstance(value, dict):
        fail(400, 'invalid_payload', f'{key} 必须是对象')
    return value


def _envelope(data):
    # PluginRegistry flattens subscriptions. Replay clients also send EventBus envelopes.
    inner = _object(data.pop('payload', None), 'payload')
    return {**data, **inner}


def _message(data):
    inbound = _object(data.get('inbound'), 'inbound')
    msg = {**data, **inbound}
    msg.pop('inbound', None)
    if 'payload' in msg:
        fail(400, 'invalid_payload', '事件信封不能重复嵌套')
    flags = _object(msg.get('flags'), 'flags')
    for name in ('isAtBot', 'isNameCall', 'isAtOthers'):
        if name in msg:
            flags = {**flags, name: msg[name]}
    # PermissionTypeFilter must see the SDK's configured admin identities. A role
    # in a forwarded message (including a OneBot group role) cannot grant access.
    msg['role'] = 'member'
    msg['flags'] = {**flags, 'role': 'member', 'isAdmin': False, 'isOwner': False}
    if not msg.get('userName'):
        msg['userName'] = msg.get('displayName') or msg.get('card') or msg.get('nickname')
    if not msg.get('userId'):
        msg['userId'] = msg.get('senderId') or msg.get('sender_id')
    if not msg.get('selfId'):
        msg['selfId'] = msg.get('robotId')
    if not msg.get('raw') and isinstance(msg.get('rawMessage'), dict):
        msg['raw'] = msg['rawMessage']
    for key in ('text', 'content', 'userText', 'completionText', 'completion_text', 'systemPrompt'):
        if msg.get(key) is not None and not isinstance(msg[key], str):
            fail(400, 'invalid_payload', f'{key} 必须是字符串')
    for key in ('isPrivate', 'is_private', 'isFinalPass', 'requireFavour'):
        if key in msg and not isinstance(msg[key], bool):
            fail(400, 'invalid_payload', f'{key} 必须是布尔值')
    return msg


def _build(layer, msg):
    try:
        return layer.events.build(msg)
    except (TypeError, ValueError, OverflowError):
        fail(400, 'invalid_message', '缺少有效的会话标识或消息格式不正确')


def _lore_message(event, msg):
    # Persist the bare QQ number. LorebookService supplies the group/private prefix.
    raw = _object(msg.get('raw'), 'raw')
    if 'generationType' in msg:
        raw = {**raw, 'generationType': msg['generationType']}
    return LorebookMessage(session_id=event.get_session_id(), is_private=event.is_private_chat(),
                           message_id=event.get_message_id(), content=msg.get('content') or event.message_str,
                           text=event.message_str, raw=raw)


def _mount_lorebook(app, runtime):
    store = LorebookStore(runtime.settings.paths.data_dir)
    mount_routes(app, store)
    context = runtime.manager.context
    tools = build_lorebook_tools(store)
    registry = context.llm_tools
    if any(registry.get_tool(t.name) is not None for t in tools):
        raise ValueError('World Info tool name already registered')
    # Use the SDK's raw-call adapter so dict results remain structured. ToolBridge
    # supplies the same filters, hooks and live manifest as for plugin tools.
    for tool in tools:
        context.register_llm_tool(tool.name, tool.parameters, tool.description, tool.handler)

    async def cleanup(_app):
        # The store closes every connection in its own transaction context.
        for tool in tools:
            if getattr(registry.get_tool(tool.name), 'handler', None) is tool.handler:
                context.unregister_llm_tool(tool.name)

    app.on_cleanup.append(cleanup)
    return LorebookService(store)


def _command_text(data, msg, prefixes):
    command = data.get('command') or data.get('text') or msg.get('text') or msg.get('content')
    if not isinstance(command, str) or not command.strip():
        fail(400, 'invalid_command', '缺少命令文本')
    command = command.strip()
    if not any(command.startswith(p) for p in prefixes if p):
        if not prefixes or command.startswith(('/', '#')):
            fail(400, 'invalid_command', '未启用该命令前缀')
        command = prefixes[0] + command
    args = data.get('args', '')
    if isinstance(args, list):
        args = shlex.join(map(str, args))
    if not isinstance(args, str):
        fail(400, 'bad_arguments', '命令参数必须是字符串或数组')
    return f'{command} {args}'.rstrip()


def _context_block(block):
    # Bridge coerceContextBlocks reads metadata/detail.slot, not the stage's slot.
    detail = block.get('detail', {})
    metadata = block.get('metadata', {})
    slot = block.get('slot') or detail.get('slot') or metadata.get('slot', 'extra')
    key = block.get('dedupeKey') or detail.get('dedupeKey')
    return {**block, 'text': block.get('text', block.get('content', '')), 'dedupeKey': key,
            'metadata': {**metadata, 'slot': slot}, 'detail': {**detail, 'slot': slot, 'dedupeKey': key}}


class _DataPlane:
    def __init__(self, runtime, lore):
        self.runtime = runtime
        self.lore = lore
        self.pending = {}
        self.recent = OrderedDict()

    async def _dispatch_message(self, event, result):
        layer = self.runtime.layer
        # A Bridge broadcast is not evidence of an ignored message. Only the
        # decision provider can add probability/AI-filtered rows to its window.
        reports = await layer.events.reported(event, EventType.AdapterMessageEvent)
        result['dispatched'].extend(layer.events.grouped(reports))
        result.update(commandResults=len(event.result_history), **replies(event))
        return result

    async def _command_once(self, event, msg, result):
        # Both endpoints may race. Scope retries to one sender and conversation,
        # and never collapse two independent uses of the same command text.
        mid = event.get_message_id()
        correlation = msg.get('correlationId') or msg.get('eventId')
        if not mid and not correlation:
            return await self._dispatch_message(event, result)
        key = (event.unified_msg_origin, event.get_sender_id(), mid or f'correlation:{correlation}')
        now = monotonic()
        while self.recent and next(iter(self.recent.values()))[0] <= now:
            self.recent.popitem(last=False)
        if key in self.recent:
            return self.recent[key][1]
        if key in self.pending:
            return await asyncio.shield(self.pending[key])
        future = self.pending[key] = asyncio.get_running_loop().create_future()
        try:
            response = await self._dispatch_message(event, result)
            self.recent[key] = (monotonic() + 30, response)
            if len(self.recent) > 256:
                self.recent.popitem(last=False)
            future.set_result(response)
            return response
        finally:
            self.pending.pop(key)
            if not future.done():
                future.set_result(dict(ok=False, error='command_failed', message='命令未完成'))

    async def health(self, request):
        runtime = self.runtime
        overview = runtime.overview()
        pool = runtime.settings.providers
        plugins = {name: dict(name=name, state=state, status=state, initialized=state == 'active',
                              mounted=name in runtime.manager.loaded)
                   for name, state in runtime.manager.states.items()}
        result = dict(**overview['shim'], counts=overview['counts'], plugins=plugins,
                      providers=dict(mode=pool.mode, instances=[dict(id=p.id, enabled=p.enabled,
                          capability=p.capability) for p in pool.instances]))
        if request.query.get('probe', '').lower() in ('1', 'true', 'yes'):
            async def probe(key):
                if pool.mode == 'offline':
                    return dict(providerId=key, skipped=True, reason='offline')
                try:
                    return await runtime.probe(key)
                except Exception:
                    return dict(providerId=key, ok=False, error='probe_failed')

            ids = [p.id for p in pool.instances if p.enabled]
            rows = await asyncio.gather(*(probe(key) for key in ids))
            result['probe'] = dict(zip(ids, rows))
            if result['status'] == 'healthy' and any(row.get('ok') is False for row in rows):
                result['status'] = 'degraded'
        result.update(ok=result['status'] != 'unhealthy', ready=result['status'] == 'healthy')
        return web.json_response(result, status=200 if result['ok'] else 503)

    async def events(self, data, *, execute=False):
        layer = self.runtime.layer
        name = data.get('event') or data.get('type') or 'message.received'
        if execute:
            name = 'message.received'
        elif data.get('role') == 'assistant' and 'event' not in data:
            name = 'llm.response'
        if name not in ('message.received', 'llm.response', 'message.sent'):
            fail(400, 'unknown_event', '不支持此事件')
        result = dict(ok=True, event=name, dispatched=[], commandResults=0, reply=None, replySegments=[])
        msg = _message(data)
        if (msg.get('origin') == 'shim' or msg.get('selfGenerated') or
                (name == 'message.sent' and msg.get('status', 'success') != 'success')):
            return result
        if execute:
            text = _command_text(data, msg, self.runtime.settings.identity.command_prefixes)
            msg.update(text=text, content=text)
        if name == 'llm.response':
            # ReplyFlow uses text AND segments for model output. The SDK event
            # represents the original question while LLMResponse carries the answer.
            completion = (data.get('completionText') or data.get('completion_text') or data.get('text')
                          or data.get('reply') or '')
            if not isinstance(completion, str):
                fail(400, 'invalid_payload', '模型回复必须是字符串')
            msg['completionText'] = completion
            if 'userText' in msg:
                msg.update(text=msg['userText'] or '', content=msg['userText'] or '', segments=[])
        event = _build(layer, msg)
        result.update(sessionId=event.get_session_id(), messageId=event.get_message_id())
        if name == 'message.received':
            if execute and not event.get_extra('command_prefix'):
                fail(400, 'invalid_command', '当前会话未启用该命令前缀')
            start = monotonic()
            await self.lore.record_inbound(_lore_message(event, msg))
            if not self.runtime.manager.loaded:
                # Even a standalone World Info host has one real inbound consumer.
                result['dispatched'] = layer.events.grouped([dict(plugin='lorebook', handler='record_inbound',
                                                                  ok=True, elapsedMs=_elapsed(start))])
            # InboundFlow broadcasts the flat summary BEFORE CommandFlow checks
            # permissions and sends the full inbound (flags + segments) for execution.
            if (not execute and 'isAtOthers' in data and 'flags' not in data and
                    'correlationId' in data and event.get_extra('command_prefix')):
                return result
            if event.get_extra('command_prefix'):
                return await self._command_once(event, msg, result)
            return await self._dispatch_message(event, result)
        if name == 'llm.response':
            mid = msg.get('txId') or msg.get('responseId') or event.get_message_id()
            await self.lore.record_assistant(_lore_message(event, msg), completion, mid)
        result.update(await layer.handle(name, msg))
        return result

    async def execute(self, data):
        return await self.events(data, execute=True)

    async def decision(self, data):
        msg = _message(data)
        event = _build(self.runtime.layer, msg)
        result = await self.runtime.layer.handle('decision.group_reply', msg)
        if reason := result.pop('wireReason', None):
            result['reason'] = reason
        result.setdefault('detail', {})
        result.setdefault('probability', result['detail'].get('probability'))
        result.setdefault('sessionId', event.get_session_id())
        return result

    async def enrich(self, data):
        start = monotonic()
        msg = _message(data)
        event = _build(self.runtime.layer, msg)
        history = msg.get('history') or msg.get('contexts') or []
        if not isinstance(history, list):
            fail(400, 'invalid_history', '对话历史必须是数组')
        msg['contexts'] = history
        result = await self.runtime.layer.handle('context.enrich', msg)
        # Plugin-added SDK messages are not necessarily JSON values. The stage
        # engine already exported their contribution as wire-safe text blocks.
        result.pop('contexts', None)
        result.setdefault('reply', None)
        result.setdefault('tokensEstimate', 0)
        result['contextText'] = '\n\n'.join(block['text'] for block in result['blocks'])
        result.update(lorebookDiagnostics={}, lorebookMaintenanceHint='')
        if not result['intercepted']:
            try:
                selection = await self.lore.context(_lore_message(event, msg), history)
            except Exception as exc:
                result['degraded'] = True
                self.runtime.traces.record('lorebook.error', exception=type(exc).__name__)
            else:
                result['blocks'].extend(selection['blocks'])
                result['tokensEstimate'] += sum(b['tokensEstimate'] for b in selection['blocks'])
                result['lorebookDiagnostics'] = selection['diagnostics']
                hint = result['lorebookMaintenanceHint'] = self.lore.maintenance_hint
                prompt = result['systemPrompt'] or ''
                if hint and hint not in prompt:
                    result['systemPrompt'] = f'{prompt}\n\n{hint}' if prompt else hint
        result['blocks'] = [_context_block(b) for b in result['blocks']]
        result['elapsedMs'] = _elapsed(start)
        return result

    async def preflight(self, data):
        msg = _message(data)
        layer = self.runtime.layer
        trigger = msg.get('triggerType', msg.get('trigger_type'))
        if not (msg.get('userId') or msg.get('user_id')) or trigger == 'ai_decision':
            return dict(ok=False, allowed=False, reason='invalid_intervention', checked=[])
        _build(layer, msg)
        result = await layer.handle('reply.preflight', msg)
        if msg.get('requireFavour') and result['allowed']:
            # A missing or skipped required read-only guard must never fail open.
            required = {key: profile for key, profile in layer.rules.profiles.items()
                        if profile.get('reply_preflight_method') and profile.get('storage_guardian')}
            for key, profile in required.items():
                item = self.runtime.manager.loaded.get(key)
                if (key not in result['checked'] or self.runtime.manager.states.get(key) != 'active'
                        or item is None):
                    break
                if not callable(getattr(item.instance, profile['reply_preflight_method'], None)):
                    # StorageGuardians.check returns allowed for a missing database.
                    if not layer.storage.path(profile['storage_guardian']).is_file():
                        break
            else:
                if required:
                    return result
            result.update(ok=False, allowed=False, reason='guard_unavailable')
        return result

    async def decorate(self, data):
        msg = _message(data)
        # An explicitly empty final pass still triggers settlement. Never replace
        # its text with rawText or the nested inbound question.
        text = data.get('text', data.get('rawText') or data.get('content') or '')
        if not isinstance(text, str):
            fail(400, 'invalid_payload', '待修饰内容必须是字符串')
        msg['inbound'] = {'text': msg.get('text', '')}
        msg['text'] = text
        result = await self.runtime.layer.handle('result.decorate', msg)
        result.setdefault('blocked', False)
        result.setdefault('originalText', text)
        result.setdefault('text', text)
        result.setdefault('reason', 'intercepted' if result['blocked'] else '')
        result.setdefault('reports', [])
        return result

    async def overview(self, request):
        data = self.runtime.overview()
        rows = self.runtime.plugins()['plugins']
        return web.json_response(dict(ok=True, host=dict(**data['shim'], defaultModel=data['defaults']['chatModel']),
            plugins=dict(mounted=data['counts']['pluginsActive'], details={
                self.runtime.layer.rules.profile(p['id']).get('wire_name', p['id']):
                dict(version=p['version'], status=p['state'], initialized=p['initialized']) for p in rows}),
            counts=data['counts']))

    async def pages(self, request):
        pages = [dict(id=p['id'], title=page['title'], url=page['url'], description=p['description'],
                      enabled=True, port=0, category='plugin', icon='plug')
                 for p in self.runtime.plugins()['plugins'] for page in p['webPages']]
        return web.json_response(dict(ok=True, pages=pages))

    async def commands(self, request):
        return web.json_response(dict(ok=True, commands=self.runtime.layer.commands.list_commands()))

    async def tools(self, request):
        host = self.runtime.settings.host
        return web.json_response(dict(ok=True, source='astrbot_shim_v2', shadowMode=host.shadow_mode,
            endpoint=f'http://127.0.0.1:{host.port}/api/v1/tools/call', tools=self.runtime.layer.tools.list_tools()))

    async def call(self, data):
        name = data.get('name') or data.get('tool')
        args = data.get('arguments', data.get('args', {}))
        if not isinstance(name, str) or not name.strip():
            fail(400, 'invalid_tool', '缺少工具名')
        if not isinstance(args, dict):
            fail(400, 'bad_arguments', 'arguments 必须是对象')
        msg = _message(data)
        # stdio MCP only sends {name, arguments}. Never infer caller identity from
        # tool arguments, which may instead identify the subject of a lookup.
        if not any(msg.get(k) for k in ('sessionId', 'session_id', 'unifiedMsgOrigin', 'unified_msg_origin',
                                        'userId', 'user_id', 'groupId', 'group_id')):
            msg['sessionId'] = 'qq:private:mcp'
        layer = self.runtime.layer
        event = _build(layer, msg)
        if not any(t['name'] == name for t in layer.tools.list_tools(event)):
            fail(404, 'unknown_tool', '工具不存在或当前会话不可用')
        start = monotonic()
        try:
            value = await layer.tools.call(name, args, msg)
        except PermissionError:
            fail(403, 'tool_intercepted', '工具调用被拦截')
        except TypeError:
            fail(400, 'bad_arguments', '工具参数不匹配')
        result = dict(value) if isinstance(value, dict) else dict(result=value)
        result.setdefault('ok', True)
        result.update(tool=name, elapsedMs=_elapsed(start))
        return result


def register(app, runtime):
    api = _DataPlane(runtime, _mount_lorebook(app, runtime))
    app.add_routes([web.get('/api/v1/overview', api.overview), web.get('/api/v1/plugins/pages', api.pages),
                    web.get('/health', api.health), web.get('/api/v1/tools', api.tools),
                    web.get('/api/v1/commands', api.commands)])

    def post(path, action, timeout='event_timeout_ms'):
        async def handle(request):
            data = _envelope(await body(request))
            start = monotonic()
            trace = dict(ok=False)
            try:
                async with asyncio.timeout(getattr(runtime.settings.host, timeout) / 1000):
                    result = await action(data)
                fields = ('ok', 'verdict', 'allowed', 'blocked', 'intercepted', 'degraded')
                if path == 'tools/call':
                    fields = ('ok', 'tool')
                elif path in ('events', 'commands/execute'):
                    fields = ('ok', 'event', 'dispatched', 'commandResults')
                trace.update((key, result[key]) for key in fields if key in result)
                return web.json_response(result)
            finally:
                runtime.traces.record(path, elapsedMs=_elapsed(start), **trace)

        app.router.add_post('/api/v1/' + path, handle)

    post('events', api.events)
    post('decision', api.decision, 'decision_timeout_ms')
    post('context/enrich', api.enrich, 'enrich_timeout_ms')
    post('reply/preflight', api.preflight)
    post('result/decorate', api.decorate)
    post('tools/call', api.call)
    post('commands/execute', api.execute)
