from __future__ import annotations

import inspect
import time
from collections.abc import Awaitable, Callable
from typing import Any

from astrbot.core.message.components import BaseMessageComponent, Plain
from astrbot.core.message.message_event_result import (
    MessageChain,
    MessageEventResult,
    ResultContentType,
)

from .astrbot_message import AstrBotMessage, MessageSession, PlatformMetadata
from .message_type import MessageType

SendHook = Callable[["AstrMessageEvent", MessageChain], Awaitable[Any]]


class AstrMessageEvent:
    def __init__(
        self,
        message_str: str,
        message_obj: AstrBotMessage,
        platform_meta: PlatformMetadata,
        session_id: str,
        send_hook: SendHook | None = None,
        *, operation_hook: Callable | None = None,
    ) -> None:
        self.message_str = message_str
        self.message_obj = message_obj
        self.platform_meta = platform_meta
        self.platform = platform_meta  # 上游的向后兼容别名
        self.role = "member"
        self.is_wake = False
        self.is_at_or_wake_command = False
        self.call_llm = False
        self.created_at = time.time()

        self._extras: dict[str, Any] = {}
        self._result: MessageEventResult | None = None
        self._force_stopped = False
        self._has_send_oper = False
        self._temporary_local_files: list[str] = []
        self._send_hook = send_hook
        self._operation_hook = operation_hook
        self.operations: list[tuple[str, dict]] = []
        self.result_history: list[MessageEventResult] = []
        self.plugins_name: list[str] | None = None
        #: 宿主用它做审计：本次事件里插件试图发出去的所有内容
        self.sent_chains: list[MessageChain] = []

        message_type = getattr(message_obj, "type", None)
        if not isinstance(message_type, MessageType):
            try:
                message_type = MessageType(str(message_type))
            except (ValueError, TypeError, AttributeError):
                message_type = MessageType.FRIEND_MESSAGE
        if str(session_id).startswith(('qq:', 'aiocqhttp:')):
            self.session = MessageSession.from_str(session_id)
        else:
            self.session = MessageSession(platform_meta.id, message_type, session_id)
        self._sync_session()

    def _sync_session(self) -> None:
        self.message_obj.type = self.session.message_type
        self.message_obj.session_id = self.session_id
        self.message_obj.group_id = self.session_id if self.is_group_chat() else ''

    # ---------- 身份与来源 ----------

    @property
    def unified_msg_origin(self) -> str:
        return str(self.session)

    @unified_msg_origin.setter
    def unified_msg_origin(self, value: str) -> None:
        self.session = MessageSession.from_str(value)
        self._sync_session()

    @property
    def session_id(self) -> str:
        return self.session.session_id

    @session_id.setter
    def session_id(self, value: str) -> None:
        self.session.session_id = str(value)
        self._sync_session()

    def get_message_id(self) -> str:
        return str(self.message_obj.message_id)

    def get_platform_name(self) -> str:
        return self.platform_meta.name

    def get_platform_id(self) -> str:
        return self.platform_meta.id

    def get_session_id(self) -> str:
        return self.session.session_id

    def get_message_type(self) -> MessageType:
        return self.session.message_type

    def get_group_id(self) -> str:
        return getattr(self.message_obj, "group_id", "") or ""

    def get_self_id(self) -> str:
        return str(getattr(self.message_obj, "self_id", ""))

    def get_sender_id(self) -> str:
        return str(self.message_obj.sender.user_id)

    def get_sender_name(self) -> str:
        return self.message_obj.sender.nickname or ""

    def is_private_chat(self) -> bool:
        return self.session.message_type == MessageType.FRIEND_MESSAGE

    def is_group_chat(self) -> bool:
        return self.session.message_type == MessageType.GROUP_MESSAGE

    def is_admin(self) -> bool:
        return self.role == "admin"

    def is_wake_up(self) -> bool:
        return self.is_wake

    # ---------- 消息内容 ----------

    def get_message_str(self) -> str:
        return self.message_str

    def get_plain_text(self) -> str:
        return self.message_str

    def get_messages(self) -> list[BaseMessageComponent]:
        return self.message_obj.message

    def get_message_outline(self) -> str:
        """带非文本段标记的摘要，日志与审查用。"""
        parts: list[str] = []
        for comp in self.message_obj.message or []:
            if isinstance(comp, Plain):
                parts.append(comp.text)
            else:
                parts.append(f"[{comp.type.value}]")
        return "".join(parts) or self.message_str

    # ---------- 附加数据 ----------

    def set_extra(self, key: str, value: Any) -> None:
        self._extras[key] = value

    def get_extra(self, key: str | None = None, default: Any = None) -> Any:
        if key is None:
            return self._extras
        return self._extras.get(key, default)

    def clear_extra(self) -> None:
        self._extras.clear()

    def track_temporary_local_file(self, path: str) -> None:
        self._temporary_local_files.append(str(path))

    def cleanup_temporary_local_files(self) -> None:
        self._temporary_local_files.clear()

    # ---------- 结果 ----------

    def set_result(self, result: MessageChain | str | None) -> None:
        if isinstance(result, str):
            result = self.plain_result(result)
        elif isinstance(result, MessageChain) and not isinstance(result, MessageEventResult):
            result = MessageEventResult(result.chain, result.use_t2i_, result.use_markdown_, result.type)
        self._result = result
        if result is not None:
            self.result_history.append(result)

    def get_result(self) -> MessageEventResult | None:
        return self._result

    def clear_result(self) -> None:
        self._result = None

    def make_result(self) -> MessageEventResult:
        return MessageEventResult()

    def plain_result(self, text: str) -> MessageEventResult:
        return MessageEventResult().message(text)

    def image_result(self, url_or_path: str) -> MessageEventResult:
        result = MessageEventResult()
        if str(url_or_path).startswith(("http://", "https://")):
            return result.url_image(url_or_path)
        return result.file_image(url_or_path)

    def chain_result(self, chain: list[BaseMessageComponent]) -> MessageEventResult:
        return MessageEventResult(chain=list(chain))

    def llm_result(self, text: str) -> MessageEventResult:
        return MessageEventResult().message(text).set_result_content_type(ResultContentType.LLM_RESULT)

    def stop_event(self) -> None:
        self._force_stopped = True
        if self._result is not None:
            self._result.stop_event()

    def continue_event(self) -> None:
        self._force_stopped = False
        if self._result is not None:
            self._result.continue_event()

    def is_stopped(self) -> bool:
        return self._force_stopped or (self._result is not None and self._result.is_stopped())

    def should_call_llm(self, call_llm: bool) -> None:
        self.call_llm = call_llm

    # ---------- 发送 ----------

    async def send(self, message: MessageChain | str) -> None:
        chain = message if isinstance(message, MessageChain) else MessageChain.from_segments(message)
        self._has_send_oper = True
        self.sent_chains.append(chain)
        if self._send_hook is not None:
            value = self._send_hook(self, chain)
            if inspect.isawaitable(value):
                await value

    async def send_streaming(self, generator: Any, use_fallback: bool = False) -> None:
        combined = MessageChain()
        async for piece in generator:
            if isinstance(piece, MessageChain):
                combined.chain.extend(piece.chain)
            elif isinstance(piece, BaseMessageComponent):
                combined.append(piece)
            else:
                combined.message(getattr(piece, 'completion_text', str(piece)))
        if combined:
            await self.send(combined.squash_plain())

    async def _operation(self, name: str, **data: Any):
        self.operations.append((name, data))
        if self._operation_hook is None:
            return False
        value = self._operation_hook(self, name, **data)
        return await value if inspect.isawaitable(value) else value

    async def send_typing(self):
        return await self._operation('send_typing')

    async def stop_typing(self):
        return await self._operation('stop_typing')

    async def react(self, emoji: str):
        return await self._operation('react', emoji=emoji)

    def request_llm(self, prompt='', func_tool=None, session_id=None, image_urls=None,
                    contexts=None, system_prompt='', conversation=None, **kwargs):
        from astrbot.core.provider import ProviderRequest
        self.should_call_llm(True)
        return ProviderRequest(prompt=prompt, func_tool=func_tool, session_id=session_id or self.session_id,
                               image_urls=list(image_urls or ()), contexts=list(contexts or ()),
                               system_prompt=system_prompt, conversation=conversation, **kwargs)

    async def get_group(self, group_id: str | None = None, **kwargs: Any) -> Any:
        return getattr(self.message_obj, "group", None)

    def __repr__(self) -> str:
        return f"AstrMessageEvent(umo={self.unified_msg_origin!r}, text={self.message_str[:40]!r})"


__all__ = ["AstrMessageEvent", "SendHook"]
