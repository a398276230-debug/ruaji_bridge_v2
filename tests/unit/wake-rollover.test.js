import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createContainer } from '../../src/app/container.js';
import { loadConfig } from '../../src/core/config.js';
import { parseHandoffKey } from '../../src/contracts/daily-handoff.js';
import { extractDetachedDeliveries } from '../../src/adapters/hermes/wake-extractor.js';

const cutoff = Date.parse('2026-12-14T23:00:00Z');
const key = 'private_123';
const old = 'qq_private_123_20261214_#03';
const next = 'qq_private_123_20261215';
const eventId = 'b'.repeat(64);
const logger = { child: () => logger, debug() {}, info() {}, warn() {}, error() {}, critical() {} };
const routed = () => ({ id: 21, timestamp: cutoff, role: 'user', display_kind: 'routed_notification',
  display_metadata: { routed_event_id: eventId }, content: '[IMPORTANT: proc_test 私密信封]' });

function fixture(t) {
  const scratch = path.resolve('roming/wake-rollover');
  fs.mkdirSync(scratch, { recursive: true });
  const rootDir = fs.mkdtempSync(path.join(scratch, 'case-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const config = loadConfig({ rootDir, env: {}, cliOverrides: {
    mode: 'test', identity: { robotId: '999', ownerId: '123' }, plugins: [], web: { enabled: false },
    model: { model: 'test-local', stream: false }, handoff: { enabled: true, deliverMode: 'first_message' },
    wakeDelivery: { enabled: true, coldStartSnapshot: true, delegationRelay: { graceMs: 0 } },
  } });
  const f = { now: cutoff, rows: [], requests: [], routes: [], sent: [], pending: false };
  const c = createContainer(config, { logger, fetchImpl: async (url, init) => {
    const route = /\/sessions\/([^/]+)\/notification-route$/.exec(url);
    if (route) {
      const id = decodeURIComponent(route[1]);
      const body = JSON.parse(init.body);
      f.routes.push({ id, body });
      if ('expires_at' in body) return Response.json({ registered: true });
      if (id === next && body.activate && f.pending) {
        if (f.conflict) return new Response(null, { status: 409 });
        f.pending = false;
        f.rows.push(routed());
        return Response.json({ imported: 1 });
      }
      return Response.json({ imported: 0 });
    }
    if (url.includes('/api/sessions?')) return Response.json({ data: f.rows.length ? [{ id: next, message_count: f.rows.length }] : [] });
    if (url.includes(`/sessions/${next}/messages?`)) return Response.json({ session_id: next, data: f.rows });
    assert.match(url, /\/chat\/completions$/);
    const body = JSON.parse(init.body);
    f.requests.push({ id: init.headers['X-Hermes-Session-Id'], body });
    if (body.hermes_notification_relay) {
      if (f.relayFailure) return new Response(null, { status: 503 });
      f.rows.push({ id: 22, timestamp: f.now, role: 'user', display_kind: 'internal_notification', content: body.messages.at(-1).content },
        { id: 23, timestamp: f.now, role: 'assistant', content: '任务完成。' });
    }
    return Response.json({ choices: [{ message: { content: '任务完成。' } }] });
  } });
  c.modelSessionStore.set(key, { tag: '20261214', sessionId: old, counter: 3 });
  c.handoffCoordinator.now = () => f.now;
  c.sender.enqueue = out => f.sent.push(out.text);
  f.c = c;
  f.tick = () => c.handoffCoordinator.tick();
  f.poll = async () => {
    await c.wakeFlow.pollOnce({ now: f.now });
    await new Promise(setImmediate);
  };
  return f;
}

test('07:00 后无入站和摘要：仅有待收回执才轮换，409 后重试，真实容器转述并入队一次', async t => {
  const f = fixture(t);
  await f.tick();
  assert.equal(f.c.modelSessionStore.get(key).sessionId, old);
  assert.equal(f.c.handoffCoordinator.store.read(parseHandoffKey(key), '20261214').content, '');
  assert.equal(f.c.inboundActivityStore.has(key, '20261215'), false);
  assert.ok(f.routes.some(r => r.id === next && r.body.activate));
  f.pending = f.conflict = true;
  await f.tick();
  assert.equal(f.c.modelSessionStore.get(key).sessionId, old);
  f.conflict = false;
  await f.tick();
  assert.equal(f.c.modelSessionStore.get(key).sessionId, next);
  assert.equal(f.c.handoffCoordinator.isExpired(old), true);
  for (let i = 0; i < 6; i++) await f.poll();
  assert.deepEqual(f.requests.map(r => r.id), [next]);
  assert.equal(f.requests[0].body.hermes_notification_relay, true);
  assert.ok(!JSON.stringify(f.requests).includes('私密信封'));
  assert.deepEqual(f.sent, ['任务完成。']);
  assert.ok(f.c.wakeCursorStore.isHandled(`routed-out:${eventId}`));
});

