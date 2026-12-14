/**
 * tests/integration/shim-admin-ui.test.js — Phase 5 AstrBot 垫片中心前端资产与静态/代理集成回归
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { buildTestContainer, TEST_ROOT } from '../helpers.js';

async function startMockShim() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      hits.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');

      if (req.url === '/api/v2/admin/overview' && req.method === 'GET') {
        res.end(JSON.stringify({
          ok: true,
          status: 'healthy',
          hostName: 'Mock Shim',
          astrbotVersion: '4.12.0',
          port: 19999,
          pid: 42,
          shadowMode: false,
          uptimeSec: 12.3,
          pluginsTotal: 1,
          pluginsActive: 1,
          pluginsError: 0,
          exportedToolsCount: 2,
          commandsCount: 1,
          handlersCount: 2,
        }));
        return;
      }
      if (req.url === '/api/v2/admin/plugins' && req.method === 'GET') {
        res.end(JSON.stringify({
          ok: true,
          plugins: [{ id: 'demo_plugin', displayName: 'Demo', state: 'active', hasSchema: true, webPages: [] }],
        }));
        return;
      }
      if (req.url === '/api/v2/admin/plugins/demo_plugin/config' && req.method === 'GET') {
        res.end(JSON.stringify({
          ok: true,
          schema: { mode: { description: '模式', type: 'string', options: ['a', 'b'], default: 'a' } },
          values: { mode: 'a' },
          lockedFields: [],
          specialOptions: { select_provider: [{ value: '', label: '跟随全局默认' }] },
        }));
        return;
      }
      if (req.url === '/api/v2/admin/providers/mock-chat/probe' && req.method === 'POST') {
        res.end(JSON.stringify({ ok: true, reachable: true, latencyMs: 5, modelsCount: 2 }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise((r) => server.close(r)),
  };
}

test('Phase 5 前端静态 ES Module 资产全部 200 可达且零彩色 Emoji', async (t) => {
  const mockShim = await startMockShim();
  const c = buildTestContainer({
    configOverrides: { unifiedHost: { baseUrl: mockShim.baseUrl } },
  });
  const srv = await c.webServer.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${srv.address().port}`;
  t.after(async () => {
    await c.webServer.close();
    c.cleanup();
    await mockShim.close();
  });

  for (const [asset, expectedType] of [
    ['/', 'text/html'],
    ['/app.js', 'javascript'],
    ['/shim-admin.js', 'javascript'],
    ['/schema-form.js', 'javascript'],
    ['/style.css', 'text/css'],
  ]) {
    const res = await fetch(`${base}${asset}`);
    assert.equal(res.status, 200, `${asset} should return 200`);
    const ct = res.headers.get('content-type') || '';
    assert.ok(ct.includes(expectedType), `${asset} content-type should include ${expectedType}, got ${ct}`);
  }

  // index.html 必须包含 AstrBot 垫片中心四个子页签与 SVG 图标 sprite
  const html = await (await fetch(`${base}/`)).text();
  assert.ok(html.includes('id="view-host"'));
  assert.ok(html.includes('class="shim-shell"'));
  assert.ok(html.includes('data-shim-tab="global"'));
  assert.ok(html.includes('data-shim-tab="plugins"'));
  assert.ok(html.includes('data-shim-tab="schema"'));
  assert.ok(html.includes('data-shim-tab="behavior"'));
  assert.ok(html.includes('id="i-cpu"'));
  assert.ok(html.includes('id="i-lock"'));

  // 严格零彩色 Emoji：新增的两个前端模块不得包含任何 Emoji 码点
  const emojiRe = /\p{Extended_Pictographic}/gu;
  for (const rel of ['src/web/public/schema-form.js', 'src/web/public/shim-admin.js']) {
    const src = fs.readFileSync(path.join(TEST_ROOT, rel), 'utf8');
    const found = [...src.matchAll(emojiRe)].map((m) => m[0]);
    assert.deepEqual(found, [], `${rel} must contain zero emojis, found: ${found.join(', ')}`);
  }

  // 验证经由 Bridge /api/shim/* 代理到隔离 mock shim 的主要控制面端点
  const ov = await (await fetch(`${base}/api/shim/overview`)).json();
  assert.equal(ov.ok, true);
  assert.equal(ov.astrbotVersion, '4.12.0');

  const cfg = await (await fetch(`${base}/api/shim/plugins/demo_plugin/config`)).json();
  assert.equal(cfg.ok, true);
  assert.equal(cfg.values.mode, 'a');

  const probe = await (await fetch(`${base}/api/shim/providers/mock-chat/probe`, { method: 'POST' })).json();
  assert.equal(probe.ok, true);
  assert.equal(probe.reachable, true);
  assert.equal(mockShim.hits.some((h) => h.url === '/api/v2/admin/providers/mock-chat/probe'), true);
});
