"""Layer 2 contract tests. No real transport, probes, or live configuration."""
import asyncio
import json
import logging
from pathlib import Path

import httpx
import pytest
import yaml

from core_config.global_settings import GlobalSettings, NetworkSettings
from core_config.network_client import NetworkClient, NetworkError

EXAMPLE = Path(__file__).resolve().parents[1] / 'config/global_config.example.yaml'


def load(tmp_path, **data):
    source = tmp_path / 'config.yaml'
    source.write_text(yaml.safe_dump({'paths': {'data_dir': 'data'}, **data}), encoding='utf-8')
    return GlobalSettings.load(source)


def fake_pool(settings, handler):
    from core_config.provider_pool import ProviderPool
    net = NetworkClient(settings.network, transport=httpx.MockTransport(handler))
    return ProviderPool(settings, network=net)


def unexpected(request):
    pytest.fail('unexpected HTTP call')


def test_example(tmp_path, monkeypatch):
    monkeypatch.setenv('ASTRBOT_SHIM_CONFIG', str(EXAMPLE))
    monkeypatch.setenv('SHIM_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('SHIM_OWNER_ID', '321')
    monkeypatch.setenv('SHIM_CHAT_KEY', 'do-not-serialize-this')
    settings = GlobalSettings.load()
    assert settings.host.port == 8871 and settings.host.shadow_mode
    assert settings.providers.mode == 'offline'
    assert settings.paths.data_dir == tmp_path
    assert settings.paths.plugin_dirs == [EXAMPLE.parents[2] / 'plugins']
    assert settings.project()['admins_id'][0] == '321'
    assert not settings.network.trust_env
    assert settings.public_dict()['providers']['instances'][0]['has_key']
    assert not list(tmp_path.iterdir())
    target = settings.write_projection()
    assert target == tmp_path / 'cmd_config.json'
    assert json.loads(target.read_text('utf8')) == settings.project()
    for output in (str(settings), repr(settings), str(settings.model_dump()), settings.model_dump_json(),
                   settings.model_dump_json(by_alias=True), json.dumps(settings.public_dict()),
                   target.read_text('utf8')):
        assert 'do-not-serialize-this' not in output


def test_config_and_session_projection(tmp_path, monkeypatch):
    monkeypatch.setenv('TEST_PLATFORM', 'test-platform')
    settings = load(tmp_path, paths={'data_dir': './storage', 'plugin_dirs': ['first', 'second']},
                    identity={'owner_id': 12, 'admin_ids': ['12', '13', 13], 'wake_prefixes': ['!'],
                              'platform_id': '${TEST_PLATFORM}'},
                    session_overrides={'a': {'wake_prefix': ['?'], 'default_persona_id': 'one'}},
                    providers={'routing': {'by_session': {'a': 'offline-chat:new'}}})
    assert settings.paths.plugin_dirs == [tmp_path / 'first', tmp_path / 'second']
    view = settings.project()
    assert view['data'] == view['plugin.data_dir'] == str(tmp_path / 'storage')
    assert view['admins_id'] == ['12', '13'] and view['platform'][0]['id'] == 'test-platform'
    assert settings.project('a')['wake_prefix'] == ['?']
    assert view['session_overrides']['a']['provider_settings']['default_provider_id'] == 'offline-chat:new'
    assert settings.project('a')['provider_settings']['default_persona_id'] == 'one'
    view['wake_prefix'].clear()
    view['provider'][0]['id'] = 'changed'
    assert settings.project()['wake_prefix'] == ['!']
    assert settings.project()['provider'][0]['id'] == 'offline-chat'


@pytest.mark.parametrize('bad', [
    'identity: {access_token: fake-private-value}',
    'bridge_callback: {token: fake-private-value}',
    'network: {external_proxy_url: "http://user:fake-private-value@proxy.invalid"}',
    'providers: {instances: [{id: a, model: m, api_key: fake-private-value}]}',
    'providers: {instances: [{id: a, model: m, base_url: "https://example.invalid/?key=fake-private-value"}]}',
    'providers: {instances: [{id: a, model: m, api_key_env: "${TEST_BINDING}"}]}',
    'identity: {bot_name: "${TEST_BINDING}", access_token_env: TEST_BINDING}',
    'identity: {bot_name: "${TEST_API_KEY}"}',
    'identity: {broken: fake-private-value',
])
def test_bad_secrets_are_rejected_without_echo(tmp_path, monkeypatch, bad):
    monkeypatch.setenv('TEST_BINDING', 'fake-private-value')
    monkeypatch.setenv('TEST_API_KEY', 'fake-private-value')
    path = tmp_path / 'invalid.yaml'
    path.write_text(bad, encoding='utf8')
    with pytest.raises(ValueError) as exc:
        GlobalSettings.load(path)
    assert 'fake-private-value' not in str(exc.value)
    assert exc.value.__context__ is None


@pytest.mark.parametrize('providers', [
    {'instances': [{'id': 'a', 'model': 'm', 'aliases': ['A']}]},
    {'instances': [{'id': 'a', 'model': 'm', 'capability': 'embedding'}]},
    {'mode': 'online', 'instances': [{'id': 'a', 'model': 'm'}]},
    {'routing': {'default_chat_provider_id': 'offline-stt'}},
    {'routing': {'by_plugin': {'p': 'missing:model'}}},
])
def test_invalid_registry(tmp_path, providers):
    with pytest.raises(ValueError):
        load(tmp_path, providers=providers)


@pytest.mark.asyncio
async def test_exact_routes_shared_connections_and_close(monkeypatch):
    for name in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE'):
        monkeypatch.setenv(name, 'invalid env value')
    settings = NetworkSettings(trust_env=True, external_proxy_url='http://proxy.invalid:8080',
                               no_proxy_hosts=['internal.invalid', '[2001:db8::1]'])
    assert settings.trust_env is False
    direct = httpx.MockTransport(lambda req: httpx.Response(200, text='direct'))
    proxy = httpx.MockTransport(lambda req: httpx.Response(200, text='proxy'))
    client = NetworkClient(settings, transport=direct, proxy_transport=proxy)
    for host in ('localhost', 'LOCALHOST.', '127.35.1.2', '[::1]', '[::ffff:127.0.0.1]',
                 'INTERNAL.invalid', '[2001:db8::1]'):
        response = await client.request('GET', f'http://{host}:4321/test', use_proxy=True)
        assert response.text == 'direct'
    for host in ('localhost.invalid', '127.0.0.1.invalid', 'internal.invalid.example',
                 'sub.internal.invalid', '192.0.2.1', '[2001:db8::2]'):
        assert (await client.request('GET', f'https://{host}/test')).text == 'proxy'
    assert (await client.request('GET', 'https://remote.invalid', use_proxy=False)).text == 'direct'
    assert len(client._clients) == 2
    assert all(not c.trust_env for c in client._clients.values())
    await client.close()
    await client.close()
    assert all(c.is_closed for c in client._clients.values())
    with pytest.raises(NetworkError):
        await client.request('GET', 'https://remote.invalid')
    other = NetworkClient(NetworkSettings(), transport=httpx.MockTransport(unexpected))
    with pytest.raises(NetworkError):
        await other.request('GET', 'https://remote.invalid', use_proxy=True)
    await other.close()


@pytest.mark.asyncio
async def test_routing_precedence_and_concurrent_scopes(tmp_path):
    from astrbot.core.provider.provider import EmbeddingProvider, Provider
    settings = load(tmp_path, providers={'instances': [
        {'id': 'first', 'model': 'a'}, {'id': 'main', 'model': 'b', 'aliases': ['chat-alias']},
        {'id': 'unused', 'model': 'c', 'enabled': False},
        {'id': 'v', 'capability': 'embedding', 'model': 'm', 'embedding_dim': 2},
        {'id': 'w', 'capability': 'embedding', 'model': 'n', 'embedding_dim': 3}],
        'routing': {'default_chat_provider_id': 'main', 'default_embedding_provider_id': 'w',
                    'by_plugin': {'p': {'chat': 'first', 'embedding': 'v'}},
                    'by_session': {'s': 'chat-alias:session-model'}}})
    pool = fake_pool(settings, unexpected)
    default = pool.get_using_provider()
    assert isinstance(default, Provider) and default is pool.get_all_providers()[0]
    assert default is pool.inst_map['chat-alias'] is pool.get_provider_by_id('MAIN')
    assert pool.get_provider_by_id('unused') is None
    assert pool.get_provider_by_id('unknown:bad') is None
    assert pool.get_provider_by_id('chat-alias:family:tag').get_model() == 'family:tag'
    assert pool.get_provider_by_id('org/model').get_model() == 'org/model'
    assert default.get_model() == 'b' and len(pool.get_all_providers()) == 2
    assert pool.get_all_embedding_providers()[0].get_dim() == 3
    assert isinstance(pool.get_provider_by_id('v:custom'), EmbeddingProvider)
    assert pool.get_using_provider('s', 'p', 'embedding').get_dim() == 2
    assert pool.get_using_provider('s', 'p').get_model() == 'session-model'
    assert pool.get_provider_by_id('first', umo='s', plugin_id='p') is pool.inst_map['first']

    async def scoped(name):
        with pool.plugin_scope(name):
            await asyncio.sleep(0)
            return pool.get_using_provider().get_model(), pool.get_provider_by_id('bare').meta().id

    assert await asyncio.gather(scoped('p'), scoped('q')) == [('a', 'first:bare'), ('b', 'main:bare')]
    assert pool.get_using_provider() is default
    from astrbot.core.star.context import current_package
    token = current_package.set('p')
    try:
        assert pool.get_using_provider().get_model() == 'a'
        assert pool.get_using_provider('s').get_model() == 'session-model'
    finally:
        current_package.reset(token)
    await pool.close()


@pytest.mark.asyncio
async def test_offline_preserves_sdk_instances_without_io(tmp_path):
    from core_config.provider_pool import OfflineError
    pool = fake_pool(load(tmp_path, providers={'mode': 'offline'}), unexpected)
    assert len(pool.inst_map) == 5
    chat = pool.get_using_provider()
    assert await chat.get_models() == ['offline']
    with pytest.raises(OfflineError):
        await chat.text_chat('hello')
    with pytest.raises(OfflineError):
        await pool.get_all_embedding_providers()[0].get_embedding('abc')
    with pytest.raises(OfflineError):
        await pool.get_all_stt_providers()[0].get_text('missing.wav')
    with pytest.raises(OfflineError):
        await pool.get_all_tts_providers()[0].get_audio('a')
    assert await pool.get_all_rerank_providers()[0].rerank('q', ['doc']) == []
    assert not pool.network._clients
    await pool.close()


@pytest.mark.asyncio
async def test_online_chat_stream_and_secret_isolation(tmp_path, monkeypatch, caplog):
    from astrbot.core.provider.entities import LLMResponse
    from core_config.provider_pool import ProviderError
    caplog.set_level(logging.DEBUG)
    key = 'fake-secret-one'
    monkeypatch.setenv('TEST_LLM_BINDING', key)
    settings = load(tmp_path, providers={'mode': 'online', 'instances': [
        {'id': 'c', 'base_url': 'https://chat.invalid/v1/', 'api_key_env': 'TEST_LLM_BINDING',
         'model': 'm', 'max_retries': 1},
        {'id': 'other', 'base_url': 'https://chat.invalid/v1', 'model': 'second'}]})
    calls = []

    def handle(request):
        assert request.url.host == 'chat.invalid' and request.url.path == '/v1/chat/completions'
        assert 'cookie' not in request.headers
        body = json.loads(request.content)
        calls.append(body)
        if body['model'] == 'second':
            assert 'authorization' not in request.headers
            return httpx.Response(302, headers={'location': 'https://unexpected.invalid'})
        assert request.headers['authorization'] == 'Bearer ' + key
        if len(calls) == 1:
            return httpx.Response(503, text=key)
        if body.get('stream'):
            return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"A"}}]}\n\n'
                                  'data: {"choices":[{"delta":{"content":"B"}}]}\n\ndata: [DONE]\n')
        if body['model'] == 'denied':
            return httpx.Response(401, text=key)
        payload = json.dumps({'choices': [{'message': {'content': 'ok ' + key}}],
                              'usage': {'prompt_tokens': 4, 'completion_tokens': 2}})
        return httpx.Response(200, headers={'set-cookie': 'session=only-once'},
                              text=payload.replace('fake-', r'\u0066ake-'))

    pool = fake_pool(settings, handle)
    chat = pool.get_provider_by_id('c:custom')
    chat.provider_config['base_url'] = 'https://other.invalid'
    with pytest.raises(AttributeError):
        chat.base_url = 'https://other.invalid'
    result = await chat.text_chat('hello', system_prompt='system', contexts=[{'role': 'user', 'content': 'old'}],
                                  temperature=0, image_urls=['https://image.invalid/test'])
    assert isinstance(result, LLMResponse) and result.completion_text == 'ok ***'
    assert result.usage.total == 6
    assert calls[0] == calls[1] and calls[1]['temperature'] == 0 and calls[1]['model'] == 'custom'
    assert len(calls[1]['messages']) == 3
    assert [c.text async for c in chat.text_chat_stream('hello')] == ['A', 'B']
    with pytest.raises(NetworkError, match='401') as exc:
        await chat.text_chat('test', model='denied')
    assert key not in str(exc.value) + caplog.text + str(chat.provider_config) + repr(result)
    assert exc.value.__context__ is None
    with pytest.raises(NetworkError, match='302'):
        await pool.get_provider_by_id('other').text_chat('test')
    monkeypatch.delenv('TEST_LLM_BINDING')
    with pytest.raises(ProviderError):
        await chat.text_chat('no auth')
    assert len(calls) == 5
    await pool.close()


