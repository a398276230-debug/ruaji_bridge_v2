"""Loopback-only aiohttp entry point. Importing this module starts no services."""
import argparse
import asyncio
import os
from pathlib import Path
from time import monotonic

from aiohttp import web

from bootstrap import ROOT, create_context
from astrbot.core import astrbot_config
from astrbot.core.persona_mgr import PersonaManager
from behavior_layer import BehaviorLayer
from behavior_layer.proactive_dispatcher import HttpCallbacks
from behavior_layer.rule_engine import DEFAULT_RULES
from core_config.global_settings import GlobalSettings
from core_config.plugin_config_store import PluginConfigStore
from core_config.provider_pool import ProviderPool
from plugin_manager import PluginLifecycleManager
from transport import contracts, control_plane_api, data_plane_api
from transport.trace_buffer import TraceBuffer, TracedRules

RUNTIME = web.AppKey('shim_runtime', object)


class Runtime(control_plane_api.Admin):
    def __init__(self, config, data_dir, port, shadow_mode):
        self.config = Path(config or os.getenv('ASTRBOT_SHIM_CONFIG') or ROOT / 'config/global_config.yaml').resolve()
        if config or self.config.exists():
            settings = GlobalSettings.load(self.config)
        else:
            settings = GlobalSettings()
            settings.paths.data_dir = (self.config.parent / settings.paths.data_dir).resolve()
            settings.paths.plugin_dirs = [(self.config.parent / p).resolve() for p in settings.paths.plugin_dirs]
        if data_dir:
            settings.paths.data_dir = Path(data_dir).resolve()
        if port is not None:
            settings.host.port = port
        self.force_shadow = shadow_mode
        if shadow_mode:
            settings.host.shadow_mode = True
        self.started = monotonic()
        self.ready = False
        self.lock = asyncio.Lock()
        self.settings = settings
        self.traces = TraceBuffer()
        self.rules_path = self.config.with_name('behavior_rules.yaml')
        rules = TracedRules(self.rules_path if self.rules_path.exists() else DEFAULT_RULES,
                            settings.identity.owner_id, self.traces)
        self.context = ctx = create_context(settings)
        store = PluginConfigStore(self.config.parent, settings.paths.data_dir)
        self.manager = PluginLifecycleManager(ctx, settings.paths.plugin_dirs, store)
        self.callbacks = HttpCallbacks(ctx.provider_manager.network, settings.bridge_callback)
        self.layer = BehaviorLayer(self.manager, rules, outbound=self.callbacks.outbound)
        self.traces.observe(self.layer)
        self.stats = {}
        self.apply(settings)

    def apply(self, settings):
        self.settings = settings
        ctx = self.context
        ctx._config_view = settings.project
        ctx._config = settings.project()
        astrbot_config.clear()
        astrbot_config.update(ctx._config)
        ctx.platform.config['self_id'] = settings.identity.robot_id
        ctx.platform.metadata.id = settings.identity.platform_id
        ctx.shadow_mode = settings.host.shadow_mode
        self.callbacks.bridge = settings.bridge_callback
        self.callbacks.client = ctx.provider_manager.network
        self.layer.proactive.enabled = settings.bridge_callback.proactive_enabled
        self.layer.events.timeout = settings.host.event_timeout_ms / 1000
        self.layer.events.waking.config = ctx._config
        self.manager.plugin_dirs = settings.paths.plugin_dirs
        self.layer.rules.owner_id = settings.identity.owner_id
        self.layer.rules.bind(self.manager)

    async def save(self, settings):
        previous = self.settings
        if self.force_shadow and not settings.host.shadow_mode:
            contracts.fail(409, 'shadow_forced', '启动参数已锁定影子模式')
        if settings.host.port != previous.host.port:
            contracts.fail(409, 'restart_required', '请通过启动参数修改监听端口')
        ctx = self.context
        old_pool = ctx.provider_manager
        change_pool = previous.network != settings.network or previous.providers != settings.providers
        pool = ProviderPool(settings) if change_pool else old_pool
        persona = settings.persona
        if previous.persona != persona:
            manager = PersonaManager(ctx.data_dir, soul_path=persona.soul_md_path if persona.sync_with_soul_md else None,
                system_prompt=persona.fallback_system_prompt, default_persona_id=persona.default_persona_id)
            if not manager.soul_path and previous.persona.fallback_system_prompt != persona.fallback_system_prompt:
                await manager.update_persona(persona.default_persona_id, system_prompt=persona.fallback_system_prompt)
            ctx.persona_manager = manager
        with control_plane_api.staged_yaml(self.config, settings.model_dump(mode='json')) as tmp:
            settings.write_projection()
            try:
                tmp.replace(self.config)
            except OSError:
                previous.write_projection()
                raise
        ctx.provider_manager = pool
        self.apply(settings)
        if pool is not old_pool:
            await old_pool.close()
        if settings.identity.owner_id != previous.identity.owner_id:
            await self.refresh_locks()

    async def refresh_locks(self):
        for key, item in list(self.manager.loaded.items()):
            if key in self.manager.store.locked_fields:
                item.metadata.config.save_config()
            spec = self.layer.rules.profile(key).get('storage_guardian')
            if spec:
                await asyncio.to_thread(self.layer.storage.install, spec)

    async def lifespan(self, app):
        try:
            enabled = self.settings.enabled_plugins
            for key in self.manager.specs:
                if enabled is None or key in enabled:
                    try:
                        await self.manager.enable(key)
                    except Exception as exc:
                        self.traces.record('plugin.error', pluginId=key, exception=type(exc).__name__)
            await self.layer.ready()
            self.ready = True
            yield
        finally:
            self.ready = False
            await self.layer.proactive.close()
            await self.context.close()


def create_app(config=None, *, data_dir=None, port=None, shadow_mode=False):
    runtime = Runtime(config, data_dir, port, shadow_mode)
    app = web.Application(middlewares=[contracts.boundary(runtime)], client_max_size=16 * 1024 * 1024)
    app[RUNTIME] = runtime
    app.cleanup_ctx.append(runtime.lifespan)
    data_plane_api.register(app, runtime)
    control_plane_api.register(app, runtime)
    runtime.manager.web.mount(app)
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8871)
    parser.add_argument('--config', type=Path)
    parser.add_argument('--data-dir', type=Path)
    parser.add_argument('--shadow-mode', action='store_true')
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error('invalid port')
    app = create_app(**vars(args))
    web.run_app(app, host='127.0.0.1', port=args.port, access_log=None)


if __name__ == '__main__':
    main()
