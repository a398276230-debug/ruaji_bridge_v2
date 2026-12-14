"""SQLite guards confined to the configured plugin data root."""
import asyncio
import sqlite3
from contextlib import closing
from pathlib import Path


def ident(name):
    if not name.isidentifier():
        raise ValueError('Invalid SQLite identifier')
    return f'"{name}"'


class StorageGuardians:
    def __init__(self, manager, rules):
        self.root = (Path(manager.context.data_dir) / 'plugin_data').resolve()
        self.rules = rules
        manager.listeners.append(self.lifecycle)

    def path(self, spec):
        path = (self.root / spec['database']).resolve()
        if not path.is_relative_to(self.root):
            raise ValueError('Database outside plugin data')
        return path

    async def lifecycle(self, kind, payload):
        spec = self.rules.profile(payload['package']).get('storage_guardian')
        if kind == 'plugin.loaded' and spec:
            await asyncio.to_thread(self.install, spec)

    def install(self, spec):
        pin = spec.get('pin_owner_record', {})
        path = self.path(spec)
        table = ident(spec['table'])
        owner = self.rules.owner_id
        if not path.is_file():
            raise FileNotFoundError(path)
        with closing(sqlite3.connect(path.as_uri() + '?mode=rw', uri=True)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            for op in ('update', 'delete', 'insert'):
                db.execute(f'DROP TRIGGER IF EXISTS shim_pin_{op}')
            if not pin.get('enabled') or not owner:
                return
            # SQLite does not support parameters in trigger definitions.
            uid, value, relation, unique = db.execute('SELECT quote(?), quote(?), quote(?), quote(?)',
                (owner, int(pin['favour']), str(pin['relationship']), int(pin['is_unique']))).fetchone()
            assignments = f'favour={value}, relationship={relation}, is_unique={unique}'
            db.execute(f'UPDATE {table} SET {assignments} WHERE user_id={uid}')
            columns = {r[1] for r in db.execute(f'PRAGMA table_info({table})')}
            fields = dict(user_id=owner, favour=pin['favour'], relationship=pin['relationship'],
                          is_unique=pin['is_unique'], session_id=spec.get('session_id', 'global'), username='')
            values = {k: '?' for k in fields if k in columns}
            for name in ('created_at', 'updated_at', 'last_interaction'):
                if name in columns:
                    values[name] = 'CURRENT_TIMESTAMP'
            db.execute(f'INSERT INTO {table} ({",".join(values)}) SELECT {",".join(values.values())} '
                       f'WHERE NOT EXISTS (SELECT 1 FROM {table} WHERE user_id=?)',
                       [fields[k] for k in values if k in fields] + [owner])
            invalid = (f'NEW.favour IS NOT {value} OR NEW.relationship IS NOT {relation} '
                       f'OR NEW.is_unique IS NOT {unique}')
            db.execute(f'''CREATE TRIGGER shim_pin_update BEFORE UPDATE ON {table}
                WHEN (OLD.user_id={uid} AND NEW.user_id IS NOT {uid}) OR
                     (NEW.user_id={uid} AND ({invalid})) BEGIN SELECT RAISE(IGNORE); END''')
            db.execute(f'''CREATE TRIGGER shim_pin_delete BEFORE DELETE ON {table}
                WHEN OLD.user_id={uid} BEGIN SELECT RAISE(IGNORE); END''')
            db.execute(f'''CREATE TRIGGER shim_pin_insert AFTER INSERT ON {table}
                WHEN NEW.user_id={uid} AND ({invalid}) BEGIN
                UPDATE {table} SET {assignments} WHERE rowid=NEW.rowid; END''')

    def check(self, spec, event):
        if spec and self.path(spec).is_file():
            with closing(sqlite3.connect(self.path(spec).as_uri() + '?mode=ro', uri=True)) as db:
                for name in spec.get('deny_tables', []):
                    table = ident(name)
                    columns = {r[1] for r in db.execute(f'PRAGMA table_info({table})')}
                    if 'user_id' not in columns:
                        continue
                    sql = f'SELECT 1 FROM {table} WHERE user_id=?'
                    args = [event.get_sender_id()]
                    if 'session_id' in columns:
                        sql += " AND session_id IN ('global', ?, ?)"
                        args.extend([event.unified_msg_origin, event.get_session_id()])
                    if 'expires_at' in columns:
                        sql += " AND (expires_at IS NULL OR datetime(expires_at, 'auto') > CURRENT_TIMESTAMP)"
                    if db.execute(sql, args).fetchone():
                        return dict(allowed=False, reason=name)
        return dict(allowed=True, reason='allowed')
