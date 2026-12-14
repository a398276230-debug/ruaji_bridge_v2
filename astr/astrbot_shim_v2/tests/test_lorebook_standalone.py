"""Offline World Info contracts. No server, sockets or production fixtures."""
import ast
import asyncio
from copy import deepcopy
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import Mock

from aiohttp import StreamReader, web
from aiohttp.test_utils import make_mocked_request
import pytest

import lorebook_service
from lorebook_service import (
    LOREBOOK_MAINTENANCE_NOTICE,
    LorebookMessage,
    LorebookService,
    LorebookStore,
    build_lorebook_tools,
    evaluate,
    resolve_maintenance_hint,
)
from lorebook_service.http_routes import create_app, mount_routes


SANDBOX = Path(__file__).resolve().parents[3] / 'roming/shim-v2-20261215/loretmp'


@pytest.fixture
def store():
    SANDBOX.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=SANDBOX) as root:
        yield LorebookStore(root)


def test_package_only_uses_stdlib_and_optional_http_dependency():
    for path in Path(lorebook_service.__file__).parent.glob('*.py'):
        source = path.read_text(encoding='utf-8')
        assert 'bridge.config.json' not in source
        allowed = sys.stdlib_module_names | ({'aiohttp'} if path.name == 'http_routes.py' else set())
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                assert all(item.name.split('.')[0] in allowed for item in node.names), path
            if isinstance(node, ast.ImportFrom):
                assert node.level == 1 or (not node.level and node.module.split('.')[0] in allowed), path


def test_native_round_trip_merge_and_failed_import_are_atomic(store):
    native = {'meta': {'future': [None, 2**55 + 1]}, 'entries': {
        '007': {'content': '旧', 'extensions': {'app': {'x': 1, 'y': [1]}}},
        '2': {'uid': 2, 'key': ['a'], 'custom': {'nested': True}},
    }}
    original = deepcopy(native)
    bid = store.import_book(native, name='原生')['id']
    assert Path(store.db_path).name == 'lorebooks.db'
    reopened = LorebookStore(Path(store.db_path).parent)
    assert reopened.export_book(bid) == original
    assert list(reopened.export_book(bid)['entries']) == ['007', '2']
    result = reopened.upsert_entry(bid, {'extensions': {'app': {'y': [2], 'z': 3}}}, uid=7)
    assert result['raw']['extensions']['app'] == {'x': 1, 'y': [2], 'z': 3}
    result['raw'].clear()
    assert store.export_book(bid)['entries']['007']['content'] == '旧'
    assert store.upsert_entry(bid, {'content': '新'})['uid'] == 8
    assert native == original
    with pytest.raises(ValueError):
        store.import_book({'entries': {'1': {}, '01': {}}})
    with pytest.raises(ValueError):
        store.upsert_entry(bid, {'uid': 7, 'probability': float('nan')})
    assert len(store.list_books()) == 1
    assert store.get_book(bid)['entry_count'] == 3


def test_recursive_activation_secondary_keys_group_and_utf8_budget():
    entries = [
        dict(uid=0, key=['CAT'], keysecondary=['blue', 'owl'], selectiveLogic=3,
             content='月', order=120, group='animal', groupOverride=True),
        dict(uid=1, key=['cat'], content='other', group='animal'),
        dict(uid=2, key=['月'], content='AB', order=101),
        dict(uid=3, key=['月'], content='C'),
        dict(uid=4, key=['月'], content='!', order=10, ignoreBudget=True),
        dict(uid=5, key=['月'], content='skip', excludeRecursion=True),
        dict(uid=6, constant=True, probability=0, content='never'),
    ]
    original = deepcopy(entries)
    result = evaluate(entries, [{'content': 'blue owl cat'}], {'budgetTokens': 5}, rng=lambda: 0)
    assert [item['uid'] for item in result['entries']] == [0, 2, 4]
    assert result['tokensEstimate'] == 6 and result['iterations'] == 2
    assert {d['entry']['uid']: d['reason'] for d in result['dropped']} == {
        1: 'group', 3: 'budget', 5: 'exclude-recursion', 6: 'probability',
    }
    assert entries == original
    assert not evaluate(entries[:1], [{'content': 'blue cat'}])['entries']
    assert not evaluate(entries, [], {'enabled': False})['entries']


