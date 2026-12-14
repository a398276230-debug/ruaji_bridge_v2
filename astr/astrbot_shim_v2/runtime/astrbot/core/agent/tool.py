from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import field
from typing import Any, Generic

from pydantic import Field
from pydantic.dataclasses import dataclass
from typing_extensions import TypeVar

from .run_context import ContextWrapper

TContext = TypeVar("TContext", default=Any)

ToolExecResult = str

ParametersType = dict[str, Any]


@dataclass
class ToolSchema:
    """工具对模型暴露的那一面。"""

    name: str = ""
    description: str = ""
    parameters: ParametersType = Field(
        default_factory=lambda: {"type": "object", "properties": {}}
    )

    def openai_schema(self) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }


@dataclass
class FunctionTool(ToolSchema, Generic[TContext]):

    handler: Callable[..., Awaitable[Any]] | None = None
    handler_module_path: str | None = None
    active: bool = True
    is_background_task: bool = False

    def __init_subclass__(cls, **kwargs):
        super().__init_subclass__(**kwargs)
        # Subclasses can add required dependencies after the inherited defaults.
        for name in cls.__dict__.get('__annotations__', {}):
            if not name.startswith('_') and not hasattr(cls, name):
                setattr(cls, name, field(kw_only=True))

    async def call(self, context: ContextWrapper[TContext], **kwargs: Any) -> ToolExecResult:
        if self.handler is None:
            raise RuntimeError(f'Tool {self.name!r} has no callable handler')
        result = self.handler(context, **kwargs)
        if hasattr(result, "__await__"):
            result = await result
        return result if isinstance(result, str) else str(result)

    # 上游别名，插件里偶有直呼
    async def run(self, context: ContextWrapper[TContext], **kwargs: Any) -> ToolExecResult:
        return await self.call(context, **kwargs)


@dataclass
class ToolSet:
    """一组工具。"""

    tools: list[FunctionTool] = Field(default_factory=list)

    def empty(self) -> bool:
        return not self.tools

    def add_tool(self, tool: FunctionTool) -> None:
        for i, existing in enumerate(self.tools):
            if existing.name != tool.name:
                continue
            if existing.active and not tool.active:
                return
            self.tools[i] = tool
            return
        self.tools.append(tool)

    def remove_tool(self, name: str) -> None:
        self.tools = [t for t in self.tools if t.name != name]

    def get_tool(self, name: str) -> FunctionTool | None:
        for tool in self.tools:
            if tool.name == name:
                return tool
        return None

    def names(self) -> list[str]:
        return [t.name for t in self.tools]

    def openai_schemas(self) -> list[dict[str, Any]]:
        return [t.openai_schema() for t in self.tools if t.active]

    def __len__(self) -> int:
        return len(self.tools)

    def __iter__(self):
        return iter(self.tools)


def build_inline_tool(
    name: str,
    description: str,
    parameters: ParametersType,
    handler: Callable[..., Awaitable[Any]],
) -> FunctionTool:
    if not name:
        raise ValueError('A tool name is required')
    return FunctionTool(
        name=name,
        description=description,
        parameters=parameters,
        handler=handler,
        handler_module_path=getattr(handler, "__module__", None),
    )


__all__ = [
    "FunctionTool",
    "ParametersType",
    "ToolExecResult",
    "ToolSchema",
    "ToolSet",
    "build_inline_tool",
]
