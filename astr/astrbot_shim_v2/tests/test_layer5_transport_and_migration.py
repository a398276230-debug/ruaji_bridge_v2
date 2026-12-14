"""Layer 5 HTTP and migration integration against isolated directories and loopback only."""
import asyncio
import json
import os
import signal
import socket
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
import yaml
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from shim_server import RUNTIME, create_app
from core_config.global_settings import GlobalSettings
from transport.control_plane_api import PREFIX
from transport.trace_buffer import TraceBuffer

from scripts import migrate_shim_v2_data as migration


def _migration_tree(root):
    return {p.relative_to(root): (p.read_bytes(), p.stat().st_mtime_ns) if p.is_file() else None
            for p in root.rglob('*')}


@pytest.fixture
def migration_roots(tmp_path):
    source = tmp_path / 'old' / 'data'
    plugins = source / 'plugin_data'
    for name, content in {
        'astrbot_plugin_livingmemory/memory.db': b'\x00\xffdb',
        'astrbot_plugin_livingmemory/index/store.faiss': b'\x01\x02faiss',
        'astrbot_plugin_Favour_Ultra/favour.db': b'favour',
        'astrbot_plugin_Favour_Ultra/config.json': b'{"enabled":true}',
        'astrbot_plugin_group_chat_plus/config.json': b'{"threshold":0.3}',
        'astrbot_plugin_group_chat_plus/chat_history/existing': b'keep',
        'attention_data.json': b'{"score":1}',
        'chat_history/room/记录.json': b'[1]',
    }.items():
        path = plugins / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    (plugins / 'chat_history/empty').mkdir()
    (source / 'cmd_config.json').write_text('{"api_key":"old-sentinel"}', encoding='utf-8')
    (source / '.env').write_bytes(b'SECRET=old-sentinel')
    (source / 'lorebooks.db').write_bytes(b'shared')
    return source, tmp_path / 'new' / 'data'


def test_migration_read_only_verified_and_default_projection(migration_roots, monkeypatch):
    source, target = migration_roots
    before = _migration_tree(source)
    monkeypatch.setenv('ASTRBOT_SHIM_CONFIG', str(source / 'cmd_config.json'))
    monkeypatch.setenv('LLM_API_KEY', 'env-sentinel')
    original_open = Path.open

    def guard(path, *args, **kwargs):
        if path.parent == source:
            pytest.fail('unexpected read of shared database or host settings')
        return original_open(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, 'open', guard)
        report = migration.migrate(source, target)
    assert _migration_tree(source) == before
    assert report['verified'] and report['gcp_relocated'] == 2 and report['files'] == 8
    assert {p.name for p in target.iterdir()} == {'cmd_config.json', 'plugin_data'}
    expected = {}
    for relative, entry in before.items():
        if relative.parts[0] != 'plugin_data' or entry is None:
            continue
        if relative.parts[1] in ('chat_history', 'attention_data.json'):
            relative = Path('plugin_data/astrbot_plugin_group_chat_plus', *relative.parts[1:])
        expected[relative] = entry[0]
    assert {p.relative_to(target): p.read_bytes() for p in (target / 'plugin_data').rglob('*')
            if p.is_file()} == expected
    assert report['bytes'] == sum(map(len, expected.values()))
    assert (target / 'plugin_data/astrbot_plugin_group_chat_plus/chat_history/empty').is_dir()
    assert not (target / 'plugin_data/chat_history').exists()
    raw = (target / 'cmd_config.json').read_text(encoding='utf-8')
    assert all(term not in raw + str(report) for term in ('sentinel', 'api_key', 'access_token'))
    projection = json.loads(raw)
    assert projection['plugin']['data_dir'] == projection['data'] == str(target)
    assert projection['provider_settings']['default_provider_id'] == 'offline-chat'
    assert projection['dashboard'] == {'enable': False}


def test_migration_dry_run_and_equal_duplicates(migration_roots, capsys):
    source, target = migration_roots
    plugins = source / 'plugin_data'
    (plugins / migration.GCP / 'attention_data.json').write_bytes(b'{"score":1}')
    before = _migration_tree(source)
    args = ['--source-data', str(source), '--target-data', str(target)]
    assert migration.main([*args, '--dry-run']) == 0
    dry = json.loads(capsys.readouterr().out)
    assert dry['dry_run'] and not dry['verified'] and dry['files'] == 8
    assert not target.parent.exists()
    assert migration.main(args) == 0
    assert json.loads(capsys.readouterr().out) == {**dry, 'dry_run': False, 'verified': True}
    assert _migration_tree(source) == before


