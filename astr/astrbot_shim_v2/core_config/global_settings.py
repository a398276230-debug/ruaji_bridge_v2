"""Global configuration. Secrets are references throughout the configuration layer."""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Annotated, Any, Literal

import httpx
import yaml
from pydantic import BaseModel, ConfigDict, Field, PositiveFloat, PositiveInt, field_validator, model_validator
from pydantic.alias_generators import to_camel

ROOT = Path(__file__).resolve().parents[1]
EnvName = Annotated[str, Field(pattern=r'^[A-Za-z_][A-Za-z_0-9]*$')]
Identifier = Annotated[str, Field(pattern=r'^[^\s:]+$')]
Kind = Literal['chat', 'embedding', 'rerank', 'stt', 'tts']
CAPABILITIES = {'chat': 'chat_completion', 'embedding': 'embedding', 'rerank': 'rerank',
                'stt': 'speech_to_text', 'tts': 'text_to_speech'}
_EXPANSION = re.compile(r'\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}')
_SECRET = re.compile(r'(key|token|password|secret|credential|authorization)', re.I)


def kind_of(value: str) -> str:
    value = getattr(value, 'value', value)
    return next((k for k, v in CAPABILITIES.items() if v == value), value)


def endpoint(value: str) -> httpx.URL:
    """Accept public base URLs only. Never allow inline auth or signed queries."""
    try:
        url = httpx.URL(value)
        if (url.scheme in ('http', 'https') and url.host and not url.userinfo
                and not url.query and not url.fragment and '\\' not in value):
            return url
    except (ValueError, httpx.InvalidURL):
        pass
    raise ValueError('expected an HTTP(S) endpoint without credentials, query or fragment')


def _expand_config(raw: dict) -> dict:
    # Resolve only public placeholders. An env binding can have an arbitrary name,
    # so collect all secret references before expanding any of the public fields.
    bound = set()

    def collect(value):
        if isinstance(value, dict):
            for key, child in value.items():
                if str(key).endswith(('_env', 'Env')) and isinstance(child, str):
                    bound.add(child.upper())
                collect(child)
        elif isinstance(value, list):
            for child in value:
                collect(child)

    def replace(match):
        name, fallback = match.groups()
        if name.upper() in bound or _SECRET.search(name):
            raise ValueError('secret variables must use an env binding')
        value = os.getenv(name) or fallback
        if value is None:
            raise ValueError('missing environment variable')
        return value

    def expand(value):
        if isinstance(value, dict):
            return {key: child if str(key).endswith(('_env', 'Env')) else expand(child)
                    for key, child in value.items()}
        if isinstance(value, list):
            return [expand(child) for child in value]
        return _EXPANSION.sub(replace, value) if isinstance(value, str) else value

    collect(raw)
    return expand(raw)


class Config(BaseModel):
    model_config = ConfigDict(extra='forbid', hide_input_in_errors=True, allow_inf_nan=False,
                              alias_generator=to_camel, populate_by_name=True, coerce_numbers_to_str=True)


class Paths(Config):
    data_dir: Path = Path('../data')
    plugin_dirs: list[Path] = Field(default_factory=lambda: [Path('../../plugins')])


class Host(Config):
    name: str = 'AstrBot Shim v2'
    port: int = Field(default=8871, ge=1, le=65535)
    shadow_mode: bool = True
    enrich_timeout_ms: PositiveInt = 5000
    event_timeout_ms: PositiveInt = 20000
    decision_timeout_ms: PositiveInt = 15000


class Identity(Config):
    platform_id: str = 'aiocqhttp'
    bot_name: str = ''
    robot_id: str = ''
    owner_id: str = ''
    admin_ids: list[str] = Field(default_factory=list)
    wake_prefixes: list[str] = Field(default_factory=list)
    command_prefixes: list[str] = Field(default_factory=lambda: ['/'])
    access_token_env: EnvName | None = None


class Persona(Config):
    default_persona_id: str = 'default'
    sync_with_soul_md: bool = False
    soul_md_path: Path | None = None
    fallback_system_prompt: str = ''


class BridgeCallback(Config):
    outbound_url: str = 'http://127.0.0.1:29998/api/internal/shim/outbound'
    proactive_enabled: bool = False
    token_env: EnvName | None = None

    @field_validator('outbound_url')
    @classmethod
    def check_url(cls, value):
        endpoint(value)
        return value


