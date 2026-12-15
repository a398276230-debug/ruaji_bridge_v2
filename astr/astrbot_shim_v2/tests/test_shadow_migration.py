import pytest

from scripts.migrate_shim_v2_data import GCP, MigrationError, migrate


@pytest.mark.parametrize('old_first', [True, False])
def test_shadow_snapshot(tmp_path, old_first):
    source, target = tmp_path / 'src', tmp_path / 'dst'
    plugins = source / 'plugin_data'
    plugins.mkdir(parents=True)
    old = plugins / 'attention_data.json'
    if old_first:
        old.write_text('{"room":{}}')
    (plugins / GCP).mkdir()
    current = plugins / GCP / old.name
    current.write_text('{"room":{"user":1}}')
    old.write_text('{"room":{}}')
    for name in ('lorebooks.db', 'lorebooks.db-wal', 'plugin_data/memory/livingmemory.db'):
        (source / name).parent.mkdir(exist_ok=True)
        (source / name).write_bytes(name.encode())
    assert migrate(source, target, include_lorebooks=True)['verified']
    for path in source.rglob('*'):
        if path.is_file() and path != old:
            assert (target / path.relative_to(source)).read_bytes() == path.read_bytes()
    assert not (target / old.relative_to(source)).exists()
    assert old.read_text() == '{"room":{}}'
    for raw in ('{"room":{"other":1}}', '{"room":0}', 'invalid'):
        old.write_text(raw)
        with pytest.raises(MigrationError, match='conflicting'):
            migrate(source, tmp_path / 'other', dry_run=True)
