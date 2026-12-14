"""Side-effect free discovery. Directory names are stable plugin IDs."""
from dataclasses import dataclass
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

from packaging.requirements import Requirement, InvalidRequirement
from astrbot.api.star import Star
from core_config.schema_parser import PluginSchema, parse_plugin


@dataclass(frozen=True)
class PluginSpec:
    package: str
    root: Path
    schema: PluginSchema
    dependencies: tuple[str, ...]

    @property
    def namespace(self):
        return not (self.root / '__init__.py').is_file()


def preflight(root):
    path = root / 'requirements.txt'
    if not path.exists():
        return
    for line in path.read_text('utf-8-sig').splitlines():
        text = line.split('#')[0].strip()
        if not text:
            continue
        try:
            req = Requirement(text)
            if (not req.marker or req.marker.evaluate()) and version(req.name) not in req.specifier:
                yield req.name
        except PackageNotFoundError:
            yield req.name
        except InvalidRequirement:
            continue  # Never run pip directives or resolve remote references.


def describe(root):
    return PluginSpec(root.name, root, parse_plugin(root), tuple(preflight(root)))


def scan(plugin_dirs):
    plugins, errors = {}, {}
    for directory in map(Path, plugin_dirs):
        if not directory.is_dir():
            continue
        for root in sorted(directory.absolute().iterdir()):
            name = root.name
            if not name.isidentifier() or not (root / 'main.py').is_file():
                continue
            if name in plugins or name in errors:
                if name in plugins and plugins[name].root.samefile(root):
                    continue
                plugins.pop(name, None)
                errors[name] = 'Ambiguous plugin directory'
                continue
            try:
                plugins[name] = describe(root)
            except Exception as exc:
                errors[name] = str(exc)
    return plugins, errors


def locate_star(module):
    candidates = {cls for cls in vars(module).values() if isinstance(cls, type)
                  and cls.__module__ == module.__name__ and issubclass(cls, Star)}
    if len(candidates) != 1:
        raise ValueError(f'Expected one Star subclass in {module.__name__}')
    return candidates.pop()
