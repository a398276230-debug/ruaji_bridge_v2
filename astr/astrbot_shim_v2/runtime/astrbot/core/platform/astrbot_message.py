from __future__ import annotations

import time
from collections.abc import Callable
from inspect import isawaitable
from dataclasses import dataclass, field
from typing import Any

from astrbot.core.message.components import BaseMessageComponent

from .message_type import MessageType


@dataclass
class MessageMember:
    user_id: str
    nickname: str | None = None

    def __str__(self) -> str:
        return f"User ID: {self.user_id},Nickname: {self.nickname if self.nickname else 'N/A'}"


@dataclass
class Group:
    group_id: str
    group_name: str | None = None
    group_avatar: str | None = None
    group_owner: str | None = None
    group_admins: list[str] | None = None
    members: list[MessageMember] | None = None


@dataclass
class PlatformMetadata:
    name: str = "aiocqhttp"
    description: str = ""
    id: str = "aiocqhttp"
    default_config_tmpl: dict | None = None
    adapter_display_name: str | None = None


class AstrBotMessage:
    """一条平台消息。字段与上游同名同义，供插件直接读取。"""

    type: MessageType
    self_id: str
    session_id: str
    message_id: str
    group_id: str
    group: Group | None
    sender: MessageMember
    message: list[BaseMessageComponent]
    message_str: str
    raw_message: Any
    timestamp: int

    def __init__(self) -> None:
        self.timestamp = int(time.time())
        self.type = MessageType.FRIEND_MESSAGE
        self.self_id = ""
        self.session_id = ""
        self.message_id = ""
        self.group_id = ""
        self.group = None
        self.sender = MessageMember(user_id="", nickname="")
        self.message = []
        self.message_str = ""
        self.raw_message = None

    def __str__(self) -> str:
        return str(self.__dict__)


@dataclass
class MessageSession:
    """unified_msg_origin 的结构化形式：platform_name:message_type:session_id"""

    platform_name: str
    message_type: MessageType
    session_id: str

    def __post_init__(self) -> None:
        self.message_type = MessageType(self.message_type)
        self.session_id = str(self.session_id) if self.session_id is not None else ''
        if not self.platform_name or ':' in self.platform_name or not self.session_id.strip():
            raise ValueError('Missing or invalid platform/session identifier')

    def __str__(self) -> str:
        return f"{self.platform_name}:{self.message_type.value}:{self.session_id}"

    @classmethod
    def from_str(cls, origin: str) -> MessageSession:
        platform, kind, sid = str(origin).strip().split(':', 2)
        if platform == 'qq':
            types = {'group': MessageType.GROUP_MESSAGE, 'private': MessageType.FRIEND_MESSAGE}
            if kind not in types or ':' in sid:
                raise ValueError('Invalid QQ session')
            return cls('aiocqhttp', types[kind], sid)
        return cls(platform, MessageType(kind), sid)

    def to_session_id(self) -> str:
        kinds = {MessageType.GROUP_MESSAGE: 'group', MessageType.FRIEND_MESSAGE: 'private'}
        if self.platform_name != 'aiocqhttp' or self.message_type not in kinds or ':' in self.session_id:
            raise ValueError('Session is not a QQ group or private conversation')
        return f'qq:{kinds[self.message_type]}:{self.session_id}'


def session_id_to_umo(session_id: str | MessageSession) -> str:
    return str(MessageSession.from_str(str(session_id)))


def umo_to_session_id(umo: str | MessageSession) -> str:
    return MessageSession.from_str(str(umo)).to_session_id()


@dataclass
class Platform:
    metadata: PlatformMetadata = field(default_factory=PlatformMetadata)
    send_callback: Callable | None = None
    event_queue: Any = None

    def meta(self) -> PlatformMetadata:
        return self.metadata

    def commit_event(self, event: Any) -> None:
        if self.event_queue is None:
            raise RuntimeError('No event queue configured')
        self.event_queue.put_nowait(event)

    async def send_by_session(self, session: MessageSession | str, message_chain: Any) -> bool:
        if self.send_callback is None:
            return False
        result = self.send_callback(session_id_to_umo(session), message_chain)
        if isawaitable(result):
            result = await result
        return result is not False


__all__ = ['AstrBotMessage', 'Group', 'MessageMember', 'MessageSession', 'Platform',
           'PlatformMetadata', 'session_id_to_umo', 'umo_to_session_id']
