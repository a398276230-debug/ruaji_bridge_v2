import json
import re
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

from astrbot import __version__
from astrbot.api.event import filter
from astrbot.api.provider import LLMResponse, ProviderRequest
from astrbot.api.star import Context, StarTools
from astrbot.core import SharedPreferences, astrbot_config
from astrbot.core.persona_mgr import PersonaManager
from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_client_proxy import AiocqhttpClientProxy
from astrbot.core.star.star_handler import EventType
from astrbot.core.utils import astrbot_path
from core_config.plugin_config_store import PluginConfigStore
from core_config.schema_parser import parse_plugin


def test_runtime_boundary():
    assert __version__ == '4.12.0'
    assert len(EventType) == 16
    for name in ('on_agent_begin', 'on_agent_done', 'on_plugin_loaded', 'on_plugin_unloaded',
                 'on_plugin_error', 'on_waiting_llm_request', 'on_llm_request', 'on_llm_response',
                 'on_calling_func_tool', 'on_using_llm_tool', 'on_llm_tool_respond', 'on_platform_loaded',
                 'on_decorating_result', 'after_message_sent', 'on_astrbot_loaded', 'event_message_type'):
        assert callable(getattr(filter, name))
    for path in (Path(__file__).parents[1] / 'runtime/astrbot').rglob('*.py'):
        text = path.read_text('utf-8').lower()
        assert not re.search(r'\bastrbot_plugin_\w+', text), path
        for word in ('livingmemory', 'living_memory', 'group_chat_plus', 'favour', 'hermes', 'lorebook'):
            assert word not in text, path


def test_data_path_and_stack(tmp_path, monkeypatch):
    astrbot_path.configure(tmp_path)
    monkeypatch.chdir(tmp_path.parent)
    module = ModuleType('nested_plugin.utils.cache')
    exec('from astrbot.api.star import StarTools\ndef locate(): return StarTools.get_data_dir()', vars(module))
    assert module.locate() == tmp_path / 'plugin_data/nested_plugin'
    assert StarTools.get_data_dir('explicit') == tmp_path / 'plugin_data/explicit'
    assert module.locate().is_dir()
    with pytest.raises(ValueError):
        StarTools.get_data_dir('../other')


async def test_scope_isolation_across_restart(tmp_path):
    path = tmp_path / 'prefs.json'
    prefs = SharedPreferences(path)
    prefs.set('flag', 1)
    for index, (scope, sid) in enumerate([('umo', '1'), ('umo', '2'), ('group', '1')]):
        prefs.put('flag', [index], scope=scope, scope_id=sid)
    prefs.remove('flag', scope='umo', scope_id='1')
    prefs = SharedPreferences(path)
    assert await prefs.get_async('flag') == 1
    assert await prefs.get_async('flag', scope='umo', scope_id='1') is None
    assert await prefs.get_async('flag', scope='umo', scope_id='2') == [1]
    assert await prefs.get_async('flag', scope='group', scope_id='1') == [2]


async def test_persona_sync_preserves_other_sections(tmp_path):
    soul = tmp_path / 'SOUL.md'
    original = b'# Head\r\n<Self-awareness>\r\nfirst\r\n</Self-awareness>\r\nFooter  '
    soul.write_bytes(original)
    manager = PersonaManager(tmp_path, soul_path=soul)
    assert (await manager.get_default_persona_v3())['prompt'] == 'first'
    await manager.update_persona(manager.default_persona_id, system_prompt='second')
    assert soul.read_bytes() == original.replace(b'first', b'second')
    soul.write_bytes(original.replace(b'first', b'third'))
    assert (await manager.get_default_persona()).system_prompt == 'third'
    assert (await PersonaManager(tmp_path).get_default_persona()).system_prompt == 'third'


async def test_context_legacy_and_modern_generation_and_queue(tmp_path):
    calls = []

    async def chat(**kwargs):
        calls.append(kwargs)
        return LLMResponse(completion_text=kwargs['prompt'] + '!')

    async def send(umo, message):
        calls.append((umo, message))
        return True

    provider = SimpleNamespace(text_chat=chat, meta=lambda: SimpleNamespace(id='chat'))
    context = Context({'admins_id': ['5'], 'session_overrides': {'a': {'admins_id': []}}}, tmp_path, send=send)
    context.register_provider(provider, 'test')
    context.set_default_provider(provider)
    assert context.get_config('a')['admins_id'] == [] and astrbot_config['admins_id'] == ['5']
    assert (await context.llm_generate('test', 'new', 'system', contexts=[{}])).completion_text == 'new!'
    assert (await context.llm_manager.get_response(ProviderRequest(prompt='old'), 'a')).result == 'old!'
    assert calls[0]['contexts'] == [{}] and calls[1]['session_id'] == 'a'
    context.get_event_queue().put_nowait('queued')
    assert context.get_event_queue().get_nowait() == 'queued'
    assert await StarTools.send_message('target', ['text'])
    assert calls[-1] == ('target', ['text'])
    await context.close()


