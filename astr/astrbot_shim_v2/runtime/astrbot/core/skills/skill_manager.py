"""Read skill manifests from workspace and package directories."""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

from astrbot.core import logger, sp
from astrbot.core.utils.astrbot_path import get_astrbot_data_path


@dataclass
class SkillInfo:
    name: str
    description: str = ''
    path: str = ''
    source_type: str = 'workspace'
    active: bool = True
    metadata: dict[str, Any] = field(default_factory=dict)


def build_skills_prompt(skills: list[SkillInfo]) -> str:
    lines = [f'- **{s.name}**: {s.description}\n  File: `{s.path}`' for s in skills if s.active]
    return '# Available Skills\n\n' + '\n'.join(lines) + '\n' if lines else ''


def _manifest(path: Path) -> dict:
    with path.open(encoding='utf-8-sig') as stream:
        text = stream.read(32768)
    meta = {}
    if text.startswith('---\n'):
        header, end, body = text[4:].partition('\n---')
        if end:
            meta = yaml.safe_load(header) or {}
            if not isinstance(meta, dict):
                raise ValueError('Expected a mapping in skill header')
            text = body
    if not meta.get('description'):
        meta['description'] = next((line.strip()[:200] for line in text.splitlines()
                                    if line.strip() and not line.startswith('#')), '')
    return meta


class SkillManager:
    def __init__(self, skills_root=None, plugins_root=None):
        self.skills_root = Path(skills_root) if skills_root else Path(get_astrbot_data_path()) / 'skills'
        self.plugins_root = Path(plugins_root) if plugins_root else None
        self._scope = str(self.skills_root.resolve())

    def list_skills(self, *args, active_only=False, include_plugins=True, **kwargs) -> list[SkillInfo]:
        sources = [('workspace', self.skills_root.glob('*/SKILL.md'))]
        if include_plugins and self.plugins_root:
            sources.append(('plugin', self.plugins_root.glob('*/skills/*/SKILL.md')))
        skills = {}
        for source, paths in sources:
            for path in sorted(paths):
                try:
                    meta = _manifest(path)
                except (OSError, UnicodeError, ValueError, yaml.YAMLError) as exc:
                    logger.warning('Cannot read %s (%s)', path, type(exc).__name__)
                    continue
                name = str(meta.get('name') or path.parent.name)
                active = sp.get(name, meta.get('active', True), scope='skills', scope_id=self._scope)
                skills.setdefault(name, SkillInfo(name, str(meta['description']), str(path),
                                                   source, bool(active), meta))
        return [skill for skill in skills.values() if skill.active or not active_only]

    def list_workspace_skills(self, *args, **kwargs):
        return self.list_skills(*args, **kwargs, include_plugins=False)

    def is_plugin_skill(self, name: str) -> bool:
        return any(s.name == name and s.source_type == 'plugin' for s in self.list_skills())

    def is_sandbox_only_skill(self, name: str) -> bool:
        return any(s.name == name and s.metadata.get('sandbox_only') for s in self.list_skills())

    def set_skill_active(self, name: str, active: bool) -> None:
        sp.put(name, bool(active), scope='skills', scope_id=self._scope)

    build_skills_prompt = staticmethod(build_skills_prompt)


__all__ = ['SkillInfo', 'SkillManager', 'build_skills_prompt']
