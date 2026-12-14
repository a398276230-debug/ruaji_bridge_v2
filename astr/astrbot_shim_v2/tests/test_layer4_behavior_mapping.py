import asyncio
import json
import httpx
import socket
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

import pytest
import yaml
from astrbot.core.message import At, Image, MessageChain, Reply
from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_client_proxy import AiocqhttpClientProxy
from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_message_event import AiocqhttpMessageEvent
from astrbot.core.star.star_handler import EventType
from behavior_layer import BehaviorLayer, RuleEngine
from behavior_layer.event_mapper import EVENTS, NAMES, wrapper
from behavior_layer.rule_engine import DEFAULT_RULES
from bootstrap import create_context
from core_config.network_client import NetworkClient
from behavior_layer.proactive_dispatcher import HttpCallbacks
from core_config.global_settings import GlobalSettings
from core_config.plugin_config_store import PluginConfigStore
from plugin_manager import PluginLifecycleManager

MEM = 'astrbot_plugin_livingmemory'
CHAT = 'astrbot_plugin_group_chat_plus'
FAV = 'astrbot_plugin_Favour_Ultra'
OWNER = '12345678'
GROUP = dict(sessionId='qq:group:456', userId=OWNER, messageId='101', text='hello')
PRIVATE = dict(GROUP, sessionId='qq:private:' + OWNER)


@pytest.fixture
async def layer(tmp_path, monkeypatch):
    def deny(*args):
        raise AssertionError('No socket connections allowed')

    monkeypatch.setattr(sys, 'dont_write_bytecode', True)
    monkeypatch.setattr(socket.socket, 'connect', deny)
    monkeypatch.setattr(socket.socket, 'connect_ex', deny)
    monkeypatch.chdir(tmp_path)
    settings = GlobalSettings(paths={'data_dir': tmp_path / 'data'}, providers={'mode': 'offline'},
                              identity={'owner_id': OWNER, 'robot_id': '789'})
    ctx = create_context(settings)
    manager = PluginLifecycleManager(ctx, [tmp_path], PluginConfigStore(tmp_path / 'config', ctx.data_dir))
    rules_path = tmp_path / 'rules.yaml'
    rules_path.write_bytes(DEFAULT_RULES.read_bytes())
    layer = BehaviorLayer(manager, RuleEngine(rules_path, owner_id=OWNER))
    try:
        yield layer
    finally:
        await layer.proactive.close()
        await ctx.close()


async def mock(layer, key, body):
    root = Path.cwd() / key
    root.mkdir()
    (root / 'main.py').write_text('''
import asyncio
from astrbot.api.star import Star, StarTools
from astrbot.api.event import filter
from astrbot.core.agent.tool import FunctionTool
from astrbot.core.astr_agent_context import AstrAgentContext
from astrbot.core.agent.run_context import ContextWrapper
class Probe(Star):
    def __init__(self, context):
        super().__init__(context)
        self.calls = []
''' + body, encoding='utf8')
    layer.manager.scan()
    layer.manager.readiness.pop(key, None)
    return await layer.manager.enable(key)


async def test_scope_excludes_before_passive_filter_recall_and_reflection(layer):
    plugin = await mock(layer, MEM, '''
    @filter.event_message_type(filter.EventMessageType.ALL)
    async def capture(self, event): self.calls.append('capture')
    @filter.on_llm_request()
    async def recall(self, event, req): self.calls.append('recall')
    @filter.on_llm_response()
    async def reflect(self, event, response): self.calls.append('reflect')
    @filter.after_message_sent()
    async def sent(self, event): self.calls.append('sent')
''')
    for payload, count in [(PRIVATE, 0), (GROUP, 1), (dict(sessionId='qq:private:321', userId='321'), 2)]:
        for name in ('message.received', 'context.enrich', 'llm.response', 'message.sent'):
            await layer.handle(name, payload)
        assert plugin.calls == ['capture', 'recall', 'reflect', 'sent'] * count
    assert not layer.events.errors


