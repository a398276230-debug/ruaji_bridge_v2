"""Validate and atomically swap behavior policies. No plugin imports."""
from operator import attrgetter
from pathlib import Path

import yaml
from astrbot.core.star.star_handler import EventType
from astrbot.core.provider.provider import EmbeddingProvider

DEFAULT_RULES = Path(__file__).resolve().parents[1] / 'config/behavior_rules.yaml'


class IndexOnlyEmbedding(EmbeddingProvider):
    """SDK handle for opening existing indices; no transport and no synthetic vectors."""
    available = False


class ScopeGuard:
    @staticmethod
    def facts(event, owner):
        return {'is_private': event.is_private_chat(),
                'sender_is_owner': bool(owner) and owner in (event.get_sender_id(),
                    event.get_session_id() if event.is_private_chat() else None)}


class TriggerGuard:
    @staticmethod
    def facts(event):
        return {'trigger_type': event.get_extra('_bridge_trigger_type', '')}


class PipelineModeGuard:
    @staticmethod
    def allows(profile, event, command):
        takeover = profile.get('decision_provider', {}).get('enabled')
        if takeover or profile.get('adapter_message_filter') == 'commands_only':
            return command and event.get_message_str().lstrip().startswith('/')
        return True


class RuleEngine:
    def __init__(self, path=DEFAULT_RULES, *, owner_id=''):
        self.path = Path(path)
        self.owner_id = str(owner_id or '')
        self.manager = None
        self.reload()

    def reload(self):
        data = yaml.safe_load(self.path.read_text('utf-8-sig'))
        if not isinstance(data, dict) or data.get('version') != 2:
            raise ValueError('Expected version 2 behavior rules')
        profiles = data.get('plugin_profiles', {})
        defaults = data.get('defaults', {})
        guards = data.get('global_guards', [])
        size = defaults.get('group_window_size', 0)
        if type(size) is not int or not 0 <= size <= 500:
            raise ValueError('Invalid window size')
        for rule in guards:
            if not isinstance(rule.get('skip_when'), dict) or not isinstance(rule.get('events'), list):
                raise ValueError('Invalid guard')
            if not isinstance(rule.get('applies_to_plugins'), list) or type(rule.get('enabled', True)) is not bool:
                raise ValueError('Invalid guard targets')
            for key in ('sender_is_owner', 'is_private'):
                if key in rule['skip_when'] and type(rule['skip_when'][key]) is not bool:
                    raise ValueError('Expected boolean scope condition')
            if not rule['applies_to_plugins'] or not rule['skip_when'] or not rule['events']:
                raise ValueError('Empty guard')
            if set(rule['events']) - {'*', *EventType.__members__}:
                raise ValueError('Unknown guard event')
            if set(rule['skip_when']) - {'is_private', 'sender_is_owner', 'trigger_type'}:
                raise ValueError('Unknown guard condition')
        for profile in [defaults, *profiles.values()]:
            if not isinstance(profile.get('config_policy_locks', {}), dict):
                raise ValueError('Invalid configuration locks')
            if 'ready_attribute' in profile and not all(s.isidentifier() for s in str(profile['ready_attribute']).split('.')):
                raise ValueError('Invalid readiness attribute')
            if not isinstance(profile.get('ready_attribute', ''), str):
                raise ValueError('Expected readiness attribute name')
            tasks = profile.get('embedding_tasks', [])
            if not isinstance(tasks, list) or any(not isinstance(t, str) or not t for t in tasks):
                raise ValueError('Invalid embedding task list')
            dim = profile.get('index_only_dimension', 1)
            if type(dim) is not int or not 1 <= dim <= 65536:
                raise ValueError('Invalid index-only dimension')
            if type(profile.get('context_stage_order', 50)) is not int:
                raise ValueError('Invalid stage order')
            for flag in ('allow_proactive_send', 'allow_startup_broadcast', 'final_pass_only'):
                if flag in profile and type(profile[flag]) is not bool:
                    raise ValueError(flag)
            if not isinstance(profile.get('allowed_onebot_actions', []), list):
                raise ValueError('Expected an action list')
        self.profiles, self.defaults, self.guards = profiles, defaults, guards
        if self.manager:
            self.bind(self.manager)

    def bind(self, manager):
        if self.manager is not manager:
            self._initial_ready = manager.readiness.copy()
            self._initial_locks = manager.store.locked_fields.copy()
            self._initial_servers = manager.web.managed_web_servers.copy()
        self.manager = manager
        manager.context.embedding_fallback = self.index_only_embedding
        manager.embedding_tasks = {key: set(profile['embedding_tasks']) for key, profile in self.profiles.items()
                                   if profile.get('embedding_tasks')}
        manager.readiness = self._initial_ready.copy()
        manager.store.locked_fields = self._initial_locks.copy()
        manager.web.managed_web_servers = self._initial_servers.copy()
        for key, profile in self.profiles.items():
            if 'managed_web_server' in profile:
                manager.web.managed_web_servers[key] = profile['managed_web_server']
            if field := profile.get('ready_attribute'):
                manager.readiness[key] = attrgetter(field)
            if locks := profile.get('config_policy_locks'):
                manager.store.locked_fields[key] = {
                    k: self.owner_id if v == '${global.identity.owner_id}' else v for k, v in locks.items()}

    def index_only_embedding(self, package):
        dim = self.profiles.get(package, {}).get('index_only_dimension')
        if not dim:
            return None
        # A mismatched dimension makes some plugins delete healthy indices on load.
        # Derive it from the snapshot, not the default for an empty database.
        directory = self.manager.store.data_dir / package
        paths = list(directory.glob('*.index'))
        if paths:
            import faiss
            dimensions = {faiss.read_index(str(path)).d for path in paths}
            if len(dimensions) != 1:
                raise ValueError('Inconsistent dimensions in index-only storage')
            dim = dimensions.pop()
        return IndexOnlyEmbedding(dict(id='index-only', model='unavailable', dim=dim))

    def profile(self, package):
        return {**self.defaults, **self.profiles.get(package, {})}

    def allows(self, package, kind, event, *, command=False):
        if not hasattr(event, 'get_sender_id'):
            return True
        facts = {**ScopeGuard.facts(event, self.owner_id), **TriggerGuard.facts(event)}
        for guard in self.guards:
            if package not in guard['applies_to_plugins']:
                continue
            if '*' in guard['events'] or kind.name in guard['events']:
                if guard.get('enabled', True) and all(facts[k] == v for k, v in guard['skip_when'].items()):
                    return False
        profile = self.profile(package)
        if kind is EventType.AdapterMessageEvent:
            return PipelineModeGuard.allows(profile, event, command)
        if kind is EventType.OnDecoratingResultEvent and profile.get('final_pass_only'):
            return event.get_extra('is_final_pass', True)
        return True
