"""HTTP boundary. Preserve user-defined dictionary keys (schemas, plugin IDs and tools)."""
import json
import re
from typing import NoReturn

from aiohttp import web
from pydantic.alias_generators import to_snake


class ApiError(Exception):
    def __init__(self, status, code, message):
        self.status, self.code, self.message = status, code, message


def fail(status, code, message) -> NoReturn:
    raise ApiError(status, code, message)


async def body(request):
    try:
        value = json.loads(await request.read(), parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        fail(400, 'invalid_json', '请求体需要合法 JSON')
    if not isinstance(value, dict):
        fail(400, 'invalid_body', '请求体需要 JSON 对象')
    return value


def _reject_constant(value):
    raise ValueError('invalid JSON number')


def fields(data):
    if not isinstance(data, dict):
        fail(400, 'invalid_object', '参数需要 JSON 对象')
    return {to_snake(k): v for k, v in data.items()}


def public(model, **kwargs):
    return model.model_dump(mode='json', by_alias=True, **kwargs)


def confidential(name):
    key = to_snake(str(name)).replace('-', '_')
    if key.endswith(('_env', '_masked')) or key in ('has_key', 'dedupe_key', 'plugin_key', 'key'):
        return False
    exact = {'token', 'password', 'passwd', 'secret', 'authorization', 'credential', 'credentials', 'cookie'}
    if key in exact or any(key.endswith('_' + item) for item in exact if item != 'token'):
        return True
    return bool(re.search(
        r'(^|_)(?:api_?keys?|access_token|auth_token|bearer_token|refresh_token|'
        r'csrf_token|oauth_token|session_token|id_token|bot_token|webhook_token|'
        r'private_key|secret_key)(?:$|_)', key))


def preserve(value, previous):
    """Handle partial plugin updates, including secrets within template lists."""
    if isinstance(value, list):
        old = previous if isinstance(previous, list) else []
        return [preserve(v, old[i] if i < len(old) else None) for i, v in enumerate(value)]
    if not isinstance(value, dict):
        return value
    old = previous if isinstance(previous, dict) else {}
    result = {}
    for key, item in value.items():
        if confidential(key) and item in (None, '', '__UNCHANGED__'):
            if key in old:
                result[key] = old[key]
        else:
            result[key] = preserve(item, old.get(key))
    return result


def redact(value, secrets=()):
    """Scrub both structured credentials and known echoes from upstreams/plugins."""
    def clean(text):
        for secret in secrets:
            if secret and secret in text:
                text = text.replace(secret, '***')
        return text

    def visit(obj):
        if isinstance(obj, list):
            return [visit(v) for v in obj]
        if isinstance(obj, dict):
            result = {}
            for key, item in obj.items():
                if confidential(key):
                    if isinstance(item, dict) and item.get('type') in ('string', 'text', 'list', 'object'):
                        item = {k: v for k, v in item.items() if k not in ('default', 'options', 'value')}
                    else:
                        item = '__UNCHANGED__' if item else ''
                result[clean(key)] = visit(item)
            return result
        return clean(obj) if isinstance(obj, str) else obj
    return visit(value)


def boundary(runtime):
    @web.middleware
    async def middleware(request, handler):
        try:
            response = await handler(request)
            if isinstance(response, web.Response) and response.body and response.content_type == 'application/json':
                response.text = json.dumps(redact(json.loads(response.body), runtime.secrets()),
                                           ensure_ascii=False, allow_nan=False)
            if request.path.startswith('/api/v2/admin/'):
                response.headers['Cache-Control'] = 'no-store'
            return response
        except ApiError as exc:
            status, code, message = exc.status, exc.code, exc.message
        except web.HTTPException as exc:
            status, code, message = exc.status, 'http_error', '路径、方法或请求内容不正确'
        except ValueError:
            status, code, message = 400, 'invalid_config', '参数类型、取值或配置关联无效'
        except TimeoutError:
            status, code, message = 504, 'timeout', '服务处理超时'
        except Exception as exc:
            runtime.traces.record('error', exception=type(exc).__name__)
            status, code, message = 500, 'internal_error', '服务处理失败，请检查运行状态'
        return web.json_response(dict(ok=False, error=code, message=message), status=status)
    return middleware
