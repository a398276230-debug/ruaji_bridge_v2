import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PiSessionStore } from '../../src/storage/pi-session-store.js';
import { ProcessProbe, parsePiCommandLine } from '../../src/adapters/pi/process-probe.js';
import { CommandFlow } from '../../src/orchestration/command-flow.js';
import { COMMANDS, commandCatalog, findCommand, normalizeAdminCommands } from '../../src/core/command-registry.js';
import { canUseCommand, getIdentityRole } from '../../src/core/permission-policy.js';
import { createInboundMessage } from '../../src/contracts/messages.js';
import { createTestLogger } from '../helpers.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const TEST_SCRATCH_BASE = path.join(ROOT, 'roming', 'pi_cmd_20261129');

function createScratchDir(prefix = 'fixture_') {
  fs.mkdirSync(TEST_SCRATCH_BASE, { recursive: true });
  return fs.mkdtempSync(path.join(TEST_SCRATCH_BASE, prefix));
}

function writeJsonlFixture(dir, slug, filename, lines, trailingPartial = '') {
  const targetDir = path.join(dir, slug);
  fs.mkdirSync(targetDir, { recursive: true });
  const filePath = path.join(targetDir, filename);
  const body = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') +
    (trailingPartial ? `\n${trailingPartial}` : '\n');
  fs.writeFileSync(filePath, body, 'utf8');
  return filePath;
}

function createHarness({ sessionsRoot, rootDir, piConfig = {}, identityOverrides = {}, processes = [] }) {
  const sent = [];
  const sender = {
    enqueue: (msg) => sent.push(msg),
  };
  const identity = {
    ownerId: '10001',
    adminIds: ['20002'],
    adminCommands: [],
    robotId: '99999',
    botName: '瑞姬',
    ...identityOverrides,
  };
  const config = {
    identity,
    paths: {
      rootDir: rootDir || sessionsRoot,
      receivedFilesDir: path.join(rootDir || sessionsRoot, 'received_files'),
    },
    pi: {
      enabled: true,
      sessionsRoot,
      cacheTtlMs: 0,
      activeWindowMs: 300000,
      maxSegments: 5,
      maxSegmentLength: 900,
      ...piConfig,
    },
  };
  const piSessionStore = new PiSessionStore({
    sessionsRoot,
    cacheTtlMs: 0,
    activeWindowMs: config.pi.activeWindowMs,
    logger: createTestLogger(),
  });
  const piProcessProbe = new ProcessProbe({
    cacheTtlMs: 0,
    execFileImpl: (_cmd, _args, _opts, cb) => {
      cb(null, JSON.stringify(processes), '');
    },
    logger: createTestLogger(),
  });
  const flow = new CommandFlow({
    config,
    sender,
    piSessionStore,
    piProcessProbe,
    logger: createTestLogger(),
  });
  return { flow, sent, config, piSessionStore, piProcessProbe };
}

function makeInbound(text, userId = '10001') {
  return createInboundMessage({
    text,
    userId,
    groupId: '88888',
    messageType: 'group',
  });
}

