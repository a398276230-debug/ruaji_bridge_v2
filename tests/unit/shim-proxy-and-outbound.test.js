import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebServer } from '../../src/web/server.js';
import { CommandFlow } from '../../src/orchestration/command-flow.js';
import { SessionSendQueue } from '../../src/orchestration/session-send-queue.js';
import { createInboundMessage } from '../../src/contracts/messages.js';
import { buildNapcatPayload } from '../../src/adapters/napcat/outbound-builder.js';

const logger = { child() { return this; }, info() {}, debug() {}, warn() {}, error() {} };
const outboundPath = '/api/internal/shim/outbound';
const loopback = server => `http://127.0.0.1:${server.address().port}`;

async function mockHost(t, respond) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const call = { method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
    calls.push(call);
    res.setHeader('Content-Type', 'application/json');
    respond(call, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { calls, baseUrl: loopback(server) };
}

async function panel(t, baseUrl, deps = {}) {
  const web = new WebServer({ config: { paths: {}, unifiedHost: { baseUrl } }, logger, ...deps });
  const server = await web.listen(0, '127.0.0.1');
  t.after(() => web.close());
  const origin = loopback(server);
  const post = (data, headers) => fetch(origin + outboundPath, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json', ...headers },
  });
  return { web, origin, post };
}

test('管理面保留方法、编码路径、重复查询参数、正文和错误状态，双向过滤敏感头', async t => {
  const host = await mockHost(t, (call, res) => {
    res.writeHead(422, { 'set-cookie': 'session=mock', 'access-control-allow-origin': '*', 'x-api-key': 'mock' });
    res.end('{"ok":false,"error":"invalid_config","message":"参数错误"}');
  });
  const { origin } = await panel(t, host.baseUrl + '/');
  const path = 'plugins/%E7%A4%BA%E4%BE%8B/config?name=a%20b&name=c%26d';
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    const body = method === 'GET' ? undefined : '{ "value": 9007199254740993 }';
    const response = await fetch(`${origin}/api/shim/${path}`, { method, body, headers: {
      origin, 'content-type': 'application/json', authorization: 'Bearer mock', cookie: 'demo=mock',
      'x-api-key': 'mock', 'x-forwarded-for': '192.0.2.1', 'x-auth-token': 'mock',
    } });
    assert.equal(response.status, 422);
    assert.equal((await response.json()).error, 'invalid_config');
    for (const name of ['set-cookie', 'access-control-allow-origin', 'x-api-key']) assert.equal(response.headers.get(name), null);
    const call = host.calls.at(-1);
    assert.equal(call.path, `/api/v2/admin/${path}`);
    assert.equal(call.method, method);
    assert.equal(call.body, body ?? '');
    assert.equal(call.headers.host, new URL(host.baseUrl).host);
    for (const name of ['authorization', 'cookie', 'x-api-key', 'x-forwarded-for', 'x-auth-token', 'origin']) {
      assert.equal(call.headers[name], undefined);
    }
  }
});

