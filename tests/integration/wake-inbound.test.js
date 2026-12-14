import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { buildTestContainer, flush, loadFixture } from '../helpers.js';
import { OpenAiCompatibleAdapter } from '../../src/adapters/model/openai-compatible.js';
import { MockModelAdapter } from '../../src/adapters/model/mock-model.js';

const sid = 'qq_private_10000001_20261215_1';
const key = 'private_10000001';
const event = loadFixture('private-message').event;
const call = { id: 'tool1', function: { name: 'terminal', arguments: '{"command":"secret"}' } };

async function until(check) {
  for (let i = 0; i < 100 && !check(); i++) await delay(10);
  assert.ok(check());
}

function setup(t, { accept = false, current = sid, delegation = true, actualId = sid } = {}) {
  const rows = [];
  const add = (role, content, extra) => rows.push({
    id: rows.length + 1, session_id: sid, timestamp: Date.now() / 1000 - 5, role, content, ...extra,
  });
  if (delegation) add('user', '[ASYNC DELEGATION COMPLETE — deleg_12345678]', { display_kind: 'async_delegation_complete' });
  else add('user', '[IMPORTANT: Background process proc_abc123 completed normally (exit code 0).\nOutput:\nsecret]');
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  const gate = { promise, resolve, reject };
  const model = new MockModelAdapter({ replies: ['前台已收到'] });
  model.sessions.set(key, current);
  const generate = model.generate.bind(model);
  const wakes = [], inputs = [], redirects = [];
  model.redirect = async (sessionKey, text, opts) => {
    redirects.push({ sessionKey, text, opts });
    return { ok: accept, code: accept ? undefined : 'no_active_run' };
  };
  model.generate = async (req, opts) => {
    if (req.generation.hermes_wake_turn) {
      wakes.push({ req, opts });
      await gate.promise;
      return { rawText: '内部信封不应直接发送' };
    }
    inputs.push(req);
    return generate(req, opts);
  };
  const c = buildTestContainer({
    modelAdapter: model,
    configOverrides: {
      decision: { debounceMs: 0, redirectAck: { enabled: false } },
      toolProgress: { enabled: true, privateWhitelist: ['10000001'], minIntervalMs: 0 },
      wakeDelivery: { enabled: true, delegationRelay: { graceMs: 0 } },
    },
    routes: {
      'GET http://127.0.0.1:8642/api/sessions': () => ({ body: { data: [{ id: sid, source: 'api_server', message_count: rows.length }] } }),
      ['GET http://127.0.0.1:8642/api/sessions/' + sid + '/messages']: () => ({ body: { session_id: actualId, data: rows } }),
    },
  });
  c.wakeCursorStore.setCursor(sid, 0, { messageCount: 0 });
  t.after(async () => { gate.resolve(); await flush(); c.cleanup(); });
  const sent = () => c.sender.dryRunLog.map(e => e.message);
  const poll = async () => { await c.wakeFlow.pollOnce(); await flush(); };
  return { c, gate, model, wakes, inputs, redirects, sent, poll, add };
}

test('当前 wake 接收主人 redirect，隐藏占位和补充行之后只推一次最终回复', async t => {
  const { c, gate, wakes, inputs, redirects, sent, poll, add } = setup(t, { accept: true });
  await poll();
  await c.inboundFlow.handleEvent(event);
  assert.equal(redirects.length, 1);
  assert.equal(redirects[0].sessionKey, key);
  assert.ok(redirects[0].text.includes(event.raw_message));
  assert.equal(wakes[0].req.stream, true);
  add('assistant', '', { display_kind: 'hidden' });
  add('user', redirects[0].text);
  add('assistant', '合并答复');
  gate.resolve();
  await flush(); await poll(); await poll();
  assert.equal(inputs.length, 0);
  assert.deepEqual(sent(), ['合并答复']);
});

test('wake 拒绝 redirect 后保留原消息，失败退出也能恢复前台生成', async t => {
  const { c, gate, inputs, redirects, sent, poll } = setup(t);
  await poll();
  await c.inboundFlow.handleEvent(event);
  assert.equal(c.sessionStore.getBuffer(key).pending.length, 1);
  assert.equal(inputs.length, 0);
  assert.equal(redirects.length, 1);
  assert.deepEqual(c.sessionStore.drainExpiredPending(120000, Date.now() + 180000), []);
  gate.reject(new Error('relay failed'));
  await until(() => sent().length > 0);
  assert.equal(inputs.length, 1);
  assert.ok(JSON.stringify(inputs[0].messages).includes(event.raw_message));
  assert.deepEqual(sent(), ['前台已收到']);
});