async def test_ai_exemption_storage_and_real_preflight(layer):
    layer.manager.plugin_dirs = [Path(__file__).resolve().parents[2]]
    layer.manager.scan()
    plugin = await layer.manager.enable(FAV)
    path = plugin.db_manager.db_path
    with closing(sqlite3.connect(path)) as db:
        db.execute('UPDATE favour_records SET favour=0, relationship="lost", is_unique=0 WHERE user_id=?', (OWNER,))
        db.execute('DELETE FROM favour_records WHERE user_id=?', (OWNER,))
        db.commit()
        assert db.execute('SELECT favour,relationship,is_unique FROM favour_records WHERE user_id=?',
                          (OWNER,)).fetchall() == [(1000, '亲密', 1)]
        before = db.execute('SELECT * FROM favour_records').fetchall()
        data = dict(GROUP, userId='55555', triggerType='ai_decision', completionText='hey [好感度 上升]')
        assert not (await layer.handle('context.enrich', data))['blocks']
        await layer.handle('llm.response', data)
        assert not plugin.pending_updates
        await layer.handle('result.decorate', dict(data, text=data['completionText'], isFinalPass=True))
        gate = await layer.handle('reply.preflight', data)
        assert gate['checked'] == [FAV] and gate['allowed']
        assert db.execute('SELECT * FROM favour_records').fetchall() == before
        assert 'FavorabilityPlugin' in (await layer.handle('context.enrich', GROUP))['systemPrompt']
    assert not layer.events.errors


async def test_stage_snapshots_concurrent_peers_and_recent(layer):
    layer.rules.profiles[FAV].pop('storage_guardian')
    layer.events.context.peers = asyncio.Barrier(2)
    for key in (MEM, FAV, CHAT, 'peer'):
        await mock(layer, key, '''
    @filter.on_llm_request()
    async def request(self, event, req):
        self.calls.append(req.system_prompt)
        req.system_prompt += ' ' + __package__
        if __package__ in ('peer', 'astrbot_plugin_livingmemory'):
            await asyncio.wait_for(self.context.peers.wait(), 1)
''')
    layer.rules.profiles['peer'] = {'context_stage_order': 10}
    result = await layer.handle('context.enrich', dict(GROUP, systemPrompt='base'))
    assert not result['degraded'] and not layer.events.errors
    assert [b['priority'] for b in result['blocks']] == [10, 10, 15, 90]
    assert result['blocks'][-1]['dedupeKey'] == 'recent-group-context'
    assert result['blocks'][-1]['text'] == CHAT
    assert layer.manager.loaded['peer'].instance.calls == ['base']
    prior = layer.manager.loaded[CHAT].instance.calls[0]
    assert all(k in prior for k in (MEM, FAV, 'peer'))
    auto = await layer.handle('context.enrich', dict(GROUP, triggerType='ai_decision'))
    assert FAV not in auto['systemPrompt']


async def test_all_tool_sources_wrapper_and_hook_order(layer):
    plugin = await mock(layer, 'sample', '''
    async def initialize(self):
        async def native(ctx, value):
            assert isinstance(ctx, ContextWrapper) and isinstance(ctx.context, AstrAgentContext)
            assert ctx.context.context is self.context
            return ctx.context.event.get_sender_id() + value
        self.context.add_llm_tools(FunctionTool(name='native', handler=native))
        StarTools.register_llm_tool('legacy', [], 'legacy', native)
    @filter.llm_tool('echo')
    async def echo(self, event, value):
        """Echo.
        Args:
            value(string): text
        """
        self.calls.append('echo')
        return event.get_sender_id() + value
    @filter.on_calling_func_tool()
    async def calling(self, event, name, args): self.calls.append('calling')
    @filter.on_using_llm_tool()
    async def using(self, event, name, args): self.calls.append('using')
    @filter.on_llm_tool_respond()
    async def respond(self, event, name, args, result): self.calls.append(result)
    @filter.on_llm_request()
    async def request(self, event, req): self.calls.append(sorted(req.func_tool.names()))
''')
    assert {t['name'] for t in layer.tools.list_tools()} == {'echo', 'native', 'legacy'}
    assert next(t for t in layer.tools.list_tools() if t['name'] == 'echo')['inputSchema']['required'] == ['value']
    for name in ['native', 'legacy', 'echo']:
        assert await layer.tools.call(name, {'value': '!'}, GROUP) == OWNER + '!'
    await layer.handle('context.enrich', GROUP)
    assert plugin.calls == ['calling', 'using', OWNER+'!'] * 2 + [
        'calling', 'using', 'echo', OWNER+'!', ['echo', 'legacy', 'native']]
    event = layer.events.build(GROUP)
    tools = {tool.name: tool for tool in layer.tools.active(event)}
    assert await tools['echo'].call(wrapper(layer.events.context, event), value='?') == OWNER + '?'
    await layer.manager.disable('sample')
    assert layer.tools.list_tools() == []


