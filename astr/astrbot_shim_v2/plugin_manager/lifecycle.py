"""One manager per SDK Context. Registry mutations are serialized per host."""
import asyncio
import logging
from contextlib import contextmanager, nullcontext
from enum import StrEnum

from astrbot.core.star.context import current_package
from .loader import PackageLoader
from .scanner import describe, scan
from .web_bridge import WebBridge, _result

log = logging.getLogger(__name__)


class PluginState(StrEnum):
    ACTIVE = 'active'
    DISABLED = 'disabled'
    INITIALIZING = 'initializing'
    ERROR = 'error'


class PluginLifecycleManager:
    def __init__(self, context, plugin_dirs, store, *, web=None, timeout=30, readiness=None):
        self.context = context
        self.plugin_dirs = plugin_dirs
        self.store = store
        self.web = web or WebBridge(context)
        self.timeout = timeout
        self.readiness = readiness or {}
        self.listeners = []
        self.embedding_tasks = {}
        self.states, self.errors, self.loaded, self.tasks = {}, {}, {}, {}
        self.lock = asyncio.Lock()
        self._factory = None
        context.star_manager = context._star_manager = self
        self.scan()

    def scan(self):
        specs, errors = scan(self.plugin_dirs)
        for key, item in self.loaded.items():
            specs[key] = item.spec
        self.specs = specs
        self.states = {key: self.states.get(key, PluginState.DISABLED) for key in specs}
        for key, error in errors.items():
            if key not in self.loaded:
                self.states[key] = PluginState.ERROR
                self.errors[key] = error
        return specs

    @contextmanager
    def scope(self, package):
        token = current_package.set(package)
        try:
            scope = getattr(self.context.provider_manager, 'plugin_scope', None)
            with scope(package) if scope else nullcontext():
                yield
        finally:
            current_package.reset(token)

    def _track(self):
        if self._factory:
            return
        loop = asyncio.get_running_loop()
        self._previous = previous = loop.get_task_factory()

        def factory(loop, coro, **kwargs):
            task = (previous(loop, coro, **kwargs) if previous else
                    asyncio.Task(coro, loop=loop, **kwargs))
            ctx = kwargs.get('context')
            owner = current_package.get() if ctx is None else ctx.get(current_package)
            if owner in self.tasks:
                bucket = self.tasks[owner]
                bucket.add(task)
                task.add_done_callback(bucket.discard)
                # Opted-in background rebuilds must not take a storage lock and retry
                # for minutes when this host has no usable dense provider.
                if getattr(coro, '__qualname__', '') in self.embedding_tasks.get(owner, ()):
                    pool = self.context.provider_manager
                    if pool.offline or not pool.get_all_embedding_providers():
                        task.cancel()
            return task

        self._factory = factory
        loop.set_task_factory(factory)

    def _key(self, name):
        if name not in self.specs:
            star = self.context.get_registered_star(name)
            if star:
                return star.root_dir_name
        return name

    async def _notify(self, kind, package, version, error=None):
        for callback in tuple(self.listeners):
            await callback(kind, dict(plugin_id=package, package=package, version=version, error=error))

    async def enable(self, package, patch=None):
        async with self.lock:
            return await self._enable(self._key(package), patch)

    async def _enable(self, package, patch):
        if package in self.loaded:
            return self.loaded[package].instance
        self._track()
        item = PackageLoader(self.specs[package], self.context)
        self.loaded[package] = item
        self.tasks[package] = set()
        self.states[package] = PluginState.INITIALIZING
        self.errors.pop(package, None)
        try:
            with self.scope(package):
                item.spec = self.specs[package] = describe(item.spec.root)
                config = self.store.load(package, item.spec.schema, patch)
                item.load(config)
                async with asyncio.timeout(self.timeout):
                    await _result(item.instance.initialize())
                    await asyncio.sleep(0)
                    check = self.readiness.get(package)
                    while check and not await _result(check(item.instance)):
                        await asyncio.sleep(.02)
                    await self.web.start(package, item.spec.root, item.instance)
            item.metadata.activated = True
            self.states[package] = PluginState.ACTIVE
            await self._notify('plugin.loaded', package, item.metadata.version)
            return item.instance
        except BaseException as exc:
            try:
                await self._disable(package, notify=False)
            finally:
                self.states[package] = PluginState.ERROR
                self.errors[package] = type(exc).__name__ + ': ' + str(exc)
            raise

    async def reload(self, package, patch=None):
        async with self.lock:
            package = self._key(package)
            await self._disable(package)
            return await self._enable(package, patch)

    async def disable(self, package):
        async with self.lock:
            await self._disable(self._key(package))

    async def uninstall(self, package):
        async with self.lock:
            package = self._key(package)
            await self._disable(package)
            self.specs.pop(package, None)
            self.states.pop(package, None)
            self.errors.pop(package, None)

    async def _cancel(self, package):
        while pending := {t for t in self.tasks[package] if not t.done() and t is not asyncio.current_task()}:
            for task in pending:
                task.cancel()
            _, stuck = await asyncio.wait(pending, timeout=self.timeout)
            if stuck:
                raise TimeoutError(f'{package}: {len(stuck)} tasks ignored cancellation')

    async def _disable(self, package, notify=True):
        item = self.loaded.get(package)
        if item is None:
            return
        version = item.metadata.version if item.metadata else None
        if item.metadata:
            item.metadata.activated = False
        try:
            with self.scope(package):
                try:
                    async with asyncio.timeout(self.timeout):
                        await self.web.stop(package)
                finally:
                    try:
                        if item.instance is not None:
                            async with asyncio.timeout(self.timeout):
                                await _result(item.instance.terminate())
                    finally:
                        await self._cancel(package)
                        await item.dispose()
                        await self._cancel(package)
            self.states[package] = PluginState.DISABLED
        except BaseException as exc:
            self.states[package] = PluginState.ERROR
            self.errors[package] = str(exc)
            raise
        finally:
            item.unload()
            del self.loaded[package], self.tasks[package]
            if not self.loaded and self._factory:
                loop = asyncio.get_running_loop()
                if loop.get_task_factory() is self._factory:
                    loop.set_task_factory(self._previous)
                self._factory = None
        if notify:
            await self._notify('plugin.unloaded', package, version)

    async def close(self):
        errors = []
        for name in reversed(tuple(self.loaded)):
            try:
                await self.disable(name)
            except Exception as exc:
                errors.append(exc)
        if errors:
            raise ExceptionGroup('Plugin shutdown errors', errors)