@pytest.mark.asyncio
async def test_sdk_context_routes_through_both_http_pools(tmp_path, monkeypatch):
    from astrbot.core import SharedPreferences
    from astrbot.core.provider.entities import LLMResponse, ProviderRequest
    from astrbot.core.star import context
    from astrbot.core.utils import astrbot_path
    from core_config.provider_pool import ProviderPool
    monkeypatch.setattr(context, 'sp', SharedPreferences())
    monkeypatch.setattr(context, 'astrbot_config', {})
    monkeypatch.setattr(context.StarTools, '_context', None)
    monkeypatch.setattr(astrbot_path, '_DATA', tmp_path)
    settings = load(tmp_path, network={'external_proxy_url': 'http://proxy.invalid'}, providers={
        'mode': 'online', 'instances': [
            {'id': 'a', 'base_url': 'https://a.invalid', 'model': 'm', 'use_proxy': False},
            {'id': 'b', 'base_url': 'https://b.invalid', 'model': 'n', 'use_proxy': True}],
        'routing': {'by_session': {'s': 'a:session'}, 'by_plugin': {'sample': 'b:plugin'}}})

    def transport(label):
        def handle(request):
            model = json.loads(request.content)['model']
            message = {'content': f'{label}/{request.url.host}/{model}'}
            return httpx.Response(200, json={'choices': [{'message': message}]})
        return httpx.MockTransport(handle)

    network = NetworkClient(settings.network, transport=transport('direct'), proxy_transport=transport('proxy'))
    pool = ProviderPool(settings, network=network)
    sdk = context.Context(settings.project(), data_dir=settings.paths.data_dir,
                          provider_manager=pool, config_view=settings.project)
    token = context.current_package.set('sample')
    try:
        assert sdk.get_config('s')['provider_settings']['default_provider_id'] == 'a:session'
        assert sdk.get_config()['provider_settings']['default_provider_id'] == 'b:plugin'
        assert (await sdk.llm_generate(prompt='hi')).text == 'proxy/b.invalid/plugin'
        result = await sdk.llm_manager.get_response(ProviderRequest(prompt='hi'), session_id='s')
        assert isinstance(result, LLMResponse) and result.text == 'direct/a.invalid/session'
        explicit = await sdk.llm_generate(chat_provider_id='b:explicit', prompt='hi', session_id='s')
        assert explicit.text == 'proxy/b.invalid/explicit'
    finally:
        context.current_package.reset(token)
        await pool.close()