class NetworkSettings(Config):
    trust_env: Literal[False] = False
    loopback_direct: bool = True
    external_proxy_url: str | None = None
    no_proxy_hosts: list[str] = Field(default_factory=list)
    max_connections: PositiveInt = 32
    max_keepalive_connections: int = Field(default=16, ge=0)
    timeout_s: PositiveFloat = 30

    @field_validator('trust_env', mode='before')
    @classmethod
    def disable_ambient_proxy(cls, value):
        return False

    @field_validator('external_proxy_url')
    @classmethod
    def check_proxy(cls, value):
        if value and endpoint(value).path != '/':
            raise ValueError('expected a proxy origin')
        return value or None


class ProviderConfig(Config):
    id: Identifier
    aliases: list[Identifier] = Field(default_factory=list)
    display_name: str = ''
    capability: Kind = 'chat'
    adapter_type: str = ''
    enabled: bool = True
    base_url: str = ''
    model: str = Field(min_length=1)
    available_models: list[str] = Field(default_factory=list)
    api_key_env: EnvName | None = None
    use_proxy: bool | None = None
    timeout_s: PositiveFloat | None = None
    max_retries: int = Field(default=0, ge=0, le=10)
    embedding_dim: PositiveInt | None = None
    voice: str = 'alloy'

    @field_validator('capability', mode='before')
    @classmethod
    def normalize_kind(cls, value):
        return kind_of(value)

    @field_validator('base_url')
    @classmethod
    def check_endpoint(cls, value):
        if value:
            endpoint(value)
        return value.rstrip('/')

    @model_validator(mode='after')
    def check_dimension(self):
        if self.capability == 'embedding' and self.embedding_dim is None:
            raise ValueError('embedding_dim is required for embedding providers')
        return self

    def sdk_config(self) -> dict:
        data = self.model_dump(exclude={'api_key_env'}, exclude_none=True)
        data.update(type=self.adapter_type or 'openai_' + CAPABILITIES[self.capability],
                    capability=CAPABILITIES[self.capability], enable=self.enabled)
        return data


Route = str | dict[Kind, str]


class Routing(Config):
    default_chat_provider_id: str = ''
    default_embedding_provider_id: str = ''
    default_rerank_provider_id: str = ''
    default_stt_provider_id: str = ''
    default_tts_provider_id: str = ''
    by_plugin: dict[str, Route] = Field(default_factory=dict)
    by_session: dict[str, Route] = Field(default_factory=dict)

    def target(self, kind: str, umo=None, plugin_id=None) -> str:
        for routes, key in ((self.by_session, umo), (self.by_plugin, plugin_id)):
            if key is not None:
                route = routes.get(str(key), {})
                if isinstance(route, str):
                    route = {'chat': route}
                if route.get(kind):
                    return route[kind]
        return getattr(self, f'default_{kind}_provider_id')


class ProviderSettings(Config):
    mode: Literal['offline', 'online'] = 'offline'
    instances: list[ProviderConfig] = Field(default_factory=list)
    routing: Routing = Field(default_factory=Routing)

    @model_validator(mode='after')
    def validate_registry(self):
        if self.mode == 'offline' and not self.instances:
            self.instances = [ProviderConfig(id=f'offline-{kind}', capability=kind, model='offline',
                                             embedding_dim=1024 if kind == 'embedding' else None)
                              for kind in CAPABILITIES]
        names = {}
        for item in self.instances:
            if self.mode == 'online' and item.enabled and not item.base_url:
                raise ValueError('enabled provider requires base_url')
            for name in (item.id, *item.aliases):
                if name.casefold() in names:
                    raise ValueError('duplicate provider identifier or alias')
                names[name.casefold()] = item
        routes = [{kind: self.routing.target(kind) for kind in CAPABILITIES},
                  *self.routing.by_session.values(), *self.routing.by_plugin.values()]
        for route in routes:
            if isinstance(route, str):
                route = {'chat': route}
            for kind, target in route.items():
                if not target:
                    continue
                name, sep, model = target.partition(':')
                item = names.get(name.casefold())
                if not item or not item.enabled or item.capability != kind or (sep and not model.strip()):
                    raise ValueError('routing requires an enabled provider of the selected capability')
        return self

    def select(self, kind: str, umo=None, plugin_id=None) -> str:
        return self.routing.target(kind, umo, plugin_id) or next(
            (item.id for item in self.instances if item.enabled and item.capability == kind), '')


