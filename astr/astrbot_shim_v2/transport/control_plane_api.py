"""Control-plane endpoints. Mutable state is owned by the running SDK and manager."""
import json
import os
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from time import monotonic

import yaml
from aiohttp import web

import astrbot
from astrbot.core.star.config import defaults, merge
from behavior_layer.event_mapper import NAMES
from core_config.global_settings import CAPABILITIES, GlobalSettings, ProviderConfig
from .contracts import body, confidential, fail, fields, preserve, public
from .trace_buffer import TracedRules

PREFIX = '/api/v2/admin'


@contextmanager
def staged_yaml(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
    try:
        tmp.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding='utf-8')
        yield tmp
    finally:
        tmp.unlink(missing_ok=True)


def localized(schema):
    return schema.localized(next((lang for lang in ('zh-CN', 'zh_CN', 'zh', *schema.i18n)
                                  if lang.startswith('zh') and lang in schema.i18n), 'zh'))


def size(path):
    total = 0
    for root, _, files in os.walk(path):
        for file in files:
            try:
                total += (Path(root) / file).lstat().st_size
            except FileNotFoundError:
                pass
    return total


def readable(value):
    for unit in ('B', 'KB', 'MB', 'GB', 'TB'):
        if value < 1024 or unit == 'TB':
            return f'{value:.2f} {unit}'
        value /= 1024


def secret_values(obj, sensitive=False):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from secret_values(v, sensitive or confidential(k))
    elif isinstance(obj, list):
        for v in obj:
            yield from secret_values(v, sensitive)
    elif sensitive and isinstance(obj, str) and obj:
        yield obj


