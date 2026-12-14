"""Typed model messages with temporary parts and history checkpoints."""
from __future__ import annotations

from typing import Any, ClassVar, Self

from pydantic import BaseModel, ConfigDict, Field, PrivateAttr, SerializeAsAny, field_validator


class ContentPart(BaseModel):
    model_config = ConfigDict(extra='allow')
    _registry: ClassVar[dict[str, type[ContentPart]]] = {}
    type: str
    _no_save: bool = PrivateAttr(default=False)

    @classmethod
    def __pydantic_init_subclass__(cls, **kwargs):
        super().__pydantic_init_subclass__(**kwargs)
        kind = cls.model_fields['type'].default
        if isinstance(kind, str):
            ContentPart._registry[kind] = cls

    @classmethod
    def from_part(cls, part):
        if not isinstance(part, dict):
            return part
        data = dict(part)
        temp = data.pop('_no_save', False)
        result = cls._registry.get(data.get('type'), cls).model_validate(data)
        return result.mark_as_temp() if temp else result

    def mark_as_temp(self) -> Self:
        self._no_save = True
        return self

    @property
    def no_save(self) -> bool:
        return self._no_save

    def model_dump_for_context(self) -> dict[str, Any]:
        data = self.model_dump()
        if self.no_save:
            data['_no_save'] = True
        return data


class TextPart(ContentPart):
    type: str = 'text'
    text: str


class ThinkPart(ContentPart):
    type: str = 'think'
    think: str
    encrypted: str | None = None


class ImageURLPart(ContentPart):
    type: str = 'image_url'
    image_url: dict[str, Any] = Field(default_factory=dict)


class Message(BaseModel):
    model_config = ConfigDict(extra='allow')
    role: str = 'user'
    content: str | list[SerializeAsAny[ContentPart]] | None = None
    tool_calls: list[dict[str, Any]] | None = None
    tool_call_id: str | None = None

    @field_validator('content', mode='before')
    @classmethod
    def parse_parts(cls, value):
        return [ContentPart.from_part(part) for part in value] if isinstance(value, list) else value

    def text(self) -> str:
        if isinstance(self.content, str):
            return self.content
        return ''.join(part.text for part in self.content or [] if isinstance(part, TextPart))

    def model_dump_for_context(self) -> dict:
        data = self.model_dump(exclude_none=True)
        if isinstance(self.content, list):
            data['content'] = [part.model_dump_for_context() for part in self.content if not part.no_save]
        return data


def is_checkpoint_message(message: Any) -> bool:
    data = message if isinstance(message, dict) else vars(message) if hasattr(message, '__dict__') else {}
    return bool(data.get('is_checkpoint') or data.get('_is_checkpoint') or
                data.get('type') == 'checkpoint' or data.get('role') == 'checkpoint')


def bind_checkpoint_messages(messages: list[Any]) -> list[Any]:
    """Use the latest checkpoint as the start of the active context."""
    for i in range(len(messages) - 1, -1, -1):
        if is_checkpoint_message(messages[i]):
            return messages[i:]
    return list(messages)


__all__ = ['ContentPart', 'ImageURLPart', 'Message', 'TextPart', 'ThinkPart',
           'bind_checkpoint_messages', 'is_checkpoint_message']
