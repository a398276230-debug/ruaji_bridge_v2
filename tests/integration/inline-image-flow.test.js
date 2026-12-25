import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildTestContainer, loadFixture } from '../helpers.js';
import { createConfigApi } from '../../src/web/api/config.js';
import { createSandboxApi } from '../../src/web/api/sandbox.js';

test('真实 NapCat 落盘 → 热配置 → 沙箱与 ReplyFlow 模型请求均使用同一图片策略', async t => {
  const url = 'https://fixture.invalid/input.png';
  const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const c = buildTestContainer({
    configOverrides: { decision: { debounceMs: 1 }, context: { directMediaParts: false } },
    fetchImpl: async target => {
      assert.equal(String(target), url);
      return new Response(bytes, { headers: { 'content-type': 'image/png' } });
    },
  });
  t.after(() => c.cleanup());
  const configApi = createConfigApi(c);
  const sandbox = createSandboxApi(c);
  const text = `测试图片 [CQ:image,file=fixture.png,url=${url}]`;
  const preview = async () => {
    const { body } = await sandbox['POST /api/sandbox/run']({ body: { isAtBot: true, text } });
    assert.equal(body.ok, true, body.error);
    assert.ok(fs.existsSync(body.inbound.media[0].localPath));
    assert.ok(body.context.blocks.some(b => b.source === 'local-media' && b.text.includes(body.inbound.media[0].localPath)));
    return body.prompt.userMessage;
  };
  const check = parts => {
    assert.match(parts[0].text, /^临时夹具\n\n/);
    assert.equal(parts[2].image_url.url, `data:image/gif;base64,${bytes.toString('base64')}`);
    assert.doesNotMatch(parts[0].text, /未直接附在消息里/);
  };
  const prompt = path.join(c.tmpDir, 'fixture.txt');
  fs.writeFileSync(prompt, '临时夹具');
  const update = async context => {
    const result = await configApi['PUT /api/config']({ body: { context } });
    assert.equal(result.body.hotApplied, true, result.body.error);
  };
  assert.match(await preview(), /vision_analyze/);
  await update({ directMediaParts: true, inlineImagePromptFile: path.relative(c.config.paths.rootDir, prompt), inlineImageMaxBytes: 1 });
  assert.match(await preview(), /vision_analyze/);
  await update({ inlineImageMaxBytes: bytes.length });
  check(await preview());
  const event = { ...loadFixture('group-at-bot').event, raw_message: `[CQ:at,qq=${c.config.identity.robotId}] ${text}` };
  await c.inboundFlow.handleEvent(event);
  for (let i = 0; i < 100 && !c.sender.dryRunLog.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(c.sender.dryRunLog.length, 1);
  assert.equal(c.modelAdapter.calls.length, 1);
  const messages = c.modelAdapter.calls[0].messages;
  check(messages.find(m => m.role === 'user').content);
  assert.doesNotMatch(messages.find(m => m.role === 'system').content, /临时夹具/);
});
