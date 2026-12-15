"""HTTP regression for the Phase 6 wire paths, with a fresh offline plugin tree."""
from pathlib import Path
import json
import sqlite3
from contextlib import closing, nullcontext
from types import SimpleNamespace

import pytest
import yaml
from aiohttp.test_utils import TestClient, TestServer

from shim_server import create_app
from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_platform_adapter import build_event
from behavior_layer.decision_mapper import DecisionMapper
from behavior_layer.event_mapper import EventMapper
from behavior_layer.rule_engine import RuleEngine


@pytest.fixture(params=[dict(mode='offline'), dict(mode='offline', instances=[
    dict(id='chat-only', capability='chat', model='offline')])], ids=['offline', 'no-embedding'])
async def shadow(tmp_path, monkeypatch, request):
    monkeypatch.chdir(tmp_path)
    path = tmp_path / 'global_config.yaml'
    path.write_text(yaml.safe_dump(dict(paths=dict(plugin_dirs=[str(Path(__file__).resolve().parents[2])],
        data_dir='data'), identity=dict(owner_id='12345678'), providers=request.param)), 'utf8')
    async with TestClient(TestServer(create_app(path, shadow_mode=True))) as client:
        async def call(route, payload=None):
            url = '/api/v1/' + route
            response = await (client.get(url) if payload is None else client.post(url, json=payload))
            assert response.status == 200, route
            return await response.json()
        yield call


async def test_recent_window_only_keeps_filtered_messages():
    key = 'astrbot_plugin_group_chat_plus'
    plugin = SimpleNamespace(_perform_initial_checks=lambda: (True, 'qq', False, '456'),
                             _check_message_triggers=lambda: (False, False, ''), _check_probability=lambda: False)
    manager = SimpleNamespace(context=SimpleNamespace(get_config=lambda *args: {}), listeners=[],
        scope=lambda _: nullcontext(), loaded={key: SimpleNamespace(instance=plugin, metadata=SimpleNamespace(activated=True))})
    mapper = EventMapper(manager, RuleEngine())
    manager.context.platform = SimpleNamespace(build_event=build_event)
    manager.context.get_self_id = lambda: '999'
    group = dict(sessionId='qq:group:456', groupId='456', userId='123', userName='Tester', timestamp=1700000000)
    for i in range(12):
        data = dict(group, messageId=str(i), text=str(i), content=f'@Nick row {i}')
        assert (await DecisionMapper(mapper).decide(data))['verdict'] == 'ignore'
    lines = mapper.recent(mapper.build(dict(group, messageId='11', text='@Nick row 10'))).splitlines()
    assert len(lines) == 8
    assert lines[0].startswith('[时间:') and lines[0].endswith('Tester(ID:123): @Nick row 2')
    assert lines[-1].endswith('@Nick row 9')


async def test_real_plugin_contracts(shadow, tmp_path):
    group = dict(sessionId='qq:group:456', groupId='456', userId='88715555', messageId='11', text='hello')
    assert (await shadow('overview'))['plugins']['mounted'] == 3
    assert isinstance((await shadow('plugins/pages'))['pages'], list)
    tools = {t['name'] for t in (await shadow('tools'))['tools']}
    assert len(tools) == 9 and {'recall_long_term_memory', 'memorize_long_term_memory', 'query_knowledge_graph'} <= tools
    result = await shadow('tools/call', dict(name='recall_long_term_memory', arguments={'query': 'test'}))
    assert result['ok'] and result['degraded'] and 'internal_error' not in json.dumps(result)
    result = await shadow('tools/call', dict(name='memorize_long_term_memory', arguments={'memory': 'not saved'}))
    assert not result['memorized'] and result['error'] == 'embedding_unavailable'
    result = await shadow('tools/call', dict(name='query_knowledge_graph', arguments={'entity': 'test'}))
    assert result['found'] is False
    decision = await shadow('decision', dict(group, groupId='457', sessionId='qq:group:457'))
    assert decision['sessionId'] == '457' and decision['reason'] and isinstance(decision['detail'], dict)
    fresh = await shadow('context/enrich', group)
    assert not next(b for b in fresh['blocks'] if b['source'] == 'group_chat_plus')['text']
    owner = await shadow('context/enrich', dict(sessionId='qq:private:12345678', userId='12345678', text='hi'))
    assert not next(b for b in owner['blocks'] if b['source'] == 'living_memory')['text']
    event = await shadow('events', dict(group, event='message.received'))
    assert event['dispatched'] and all(r['handlers'] == len(r['reports']) for r in event['dispatched'])
    later = await shadow('context/enrich', dict(group, messageId='12', text='next message'))
    assert not next(b for b in later['blocks'] if b['source'] == 'group_chat_plus')['text']
    await shadow('events', dict(group, event='llm.response', userText='hello', text='OK[好感度上升:3]'))
    with closing(sqlite3.connect(next((tmp_path / 'data').rglob('favour.db')))) as db:
        def score():
            return db.execute('SELECT favour FROM favour_records WHERE user_id=?', (group['userId'],)).fetchone()
        before = score()
        seg = await shadow('result/decorate', dict(inbound=group, text='OK', isFinalPass=False))
        assert all(r['handler'] != 'update_data' for r in seg['reports']) and score() == before
        final = dict(inbound=group, text='', isFinalPass=True)
        result = await shadow('result/decorate', final)
        assert {r['handler'] for r in result['reports'] if r['ok']} == {'update_data', 'on_decorating_result'}
        after = score()
        assert after and before != after
        await shadow('result/decorate', final)
        assert score() == after
