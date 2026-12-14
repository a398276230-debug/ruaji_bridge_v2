"""Process-wide SDK services. Bind storage once when constructing the host context."""
import json
import logging
from copy import deepcopy
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import RLock

logger = logging.getLogger('astrbot')
astrbot_config = {}


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2)
    with NamedTemporaryFile('w', encoding='utf-8', dir=path.parent, delete=False) as out:
        tmp = Path(out.name)
        try:
            out.write(text)
            out.close()
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)


class SharedPreferences:
    def __init__(self, path=None):
        self.lock = RLock()
        self.bind(path)

    def bind(self, path):
        with self.lock:
            self.path = Path(path) if path else None
            self.values = (json.loads(self.path.read_text('utf-8'))
                           if self.path and self.path.exists() else {})

    @staticmethod
    def namespace(scope, scope_id):
        return json.dumps([scope or 'global', scope_id], ensure_ascii=False)

    def get(self, key, default=None, scope='global', scope_id=None):
        with self.lock:
            bucket = self.values.get(self.namespace(scope, scope_id), {})
            return deepcopy(bucket[key]) if key in bucket else default

    async def get_async(self, key, default=None, scope='global', scope_id=None):
        return self.get(key, default, scope, scope_id)

    def put(self, key, value, scope='global', scope_id=None):
        with self.lock:
            self.values.setdefault(self.namespace(scope, scope_id), {})[key] = deepcopy(value)
            if self.path:
                atomic_json(self.path, self.values)

    set = put

    def remove(self, key, scope='global', scope_id=None):
        with self.lock:
            self.values.get(self.namespace(scope, scope_id), {}).pop(key, None)
            if self.path:
                atomic_json(self.path, self.values)

    def keys(self, scope='global', scope_id=None):
        with self.lock:
            return list(self.values.get(self.namespace(scope, scope_id), {}))


sp = SharedPreferences()


from .utils.t2i_renderer import t2i_renderer as html_renderer

# Optional service supplied by the storage backend.
file_token_service = None
