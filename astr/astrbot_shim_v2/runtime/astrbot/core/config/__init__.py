from __future__ import annotations

import os

from astrbot.core.star.config import AstrBotConfig
from astrbot.core.utils.astrbot_path import get_astrbot_config_path, get_astrbot_data_path


def get_astrbot_config_file() -> str:
    return os.path.join(get_astrbot_data_path(), "cmd_config.json")


__all__ = ["AstrBotConfig", "get_astrbot_config_file", "get_astrbot_config_path"]
