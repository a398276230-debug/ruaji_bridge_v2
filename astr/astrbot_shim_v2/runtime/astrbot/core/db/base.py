"""Small SQLite adapter with transaction-scoped file connections."""
from __future__ import annotations

import asyncio
import json
import sqlite3
from contextlib import asynccontextmanager, closing, nullcontext
from dataclasses import asdict
from pathlib import Path
from threading import RLock
from typing import Any

from .po import Persona


async def run_io(operation, *args):
    """Wait for a worker to release its resources even on caller cancellation."""
    work = asyncio.get_running_loop().run_in_executor(None, operation, *args)
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        # A running executor thread cannot be cancelled by cancelling its Future.
        try:
            await asyncio.shield(work)
        finally:
            raise


class BaseDatabase:
    def __init__(self, db_path: str | Path | None = None, *, data_dir=None):
        if db_path is None:
            if data_dir is None:
                from ..utils.astrbot_path import get_astrbot_data_path
                data_dir = get_astrbot_data_path()
            db_path = Path(data_dir) / 'astrbot.db'
        self._lock = RLock()
        self._memory = None
        if str(db_path) == ':memory:':
            self.db_path = ':memory:'
        else:
            path = Path(db_path).expanduser().resolve()
            if path.is_dir():
                path /= 'astrbot.db'
            path.parent.mkdir(parents=True, exist_ok=True)
            self.db_path = str(path)

    def _run(self, operation, *args):
        # sqlite3's transaction context only commits or rolls back. Install
        # closing before setup so a failed pragma or migration also releases it.
        with self._lock:
            if self.db_path == ':memory:':
                if self._memory is None:
                    self._memory = sqlite3.connect(':memory:', check_same_thread=False)
                resource = nullcontext(self._memory)
            else:
                resource = closing(sqlite3.connect(self.db_path, timeout=10))
            with resource as conn, conn:
                conn.row_factory = sqlite3.Row
                return operation(conn, *args)

    async def run(self, operation, *args):
        """Run a synchronous operation and return detached data after commit."""
        return await run_io(self._run, operation, *args)

    async def initialize(self):
        await self.execute('CREATE TABLE IF NOT EXISTS personas '
                           '(persona_id TEXT PRIMARY KEY, payload TEXT NOT NULL)')

    connect = initialize
    init = initialize

    async def execute(self, sql: str, params=()) -> int:
        return await self.run(lambda conn: conn.execute(sql, params).rowcount)

    async def fetch_all(self, sql: str, params=()) -> list[dict]:
        return await self.run(lambda conn: [dict(row) for row in conn.execute(sql, params)])

    async def fetch_one(self, sql: str, params=()) -> dict | None:
        def work(conn):
            row = conn.execute(sql, params).fetchone()
            return dict(row) if row is not None else None
        return await self.run(work)

    @asynccontextmanager
    async def get_session(self):
        """Offer SQLAlchemy transactions without a persistent idle pool."""
        from sqlalchemy import URL
        from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
        from sqlalchemy.pool import NullPool

        if self.db_path == ':memory:':
            raise ValueError('SQLAlchemy sessions require a database file')
        url = URL.create('sqlite+aiosqlite', database=self.db_path)
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with AsyncSession(engine, expire_on_commit=False) as session:
                yield session
        finally:
            await engine.dispose()

    async def get_persona_by_id(self, persona_id: str) -> Persona | None:
        row = await self.fetch_one('SELECT payload FROM personas WHERE persona_id=?', (persona_id,))
        return Persona(**json.loads(row['payload'])) if row else None

    async def get_all_personas(self) -> list[Persona]:
        rows = await self.fetch_all('SELECT payload FROM personas ORDER BY rowid')
        return [Persona(**json.loads(row['payload'])) for row in rows]

    async def insert_persona(self, persona: Persona) -> Persona:
        await self.execute('INSERT INTO personas VALUES (?,?)',
                           (persona.persona_id, json.dumps(asdict(persona), ensure_ascii=False)))
        return persona

    async def update_persona(self, persona_id: str, **changes: Any) -> Persona:
        persona = await self.get_persona_by_id(persona_id)
        if persona is None:
            raise ValueError(f'Unknown persona {persona_id}')
        updated = Persona(**(asdict(persona) | changes))
        await self.execute('UPDATE personas SET persona_id=?, payload=? WHERE persona_id=?',
                           (updated.persona_id, json.dumps(asdict(updated), ensure_ascii=False), persona_id))
        return updated

    async def delete_persona(self, persona_id: str):
        await self.execute('DELETE FROM personas WHERE persona_id=?', (persona_id,))

    async def close(self):
        with self._lock:
            if self._memory is not None:
                self._memory.close()
                self._memory = None

    async def __aenter__(self):
        try:
            await self.initialize()
        except BaseException:
            await self.close()
            raise
        return self

    async def __aexit__(self, *exc):
        await self.close()
