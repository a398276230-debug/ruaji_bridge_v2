"""Text and template rendering through an injected async backend."""
from typing import Any


class T2IRenderer:
    def __init__(self, render=None):
        self.render = render

    async def render_custom_template(self, *args: Any, **kwargs: Any) -> str:
        if self.render is not None:
            return await self.render(*args, **kwargs)
        from astrbot.core import html_renderer
        if html_renderer is self:
            raise RuntimeError('No rendering backend configured')
        return await html_renderer.render_custom_template(*args, **kwargs)

    async def render_t2i(self, text: str, **kwargs: Any) -> str:
        return await self.render_custom_template('<pre>{{ text }}</pre>', {'text': text}, **kwargs)

    text_to_image = render_t2i


HtmlRenderer = T2IRenderer
HTMLRenderer = T2IRenderer
t2i_renderer = T2IRenderer()
render_t2i = t2i_renderer.render_t2i
text_to_image = render_t2i
render_custom_template = t2i_renderer.render_custom_template