async def test_dispatch_shadow_live_and_permissions(layer):
    out, actions = [], []

    async def send(data):
        out.append(data)

    async def action(name, **kwargs):
        actions.append(name)

    d = layer.proactive
    d.outbound, d.action = send, action
    await mock(layer, 'sample', '''
    @filter.on_platform_loaded()
    async def startup(self): await self.context.send_message('qq:group:456', 'startup')
''')
    ctx = layer.events.context
    await layer.ready()
    event = layer.events.build(GROUP)
    assert isinstance(event.bot, AiocqhttpClientProxy)
    for shadow in (True, False):
        ctx.shadow_mode = shadow
        with layer.manager.scope('sample'):
            assert await ctx.send_message(event.unified_msg_origin, MessageChain().message('hello')) is not shadow
            ctx.get_event_queue().put_nowait(event)
            await asyncio.wait_for(ctx.event_queue.join(), 1)
            with pytest.raises(PermissionError):
                await event.bot.set_group_ban(group_id=456)
            if shadow:
                with pytest.raises(PermissionError):
                    await event.bot.send_poke(user_id=123)
                assert not out and not actions and all(item['blocked'] for item in d.audit)
            else:
                await event.bot.send_poke(user_id=123)
    await layer.events.lifecycle('platform.loaded', {})
    assert actions == ['send_poke']
    assert [p['mode'] for p in out] == ['direct_send', 'proactive_turn']
    assert all(p['pluginId'] == 'sample' and p['targetId'] == '456' and p['targetType'] == 'group'
               and p['text'] == 'hello' and p['segments'][0]['type'] == 'text' for p in out)


async def test_commands_decision_waking_hot_reload(layer):
    plugin = await mock(layer, CHAT, '''
    @filter.event_message_type(filter.EventMessageType.ALL)
    async def main(self, event): self.calls.append('main')
    @filter.command_group('ops', alias={'o'})
    async def ops(self, event): self.calls.append('root')
    @ops.command('plus', alias={'p'})
    @filter.permission_type(filter.PermissionType.ADMIN)
    async def add(self, event, count: int, label='x'):
        yield event.plain_result(label + str(count + 1))
    async def decide(self, event): return {'verdict': 'auto'}
''')
    for text in ('hello', 'ops plus 3'):
        assert not (await layer.handle('message.received', dict(GROUP, text=text)))['reply']
    assert not plugin.calls
    payload = dict(GROUP, text='/o p 4 "ok "')
    assert not (await layer.handle('message.received', dict(payload, userId='555')))['reply']
    assert (await layer.handle('message.received', payload))['reply'] == 'ok 5'
    assert 'ops plus' in [c['command'] for c in layer.commands.list_commands()]
    assert (await layer.decision.decide(PRIVATE))['verdict'] == 'direct'
    path = layer.rules.path
    data = yaml.safe_load(path.read_text('utf8'))
    data['plugin_profiles'][CHAT]['decision_provider'] = {'enabled': True, 'method': 'decide'}
    path.write_text(yaml.safe_dump(data), encoding='utf8')
    layer.rules.reload()
    assert (await layer.decision.decide(GROUP))['verdict'] == 'auto'
    path.write_text('version: 0')
    with pytest.raises(ValueError):
        layer.rules.reload()
    assert (await layer.decision.decide(GROUP))['verdict'] == 'auto'