class SessionOverride(Config):
    wake_prefix: list[str] | None = None
    command_prefix: list[str] | None = None
    default_persona_id: str | None = None
    enabled_plugins: list[str] | None = None


class GlobalSettings(Config):
    paths: Paths = Field(default_factory=Paths)
    host: Host = Field(default_factory=Host)
    identity: Identity = Field(default_factory=Identity)
    persona: Persona = Field(default_factory=Persona)
    network: NetworkSettings = Field(default_factory=NetworkSettings)
    bridge_callback: BridgeCallback = Field(default_factory=BridgeCallback)
    providers: ProviderSettings = Field(default_factory=ProviderSettings)
    session_overrides: dict[str, SessionOverride] = Field(default_factory=dict)
    enabled_plugins: list[str] | None = None

    @classmethod
    def load(cls, path: str | Path | None = None) -> GlobalSettings:
        source = Path(path or os.getenv('ASTRBOT_SHIM_CONFIG') or ROOT / 'config/global_config.yaml').resolve()
        try:
            raw = yaml.safe_load(source.read_text(encoding='utf-8-sig'))
            settings = cls.model_validate(_expand_config({} if raw is None else raw))
            paths = settings.paths
            paths.data_dir = (source.parent / paths.data_dir).resolve()
            paths.plugin_dirs = [(source.parent / p).resolve() for p in paths.plugin_dirs]
            if settings.persona.soul_md_path:
                settings.persona.soul_md_path = (source.parent / settings.persona.soul_md_path).resolve()
            return settings
        except (yaml.YAMLError, ValueError, RecursionError):
            # YAML diagnostics and validation errors can contain the offending input.
            pass
        raise ValueError('invalid global configuration or missing environment variable')

    def public_dict(self) -> dict[str, Any]:
        data = self.model_dump(mode='json')
        for item in data['providers']['instances']:
            bound = item['api_key_env']
            item['has_key'] = bool(bound and os.getenv(bound))
            item['api_key_masked'] = '***' if item['has_key'] else ''
        return data

    def _session_patch(self, umo, plugin_id=None) -> dict:
        override = self.session_overrides.get(str(umo)) if umo is not None else None
        patch = override.model_dump(exclude_none=True) if override else {}
        provider_settings = {f'{kind}_provider_id': self.providers.select(kind, umo, plugin_id)
                             for kind in CAPABILITIES}
        provider_settings['default_provider_id'] = provider_settings['chat_provider_id']
        provider_settings['default_persona_id'] = patch.pop('default_persona_id', self.persona.default_persona_id)
        return dict(patch, provider_settings=provider_settings)

    def project(self, umo=None, plugin_id=None) -> dict[str, Any]:
        """Build an independent cmd_config view without reading credentials or writing files."""
        identity = self.identity
        owner = identity.owner_id
        admins = list(dict.fromkeys(i for i in [owner, *identity.admin_ids] if i))
        root = str(self.paths.data_dir)
        sessions = self.session_overrides.keys() | self.providers.routing.by_session.keys()
        view = {
            'admins_id': admins, 'owner_id': owner, 'owner_ids': [owner] if owner else [],
            'admin_ids': [a for a in admins if a != owner], 'data': root, 'plugin.data_dir': root,
            'plugin': {'data_dir': root}, 'platform.id': identity.platform_id,
            'platform': [{'id': identity.platform_id, 'type': identity.platform_id, 'enable': True,
                          'bot_name': identity.bot_name, 'robot_id': identity.robot_id}],
            'identity': identity.model_dump(exclude={'access_token_env'}),
            'wake_prefix': list(identity.wake_prefixes), 'command_prefix': list(identity.command_prefixes),
            'provider': [p.sdk_config() for p in self.providers.instances],
            'session_overrides': {s: self._session_patch(s, plugin_id) for s in sorted(sessions)},
            'dashboard': {'enable': False},
            'network': self.network.model_dump(), 't2i': False,
            'enabled_plugins': None if self.enabled_plugins is None else list(self.enabled_plugins),
        }
        view.update(self._session_patch(umo, plugin_id))
        return view

    def write_projection(self) -> Path:
        target = self.paths.data_dir / 'cmd_config.json'
        target.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=target.parent, delete=False) as handle:
            temp = Path(handle.name)
        try:
            temp.write_text(json.dumps(self.project(), ensure_ascii=False, indent=2), encoding='utf-8')
            temp.replace(target)
        finally:
            temp.unlink(missing_ok=True)
        return target