def test_regex_modes_diagnostics_and_fallback():
    entries = [dict(uid=i, key=[pattern], keyRegex=True, content='hit')
               for i, pattern in enumerate([r'cat\s*\d+', '[', '(a+)+$', 'long-pattern'])]
    result = evaluate(entries, [{'content': 'CAT 42 ['}], {'maxRegexPatternLength': 10})
    assert [entry['uid'] for entry in result['entries']] == [0, 1]
    assert {item['reason'] for item in result['diagnostics']} == {
        'invalid-regex', 'unsafe-regex', 'regex-too-long',
    }
    skipped = evaluate(entries[:1], [{'content': 'cat 42'}], {'maxRegexScanMs': 0})
    assert not skipped['entries'] and skipped['diagnostics'][0]['reason'] == 'regex-scan-timeout'
    assert evaluate([{'key': ['/CAT/i']}], [{'content': 'cat'}])['entries']


def test_maintenance_prompt_is_explicit_and_instance_local(store):
    assert LorebookService(store).maintenance_hint == LOREBOOK_MAINTENANCE_NOTICE
    assert LorebookService(store, maintenance_hint=False, maintenance_prompt='ignored').maintenance_hint == ''
    assert resolve_maintenance_hint(' off ') == ''
    assert resolve_maintenance_hint(' on ', '  手工维护 ') == '手工维护'
    assert resolve_maintenance_hint('优先', '后备') == '优先'


@pytest.mark.asyncio
async def test_context_dedup_session_isolation_persisted_effects_and_cache(store):
    bid = store.create_book('设定')['id']
    store.update_settings({'scanDepth': 1, 'budgetTokens': 100})
    store.upsert_entry(bid, dict(key=['暗号'], content='月亮', sticky=3, cooldown=2,
                                 position=4, depth=9, role=2, outletName='custom'))
    service = LorebookService(store)
    msg = LorebookMessage('42', True, '暗号', '1')
    await service.record_inbound(msg)
    first, retry = await asyncio.gather(service.context(msg), service.context(msg))
    assert first == retry
    block, = first['blocks']
    assert block['source'] == 'lorebook' and block['kind'] == 'user_context'
    assert block['tokensEstimate'] == 6 and block['content'] == '月亮'
    assert block['detail']['dedupeKey'] == f'lorebook:{bid}:0'
    assert block['metadata'] == {'slot': 'lorebook', 'renderBudgetBytes': 100, 'lorebook': {
        'world': bid, 'uid': 0, 'order': 100, 'position': 4, 'depth': 9, 'role': 2, 'outletName': 'custom',
    }}
    await service.record_assistant(msg, 'reply', '1')
    await service.record_assistant(msg, 'reply', '1')
    assert store.message_count('private:42') == 2
    restarted = LorebookService(LorebookStore(Path(store.db_path).parent))
    assert await restarted.context(msg) == first
    group = await restarted.context(LorebookMessage('42', False, '无', '1'))
    assert group['blocks'] == [] and store.message_count('group:42') == 1
    second = await restarted.context(LorebookMessage('42', True, '无', '2'))
    assert second['blocks'] == [block]
    assert [row['content'] for row in store.history('private:42')] == ['暗号', 'reply', '无']
    third = LorebookMessage('42', True, '暗号', '3')
    cooled = await restarted.context(third)
    assert cooled['blocks'] == [] and cooled['diagnostics']['dropped'][0]['reason'] == 'cooldown'
    store.upsert_entry(bid, {'uid': 0, 'content': '修改后'})
    assert (await restarted.context(third))['blocks'][0]['content'] == '修改后'
    store.set_entries_enabled(bid, [0], False)
    assert (await restarted.context(third))['blocks'] == []
    assert store.message_count('private:42') == 4