@pytest.mark.parametrize('name', ['attention_data.json', 'chat_history/room/记录.json', 'chat_history/room'])
@pytest.mark.parametrize('dry_run', [True, False])
def test_migration_gcp_conflict(migration_roots, name, dry_run):
    source, target = migration_roots
    path = source / 'plugin_data' / migration.GCP / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b'different')
    before = _migration_tree(source)
    with pytest.raises(migration.MigrationError, match='conflict'):
        migration.migrate(source, target, dry_run=dry_run)
    assert not target.parent.exists() and _migration_tree(source) == before


def test_migration_rejects_unsafe_roots(migration_roots):
    source, target = migration_roots
    target.mkdir(parents=True)
    (target / 'keep').write_bytes(b'previous')
    before = _migration_tree(source)
    for destination in (source, source / 'nested', source.parent, target):
        with pytest.raises(migration.MigrationError):
            migration.migrate(source, destination)
    with pytest.raises(migration.MigrationError):
        migration.migrate(source / 'missing', target.parent / 'other')
    assert _migration_tree(source) == before
    assert (target / 'keep').read_bytes() == b'previous'


def test_migration_unavailable_target_volume(migration_roots, monkeypatch):
    source, target = migration_roots
    original_stat = migration._stat
    checked_source = False

    def missing_volume(path):
        nonlocal checked_source
        if path == source:
            checked_source = True
        if checked_source and path == target.parents[-1]:
            raise FileNotFoundError
        return original_stat(path)

    monkeypatch.setattr(migration, '_stat', missing_volume)
    with pytest.raises(migration.MigrationError, match='filesystem unavailable'):
        migration.migrate(source, target, dry_run=True)
    assert not target.parent.exists()


@pytest.mark.parametrize('kind', ['directory', 'hardlink'])
def test_migration_rejects_links(migration_roots, kind):
    source, target = migration_roots
    link = source / 'plugin_data/alias'
    if kind == 'hardlink':
        link.hardlink_to(source / 'cmd_config.json')
    elif os.name == 'nt':
        # A junction is a real reparse point and needs no symlink privilege.
        import _winapi
        _winapi.CreateJunction(str(source), str(link))
    else:
        link.symlink_to(source, target_is_directory=True)
    try:
        with pytest.raises(migration.MigrationError, match='link'):
            migration.migrate(source, target)
    finally:
        if os.name == 'nt' and kind == 'directory':
            link.rmdir()
        else:
            link.unlink()
    assert not target.parent.exists()


def test_migration_empty_gcp_history_and_blocked_parent(tmp_path):
    source = tmp_path / 'old'
    plugins = source / 'plugin_data'
    (plugins / 'chat_history').mkdir(parents=True)
    (plugins / migration.GCP).touch()
    target = tmp_path / 'new'
    with pytest.raises(migration.MigrationError):
        migration.migrate(source, target, dry_run=True)
    (plugins / migration.GCP).unlink()
    assert migration.migrate(source, target)['verified']
    assert (target / 'plugin_data' / migration.GCP / 'chat_history').is_dir()


def test_migration_missing_plugins_and_nested_host_settings(migration_roots):
    source, target = migration_roots
    with pytest.raises(migration.MigrationError, match='plugin_data'):
        migration.migrate(source.parent, target)
    (source / 'plugin_data' / '.env').write_bytes(b'KEY=sentinel')
    with pytest.raises(migration.MigrationError, match='credential'):
        migration.migrate(source, target)
    assert not target.parent.exists()


@pytest.mark.parametrize('payload', [b'{"nested":[{"apiKey":"sentinel"}]}', b'{"password":"sentinel"}',
                                     b'{"api_key":"sentinel","api_key":""}',
                                     b'{"access_token":"sentinel"}', b'invalid-sentinel'])
def test_migration_rejects_sensitive_or_invalid_mirrors(migration_roots, payload, capsys):
    source, target = migration_roots
    (source / 'plugin_data' / migration.GCP / 'config.json').write_bytes(payload)
    assert migration.main(['--source', str(source), '--target', str(target)]) == 1
    captured = capsys.readouterr()
    assert not captured.out and not json.loads(captured.err)['ok']
    assert 'sentinel' not in captured.err and not target.parent.exists()