test('管线取消或空白不销账，游标不越过锚点，退避后恢复且不重复唤醒', async t => {
  const f = fixture(t);
  f.pending = true;
  await f.tick();
  let calls = 0;
  f.c.wakeFlow.pipeline = { run: async (_hook, ctx) => {
    calls++;
    if (calls === 1) return { cancelled: true };
    return calls === 2 ? { text: '   ' } : ctx;
  } };
  for (let i = 0; i < 8; i++) await f.poll();
  assert.equal(calls, 2);
  assert.deepEqual(f.sent, []);
  assert.ok(f.c.wakeCursorStore.getCursor(next).lastRowId < 22);
  for (const id of [`${next}#22`, `routed:${eventId}`, `routed-out:${eventId}`]) {
    assert.equal(f.c.wakeCursorStore.isHandled(id), false);
  }
  f.now += 3000;
  await f.poll();
  await f.poll();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.sent, ['任务完成。']);
  assert.ok(f.c.wakeCursorStore.isHandled(`routed:${eventId}`));
});

test('转述失败耗尽时只发安全兜底；真实租约入队被拒不销账、不挂住车道', async t => {
  const f = fixture(t);
  f.pending = f.relayFailure = true;
  f.c.wakeFlow.config.wakeDelivery.delegationRelay.maxAttempts = 1;
  const accept = f.c.sender.enqueue;
  f.c.sender.enqueue = () => false;
  await f.tick();
  for (let i = 0; i < 4; i++) await f.poll();
  assert.equal(f.c.wakeCursorStore.isHandled(`routed:${eventId}`), false);
  assert.equal(f.c.sessionSendQueue.txIndex.size, 0);
  f.c.sender.enqueue = accept;
  f.now += 5000;
  await f.poll();
  await f.poll();
  assert.equal(f.requests.length, 1);
  assert.equal(f.sent.length, 1);
  assert.ok(!f.sent[0].includes('私密信封'));
  assert.equal(f.c.wakeCursorStore.isHandled(`routed:${eventId}`), true);
});

test('主回复在途时让位，可见终答接管迁入回执，行号重写也不会二次播报', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  f.c.sessionStore.beginExecution(key, { controller, sessionKey: key });
  f.pending = true;
  await f.tick();
  assert.ok(f.pending);
  await f.c.handoffCoordinator.beforeReply({ executionKey: key, platform: 'qq', userId: '123',
    messageType: 'private', sessionId: 'qq:private:123' }, controller.signal);
  f.rows.push({ role: 'user', content: '任务好了吗？', timestamp: cutoff, id: 22 });
  await f.poll();
  await f.poll();
  f.rows.push({ role: 'assistant', content: '已经完成。', timestamp: cutoff, id: 23 });
  f.c.sessionStore.endExecution(key, controller);
  await f.poll();
  assert.equal(f.c.wakeCursorStore.isHandled(`routed:${eventId}`), true);
  f.rows.push({ ...routed(), id: 24 });
  await f.poll();
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.sent, []);
});

test('静默交接、隐藏占位、工具调用和中间正文不能替主回复销账', () => {
  for (const row of [{ display_kind: 'hidden' }, { display_kind: 'interim' }, { finish_reason: 'tool_calls' },
    { tool_calls: [{ id: 't', function: { name: 'test' } }] }, { content: ' ' }, { silent: true }]) {
    const result = extractDetachedDeliveries([routed(),
      { id: 22, role: 'user', content: row.silent ? '【内部交接资料结束】\n\n' : '问题' },
      { id: 23, role: 'assistant', content: '占位', ...row }], { sessionId: next, now: cutoff });
    assert.equal(result.delegations[0]?.routedId, eventId);
    assert.deepEqual(result.answeredRouted, []);
  }
});

test('真实入站提供摘要证据，停止屏障和待结算 wake 期间不准备；解除后只准备一次', async t => {
  const f = fixture(t);
  f.now -= 15 * 60000;
  f.c.inboundFlow.decisionFlow.decide = async () => ({ route: 'ignore' });
  await f.c.inboundFlow.handleEvent({ post_type: 'message', message_type: 'private', time: f.now / 1000,
    message_id: '99', user_id: 123, sender: { nickname: 'A' }, message: '测试', raw_message: '测试' });
  assert.ok(f.c.inboundActivityStore.has(key, '20261214'));
  const release = f.c.sessionStore.holdForStop(key);
  await f.tick();
  release();
  f.c.wakeFlow.pendingBlocks.set(old, { hits: 1 });
  await f.tick();
  assert.deepEqual(f.requests, []);
  f.c.wakeFlow.pendingBlocks.clear();
  await f.tick();
  await f.tick();
  assert.deepEqual(f.requests.map(r => r.id), [old]);
  assert.equal(f.c.handoffCoordinator.store.read(parseHandoffKey(key), '20261214').content, '任务完成。');
});