@pytest.mark.asyncio
async def test_external_history_is_scan_only_and_generation_filtered(store):
    bid = store.create_book('history')['id']
    store.upsert_entry(bid, dict(key=['needle'], content='found', triggers=['continue']))
    service = LorebookService(store)
    history = [{'role': 'assistant', 'content': 'private needle'}]
    msg = LorebookMessage('7', False, 'new', '1')
    assert not (await service.context(msg, history))['blocks']
    follow = LorebookMessage('7', False, 'new', '2', raw={'generationType': 'continue'})
    found = await service.context(follow, history)
    assert found['blocks'][0]['content'] == 'found'
    assert 'private needle' not in json.dumps(found)
    follow.message_id = '3'
    assert not (await service.context(follow, history + [{'role': 'system', 'content': 'x'}]))['blocks']
    assert [row['content'] for row in store.history('group:7')] == ['new'] * 3


def test_six_tool_descriptors_and_schema_isolation(store):
    tools = build_lorebook_tools(store)
    assert {tool.name: tool.parameters['required'] for tool in tools} == {
        'search_lorebook_entries': ['query'], 'lorebook_add_entry': ['content'],
        'lorebook_update_entry': ['book', 'uid'], 'lorebook_delete_entry': ['book', 'uid'],
        'delete_lorebook_entry': ['book_id', 'uid'], 'upsert_lorebook_entry': ['book_id', 'entry'],
    }
    assert len(tools) == 6
    manifests = [tool.to_manifest() for tool in tools]
    assert all(item['requires'] == [] and item['description'] for item in manifests)
    assert json.loads(json.dumps(manifests)) == manifests
    assert all(tool.parameters['additionalProperties'] is False for tool in tools)
    assert tools[-1].parameters['properties']['entry']['additionalProperties'] is True
    tools[1].parameters['properties']['keyRegex'].clear()
    custom = build_lorebook_tools(store, SimpleNamespace)
    assert custom[1].parameters['properties']['keyRegex']['type'] == 'boolean'


@pytest.mark.asyncio
async def test_tools_default_book_search_patch_guards_and_both_deletes(store):
    add = next(t.handler for t in build_lorebook_tools(store) if t.name == 'lorebook_add_entry')
    args = {'key': ['Cat'], 'content': '猫'}
    assert (await add(**args))['error'] == 'lorebook_not_found'
    first = store.create_book('Animals', enabled=False)['id']
    assert (await add(**args))['book_id'] == first
    second = store.create_book('词典')['id']
    ambiguous = await add(**args)
    assert ambiguous['reason'] == 'default_target_book_required'
    assert ambiguous['book_names'] == ['Animals', '词典']
    tools = {t.name: t.handler for t in build_lorebook_tools(store, default_target_book=' 词典 ')}
    added = await tools['lorebook_add_entry'](**args, constant=True, keyRegex=True,
                                               extensions={'extra': {'x': 1}, 'autoMaintained': False})
    assert added['book_id'] == second and added['uid'] == 0
    assert added['duplicate_of'][0]['book_id'] == first
    assert added['entry']['constant'] is False and added['entry']['keyRegex'] is True
    assert added['entry']['extensions']['autoMaintained'] is True
    override = await tools['lorebook_add_entry'](book='animals', content='犬', key=['Dog'])
    assert override['book_id'] == first
    search = tools['search_lorebook_entries']
    assert (await search(query='CAT'))['count'] == 2
    assert (await search(query='*', book_id=first, limit=1))['count'] == 1
    assert (await search(query='cat', book=first, book_id=second))['error'] == 'bad_arguments'
    assert (await search(query='cat', limit=True))['error'] == 'bad_arguments'
    patch = tools['lorebook_update_entry']
    updated = await patch(book=second, uid=0, constant=True, content='变更',
                          extensions={'extra': {'y': 2}, 'autoMaintained': False})
    assert updated['entry']['extensions'] == {'autoMaintained': True, 'extra': {'x': 1, 'y': 2}}
    assert updated['entry']['key'] == ['Cat'] and updated['entry']['constant'] is False
    assert (await patch(book=second, uid=0, key=[]))['error'] == 'bad_arguments'
    deleted = await tools['lorebook_delete_entry'](book='词典', uid=0)
    assert deleted['deleted'] and deleted['entry'] == updated['entry']
    native = {'uid': 9, 'key': ['Fox'], 'comment': '狐', 'future': [1, None]}
    saved = await tools['upsert_lorebook_entry'](book_id=second, entry=native)
    assert saved['entry'] == native and saved['entry'] is not native
    delete = tools['delete_lorebook_entry']
    removed = await delete(book_id=second, uid=9)
    assert removed['deleted'] and removed['key'] == ['Fox'] and removed['comment'] == '狐'
    assert (await delete(book_id=second, uid=9))['error'] == 'entry_not_found'
    assert store.list_entries(second) == [] and len(store.list_entries(first)) == 2