@pytest.mark.parametrize('fault', ['copy', 'corrupt', 'source_change', 'target_created', 'parent_created'])
def test_migration_failure_never_publishes_partial_copy(migration_roots, monkeypatch, fault, capsys):
    source, target = migration_roots
    copyfile = migration.shutil.copyfile
    before = _migration_tree(source)

    def faulty_copy(src, dst):
        copyfile(src, dst)
        if fault == 'copy':
            raise OSError('sentinel')
        if fault == 'corrupt':
            dst.write_bytes(b'x' * dst.stat().st_size)
        elif fault == 'source_change':
            (source / 'plugin_data/changed').touch()
        elif fault == 'parent_created':
            target.parent.mkdir(exist_ok=True)
        elif fault == 'target_created':
            target.mkdir(parents=True, exist_ok=True)
            (target / 'keep').write_bytes(b'concurrent')

    monkeypatch.setattr(migration.shutil, 'copyfile', faulty_copy)
    assert migration.main(['--source', str(source), '--target', str(target)]) == 1
    captured = capsys.readouterr()
    assert not captured.out and 'sentinel' not in captured.err
    assert not json.loads(captured.err)['ok']
    if fault != 'source_change':
        assert _migration_tree(source) == before
    if fault == 'target_created':
        assert (target / 'keep').read_bytes() == b'concurrent'
    elif fault == 'parent_created':
        assert target.parent.is_dir() and not target.exists()
    else:
        assert not target.parent.exists()
    assert not list(target.parent.parent.glob('.shim-migration-*'))


GROUP = dict(sessionId='qq:group:456', userId='123', groupId='456', text='hello', messageId='1234')
MOCK = '''
from astrbot.api.star import Star
from astrbot.api.event import filter

class Example(Star):
    async def initialize(self):
        self.context.register_web_page('test', 'ui')
        self.context.register_web_api('/sample5/info', self.info, ['GET'])
    async def info(self):
        return {'test': self.config['limit'], 'token': self.config['token']}
    @filter.command('show', alias={'s'})
    async def show(self, event):
        yield event.plain_result('limit=' + str(self.config['limit']))
    @filter.on_llm_request()
    async def enrich(self, event, req):
        req.system_prompt += 'HELLO_LAYER5'
    @filter.llm_tool('hello_test')
    async def hello(self, event):
        """Return a greeting."""
        return 'hello from shim'
'''


def sandbox(root, **kwargs):
    path = root / 'config/global_config.yaml'
    path.parent.mkdir()
    path.write_text(yaml.safe_dump(dict(paths=dict(data_dir='../data', plugin_dirs=['../plugins']),
        identity=dict(owner_id='123'), **kwargs)), 'utf8')
    return path