async def test_real_memory_and_chat_hooks(layer, monkeypatch):
    layer.manager.plugin_dirs = [Path(__file__).resolve().parents[2]]
    layer.manager.scan()
    memory = await layer.manager.enable(MEM)
    await layer.manager.enable(CHAT, {'enable_web_panel': False})
    verdict = await layer.decision.decide(dict(GROUP, atBot=True))
    assert (verdict['verdict'], verdict['reason']) == ('direct', '_check_message_triggers')
    seen = []
    # Count entry into real hooks (including the side-effect-only capture filter)
    # before the vendored plugin's own guard. Stub only downstream work.
    for h in layer.events.registry:
        if not h.handler_module_path.startswith(MEM + '.'):
            continue
        if h.handler_name == 'handle_all_group_messages':
            def capture(event):
                seen.append('capture')
                return False
            monkeypatch.setattr(h, 'filter_event', capture)
    async def recall(event, req):
        seen.append('recall')
        req.system_prompt += ' recalled'
    async def reflect(event, resp):
        seen.append('reflect')
    monkeypatch.setattr(memory.event_handler, 'handle_memory_recall', recall)
    monkeypatch.setattr(memory.event_handler, 'handle_memory_reflection', reflect)
    for payload in (PRIVATE, GROUP, dict(sessionId='qq:private:999', userId='999', text='hi')):
        await layer.handle('message.received', payload)
        result = await layer.handle('context.enrich', dict(payload, recentContext='recent line'))
        await layer.handle('llm.response', dict(payload, completionText='ok'))
        assert not result['degraded'] and not layer.events.errors
        if payload == PRIVATE:
            assert seen == [] and not layer.tools.active(layer.events.build(payload))
        else:
            assert seen[-3:] == ['capture', 'recall', 'reflect']
            assert 'recalled' in result['systemPrompt']
            assert any(b['dedupeKey'] == 'recent-group-context' and 'recent line' in b['text']
                       for b in result['blocks']), [(b['source'], b['text'][:150]) for b in result['blocks']]
    assert len(seen) == 6
    await layer.handle('message.received', dict(GROUP, messageId='102', text='older row'))
    await layer.handle('message.received', dict(GROUP, sessionId='qq:group:999', text='wrong group'))
    result = await layer.handle('context.enrich', GROUP)
    recent = next(b['text'] for b in result['blocks'] if b['dedupeKey'] == 'recent-group-context')
    assert 'older row' in recent and 'wrong group' not in recent and 'hello' not in recent
    assert not layer.events.errors


async def test_read_only_sqlite_fallback(layer):
    spec = {'database': 'example/state.db', 'deny_tables': ['cold_violence', 'blacklist']}
    path = layer.storage.path(spec)
    path.parent.mkdir(parents=True)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('CREATE TABLE cold_violence(user_id TEXT, session_id TEXT, expires_at TEXT)')
        db.execute("INSERT INTO cold_violence VALUES (?, '456', '2999-01-01')", (OWNER,))
    layer.rules.profiles['example'] = {'reply_preflight_method': 'check_reply_gate'}
    await mock(layer, 'example', '')
    layer.rules.profiles['example']['storage_guardian'] = spec
    original = path.read_bytes()
    assert not (await layer.commands.check_reply_gate(GROUP))['allowed']
    assert (await layer.commands.check_reply_gate(PRIVATE))['allowed']
    assert original == path.read_bytes()


