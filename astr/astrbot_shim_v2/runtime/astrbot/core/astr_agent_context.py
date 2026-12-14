from __future__ import annotations

from typing import Any

from pydantic import Field
from pydantic.dataclasses import dataclass

from astrbot.core.agent.run_context import ContextWrapper


@dataclass
class AstrAgentContext:
    __pydantic_config__ = {"arbitrary_types_allowed": True}

    context: Any = None
    """Star Context 实例（宿主里就是那唯一一份）"""
    event: Any = None
    """触发本次工具调用的消息事件"""
    extra: dict[str, Any] = Field(default_factory=dict)


AgentContextWrapper = ContextWrapper[AstrAgentContext]

__all__ = ["AgentContextWrapper", "AstrAgentContext"]