@pytest.fixture
async def client(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    async with TestClient(TestServer(create_app(sandbox(tmp_path)))) as client:
        yield client


async def test_real_8871_http_process_round_trip(tmp_path):
    """Exercise the actual CLI listener, not only aiohttp's in-process TestClient."""
    config = sandbox(tmp_path)
    command = [sys.executable, '-B', str(Path(__file__).resolve().parents[1] / 'shim_server.py'),
               '--config', str(config), '--data-dir', str(tmp_path / 'data'), '--shadow-mode']
    flags = getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0)
    process = subprocess.Popen(command, cwd=tmp_path, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               creationflags=flags, env={**os.environ, 'PYTHONUNBUFFERED': '1'})
    base = 'http://127.0.0.1:8871'
    try:
        async with httpx.AsyncClient(base_url=base, timeout=3, trust_env=False) as http:
            deadline = asyncio.get_running_loop().time() + 10
            health = None
            while asyncio.get_running_loop().time() < deadline:
                if process.poll() is not None:
                    out, err = process.communicate()
                    pytest.fail(f'shim_server exited early: {err.decode(errors="replace")[-2000:]}')
                try:
                    response = await http.get('/health')
                    if response.status_code == 200:
                        health = response.json()
                        break
                except (httpx.HTTPError, OSError):
                    pass
                await asyncio.sleep(.05)
            assert health and health['ok'] and health['ready']
            health_probe = (await http.get('/health?probe=1')).json()
            assert health_probe['ok'] and all(row['skipped'] for row in health_probe['probe'].values())
            overview = (await http.get('/api/v2/admin/overview')).json()
            assert overview['ok'] and overview['shim']['port'] == 8871
            commands = (await http.get('/api/v1/commands')).json()
            assert commands == {'ok': True, 'commands': []}
            decision = (await http.post('/api/v1/decision', json=GROUP)).json()
            assert decision['ok'] and decision['verdict'] in ('direct', 'ignore', 'auto')
            enrich = (await http.post('/api/v1/context/enrich', json=GROUP)).json()
            assert enrich['ok'] and enrich['blocks'] == []
            events = (await http.post('/api/v1/events', json=dict(event='message.received', **GROUP))).json()
            assert events['ok'] and events['dispatched']
            gate = (await http.post('/api/v1/reply/preflight', json=GROUP)).json()
            assert gate['ok'] and gate['allowed']
            decorated = (await http.post('/api/v1/result/decorate', json={**GROUP, 'text': 'reply'})).json()
            assert decorated['ok'] and decorated['text'] == 'reply'
            tools = (await http.get('/api/v1/tools')).json()
            assert tools['ok'] and len(tools['tools']) == 6
            assert {tool['pluginId'] for tool in tools['tools']} == {None}
            lorebooks = (await http.get('/api/v1/lorebooks/list')).json()
            assert lorebooks['ok'] and lorebooks['books'] == []
            traces = (await http.get('/api/v2/admin/traces?limit=5')).json()
            assert traces['ok'] and traces['traces']
    finally:
        if process.poll() is None:
            if os.name == 'nt' and flags:
                process.send_signal(signal.CTRL_BREAK_EVENT)
            else:
                process.send_signal(signal.SIGINT)
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.terminate()
            process.wait(timeout=5)
        stdout, stderr = process.communicate()
        assert process.poll() is not None
        assert b'private-sentinel' not in stdout + stderr


async def call(client, method, path, data=None, status=200):
    response = await client.request(method, path, json=data)
    raw = await response.text()
    assert 'private-sentinel' not in raw
    assert response.status == status, (method, path, raw)
    result = json.loads(raw)
    if status >= 400:
        assert not result['ok'] and result['error'] and result['message']
    else:
        assert result['ok'], (method, path, result)
    return result


async def test_settings_and_errors(client, tmp_path):
    runtime = client.server.app[RUNTIME]
    config = PREFIX + '/global-config'
    overview = await call(client, 'GET', PREFIX + '/overview')
    assert overview['shim']['shadowMode'] and overview['counts']['providersTotal'] == 5
    assert (await call(client, 'GET', config))['config']['identity']['ownerId'] == '123'
    patch = dict(identity=dict(ownerId='225', robotId='300', wakePrefixes=['wake']), network=dict(maxConnections=7),
                 persona=dict(defaultPersonaId='sample', fallbackSystemPrompt='prompt5'))
    raw = await call(client, 'PUT', config, dict(config=patch))
    assert raw['config']['identity']['ownerId'] == runtime.layer.rules.owner_id == '225'
    assert runtime.context.get_self_id() == '300'
    assert runtime.context.provider_manager.network.settings.max_connections == 7
    assert (await runtime.context.persona_manager.get_default_persona()).system_prompt == 'prompt5'
    assert GlobalSettings.load(runtime.config).identity.owner_id == '225'
    assert json.loads((tmp_path / 'data/cmd_config.json').read_text('utf8'))['owner_id'] == '225'
    assert (await call(client, 'POST', '/api/v1/decision', dict(GROUP, text='wake now')))['verdict'] == 'direct'
    before = runtime.config.read_bytes()
    await call(client, 'PUT', config, dict(host=dict(enrichTimeoutMs=-1)), 400)
    await call(client, 'PUT', config, [], 400)
    await call(client, 'GET', PREFIX + '/missing', status=404)
    await call(client, 'GET', PREFIX + '/providers/offline-chat/models', status=409)
    assert runtime.config.read_bytes() == before