test('redirect 拒绝前 wake 已释放，入站仍会重新调度', async t => {
  const { c, gate, model, inputs, sent, poll } = setup(t);
  await poll();
  model.redirect = async () => {
    gate.resolve();
    await until(() => !c.sessionStore.isBusy(key));
    return { ok: false, code: 'no_active_run' };
  };
  await c.inboundFlow.handleEvent(event);
  await until(() => sent().length > 0);
  assert.equal(inputs.length, 1);
  assert.deepEqual(sent(), ['前台已收到']);
});

test('同页多批工具进度不覆盖，缺 ID 的同名工具结果不重复推送', async t => {
  const { c, sent, poll, add } = setup(t, { delegation: false });
  add('assistant', '', { tool_calls: [call] });
  add('tool', 'secret', { tool_name: 'terminal' });
  add('assistant', '', { tool_calls: [{ id: 'tool2', name: 'read_file' }] });
  add('tool', 'secret', { tool_name: 'read_file' });
  await poll();
  await until(() => !c.sessionSendQueue.isBusy('private:10000001'));
  await poll();
  assert.deepEqual(sent(), ['⏳ 正在调用 terminal…', '⏳ 正在调用 read_file…']);
  assert.equal(c.wakeCursorStore.getCursor(sid).lastRowId, 0);
});

test('最终回复与中间正文相同时只发一次，仍结算游标和引用', async t => {
  const { c, sent, poll, add } = setup(t, { delegation: false });
  const session = 'qq:private:10000001';
  c.wakeCursorStore.setAnchor(session, { messageId: '87654' });
  add('assistant', '检查完成', { display_kind: 'interim' });
  await poll();
  assert.equal(c.wakeCursorStore.getAnchor(session).messageId, '87654');
  add('assistant', '检查完成');
  await poll(); await poll(); await poll();
  assert.deepEqual(sent(), ['检查完成']);
  assert.equal(c.wakeCursorStore.getCursor(sid).lastRowId, 3);
  assert.equal(c.wakeCursorStore.isHandled(sid + '#1'), true);
  assert.equal(c.wakeCursorStore.getAnchor(session), null);
});

test('wake 正在发送时前台立即生成，输出等租约释放后只发送一次', async t => {
  const { c, inputs, sent } = setup(t);
  const lease = c.sessionSendQueue.tryAcquire('private:10000001', { owner: 'wake' });
  assert.ok(lease);
  try {
    await c.inboundFlow.handleEvent(event);
    await until(() => inputs.length === 1);
    assert.deepEqual(sent(), []);
  } finally {
    await lease.release();
  }
  await until(() => sent().length > 0);
  assert.deepEqual(sent(), ['前台已收到']);
});

test('wake SSE 工具即时发送，transcript 重放去重，steer 后仍投递最终回复', async t => {
  const { c, gate, wakes, sent, poll, add } = setup(t);
  await poll();
  const progress = wakes[0].opts?.onToolProgress;
  assert.equal(typeof progress, 'function');
  progress({ id: 'tool1', name: 'terminal', status: 'running' });
  progress({ id: 'tool1', name: 'terminal', status: 'completed', output: 'secret' });
  await flush();
  assert.deepEqual(sent(), ['⏳ 正在调用 terminal…']);
  await until(() => !c.sessionSendQueue.isBusy('private:10000001'));
  add('user', wakes[0].req.messages[0].content, { display_kind: 'internal_notification' });
  add('assistant', '我先检查一下', { tool_calls: [call] });
  add('tool', 'secret', { tool_call_id: call.id, tool_name: 'terminal' });
  await poll(); await poll(); await poll();
  assert.deepEqual(sent(), ['⏳ 正在调用 terminal…', '我先检查一下']);
  add('user', '补充内容', { display_kind: 'steer' });
  add('assistant', '已完成');
  gate.resolve();
  await flush(); await poll(); await poll();
  assert.deepEqual(sent(), ['⏳ 正在调用 terminal…', '我先检查一下', '已完成']);
});

test('Hermes 自唤醒按 transcript 逐步回推，工具前正文不能结算整轮', async t => {
  const { c, sent, poll, add } = setup(t, { delegation: false });
  add('assistant', '先检查', { tool_calls: JSON.stringify([call]), finish_reason: 'tool_calls' });
  await poll();
  assert.deepEqual(sent(), ['先检查', '⏳ 正在调用 terminal…']);
  await until(() => !c.sessionSendQueue.isBusy('private:10000001'));
  await poll(); await poll();
  add('tool', 'secret', { tool_call_id: call.id, tool_name: 'terminal' });
  add('assistant', '最终答复');
  await poll(); await poll(); await poll();
  assert.deepEqual(sent(), ['先检查', '⏳ 正在调用 terminal…', '最终答复']);
});

test('会话轮换后主人输入立即到达新会话，不注入旧 wake', async t => {
  const { c, model, inputs, redirects, sent, poll } = setup(t, { accept: true });
  await poll();
  await model.resetSession(key);
  await c.inboundFlow.handleEvent(event);
  await until(() => sent().length > 0);
  assert.equal(redirects.length, 0);
  assert.equal(inputs.length, 1);
});

