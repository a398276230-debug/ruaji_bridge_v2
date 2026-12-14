"""SDK records, independent of an ORM."""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from datetime import datetime
from typing import Any, TypedDict


class Personality(TypedDict, total=False):
    name: str
    prompt: str
    begin_dialogs: list[str]
    mood_imitation_dialogs: list[str]
    tools: list[str] | None
    skills: list[str] | None
    custom_error_message: str | None


@dataclass
class Persona:
    persona_id: str = 'default'
    system_prompt: str = ''
    begin_dialogs: list[str] = field(default_factory=list)
    tools: list[str] | None = None
    skills: list[str] | None = None
    mood_imitation_dialogs: list[str] = field(default_factory=list)
    custom_error_message: str | None = None

    @property
    def prompt(self) -> str:
        return self.system_prompt

    @property
    def name(self) -> str:
        return self.persona_id

    def to_v3(self) -> Personality:
        fields = asdict(self)
        fields['name'] = fields.pop('persona_id')
        fields['prompt'] = fields.pop('system_prompt')
        return Personality(**fields)


@dataclass
class PlatformMessageHistory:
    id: int | None = None
    platform_id: str = ''
    user_id: str = ''
    sender_id: str | None = None
    sender_name: str | None = None
    content: Any = field(default_factory=dict)
    created_at: datetime | None = None
    updated_at: datetime | None = None
    message_id: str = ''


@dataclass
class Conversation:
    cid: str = ''
    user_id: str = ''
    history: str = '[]'
    title: str | None = None
    persona_id: str | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None
    platform_id: str = ''

    @property
    def conversation_id(self) -> str:
        return self.cid

    @property
    def content(self) -> list:
        return json.loads(self.history)

    @content.setter
    def content(self, value: list) -> None:
        self.history = json.dumps(value, ensure_ascii=False)
