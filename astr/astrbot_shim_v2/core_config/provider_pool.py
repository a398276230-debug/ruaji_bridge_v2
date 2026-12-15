"""OpenAI-compatible SDK adapters sharing one explicitly routed HTTP client."""
from __future__ import annotations

import json
import math
import os
import sys
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from tempfile import NamedTemporaryFile
from astrbot.core.exceptions import ProviderError

from astrbot.core.provider.entities import LLMResponse, ProviderMeta, ProviderType, RerankResult, TokenUsage
from astrbot.core.provider.provider import (
    AbstractProvider, EmbeddingProvider, Provider, RerankProvider, STTProvider, TTSProvider,
)

from .global_settings import CAPABILITIES, GlobalSettings, ProviderConfig, kind_of
from .network_client import NetworkClient, NetworkError


class OfflineError(ProviderError):
    pass


def _json(text: str) -> dict:
    try:
        data = json.loads(text)
        if isinstance(data, dict) and 'error' not in data:
            return data
    except ValueError:
        pass
    raise ProviderError('invalid upstream response')


class _Binding:
    def __init__(self, pool: ProviderPool, config: ProviderConfig):
        super().__init__(provider_config=config.sdk_config())
        self._pool = pool
        self._config = config
        self.provider_id = config.id

    @property
    def base_url(self) -> str:
        return self._config.base_url

    def meta(self) -> ProviderMeta:
        return ProviderMeta(id=self.provider_id, model=self.get_model(), type=self.provider_config['type'],
                            provider_type=ProviderType(CAPABILITIES[self._config.capability]))

    def _options(self) -> dict:
        if self._pool.offline:
            raise OfflineError('provider pool is offline')
        cfg = self._config
        options = {'use_proxy': cfg.use_proxy, 'max_retries': cfg.max_retries}
        if cfg.timeout_s is not None:
            options['timeout'] = cfg.timeout_s
        if cfg.api_key_env:
            key = os.getenv(cfg.api_key_env, '').strip()
            if not key or not key.isascii() or not key.isprintable():
                raise ProviderError('missing or invalid provider credential')
            options['headers'] = {'Authorization': 'Bearer ' + key}
        return options

    @staticmethod
    def _decode(text, options):
        # Some gateways echo request details in successful responses too.
        data = _json(text)
        auth = options.get('headers', {}).get('Authorization')
        if not auth:
            return data
        key = auth.removeprefix('Bearer ')

        def redact(value):
            if isinstance(value, str):
                return value.replace(key, '***')
            if isinstance(value, dict):
                return {name: redact(item) for name, item in value.items()}
            if isinstance(value, list):
                return [redact(item) for item in value]
            return value

        return redact(data)

    async def _request(self, path, *, method='POST', **kwargs):
        options = self._options()
        response = await self._pool.network.request(method, self.base_url + path, **options, **kwargs)
        return self._decode(response.text, options)

    async def get_models(self, refresh=False) -> list[str]:
        if not refresh:
            return list(dict.fromkeys([self.get_model(), *self._config.available_models]))
        data = await self._request('/models', method='GET')
        rows = data.get('data')
        if not isinstance(rows, list):
            raise ProviderError('invalid model list')
        models = [row['id'] for row in rows if isinstance(row, dict) and isinstance(row.get('id'), str)]
        self._config.available_models = list(dict.fromkeys(models))
        return list(self._config.available_models)


def _completion(data, *, chunk=False):
    try:
        message = data['choices'][0]['delta' if chunk else 'message']
        text = message.get('content') or ''
        if not isinstance(text, str):
            raise TypeError
        result = LLMResponse(role=message.get('role') or 'assistant', completion_text=text,
                             reasoning_content=message.get('reasoning_content'), id=data.get('id'), is_chunk=chunk)
        if usage := data.get('usage'):
            cached = (usage.get('prompt_tokens_details') or {}).get('cached_tokens', 0)
            result.usage = TokenUsage(input_other=usage.get('prompt_tokens', 0) - cached,
                                      input_cached=cached, output=usage.get('completion_tokens', 0))
        for call in message.get('tool_calls') or []:
            function = call['function']
            result.tools_call_ids.append(call.get('id', ''))
            result.tools_call_name.append(function.get('name', ''))
            args = function.get('arguments') or '{}'
            result.tools_call_args.append(args if chunk else json.loads(args))
        return result
    except (ValueError, KeyError, TypeError, IndexError, AttributeError):
        pass
    raise ProviderError('invalid chat response')


