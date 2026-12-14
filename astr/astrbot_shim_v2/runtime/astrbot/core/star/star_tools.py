from __future__ import annotations

import inspect
from pathlib import Path
from typing import Any

from astrbot.core.utils.astrbot_path import get_astrbot_plugin_data_path


class StarTools:
    _context: Any = None

    @classmethod
    def initialize(cls, context: Any) -> None:
        cls._context = context

    @classmethod
    def get_data_dir(cls, plugin_name: str | None = None) -> Path:
        root = Path(get_astrbot_plugin_data_path())
        if plugin_name is None:
            frame = inspect.currentframe()
            try:
                while frame:
                    package = frame.f_globals.get('__name__', '').split('.')[0]
                    if package and package != 'astrbot':
                        plugin_name = package
                        break
                    frame = frame.f_back
            finally:
                del frame
        if not plugin_name or not plugin_name.isidentifier():
            raise ValueError('Expected a Python package name')
        path = root / plugin_name
        path.mkdir(parents=True, exist_ok=True)
        return path

    @classmethod
    async def send_message(cls, session: Any, message_chain: Any) -> bool:
        if cls._context is None:
            return False
        return await cls._context.send_message(session, message_chain)

    @classmethod
    async def create_message(cls, *args: Any, **kwargs: Any) -> Any:
        from astrbot.core.platform.astrbot_message import AstrBotMessage
        message = AstrBotMessage(*args)
        for key, value in kwargs.items():
            setattr(message, key, value)
        return message

    @classmethod
    async def create_event(cls, *args: Any, **kwargs: Any) -> Any:
        from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_message_event import AiocqhttpMessageEvent
        return AiocqhttpMessageEvent(*args, **kwargs)

    @classmethod
    def activate_llm_tool(cls, name: str) -> bool:
        return bool(cls._context and cls._context.activate_llm_tool(name))

    @classmethod
    async def activate_llm_tool_async(cls, name: str) -> bool:
        return cls.activate_llm_tool(name)

    @classmethod
    def deactivate_llm_tool(cls, name: str) -> bool:
        return bool(cls._context and cls._context.deactivate_llm_tool(name))

    @classmethod
    async def deactivate_llm_tool_async(cls, name: str) -> bool:
        return cls.deactivate_llm_tool(name)

    @classmethod
    def register_llm_tool(cls, name: str, func_args: Any, desc: str, func_obj: Any) -> None:
        if cls._context:
            cls._context.register_llm_tool(name, func_args, desc, func_obj)

    @classmethod
    def unregister_llm_tool(cls, name: str) -> None:
        if cls._context:
            cls._context.unregister_llm_tool(name)


__all__ = ["StarTools"]
