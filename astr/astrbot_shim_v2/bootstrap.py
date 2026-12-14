"""Load the local SDK before importing plugins. No listeners or providers start on import."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def bootstrap():
    runtime = ROOT / 'runtime'
    existing = sys.modules.get('astrbot')
    if existing and Path(existing.__file__).resolve().parent != runtime / 'astrbot':
        raise RuntimeError('Another AstrBot runtime is already loaded')
    for path in (ROOT.parent, ROOT, runtime):
        if str(path) in sys.path:
            sys.path.remove(str(path))
        sys.path.insert(0, str(path))
    return runtime


bootstrap()


def create_context(settings, **callbacks):
    from astrbot.api.star import Context
    from core_config.provider_pool import ProviderPool
    settings.write_projection()
    persona = settings.persona
    callbacks.setdefault('soul_path', persona.soul_md_path if persona.sync_with_soul_md else None)
    callbacks.setdefault('shadow_mode', settings.host.shadow_mode)
    callbacks.setdefault('persona_prompt', persona.fallback_system_prompt)
    callbacks.setdefault('config_view', settings.project)
    return Context(settings.project(), data_dir=settings.paths.data_dir,
                   provider_manager=ProviderPool(settings), **callbacks)
