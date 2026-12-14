from __future__ import annotations

from typing import Any

from astrbot.core.message import At, MessageChain, inbound_components
from astrbot.core.message.segments import as_mapping
from astrbot.core.platform.astrbot_message import (
    AstrBotMessage, MessageMember, MessageSession, Platform, PlatformMetadata,
)
from astrbot.core.platform.message_type import MessageType
from .aiocqhttp_client_proxy import AiocqhttpClientProxy
from .aiocqhttp_message_event import AiocqhttpMessageEvent


def build_event(message: Any, self_id: str = '', send_hook=None, *, bot=None,
                action_callback=None, allowed_bot_actions=(), shadow_mode=True,
                platform_meta=None, operation_hook=None) -> AiocqhttpMessageEvent:
    data = as_mapping(message)
    raw = as_mapping(data.get('raw'))
    data = {**raw, **data}

    def get(key, default=None):
        first, *rest = key.split('_')
        camel = first + ''.join(word.title() for word in rest)
        return data.get(key, data.get(camel, default))

    flags = as_mapping(get('flags'))
    sender = as_mapping(get('sender'))
    user = str(get('user_id') or sender.get('user_id') or '')
    group = str(get('group_id') or '')
    source = str(get('unified_msg_origin') or get('session_id') or '')
    if ':' in source:
        session = MessageSession.from_str(source)
        session.to_session_id()  # Reject an incompatible platform or message type.
    else:
        kind = get('message_type', get('type'))
        private = get('is_private', not group and kind not in ('group', 'GroupMessage'))
        if kind in ('private', 'FriendMessage') or private:
            session = MessageSession('aiocqhttp', MessageType.FRIEND_MESSAGE, user or source)
        else:
            session = MessageSession('aiocqhttp', MessageType.GROUP_MESSAGE, group or source)
    if session.message_type == MessageType.FRIEND_MESSAGE:
        user = user or session.session_id
    msg = AstrBotMessage()
    msg.type = session.message_type
    msg.self_id = str(get('self_id') or self_id or '')
    msg.session_id = session.session_id
    msg.message_id = str(get('message_id') or '')
    msg.timestamp = int(get('timestamp') or get('time') or msg.timestamp)
    msg.raw_message = get('raw') or data
    name = get('user_name') or sender.get('displayName') or sender.get('card') or sender.get('nickname')
    msg.sender = MessageMember(user, name or user)
    targets = list(get('at_targets') or ())
    at_bot = bool(get('at_bot') or flags.get('isAtBot') or flags.get('is_at_bot'))
    if at_bot and msg.self_id:
        targets.insert(0, msg.self_id)
    msg.message = inbound_components(
        segments=get('segments') or get('message') or (), media=get('media'),
        reply_to=get('reply_to'), at_targets=targets, text=get('text') or get('content'))
    msg.message_str = get('text') or MessageChain(msg.message).get_plain_text()
    event = AiocqhttpMessageEvent(msg.message_str, msg, platform_meta or PlatformMetadata(),
                                  session.session_id, send_hook=send_hook, bot=bot,
                                  action_callback=action_callback, operation_hook=operation_hook,
                                  allowed_bot_actions=allowed_bot_actions, shadow_mode=shadow_mode)
    if get('role', flags.get('role')) in ('admin', 'owner') or flags.get('isAdmin') or flags.get('isOwner'):
        event.role = 'admin'
    event.is_at_or_wake_command = at_bot or bool(msg.self_id and any(
        isinstance(p, At) and p.qq == msg.self_id for p in msg.message))
    event.is_wake = event.is_at_or_wake_command or bool(flags.get('isNameCall'))
    return event


class AiocqhttpAdapter(Platform):
    def __init__(self, platform_config=None, platform_settings=None, event_queue=None, *,
                 bot=None, action_callback=None, allowed_bot_actions=(), shadow_mode=True,
                 send_callback=None):
        self.config = platform_config or {}
        self.settings = platform_settings or {}
        super().__init__(PlatformMetadata(id=self.config.get('id') or 'aiocqhttp'),
                         send_callback, event_queue)
        self.bot = bot if bot is not None else AiocqhttpClientProxy(
            action_callback, allowed_bot_actions=allowed_bot_actions, shadow_mode=shadow_mode)

    def get_client(self):
        return self.bot

    def build_event(self, message, self_id='', send_hook=None):
        return build_event(message, self_id or self.config.get('self_id'), send_hook,
                           platform_meta=self.metadata, bot=self.bot)


AiocqhttpPlatformAdapter = AiocqhttpAdapter
__all__ = ['AiocqhttpAdapter', 'AiocqhttpPlatformAdapter', 'AiocqhttpClientProxy', 'build_event']
