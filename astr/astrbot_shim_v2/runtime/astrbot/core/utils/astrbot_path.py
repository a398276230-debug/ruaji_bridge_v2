"""Data paths are bound once at startup, independently of later cwd changes."""
from pathlib import Path

_DATA = Path(__file__).resolve().parents[4] / 'data'


def configure(data_dir: str | Path) -> None:
    global _DATA
    root = Path(data_dir).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    _DATA = root


def rebind(root: str | Path) -> None:
    configure(root)


def _directory(name: str = '') -> str:
    path = _DATA / name
    path.mkdir(parents=True, exist_ok=True)
    return str(path)


def get_astrbot_root_path() -> str:
    return str(_DATA.parent)


get_astrbot_root = get_astrbot_root_path


def get_astrbot_data_path() -> str:
    return _directory()


def get_astrbot_plugin_path() -> str:
    return _directory('plugins')


def get_astrbot_plugin_data_path() -> str:
    return _directory('plugin_data')


def get_astrbot_config_path() -> str:
    return _directory('config')


def get_astrbot_temp_path() -> str:
    return _directory('temp')


def get_astrbot_persona_path() -> str:
    return _directory('persona')


def get_astrbot_skills_path() -> str:
    return _directory('skills')