async def test_lorebook_data_plane_crud(client):
    prefix = '/api/v1/lorebooks/'
    created = await call(client, 'POST', prefix + 'create', {'name': 'Layer 5'})
    book_id = created['book']['id']
    entry = await call(client, 'POST', prefix + 'entry', {
        'bookId': book_id, 'entry': {'content': 'moon', 'key': ['moon'], 'constant': True},
    })
    assert entry['entry']['raw']['content'] == 'moon'
    loaded = await call(client, 'GET', prefix + f'get?bookId={book_id}')
    assert json.loads(loaded['entries'][0]['entryText'])['key'] == ['moon']
    selected = await call(client, 'POST', prefix + 'selection',
                          {'bookId': book_id, 'uids': [entry['entry']['uid']], 'enabled': False})
    assert selected['updated'] == 1
    exported = await call(client, 'GET', prefix + f'export?bookId={book_id}')
    assert json.loads(exported['dataText'])['entries']
    settings = await call(client, 'POST', prefix + 'settings', {'budgetTokens': 23})
    assert settings['settings']['budgetTokens'] == 23
    assert (await call(client, 'GET', prefix + 'settings'))['settings']['budgetTokens'] == 23
    assert (await call(client, 'POST', prefix + 'entry-delete',
                       {'bookId': book_id, 'uid': entry['entry']['uid']}))['deleted']
    assert (await call(client, 'POST', prefix + 'delete', {'bookId': book_id}))['deleted']
    assert (await call(client, 'GET', prefix + 'list'))['books'] == []


async def test_providers_loopback_only(tmp_path, monkeypatch):
    secret = 'private-sentinel'
    monkeypatch.setenv('SHIM_LOCAL_KEY', secret)
    seen = []

    async def models(request):
        seen.append(request.headers.get('Authorization'))
        if len(seen) == 3:
            return web.Response(text=secret, status=403)
        return web.json_response({'data': [{'id': 'good'}, {'id': secret}]})

    app = web.Application()
    app.router.add_get('/v1/models', models)
    url = PREFIX + '/providers'
    path = sandbox(tmp_path, providers=dict(mode='online'))
    async with TestServer(app) as mock, TestClient(TestServer(create_app(path))) as client:
        cfg = dict(id='mock', model='m', baseUrl=str(mock.make_url('/v1')), apiKeyEnv='SHIM_LOCAL_KEY')
        await call(client, 'POST', url, dict(cfg, apiKey=secret), 400)
        result = await call(client, 'POST', url, cfg)
        assert result['providers'][0]['hasKey'] and result['providers'][0]['apiKeyMasked'] == '***'
        for unchanged in ('', '__UNCHANGED__'):
            await call(client, 'PUT', url + '/mock', dict(apiKey=unchanged, apiKeyEnv=unchanged))
        await call(client, 'PUT', url + '/routing', dict(defaultChatProviderId='mock:override'))
        assert client.server.app[RUNTIME].context.get_using_provider().get_model() == 'override'
        assert (await call(client, 'POST', url + '/mock/probe'))['models'][0] == 'good'
        assert (await call(client, 'GET', url + '/mock/models'))['models'] == ['good', '***']
        await call(client, 'POST', url + '/mock/probe', status=502)
        assert seen == ['Bearer ' + secret] * 3
        rows = (await call(client, 'GET', url))['providers']
        assert rows[0]['stats']['calls'] == 3 and rows[0]['stats']['failures'] == 1
        await call(client, 'POST', url, dict(cfg, id='vec', capability='embedding', embeddingDim=100))
        assert 'warning' in await call(client, 'PUT', url + '/vec', dict(embeddingDim=101))
        await call(client, 'DELETE', url + '/vec')
        await call(client, 'DELETE', url + '/mock', status=400)
        await call(client, 'PUT', url + '/routing', dict(defaultChatProviderId=''))
        await call(client, 'DELETE', url + '/mock')
        assert secret not in path.read_text('utf8')


