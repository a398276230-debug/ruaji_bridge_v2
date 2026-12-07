import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandFlow } from '../../src/orchestration/command-flow.js';
import { HermesSessionApi } from '../../src/adapters/hermes/hermes-api.js';

function setup() {
  const calls = [], replies = [];
  let failure;
  const api = new HermesSessionApi({ baseUrl: 'http://fake/p/qq/v1', apiKey: 'test', fetchImpl: async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer test');
    const path = new URL(url).pathname;
    calls.push([init.method ?? 'GET', path, init.body && JSON.parse(init.body)]);
    if (failure) return Response.json({ error: { code: failure, message: 'secret upstream text' } }, { status: 404 });
    if (path.endsWith('/options')) return Response.json({ model: 'default-model', provider: 'nous', providers: [{ slug: 'nous', models: ['selected'] }] });
    if (path.endsWith('/default')) return Response.json({ model: 'selected', provider: 'nous' });
    return Response.json({ runtime: { model: 'selected', provider: 'nous', model_lock: 'confirmed' } });
  } });
  const flow = new CommandFlow({ hermesApi: api, modelRouter: { getSessionId: (key) => {
    assert.equal(key, 'private_123'); return 'qq_private_123_20261207_#02';
  } }, config: { identity: { ownerId: '123', adminIds: ['456'], adminCommands: '*' }, wake: {} } });
  flow._reply = (_inbound, text) => { replies.push(text); return { handled: true }; };
  return { calls, replies, fail: (x) => { failure = x; }, run: (text, userId = '123') => flow.handle({
    text, textOnly: text, userId, executionKey: 'private_123', messageType: 'private', flags: {},
  }) };
}

test('/model 走真实适配器协议：查询、切换、全局与清锁；保留 profile 前缀', async () => {
  const f = setup();
  await f.run('/model');
  assert.match(f.replies.at(-1), /selected.*会话锁定.*\n全局默认：default-model.*\n可选示例：nous:selected/);
  await f.run('/model selected');
  await f.run('/model nous:selected');
  await f.run('/model selected --provider=nous --effort high');
  await f.run('/model selected -g -p nous --reasoning=none');
  assert.match(f.replies.at(-1), /已有会话锁不变/);
  for (const arg of ['reset', '--reset', '--default']) await f.run(`/model ${arg}`);
  const session = '/p/qq/api/sessions/qq_private_123_20261207_%2302/model';
  assert.deepEqual(f.calls, [
    ['GET', '/p/qq/api/model/options', undefined], ['GET', session, undefined],
    ['POST', session, { model: 'selected' }], ['POST', session, { model: 'nous:selected' }],
    ['POST', session, { model: 'selected', provider: 'nous', model_options: { reasoning_effort: 'high' } }],
    ['POST', '/p/qq/api/model/default', { model: 'selected', provider: 'nous', model_options: { reasoning_effort: 'none' } }],
    ...Array.from({ length: 3 }, () => ['DELETE', session, undefined]),
  ]);
});

test('/model 仅主人可用；非法参数不请求；明确区分冷会话和旧版本接口', async () => {
  const f = setup();
  await f.run('/model selected -g', '456');
  await f.run('/model --reset', '789');
  for (const arg of ['--provider nous', 'a --reasoning', 'a --effort typo', 'a b', 'a --reset', 'a --wat', 'a -p=x -p=y']) {
    await f.run(`/model ${arg}`);
    assert.match(f.replies.at(-1), /\/model <模型>/);
  }
  assert.deepEqual(f.calls, []);
  f.fail('session_not_found');
  await f.run('/model selected');
  assert.match(f.replies.at(-1), /先正常对话/);
  f.fail('not_found');
  await f.run('/model --reset');
  assert.match(f.replies.at(-1), /版本未提供/);
  assert.doesNotMatch(f.replies.at(-1), /secret/);
});
