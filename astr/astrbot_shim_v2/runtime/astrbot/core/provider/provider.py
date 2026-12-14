"""Provider interfaces. The host supplies transports, credentials and routing."""
from __future__ import annotations

import inspect
import json
import logging
import math
from typing import Any

from astrbot.core.exceptions import NoProviderError, ProviderError
from .entities import LLMResponse, ProviderMeta, ProviderType, RerankResult, TokenUsage

logger = logging.getLogger(__name__)


class AbstractProvider:
    provider_type = ProviderType.CHAT_COMPLETION

    def __init__(self, provider_config=None, provider_settings=None, *, client=None):
        self.provider_config = dict(provider_config or {})
        self.provider_settings = dict(provider_settings or {})
        self.provider_id = str(self.provider_config.get('id') or 'unknown')
        self.model_name = str(self.provider_config.get('model') or '')
        self.client = client
        self._current_key = None

    def meta(self) -> ProviderMeta:
        return ProviderMeta(self.provider_id, self.get_model(),
                            str(self.provider_config.get('type') or ''), self.provider_type)

    def set_model(self, model_name: str) -> None:
        self.model_name = model_name

    def get_model(self) -> str:
        return self.model_name

    def get_keys(self) -> list[str]:
        keys = self.provider_config.get('keys') or self.provider_config.get('key') or []
        return [keys] if isinstance(keys, str) else list(keys)

    def get_current_key(self) -> str:
        if self._current_key is not None:
            return self._current_key
        return next(iter(self.get_keys()), '')

    def set_key(self, key: str) -> None:
        self._current_key = key

    async def _call(self, method: str, *args: Any, **kwargs: Any):
        fn = getattr(self.client, method, None)
        if not callable(fn):
            raise NoProviderError(f'No transport for {method}')
        result = fn(*args, **kwargs)
        return await result if inspect.isawaitable(result) else result

    async def get_models(self) -> list[str]:
        if callable(getattr(self.client, 'get_models', None)):
            return list(await self._call('get_models'))
        return list(self.provider_config.get('models') or ([self.get_model()] if self.get_model() else []))

    async def test(self) -> None:
        if callable(getattr(self.client, 'test', None)):
            await self._call('test')
        elif not await self.get_models():
            raise NoProviderError('No model configured')


def _response(value, *, chunk=False) -> LLMResponse:
    if isinstance(value, LLMResponse):
        return value
    if isinstance(value, str):
        return LLMResponse(completion_text=value, is_chunk=chunk)
    if not isinstance(value, dict):
        raise ProviderError('Unexpected chat response')
    if 'choices' not in value:
        return LLMResponse(**value)
    choice = (value['choices'] or [{}])[0]
    msg = choice.get('message') or choice.get('delta') or {}
    result = LLMResponse(role=msg.get('role') or 'assistant', completion_text=msg.get('content'),
                         reasoning_content=msg.get('reasoning_content'), raw_completion=value,
                         is_chunk=chunk, id=value.get('id'))
    if usage := value.get('usage'):
        cached = (usage.get('prompt_tokens_details') or {}).get('cached_tokens', 0)
        result.usage = TokenUsage(usage.get('prompt_tokens', 0) - cached, cached,
                                  usage.get('completion_tokens', 0))
    for call in msg.get('tool_calls') or ():
        function = call.get('function', {})
        result.tools_call_name.append(function.get('name', ''))
        result.tools_call_ids.append(call.get('id', ''))
        args = function.get('arguments') or '{}'
        if isinstance(args, str):
            args = {} if chunk else json.loads(args)
        result.tools_call_args.append(args)
    return result


class Provider(AbstractProvider):
    def _chat_args(self, prompt='', session_id=None, image_urls=None, func_tool=None,
                   contexts=None, system_prompt=None, tool_calls_result=None,
                   model=None, **kwargs):
        messages = []
        if system_prompt:
            messages.append({'role': 'system', 'content': system_prompt})
        for item in contexts or ():
            if hasattr(item, 'model_dump'):
                item = item.model_dump(exclude_none=True)
            if isinstance(item, dict) and item.get('role'):
                messages.append(dict(item))
        if tool_calls_result:
            messages.extend(getattr(tool_calls_result, 'tool_calls_result', tool_calls_result))
        parts = [{'type': 'image_url', 'image_url': {'url': url}} for url in image_urls or ()]
        for part in kwargs.pop('extra_user_content_parts', ()) or ():
            parts.append(part.model_dump() if hasattr(part, 'model_dump') else part)
        if parts:
            if prompt:
                parts.insert(0, {'type': 'text', 'text': prompt})
            messages.append({'role': 'user', 'content': parts})
        elif prompt:
            messages.append({'role': 'user', 'content': prompt})
        if func_tool:
            schemas = getattr(func_tool, 'openai_schemas', None) or getattr(func_tool, 'get_func_desc_openai_style', None)
            kwargs['tools'] = schemas() if schemas else func_tool
        return messages, {'model': model or self.get_model(), **kwargs}

    async def text_chat(self, prompt='', session_id=None, image_urls=None, func_tool=None,
                        contexts=None, system_prompt=None, tool_calls_result=None,
                        model=None, **kwargs) -> LLMResponse:
        messages, options = self._chat_args(prompt, session_id, image_urls, func_tool, contexts,
                                            system_prompt, tool_calls_result, model, **kwargs)
        return _response(await self._call('chat', messages, **options))

    async def text_chat_stream(self, *args, **kwargs):
        if not callable(getattr(self.client, 'chat_stream', None)):
            yield await self.text_chat(*args, **kwargs)
            return
        messages, options = self._chat_args(*args, **kwargs)
        stream = await self._call('chat_stream', messages, **options)
        async for chunk in stream:
            yield _response(chunk, chunk=True)