class Chat(_Binding, Provider):
    def _payload(self, prompt='', session_id=None, image_urls=None, func_tool=None, contexts=None,
                 system_prompt=None, tool_calls_result=None, model=None, **kwargs):
        messages = []
        if system_prompt:
            messages.append({'role': 'system', 'content': system_prompt})
        for item in contexts or []:
            if hasattr(item, 'model_dump'):
                item = item.model_dump(exclude_none=True)
            if isinstance(item, dict) and item.get('role'):
                messages.append(item)
        if tool_calls_result:
            results = getattr(tool_calls_result, 'tool_calls_result', tool_calls_result)
            messages.extend(m for m in results if isinstance(m, dict) and m.get('role'))
        parts = kwargs.get('extra_user_content_parts') or []
        if image_urls or parts:
            content = [{'type': 'text', 'text': prompt}] if prompt else []
            content.extend({'type': 'image_url', 'image_url': {'url': url}} for url in image_urls or [])
            content.extend(part.model_dump() if hasattr(part, 'model_dump') else part for part in parts)
            messages.append({'role': 'user', 'content': content})
        elif prompt:
            messages.append({'role': 'user', 'content': prompt})
        body = {'model': model or self.get_model(), 'messages': messages}
        if func_tool:
            for method in ('get_func_desc_openai_style', 'openai_schemas'):
                if hasattr(func_tool, method):
                    func_tool = getattr(func_tool, method)()
                    break
            if isinstance(func_tool, list) and func_tool:
                body['tools'] = func_tool
        for key in ('temperature', 'max_tokens', 'max_completion_tokens', 'top_p', 'stop', 'response_format',
                    'presence_penalty', 'frequency_penalty', 'tools', 'tool_choice', 'seed'):
            if kwargs.get(key) is not None:
                body[key] = kwargs[key]
        return body

    async def text_chat(self, *args, **kwargs) -> LLMResponse:
        return _completion(await self._request('/chat/completions', json=self._payload(*args, **kwargs)))

    async def text_chat_stream(self, *args, **kwargs):
        body = dict(self._payload(*args, **kwargs), stream=True)
        options = self._options()
        async with self._pool.network.stream('POST', self.base_url + '/chat/completions',
                                             json=body, **options) as response:
            async for line in response.aiter_lines():
                if not line.startswith('data:'):
                    continue
                payload = line[5:].strip()
                if payload == '[DONE]':
                    return
                data = self._decode(payload, options)
                if data.get('choices'):
                    yield _completion(data, chunk=True)


class Embedding(_Binding, EmbeddingProvider):
    @property
    def available(self):
        return not self._pool.offline

    def get_dim(self) -> int:
        return self._config.embedding_dim

    async def get_embedding(self, text: str) -> list[float]:
        return (await self.get_embeddings([text]))[0]

    get_embedding_with_retry = get_embedding

    async def get_embeddings(self, text: list[str]) -> list[list[float]]:
        if not text:
            return []
        data = await self._request('/embeddings', json={'model': self.get_model(), 'input': text})
        rows = data.get('data')
        if not isinstance(rows, list) or len(rows) != len(text):
            raise ProviderError('embedding count mismatch')
        vectors = {}
        for pos, row in enumerate(rows):
            if not isinstance(row, dict):
                raise ProviderError('invalid embedding row')
            index = row.get('index', pos)
            vector = row.get('embedding')
            if type(index) is not int or not 0 <= index < len(text) or index in vectors:
                raise ProviderError('invalid embedding index')
            if not isinstance(vector, list) or len(vector) != self.get_dim():
                raise ProviderError('embedding dimension mismatch')
            if not all(type(x) in (int, float) and math.isfinite(x) for x in vector):
                raise ProviderError('invalid embedding value')
            vectors[index] = list(map(float, vector))
        return [vectors[i] for i in range(len(text))]


class Rerank(_Binding, RerankProvider):
    async def rerank(self, query: str, documents: list[str], top_n: int | None = None) -> list[RerankResult]:
        if not documents or (top_n is not None and top_n <= 0):
            return []
        body = {'model': self.get_model(), 'query': query, 'documents': documents}
        if top_n is not None:
            body['top_n'] = top_n
        try:
            data = await self._request('/rerank', json=body)
            result = []
            seen = set()
            for row in data['results']:
                idx, score = row['index'], float(row['relevance_score'])
                if type(idx) is not int or not 0 <= idx < len(documents) or idx in seen or not math.isfinite(score):
                    return []
                seen.add(idx)
                result.append(RerankResult(index=idx, relevance_score=score))
            return result[:top_n]
        except (ProviderError, NetworkError, KeyError, TypeError, ValueError, OverflowError):
            return []  # preserve caller's original ordering


