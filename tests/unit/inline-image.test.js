import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createInboundMessage } from '../../src/contracts/messages.js';
import { renderUserMessage } from '../../src/orchestration/prompt-renderer.js';
import { inlineImageBudget, sniffInlineImageMime, tryEncodeLocalImageDataUrl } from '../../src/orchestration/inline-image.js';
import { SEE_MODE_NOTICE } from '../../src/core/see-command.js';
import { cleanupDir, makeTempDir } from '../helpers.js';

const png = Buffer.from('89504e470d0a1a0a', 'hex');
const jpeg = Buffer.from('ffd8ff', 'hex');
const cdn = 'https://cdn.invalid/expired.png';

function fixture(t) {
  const rootDir = makeTempDir('inline-image-');
  t.after(() => cleanupDir(rootDir));
  const warnings = [];
  const prompt = path.join(rootDir, 'fixture.txt');
  function image(name, bytes) {
    const localPath = path.join(rootDir, name);
    if (bytes !== undefined) fs.writeFileSync(localPath, bytes);
    return { kind: 'image', localPath, url: cdn, mime: 'image/bmp', sizeBytes: 1 };
  }
  function render(media, context = {}, text = '测试消息') {
    const inbound = createInboundMessage({ correlationId: 'fixture', messageId: '101', userId: '123',
      timestamp: 1700000000, groupId: '456', messageType: 'group', sender: { displayName: '甲' },
      media, text, content: text });
    return renderUserMessage({ inbound, contextBlocks: [], identity: { robotId: '999', ownerId: '888' },
      context, rootDir, logger: { warn: msg => warnings.push(msg) } });
  }
  return { rootDir, prompt, warnings, image, render };
}

test('按 Hermes 字节签名选择 MIME，忽略扩展名、下载响应头和原 URL', t => {
  const { render, image } = fixture(t);
  for (const [bytes, mime] of [[png, 'image/png'], [jpeg, 'image/jpeg'], [Buffer.from('GIF87a'), 'image/gif'],
    [Buffer.from('GIF89a'), 'image/gif'], [Buffer.from('RIFF0000WEBP'), 'image/webp']]) {
    assert.equal(sniffInlineImageMime(bytes), mime);
    const parts = render([{ ...image('fake.bmp', bytes), origin: 'quote', originAuthor: '乙' }]);
    assert.match(parts[1].text, /图1: 引用消息里的图片，原作者: 乙/);
    assert.equal(parts[2].image_url.url, `data:${mime};base64,${bytes.toString('base64')}`);
    assert.doesNotMatch(JSON.stringify(parts), /file:\/\/\/|未直接附在消息里|cdn\.invalid/);
  }
});