async def request(app, method, action, body=None, status=200):
    # Exercise aiohttp's routing, body parser and JSON response without binding a port.
    payload = StreamReader(Mock(_reading_paused=False), limit=65536)
    if body is not None:
        payload.feed_data(json.dumps(body).encode())
    payload.feed_eof()
    req = make_mocked_request(method, '/api/v1/lorebooks/' + action, app=app,
                              headers={'Content-Type': 'application/json'}, payload=payload)
    response = await app._handle(req)
    result = json.loads(response.text)
    assert response.status == status, result
    assert result['ok'] is (status == 200)
    return result


@pytest.mark.asyncio
async def test_http_mount_and_all_crud_actions(store):
    app = web.Application()
    mount_routes(app, store)
    app.freeze()
    bid = (await request(app, 'POST', 'create', {'name': '书'}))['book']['id']
    assert (await request(app, 'GET', 'list'))['books'][0]['id'] == bid
    changed = await request(app, 'POST', 'update', {'bookId': bid, 'name': '改名', 'enabled': False})
    assert changed['book']['name'] == '改名' and changed['book']['enabled'] is False
    added = await request(app, 'POST', 'entry', {'bookId': bid, 'entry': {'content': '常驻', 'constant': True}})
    assert added['entry']['raw']['constant'] is True
    selection = await request(app, 'POST', 'selection', {'bookId': bid, 'uids': [0, 99], 'enabled': False})
    assert selection['updated'] == 1
    loaded = await request(app, 'GET', f'get?bookId={bid}')
    assert json.loads(loaded['entries'][0]['entryText'])['disable'] is True
    await request(app, 'POST', 'settings', {'budgetTokens': 17})
    assert (await request(app, 'GET', 'settings'))['settings']['budgetTokens'] == 17
    assert (await request(app, 'POST', 'entry-delete', {'bookId': bid, 'uid': 0}))['deleted']
    assert (await request(app, 'POST', 'delete', {'bookId': bid}))['deleted']
    assert (await request(app, 'GET', 'list'))['books'] == []
    await request(app, 'GET', f'get?bookId={bid}', status=404)
    await request(app, 'POST', 'settings', {'scanDepth': -1}, status=400)
    await request(app, 'POST', 'create', [], status=400)
    await request(app, 'POST', 'delete', {'bookId': True}, status=400)


@pytest.mark.asyncio
async def test_http_text_precedence_preserves_large_integers_and_unknowns(store):
    app = create_app(store)
    app.freeze()
    native = {'rootId': 2**53 + 1, 'entries': {'7': {'uid': 7, 'unknown': {'id': -(2**53 + 1)}}}}
    result = await request(app, 'POST', 'import', {'dataText': json.dumps(native), 'data': {'entries': {}}})
    bid = result['book']['id']
    patch = {'uid': 7, 'unknown': {'new': 2**54 + 3}}
    edited = await request(app, 'POST', 'entry', {'bookId': bid, 'entryText': json.dumps(patch),
                                                'entry': {'uid': 7, 'unknown': {'id': 0}}})
    native['entries']['7']['unknown'].update(patch['unknown'])
    assert json.loads(edited['entry']['entryText']) == native['entries']['7']
    await request(app, 'POST', 'entry', {'bookId': bid, 'entryText': '{', 'entry': {'uid': 7}}, status=400)
    await request(app, 'POST', 'import', {'dataText': 42}, status=400)
    exported = await request(app, 'GET', f'export?bookId={bid}')
    assert json.loads(exported['dataText']) == exported['data'] == native


@pytest.mark.asyncio
async def test_unavailable_store_returns_structured_errors():
    app = web.Application()
    mount_routes(app, None)
    app.freeze()
    assert (await request(app, 'GET', 'list', status=503))['error'] == 'lorebook_store_unavailable'
    search = build_lorebook_tools(None)[0]
    assert (await search.handler(query='*'))['error'] == 'lorebook_store_unavailable'
