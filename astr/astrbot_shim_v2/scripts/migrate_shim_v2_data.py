"""Offline migration of an old data/plugin_data tree into a new data directory.

Use a quiescent snapshot. No host configuration, environment bindings, SQLite
connections or plugins are needed. Use --include-lorebooks for an isolated
snapshot (including its WAL); default migrations leave the shared DB in place.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import stat
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

if not __package__:  # Allow direct invocation from outside the shim package.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from core_config.global_settings import GlobalSettings

GCP = 'astrbot_plugin_group_chat_plus'
SCATTERED = {'attention_data.json', 'chat_history'}
# Relative paths map to (size, SHA-256). None preserves even empty directories.
Manifest = dict[Path, tuple[int, str] | None]


class MigrationError(Exception):
    """Safe to display without disclosing input paths or configuration values."""


def _stat(path: Path) -> os.stat_result:
    info = path.lstat()
    if (stat.S_ISLNK(info.st_mode) or
            getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise MigrationError('links and reparse points are not allowed')
    return info


def _check_roots(source: Path, target: Path) -> Path:
    """Return the first missing target component for atomic publication."""
    publish = target
    if source.is_relative_to(target) or target.is_relative_to(source):
        raise MigrationError('source and target must be disjoint')
    for root in (source, target):
        for part in (*reversed(root.parents), root):
            try:
                info = _stat(part)
            except FileNotFoundError:
                if root == source:
                    raise MigrationError('source directory does not exist') from None
                if part == part.parent:
                    raise MigrationError('target filesystem unavailable') from None
                publish = part
                break
            if part == target:
                raise MigrationError('target already exists')
            if not stat.S_ISDIR(info.st_mode):
                raise MigrationError('directory expected')
    # Account for filesystem aliases, e.g. Windows short names.
    src, dst = source.resolve(), target.resolve()
    if src.is_relative_to(dst) or dst.is_relative_to(src):
        raise MigrationError('source and target must be disjoint')
    return publish


def _check_plugin_config(raw: bytes) -> None:
    # Preserve plugin mirrors byte-for-byte or fail. Inspect every object before
    # json.loads can collapse repeated keys and hide an earlier credential.
    def check(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                raise MigrationError('duplicate plugin configuration field')
            field = key.casefold().replace('_', '').replace('-', '')
            if value and (field == 'key' or field.endswith((
                    'apikey', 'apikeys', 'token', 'password', 'passwd', 'secret',
                    'authorization', 'privatekey', 'credentials'))):
                raise MigrationError('remove credentials from the offline snapshot first')
            obj[key] = value
        return obj

    try:
        config = json.loads(raw.decode('utf-8-sig'), object_pairs_hook=check)
        if not isinstance(config, dict):
            raise MigrationError('invalid plugin configuration')
    except (ValueError, RecursionError):
        raise MigrationError('invalid plugin configuration') from None


def _manifest(root: Path, *, lorebooks=False) -> Manifest:
    try:
        root_info = _stat(root)
    except FileNotFoundError:
        raise MigrationError('plugin_data directory required') from None
    if not stat.S_ISDIR(root_info.st_mode):
        raise MigrationError('plugin_data directory required')
    result: Manifest = {}

    def visit(directory: Path) -> None:
        for path in directory.iterdir():
            if lorebooks and path.name not in ('lorebooks.db', 'lorebooks.db-wal'):
                continue
            relative = path.relative_to(root)
            info = _stat(path)
            if lorebooks and not stat.S_ISREG(info.st_mode):
                raise MigrationError('invalid lorebook database')
            if stat.S_ISDIR(info.st_mode):
                result[relative] = None
                visit(path)
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise MigrationError('only regular, unlinked files are supported')
            name = path.name.casefold()
            if (name in ('cmd_config.json', 'global_config.yaml', '.env', 'credentials.json')
                    or name.startswith('.env.') or name.endswith(('.pem', '.key'))):
                raise MigrationError('unexpected credential or host configuration file')
            if name == 'config.json' or name.endswith('_config.json'):
                raw = path.read_bytes()
                _check_plugin_config(raw)
                digest = hashlib.sha256(raw).hexdigest()
            else:
                with path.open('rb') as stream:
                    digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            result[relative] = (info.st_size, digest)

    visit(root)
    if lorebooks and (Path('lorebooks.db') not in result or (root / 'lorebooks.db-journal').exists()):
        raise MigrationError('a quiescent lorebooks.db snapshot is required')
    return result


def _empty_attention_shadow(root: Path) -> bool:
    # Legacy GCP could create a bucket for each chat without ever adding a user.
    # Never discard a nonempty bucket or prefer a malformed canonical file.
    def buckets(path):
        data = json.loads(path.read_text('utf-8-sig'))
        return isinstance(data, dict) and all(isinstance(v, dict) for v in data.values()), data

    try:
        valid, old = buckets(root / 'attention_data.json')
        canonical, _ = buckets(root / GCP / 'attention_data.json')
        return valid and not any(old.values()) and canonical
    except (ValueError, RecursionError):
        return False


def _plan(source: Manifest, root: Path) -> tuple[Manifest, dict[Path, Path], int]:
    expected: Manifest = {}
    files = {}
    relocated = 0
    if source.get(Path(GCP)) is not None:
        raise MigrationError('GCP destination is not a directory')
    for relative, signature in source.items():
        destination = relative
        if relative.parts[0] in SCATTERED:
            if len(relative.parts) == 1 and (relative.name == 'chat_history') != (signature is None):
                raise MigrationError('invalid scattered GCP data type')
            destination = GCP / relative
            if (relative == Path('attention_data.json') and source.get(destination) is not None
                    and signature != source[destination] and _empty_attention_shadow(root)):
                continue
            expected.setdefault(Path(GCP), None)
            relocated += int(signature is not None)
        if expected.setdefault(destination, signature) != signature:
            raise MigrationError('conflicting GCP data')
        if signature is not None:
            files[destination] = relative
    return expected, files, relocated


def migrate(source_data: str | Path, target_data: str | Path, *, dry_run: bool = False,
            include_lorebooks: bool = False) -> dict:
    """Check both data roots, then optionally publish a verified fresh directory."""
    source = Path(os.path.abspath(source_data))
    target = Path(os.path.abspath(target_data))
    publish = _check_roots(source, target)
    plugins = source / 'plugin_data'
    original = _manifest(plugins)
    expected, files, relocated = _plan(original, plugins)
    shared = _manifest(source, lorebooks=True) if include_lorebooks else {}
    settings = GlobalSettings()
    settings.paths.data_dir = target
    projection = json.dumps(settings.project(), ensure_ascii=False, indent=2).encode('utf-8')
    report = {
        'ok': True, 'dry_run': dry_run, 'files': len(files) + len(shared),
        'bytes': sum(entry[0] for tree in (expected, shared) for entry in tree.values() if entry is not None),
        'gcp_relocated': relocated, 'verified': False,
    }
    if dry_run:
        return report

    # Publish the entire missing subtree in one rename, including new parents.
    with TemporaryDirectory(prefix='.shim-migration-', dir=publish.parent) as temp:
        stage = Path(temp) / 'staged'
        data = stage / target.relative_to(publish)
        output = data / 'plugin_data'
        output.mkdir(parents=True)
        for relative, signature in expected.items():
            if signature is None:
                (output / relative).mkdir(parents=True, exist_ok=True)
        for destination, relative in files.items():
            shutil.copyfile(plugins / relative, output / destination)
        for relative in shared:
            shutil.copyfile(source / relative, data / relative)
        if shared and _manifest(data, lorebooks=True) != shared:
            raise MigrationError('copy verification failed')
        config = data / 'cmd_config.json'
        config.write_bytes(projection)
        if config.read_bytes() != projection or _manifest(output) != expected:
            raise MigrationError('copy verification failed')
        if _manifest(plugins) != original or (shared and _manifest(source, lorebooks=True) != shared):
            raise MigrationError('source changed during migration')
        if _check_roots(source, target) != publish:
            raise MigrationError('destination changed during migration')
        stage.rename(publish)
    report['verified'] = True
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-data', '--source', required=True, help='offline source data directory')
    parser.add_argument('--target-data', '--target', required=True, help='new data directory (must not exist)')
    parser.add_argument('--dry-run', action='store_true', help='hash and check the plan without writing')
    parser.add_argument('--include-lorebooks', action='store_true', help='also snapshot lorebooks.db and its WAL')
    args = parser.parse_args(argv)
    try:
        report = migrate(args.source_data, args.target_data, dry_run=args.dry_run,
                         include_lorebooks=args.include_lorebooks)
    except (MigrationError, OSError) as exc:
        message = str(exc) if isinstance(exc, MigrationError) else 'filesystem operation failed'
        print(json.dumps({'ok': False, 'error': message}), file=sys.stderr)
        return 1
    print(json.dumps(report))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
