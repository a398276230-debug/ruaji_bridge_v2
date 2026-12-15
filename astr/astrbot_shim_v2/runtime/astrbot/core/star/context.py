"""Public plugin context. External I/O is injected at host composition time."""
import asyncio
from contextvars import ContextVar
from pathlib import Path
from types import SimpleNamespace

from astrbot.core import astrbot_config, sp
from astrbot.core.provider.provider import (EmbeddingProvider, Provider, RerankProvider,
                                            STTProvider, TTSProvider)
from astrbot.core.utils import astrbot_path
from .star import star_registry
from .star_handler import star_handlers_registry
from .star_tools import StarTools
from .config import merge

current_package = ContextVar('current_package', default=None)


class FunctionToolManager:
    def __init__(self):
        self._tools = {}
        self.owners = {}
        self.disabled = set()

    def add_tool(self, tool):
        name = tool.name
        owner = current_package.get()
        if name in self._tools and self.owners[name] != owner:
            raise ValueError(f'Tool already registered: {name}')
        self._tools[name] = tool
        self.owners[name] = owner

    def remove_tool(self, name):
        self._tools.pop(name, None)
        self.owners.pop(name, None)
        self.disabled.discard(name)

    def get_tool(self, name):
        return self._tools.get(name)

    def get_tools(self, *args, **kwargs):
        return [tool for name, tool in self._tools.items() if name not in self.disabled]

    def get_func_desc_openai_style(self, *args, **kwargs):
        return [{'type': 'function', 'function': {'name': t.name, 'description': t.description,
                 'parameters': t.parameters}} for t in self.get_tools()]

    get_tool_schemas = get_func_desc_openai_style

    def __iter__(self):
        return iter(self._tools.values())

    def __len__(self):
        return len(self._tools)


class LLMManager:
    def __init__(self, context):
        self.context = context

    async def get_response(self, req, session_id=None):
        provider = self.context.get_using_provider(session_id)
        if not provider:
            raise LookupError('No chat provider configured')
        return await provider.text_chat(prompt=req.prompt, system_prompt=req.system_prompt,
                                        contexts=req.contexts, session_id=session_id,
                                        image_urls=req.image_urls, func_tool=req.func_tool)


