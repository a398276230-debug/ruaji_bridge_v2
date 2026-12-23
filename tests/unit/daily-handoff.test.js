import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createContainer } from '../../src/app/container.js';
import { Lifecycle } from '../../src/app/lifecycle.js';
import { loadConfig } from '../../src/core/config.js';
import { createInboundMessage } from '../../src/contracts/messages.js';
import { parseHandoffKey } from '../../src/contracts/daily-handoff.js';
import { WakeCursorStore } from '../../src/storage/wake-cursor-store.js';
import { WakeFlow } from '../../src/orchestration/wake-flow.js';

const scratch = path.resolve('roming/daily-handoff-20261206');
const logger = { child: () => logger, debug() {}, info() {}, warn() {}, error() {}, critical() {} };
const before = Date.parse('2026-12-05T22:39:59Z');
const prepare = before + 1000;
const cutoff = Date.parse('2026-12-05T23:00:00Z');
const group = parseHandoffKey('group_123');
const privateChat = parseHandoffKey('private_123');
const oldTag = '20261205';
const oldGroup = 'qq_group_123_20261205_#02';
const oldPrivate = 'qq_private_123_20261205';
const newGroup = 'qq_group_123_20261206';
const newPrivate = 'qq_private_123_20261206';

function directory(t) {
  fs.mkdirSync(scratch, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratch, 'test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, { mode = 'immediate', rootDir = directory(t), seed = true, failure, model = {}, handoff = {} } = {}) {
  const config = loadConfig({ rootDir, env: {}, cliOverrides: {
    mode: 'test', model: { model: 'CATFREE/gpt-6.2-sol', stream: false, maxRetries: 2, ...model }, web: { enabled: false },
    identity: { ownerId: '888', robotId: '999' }, plugins: [],
    handoff: { enabled: true, deliverMode: mode, ...handoff },
  } });
  const requests = [];
  const outbound = [];
  const ref = { now: before, onModel: null, routes: [] };
  const c = createContainer(config, { logger, fetchImpl: async (url, init) => {
    const route = /\/api\/sessions\/([^/]+)\/notification-route$/.exec(url);
    if (route) {
      assert.equal(init.method, 'POST');
      const body = JSON.parse(init.body);
      ref.routes.push({ id: decodeURIComponent(route[1]), body });
      return Response.json('expires_at' in body ? { registered: true } : { imported: 0 });
    }
    assert.match(url, /\/v1\/chat\/completions$/); // 无真实请求或服务监听
    const id = init.headers['X-Hermes-Session-Id'];
    const body = JSON.parse(init.body);
    requests.push({ id, body });
    await ref.onModel?.(id, body, init.signal);
    if (id === failure) return new Response('upstream failure', { status: 500 });
    const isPrepare = body.messages.at(-1).content.includes?.('分节');
    return Response.json({ choices: [{ message: { content: isPrepare ? `专属交接 ${id}` : '正常答复。' } }] });
  } });
  const coordinator = c.handoffCoordinator;
  coordinator.now = () => ref.now;
  c.sender.enqueue = (out) => { outbound.push(out); };
  c.replyFlow.outputQueue = null;
  c.replyFlow.fastAck = null;
  if (seed) {
    c.modelSessionStore.set(group.sessionKey, { tag: oldTag, sessionId: oldGroup, counter: 2 });
    c.modelSessionStore.set(privateChat.sessionKey, { tag: oldTag, sessionId: oldPrivate, counter: 1 });
    c.inboundActivityStore.record(group.sessionKey, Math.floor(before / 1000));
    c.inboundActivityStore.record(privateChat.sessionKey, Math.floor(before / 1000));
  }
  const tick = (now) => { ref.now = now; return coordinator.tick(); };
  const reply = (type, targetId) => c.replyFlow.run({
    inbound: createInboundMessage({ platform: 'qq', messageType: type, userId: type === 'private' ? targetId : '777',
      groupId: type === 'group' ? targetId : null, text: '用户真实提问', messageId: '1' }),
    triggerType: 'at', contextBlocks: [],
  });
  return { c, config, rootDir, coordinator, store: coordinator.store, requests, outbound, tick, ref, reply };
}

function text(request) { return JSON.stringify(request.body.messages); }

// 直接经过生产 container、ModelRouter、OpenAI adapter 及磁盘格式，而不是只调用私有 helper。
test('UTC+8 精确分界，隔离持久交接，07:00 主动静默投递且跨重启不重播', async (t) => {
  const f = fixture(t);
  f.c.modelSessionStore.set('portrayal_123', { tag: oldTag, sessionId: 'qq_portrayal_123_20261205' });
  f.c.modelSessionStore.set('group_456', { tag: oldTag, sessionId: oldPrivate });
  await f.tick(before);
  assert.equal(f.requests.length, 0);
  assert.ok(f.ref.routes.some(({ id, body }) => id === oldGroup && body.expires_at === cutoff / 1000));
  await f.tick(prepare);
  assert.deepEqual(f.requests.map((r) => r.id).sort(), [oldGroup, oldPrivate]);
  assert.ok(f.requests.every((r) => r.body.stream === false && !r.body.hermes_wake_turn && text(r).includes('不再回应')));
  assert.equal(f.store.read(group, oldTag).content, `专属交接 ${oldGroup}`);
  assert.equal(f.store.read(privateChat, oldTag).content, `专属交接 ${oldPrivate}`);
  assert.equal(f.coordinator.isExpired(oldGroup), true);
  assert.ok(f.ref.routes.some(({ id, body }) => id === oldGroup && body.expires_at === 0));
  assert.equal(f.coordinator.isExpired('qq_group_123_20261205'), true);
  assert.ok(fs.existsSync(path.join(f.store.dir, 'group', '123', `${oldTag}.json`)));
  assert.ok(fs.existsSync(path.join(f.store.dir, 'private', '123', `${oldTag}.json`)));
  await f.tick(cutoff - 1);
  assert.equal(f.requests.length, 2);
  const r = fixture(t, { rootDir: f.rootDir, seed: false });
  r.ref.now = prepare + 1000;
  assert.equal(r.coordinator.isExpired(oldGroup), true);
  await r.coordinator.tick();
  assert.equal(r.requests.length, 0);
  await r.tick(cutoff);
  assert.deepEqual(r.requests.map((x) => x.id).sort(), [newGroup, newPrivate]);
  assert.ok(text(r.requests.find((x) => x.id === newGroup)).includes(oldGroup));
  assert.ok(!text(r.requests.find((x) => x.id === newGroup)).includes(oldPrivate));
  assert.ok(text(r.requests.find((x) => x.id === newPrivate)).includes(oldPrivate));
  assert.equal(r.c.modelSessionStore.get(group.sessionKey).sessionId, newGroup);
  assert.equal(r.store.read(group, oldTag).deliveredSessionId, newGroup);
  assert.equal(r.store.read(group, oldTag).deliveredAt, cutoff);
  const again = fixture(t, { rootDir: f.rootDir, seed: false });
  await again.tick(cutoff + 1);
  assert.equal(again.requests.length, 0);
  assert.deepEqual([...f.outbound, ...r.outbound, ...again.outbound], []);
});

test('读取及投递拒绝相同 QQ 号群/私聊串账、跨号、错误 key/tag 或伪造旧会话 ID', async (t) => {
  const f = fixture(t);
  await f.tick(prepare);
  assert.equal(f.store.read({ ...group, chatType: 'private' }, oldTag), null);
  assert.equal(f.store.read({ ...group, targetId: '124' }, oldTag), null);
  assert.equal(f.store.read({ ...group, sessionKey: privateChat.sessionKey }, oldTag), null);
  const groupFile = path.join(f.store.dir, 'group', '123', `${oldTag}.json`);
  const privateFile = path.join(f.store.dir, 'private', '123', `${oldTag}.json`);
  const otherGroup = path.join(f.store.dir, 'group', '124', `${oldTag}.json`);
  const g = fs.readFileSync(groupFile, 'utf8');
  const p = fs.readFileSync(privateFile, 'utf8');
  fs.mkdirSync(path.dirname(otherGroup), { recursive: true });
  fs.writeFileSync(otherGroup, g);
  for (const patch of [{ chatType: 'private' }, { targetId: '124' }, { sessionKey: 'group_124' },
    { oldTag: '20261204' }, { oldSessionId: oldPrivate }, { newTagExpectation: '../20261206' }]) {
    fs.writeFileSync(groupFile, JSON.stringify({ ...JSON.parse(g), ...patch }));
    assert.equal(f.store.read(group, oldTag), null);
  }
  fs.writeFileSync(groupFile, p);
  fs.writeFileSync(privateFile, g);
  await f.tick(cutoff);
  assert.equal(f.requests.length, 2);
  assert.equal(f.c.modelSessionStore.get(group.sessionKey).sessionId, oldGroup);
  assert.equal(f.c.modelSessionStore.get(privateChat.sessionKey).sessionId, oldPrivate);
  assert.deepEqual(f.outbound, []);
});

test('无本业务日 Bridge 入站证据时跳过摘要；补记真实入站后正常准备', async (t) => {
  const f = fixture(t, { seed: false });
  f.c.modelSessionStore.set(group.sessionKey, { tag: oldTag, sessionId: oldGroup, counter: 1 });
  await f.tick(prepare);
  assert.equal(f.requests.length, 0);
  assert.equal(f.store.read(group, oldTag), null);
  f.c.inboundActivityStore.record(group.sessionKey, Math.floor((prepare - 60000) / 1000));
  await f.tick(prepare + 15000);
  assert.deepEqual(f.requests.map((r) => r.id), [oldGroup]);
  assert.equal(f.store.read(group, oldTag).content, `专属交接 ${oldGroup}`);
});

test('first_message：不建冷群；真实首轮只给本目标注入一次，QQ 只有正常答复', async (t) => {
  const f = fixture(t, { mode: 'first_message' });
  await f.tick(prepare);
  await f.tick(cutoff);
  assert.equal(f.requests.length, 2);
  assert.equal(f.c.modelSessionStore.get(privateChat.sessionKey).sessionId, oldPrivate);
  assert.ok(!f.ref.routes.some(({ id }) => id === newGroup || id === newPrivate));
  assert.equal(await f.coordinator.beforeReply({ platform: 'qq', messageType: 'private', userId: '123',
    executionKey: group.sessionKey, sessionId: 'qq:private:123' }), null);
  await f.reply('group', '123');
  assert.equal(f.requests[2].id, newGroup);
  assert.ok(f.ref.routes.some(({ id, body }) => id === newGroup && body.activate));
  assert.ok(!f.ref.routes.some(({ id }) => id === newPrivate));
  assert.ok(text(f.requests[2]).includes(oldGroup));
  assert.ok(!text(f.requests[2]).includes(oldPrivate));
  assert.ok(text(f.requests[2]).includes('用户真实提问'));
  assert.equal(f.store.read(group, oldTag).deliveredAt, cutoff);
  await f.reply('group', '123');
  assert.ok(!text(f.requests[3]).includes('内部交接资料'));
  await f.reply('private', '123');
  assert.equal(f.requests[4].id, newPrivate);
  assert.ok(text(f.requests[4]).includes(oldPrivate));
  assert.ok(!text(f.requests[4]).includes(oldGroup));
  assert.deepEqual(f.outbound.map((o) => o.text), ['正常答复。', '正常答复。', '正常答复。']);
});

test('cutoff 后旧周期入站与旧 session 映射均不能误作新业务日活动', async (t) => {
  const f = fixture(t, { seed: false });
  f.c.modelSessionStore.set(group.sessionKey, { tag: oldTag, sessionId: oldGroup, counter: 1 });
  f.c.inboundActivityStore.record(group.sessionKey, Math.floor((cutoff - 1) / 1000));
  f.ref.now = cutoff;
  await f.tick(cutoff);
  assert.equal(f.requests.length, 0);
  assert.equal(f.store.read(group, oldTag)?.content ?? '', '');
  assert.equal(f.c.inboundActivityStore.has(group.sessionKey, '20261206'), false);
});

test('定时投递在途时首轮等待；首轮抢先时主动模式不重复投递', async (t) => {
  const f = fixture(t);
  await f.tick(prepare);
  let release;
  let entered;
  const started = new Promise((r) => { entered = r; });
  const gate = new Promise((r) => { release = r; });
  f.ref.onModel = async (id, body) => {
    if (id === newGroup && JSON.stringify(body).includes('仅在本会话保留')) { entered(); await gate; }
  };
  const ticking = f.tick(cutoff);
  await started;
  const replying = f.reply('group', '123');
  await new Promise(setImmediate);
  assert.equal(f.requests.filter((r) => r.id === newGroup).length, 1);
  assert.equal(f.store.read(group, oldTag).deliveredAt, null);
  release();
  await Promise.all([ticking, replying]);
  const groupRequests = f.requests.filter((r) => r.id === newGroup);
  assert.equal(groupRequests.length, 2);
  assert.ok(!text(groupRequests[1]).includes(oldGroup));
  const g = fixture(t);
  await g.tick(prepare);
  g.ref.now = cutoff;
  await g.reply('group', '123');
  await g.tick(cutoff + 1);
  assert.equal(g.requests.filter((r) => r.id === newGroup).length, 1);
  assert.ok(text(g.requests.find((r) => r.id === newGroup)).includes(oldGroup));
});

test('失败不重放、分界仍封存、无交接不建新会话；保留期删除不解除旧日期封存', async (t) => {
  const f = fixture(t, { failure: oldGroup });
  await f.tick(prepare);
  await f.tick(prepare + 60000);
  assert.equal(f.requests.filter((r) => r.id === oldGroup).length, 1);
  assert.equal(f.coordinator.isExpired(oldGroup), false);
  await f.tick(cutoff);
  assert.equal(f.store.read(group, oldTag).expired, true);
  assert.ok(!f.requests.some((r) => r.id === newGroup));
  await f.tick(cutoff + 4 * 86400000);
  assert.equal(f.store.read(group, oldTag), null);
  assert.equal(f.coordinator.isExpired(oldGroup), true);
});

test('可配分界 UTC+8 跨午夜；多轮转只取末轮到次日首轮，失败投递不重发', async (t) => {
  const f = fixture(t, { model: { sessionCutoffHour: 0, sessionRotationsPerDay: 12 }, failure: 'qq_group_123_20261206_1' });
  f.c.modelSessionStore.set(group.sessionKey, { tag: '20261205_12', sessionId: 'qq_group_123_20261205_12' });
  const boundary = Date.parse('2026-12-05T16:00:00Z');
  f.c.inboundActivityStore.record(group.sessionKey, Math.floor((boundary - 1000) / 1000));
  await f.tick(boundary - 20 * 60000 - 1);
  assert.equal(f.requests.length, 0);
  await f.tick(boundary - 20 * 60000);
  assert.deepEqual(f.requests.map((r) => r.id), ['qq_group_123_20261205_12']);
  await f.tick(boundary);
  assert.deepEqual(f.requests.map((r) => r.id), ['qq_group_123_20261205_12', 'qq_group_123_20261206_1']);
  assert.equal(f.store.read(group, '20261205_12').deliveredAt, null);
  assert.equal(f.store.read(group, '20261205_12').deliveredSessionId, 'qq_group_123_20261206_1');
  assert.equal(f.coordinator.isExpired('qq_group_123_20261205_9'), true);
  await f.tick(boundary + 2 * 3600000);
  assert.equal(f.requests.length, 2);
});

function wakeFixture(f, { sessions, pages, parents = new Map(), pipeline, coldStartSnapshot = false, onRelay } = {}) {
  const counts = { reads: [], metadata: [], relays: [], out: [] };
  const cursors = new WakeCursorStore({ cacheDir: f.config.paths.cacheDir, now: () => f.ref.now, logger });
  const flow = new WakeFlow({
    config: { ...f.config, wakeDelivery: { enabled: true, coldStartSnapshot, maxAgeMs: 1800000,
      fallbackAfterMs: 600000, delegationRelay: { graceMs: 0 } } },
    logger, cursorStore: cursors, handoffCoordinator: f.coordinator,
    pipeline: pipeline ?? { run: async (_hook, ctx) => ctx },
    sender: { enqueue: (x) => counts.out.push(x) },
    modelRouter: { generate: async (r) => { counts.relays.push(r); await onRelay?.(r); } },
    hermesApi: { available: true, listSessions: async () => ({ ok: true, data: { data: sessions } }),
      fetchSession: async (id) => { counts.metadata.push(id); return { ok: parents.has(id), data: { session: parents.get(id) } }; },
      fetchMessages: async (id) => { counts.reads.push(id); return { ok: true, data: pages.get(id) }; } },
  });
  return { flow, cursors, counts };
}

function page(session_id, now = prepare) {
  return { session_id, data: [
    { id: 90, role: 'user', display_kind: 'internal_notification', content: '[IMPORTANT: proc_late]', timestamp: now },
    { id: 91, role: 'assistant', content: '迟到通知。', timestamp: now },
    { id: 92, role: 'user', content: '结束上一块', timestamp: now },
    { id: 93, role: 'user', display_kind: 'async_delegation_complete', content: '[ASYNC DELEGATION deleg_Late]', timestamp: now },
  ] };
}

test('重启后拦截旧根、缺页父链、压缩根、以及 transcript 实际旧 ID，游标推进且不重复扫描', async (t) => {
  const f = fixture(t);
  await f.tick(prepare);
  const restarted = fixture(t, { rootDir: f.rootDir, seed: false });
  restarted.ref.now = prepare + 1000;
  const sessions = [
    { id: oldGroup, message_count: 4 }, { id: 'child', parent_session_id: 'middle', message_count: 4 },
    { id: 'compressed-tip', _lineage_root_id: oldGroup, message_count: 4 }, { id: newGroup, message_count: 4 },
  ];
  const w = wakeFixture(restarted, { sessions,
    parents: new Map([['middle', { id: 'middle', parent_session_id: oldGroup }]]),
    pages: new Map(sessions.map(({ id }) => [id, page(id === newGroup ? oldPrivate : id)])),
  });
  w.cursors.setCursor(oldGroup, 89, { messageCount: 1 });
  await w.flow.pollOnce({ now: restarted.ref.now });
  assert.deepEqual(w.counts.relays, []);
  assert.deepEqual(w.counts.out, []);
  assert.deepEqual(w.counts.metadata, ['middle']);
  assert.ok(sessions.every(({ id }) => w.cursors.getCursor(id).lastRowId === 93));
  assert.equal(w.cursors.getCursor(oldPrivate).lastRowId, 93);
  await w.flow.pollOnce({ now: restarted.ref.now + 61000 });
  // 4 个列表项 + transcript 返回的实际压缩 tip（oldPrivate）各自有独立游标。
  assert.equal(w.counts.reads.length, 5);
  const reloadedCursors = new WakeCursorStore({ cacheDir: f.config.paths.cacheDir, logger });
  assert.equal(reloadedCursors.getCursor('child').lastRowId, 93);
});

test('封存发生在中间件 await 期间时跳过入队；同目标新周期通知仍投递', async (t) => {
  const f = fixture(t, { mode: 'first_message' });
  f.ref.now = cutoff - 1;
  const makeRows = (id, count) => ({ id, message_count: count });
  const rows = [makeRows(oldGroup, 3)];
  const old = page(oldGroup, cutoff - 1);
  old.data.pop();
  const fresh = page(newGroup, cutoff - 1);
  fresh.data = fresh.data.slice(0, 3);
  let crossing = true;
  const w = wakeFixture(f, { sessions: rows, pages: new Map([[oldGroup, old], [newGroup, fresh]]),
    pipeline: { run: async (_hook, ctx) => { if (crossing) f.ref.now = cutoff; return ctx; } } });
  await w.flow.pollOnce({ now: cutoff - 1 });
  assert.deepEqual(w.counts.out, []);
  assert.equal(w.cursors.getCursor(oldGroup).lastRowId, 92);
  crossing = false;
  rows.push(makeRows(newGroup, 3));
  await w.flow.pollOnce({ now: cutoff, force: true });
  assert.equal(w.counts.out.length, 1);
  assert.equal(w.counts.out[0].metadata.noticeSessionId, newGroup);
});

test('当前群会话若返回同号私聊 transcript，不转述也不投递', async (t) => {
  const f = fixture(t);
  f.ref.now = cutoff + 1;
  const w = wakeFixture(f, { sessions: [{ id: newGroup, message_count: 4 }],
    pages: new Map([[newGroup, page(newPrivate, cutoff)]]),
    parents: new Map([[newPrivate, { id: newPrivate }]]) });
  await w.flow.pollOnce({ now: f.ref.now });
  assert.deepEqual(w.counts.relays, []);
  assert.deepEqual(w.counts.out, []);
  assert.equal(w.cursors.getCursor(newGroup), null);
});

test('新会话冷启动保留未转述搬运回执；只回推新模型结论，重启后不重放', async (t) => {
  const f = fixture(t, { mode: 'first_message' });
  f.ref.now = cutoff + 60000;
  const routedId = 'a'.repeat(64);
  const rows = [{ id: newGroup, message_count: 2 }];
  const body = { session_id: newGroup, data: [{ id: 20, role: 'user', timestamp: f.ref.now,
    display_kind: 'routed_notification', display_metadata: { routed_event_id: routedId },
    content: '[IMPORTANT: proc_late 私有的完整 pi-run 回执]' },
  { id: 21, role: 'user', timestamp: f.ref.now, content: '一条正常消息' }] };
  const pages = new Map([[newGroup, body]]);
  const w = wakeFixture(f, { sessions: rows, pages, coldStartSnapshot: true, onRelay: (request) => {
    assert.equal(request.sessionOverrideId, newGroup);
    assert.equal(request.generation.hermes_notification_relay, true);
    assert.ok(!request.messages[0].content.includes('私有的完整'));
    body.data.push({ id: 22, role: 'user', timestamp: f.ref.now, display_kind: 'internal_notification', content: request.messages[0].content },
      { id: 23, role: 'assistant', timestamp: f.ref.now, content: '后台任务已完成。' },
      { id: 24, role: 'user', timestamp: f.ref.now, content: '下一轮' });
    rows[0].message_count = 5;
  } });
  await w.flow.pollOnce({ now: f.ref.now });
  assert.equal(w.cursors.getCursor(newGroup).lastRowId, 19);
  await w.flow.pollOnce({ now: f.ref.now });
  await new Promise(setImmediate); // 转述完成后异步启动的即时重读
  await w.flow.pollOnce({ now: f.ref.now, force: true });
  assert.equal(w.counts.relays.length, 1);
  assert.deepEqual(w.counts.out.map((o) => o.text), ['后台任务已完成。']);
  const restarted = wakeFixture(f, { sessions: rows, pages });
  await restarted.flow.pollOnce({ now: f.ref.now, force: true });
  assert.deepEqual(restarted.counts.relays, []);
  assert.deepEqual(restarted.counts.out, []);
});

test('lifecycle 启停清理定时器并取消在途交接，不监听真实端口', async (t) => {
  const f = fixture(t);
  const active = new Set();
  const handlers = new EventEmitter();
  f.coordinator.timers = { setInterval(fn) { active.add(fn); return fn; }, clearInterval(fn) { active.delete(fn); } };
  let enter;
  const entered = new Promise((r) => { enter = r; });
  let aborted = 0;
  f.ref.now = prepare;
  f.ref.onModel = (_id, _body, signal) => new Promise((_res, rej) => {
    enter();
    signal.addEventListener('abort', () => { aborted++; rej(signal.reason); }, { once: true });
  });
  const lifecycle = new Lifecycle({ ...f.c,
    websocket: Object.assign(handlers, { connect() {}, close() {} }),
    health: { listen: async () => {}, close: async () => {} },
    sender: { start() {}, stop() {} }, mem0Ingestor: null,
  }, { skipPreflight: true });
  lifecycle._acquireLock = async () => {};
  lifecycle._installSignalHandlers = () => {};
  t.after(() => lifecycle.shutdown());
  await lifecycle.start();
  await entered;
  assert.equal(active.size, 1);
  f.coordinator.start();
  assert.equal(active.size, 1);
  await lifecycle.shutdown();
  assert.equal(active.size, 0);
  assert.equal(aborted, 2);
  assert.equal(f.coordinator.runningTick, null);
});

test('配置默认关闭、支持环境覆盖与别名，拒绝非法时间、会话头、类型及保留期', (t) => {
  const rootDir = directory(t);
  const config = (env = {}, cliOverrides = {}) => loadConfig({ rootDir, env, cliOverrides: {
    mode: 'test', identity: { ownerId: '888', robotId: '999' }, plugins: [], ...cliOverrides,
  } });
  assert.equal(config().handoff.enabled, false);
  const env = { RUAJI_V2_HANDOFF_ENABLED: 'true', RUAJI_V2_HANDOFF_PREPARE_HOUR: '6',
    RUAJI_V2_HANDOFF_PREPARE_MINUTE: '35', RUAJI_V2_HANDOFF_DELIVER_HOUR: '7',
    RUAJI_V2_HANDOFF_DELIVER_MINUTE: '5', RUAJI_V2_HANDOFF_DELIVER_MODE: 'immediate_silent', RUAJI_V2_HANDOFF_RETAIN_DAYS: '4' };
  assert.deepEqual(config(env).handoff, { enabled: true, prepareHour: 6, prepareMinute: 35,
    deliverHour: 7, deliverMinute: 5, deliverMode: 'immediate_silent', retainDays: 4 });
  assert.throws(() => config({ RUAJI_V2_HANDOFF_ENABLED: 'maybe' }), /handoff.enabled/);
  for (const handoff of [{ prepareMinute: 60 }, { deliverHour: 6 }, { prepareHour: 7, prepareMinute: 0 },
    { enabled: 'true' }, { retainDays: 0 }, { deliverMode: 'constructor' }]) {
    assert.throws(() => config({}, { handoff: { enabled: true, ...handoff } }), /handoff/);
  }
  assert.throws(() => config({}, { handoff: { enabled: true }, model: { sessionHeader: 'Other-Header' } }), /X-Hermes-Session-Id/);
});
