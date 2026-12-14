"""Same-origin plugin pages, Quart API dispatch and opt-in child servers."""
from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
from importlib import import_module
from pathlib import Path
from urllib.parse import quote

from aiohttp import web
from quart import Quart
from werkzeug.exceptions import HTTPException

from astrbot.core.star.context import current_package

logger = logging.getLogger(__name__)

_SDK = r'''<script>
(() => {
  const context = {plugin_name: __PACKAGE__};
  async function call(path, options, query) {
    const prefix = '/plug/' + encodeURIComponent(context.plugin_name) + '/api/';
    const url = new URL(prefix + String(path).replace(/^\/+/, ''), location.origin);
    if (!url.pathname.startsWith(prefix)) throw new Error('Invalid plugin endpoint');
    for (const [key, value] of new URLSearchParams(query)) url.searchParams.append(key, value);
    const response = await fetch(url, options);
    if (!response.ok) throw new Error(await response.text());
    return response.status === 204 ? null : response.json();
  }
  window.AstrBotPluginPage = {
    ready: async () => context,
    getContext: () => context,
    apiGet: (path, query) => call(path, {}, query),
    apiPost: (path, body = {}) => call(path, {method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})
  };
})();
</script>'''


def _inside(base: Path, path: Path) -> Path | None:
    if not path.is_relative_to(base) or '..' in path.parts:
        return None
    try:
        target = path.resolve(strict=True)
        if target.is_relative_to(base):
            return target
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def _safe_relative(path: str) -> bool:
    # aiohttp has already decoded the route. Reject Windows drive/stream names too.
    return not any(c in path for c in '\\:\x00') and all(
        part and not part.startswith('.') and not part.endswith((' ', '.'))
        for part in path.split('/')
    )


def _discover(root: Path) -> Path | None:
    pages = _inside(root, root / 'pages')
    if pages is None or pages == root or not pages.is_dir():
        return None
    for path in sorted(pages.rglob('index.html'), key=lambda p: (len(p.parts), p)):
        entry = _inside(pages, path)
        if entry and entry.is_file() and entry.suffix.lower() == '.html':
            return entry
    return None


def _registered(root: Path, page: dict) -> Path | None:
    path = page.get('path')
    if not path:
        route = page['route'].strip('/')
        if not _safe_relative(route):
            return None
        path = Path('pages') / route
    entry = _inside(root, root / path)
    if entry and entry.is_dir():
        entry = _inside(entry, entry / 'index.html')
    if entry and entry.is_file() and entry.suffix.lower() in ('.html', '.htm'):
        return entry
    return None


async def _result(value):
    return await value if inspect.isawaitable(value) else value


