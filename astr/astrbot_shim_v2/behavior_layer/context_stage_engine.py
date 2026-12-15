"""Run each plugin on a stage snapshot, merging only its changes in priority order."""
import asyncio
import time
from copy import copy, deepcopy
from difflib import SequenceMatcher

from astrbot.core.agent.tool import ToolSet
from astrbot.core.message import Image
from astrbot.core.provider import ProviderRequest
from astrbot.core.star.star_handler import EventType as E
from .event_mapper import replies, wrapper


def additions(before, after):
    if not before or after.startswith(before):
        return after[len(before):]
    if before in after:
        return after.replace(before, '', 1)
    if before.strip() and before.strip() in after:
        return after.replace(before.strip(), '', 1)
    # Compare complete lines. Matching individual characters across unrelated
    # lines can silently eat whitespace and punctuation from the new prompt.
    old_lines = before.splitlines(keepends=True)
    new_lines = after.splitlines(keepends=True)
    return ''.join(''.join(new_lines[j:k]) for op, _, _, j, k in SequenceMatcher(
        None, old_lines, new_lines, autojunk=False).get_opcodes() if op in ('insert', 'replace'))


class ContextStageEngine:
    def __init__(self, mapper, tools):
        self.mapper = mapper
        self.rules = mapper.rules
        self.tools = tools

    async def _run(self, package, handlers, event, req, recent):
        local = copy(event)
        local._extras = event.get_extra().copy()
        local.sent_chains, local.result_history = [], []
        request = copy(req)
        for field in ('contexts', 'image_urls', 'audio_urls', 'extra_user_content_parts'):
            setattr(request, field, deepcopy(getattr(req, field)))
        request.func_tool = ToolSet(tools=list(req.func_tool.tools))
        variables = {'$text': event.message_str, '$prompt': request.prompt, '$recent': recent,
                     '$contexts': request.contexts, '$image_urls': request.image_urls}
        for key, value in self.rules.profile(package).get('request_extras', {}).items():
            local.set_extra(key, variables.get(value, value) if isinstance(value, str) else value)
        for handler in handlers:
            try:
                async with asyncio.timeout(handler.extras_configs.get('timeout', self.mapper.timeout)):
                    await self.mapper._invoke(local, E.OnLLMRequestEvent, handler, (request,), {})
            except Exception as exc:
                await self.mapper._report(local, handler, exc)
                return local, None
            if local.is_stopped():
                break
        return local, request

    async def enrich(self, payload):
        start = time.monotonic()
        event = self.mapper.build(payload)
        result = dict(ok=True, sessionId=event.session.to_session_id(), blocks=[], degraded=False,
                      systemPrompt=payload.get('systemPrompt', ''), intercepted=False)
        if await self.mapper.dispatch(event, E.OnWaitingLLMRequestEvent):
            return {**result, 'intercepted': True, **replies(event)}
        req = ProviderRequest(prompt=event.message_str, session_id=event.unified_msg_origin,
                              system_prompt=result['systemPrompt'], contexts=deepcopy(payload.get('contexts', [])),
                              image_urls=[p.url or p.file for p in event.get_messages() if isinstance(p, Image)],
                              func_tool=ToolSet(tools=self.tools.active(event)))
        stages = {}
        for handler in self.mapper.registry.get_handlers_by_event_type(E.OnLLMRequestEvent):
            key = handler.handler_module_path.partition('.')[0]
            if key not in self.mapper.manager.loaded:
                continue
            profile = self.rules.profile(key)
            allowed = self.rules.allows(key, E.OnLLMRequestEvent, event)
            if allowed or profile.get('emit_guarded_context'):
                order = profile.get('context_stage_order', 50)
                handlers = stages.setdefault(order, {}).setdefault(key, [])
                if allowed:
                    handlers.append(handler)
        recent = payload.get('recentContext') or self.mapper.recent(event)
        for order, group in sorted(stages.items()):
            runs = await asyncio.gather(*(self._run(k, hs, event, req, recent)
                                          for k, hs in group.items()))
            base = copy(req)
            for key, (local, changed) in zip(group, runs):
                if local.is_stopped():
                    return {**result, 'intercepted': True, **replies(local)}
                if changed is None:
                    result['degraded'] = True
                    continue
                profile = self.rules.profile(key)
                parts = []
                for field in ('system_prompt', 'prompt'):
                    old, new = getattr(base, field) or '', getattr(changed, field) or ''
                    delta = additions(old, new)
                    if delta.strip():
                        parts.append(delta.strip())
                    if old != new:
                        previous = getattr(req, field) or ''
                        setattr(req, field, new if previous == old else previous + delta)
                for field in ('contexts', 'extra_user_content_parts', 'image_urls', 'audio_urls'):
                    old, new = getattr(base, field), getattr(changed, field)
                    extra = [v for v in new if v not in old]
                    if field in ('contexts', 'extra_user_content_parts'):
                        parts.extend(str(v.get('content', '') if isinstance(v, dict) else getattr(v, 'text', v))
                                     for v in extra)
                    setattr(req, field, getattr(req, field) + extra)
                if not parts and recent and profile.get('recent_context_fallback'):
                    parts.append(recent)
                if parts or profile.get('emit_empty_context'):
                    text = '\n'.join(parts)
                    result['blocks'].append(dict(source=profile.get('wire_name', key), pluginId=key,
                        slot=profile.get('context_slot', 'extra'), tokensEstimate=len(text) // 3,
                        dedupeKey=profile.get('context_dedupe_key', key), text=text, content=text, priority=order))
        await self.mapper.dispatch(event, E.OnAgentBeginEvent, wrapper(self.mapper.context, event))
        result.update(systemPrompt=req.system_prompt, prompt=req.prompt, contexts=req.contexts,
                      tokensEstimate=sum(len(b['text']) for b in result['blocks']) // 3,
                      elapsedMs=round((time.monotonic() - start) * 1000))
        return result
