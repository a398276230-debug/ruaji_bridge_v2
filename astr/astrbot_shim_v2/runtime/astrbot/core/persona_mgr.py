"""Persistent personas with v3 dictionaries and v4 records."""
from __future__ import annotations

import json
from copy import deepcopy
from dataclasses import asdict, replace
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any

from . import atomic_json
from .db.po import Persona, Personality

_OPEN = '<Self-awareness>'
_CLOSE = '</Self-awareness>'


def _section(text: str) -> tuple[int, int] | None:
    if _OPEN not in text and _CLOSE not in text:
        return None
    if text.count(_OPEN) != 1 or text.count(_CLOSE) != 1:
        raise ValueError('Expected exactly one complete Self-awareness section')
    start, end = text.index(_OPEN) + len(_OPEN), text.index(_CLOSE)
    if start > end:
        raise ValueError('Invalid Self-awareness section')
    return start, end


class PersonaManager:
    def __init__(self, data_dir: str | Path, soul_path: str | Path | None = None, *,
                 default_persona_id: str | None = None, system_prompt: str = '',
                 persona_id: str | None = None):
        self.store_path = Path(data_dir).resolve() / 'persona' / 'personas.json'
        self.soul_path = Path(soul_path).expanduser().resolve() if soul_path else None
        if self.soul_path == self.store_path:
            raise ValueError('Persona and Markdown files must be distinct')
        payload = json.loads(self.store_path.read_text('utf-8')) if self.store_path.exists() else {}
        self.default_persona_id = default_persona_id or persona_id or payload.get('default') or 'default'
        self.personas = [Persona(**entry) for entry in payload.get('personas', [])]
        if not any(p.persona_id == self.default_persona_id for p in self.personas):
            self.personas.append(Persona(self.default_persona_id, system_prompt))
        self._resync()
        if not self._refresh() and payload != self._payload(self.personas):
            atomic_json(self.store_path, self._payload(self.personas))

    @property
    def db(self):
        # Older clients look up records through manager.db.get_persona_by_id().
        return self

    def _payload(self, personas):
        return {'default': self.default_persona_id, 'personas': [asdict(p) for p in personas]}

    def _resync(self):
        self.personas_v3 = [p.to_v3() for p in self.personas]
        index = next(i for i, p in enumerate(self.personas) if p.persona_id == self.default_persona_id)
        self.selected_default_persona = self.personas[index]
        self.selected_default_persona_v3 = self.personas_v3[index]

    def _save(self, personas: list[Persona]):
        atomic_json(self.store_path, self._payload(personas))
        self.personas = personas
        self._resync()

    def _refresh(self) -> bool:
        if not self.soul_path or not self.soul_path.exists():
            return False
        text = self.soul_path.read_text('utf-8')
        span = _section(text)
        if not span:
            return False
        prompt = text[slice(*span)].strip()
        if prompt == self.selected_default_persona.system_prompt:
            return False
        self._save([replace(p, system_prompt=prompt) if p.persona_id == self.default_persona_id
                    else p for p in self.personas])
        return True

    def _write_soul(self, prompt: str):
        path = self.soul_path
        if not path:
            return
        if _OPEN in prompt or _CLOSE in prompt:
            raise ValueError('Prompt cannot contain section delimiters')
        # Preserve unrelated bytes, including the BOM, line endings and trailing spaces.
        text = path.read_bytes().decode('utf-8') if path.exists() else ''
        span = _section(text)
        newline = '\r\n' if '\r\n' in text else '\n'
        body = prompt.strip().replace('\r\n', '\n').replace('\n', newline)
        if span:
            start, end = span
            old = text[start:end]
            left = old[:len(old) - len(old.lstrip())]
            right = old[len(old.rstrip()):] if old.strip() else ''
            updated = text[:start] + left + body + right + text[end:]
        else:
            separator = '' if not text or text.endswith('\n') else newline
            updated = f'{text}{separator}{_OPEN}{newline}{body}{newline}{_CLOSE}{newline}'
        if updated == text:
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = NamedTemporaryFile(dir=path.parent, delete=False)
        try:
            with tmp:
                tmp.write(updated.encode('utf-8'))
            Path(tmp.name).replace(path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)

    async def initialize(self):
        self._refresh()

    async def sync_from_soul(self) -> bool:
        return self._refresh()

    async def sync_to_soul(self):
        self._write_soul(self.selected_default_persona.system_prompt)

    async def get_all_personas(self) -> list[Persona]:
        self._refresh()
        return deepcopy(self.personas)

    async def get_persona(self, persona_id: str) -> Persona | None:
        self._refresh()
        return next((deepcopy(p) for p in self.personas if p.persona_id == persona_id), None)

    get_persona_by_id = get_persona

    async def get_default_persona(self, umo=None, **kwargs) -> Persona:
        self._refresh()
        return deepcopy(self.selected_default_persona)

    def get_persona_v3_by_id(self, persona_id: str | None) -> Personality | None:
        self._refresh()
        if persona_id is None:
            return deepcopy(self.selected_default_persona_v3)
        return next((deepcopy(p) for p in self.personas_v3 if p['name'] == persona_id), None)

    def get_personas_by_key(self, key: str) -> Personality:
        return self.get_persona_v3_by_id(key) or deepcopy(self.selected_default_persona_v3)

    async def get_default_persona_v3(self, umo=None, **kwargs) -> Personality:
        return self.get_persona_v3_by_id(None)

    async def resolve_selected_persona(self, umo=None, conversation_persona_id=None,
                                       platform_name=None, **kwargs):
        selected = self.get_persona_v3_by_id(conversation_persona_id)
        default = deepcopy(self.selected_default_persona_v3)
        selected = selected or default
        return selected['name'], selected, None, default

    def get_v3_persona_data(self, *args, **kwargs) -> list[Personality]:
        self._refresh()
        return deepcopy(self.personas_v3)

    async def create_persona(self, persona_id: str, system_prompt: str = '', begin_dialogs=None,
                             tools=None, skills=None, **kwargs: Any) -> Persona:
        if not persona_id or await self.get_persona(persona_id) is not None:
            raise ValueError(f'Invalid or duplicate persona {persona_id}')
        record = Persona(persona_id, system_prompt, list(begin_dialogs or []), tools, skills,
                         list(kwargs.get('mood_imitation_dialogs') or []), kwargs.get('custom_error_message'))
        self._save([*self.personas, deepcopy(record)])
        return record

    async def update_persona(self, persona_id: str, system_prompt: str | None = None,
                             begin_dialogs=None, tools=None, skills=None, **kwargs: Any) -> Persona:
        record = await self.get_persona(persona_id)
        if record is None:
            raise ValueError(f'Unknown persona {persona_id}')
        if system_prompt is None:
            system_prompt = kwargs.get('prompt')
        if system_prompt is not None:
            record.system_prompt = system_prompt
        for field, value in [('begin_dialogs', begin_dialogs), ('tools', tools), ('skills', skills),
                             ('mood_imitation_dialogs', kwargs.get('mood_imitation_dialogs')),
                             ('custom_error_message', kwargs.get('custom_error_message'))]:
            if value is not None:
                setattr(record, field, value)
        if self.soul_path and persona_id == self.default_persona_id and system_prompt is not None:
            record.system_prompt = system_prompt.strip().replace('\r\n', '\n')
            self._write_soul(record.system_prompt)
        self._save([deepcopy(record) if p.persona_id == persona_id else p for p in self.personas])
        return record

    async def delete_persona(self, persona_id: str):
        if persona_id == self.default_persona_id:
            raise ValueError('Cannot delete the default persona')
        self._save([p for p in self.personas if p.persona_id != persona_id])

    async def get_folder_tree(self) -> list[dict]:
        return []

    async def get_all_folders(self) -> list[Any]:
        return []