class WebBridge:
    """Mount once, then start/stop each package from the plugin lifecycle manager.

    managed_web_servers maps package names to {enabled, class_entry, host, port}.
    The loader owns Context registrations. Routes look them up live on each call.
    """

    def __init__(self, context, managed_web_servers=None):
        self.context = context
        self.managed_web_servers = managed_web_servers or {}
        self._roots: dict[str, Path] = {}
        self._indexes: dict[str, Path | None] = {}
        self._servers = {}
        self._quart: dict[str, Quart] = {}

    def mount(self, app: web.Application) -> None:
        prefix = '/plug/{id}'
        app.router.add_get(prefix + '/page', self.handle_page)
        app.router.add_get(prefix + '/page/', self.handle_page)
        app.router.add_get(prefix + '/assets/{path:.*}', self.handle_asset)
        app.router.add_get(prefix + '/page/{route:.+}/assets/{path:.*}', self.handle_asset)
        worker = r'/{worker:[^/]+\.m?js}'
        app.router.add_get(prefix + '/page' + worker, self.handle_asset)
        app.router.add_get(prefix + '/page/{route:.+}' + worker, self.handle_asset)
        app.router.add_get(prefix + '/page/{route:.+}', self.handle_page)
        app.router.add_route('*', prefix + '/api/{endpoint:.*}', self.handle_api)
        # Workers and their importScripts() dependencies can resolve beside /page.
        app.router.add_get(prefix + worker, self.handle_asset)

    def _make_server(self, package, instance, spec, factory):
        kwargs = {'host': spec.get('host', '127.0.0.1')}
        if 'port' in spec:
            kwargs['port'] = int(spec['port'])
        if 'data_dir' in inspect.signature(factory).parameters:
            kwargs['data_dir'] = str(Path(self.context.data_dir) / 'plugin_data' / package)
        return factory(instance, **kwargs)

    async def start(self, package: str, root: Path, instance) -> None:
        if not package.isidentifier():
            raise ValueError('Invalid plugin package')
        if package in self._roots:
            return
        root = root.resolve(strict=True)
        index = await asyncio.to_thread(_discover, root)
        spec = self.managed_web_servers.get(package)
        if spec and spec.get('enabled', True):
            token = current_package.set(package)
            try:
                # A plugin may already own an instance started by initialize().
                module, _, name = spec['class_entry'].partition(':')
                if module.split('.')[0] != package or not name.isidentifier():
                    raise ValueError('Invalid managed server class')
                factory = getattr(import_module(module), name)
                if not any(isinstance(obj, factory) for obj in vars(instance).values()):
                    server = self._make_server(package, instance, spec, factory)
                    try:
                        await _result(server.start())
                    except BaseException:
                        await _result(server.stop())
                        raise
                    self._servers[package] = server
            finally:
                current_package.reset(token)
        self._indexes[package] = index
        self._roots[package] = root

    async def stop(self, package: str) -> None:
        self._roots.pop(package, None)
        self._indexes.pop(package, None)
        self._quart.pop(package, None)
        server = self._servers.pop(package, None)
        if server is not None:
            token = current_package.set(package)
            try:
                await _result(server.stop())
            finally:
                current_package.reset(token)

    def _entry(self, package, route='') -> Path:
        root = self._roots.get(package)
        if root is None or (route and not _safe_relative(route)):
            raise web.HTTPNotFound()
        for page in self.context.registered_web_pages:
            if page['owner'] != package or (route and page['route'].strip('/') != route):
                continue
            entry = _registered(root, page)
            if entry:
                return entry
        default = self._indexes[package]
        if not route and default and _inside(root, default) == default and default.is_file():
            return default
        raise web.HTTPNotFound()

    async def handle_page(self, request: web.Request) -> web.StreamResponse:
        package = request.match_info['id']
        route = request.match_info.get('route', '').rstrip('/')
        entry = self._entry(package, route)
        html = await asyncio.to_thread(entry.read_text, encoding='utf-8-sig')
        prefix = '/plug/' + quote(package)
        if route:
            prefix += '/page/' + quote(route)
        # Install the SDK before even a synchronous script in the head executes.
        bridge = f'<base href="{prefix}/assets/">' + _SDK.replace('__PACKAGE__', json.dumps(package))
        head = re.search(r'<head\b[^>]*>', html, re.IGNORECASE)
        offset = head.end() if head else 0
        return web.Response(text=html[:offset] + bridge + html[offset:], content_type='text/html')

    async def handle_asset(self, request: web.Request) -> web.FileResponse:
        info = request.match_info
        package = info['id']
        route = info.get('route', '')
        path = info['path'] if 'path' in info else info['worker']
        if not _safe_relative(path):
            raise web.HTTPNotFound()
        base = self._entry(package, route).parent
        # A registered HTML file at the package root must not publish its sources.
        if base == self._roots[package]:
            raise web.HTTPNotFound()
        target = _inside(base, base / path)
        if not target or not target.is_file():
            raise web.HTTPNotFound()
        headers = {'Cache-Control': 'no-cache'}
        if target.suffix.lower() in ('.js', '.mjs'):
            headers['Content-Type'] = 'application/javascript; charset=utf-8'
        return web.FileResponse(target, headers=headers)

    def _api(self, package, endpoint, method):
        if package not in self._roots or not _safe_relative(endpoint):
            raise web.HTTPNotFound()
        allowed = set()
        for api in self.context.registered_web_apis:
            if self.context.web_owners.get(id(api)) != package:
                continue
            route, handler, methods, _ = api
            path = route.strip('/')
            if endpoint not in (path, path.removeprefix(package + '/')):
                continue
            if method in methods:
                return '/' + path, handler
            allowed.update(methods)
        if allowed:
            raise web.HTTPMethodNotAllowed(method, allowed)
        raise web.HTTPNotFound()

    async def handle_api(self, request: web.Request) -> web.Response:
        package = request.match_info['id']
        endpoint = request.match_info['endpoint'].rstrip('/')
        if package not in self._roots:
            raise web.HTTPNotFound()
        body = await request.read()
        path, handler = self._api(package, endpoint, request.method)
        if package not in self._quart:
            self._quart[package] = Quart(__name__, static_folder=None)
        app = self._quart[package]
        query = request.rel_url.raw_query_string
        if query:
            path += '?' + query
        token = current_package.set(package)
        try:
            async with app.test_request_context(path, method=request.method, data=body,
                                                headers=dict(request.headers), scheme=request.scheme):
                try:
                    result = await _result(handler())
                except HTTPException as error:
                    result = error
                response = await app.make_response(result)
                data = await _result(response.get_data())
                headers = [(k, v) for k, v in response.headers
                           if k.lower() not in ('content-length', 'transfer-encoding', 'connection')]
                return web.Response(body=data, status=response.status_code, headers=headers)
        except Exception:
            logger.exception('Plugin API failed for %s', package)
            return web.json_response({'ok': False, 'error': 'plugin_api_failed'}, status=500)
        finally:
            current_package.reset(token)
