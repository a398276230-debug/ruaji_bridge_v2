from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from astrbot.core.pipeline.context_utils import call_event_hook, call_handler


@dataclass
class PipelineContext:
    """一条消息在管线里流动时携带的东西。"""

    astrbot_config: dict[str, Any] = field(default_factory=dict)
    plugin_manager: Any = None
    call_event_hook: Any = staticmethod(call_event_hook)


__all__ = ["PipelineContext", "call_event_hook", "call_handler"]