test('发送租约等待期间第二条补充被拒绝，第一条回复和第二条输入都保留', async t => {
  const { c, inputs, sent } = setup(t);
  const lease = c.sessionSendQueue.tryAcquire('private:10000001', { owner: 'wake' });
  try {
    await c.inboundFlow.handleEvent(event);
    await until(() => inputs.length === 1);
    await c.inboundFlow.handleEvent({ ...event, message_id: 987654, raw_message: '第二条' });
    assert.equal(c.sessionStore.getBuffer(key).pending.length, 1);
    assert.deepEqual(sent(), []);
  } finally {
    await lease.release();
  }
  await until(() => inputs.length === 2 && sent().length === 2);
  assert.ok(JSON.stringify(inputs[1].messages).includes('第二条'));
});

test('流式 relay 真实适配器接收具名 SSE，压缩后的 redirect 只指向 live tip', async t => {
  const tip = 'compressed-tip';
  const { c, gate, model, sent, poll, add } = setup(t, { actualId: tip });
  const requests = [];
  const adapter = new OpenAiCompatibleAdapter({
    baseUrl: 'http://stub/v1', sessionHeader: 'X-Hermes-Session-Id',
    fetchImpl: async (url, options) => {
      requests.push({ url, session: options.headers['X-Hermes-Session-Id'], body: JSON.parse(options.body) });
      if (url.endsWith('/redirect')) return Response.json({ accepted: true });
      return new Response(new ReadableStream({
        async start(controller) {
          const send = text => controller.enqueue(new TextEncoder().encode(text));
          const tool = { tool: 'terminal', toolCallId: 'tool1', label: '[ASYNC DELEGATION COMPLETE — secret]' };
          for (const status of ['running', 'completed']) {
            send('event: hermes.tool.progress\ndata: ' + JSON.stringify({ ...tool, status }) + '\n\n');
          }
          await gate.promise;
          send('data: {"choices":[{"delta":{"content":"内部信封"}}]}\n\ndata: [DONE]\n\n');
          controller.close();
        },
      }));
    },
  });
  model.generate = adapter.generate.bind(adapter);
  model.redirect = adapter.redirect.bind(adapter);
  await poll();
  await until(() => sent().length > 0);
  assert.deepEqual(sent(), ['⏳ 正在调用 terminal…']);
  await c.inboundFlow.handleEvent(event);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].session, sid);
  assert.equal(requests[0].body.stream, true);
  assert.equal(requests[1].url, 'http://stub/v1/chat/redirect');
  assert.equal(requests[1].session, tip);
  add('user', requests[0].body.messages[0].content, { display_kind: 'internal_notification' });
  add('assistant', '保留的前缀');
  add('user', requests[1].body.text);
  add('assistant', '合并完成');
  add('user', '普通输入');
  add('assistant', '普通回复不得重复推送');
  await until(() => !c.sessionSendQueue.isBusy('private:10000001'));
  gate.resolve();
  await until(() => !c.wakeFlow.polling && !c.sessionStore.isBusy(key));
  await poll();
  assert.deepEqual(sent(), ['⏳ 正在调用 terminal…', '保留的前缀', '合并完成']);
});

test('工具阶段跨多跳保存回复锚点，隐藏行、信封、工具结果不进 QQ', async t => {
  const { c, sent, poll, add } = setup(t, { delegation: false });
  const session = 'qq:private:10000001';
  c.wakeCursorStore.setAnchor(session, { messageId: '87654' });
  add('assistant', '隐藏内部占位', { display_kind: 'hidden' });
  add('assistant', '[ASYNC DELEGATION COMPLETE — secret]', { tool_calls: [call] });
  add('tool', 'secret', { tool_call_id: 'tool1', tool_name: 'terminal' });
  await poll();
  await until(() => !c.sessionSendQueue.isBusy('private:10000001'));
  add('assistant', '再查一项', { display_kind: 'interim' });
  add('tool', 'secret', { tool_call_id: 'tool2', tool_name: 'read_file' });
  await poll(); await poll();
  assert.deepEqual(sent(), ['⏳ 正在调用 terminal…', '再查一项', '⏳ 正在调用 read_file…']);
  assert.equal(c.wakeCursorStore.getAnchor(session).messageId, '87654');
  assert.equal(c.wakeCursorStore.getCursor(sid).lastRowId, 0);
  await until(() => !c.sessionSendQueue.isBusy('private:10000001'));
  add('assistant', '完成');
  await poll(); await poll(); await poll();
  assert.equal(sent().length, 4);
  assert.match(sent().at(-1), /完成/);
  assert.equal(c.wakeCursorStore.getAnchor(session), null);
});