class Admin:
    def secrets(self):
        settings = self.settings
        names = [p.api_key_env for p in settings.providers.instances]
        names.extend([settings.identity.access_token_env, settings.bridge_callback.token_env])
        values = {os.getenv(n) for n in names if n}
        for item in self.manager.loaded.values():
            if item.metadata:
                values.update(secret_values(item.metadata.config))
        return sorted(filter(None, values), key=len, reverse=True)

    def overview(self):
        m, p = self.manager, self.settings.providers
        chat = self.context.provider_manager.get_using_provider()
        errors = list(m.states.values()).count('error')
        active = list(m.states.values()).count('active')
        status = 'starting' if not self.ready else ('degraded' if errors else 'healthy')
        storage = []
        for key in m.states:
            n = size(m.store.data_dir / key)
            storage.append(dict(pluginId=key, sizeBytes=n, sizeReadable=readable(n)))
        return dict(ok=True, shim=dict(name=self.settings.host.name, astrbotCompatVersion=astrbot.__version__,
            status=status, shadowMode=self.context.shadow_mode, port=self.settings.host.port,
            uptimeMs=round((monotonic() - self.started) * 1000), pid=os.getpid()),
            counts=dict(pluginsDiscovered=len(m.states), pluginsActive=active, pluginsError=errors,
                providersTotal=len(p.instances), handlersRegistered=len(self.layer.events.registry),
                toolsExported=len(self.layer.tools.list_tools()), commandsExported=len(self.layer.commands.list_commands())),
            defaults=dict(chatProviderId=p.select('chat').partition(':')[0], chatModel=chat.get_model() if chat else '',
                embeddingProviderId=p.select('embedding'), rerankProviderId=p.select('rerank'),
                personaId=self.settings.persona.default_persona_id), storage=storage)

    async def global_config(self, request):
        if request.method == 'PUT':
            patch = fields(await body(request))
            if 'config' in patch:
                patch = fields(patch['config'])
            if set(patch) - {'host', 'identity', 'persona', 'network', 'bridge_callback', 'plugin_dirs'}:
                fail(400, 'invalid_section', '未知或不可修改的总设置项')
            data = self.settings.model_dump()
            if 'plugin_dirs' in patch:
                data['paths']['plugin_dirs'] = patch.pop('plugin_dirs')
            for section, values in patch.items():
                for name, value in fields(values).items():
                    if (name.endswith('_env') or confidential(name)) and value in ('', '__UNCHANGED__'):
                        continue
                    data[section][name] = value
            candidate = GlobalSettings.model_validate(data)
            candidate.paths.plugin_dirs = [(self.config.parent / p).resolve() for p in candidate.paths.plugin_dirs]
            if candidate.persona.soul_md_path:
                candidate.persona.soul_md_path = (self.config.parent / candidate.persona.soul_md_path).resolve()
            await self.save(candidate)
        result = public(self.settings, include={'identity', 'host', 'network', 'persona', 'bridge_callback'})
        result['pluginDirs'] = list(map(str, self.settings.paths.plugin_dirs))
        return dict(config=result)

    def provider(self, key):
        for item in self.settings.providers.instances:
            if item.id == key:
                return item
        fail(404, 'provider_not_found', '找不到模型提供商')

    def providers(self):
        settings = self.settings.providers
        rows = []
        for item in settings.instances:
            has_key = bool(item.api_key_env and os.getenv(item.api_key_env))
            row = public(item)
            row.update(capability=CAPABILITIES[item.capability], hasKey=has_key, apiKeyMasked='***' if has_key else '',
                       stats=self.stats.get(item.id, dict(calls=0, failures=0, avgLatencyMs=0)))
            rows.append(row)
        return dict(mode=settings.mode, routing=public(settings.routing), providers=rows)

    async def probe(self, provider_id):
        item = self.provider(provider_id)
        pool = self.context.provider_manager
        if pool.offline or not item.enabled:
            fail(409, 'provider_offline', '离线模式或通道已禁用')
        start = monotonic()
        stats = self.stats.setdefault(item.id, dict(calls=0, failures=0, avgLatencyMs=0))
        try:
            models = await pool.get_provider_by_id(item.id).get_models(refresh=True)
        except Exception:
            stats['failures'] += 1
            fail(502, 'probe_failed', '上游模型列表请求失败')
        finally:
            elapsed = round((monotonic() - start) * 1000, 2)
            n = stats['calls']
            stats.update(calls=n + 1, avgLatencyMs=round((stats['avgLatencyMs'] * n + elapsed) / (n + 1), 2))
        item.available_models = models
        return dict(ok=True, providerId=item.id, models=models, elapsedMs=elapsed)

    async def provider_api(self, request):
        key = request.match_info.get('id')
        if request.method == 'GET':
            return await self.probe(key) if key else self.providers()
        if request.path.endswith('/probe') and key:
            return await self.probe(key)
        data = self.settings.model_dump()
        providers = data['providers']
        rows = providers['instances']
        extra = {}
        if key is None and request.method == 'PUT':
            patch = fields(await body(request))
            providers['routing'].update(fields(patch.get('routing', patch)))
        else:
            before = self.provider(key) if key else None
            if request.method == 'DELETE':
                rows.remove(before.model_dump())
            else:
                values = fields(await body(request))
                for name in ('has_key', 'api_key_masked', 'stats'):
                    values.pop(name, None)
                if values.pop('api_key', '') not in ('', None, '__UNCHANGED__'):
                    fail(400, 'use_key_env', '请通过 apiKeyEnv 绑定环境变量，配置文件仅保存变量名')
                if values.get('api_key_env') in ('', '__UNCHANGED__'):
                    values.pop('api_key_env')
                after = ProviderConfig.model_validate({**(before.model_dump() if before else {}), **values})
                if '/' in after.id or after.id in ('routing', '.', '..') or (key and key != after.id):
                    fail(400, 'invalid_id', '提供商标识无效或不可修改')
                if before:
                    rows[rows.index(before.model_dump())] = after.model_dump()
                    if 'embedding' in (before.capability, after.capability) and (
                            before.model != after.model or before.embedding_dim != after.embedding_dim):
                        extra['warning'] = '向量模型或维度已更改，请重建向量索引'
                else:
                    rows.append(after.model_dump())
        await self.save(GlobalSettings.model_validate(data))
        if request.method == 'DELETE':
            self.stats.pop(key, None)
        return {**self.providers(), **extra}

    def introspect(self):
        handlers = []
        for h in self.layer.events.registry:
            handlers.append(dict(pluginId=h.handler_module_path.partition('.')[0], name=h.handler_full_name,
                event=NAMES.get(h.event_type), hook=h.event_type.name, enabled=h.enabled,
                filters=[type(f).__name__ for f in h.event_filters], priority=h.extras_configs.get('priority', 0),
                hits=self.traces.hits[h.handler_full_name]))
        stages = [dict(pluginId=k, contextStageOrder=self.layer.rules.profile(k).get('context_stage_order', 50))
                  for k in self.manager.specs]
        return dict(handlers=handlers, stages=sorted(stages, key=lambda s: s['contextStageOrder']),
                    commands=self.layer.commands.list_commands(), tools=self.layer.tools.list_tools(),
                    events={name: kind.name for kind, name in NAMES.items()})

    def plugins(self):
        m = self.manager
        topology = self.introspect()
        rows = []
        for key, state in m.states.items():
            spec = m.specs.get(key)
            meta = localized(spec.schema)[0] if spec else {}
            active = state == 'active'
            title = meta.get('display_name') or meta.get('name') or key
            pages = []
            if active:
                try:
                    m.web._entry(key)
                except web.HTTPNotFound:
                    pass
                else:
                    pages.append(dict(title=title, url=f'/plug/{key}/page', mode='shim_native'))
            stats = {k: sum(r['pluginId'] == key for r in topology[k]) for k in ('handlers', 'commands', 'tools')}
            stats['dataSizeBytes'] = size(m.store.data_dir / key)
            rows.append(dict(id=key, name=meta.get('name', key), displayName=title, author=meta.get('author', ''),
                description=meta.get('description') or meta.get('desc', ''), repo=meta.get('repo', ''),
                version=str(meta.get('version', '')), path=str(spec.root) if spec else '', state=state,
                enabled=active, initialized=active, error='插件扫描或加载失败' if state == 'error' else None,
                hasSchema=bool(spec and spec.schema.fields), webPages=pages, stats=stats))
        return dict(plugins=rows)

    async def lifecycle(self, request):
        start = monotonic()
        m = self.manager
        key = request.match_info.get('id')
        if key:
            if key not in m.specs:
                fail(404, 'plugin_not_found', '未找到可加载的插件')
            action = request.match_info['action']
            try:
                await getattr(m, action)(key)
            except Exception as exc:
                self.traces.record('plugin.error', pluginId=key, exception=type(exc).__name__)
                fail(500, 'plugin_failed', '插件生命周期操作失败')
            data = self.settings.model_dump()
            enabled = set(data['enabled_plugins'] if data['enabled_plugins'] is not None else m.loaded)
            enabled.discard(key) if action == 'disable' else enabled.add(key)
            data['enabled_plugins'] = sorted(enabled)
            await self.save(GlobalSettings.model_validate(data))
        elif request.method == 'POST':
            m.scan()
        return dict(**self.plugins(), elapsedMs=round((monotonic() - start) * 1000))

    def options(self):
        choices = {}
        settings = self.settings.providers
        for kind in CAPABILITIES:
            name = 'select_provider' if kind == 'chat' else f'select_{kind}_provider'
            selected = self.context.provider_manager.get_using_provider(capability=kind)
            default = f'{settings.select(kind)} · {selected.get_model()}' if selected else '未配置'
            choices[name] = [dict(value='', label=f'跟随全局默认 ({default})')] + [
                dict(value=p.id, label=f'{p.display_name or p.id} ({p.model})') for p in settings.instances
                if p.enabled and p.capability == kind]
        manager = self.context.persona_manager
        choices['select_persona'] = [dict(value=p.persona_id, label=p.persona_id + (
            ' (默认人格)' if p.persona_id == manager.default_persona_id else '')) for p in manager.personas]
        return choices

    async def plugin_config(self, request):
        start = monotonic()
        key = request.match_info['id']
        m = self.manager
        if key not in m.specs:
            fail(404, 'plugin_not_found', '未找到插件')
        schema = m.specs[key].schema
        store = m.store
        locked = store.locked_fields.get(key, {})
        paths = store.paths(key)
        source = max((p for p in paths if p.exists()), key=lambda p: p.stat().st_mtime_ns, default=None)
        current = json.loads(source.read_text('utf-8-sig')) if source else {}
        reload = False
        values = merge(defaults(schema.fields), current)
        if request.method == 'PUT':
            patch = await body(request)
            if not isinstance(patch.get('values'), dict) or type(patch.get('autoReload', True)) is not bool:
                fail(400, 'invalid_values', '需要 values 对象与可选的 autoReload 布尔值')
            values = merge(values, preserve(patch['values'], values))
            reload = patch.get('autoReload', True)
        elif request.method == 'POST':
            values = defaults(schema.fields)
            reload = True
        for path, value in locked.items():
            node = values
            *parts, leaf = path.split('.')
            for part in parts:
                node = node.setdefault(part, {})
                if not isinstance(node, dict):
                    fail(400, 'invalid_values', '锁定字段的父级需要对象')
            node[leaf] = value
        if request.method != 'GET':
            schema.resolve(values)
            config = store.load(key, schema, values)
            if request.method == 'POST':
                config.save_config(values)
            values = dict(config)
            reload = reload and key in m.loaded
            if reload:
                try:
                    await m.reload(key)
                except Exception:
                    fail(500, 'reload_failed', '配置已保存，插件重载失败')
        return dict(pluginId=key, configPath=str(paths[0]), schema=localized(schema)[1], values=values,
                    lockedFields={k: dict(value=v, reason='由总设置与行为规则锁定') for k, v in locked.items()},
                    specialOptions=self.options(), reloaded=reload, elapsedMs=round((monotonic() - start) * 1000))

    async def rules_api(self, request):
        rules = self.layer.rules
        if request.method == 'PUT':
            payload = await body(request)
            document = payload.get('rules', payload)
            with staged_yaml(self.rules_path, document) as tmp:
                try:
                    TracedRules(tmp, rules.owner_id, self.traces)
                except (ValueError, TypeError, KeyError, AttributeError, yaml.YAMLError):
                    fail(400, 'invalid_rules', '行为规则格式或条件无效')
                tmp.replace(self.rules_path)
            rules.path = self.rules_path
            rules.reload()
            await self.refresh_locks()
        return dict(rules=yaml.safe_load(rules.path.read_text('utf-8-sig')))


