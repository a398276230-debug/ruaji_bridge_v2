"""Declarative method delegation with SDK Waking as the fallback."""
import inspect
import time

from astrbot.core.pipeline.waking import WakingStage
from astrbot.core.star.star_handler import EventType as E


class DecisionMapper:
    def __init__(self, mapper):
        self.mapper = mapper

    async def decide(self, payload):
        started = time.monotonic()
        event = self.mapper.build(payload)
        wake = WakingStage(self.mapper.context.get_config(event.unified_msg_origin)).process(event)

        def answer(verdict, reason, **extra):
            return dict(ok=True, verdict=verdict, route=verdict, reason=reason,
                        elapsedMs=round((time.monotonic() - started) * 1000), **extra)

        delegates = []
        for key, item in self.mapper.manager.loaded.items():
            spec = self.mapper.rules.profile(key).get('decision_provider', {})
            if spec.get('enabled') and item.metadata and item.metadata.activated and not event.is_private_chat():
                delegates.append((spec.get('priority', 0), key, item.instance, spec))
        for _, key, instance, spec in sorted(delegates, reverse=True):
            if not self.mapper.rules.allows(key, E.OnWaitingLLMRequestEvent, event):
                continue
            values = dict(event=event, formatted_context=payload.get('formattedContext') or
                          '\n'.join(filter(None, (self.mapper.recent(event), event.message_str))),
                          original_message_text=event.message_str, image_urls=payload.get('imageUrls', []))
            try:
                with self.mapper.manager.scope(key):
                    steps = spec.get('steps') or [{'method': spec['method'], 'require': 'result'}]
                    for step in steps:
                        fn = getattr(instance, step['method'])
                        args = {p: values[p] for p in inspect.signature(fn).parameters if p in values}
                        value = fn(**args)
                        if inspect.isawaitable(value):
                            value = await value
                        if isinstance(value, dict) and value.get('verdict') in ('direct', 'auto', 'ignore'):
                            return answer(value['verdict'], value.get('reason', key), detail=value)
                        values['result'] = value
                        if 'outputs' in step:
                            values.update(zip(step['outputs'], value, strict=True))
                        if 'require' in step and not values[step['require']]:
                            if step.get('cache_ignored'):
                                self.mapper.remember(event, payload.get('content'))
                            return answer('ignore', step['method'], wireReason=step.get('reason'),
                                          detail=step.get('detail', {}))
                        for flag in step.get('direct_if', []):
                            if values[flag]:
                                reason = step.get('direct_reasons', {}).get(flag, step['method'])
                                for field in step.get('outputs', []):
                                    reason = reason.replace('{' + field + '}', str(values[field]))
                                return answer('direct', step['method'], wireReason=reason)
                    return answer('auto', key, wireReason=spec.get('auto_reason'))
            except Exception as exc:
                self.mapper.errors.append((key, type(exc).__name__))
        return answer('direct' if wake else 'ignore', 'waking')