@pytest.mark.asyncio
async def test_embeddings_rerank_and_speech(tmp_path):
    from astrbot.core.provider.entities import ProviderType, RerankResult
    from core_config.provider_pool import ProviderError
    settings = load(tmp_path, providers={'mode': 'online', 'instances': [
        dict(id=k, model='m', capability=k, base_url='https://upstream.invalid/v1', **opts)
        for k, opts in [('embedding', {'embedding_dim': 2}), ('rerank', {}), ('stt', {}), ('tts', {})]]})

    def handle(request):
        path = request.url.path
        if path.endswith('/embeddings'):
            batch = json.loads(request.content)['input']
            return httpx.Response(200, json={'data': [
                {'index': 1, 'embedding': [2, 3]}, {'index': 0, 'embedding': [0] if 'bad' in batch else [0, 1]}]})
        if path.endswith('/rerank'):
            if json.loads(request.content)['query'] == 'bad':
                raise httpx.ConnectTimeout('service unavailable')
            return httpx.Response(200, json={'results': [{'index': 1, 'relevance_score': 0.5}]})
        if path.endswith('/audio/transcriptions'):
            assert b'sample-bytes' in request.content and 'multipart' in request.headers['content-type']
            return httpx.Response(200, json={'text': 'stt result'})
        assert path.endswith('/audio/speech')
        return httpx.Response(200, content=b'sample-bytes', headers={'content-type': 'audio/mpeg'})

    pool = fake_pool(settings, handle)
    embed = pool.get_using_provider(capability=ProviderType.EMBEDDING)
    assert await embed.get_embeddings(['x', 'y']) == [[0, 1], [2, 3]]
    with pytest.raises(ProviderError, match='dimension'):
        await embed.get_embeddings(['bad', 'y'])
    assert embed.get_dim() == 2
    rank = pool.get_using_provider(capability='rerank')
    assert await rank.rerank('bad', ['a', 'b']) == []
    assert await rank.rerank('good', ['a', 'b']) == [RerankResult(index=1, relevance_score=0.5)]
    tts = pool.get_using_provider(capability='tts')
    assert tts.meta().provider_type is ProviderType.TEXT_TO_SPEECH
    audio = await tts.get_audio('abc')
    assert Path(audio).parent == tmp_path / 'data/temp'
    assert await pool.get_using_provider(capability='stt').get_text(audio) == 'stt result'
    await pool.close()
