from astrbot.core import astrbot_config
from astrbot.core.message import At


class WakingStage:
    """Set wake markers without excluding passive listeners."""

    def __init__(self, config=None):
        self.config = astrbot_config if config is None else config

    def process(self, event) -> bool:
        def prefixes(key, default):
            value = self.config.get(key, default)
            return [value] if isinstance(value, str) else value or []

        text = event.get_message_str().lstrip()
        def match(options):
            return max((p for p in options if p and text.startswith(p)), key=len, default='')

        prefix = match(prefixes('wake_prefix', []))
        command = match(prefixes('command_prefix', ['/']))
        self_id = event.get_self_id()
        at = bool(self_id and any(isinstance(c, At) and c.qq == self_id for c in event.get_messages()))
        if command:
            event.set_extra('command_prefix', command)
        if prefix or command:
            event.set_extra('wake_prefix', prefix or command)
        if event.get_sender_id() in {str(uid) for uid in self.config.get('admins_id') or ()}:
            event.role = 'admin'
        event.is_at_or_wake_command = bool(event.is_at_or_wake_command or at or prefix or command)
        event.is_wake = event.is_wake or event.is_at_or_wake_command or event.is_private_chat()
        return event.is_wake
