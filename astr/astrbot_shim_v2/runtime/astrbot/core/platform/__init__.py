from .astr_message_event import AstrMessageEvent, SendHook
from .astrbot_message import (
    AstrBotMessage, Group, MessageMember, MessageSession, Platform, PlatformMetadata,
    session_id_to_umo, umo_to_session_id,
)
from .message_type import MessageType
from .sources.aiocqhttp import (
    AiocqhttpAdapter, AiocqhttpClientProxy, AiocqhttpMessageEvent, AiocqhttpPlatformAdapter,
    build_event,
)

platform_registry = {'aiocqhttp': AiocqhttpAdapter}


def register_platform_adapter(adapter_name, desc='', default_config_tmpl=None,
                              adapter_display_name=None, **kwargs):
    def decorator(cls):
        cls.platform_metadata = PlatformMetadata(
            name=adapter_name, id=adapter_name, description=desc,
            default_config_tmpl=default_config_tmpl, adapter_display_name=adapter_display_name)
        platform_registry[adapter_name] = cls
        return cls
    return decorator


__all__ = [
    'AstrBotMessage', 'AstrMessageEvent', 'Group', 'MessageMember', 'MessageSession',
    'MessageType', 'Platform', 'PlatformMetadata', 'SendHook', 'register_platform_adapter',
    'AiocqhttpAdapter', 'AiocqhttpClientProxy', 'AiocqhttpMessageEvent', 'AiocqhttpPlatformAdapter',
    'build_event', 'session_id_to_umo', 'umo_to_session_id', 'platform_registry',
]