class SpeechToText(_Binding, STTProvider):
    async def get_text(self, audio_url: str) -> str:
        """The SDK passes a local recording path. Never follow an arbitrary media URL."""
        if self._pool.offline:
            raise OfflineError('provider pool is offline')
        path = Path(audio_url)
        with path.open('rb') as audio:
            data = await self._request('/audio/transcriptions', data={'model': self.get_model()},
                                       files={'file': (path.name, audio)})
        if not isinstance(data.get('text'), str):
            raise ProviderError('invalid transcription')
        return data['text']


class TextToSpeech(_Binding, TTSProvider):
    async def get_audio(self, text: str) -> str:
        body = {'input': text, 'model': self.get_model(), 'voice': self._config.voice, 'response_format': 'mp3'}
        response = await self._pool.network.request('POST', self.base_url + '/audio/speech',
                                                    json=body, **self._options())
        if not response.content or 'json' in response.headers.get('content-type', ''):
            raise ProviderError('invalid speech response')
        folder = self._pool.settings.paths.data_dir / 'temp'
        folder.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=folder, suffix='.mp3', delete=False) as audio:
            audio.write(response.content)
        return audio.name


_ADAPTERS = {'chat': Chat, 'embedding': Embedding, 'rerank': Rerank, 'stt': SpeechToText, 'tts': TextToSpeech}


class ProviderPool:
    def __init__(self, settings: GlobalSettings, *, network: NetworkClient | None = None):
        self.settings = settings
        self.offline = settings.providers.mode == 'offline'
        self.network = network or NetworkClient(settings.network)
        self._plugin = ContextVar('provider_plugin', default=None)
        self.inst_map: dict[str, AbstractProvider] = {}
        self._names = {}
        self._instances = {kind: [] for kind in CAPABILITIES}
        for config in settings.providers.instances:
            names = [config.id, *config.aliases]
            self._names.update({name.casefold(): None for name in names})
            if not config.enabled:
                continue
            kind = config.capability
            provider = _ADAPTERS[kind](self, config.model_copy(deep=True))
            self._instances[kind].append(provider)
            for name in names:
                self._names[name.casefold()] = provider
        # The SDK also enumerates inst_map directly. Keep defaults first and aliases live.
        for kind, instances in self._instances.items():
            target = settings.providers.select(kind).partition(':')[0]
            default = self._names.get(target.casefold())
            instances.sort(key=lambda provider: provider is not default)
            for provider in instances:
                for name in (provider.provider_id, *provider._config.aliases):
                    self.inst_map[name] = provider

    @contextmanager
    def plugin_scope(self, plugin_id: str):
        token = self._plugin.set(plugin_id)
        try:
            yield
        finally:
            self._plugin.reset(token)

    def get_provider_by_id(self, id: str | None = None, *, umo=None, plugin_id=None, capability=None):
        """Explicit ids may address any kind. Unqualified model names default to chat."""
        kind = kind_of(capability or 'chat')
        if kind not in _ADAPTERS:
            raise ValueError('unknown provider capability')
        selected = (id or '').strip()
        plugin = plugin_id if plugin_id is not None else self._plugin.get()
        if plugin is None:
            # Layer 1 supplies a task-local owner during hook dispatch. Older SDKs
            # do not expose it, and a standalone pool need not import the star stack.
            owner = getattr(sys.modules.get('astrbot.core.star.context'), 'current_package', None)
            if owner is not None:
                plugin = owner.get()
        target = self.settings.providers.select(kind, umo, plugin)
        if not selected:
            selected = target
        name, sep, model = selected.partition(':')
        if name.casefold() in self._names or name in self.inst_map:
            provider = self.inst_map.get(name) or self._names.get(name.casefold())
            if provider is None or (capability and provider._config.capability != kind):
                return None
            if not sep:
                return provider
        elif sep or not target:
            return None
        else:
            model = selected
            provider = self._names[target.partition(':')[0].casefold()]
        if not model.strip():
            return None
        if provider.get_model() == model:
            return provider
        # A model override must not mutate the shared instance or pollute inst_map.
        derived = provider._config.model_copy(update={'id': f'{provider.provider_id}:{model}', 'model': model})
        return type(provider)(self, derived)

    def get_using_provider(self, umo=None, plugin_id=None, capability='chat'):
        return self.get_provider_by_id(umo=umo, plugin_id=plugin_id, capability=capability)

    def get_all_providers(self):
        return list(self._instances['chat'])

    def get_all_embedding_providers(self):
        return list(self._instances['embedding'])

    def get_all_rerank_providers(self):
        return list(self._instances['rerank'])

    def get_all_stt_providers(self):
        return list(self._instances['stt'])

    def get_all_tts_providers(self):
        return list(self._instances['tts'])

    async def close(self):
        await self.network.close()
