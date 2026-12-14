from astrbot.core.platform.astr_message_event import AstrMessageEvent
from astrbot.core.platform.astrbot_message import Group
from .aiocqhttp_client_proxy import AiocqhttpClientProxy


class AiocqhttpMessageEvent(AstrMessageEvent):
    def __init__(self, *args, bot=None, action_callback=None, allowed_bot_actions=(),
                 shadow_mode=True, **kwargs):
        super().__init__(*args, **kwargs)
        self.bot = bot if bot is not None else AiocqhttpClientProxy(
            action_callback, allowed_bot_actions=allowed_bot_actions, shadow_mode=shadow_mode)

    async def get_group(self, group_id=None, **kwargs):
        gid = str(group_id or self.get_group_id())
        if not gid:
            return None
        group = self.message_obj.group
        if group and str(group.group_id) == gid and not kwargs.get('no_cache'):
            return group
        info = await self.bot.call_action('get_group_info', group_id=gid, **kwargs)
        if not info:
            return None
        info = info.get('data', info)
        group = Group(gid, group_name=info.get('group_name'), group_owner=info.get('owner_id'))
        if self.get_group_id() == gid:
            self.message_obj.group = group
        return group

    async def react(self, emoji):
        return await self.bot.call_action('set_msg_emoji_like', message_id=self.get_message_id(),
                                          emoji_id=emoji, set=True)


__all__ = ['AiocqhttpMessageEvent', 'AiocqhttpClientProxy']
