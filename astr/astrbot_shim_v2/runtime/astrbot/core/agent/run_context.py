from __future__ import annotations

from typing import Any, Generic

from pydantic import Field
from pydantic.dataclasses import dataclass
from typing_extensions import TypeVar  # PEP 696 的 default= 在 3.13 前只有它有

TContext = TypeVar("TContext", default=Any)


@dataclass
class ContextWrapper(Generic[TContext]):
    __pydantic_config__ = {"arbitrary_types_allowed": True}

    context: TContext
    messages: list[Any] = Field(default_factory=list)
    tool_call_timeout: int = 120


NoContext = ContextWrapper[None]

__all__ = ["ContextWrapper", "NoContext", "TContext"]
