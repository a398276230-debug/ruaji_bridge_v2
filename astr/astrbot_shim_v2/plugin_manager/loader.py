"""Load trusted local packages without adding sibling directories to sys.path."""
import importlib
import inspect
import sys
from importlib.machinery import ModuleSpec, SourceFileLoader
from importlib.util import spec_from_file_location
from types import SimpleNamespace

from astrbot.core.star.register import llm_tools
from astrbot.core.star.star import StarMetadata, star_map, star_registry
from astrbot.core.star.star_handler import star_handlers_registry
from .scanner import locate_star


class Source(SourceFileLoader):
    def get_code(self, fullname):
        # A same-size edit within a second can match an old pyc timestamp.
        return self.source_to_code(self.get_data(self.path), self.path)


class PackageLoader:
    def __init__(self, spec, context):
        self.package = spec.package
        self.spec = spec
        self.context = context
        self.metadata = None
        self.instance = None
        self.claimed = False
        self.tables = []

    def owns(self, name):
        return name.partition('.')[0] == self.package

    def find_spec(self, fullname, path=None, target=None):
        if not self.owns(fullname):
            return None
        base = self.spec.root.joinpath(*fullname.split('.')[1:])
        init = base / '__init__.py'
        if base.is_dir() and not init.exists():
            spec = ModuleSpec(fullname, None, is_package=True)
            spec.submodule_search_locations = [str(base)]
            return spec
        source = init if init.exists() else base.with_suffix('.py')
        if source.is_file() and source.resolve().is_relative_to(self.spec.root.resolve()):
            return spec_from_file_location(fullname, source, loader=Source(fullname, str(source)))
        raise ModuleNotFoundError(fullname, name=fullname)

    def load(self, config):
        if (self.package in sys.stdlib_module_names or any(map(self.owns, sys.modules))
                or any(map(self.owns, star_map))):
            raise ImportError(f'Package already in use: {self.package}')
        self.claimed = True
        sys.meta_path.insert(0, self)
        from sqlmodel import SQLModel
        previous_tables = set(SQLModel.metadata.tables)
        before = llm_tools.copy()
        try:
            module = importlib.import_module(self.package + '.main')
        finally:
            self.tables = [table for name, table in SQLModel.metadata.tables.items()
                           if name not in previous_tables]
            collisions = [k for k, v in before.items() if llm_tools.get(k) is not v]
            llm_tools.update(before)
        if collisions:
            raise ValueError(f'Duplicate tools: {collisions}')
        registered = [v for k, v in star_map.items() if self.owns(k)]
        if len(registered) > 1:
            raise ValueError('Multiple registered Star classes')
        meta = self.metadata = registered[0] if registered else StarMetadata()
        cls = meta.star_cls_type or locate_star(module)
        meta.star_cls_type = cls
        meta.module_path = cls.__module__
        meta.module = sys.modules[meta.module_path]
        meta.root_dir_name = self.package
        meta.activated = False
        meta.config = config
        meta.i18n = self.spec.schema.i18n
        data = self.spec.schema.metadata
        for key in ('name', 'author', 'version', 'desc', 'repo', 'display_name'):
            if not getattr(meta, key):
                setattr(meta, key, data.get(key))
        meta.desc = meta.desc or data.get('description', '')
        meta.display_name = data.get('display_name') or meta.display_name or meta.name
        if not registered:
            star_registry.append(meta)
        star_map[meta.module_path] = meta
        params = inspect.signature(cls).parameters
        if 'config' in params and params['config'].kind != inspect.Parameter.POSITIONAL_ONLY:
            instance = cls(self.context, config=config)
        elif len([p for p in params.values() if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]) >= 2:
            instance = cls(self.context, config)
        else:
            instance = cls(self.context)
        self.instance = meta.star_cls = instance
        for handler in star_handlers_registry:
            if self.owns(handler.handler_module_path):
                star_map[handler.handler_module_path] = meta
                meta.star_handler_full_names.append(handler.handler_full_name)
                handler.handler = self._bind(handler.handler)
        for tool in llm_tools.values():
            if self.owns(tool['handler_module_path']):
                tool['handler'] = self._bind(tool['handler'])
                self.context.add_llm_tools(SimpleNamespace(**tool, run=tool['handler'], call=tool['handler']))

    def _bind(self, fn):
        if next(iter(inspect.signature(fn).parameters), None) == 'self':
            return fn.__get__(self.instance, type(self.instance))
        return fn

    async def dispose(self):
        # Some plugins stop their schedulers but leave a pooled SQLite worker alive.
        from sqlalchemy.ext.asyncio import AsyncEngine
        if self.instance is None:
            return
        values = list(vars(self.instance).values())
        for obj in values.copy():
            if self.owns(type(obj).__module__) and hasattr(obj, '__dict__'):
                values.extend(vars(obj).values())
        for engine in {v for v in values if isinstance(v, AsyncEngine)}:
            await engine.dispose()

    def unload(self):
        if not self.claimed:
            return
        ctx = self.context
        star_handlers_registry.remove_package(self.package)
        for key in list(star_map):
            if self.owns(key):
                del star_map[key]
        star_registry[:] = [s for s in star_registry if not self.owns(s.module_path or '')]
        for key, tool in list(llm_tools.items()):
            if self.owns(tool['handler_module_path']):
                del llm_tools[key]
        for key, owner in list(ctx.llm_tools.owners.items()):
            if owner == self.package:
                ctx.unregister_llm_tool(key)
        for api in tuple(ctx.registered_web_apis):
            if ctx.web_owners.get(id(api)) == self.package:
                ctx.registered_web_apis.remove(api)
                del ctx.web_owners[id(api)]
        ctx.registered_web_pages[:] = [p for p in ctx.registered_web_pages if p['owner'] != self.package]
        # SQLModel shares a declarative registry across packages. Never clear it
        # globally. Remove only this package's class-name lookups on hot unload.
        for module_name, module in list(sys.modules.items()):
            if self.owns(module_name) and module:
                for cls in vars(module).values():
                    if isinstance(cls, type) and cls.__module__ == module_name:
                        mapper = vars(cls).get('__mapper__')
                        if mapper is not None and mapper.local_table in self.tables:
                            mapper.registry._dispose_cls(cls)
        for table in self.tables:
            if table.metadata.tables.get(table.key) is table:
                table.metadata.remove(table)
        self.tables.clear()
        sys.meta_path.remove(self)
        for name in list(sys.modules):
            if self.owns(name):
                del sys.modules[name]
        self.instance = self.metadata = None
        self.claimed = False
