"""Bounded session caches, optionally backed by SQLite."""
from __future__ import annotations

import asyncio
import json
from collections import OrderedDict
from copy import deepcopy
from dataclasses import asdict, replace
from datetime import datetime
from itertools import count
from pathlib import Path
from typing import Any
from uuid import uuid4

from .db import BaseDatabase, Conversation, PlatformMessageHistory


def _encode(value):
    if isinstance(value, datetime):
        return value.isoformat()
    if hasattr(value, 'model_dump'):
        return value.model_dump(mode='json')
    raise TypeError(f'Cannot store {type(value).__name__}')


def _decode(record_type, payload):
    values = json.loads(payload)
    for key in ('created_at', 'updated_at'):
        if isinstance(values.get(key), str):
            values[key] = datetime.fromisoformat(values[key])
    return record_type(**values)


def _history(value) -> str:
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, list):
        raise TypeError('Conversation history must be a list or JSON array')
    return json.dumps(value, ensure_ascii=False, default=_encode)


class _SessionCache:
    def __init__(self, data_dir, max_sessions, max_items_per_session):
        self._max_sessions = max(1, int(max_sessions))
        self._max_items_per_session = max(1, int(max_items_per_session))
        self._store = OrderedDict()
        self._lock = asyncio.Lock()
        self.db = BaseDatabase(Path(data_dir) / 'conversations.db') if data_dir is not None else None
        self._ready = False

    async def initialize(self):
        if self.db and not self._ready:
            await self.db.run(lambda conn: conn.executescript(self._schema))
            self._ready = True

    def _cache(self, key, items):
        if not items:
            self._store.pop(key, None)
            return
        self._store[key] = items[-self._max_items_per_session:]
        self._store.move_to_end(key)
        if len(self._store) > self._max_sessions:
            self._store.popitem(last=False)

    async def _load(self, key):
        if key in self._store:
            self._store.move_to_end(key)
            return self._store[key]
        if self.db:
            await self.initialize()
            items = await self._read(key)
            self._cache(key, items)
            return items
        return []

    async def close(self):
        async with self._lock:
            self._store.clear()
            if self.db:
                await self.db.close()


class ConversationManager(_SessionCache):
    """The most recently selected conversation is last within each origin."""
    _schema = '''
        CREATE TABLE IF NOT EXISTS conversations (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, origin TEXT NOT NULL,
            cid TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(origin, cid)
        );
        CREATE INDEX IF NOT EXISTS conversation_origin ON conversations(origin, seq);
    '''

    def __init__(self, data_dir=None, max_sessions=1000, max_items_per_session=100):
        super().__init__(data_dir, max_sessions, max_items_per_session)

    async def _read(self, origin):
        rows = await self.db.fetch_all(
            'SELECT payload FROM conversations WHERE origin=? ORDER BY seq DESC LIMIT ?',
            (origin, self._max_items_per_session))
        return [_decode(Conversation, row['payload']) for row in reversed(rows)]

    async def _find(self, origin, cid):
        items = await self._load(origin)
        if not cid:
            return items[-1] if items else None
        for item in items:
            if item.cid == cid:
                return item
        if self.db:
            row = await self.db.fetch_one('SELECT payload FROM conversations WHERE origin=? AND cid=?',
                                          (origin, cid))
            if row:
                return _decode(Conversation, row['payload'])
        return None

    async def _save(self, record, *, select=False):
        origin = record.user_id
        items = await self._load(origin)
        if self.db:
            payload = json.dumps(asdict(record), ensure_ascii=False, default=_encode)
            # Cancellation may arrive after commit. On failure, reload on the next read.
            self._store.pop(origin, None)
            if select:
                await self.db.execute('INSERT OR REPLACE INTO conversations(origin,cid,payload) VALUES(?,?,?)',
                                      (origin, record.cid, payload))
            else:
                await self.db.execute('UPDATE conversations SET payload=? WHERE origin=? AND cid=?',
                                      (payload, origin, record.cid))
        if select:
            items = [c for c in items if c.cid != record.cid] + [record]
        else:
            items = [record if c.cid == record.cid else c for c in items]
        self._cache(origin, items)

    async def new_conversation(self, unified_msg_origin: str, platform_id=None, title=None,
                               content=None, persona_id=None, **kwargs) -> str:
        now = datetime.now()
        history = kwargs.get('history', content)
        record = Conversation(cid=str(uuid4()), user_id=str(unified_msg_origin),
                              history=_history([] if history is None else history),
                              title=title, persona_id=persona_id, created_at=now,
                              updated_at=now, platform_id=str(platform_id or ''))
        async with self._lock:
            await self._save(record, select=True)
        return record.cid

    async def get_curr_conversation_id(self, unified_msg_origin: str) -> str | None:
        async with self._lock:
            item = await self._find(str(unified_msg_origin), None)
            return item.cid if item else None

    async def get_conversation(self, unified_msg_origin: str, conversation_id=None, **kwargs):
        async with self._lock:
            return deepcopy(await self._find(str(unified_msg_origin), conversation_id or kwargs.get('cid')))

    async def get_conversations(self, unified_msg_origin: str, page=1, page_size=None, **kwargs):
        origin = str(unified_msg_origin)
        async with self._lock:
            items = await self._load(origin)
            size = max(1, int(page_size or self._max_items_per_session))
            offset = (max(1, int(page or 1)) - 1) * size
            if self.db and offset + size > self._max_items_per_session:
                rows = await self.db.fetch_all(
                    'SELECT payload FROM conversations WHERE origin=? ORDER BY seq DESC LIMIT ? OFFSET ?',
                    (origin, size, offset))
                return [_decode(Conversation, row['payload']) for row in rows]
            return deepcopy(items[::-1][offset:offset + size])

    async def switch_conversation(self, unified_msg_origin: str, conversation_id: str):
        async with self._lock:
            item = await self._find(str(unified_msg_origin), conversation_id)
            if not item:
                raise ValueError('Unknown conversation')
            await self._save(item, select=True)

    async def update_conversation(self, unified_msg_origin: str, conversation_id: str,
                                  history=None, title=None, persona_id=None, **kwargs):
        async with self._lock:
            item = await self._find(str(unified_msg_origin), conversation_id)
            if not item:
                raise ValueError('Unknown conversation')
            updated = replace(item, updated_at=datetime.now())
            if history is None:
                history = kwargs.get('content')
            if history is not None:
                updated.history = _history(history)
            if title is not None:
                updated.title = title
            if persona_id is not None:
                updated.persona_id = persona_id
            await self._save(updated)

    async def append_conversation_history(self, unified_msg_origin, conversation_id, history):
        async with self._lock:
            item = await self._find(str(unified_msg_origin), conversation_id)
            if not item:
                raise ValueError('Unknown conversation')
            if isinstance(history, str):
                history = json.loads(history)
            extra = history if isinstance(history, list) else [history]
            await self._save(replace(item, history=_history(item.content + extra), updated_at=datetime.now()))

    update_conversation_history = update_conversation
    save_history = update_conversation

    async def delete_conversation(self, unified_msg_origin: str, conversation_id: str):
        origin = str(unified_msg_origin)
        async with self._lock:
            items = await self._load(origin)
            if self.db:
                self._store.pop(origin, None)
                await self.db.execute('DELETE FROM conversations WHERE origin=? AND cid=?',
                                      (origin, conversation_id))
            else:
                self._cache(origin, [item for item in items if item.cid != conversation_id])