test('权限与目录校验：owner 默认可用，admin 需 adminCommands 授权，member 拒绝，commandCatalog 包含 /pi', async () => {
  const catalog = commandCatalog();
  const piEntry = catalog.find((c) => c.id === '/pi');
  assert.ok(piEntry, 'commandCatalog() 必须包含 /pi');
  assert.equal(piEntry.adminGrantable, true, '/pi 必须设置 adminGrantable: true');
  assert.equal(piEntry.memberAllowed, false, '/pi 绝不能开启 memberAllowed');

  assert.equal(findCommand('/pi')?.id, '/pi');
  assert.equal(findCommand('/pi list 5')?.id, '/pi');
  assert.equal(findCommand('/pi watch 01a15e74')?.id, '/pi');
  assert.equal(findCommand('/pi 01a15e74')?.id, '/pi');
  assert.deepEqual(normalizeAdminCommands(['/pi', '/new']), ['/pi']);

  const identityNoGrant = { ownerId: '10001', adminIds: ['20002'], adminCommands: [] };
  const identityWithGrant = { ownerId: '10001', adminIds: ['20002'], adminCommands: ['/pi'] };

  assert.equal(canUseCommand(getIdentityRole('10001', identityNoGrant), '/pi', identityNoGrant), true);
  assert.equal(canUseCommand(getIdentityRole('20002', identityNoGrant), '/pi', identityNoGrant), false);
  assert.equal(canUseCommand(getIdentityRole('20002', identityWithGrant), '/pi', identityWithGrant), true);
  assert.equal(canUseCommand(getIdentityRole('30003', identityWithGrant), '/pi', identityWithGrant), false);

  const scratch = createScratchDir('perm_');
  try {
    const { flow, sent, config } = createHarness({ sessionsRoot: scratch, rootDir: scratch });

    // 1. 普通群成员调用被拒（静默拦截，不产生发送）
    const memberRes = await flow.handle(makeInbound('/pi help', '30003'));
    assert.equal(memberRes.handled, true);
    assert.equal(sent.length, 0);

    // 2. 未授权管理员调用被拒
    const adminDeniedRes = await flow.handle(makeInbound('/pi help', '20002'));
    assert.equal(adminDeniedRes.handled, true);
    assert.equal(sent.length, 0);

    // 3. 授权管理员后可正常使用全部 /pi 子命令
    config.identity.adminCommands = ['/pi'];
    const adminAllowedRes = await flow.handle(makeInbound('/pi help', '20002'));
    assert.equal(adminAllowedRes.handled, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /只读监控命令帮助/);

    // 4. Owner 默认可用
    const ownerRes = await flow.handle(makeInbound('/pi help', '10001'));
    assert.equal(ownerRes.handled, true);
    assert.equal(sent.length, 2);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('正常 stop 回复提取 + 末尾残缺半行 JSON 容错', async () => {
  const scratch = createScratchDir('stop_partial_');
  try {
    const sessionId = '0195f100-aaaa-7000-8000-111122223333';
    writeJsonlFixture(
      scratch,
      '--F--project-alpha--',
      `2026-11-29T10-00-00-000Z_${sessionId}.jsonl`,
      [
        { type: 'session', version: 3, id: sessionId, timestamp: '2026-11-29T10:00:00.000Z', cwd: 'F:/work/project-alpha' },
        { type: 'model_change', id: 'm1', timestamp: '2026-11-29T10:00:01.000Z', provider: 'cpa-openai', modelId: 'gemini-4-neon' },
        {
          type: 'message',
          id: 'msg1',
          timestamp: '2026-11-29T10:00:02.000Z',
          message: { role: 'user', content: [{ type: 'text', text: '请检查模块状态' }] },
        },
        {
          type: 'message',
          id: 'msg2',
          timestamp: '2026-11-29T10:00:05.000Z',
          message: {
            role: 'assistant',
            model: 'gemini-4-neon',
            provider: 'cpa-openai',
            stopReason: 'stop',
            content: [
              { type: 'thinking', thinking: 'internal thought' },
              { type: 'text', text: '第一段结论：模块状态正常。' },
              { type: 'text', text: '第二段结论：所有测试均已通过。' },
            ],
          },
        },
      ],
      '{"type":"message","id":"msg_incomplete","message":{"role":"assistant","content":[{"type":"text","text":"正在写一半被截断',
    );

    const { flow, sent } = createHarness({ sessionsRoot: scratch, rootDir: scratch });
    await flow.handle(makeInbound('/pi 0195f100'));

    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /0195f100/);
    assert.match(sent[0].text, /project-alpha/);
    assert.match(sent[0].text, /gemini-4-neon/);
    assert.match(sent[0].text, /已停笔/);
    assert.match(sent[0].text, /第一段结论：模块状态正常。/);
    assert.match(sent[0].text, /第二段结论：所有测试均已通过。/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('最后一轮仅有 toolCall (stopReason: toolUse) 时的状态标注与阶段性文本兜底', async () => {
  const scratch = createScratchDir('tooluse_');
  try {
    const sessionId = '0195f200-bbbb-7000-8000-444455556666';
    writeJsonlFixture(
      scratch,
      '--F--ruaji-bridge-v2--',
      `2026-11-29T10-10-00-000Z_${sessionId}.jsonl`,
      [
        { type: 'session', version: 3, id: sessionId, timestamp: '2026-11-29T10:10:00.000Z', cwd: 'F:/hermescache/hermes-workspace/ruaji_bridge_v2' },
        {
          type: 'message',
          id: 'u1',
          timestamp: '2026-11-29T10:10:01.000Z',
          message: { role: 'user', content: [{ type: 'text', text: '开始重构存储模块' }] },
        },
        {
          type: 'message',
          id: 'a1',
          timestamp: '2026-11-29T10:10:03.000Z',
          message: {
            role: 'assistant',
            model: 'gemini-4-argon',
            stopReason: 'toolUse',
            content: [
              { type: 'text', text: '已完成初步扫描，正在读取配置文件并执行单测。' },
              { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'src/core/config.js' } },
            ],
          },
        },
        {
          type: 'message',
          id: 'tr1',
          timestamp: '2026-11-29T10:10:04.000Z',
          message: { role: 'toolResult', toolCallId: 'tc1', content: [{ type: 'text', text: 'ok' }] },
        },
        {
          type: 'message',
          id: 'a2',
          timestamp: '2026-11-29T10:10:06.000Z',
          message: {
            role: 'assistant',
            model: 'gemini-4-argon',
            stopReason: 'toolUse',
            content: [
              { type: 'toolCall', id: 'tc2', name: 'bash', arguments: { command: 'npm test' } },
              { type: 'toolCall', id: 'tc3', name: 'edit', arguments: { path: 'src/index.js' } },
            ],
          },
        },
      ],
    );

    const { flow, sent } = createHarness({ sessionsRoot: scratch, rootDir: scratch });
    await flow.handle(makeInbound('/pi watch 0195f200'));

    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /执行中（正在调用工具：bash, edit）/);
    assert.match(sent[0].text, /最近一次阶段性回复/);
    assert.match(sent[0].text, /已完成初步扫描，正在读取配置文件并执行单测。/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('stopReason: error 与 aborted 报错状态及原因明确标注', async () => {
  const scratch = createScratchDir('errors_');
  try {
    const errSessionId = '0195f300-cccc-7000-8000-777788889999';
    const abortSessionId = '0195f400-dddd-7000-8000-000011112222';

    writeJsonlFixture(
      scratch,
      '--F--err-proj--',
      `2026-11-29T10-20-00-000Z_${errSessionId}.jsonl`,
      [
        { type: 'session', version: 3, id: errSessionId, timestamp: '2026-11-29T10:20:00.000Z', cwd: 'F:/work/err-proj' },
        {
          type: 'message',
          id: 'a_err',
          timestamp: '2026-11-29T10:20:05.000Z',
          message: {
            role: 'assistant',
            model: 'gemini-4-argon',
            stopReason: 'error',
            errorMessage: '429 Too Many Requests: rate limit exceeded',
            content: [],
          },
        },
      ],
    );

    writeJsonlFixture(
      scratch,
      '--F--abort-proj--',
      `2026-11-29T10-25-00-000Z_${abortSessionId}.jsonl`,
      [
        { type: 'session', version: 3, id: abortSessionId, timestamp: '2026-11-29T10:25:00.000Z', cwd: 'F:/work/abort-proj' },
        {
          type: 'message',
          id: 'a_abort',
          timestamp: '2026-11-29T10:25:05.000Z',
          message: {
            role: 'assistant',
            model: 'gpt-5.4',
            stopReason: 'aborted',
            errorMessage: 'User cancelled generation',
            content: [{ type: 'text', text: '半途输出的内容' }],
          },
        },
      ],
    );

    const { flow, sent } = createHarness({ sessionsRoot: scratch, rootDir: scratch });

    await flow.handle(makeInbound('/pi 0195f300'));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /报错：429 Too Many Requests: rate limit exceeded/);

    await flow.handle(makeInbound('/pi 0195f400'));
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /已中止：User cancelled generation/);
    assert.match(sent[1].text, /半途输出的内容/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('短 ID 前缀匹配与歧义候选提示', async () => {
  const scratch = createScratchDir('ambiguous_');
  try {
    const id1 = '0195f500-1111-7000-8000-aaaaaaaaaaaa';
    const id2 = '0195f500-2222-7000-8000-bbbbbbbbbbbb';

    writeJsonlFixture(
      scratch,
      '--F--proj-1--',
      `2026-11-29T11-00-00-000Z_${id1}.jsonl`,
      [
        { type: 'session', version: 3, id: id1, timestamp: '2026-11-29T11:00:00.000Z', cwd: 'F:/work/proj-1' },
        {
          type: 'message',
          id: 'm1',
          timestamp: '2026-11-29T11:00:02.000Z',
          message: { role: 'assistant', model: 'gemini-4-neon', stopReason: 'stop', content: [{ type: 'text', text: '会话一回复' }] },
        },
      ],
    );

    writeJsonlFixture(
      scratch,
      '--F--proj-2--',
      `2026-11-29T11-01-00-000Z_${id2}.jsonl`,
      [
        { type: 'session', version: 3, id: id2, timestamp: '2026-11-29T11:01:00.000Z', cwd: 'F:/work/proj-2' },
        {
          type: 'message',
          id: 'm2',
          timestamp: '2026-11-29T11:01:02.000Z',
          message: { role: 'assistant', model: 'gemini-4-neon', stopReason: 'stop', content: [{ type: 'text', text: '会话二回复' }] },
        },
      ],
    );

    const { flow, sent } = createHarness({ sessionsRoot: scratch, rootDir: scratch });

    // 共同 8 位前缀 0195f500 触发歧义提示
    await flow.handle(makeInbound('/pi 0195f500'));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /命中 2 个会话/);
    assert.match(sent[0].text, /0195f500-111/);
    assert.match(sent[0].text, /0195f500-222/);

    // 补长前缀 0195f500-2222 唯一命中会话二
    await flow.handle(makeInbound('/pi 0195f500-2222'));
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /会话二回复/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('超长回复分段截断保护 (maxSegments=5, maxSegmentLength=900) 及 /pi raw <id> 写入 received_files/', async () => {
  const scratch = createScratchDir('long_raw_');
  try {
    const sessionId = '0195f600-eeee-7000-8000-cccccccccccc';
    // 构造超过 5 * 900 = 4500 字的超长回复
    const longParagraphs = Array.from({ length: 40 }, (_, i) =>
      `第 ${i + 1} 节详细审计结论：该段包含完整的架构核查记录与流水线状态数据，确保单轮总字数远超五段九百字阈值。`.repeat(4),
    ).join('\n');

    writeJsonlFixture(
      scratch,
      '--F--long-proj--',
      `2026-11-29T11-30-00-000Z_${sessionId}.jsonl`,
      [
        { type: 'session', version: 3, id: sessionId, timestamp: '2026-11-29T11:30:00.000Z', cwd: 'F:/work/long-proj' },
        {
          type: 'message',
          id: 'm_long',
          timestamp: '2026-11-29T11:30:10.000Z',
          message: {
            role: 'assistant',
            model: 'gemini-4-argon',
            stopReason: 'stop',
            content: [{ type: 'text', text: longParagraphs }],
          },
        },
      ],
    );

    const { flow, sent } = createHarness({
      sessionsRoot: scratch,
      rootDir: scratch,
      piConfig: { maxSegments: 5, maxSegmentLength: 900 },
    });

    await flow.handle(makeInbound('/pi 0195f600'));
    assert.equal(sent.length, 5, '超出 maxSegments 时必须严格截断为 5 段');
    for (const msg of sent) {
      assert.ok(msg.text.length <= 900, `每段长度不得超过 900，实际=${msg.text.length}`);
    }
    const lastSegText = sent[sent.length - 1].text;
    assert.match(lastSegText, /\/pi raw 0195f600/);
    assert.match(lastSegText, /received_files\/pi_0195f600\.md/);

    // 执行 /pi raw 0195f600 验证落盘
    sent.length = 0;
    await flow.handle(makeInbound('/pi raw 0195f600'));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /received_files\/pi_0195f600\.md/);

    const expectedFile = path.join(scratch, 'received_files', 'pi_0195f600.md');
    assert.ok(fs.existsSync(expectedFile), '落盘文件 received_files/pi_0195f600.md 必须存在');
    const savedContent = fs.readFileSync(expectedFile, 'utf8');
    assert.ok(savedContent.includes('第 40 节详细审计结论'), '落盘文件必须包含未被截断的完整末尾正文');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('/pi 概览、/pi list、/pi last、/pi tail 与进程探测解析', async () => {
  const scratch = createScratchDir('subcmds_');
  try {
    const idOld = '0195f700-1111-7000-8000-111111111111';
    const idNew = '0195f800-2222-7000-8000-222222222222';

    const fOld = writeJsonlFixture(
      scratch,
      '--F--old-proj--',
      `2026-11-29T09-00-00-000Z_${idOld}.jsonl`,
      [
        { type: 'session', version: 3, id: idOld, timestamp: '2026-11-29T09:00:00.000Z', cwd: 'F:/work/old-proj' },
        {
          type: 'message',
          id: 'u1',
          timestamp: '2026-11-29T09:00:01.000Z',
          message: { role: 'user', content: [{ type: 'text', text: '旧会话问题' }] },
        },
        {
          type: 'message',
          id: 'a1',
          timestamp: '2026-11-29T09:00:02.000Z',
          message: { role: 'assistant', model: 'gpt-5.4', stopReason: 'stop', content: [{ type: 'text', text: '旧会话回答' }] },
        },
      ],
    );
    const oldTime = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(fOld, oldTime, oldTime);

    writeJsonlFixture(
      scratch,
      '--F--new-proj--',
      `2026-11-29T12-00-00-000Z_${idNew}.jsonl`,
      [
        { type: 'session', version: 3, id: idNew, timestamp: '2026-11-29T12:00:00.000Z', cwd: 'F:/work/new-proj' },
        {
          type: 'message',
          id: 'u_t1',
          timestamp: '2026-11-29T12:00:01.000Z',
          message: { role: 'user', content: [{ type: 'text', text: '第一轮提问：检查配置' }] },
        },
        {
          type: 'message',
          id: 'a_t1',
          timestamp: '2026-11-29T12:00:02.000Z',
          message: { role: 'assistant', model: 'gemini-4-neon', stopReason: 'stop', content: [{ type: 'text', text: '第一轮回复：配置无误' }] },
        },
        {
          type: 'message',
          id: 'u_t2',
          timestamp: '2026-11-29T12:00:03.000Z',
          message: { role: 'user', content: [{ type: 'text', text: '第二轮提问：运行测试' }] },
        },
        {
          type: 'message',
          id: 'a_t2',
          timestamp: '2026-11-29T12:00:04.000Z',
          message: { role: 'assistant', model: 'gemini-4-neon', stopReason: 'stop', content: [{ type: 'text', text: '第二轮回复：测试全部通过' }] },
        },
      ],
    );

    const mockProcs = [
      {
        ProcessId: 12345,
        CreationDate: `/Date(${Date.now() - 60000})/`,
        CommandLine: '"C:\\Program Files\\nodejs\\node.exe" F:\\pi-coding-agent\\cli.js --resume',
      },
      {
        ProcessId: 23456,
        CreationDate: `/Date(${Date.now() - 20000})/`,
        CommandLine: '"C:\\Program Files\\nodejs\\node.exe" F:\\pi-coding-agent\\cli.js --provider cpa-openai --model gemini-4-neon -p @F:/task/prompt.md',
      },
    ];

    const parsedInteractive = parsePiCommandLine(mockProcs[0].CommandLine);
    assert.equal(parsedInteractive.mode, 'interactive');
    const parsedBg = parsePiCommandLine(mockProcs[1].CommandLine);
    assert.equal(parsedBg.mode, 'background');
    assert.equal(parsedBg.model, 'gemini-4-neon');

    const { flow, sent } = createHarness({
      sessionsRoot: scratch,
      rootDir: scratch,
      processes: mockProcs,
    });

    // 1. /pi 概览
    await flow.handle(makeInbound('/pi'));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /运行中进程 \(2\)/);
    assert.match(sent[0].text, /PID 12345/);
    assert.match(sent[0].text, /PID 23456/);
    assert.match(sent[0].text, /不虚构绑定关系/);
    assert.match(sent[0].text, /0195f800/);

    // 2. /pi list 1
    sent.length = 0;
    await flow.handle(makeInbound('/pi list 1'));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Top 1/);
    assert.match(sent[0].text, /0195f800/);

    // 3. /pi last
    sent.length = 0;
    await flow.handle(makeInbound('/pi last'));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /0195f800/);
    assert.match(sent[0].text, /第二轮回复：测试全部通过/);

    // 4. /pi tail 0195f800 2
    sent.length = 0;
    await flow.handle(makeInbound('/pi tail 0195f800 2'));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /第一轮提问：检查配置/);
    assert.match(sent[0].text, /第二轮回复：测试全部通过/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
