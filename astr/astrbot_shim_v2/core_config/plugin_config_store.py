"""A single writable config per package, with a compatibility mirror."""
import json
from threading import RLock
from pathlib import Path

from astrbot.core import atomic_json
from astrbot.core.star.config import AstrBotConfig, merge


class PluginConfigStore:
    def __init__(self, config_dir, data_dir, locked_fields=None):
        self.config_dir = Path(config_dir) / 'plugins'
        self.data_dir = Path(data_dir) / 'plugin_data'
        self.locked_fields = locked_fields or {}
        self.versions = {}
        self._lock = RLock()

    def paths(self, package):
        if not package.isidentifier():
            raise ValueError('Invalid plugin package')
        return self.config_dir / f'{package}_config.json', self.data_dir / package / 'config.json'

    def load(self, package, schema, patch=None):
        path, mirror = self.paths(package)

        def save(values):
            with self._lock:
                data = merge({}, values)
                for field, value in self.locked_fields.get(package, {}).items():
                    *parents, key = field.split('.')
                    target = data
                    for parent in parents:
                        target = target.setdefault(parent, {})
                    target[key] = value
                data = schema.resolve(data)
                atomic_json(path, data)
                atomic_json(mirror, data)
                self.versions[package] = self.versions.get(package, 0) + 1
                return data

        with self._lock:
            # A plugin may have edited the data directory copy directly.
            source = max((p for p in (path, mirror) if p.exists()),
                         key=lambda p: p.stat().st_mtime_ns, default=None)
            current = json.loads(source.read_text('utf-8-sig')) if source else {}
            values = save(merge(current, patch or {}))
            return AstrBotConfig(values, schema=schema.fields, config_path=path, on_save=save)