class Context:
    def __init__(self, config=None, data_dir=None, *, provider_manager=None, send=None,
                 platform=None, soul_path=None, db=None, config_view=None, persona_prompt='',
                 shadow_mode=None, action_callback=None, allowed_bot_actions=()):
        from astrbot.core.db import BaseDatabase
        from astrbot.core.conversation_mgr import ConversationManager, MessageHistoryManager
        from astrbot.core.persona_mgr import PersonaManager
        from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_platform_adapter import AiocqhttpAdapter
        self._config_view = config_view
        self._config = dict(config or {})
        root = Path(data_dir or self._config.get('data') or astrbot_path.get_astrbot_data_path()).resolve()
        self.data_dir = str(root)
        self._config['data'] = str(root)
        astrbot_path.configure(root)
        astrbot_config.clear()
        astrbot_config.update(self._config)
        sp.bind(root / 'shared_preferences.json')
        self.conversation_manager = ConversationManager(root)
        self.message_history_manager = MessageHistoryManager(root)
        self.persona_manager = PersonaManager(root, soul_path=soul_path, system_prompt=persona_prompt,
            default_persona_id=self._config.get('provider_settings', {}).get('default_persona_id'))
        self.db = db if db is not None else BaseDatabase(data_dir=root)
        self.shadow_mode = self._config.get('shadow_mode', False) if shadow_mode is None else shadow_mode
        self._send = send
        self.event_queue = asyncio.Queue()
        self.platform = platform or AiocqhttpAdapter(
            platform_config={'self_id': self.get_self_id()}, event_queue=self.event_queue,
            send_callback=self.send_message, action_callback=action_callback,
            allowed_bot_actions=allowed_bot_actions, shadow_mode=self.shadow_mode)
        self.platform_manager = SimpleNamespace(platform_insts=[self.platform], get_insts=lambda: [self.platform])
        self.provider_manager = provider_manager or SimpleNamespace(inst_map={})
        self._default_provider = None
        self.llm_manager = LLMManager(self)
        self.llm_tools = FunctionToolManager()
        self.registered_web_apis = []
        self.web_owners = {}
        self.registered_web_pages = []
        self.star_manager = self._star_manager = None
        self.star_handlers = star_handlers_registry
        self.tasks = set()
        StarTools.initialize(self)

    def get_config(self, umo=None):
        if self._config_view:
            return self._config_view(umo, current_package.get())
        overlay = self._config.get('session_overrides', {}).get(str(umo)) if umo else None
        return merge(self._config, overlay) if overlay else self._config

    def get_registered_star(self, star_name):
        return next((s for s in star_registry if star_name in (s.name, s.root_dir_name, s.display_name, s.plugin_id)), None)

    def get_all_stars(self):
        return list(star_registry)

    stars = _stars = property(get_all_stars)

    def register_provider(self, provider, *aliases):
        for name in (provider.meta().id, *aliases):
            self.provider_manager.inst_map[name] = provider

    def set_default_provider(self, provider):
        self._default_provider = provider

    def get_provider_by_id(self, provider_id=None):
        if not provider_id:
            return self.get_using_provider()
        resolve = getattr(self.provider_manager, 'get_provider_by_id', self.provider_manager.inst_map.get)
        return resolve(provider_id)

    get_provider = get_provider_by_id

    def _providers(self, kind):
        unique = {id(p): p for p in self.provider_manager.inst_map.values() if isinstance(p, kind)}
        return list(unique.values())

    def get_all_providers(self):
        return self._providers(Provider)

    def get_all_embedding_providers(self):
        providers = self._providers(EmbeddingProvider)
        fallback = getattr(self, 'embedding_fallback', None)
        if not providers and fallback and current_package.get():
            provider = fallback(current_package.get())
            if provider is not None:
                return [provider]
        return providers

    def get_all_rerank_providers(self):
        return self._providers(RerankProvider)

    def get_all_stt_providers(self):
        return self._providers(STTProvider)

    def get_all_tts_providers(self):
        return self._providers(TTSProvider)

    def get_using_provider(self, umo=None):
        if hasattr(self.provider_manager, 'get_using_provider'):
            return self.provider_manager.get_using_provider(umo)
        return self._default_provider or next(iter(self.get_all_providers()), None)

    async def get_using_provider_async(self, umo=None):
        return self.get_using_provider(umo)

    async def get_current_chat_provider_id(self, umo=None):
        provider = self.get_using_provider(umo)
        return provider.meta().id if provider else None

    async def llm_generate(self, chat_provider_id=None, prompt='', system_prompt='', contexts=None, **kwargs):
        provider = (self.get_provider_by_id(chat_provider_id) if chat_provider_id
                    else self.get_using_provider(kwargs.get('session_id')))
        if provider is None:
            raise LookupError('No chat provider configured')
        return await provider.text_chat(prompt=prompt, system_prompt=system_prompt,
                                        contexts=contexts or [], **kwargs)

    def add_llm_tools(self, *tools):
        for tool in tools:
            self.llm_tools.add_tool(tool)

    def get_llm_tool_manager(self):
        return self.llm_tools

    def activate_llm_tool(self, name):
        self.llm_tools.disabled.discard(name)
        return self.llm_tools.get_tool(name) is not None

    async def activate_llm_tool_async(self, name):
        return self.activate_llm_tool(name)

    def deactivate_llm_tool(self, name):
        self.llm_tools.disabled.add(name)
        return self.llm_tools.get_tool(name) is not None

    async def deactivate_llm_tool_async(self, name):
        return self.deactivate_llm_tool(name)

    def register_llm_tool(self, name, func_args, desc, func_obj):
        self.add_llm_tools(SimpleNamespace(name=name, description=desc, parameters=func_args,
                                            call=func_obj, run=func_obj, handler=func_obj))

    def unregister_llm_tool(self, name):
        self.llm_tools.remove_tool(name)

    def register_web_api(self, route, view_handler, methods=None, desc='', **kwargs):
        methods = sorted(m.upper() for m in (methods or ['GET']))
        owner = current_package.get()
        for api in tuple(self.registered_web_apis):
            if self.web_owners[id(api)] == owner and (api[0], api[2]) == (route, methods):
                self.registered_web_apis.remove(api)
                del self.web_owners[id(api)]
        api = (route, view_handler, methods, desc)
        self.web_owners[id(api)] = owner
        self.registered_web_apis.append(api)

    def register_web_page(self, name, route, path=None, **kwargs):
        self.registered_web_pages.append(dict(name=name, route=route, path=path, owner=current_package.get(), **kwargs))

    def get_db(self):
        return self.db

    def get_event_queue(self):
        return self.event_queue

    def get_platform(self, platform_type=None):
        return self.platform

    get_platform_inst = get_platform

    def get_platform_id(self):
        return 'aiocqhttp'

    def get_self_id(self):
        return str(self._config.get('identity', {}).get('robot_id', ''))

    async def send_message(self, session, message_chain):
        if not self._send or self.shadow_mode:
            return False
        return await self._send(str(session), message_chain)

    async def close(self):
        if self.star_manager:
            await self.star_manager.close()
        tasks = list(self.tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for service in (self.conversation_manager, self.message_history_manager, self.db, self.provider_manager):
            if hasattr(service, 'close'):
                await service.close()
        if StarTools._context is self:
            StarTools.initialize(None)

    def register_task(self, task, desc=''):
        if asyncio.iscoroutine(task):
            task = asyncio.create_task(task)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task