test('管理面限制来源与目标，无重定向，旧 host 和 /plug 路由继续可用', async t => {
  const host = await mockHost(t, (call, res) => {
    if (call.path.startsWith('/api/v2/')) res.writeHead(302, { location: '/other' });
    res.end(JSON.stringify({ path: call.path }));
  });
  const { origin } = await panel(t, host.baseUrl);
  const url = origin + '/api/shim/overview';
  assert.equal((await fetch(url, { headers: { origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await fetch(origin + '/api/shim/a%2F..%2Ftest')).status, 400);
  const redirect = await fetch(url, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.has('location'), false);
  assert.equal(host.calls.length, 1);
  assert.equal((await (await fetch(origin + '/api/host/overview')).json()).path, '/api/v1/overview');
  assert.equal((await (await fetch(origin + '/plug/demo/page?a=2')).json()).path, '/plug/demo/page?a=2');
  const other = await panel(t, 'http://example.invalid:12345');
  assert.equal((await fetch(other.origin + '/api/shim/overview')).status, 403);
});

const sample = { mode: 'direct_send', targetType: 'group', targetId: '456', userId: '', pluginId: 'sample',
  correlationId: 'c1', origin: 'shim', text: 'hello', segments: [{ type: 'text', data: { text: 'hello' } }] };

test('回调只允许本机后端 POST，拒绝远端 socket、转发请求、错误目标与超限正文', async t => {
  const sent = [];
  const { web, origin, post } = await panel(t, '', { sender: { enqueue: msg => sent.push(msg) } });
  const req = { method: 'POST', url: outboundPath, headers: { host: 'localhost', 'x-forwarded-for': '127.0.0.1' },
    socket: { remoteAddress: '192.0.2.1' } };
  const res = { writeHead(status) { this.status = status; }, end() {} };
  await web._handle(req, res);
  assert.equal(res.status, 403);
  assert.equal((await post(sample, { 'x-forwarded-for': '192.0.2.1' })).status, 403);
  assert.equal((await post(sample, { origin })).status, 403);
  assert.equal((await fetch(origin + outboundPath)).status, 404);
  for (const bad of [{ mode: 'unknown' }, { targetType: 'other' }, { targetId: ' ' }, { segments: {} },
    { text: '', segments: [] }, { mode: 'proactive_turn', targetType: 'private', userId: '3' }]) {
    assert.equal((await post({ ...sample, ...bad })).status, 400);
  }
  assert.equal((await post({ ...sample, text: 'x'.repeat(1024 * 1024) })).status, 413);
  assert.equal(sent.length, 0);
});

test('direct_send 使用真实 SessionSendQueue，已有租约时只积压一次并保留来源和消息段', async t => {
  const sent = [];
  const sender = { enqueue: msg => sent.push(msg) };
  const sessionSendQueue = new SessionSendQueue({ sender, logger });
  const lease = sessionSendQueue.tryAcquire('group:456', { owner: 'reply' });
  const { post } = await panel(t, '', { sender, sessionSendQueue });
  const result = await (await post(sample)).json();
  assert.equal(result.ok, true);
  assert.equal(sent.length, 0);
  await lease.release();
  assert.equal(sent.length, 1);
  const [out] = sent;
  assert.equal(out.txId, result.txId);
  assert.equal(out.sessionId, 'qq:group:456');
  assert.equal(out.correlationId, 'c1');
  assert.deepEqual(out.segments, sample.segments);
  assert.equal(out.metadata.origin, 'shim');
  assert.equal(out.metadata.pluginId, 'sample');
  assert.deepEqual(buildNapcatPayload(out), { isGroup: true, targetId: '456', message: 'hello' });
});

test('禁用输出互斥时私聊直发走 Sender，只有 segments 也能构造正文', async t => {
  const sent = [];
  const { post } = await panel(t, '', { sessionSendQueue: null, sender: { enqueue: msg => sent.push(msg) } });
  assert.equal((await (await post({ ...sample, targetType: 'private', text: '' })).json()).ok, true);
  assert.equal(sent[0].sessionId, 'qq:private:456');
  assert.equal(buildNapcatPayload(sent[0]).message, 'hello');
});

test('proactive_turn 映射群聊参数，向 HttpCallbacks 返回忙碌、频控和接受结果', async t => {
  const calls = [];
  let outcome;
  const { post } = await panel(t, '', { inboundFlow: { async handleProactive(args) { calls.push(args); return outcome; } } });
  for (const reason of ['busy', 'rate_limited', undefined]) {
    outcome = { accepted: !reason, reason };
    const result = await (await post({ ...sample, mode: 'proactive_turn', userId: '123', nickname: 'test' })).json();
    assert.equal(result.ok, !reason);
    assert.equal(result.reason, reason);
    assert.deepEqual(calls.at(-1), { groupId: '456', userId: '123', nickname: 'test', message: 'hello', messageId: 'c1' });
  }
});

function commands(baseUrl) {
  const identity = { ownerId: '1', adminIds: ['2'], botName: '瑞姬' };
  const sent = [];
  const flow = new CommandFlow({ config: { identity, unifiedHost: { baseUrl } }, logger,
    sender: { enqueue: msg => sent.push(msg) } });
  const run = (text, userId = '3', flags) => flow.handle(createInboundMessage({
    text, userId, flags, groupId: '456', messageType: 'group', messageId: 'm1',
  }));
  return { flow, identity, sent, run };
}

test('动态指令合并并发查表，识别别名和完整子命令，实时检查身份、父组及未知权限', async t => {
  const rows = [
    { command: 'hello', aliases: ['hi'], permission: 'member' },
    { command: 'ops', aliases: ['o'], permission: 'all', group: true },
    { command: 'ops plus', aliases: ['o p'], permission: 'admin' },
    { command: 'restricted', group: true, permission: 'owner' },
    { command: 'restricted child', permission: 'member' },
    { command: 'unknownRole', permission: 'unexpected' },
    { command: 'stop', permission: 'member' },
  ];
  const host = await mockHost(t, (call, res) => {
    if (call.path === '/api/v1/commands') return res.end(JSON.stringify({ ok: true, commands: rows }));
    res.end(JSON.stringify({ ok: true, replySegments: sample.segments }));
  });
  const { run, identity, sent } = commands(host.baseUrl);
  assert.equal((await run('/hi', '3', { isAtOthers: true })).handled, false);
  await run('/stop');
  await run('/stop extra');
  assert.equal(host.calls.length, 0);
  await Promise.all([run('瑞姬 /hi 42'), run('#hello')]);
  assert.equal(host.calls.filter(c => c.method === 'GET').length, 1);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].text, 'hello');
  assert.deepEqual(sent[0].segments, sample.segments);
  assert.equal(sent[0].metadata.origin, 'shim');
  await run('/o p 4', '3', { isOwner: true });
  await run('/restricted child', '2');
  await run('/unknownRole');
  await run('/hithere');
  assert.equal((await run('/missing', '1')).handled, false);
  assert.equal(host.calls.length, 3);
  await run('/o p 4', '2', { isOwner: true });
  const execution = host.calls.at(-1);
  assert.equal(execution.path, '/api/v1/commands/execute');
  assert.equal(execution.method, 'POST');
  const body = JSON.parse(execution.body);
  assert.equal(body.command, '/o p 4');
  assert.equal(body.text, '/o p 4');
  assert.equal(body.flags.isCommand, true);
  assert.equal(body.flags.role, 'admin');
  assert.equal(body.flags.isOwner, false);
  identity.adminIds = [];
  await run('/o p 4', '2');
  assert.equal(host.calls.length, 4);
  await run('/restricted child', '1');
  assert.equal(sent.length, 4);
});

test('命令表过期后刷新失败会撤销旧权限，旧宿主短时负缓存，命令失败不转模型', async t => {
  let available = true;
  const host = await mockHost(t, (call, res) => {
    if (available && call.method === 'GET') {
      return res.end(JSON.stringify({ ok: true, commands: [{ command: 'demo', permission: 'member' }] }));
    }
    res.writeHead(404);
    res.end('{"ok":false,"reply":"internal"}');
  });
  const { flow, run, sent } = commands(host.baseUrl);
  assert.equal((await run('/demo', '1')).handled, true);
  assert.equal(sent.length, 0);
  available = false;
  flow.commandCache.expiresAt = 0;
  assert.equal((await run('/demo')).handled, true);
  assert.equal((await run('/demo', '1')).handled, false);
  assert.deepEqual(host.calls.map(c => c.method), ['GET', 'POST', 'GET']);
});

test('命令表刷新后使用新权限，私聊回复保留原目标，失败时不重发', async t => {
  let permission = 'member';
  const host = await mockHost(t, (call, res) => {
    if (call.method === 'GET') {
      res.end(JSON.stringify({ ok: true, commands: [{ command: 'demo', aliases: ['sample'], permission }] }));
    } else {
      res.end(JSON.stringify({ ok: true, reply: 'result' }));
    }
  });
  const { flow, sent } = commands(host.baseUrl);
  const run = () => flow.handle(createInboundMessage({ text: '/sample', messageType: 'private', userId: '3' }));
  await run();
  assert.equal(JSON.parse(host.calls[1].body).isPrivate, true);
  assert.deepEqual(sent[0].target, { type: 'private', id: '3' });
  assert.equal(sent[0].text, 'result');
  permission = 'admin';
  flow.commandCache.expiresAt = 0;
  await run();
  assert.deepEqual(host.calls.map(c => c.method), ['GET', 'POST', 'GET']);
  assert.equal(sent.length, 1);
});

test('回调依赖未就绪或异常时返回明确错误，不回显内部信息或重复入队', async t => {
  const { web, post } = await panel(t, '');
  assert.equal((await post(sample)).status, 503);
  assert.equal((await post({ ...sample, mode: 'proactive_turn', userId: '123' })).status, 503);
  let attempts = 0;
  web.c.sessionSendQueue = { enqueue() { attempts++; throw new Error('private detail'); } };
  web.c.sender = { enqueue() { attempts++; } };
  const response = await post(sample);
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /private detail/);
  assert.equal(attempts, 1);
});