async def test_plugin_lifecycle_rules_web_and_mapping(client, tmp_path):
    root = tmp_path / 'plugins/sample5'
    ui = root / 'pages/ui'
    ui.mkdir(parents=True)
    (ui / 'index.html').write_text('<head></head>')
    (ui / 'worker.js').write_text('worker')
    (root / 'main.py').write_text(MOCK)
    (root / '_conf_schema.json').write_text(json.dumps(dict(limit=dict(type='int', default=2),
        token=dict(type='string', default=''), owner=dict(type='string', default=''))))
    locale = root / '.astrbot-plugin/i18n'
    locale.mkdir(parents=True)
    (locale / 'zh-CN.json').write_text(json.dumps({'config': {'limit': {'description': '数字'}}}))
    base = PREFIX + '/plugins'
    plugin = base + '/sample5'
    assert not (await call(client, 'GET', base))['plugins']
    assert (await call(client, 'POST', base + '/scan'))['plugins'][0]['state'] == 'disabled'
    assert (await call(client, 'POST', plugin + '/enable'))['plugins'][0]['webPages']
    await call(client, 'POST', plugin + '/reload')
    rules = (await call(client, 'GET', PREFIX + '/behavior/rules'))['rules']
    rules['plugin_profiles']['sample5'] = dict(context_stage_order=17,
        config_policy_locks={'owner': '${global.identity.owner_id}'})
    rules['global_guards'].append(dict(id='private_skip', events=['*'], applies_to_plugins=['sample5'],
                                       skip_when=dict(is_private=True)))
    await call(client, 'PUT', PREFIX + '/behavior-rules', dict(rules=rules))
    await call(client, 'PUT', PREFIX + '/behavior/rules', dict(version=0), 400)
    assert (await call(client, 'GET', PREFIX + '/behavior-rules'))['rules'] == rules
    url = plugin + '/config'
    cfg = await call(client, 'GET', url)
    assert cfg['schema']['limit']['description'] == '数字' and cfg['specialOptions']['select_provider']
    assert cfg['lockedFields']['owner']['value'] == '123'
    await call(client, 'PUT', url, dict(values=dict(limit='x')), 400)
    data = await call(client, 'PUT', url, dict(values=dict(limit=7, owner='wrong', token='private-sentinel')))
    assert data['reloaded'] and data['values']['owner'] == '123'
    await call(client, 'PUT', url, dict(values=data['values']))
    assert json.loads(Path(data['configPath']).read_text('utf8'))['token'] == 'private-sentinel'
    assert 'AstrBotPluginPage' in await (await client.get('/plug/sample5/page')).text()
    assert await (await client.get('/plug/sample5/assets/worker.js')).text() == 'worker'
    info = await (await client.get('/plug/sample5/api/info')).json()
    assert info['test'] == 7 and info['token'] == '__UNCHANGED__'
    v1 = '/api/v1/'
    cmd = (await call(client, 'GET', v1 + 'commands'))['commands'][0]
    assert 's' in cmd['aliases'] and cmd['command'] == 'show'
    for endpoint, payload in [('commands/execute', dict(GROUP, text='/show', command='show')),
                              ('events', dict(event='message.received', payload=dict(GROUP, text='/s')) )]:
        assert (await call(client, 'POST', v1 + endpoint, payload))['reply'] == 'limit=7'
    result = await call(client, 'POST', v1 + 'context/enrich', GROUP)
    assert 'HELLO_LAYER5' in result['systemPrompt'] and result['blocks'][0]['priority'] == 17
    result = await call(client, 'POST', v1 + 'context/enrich', dict(userId='123', sessionId='qq:private:123', text='hi'))
    assert not result['blocks']
    tools = (await call(client, 'GET', v1 + 'tools'))['tools']
    assert any(t['name'] == 'hello_test' for t in tools)
    answer = await call(client, 'POST', v1 + 'tools/call', dict(GROUP, name='hello_test', arguments={}))
    assert 'hello from shim' in str(answer)
    topology = await call(client, 'GET', PREFIX + '/behavior/introspect')
    assert any(h['hits'] and h['pluginId'] == 'sample5' for h in topology['handlers'])
    runtime = client.server.app[RUNTIME]
    with runtime.manager.scope('sample5'):
        assert not await runtime.context.send_message('qq:group:456', 'blocked')
    rows = (await call(client, 'GET', PREFIX + '/behavior/traces?limit=50'))['traces']
    assert any(r.get('stage') == 17 and r['diffChars'] == len('HELLO_LAYER5') for r in rows)
    assert any(r['kind'] == 'guard' and r['blocked'] for r in rows)
    assert (await call(client, 'GET', PREFIX + '/traces?limit=1'))['traces'][0]['kind'] == 'outbound'
    assert (await call(client, 'POST', url + '/reset'))['values']['limit'] == 2
    await call(client, 'POST', plugin + '/disable')
    assert not (await call(client, 'GET', v1 + 'commands'))['commands']
    assert (await client.get('/plug/sample5/page')).status == 404
    assert GlobalSettings.load(runtime.config).enabled_plugins == []


def test_bounded_trace():
    traces = TraceBuffer(2)
    for i in range(5):
        traces.record('test', count=i)
    assert [r['count'] for r in traces.recent()] == [4, 3]

