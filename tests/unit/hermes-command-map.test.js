import test from 'node:test';
import assert from 'node:assert/strict';

import { CommandFlow } from '../../src/orchestration/command-flow.js';
import { HermesSessionApi } from '../../src/adapters/hermes/hermes-api.js';
import { createInboundMessage } from '../../src/contracts/messages.js';
import { normalizeHermesCommandName, splitSlashCommand } from '../../src/core/hermes-command-map.js';
import { createTestLogger } from '../helpers.js';

const logger = createTestLogger();

function createHarness({ adminCommands = [], hermesAdminCommands = [], dynamicCommands = null, execHandler = null } = {}) {
  const apiCalls = [];
  const queueCalls = [];
  let resetCalls = 0;

  const api = new HermesSessionApi({
    baseUrl: 'http://fake-hermes/v1',
    apiKey: 'bridge-test-token',
    fetchImpl: async (url, init = {}) => {
      assert.equal(init.headers.Authorization, 'Bearer bridge-test-token');
      const parsedUrl = new URL(url);
      const body = init.body ? JSON.parse(init.body) : undefined;
      apiCalls.push({ method: init.method ?? 'GET', path: parsedUrl.pathname, body });

      if (parsedUrl.pathname === '/api/commands') {
        if (dynamicCommands === '404') {
          return Response.json({ error: { message: 'Not Found' } }, { status: 404 });
        }
        return Response.json({
          ok: true,
          commands: dynamicCommands ?? [
            { name: 'refresh-prompts', telegram_name: 'refresh_prompts', aliases: [], permission: 'admin', source: 'builtin', api_supported: true },
            { name: 'status', telegram_name: 'status', aliases: [], permission: 'admin', source: 'builtin', api_supported: true },
            { name: 'reload', telegram_name: 'reload', aliases: [], permission: 'owner', source: 'builtin', api_supported: true },
            { name: 'ctx-flush', telegram_name: 'ctx_flush', aliases: [], permission: 'admin', source: 'context_engine', api_supported: true },
            { name: 'custom-plugin-op', telegram_name: 'custom_plugin_op', aliases: [], permission: 'owner', source: 'plugin', api_supported: true },
          ],
        });
      }

      if (parsedUrl.pathname === '/api/commands/execute') {
        if (execHandler) return execHandler(body);
        return Response.json({
          ok: true,
          type: 'exec',
          command: body.command.split(/\s+/)[0].replace(/^\//, ''),
          reply: `executed:${body.command} [AFF:+5|测试]`,
        });
      }

      return Response.json({ error: { message: 'unexpected route' } }, { status: 500 });
    },
  });

  const sessionSendQueue = {
    enqueue: (laneKey, outbound, opts) => {
      queueCalls.push({ laneKey, text: outbound.text, metadata: outbound.metadata, opts });
      return true;
    },
    enqueueImmediate: (laneKey, outbound, opts) => {
      queueCalls.push({ laneKey, text: outbound.text, metadata: outbound.metadata, opts, immediate: true });
      return true;
    },
  };

  const modelRouter = {
    getSessionId: (execKey) => `qq_${execKey}_20261226`,
    resetSession: async (execKey) => {
      resetCalls += 1;
      return `qq_${execKey}_20261226_#02`;
    },
  };

  const config = {
    identity: {
      ownerId: '3054039169',
      adminIds: ['20002'],
      adminCommands,
      hermesAdminCommands,
      robotId: '99999',
      botName: '瑞姬',
    },
  };

  const flow = new CommandFlow({
    hermesApi: api,
    modelRouter,
    sessionSendQueue,
    config,
    logger,
  });

  const send = (text, { userId = '3054039169', messageType = 'group', groupId = '888001' } = {}) => {
    const inbound = createInboundMessage({
      text,
      userId,
      groupId: messageType === 'group' ? groupId : undefined,
      messageType,
      executionKey: messageType === 'group' ? `group_${groupId}` : `private_${userId}`,
    });
    return flow.handle(inbound);
  };

  return { flow, apiCalls, queueCalls, getResetCalls: () => resetCalls, send };
}

test('Telegram 下划线与 Hermes 连字符命名双向归一', () => {
  assert.equal(normalizeHermesCommandName('/refresh_prompts'), 'refresh-prompts');
  assert.equal(normalizeHermesCommandName('/refresh-prompts@ruaji_bot'), 'refresh-prompts');
  assert.equal(normalizeHermesCommandName('/CTX_FLUSH'), 'ctx-flush');
  assert.deepEqual(splitSlashCommand('/refresh_prompts all'), {
    rawName: 'refresh_prompts',
    normalizedName: 'refresh-prompts',
    args: 'all',
  });
});

test('主人执行 /refresh-prompts、/refresh_prompts 与动态插件命令：走 SessionSendQueue 并经过 stripAffTags 清洗', async () => {
  const h = createHarness();

  const r1 = await h.send('瑞姬 /refresh_prompts', { messageType: 'private' });
  assert.equal(r1.handled, true);
  assert.equal(h.apiCalls.at(-1).path, '/api/commands/execute');
  assert.equal(h.apiCalls.at(-1).body.command, '/refresh-prompts');
  assert.equal(h.apiCalls.at(-1).body.session_id, 'qq_private_3054039169_20261226');
  assert.equal(h.apiCalls.at(-1).body.session_key, 'qq:private:3054039169');
  assert.equal(h.apiCalls.at(-1).body.actor.role, 'owner');
  assert.equal(h.queueCalls.at(-1).laneKey, 'private:3054039169');
  assert.equal(h.queueCalls.at(-1).text, 'executed:/refresh-prompts', '必须剥离 [AFF:+5|测试] 标签');

  // 动态发现的自定义插件命令（带下划线写法）无需硬编码即可映射
  const r2 = await h.send('/custom_plugin_op --verbose');
  assert.equal(r2.handled, true);
  assert.equal(h.apiCalls.at(-1).body.command, '/custom-plugin-op --verbose');
  assert.equal(h.queueCalls.at(-1).laneKey, 'group:888001');
  assert.equal(h.queueCalls.at(-1).text, 'executed:/custom-plugin-op --verbose');
});

test('严格权限门禁：普通群友零放行；管理员仅限显式授权的单会话安全指令且禁止 all/--session 提权', async () => {
  const h = createHarness({ adminCommands: ['/refresh-prompts'], hermesAdminCommands: ['/status'] });

  // 1. 普通群友（member: 90009）一律静默拒绝，不向 Hermes 发任何请求
  for (const cmd of ['/refresh-prompts', '/refresh_prompts', '/refresh-prompts all', '/status', '/ctx-flush', '/reload']) {
    const res = await h.send(cmd, { userId: '90009' });
    assert.equal(res.handled, true);
  }
  assert.equal(h.apiCalls.filter((c) => c.path === '/api/commands/execute').length, 0);
  assert.equal(h.queueCalls.length, 0);

  // 2. 管理员（20002）已获授 /refresh-prompts：单会话放行，但 all 与 --session 被拦截
  await h.send('/refresh_prompts', { userId: '20002' });
  assert.equal(h.apiCalls.filter((c) => c.path === '/api/commands/execute').length, 1);
  assert.equal(h.apiCalls.at(-1).body.actor.role, 'admin');

  const beforeExec = h.apiCalls.filter((c) => c.path === '/api/commands/execute').length;
  await h.send('/refresh-prompts all', { userId: '20002' });
  assert.equal(h.apiCalls.filter((c) => c.path === '/api/commands/execute').length, beforeExec, 'all 不得穿透到后端');
  assert.match(h.queueCalls.at(-1).text, /仅限主人/);

  await h.send('/refresh-prompts --session qq_other', { userId: '20002' });
  assert.equal(h.apiCalls.filter((c) => c.path === '/api/commands/execute').length, beforeExec);
  assert.match(h.queueCalls.at(-1).text, /仅限主人/);

  // 3. 管理员已获授 /status -> 放行；未获授 /reload（主人级）-> 静默拒绝
  await h.send('/status', { userId: '20002' });
  assert.equal(h.apiCalls.at(-1).body.command, '/status');

  const beforeReload = h.apiCalls.filter((c) => c.path === '/api/commands/execute').length;
  await h.send('/reload', { userId: '20002' });
  assert.equal(h.apiCalls.filter((c) => c.path === '/api/commands/execute').length, beforeReload);
});

test('冲突优先级与平台边界：/new 与 /reset 走桥接本地轮换，不支持的 /branch 返回中文提示，未知斜杠保持原语义', async () => {
  const h = createHarness();

  await h.send('/new');
  assert.equal(h.getResetCalls(), 1);

  // Hermes 中 /reset 是 /new 别名：由桥接本地接管轮换，防止桥接与 Hermes 会话 ID 脱节
  await h.send('/reset');
  assert.equal(h.getResetCalls(), 2);

  // 不支持在 HTTP 桥接执行的 /branch 返回明确中文说明，不误送进 LLM 聊天
  await h.send('/branch test-fork');
  assert.match(h.queueCalls.at(-1).text, /\/new/);

  // 完全未知的非 Hermes 斜杠词：主人保持 handled:false 放行给对话链路，非主人静默拦截
  const ownerUnknown = await h.send('/not_a_hermes_cmd_xyz');
  assert.deepEqual(ownerUnknown, { handled: false, command: null });
  const memberUnknown = await h.send('/not_a_hermes_cmd_xyz', { userId: '90009' });
  assert.equal(memberUnknown.handled, true);
});

test('网关尚未重启（404）时优雅提示且绝不泄露上游内部报文', async () => {
  const h = createHarness({
    dynamicCommands: '404',
    execHandler: () => Response.json(
      { error: { message: 'internal http://127.0.0.1:8646 secret trace' } },
      { status: 404 },
    ),
  });

  await h.send('/ctx_flush');
  assert.match(h.queueCalls.at(-1).text, /尚未重启加载原生指令接口/);
  assert.doesNotMatch(h.queueCalls.at(-1).text, /secret|8646/);
});
