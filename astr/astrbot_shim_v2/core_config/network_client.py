"""Explicit HTTP routing. Both connection pools ignore process/system proxies."""
from __future__ import annotations

import asyncio
import ipaddress
from contextlib import asynccontextmanager

import httpx

from .global_settings import NetworkSettings, endpoint


class NetworkError(RuntimeError):
    """Safe to report. Never carries an upstream body, URL or request headers."""


def _host(value: str) -> str:
    value = value.strip().lower().removesuffix('.')
    if value.startswith('[') and value.endswith(']'):
        value = value[1:-1]
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        return value.encode('idna').decode('ascii')


def _loopback(host: str) -> bool:
    if host == 'localhost':
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return address.is_loopback


class NetworkClient:
    def __init__(self, settings: NetworkSettings, *, transport: httpx.AsyncBaseTransport | None = None,
                 proxy_transport: httpx.AsyncBaseTransport | None = None):
        self.settings = settings
        self._direct_hosts = {_host(host) for host in settings.no_proxy_hosts}
        self._clients: dict[str, httpx.AsyncClient] = {}
        self._transports = {'direct': transport, 'proxy': proxy_transport or transport}
        self._closed = False

    def route_for(self, url: str, use_proxy: bool | None = None) -> str:
        host = _host(endpoint(url).host)
        if host in self._direct_hosts or (self.settings.loopback_direct and _loopback(host)):
            return 'direct'
        if use_proxy is False:
            return 'direct'
        if self.settings.external_proxy_url:
            return 'proxy'
        if use_proxy:
            raise NetworkError('explicit proxy requested but not configured')
        return 'direct'

    def _client(self, route: str) -> httpx.AsyncClient:
        if self._closed:
            raise NetworkError('network client closed')
        if route not in self._clients:
            transport = self._transports[route]
            proxy = self.settings.external_proxy_url if route == 'proxy' and transport is None else None
            limits = httpx.Limits(max_connections=self.settings.max_connections,
                                  max_keepalive_connections=self.settings.max_keepalive_connections)
            self._clients[route] = httpx.AsyncClient(
                trust_env=False, follow_redirects=False, limits=limits, timeout=self.settings.timeout_s,
                proxy=proxy, transport=transport,
            )
        return self._clients[route]

    @asynccontextmanager
    async def stream(self, method: str, url: str, *, use_proxy: bool | None = None,
                     max_retries: int = 0, **kwargs):
        client = self._client(self.route_for(url, use_proxy))
        for attempt in range(max_retries + 1):
            try:
                request = client.build_request(method, url, **kwargs)
                # These pools serve independent providers, including multiple keys on one origin.
                request.headers.pop('cookie', None)
                response = await client.send(request, stream=True)
            except httpx.TransportError:
                error = 'transport failure'
            except (ValueError, httpx.HTTPError, httpx.InvalidURL):
                error = 'invalid request'
                break
            else:
                if response.is_success:
                    try:
                        yield response
                        return
                    except httpx.HTTPError:
                        error = 'response interrupted'
                        break  # never replay a partially delivered stream
                    finally:
                        await response.aclose()
                await response.aclose()
                error = f'upstream HTTP {response.status_code}'
                if response.status_code not in (408, 429, 500, 502, 503, 504):
                    break
            if attempt < max_retries:
                await asyncio.sleep(min(0.1 * 2 ** attempt, 2))
        raise NetworkError(error)

    async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
        async with self.stream(method, url, **kwargs) as response:
            await response.aread()
            return response

    async def close(self):
        if not self._closed:
            self._closed = True
            await asyncio.gather(*(client.aclose() for client in self._clients.values()))

    aclose = close
