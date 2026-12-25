import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadConfig } from '../../src/core/config.js';
import { createConfigApi } from '../../src/web/api/config.js';
import { makeTempDir, cleanupDir, createTestLogger } from '../helpers.js';

function fixture(t) {
  const rootDir = makeTempDir('inline-config-');
  t.after(() => cleanupDir(rootDir));
  const load = (cliOverrides = {}) => loadConfig({ rootDir, env: {}, cliOverrides: {
    identity: { ownerId: '123', robotId: '456' }, mode: 'test', ...cliOverrides,
  } });
  const config = load();
  const api = createConfigApi({ config, logger: createTestLogger() });
  return { load, config, get: async () => (await api['GET /api/config']()).body.config.context,
    put: context => api['PUT /api/config']({ body: { context } }) };
}

test('内联配置：启动默认值、GET、部分 PUT、热更新、旧面板保存及重载', async t => {
  const { load, config, get, put } = fixture(t);
  const live = config.context;
  assert.equal(live.directMediaParts, true);
  assert.equal(live.inlineImageMaxBytes, 4194304);
  assert.equal(live.inlineImageMaxTotalBase64Bytes, 6291456);
  assert.equal(live.inlineImageMaxCount, 10);
  assert.equal(live.inlineImagePromptFile, '');
  assert.deepEqual(await get(), live);
  const patch = { inlineImageMaxBytes: 256, inlineImageMaxTotalBase64Bytes: 512,
    inlineImageMaxCount: 2, inlineImagePromptFile: 'fixture.txt' };
  const expected = { ...live, ...patch };
  assert.equal((await put(patch)).body.hotApplied, true);
  assert.deepEqual(live, expected);
  assert.equal((await put({ directMediaParts: false })).body.ok, true);
  expected.directMediaParts = false;
  assert.deepEqual(await get(), expected);
  assert.deepEqual(load().context, expected);
  await put({ inlineImagePromptFile: '' });
  assert.equal(live.inlineImagePromptFile, '');
  assert.equal(load().context.inlineImagePromptFile, '');
  fs.unlinkSync(config.paths.configFile);
  assert.equal(load().context.inlineImageMaxCount, 10, '热更新不能污染默认值');
});

test('非法图片配置在启动和 PUT 同时拒绝，不改磁盘及运行态', async t => {
  const { load, config, put } = fixture(t);
  const initial = { ...config.context };
  for (const context of [null, [], { directMediaParts: 'false' }, { inlineImageMaxCount: 11 },
    { inlineImageMaxCount: 1.2 }, { inlineImageMaxBytes: 0 }, { inlineImageMaxBytes: '1024' },
    { inlineImageMaxTotalBase64Bytes: -1 }, { inlineImageMaxTotalBase64Bytes: 10000000 },
    { inlineImagePromptFile: null }, { inlineImagePromptFile: 'a\0b' }]) {
    assert.throws(() => load({ context }), /context/);
    const result = await put(context);
    assert.equal(result.status, 400);
    assert.match(result.body.error, /context/);
  }
  assert.deepEqual(config.context, initial);
  assert.equal(fs.existsSync(config.paths.configFile), false);
});