async def test_composition_and_session_roundtrip(tmp_path):
    from bootstrap import create_context
    from core_config.global_settings import GlobalSettings
    from astrbot.core.platform.astrbot_message import umo_to_session_id
    from astrbot.core.message import MessageChain

    settings = GlobalSettings.model_validate({
        'paths': {'data_dir': tmp_path}, 'providers': {'mode': 'offline'},
        'session_overrides': {'aiocqhttp:GroupMessage:9': {'command_prefix': ['!']}}})
    context = create_context(settings)
    try:
        assert (tmp_path / 'cmd_config.json').exists()
        event = context.platform.build_event({'sessionId': 'qq:group:9', 'userId': '1', 'text': 'hi',
            'segments': [{'type': 'text', 'data': {'text': 'hi'}}], 'atTargets': ['2']})
        assert event.get_session_id() == '9'
        assert umo_to_session_id(event.unified_msg_origin) == 'qq:group:9'
        assert context.get_config(event.unified_msg_origin)['command_prefix'] == ['!']
        assert {s['type'] for s in MessageChain(event.get_messages()).to_segments()} == {'at', 'text'}
        context.platform.commit_event(event)
        assert context.get_event_queue().get_nowait() is event
        assert not await context.send_message(event.unified_msg_origin, ['hello'])
        cid = await context.conversation_manager.new_conversation(event.unified_msg_origin)
        assert await context.conversation_manager.get_curr_conversation_id(event.unified_msg_origin) == cid
    finally:
        await context.close()


async def test_action_callback_guard():
    calls = []
    def callback(action, **params):
        calls.append(action)
        return params
    client = AiocqhttpClientProxy(callback, allowed_bot_actions=['send_poke'])
    assert await client.get_msg(message_id=20) == {'message_id': 20}
    with pytest.raises(PermissionError):
        await client.send_poke(user_id=12)
    live = AiocqhttpClientProxy(callback, shadow_mode=False, allowed_bot_actions=['send_poke'])
    await live.call_action('send_poke', user_id=12)
    with pytest.raises(PermissionError):
        await live.other_write()
    assert calls == ['get_msg', 'send_poke']


def test_schema_i18n_validation_mirror_and_locks(tmp_path):
    root = tmp_path / 'plugin'
    locale = root / '.astrbot-plugin/i18n/en.json'
    locale.parent.mkdir(parents=True)
    locale.write_text(json.dumps({'metadata': {'display_name': 'Local'}, 'config': {'a': {'count': {'hint': 'limit'}}}}))
    (root / 'metadata.yaml').write_text('name: plugin\nversion: v1\n')
    fields = {'a': {'type': 'object', 'items': {'count': {'type': 'int', 'min': 1, 'default': 4},
                                                  'enabled': {'type': 'bool', 'default': False}}}}
    (root / '_conf_schema.json').write_text(json.dumps(fields))
    schema = parse_plugin(root)
    metadata, localized = schema.localized('en')
    assert metadata['display_name'] == 'Local' and localized['a']['items']['count']['hint'] == 'limit'
    store = PluginConfigStore(tmp_path / 'config', tmp_path / 'data', {'plugin': {'a.enabled': True}})
    cfg = store.load('plugin', schema)
    assert cfg['a'] == {'count': 4, 'enabled': True}
    cfg.save_config({'a': {'count': 7, 'enabled': False}})
    assert cfg['a']['enabled'] and store.versions['plugin'] == 2
    path, mirror = store.paths('plugin')
    assert path.read_bytes() == mirror.read_bytes()
    for value in [True, 'bad', 0]:
        with pytest.raises(ValueError):
            cfg.save_config({'a': {'count': value}})
    assert json.loads(path.read_bytes())['a']['count'] == 7
    mirror.write_text(json.dumps({'a': {'count': 8}}))
    assert store.load('plugin', schema)['a']['count'] == 8


def test_live_package_defaults_and_translations():
    plugins = list(Path(__file__).resolve().parents[2].glob('astrbot_plugin_*'))
    assert len(plugins) >= 3
    for package in plugins:
        schema = parse_plugin(package)
        assert schema.resolve({})
        for locale in schema.i18n:
            metadata, fields = schema.localized(locale)
            assert metadata['name'] and fields.keys() == schema.fields.keys()