class EmbeddingProvider(AbstractProvider):
    provider_type = ProviderType.EMBEDDING

    def get_dim(self) -> int:
        cfg = self.provider_config
        return int(cfg.get('dim') or cfg.get('dimensions') or cfg.get('dimension') or 0)

    def validate_embeddings(self, vectors, count: int) -> list[list[float]]:
        dim = self.get_dim()
        if len(vectors) != count or (count and dim <= 0):
            raise ValueError('Invalid embedding count or missing dimension')
        if any(len(row) != dim or not all(map(math.isfinite, row)) for row in vectors):
            raise ValueError(f'Expected {dim} finite coordinates per embedding')
        return [list(row) for row in vectors]

    async def get_embedding(self, text: str) -> list[float]:
        return (await self.get_embeddings([text]))[0]

    async def get_embedding_with_retry(self, text: str) -> list[float]:
        # Retry policy belongs to the injected transport.
        return await self.get_embedding(text)

    async def get_embeddings(self, text: list[str]) -> list[list[float]]:
        if not text:
            return []
        vectors = await self._call('embed', list(text), model=self.get_model())
        if isinstance(vectors, dict):
            rows = sorted(vectors['data'], key=lambda row: row.get('index', 0))
            vectors = [row['embedding'] for row in rows]
        return self.validate_embeddings(vectors, len(text))

    async def get_embeddings_batch(self, texts, batch_size=32, **kwargs):
        if batch_size < 1:
            raise ValueError('batch_size must be positive')
        out = []
        for i in range(0, len(texts), batch_size):
            batch = texts[i:i + batch_size]
            out.extend(self.validate_embeddings(await self.get_embeddings(batch), len(batch)))
        return out


class RerankProvider(AbstractProvider):
    provider_type = ProviderType.RERANK

    async def rerank(self, query, documents, top_n=None) -> list[RerankResult]:
        if not documents:
            return []
        method = 'rerank_or_none' if hasattr(self.client, 'rerank_or_none') else 'rerank'
        try:
            rows = await self._call(method, query, documents, top_n=top_n, model=self.get_model())
            if isinstance(rows, dict):
                rows = rows['results']
            results = [row if isinstance(row, RerankResult) else RerankResult(
                int(row['index']), float(row['relevance_score'])) for row in rows or ()]
            if any(not 0 <= row.index < len(documents) or not math.isfinite(row.relevance_score)
                   for row in results):
                raise ValueError('Invalid ranking')
            return results[:top_n]
        except Exception as exc:
            logger.warning('Reranking unavailable (%s)', type(exc).__name__)
            return []


class STTProvider(AbstractProvider):
    provider_type = ProviderType.SPEECH_TO_TEXT

    async def get_text(self, audio_url: str) -> str:
        return await self._call('get_text', audio_url, model=self.get_model())


class TTSProvider(AbstractProvider):
    provider_type = ProviderType.TEXT_TO_SPEECH

    async def get_audio(self, text: str) -> str:
        return await self._call('get_audio', text, model=self.get_model())


class GatewayChatProvider(Provider):
    def __init__(self, gateway, provider_id='chat', model=''):
        super().__init__({'id': provider_id, 'model': model or gateway.llm.model,
                          'type': 'openai_chat_completion'}, client=gateway)
        self.gateway = gateway

    @property
    def base_url(self):
        return self.gateway.llm.base_url


class GatewayEmbeddingProvider(EmbeddingProvider):
    def __init__(self, gateway, provider_id='embedding', dim=1024):
        super().__init__({'id': provider_id, 'model': gateway.embedding.model,
                          'type': 'openai_embedding', 'dim': dim}, client=gateway)
        self.gateway = gateway


class GatewayRerankProvider(RerankProvider):
    def __init__(self, gateway, provider_id='rerank'):
        super().__init__({'id': provider_id, 'model': gateway.rerank.model,
                          'type': 'openai_rerank'}, client=gateway)
        self.gateway = gateway


__all__ = ['AbstractProvider', 'Provider', 'EmbeddingProvider', 'RerankProvider',
           'STTProvider', 'TTSProvider', 'GatewayChatProvider', 'GatewayEmbeddingProvider',
           'GatewayRerankProvider']
