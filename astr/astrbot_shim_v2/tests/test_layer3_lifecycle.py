import asyncio
import gc
import socket
import sys
import threading
import weakref
from pathlib import Path

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from astrbot.core.star.register import llm_tools
from astrbot.core.star.star import star_registry, star_map
from astrbot.core.star.star_handler import star_handlers_registry
from bootstrap import create_context
from core_config.global_settings import GlobalSettings
from core_config.plugin_config_store import PluginConfigStore
from plugin_manager import PluginLifecycleManager, PluginState

ASTR = Path(__file__).resolve().parents[2]
MEM = 'astrbot_plugin_livingmemory'
CHAT = 'astrbot_plugin_group_chat_plus'
FAV = 'astrbot_plugin_Favour_Ultra'


@pytest.fixture
async def host(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(sys, 'dont_write_bytecode', True)
    settings = GlobalSettings(paths={'data_dir': tmp_path / 'data'}, identity={'owner_id': '12345678'},
                              providers={'mode': 'offline'})
    ctx = create_context(settings)
    store = PluginConfigStore(tmp_path / 'config', ctx.data_dir)
    manager = PluginLifecycleManager(ctx, [tmp_path, ASTR], store, timeout=12, readiness={
        MEM: lambda plugin: plugin.event_handler is not None and plugin._llm_tools_registered,
        FAV: lambda plugin: plugin.db_manager._initialized,
    })
    try:
        yield manager
    finally:
        await ctx.close()


def counts(host, key):
    context = host.context
    return (sum(h.handler_module_path.split('.')[0] == key for h in star_handlers_registry),
            list(context.llm_tools.owners.values()).count(key),
            sum(t['handler_module_path'].split('.')[0] == key for t in llm_tools.values()),
            list(context.web_owners.values()).count(key),
            sum(p['owner'] == key for p in context.registered_web_pages))


def assert_gone(host, key):
    assert not any(counts(host, key))
    assert not any(s.root_dir_name == key for s in star_registry)
    assert not any(k.split('.')[0] == key for k in (*star_map, *sys.modules))
    assert key not in host.tasks and key not in host.web._roots


MOCK = '''
import asyncio
from astrbot.api.star import Star, register
from astrbot.api.event import filter
from quart import request
from .helper import value

@register('test', 'author', 'description', 'v1')
class Example(Star):
    async def initialize(self):
        self.context.register_web_api('/demo/query', self.query, ['POST'])
        self.context.register_web_page('demo', 'ui')
        self.context.register_llm_tool('other', {}, '', self.hello)
        self.task = asyncio.create_task(self.background())
        if self.config['limit'] < 0:
            raise RuntimeError('invalid limit')

    async def background(self):
        self.child = asyncio.create_task(asyncio.sleep(999))
        await asyncio.sleep(999)

    async def terminate(self):
        self.stopped = True

    async def query(self):
        return {'q': request.args['q'], 'body': await request.get_json()}, 201

    @filter.llm_tool('greet')
    async def hello(self, event):
        """Greet."""
        return value + self.config['limit']

class Panel:
    def __init__(self, plugin, host, port):
        self.plugin = plugin
    async def start(self):
        self.plugin.running = True
    async def stop(self):
        self.plugin.running = False
'''


async def test_discovery_reload_and_quart(tmp_path, host):
    root = tmp_path / 'demo'
    page = root / 'pages/ui'
    page.mkdir(parents=True)
    (root / '__init__.py').write_text('from . import main')
    (root / 'main.py').write_text(MOCK)
    (root / 'helper.py').write_text('value = 1')
    (root / 'metadata.yaml').write_text('display_name: Display')
    (root / '_conf_schema.json').write_text('{"limit":{"type":"int","default":2}}')
    (page / 'index.html').write_text('<head></head>')
    (page / 'worker.js').write_text('test')
    assert not host.scan()['demo'].namespace and 'demo' not in sys.modules
    host.web.managed_web_servers['demo'] = {'class_entry': 'demo.main:Panel', 'port': 0}
    original_factory = asyncio.get_running_loop().get_task_factory()
    first = await host.enable('demo')
    assert first.running and counts(host, 'demo') == (1, 2, 1, 1, 1)
    assert host.context.get_registered_star('demo').display_name == 'Display'
    app = web.Application()
    host.web.mount(app)
    async with TestClient(TestServer(app)) as client:
        assert 'AstrBotPluginPage' in await (await client.get('/plug/demo/page')).text()
        for path in ('worker.js', 'assets/worker.js', 'page/ui/worker.js'):
            assert await (await client.get('/plug/demo/' + path)).text() == 'test'
        response = await client.post('/plug/demo/api/query?q=abc', json={'a': 1})
        assert response.status == 201 and await response.json() == {'q': 'abc', 'body': {'a': 1}}
        assert (await client.get('/plug/demo/api/query')).status == 405
        (root / 'helper.py').write_text('value = 5')
        current = await host.reload('demo', {'limit': 7})
        assert first.stopped and not first.running and first.child.cancelled() and first.task.cancelled()
        assert await llm_tools['greet']['handler'](None) == 12
        assert counts(host, 'demo') == (1, 2, 1, 1, 1)
        assert current.running and not first.running
        await host.disable('demo')
        assert current.stopped and current.child.cancelled()
        assert (await client.get('/plug/demo/page')).status == 404
        assert_gone(host, 'demo')
    ref = weakref.ref(first)
    del first
    await asyncio.sleep(0)
    gc.collect()
    assert ref() is None
    with pytest.raises(RuntimeError, match='invalid limit'):
        await host.enable('demo', {'limit': -1})
    assert host.states['demo'] == PluginState.ERROR
    assert_gone(host, 'demo')
    assert asyncio.get_running_loop().get_task_factory() is original_factory
    await host.uninstall('demo')
    assert 'demo' not in host.specs and (root / 'main.py').exists()


async def test_real_plugins_offline(host, tmp_path, monkeypatch):
    def offline(*args):
        raise AssertionError('Outbound socket disabled')

    monkeypatch.setattr(socket.socket, 'connect', offline)
    monkeypatch.setattr(socket.socket, 'connect_ex', offline)
    baseline = set(threading.enumerate())
    initial_tasks = asyncio.all_tasks()
    keys = [MEM, CHAT, FAV]
    snapshots = {}
    for key in keys:
        assert host.specs[key].namespace
        await host.enable(key, {'enable_web_panel': False} if key == CHAT else {})
        assert host.states[key] == PluginState.ACTIVE
        snapshots[key] = counts(host, key)
        assert snapshots[key][0] > 0
    assert snapshots[MEM][1] > 0 and snapshots[MEM][3] > 0 and snapshots[FAV][3] > 0
    assert host.web._entry(MEM).with_name('graph-layout-worker.js').is_file()
    for key in keys:
        old = host.loaded[key].instance
        tasks = set(host.tasks[key])
        assert await host.reload(key) is not old
        assert all(t.done() for t in tasks)
        assert counts(host, key) == snapshots[key]
        if key == CHAT:
            assert old.session.closed
        if key == FAV:
            assert old.db_manager.engine.pool.checkedout() == 0
        await host.disable(key)
        assert_gone(host, key)
        await host.enable(key)
        assert counts(host, key) == snapshots[key]
    await host.close()
    for key in keys:
        assert_gone(host, key)
    await asyncio.sleep(.1)
    assert not (asyncio.all_tasks() - initial_tasks)
    assert not [t for t in set(threading.enumerate()) - baseline if 'connection' in t.name.lower()]
    for path in (tmp_path / 'data/plugin_data').rglob('*.db'):
        path.rename(path.with_suffix('.released'))
