"""Compose before enabling plugins. Transports are injected by the host."""
from .command_exporter import CommandExporter
from .context_stage_engine import ContextStageEngine
from .decision_mapper import DecisionMapper
from .event_mapper import EventMapper
from .proactive_dispatcher import ProactiveDispatcher
from .rule_engine import RuleEngine
from .storage_guardians import StorageGuardians
from .tool_bridge import ToolBridge


class BehaviorLayer:
    def __init__(self, manager, rules=None, **callbacks):
        self.manager = manager
        self.rules = rules or RuleEngine(owner_id=manager.context.get_config().get('owner_id'))
        self.rules.bind(manager)
        self.storage = StorageGuardians(manager, self.rules)
        self.events = EventMapper(manager, self.rules)
        self.commands = CommandExporter(self.events, self.storage)
        self.tools = ToolBridge(self.events)
        self.context = ContextStageEngine(self.events, self.tools)
        self.decision = DecisionMapper(self.events)
        self.proactive = ProactiveDispatcher(manager, self.rules, **callbacks)

    async def ready(self):
        self.proactive.start()
        await self.events.lifecycle('platform.loaded', {})
        await self.events.lifecycle('host.ready', {})

    async def handle(self, name, payload):
        if name == 'context.enrich':
            return await self.context.enrich(payload)
        if name == 'decision.group_reply':
            return await self.decision.decide(payload)
        if name == 'reply.preflight':
            return await self.commands.check_reply_gate(payload)
        return await self.events.handle(name, payload)
