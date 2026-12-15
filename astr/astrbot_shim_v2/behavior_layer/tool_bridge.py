"""Live tool view. No second tool registry or plugin-specific implementations."""
from copy import copy
import inspect
import json
import time

from astrbot.core.agent.tool import FunctionTool
from astrbot.core.star.star_handler import EventType as E
from .event_mapper import wrapper
from .graph_tool import graph_tool


class _ServiceScope:
    """The legacy MCP reader has no QQ session. Keep explicit isolation policies."""
    def __init__(self, config):
        self.config = config

    def get(self, key, default=None):
        if key == 'filtering_settings.use_session_filtering':
            return False
        return self.config.get(key, default)

    def __getattr__(self, name):
        return getattr(self.config, name)


class ToolBridge:
    def __init__(self, mapper):
        self.mapper = mapper
        self.context = mapper.context

    def _entries(self, event=None):
        registry = self.context.llm_tools
        entries = {}
        for tool in registry.get_tools():
            package = registry.owners[tool.name]
            item = self.mapper.manager.loaded.get(package)
            if package and (not item or not item.metadata or not item.metadata.activated):
                continue
            if not getattr(tool, 'active', True):
                continue
            if event and not self.mapper.rules.allows(package, E.OnCallingFuncToolEvent, event):
                continue
            aliases = self.mapper.rules.profile(package).get('tool_aliases', {})
            name = aliases.get(tool.name, tool.name)
            if name in entries:
                raise ValueError(f'Duplicate exported tool {name}')
            entries[name] = (package, tool)
        for package, item in self.mapper.manager.loaded.items():
            name = self.mapper.rules.profile(package).get('graph_tool')
            if not name or name in entries or not item.metadata.activated:
                continue
            if event and not self.mapper.rules.allows(package, E.OnCallingFuncToolEvent, event):
                continue
            engine = getattr(getattr(item.instance, 'initializer', None), 'memory_engine', None)
            if engine is not None:
                entries[name] = (package, graph_tool(name, getattr(engine, 'graph_store', None)))
        return entries

    def active(self, event):
        def adapt(name):
            async def invoke(ctx, **arguments):
                payload = self.mapper.serialize(E.OnCallingFuncToolEvent, ctx.context.event)
                return await self.call(name, arguments, payload)
            return invoke

        return [FunctionTool(name=t['name'], description=t['description'], parameters=t['inputSchema'],
                             handler=adapt(t['name'])) for t in self.list_tools(event)]

    def list_tools(self, event=None):
        output = []
        for name, (package, tool) in self._entries(event).items():
            schema = tool.parameters
            if isinstance(schema, list):
                schema = dict(type='object', properties={arg['name']: {
                    k: v for k, v in arg.items() if k not in ('name', 'required')} for arg in schema},
                    required=[arg['name'] for arg in schema if arg.get('required')])
            output.append(dict(name=name, pluginId=package, description=tool.description,
                               inputSchema=schema, parameters=schema))
        return output

    async def call(self, name, arguments, payload):
        event = self.mapper.build(payload)
        package, tool = self._entries(event)[name]
        start = time.monotonic()
        for kind in (E.OnCallingFuncToolEvent, E.OnUsingLLMToolEvent):
            if await self.mapper.dispatch(event, kind, name, arguments):
                raise PermissionError('Tool call intercepted')
        result = None
        try:
            with self.mapper.manager.scope(package):
                profile = self.mapper.rules.profile(package)
                if name in profile.get('embedding_write_tools', []):
                    pool = self.context.provider_manager
                    if pool.offline or not pool.get_all_embedding_providers():
                        result = dict(ok=False, memorized=False, degraded=True, error='embedding_unavailable')
                        return result
                if profile.get('mcp_recall') == name and event.get_session_id() == 'mcp' and event.is_private_chat():
                    # A request-local view, never change the shared plugin configuration.
                    tool = copy(tool)
                    tool.config_manager = _ServiceScope(tool.config_manager)
                    arguments = dict(arguments)
                    if 'limit' in arguments:
                        arguments['k'] = arguments.pop('limit')
                    if target := arguments.pop('target_user_id', ''):
                        arguments['query'] = f"{arguments.get('query', '')} {target}".strip()
                fn = tool.run if isinstance(tool, FunctionTool) else tool.call
                params = tuple(inspect.signature(fn).parameters.values())
                args = []
                if params and params[0].name in ('event', 'evt', 'message_event'):
                    args.append(event)
                elif isinstance(tool, FunctionTool) or (params and params[0].name in (
                        'context', 'ctx', 'wrapper', 'run_context')):
                    args.append(wrapper(self.context, event))
                result = fn(*args, **arguments)
                if inspect.isawaitable(result):
                    result = await result
                if inspect.isasyncgen(result):
                    result = '\n'.join([str(part) async for part in result])
                if name in profile.get('json_tools', []) and isinstance(result, str):
                    result = json.loads(result)
                    if result.get('error'):
                        result['ok'] = False
                    pool = self.context.provider_manager
                    if pool.offline or not pool.get_all_embedding_providers():
                        result.update(degraded=True, reason='embedding_unavailable')
                return result
        finally:
            event.set_extra('tool_elapsed_ms', round((time.monotonic() - start) * 1000))
            await self.mapper.dispatch(event, E.OnLLMToolRespondEvent, name, arguments, result)