class MessageHistoryManager(_SessionCache):
    """Platform-specific histories. Page one is newest, each page reads oldest first."""
    _schema = '''
        CREATE TABLE IF NOT EXISTS platform_message_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL,
            user TEXT NOT NULL, payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS history_session ON platform_message_history(platform, user, id);
    '''

    def __init__(self, data_dir=None, max_sessions=1000, max_items_per_session=200):
        super().__init__(data_dir, max_sessions, max_items_per_session)
        self._ids = count(1)

    async def _read(self, key):
        rows = await self.db.fetch_all(
            'SELECT id,payload FROM platform_message_history WHERE platform=? AND user=? '
            'ORDER BY id DESC LIMIT ?', (*key, self._max_items_per_session))
        items = []
        for row in reversed(rows):
            item = _decode(PlatformMessageHistory, row['payload'])
            item.id = row['id']
            items.append(item)
        return items

    async def insert(self, item: Any = None, *args, **kwargs):
        if args or (isinstance(item, str) and 'content' in kwargs):
            fields = ('platform_id', 'user_id', 'content', 'sender_id', 'sender_name', 'message_id')
            kwargs.update(zip(fields, (item, *args)))
            item = None
        if item is None and 'content' not in kwargs:
            return

        def field(name, default=None):
            if name in kwargs:
                return kwargs[name]
            if isinstance(item, dict):
                return item.get(name, default)
            return getattr(item, name, default)

        platform = str(field('platform_id') or '')
        user = str(field('user_id') or field('session_id') or field('chat_id') or 'default')
        key = (platform, user)
        now = datetime.now()
        record = PlatformMessageHistory(platform_id=platform, user_id=user,
                                        sender_id=str(field('sender_id') or ''),
                                        sender_name=field('sender_name'),
                                        content=deepcopy(field('content', item)),
                                        created_at=field('created_at') or now,
                                        updated_at=field('updated_at') or now,
                                        message_id=str(field('message_id') or ''))
        async with self._lock:
            items = await self._load(key)
            if self.db:
                payload = json.dumps(asdict(record), default=_encode, ensure_ascii=False)

                def write(conn):
                    cursor = conn.execute('INSERT INTO platform_message_history(platform,user,payload) '
                                          'VALUES(?,?,?)', (*key, payload))
                    conn.execute('DELETE FROM platform_message_history WHERE platform=? AND user=? '
                                 'AND id <= (SELECT id FROM platform_message_history WHERE platform=? '
                                 'AND user=? ORDER BY id DESC LIMIT 1 OFFSET ?)',
                                 (*key, *key, self._max_items_per_session))
                    return cursor.lastrowid
                self._store.pop(key, None)
                record.id = await self.db.run(write)
            else:
                record.id = next(self._ids)
            self._cache(key, [*items, record])
        return record.id

    add = record = save_history = append_conversation_history = insert

    async def get(self, platform_id='', user_id='', page=1, page_size=20, *args, **kwargs):
        user = str(user_id or kwargs.get('chat_id') or kwargs.get('session_id') or '')
        if not user:
            return []
        key = (str(platform_id or ''), user)
        size = max(1, int(page_size or 20))
        async with self._lock:
            items = await self._load(key)
            end = max(0, len(items) - (max(1, int(page or 1)) - 1) * size)
            return deepcopy(items[max(0, end - size):end])

    async def get_history(self, chat_id='', user_id='', limit=20, page=1, *args, **kwargs):
        return await self.get(user_id=chat_id or user_id, page=page, page_size=limit, **kwargs)

    async def clear(self, platform_id, user_id):
        key = (str(platform_id or ''), str(user_id))
        async with self._lock:
            self._store.pop(key, None)
            if self.db:
                await self.initialize()
                await self.db.execute('DELETE FROM platform_message_history WHERE platform=? AND user=?', key)