async def test_lifecycle_notifications_and_exception_isolation(layer):
    observer = await mock(layer, 'watch', '''
    @filter.on_plugin_loaded()
    async def loaded(self, info): self.calls.append(('loaded', info.package))
    @filter.on_plugin_unloaded()
    async def unloaded(self, info): self.calls.append(('unloaded', info.package))
    @filter.on_plugin_error()
    async def error(self, event, handler, exc): self.calls.append(('error', type(exc).__name__))
    @filter.on_astrbot_loaded()
    async def ready(self): self.calls.append(('ready', None))
''')
    await mock(layer, 'bad', '''
    @filter.event_message_type(filter.EventMessageType.ALL)
    async def broken(self, event): raise RuntimeError('error')
''')
    await layer.ready()
    await layer.handle('message.received', GROUP)
    await asyncio.sleep(0)
    await layer.manager.disable('bad')
    assert observer.calls == [('loaded', 'watch'), ('loaded', 'bad'), ('ready', None),
                              ('error', 'RuntimeError'), ('unloaded', 'bad')]


async def test_http_callbacks_and_stale_queue(layer):
    calls = []
    def record(request):
        calls.append((request.method, request.url.path, json.loads(request.content)))
        return httpx.Response(200, json={'ok': True, 'data': 'ok'})
    settings = GlobalSettings(bridge_callback={'proactive_enabled': True})
    client = NetworkClient(settings.network, transport=httpx.MockTransport(record))
    http = HttpCallbacks(client, settings.bridge_callback, onebot_url='http://127.0.0.1:1')
    d = layer.proactive
    d.action, d.outbound = http.action, http.outbound
    d.context.shadow_mode = False
    try:
        await mock(layer, 'sample', '')
        with layer.manager.scope('sample'):
            event = layer.events.build(GROUP)
            d.context.event_queue.put_nowait(event)
        await layer.manager.reload('sample')
        d.start()
        await asyncio.wait_for(d.context.event_queue.join(), 1)
        assert not calls and d.audit[-1]['blocked']
        with layer.manager.scope('sample'):
            assert await d.context.send_message('qq:private:123', 'hey')
            d.context.event_queue.put_nowait(event)
            await asyncio.wait_for(d.context.event_queue.join(), 1)
            assert await event.bot.get_group_info(group_id=456) == 'ok'
        assert [path for _, path, _ in calls] == ['/api/internal/shim/outbound'] * 2 + ['/get_group_info']
        assert [body['mode'] for _, _, body in calls[:2]] == ['direct_send', 'proactive_turn']
        assert calls[0][2]['targetType'] == 'private' and calls[0][2]['targetId'] == '123'
        assert all(method == 'POST' for method, _, _ in calls)
    finally:
        await client.close()


async def test_media_event_mapping_wait_stop_and_decorate(layer):
    event = layer.events.build(dict(GROUP, replyTo={'messageId': '8', 'text': 'quoted'},
                                   atTargets=['789'], media=[{'kind': 'image', 'localPath': 'demo.png'}]))
    assert isinstance(event, AiocqhttpMessageEvent)
    assert event.unified_msg_origin == 'aiocqhttp:GroupMessage:456'
    assert [type(c) for c in event.get_messages() if isinstance(c, (Reply, At, Image))] == [Reply, At, Image]
    assert len(EVENTS) == len(NAMES) == len(EventType) == 16
    for kind in EventType:
        data = layer.events.serialize(kind, event)
        assert EVENTS[data['event']] is kind and data['sessionId'] == GROUP['sessionId']
    plugin = await mock(layer, 'probe', '''
    @filter.on_waiting_llm_request()
    async def wait(self, event):
        if event.message_str == 'stop':
            event.set_result('blocked')
            event.stop_event()
    @filter.on_agent_begin()
    async def begin(self, event, context): self.calls.append('begin')
    @filter.on_agent_done()
    async def done(self, event, context): self.calls.append('done')
    @filter.on_decorating_result()
    async def decorate(self, event):
        if event.get_result().is_llm_result(): event.stop_event()
''')
    stopped = await layer.handle('context.enrich', dict(GROUP, text='stop'))
    assert stopped['intercepted'] and stopped['reply'] == 'blocked' and not plugin.calls
    await layer.handle('context.enrich', GROUP)
    await layer.handle('llm.response', GROUP)
    assert plugin.calls == ['begin', 'done']
    assert (await layer.handle('result.decorate', GROUP))['blocked']
    assert not layer.events.errors
