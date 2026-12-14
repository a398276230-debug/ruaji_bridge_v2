"""Bounded, payload-free diagnostics. Observe the actual filters and bound handlers."""
from collections import Counter, deque
from functools import wraps
from itertools import islice
from time import monotonic, time

from behavior_layer import RuleEngine
from behavior_layer.context_stage_engine import ContextStageEngine, additions
from behavior_layer.event_mapper import NAMES


class TraceBuffer:
    def __init__(self, capacity=512):
        self.rows = deque(maxlen=capacity)
        self.hits = Counter()

    def record(self, kind, **details):
        self.rows.appendleft(dict(kind=kind, timestamp=int(time() * 1000), **details))

    def recent(self, limit=50):
        return list(islice(self.rows, max(0, min(limit, self.rows.maxlen))))

    def observe(self, layer):
        traces = self

        class Audit(deque):
            def append(self, item):
                super().append(item)
                traces.record('outbound', **item)

        layer.proactive.audit = Audit(maxlen=256)
        layer.context = TracedStages(layer.events, layer.tools)

        def counted(handler):
            fn = handler.handler
            name = handler.handler_full_name

            @wraps(fn)
            def invoke(*args, **kwargs):
                traces.hits[name] += 1
                return fn(*args, **kwargs)
            return invoke

        async def lifecycle(kind, payload):
            package = payload['package']
            if kind == 'plugin.loaded':
                for handler in layer.events.registry:
                    if handler.handler_module_path.partition('.')[0] == package:
                        handler.handler = counted(handler)
            elif kind == 'plugin.unloaded':
                for name in list(self.hits):
                    if name.startswith(package + '.'):
                        del self.hits[name]
            self.record(kind, pluginId=package)

        layer.manager.listeners.insert(0, lifecycle)


class TracedRules(RuleEngine):
    def __init__(self, path, owner_id, traces):
        self.traces = traces
        super().__init__(path, owner_id=owner_id)

    def allows(self, package, kind, event, **kwargs):
        allowed = super().allows(package, kind, event, **kwargs)
        if not allowed:
            self.traces.record('guard', pluginId=package, event=NAMES[kind], blocked=True,
                               reason='scope_or_trigger' if any(package in g['applies_to_plugins'] and
                                   g.get('enabled', True) and ('*' in g['events'] or kind.name in g['events'])
                                   for g in self.guards) else 'pipeline')
        return allowed


class TracedStages(ContextStageEngine):
    async def _run(self, package, handlers, event, req, recent):
        start = monotonic()
        local, changed = await super()._run(package, handlers, event, req, recent)
        diff = 0
        if changed:
            for field in ('system_prompt', 'prompt'):
                diff += len(additions(getattr(req, field) or '', getattr(changed, field) or ''))
            for field in ('contexts', 'extra_user_content_parts'):
                diff += sum(len(str(v.get('content', '') if isinstance(v, dict) else getattr(v, 'text', v)))
                            for v in getattr(changed, field) if v not in getattr(req, field))
        self.rules.traces.record('context.stage', pluginId=package, diffChars=diff,
            stage=self.rules.profile(package).get('context_stage_order', 50),
            elapsedMs=round((monotonic() - start) * 1000, 2), degraded=changed is None,
            blocked=local.is_stopped())
        return local, changed