def register(app, runtime):
    def route(method, path, action):
        async def handle(request):
            if method == 'GET':
                result = await action(request)
            else:
                async with runtime.lock:
                    result = await action(request)
            return web.json_response({'ok': True, **result})
        app.router.add_route(method, PREFIX + path, handle)

    async def overview(request):
        return runtime.overview()

    async def introspect(request):
        return runtime.introspect()

    async def traces(request):
        return dict(traces=runtime.traces.recent(int(request.query.get('limit', 50))))

    route('GET', '/overview', overview)
    for method in ('GET', 'PUT'):
        route(method, '/global-config', runtime.global_config)
        route(method, '/plugins/{id}/config', runtime.plugin_config)
        for path in ('/behavior/rules', '/behavior-rules'):
            route(method, path, runtime.rules_api)
    route('GET', '/providers', runtime.provider_api)
    route('POST', '/providers', runtime.provider_api)
    route('PUT', '/providers/routing', runtime.provider_api)
    route('PUT', '/providers/{id}', runtime.provider_api)
    route('DELETE', '/providers/{id}', runtime.provider_api)
    route('POST', '/providers/{id}/probe', runtime.provider_api)
    route('GET', '/providers/{id}/models', runtime.provider_api)
    route('GET', '/plugins', runtime.lifecycle)
    route('POST', '/plugins/scan', runtime.lifecycle)
    route('POST', '/plugins/{id}/{action:enable|disable|reload}', runtime.lifecycle)
    route('POST', '/plugins/{id}/config/reset', runtime.plugin_config)
    route('GET', '/behavior/introspect', introspect)
    for path in ('/behavior/traces', '/traces'):
        route('GET', path, traces)