test('空文件、目录、缺失和不支持的字节都退回工具提示，不尝试 CDN', t => {
  const { image, render } = fixture(t);
  for (const bytes of [Buffer.alloc(0), Buffer.from('<html>'), Buffer.from('BM1234'), png.subarray(0, 7),
    jpeg.subarray(0, 2), Buffer.from('GIF88a'), Buffer.from('RIFFWEBP'), Buffer.from('RIFF1234WAVE')]) {
    assert.equal(sniffInlineImageMime(bytes), null);
    const out = render([image('broken.png', bytes)]);
    assert.equal(typeof out, 'string');
    assert.match(out, /broken\.png.*vision_analyze/);
    assert.doesNotMatch(out, /cdn\.invalid|file:\/\/\//);
  }
  for (const item of [image('missing.png'), image('.')]) {
    assert.match(render([item]), /未直接附在消息里/);
    assert.equal(tryEncodeLocalImageDataUrl(item, inlineImageBudget()).ok, false);
  }
});

test('单图、base64、张数在读取前检查，精确边界可用，失败不占后续预算', t => {
  const { render, image } = fixture(t);
  const a = image('a.png', png);
  const b = image('b.jpg', jpeg);
  const read = t.mock.method(fs, 'readFileSync');
  for (const [context, reason] of [[{ inlineImageMaxBytes: 7 }, 'image_limit'],
    [{ inlineImageMaxTotalBase64Bytes: 11 }, 'total_limit'], [{ inlineImageMaxCount: 0 }, 'count_limit']]) {
    assert.deepEqual(tryEncodeLocalImageDataUrl(a, inlineImageBudget(context)), { ok: false, reason });
    assert.match(render([a], context), /a\.png.*vision_analyze/);
  }
  assert.equal(read.mock.callCount(), 0);
  const exact = render([a, b], { inlineImageMaxBytes: 8, inlineImageMaxTotalBase64Bytes: 16 });
  assert.equal(exact.length, 5);
  const mixed = render([{ ...a, origin: 'quote', originAuthor: '乙' }, b, a], { inlineImageMaxTotalBase64Bytes: 15 });
  assert.equal(mixed.length, 3);
  assert.match(mixed[1].text, /图1: 引用消息里的图片，原作者: 乙/);
  assert.match(mixed[0].text, /图2: .*b\.jpg.*vision_analyze/);
  assert.match(mixed[0].text, /图3: .*a\.png/);
  const later = render([{ ...a, origin: 'quote', originAuthor: '丙' }, b], { inlineImageMaxBytes: 3, inlineImageMaxCount: 1 });
  assert.match(later[0].text, /图2: 引用消息里的图片，原作者: 丙/);
  assert.match(later[1].text, /图1:/);
  assert.match(later[2].image_url.url, /^data:image\/jpeg;/);
});

test('HTTP(S) 仅供无本地路径时兜底，远程和本地共用限额，最多十张', t => {
  const { image, render } = fixture(t);
  assert.match(render([{ kind: 'image', origin: 'quote', originAuthor: '甲' }]), /图1: .*原作者: 甲.*无可用图片地址/);
  const remote = { kind: 'image', url: 'HTTPS://example.invalid/a' };
  const local = image('pic.jpg', jpeg);
  const parts = render([remote, local], { inlineImageMaxCount: 1 });
  assert.equal(parts[2].image_url.url, remote.url);
  assert.match(parts[0].text, /图2: .*pic\.jpg/);
  assert.equal(parts.length, 3);
  const capped = render([local, ...Array(10).fill(remote)]);
  assert.equal(capped.length, 21);
  assert.match(capped[0].text, /图11: .*下载直链/);
  for (const url of ['file:///foo', 'ftp://foo', 'data:image/png;base64,AAA', 'https://', 'http:///foo', 'http://bad host']) {
    const out = render([{ kind: 'image', url }]);
    assert.match(out, /无可用图片地址/);
    assert.ok(!out.includes(url));
  }
});

test('仅实际挂图才读前置文本；/see、关闭、无图、deferred 及全部回退均不读', t => {
  const { image, render, prompt, warnings } = fixture(t);
  const a = image('pic.png', png);
  const deferred = { ...a, deferred: true, fileId: 'deferred-id' };
  const context = { directMediaParts: true, inlineImagePromptFile: prompt };
  fs.writeFileSync(prompt, '夹具文本');
  const stat = t.mock.method(fs, 'statSync');
  const read = t.mock.method(fs, 'readFileSync');
  assert.ok(render([a], context, '/see 图片').endsWith(SEE_MODE_NOTICE));
  assert.match(render([a], { ...context, directMediaParts: false }), /vision_analyze/);
  assert.equal(typeof render([], context), 'string');
  assert.match(render([deferred], context), /get_image_detail\(file=deferred-id\)/);
  assert.equal(stat.mock.callCount(), 0);
  const fallback = render([a], { ...context, inlineImageMaxBytes: 1 });
  assert.doesNotMatch(fallback, /夹具文本/);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(stat.mock.callCount(), 1);
  const mixed = render([deferred, a], context);
  assert.equal(mixed.length, 3);
  assert.match(mixed[0].text, /^夹具文本\n\n[\s\S]*未下载的媒体/);
  assert.equal(read.mock.callCount(), 2);
  assert.deepEqual(warnings, []);
});

test('前置文本按路径、mtime、大小缓存，保留空格，只剔除 NUL 和尾换行', t => {
  const { image, render, prompt } = fixture(t);
  const a = image('a.png', png);
  const context = { inlineImagePromptFile: 'fixture.txt' };
  const base = render([a])[0].text;
  fs.writeFileSync(prompt, '  前\0置甲  \r\n\n');
  const read = t.mock.method(fs, 'readFileSync');
  for (let i = 0; i < 2; i++) assert.equal(render([a], context)[0].text, `  前置甲  \n\n${base}`);
  assert.equal(read.mock.calls.filter(c => c.arguments[0] === prompt).length, 1);
  fs.writeFileSync(prompt, '  前\0置乙  \r\n\n');
  fs.utimesSync(prompt, 1700000000, 1700000000);
  assert.equal(render([a], context)[0].text, `  前置乙  \n\n${base}`);
  fs.writeFileSync(prompt, '变更');
  fs.utimesSync(prompt, 1700000000, 1700000000);
  assert.equal(render([a], context)[0].text, `变更\n\n${base}`);
});

test('前置文件缺失、非文件、空白、非法 UTF-8、读取失败：不复用旧内容，连续失败只告警一次', t => {
  const { render, image, prompt, rootDir, warnings } = fixture(t);
  const a = image('a.jpg', jpeg);
  const base = render([a]);
  const check = file => assert.deepEqual(render([a], { inlineImagePromptFile: file }), base);
  check(prompt);
  check(prompt);
  assert.equal(warnings.length, 1);
  check(rootDir);
  assert.equal(warnings.length, 2);
  for (const content of ['', '\0 \r\n', Buffer.from([0xff])]) {
    fs.writeFileSync(prompt, content);
    check(prompt);
  }
  fs.writeFileSync(prompt, '可读');
  assert.match(render([a], { inlineImagePromptFile: prompt })[0].text, /^可读/);
  fs.writeFileSync(prompt, '新文件');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === prompt) throw new Error('EACCES');
    return read(file, ...args);
  });
  check(prompt);
  check(prompt);
  assert.equal(warnings.length, 4);
});
