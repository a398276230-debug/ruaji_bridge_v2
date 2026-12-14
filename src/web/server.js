/**
 * web/server.js — 运维面板的轻量 HTTP 服务
 *
 * 设计约束（与 README §1 "最小依赖" 一致）：
 *   - 只用 node:http，不引任何框架，不做前端构建
 *   - 只绑 127.0.0.1。面板能改好感度、能触发沙箱推理，绝不允许暴露到外网
 *   - 与 HealthManager (:29996) 分开监听：健康端点是给探针的纯只读接口，
 *     面板是给人的，两者的可用性要求和变更频率完全不同，不该互相牵连
 *
 * 路由分发是一张显式表而不是链式 if：新增 API 只加一行，
 * 也让 tests/unit/web-server.test.js 能直接断言路由表的完整性。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDashboardApi } from './api/dashboard.js';
import { createTracesApi } from './api/traces.js';
import { createShadowApi } from './api/shadow.js';
import { createAffectionApi } from './api/affection.js';
import { createMemesApi } from './api/memes.js';
import { createSandboxApi } from './api/sandbox.js';
import { createConfigApi } from './api/config.js';
import { createHostApi } from './api/host.js';
import { createPortrayalApi } from './api/portrayal.js';
import { createPluginsConfigApi } from './api/plugins-config.js';
import { createShimOutboundApi } from './api/shim-outbound.js';
import { handlePluginProxy, handleUnifiedHostProxy, isLocalRequest } from './proxy.js';

const PUBLIC_DIR = path.resolve(fileURLToPath(import.meta.url), '../public');

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
});

/** 请求体上限：面板不上传文件，1MB 足够，超了直接拒绝而不是撑爆内存 */
const MAX_BODY_BYTES = 1024 * 1024;

export class WebServer {
  /**
   * @param {object} deps  容器（createContainer 的产物）
   * @param {object} [opts]
   * @param {string} [opts.publicDir] 测试可覆盖
   */
  constructor(deps, opts = {}) {
    this.c = deps;
    this.config = deps.config;
    this.log = deps.logger?.child({ component: 'web' }) ?? console;
    this.publicDir = opts.publicDir ?? PUBLIC_DIR;
    this.server = null;
    this.startedAt = Date.now();

    this.routes = buildRoutes(deps);
  }

  /** 供测试与文档使用：当前注册的全部 API 路由 */
  listRoutes() {
    return [...this.routes.keys()].sort();
  }

  listen(port = this.config.web?.port ?? 29998, host = this.config.web?.host ?? '127.0.0.1') {
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch((err) => {
        this.log.error('面板请求处理异常', { url: req.url, error: err.message });
        if (!res.headersSent) sendJson(res, 500, { error: err.message });
        else res.end();
      });
    });

    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        const actual = this.server.address();
        this.log.info('运维面板已启动', {
          url: `http://${host}:${actual.port}/`,
          routes: this.routes.size,
        });
        resolve(this.server);
      });
    });
  }

  async close() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
  }

  async _handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { ok: false, error: 'invalid_path', message: '路径编码不合法' });
    }
    // 在读取正文前校验来源。URL 会折叠 .. 路径，不能让管理请求落到其他 API。
    const shim = pathname.startsWith('/api/shim/');
    const internal = pathname === '/api/internal/shim/outbound';
    if (req.url.startsWith('/api/shim/') && !shim) {
      return sendJson(res, 400, { ok: false, error: 'invalid_path', message: '管理路径不合法' });
    }
    if ((shim || internal) && !isLocalRequest(req, internal)) {
      return sendJson(res, 403, { ok: false, error: 'forbidden', message: '仅允许本机回环请求' });
    }

    // CORS 一律不开：面板只在 loopback 上跑，开了反而给 DNS rebinding 留门
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (pathname.startsWith('/proxy/plugin/')) {
      return handlePluginProxy(req, res, pathname);
    }

    // 宿主原生插件页面（/plug/{key}/page|assets|api）同源透传到统一宿主。
    // 门户清单里的 URL 是宿主相对路径，iframe 在面板端口上解析，
    // 本端口不接管就会 404（插件门户好感度页曾因此打不开）。
    if (pathname.startsWith('/plug/')) {
      return handleUnifiedHostProxy(req, res, pathname, this.config?.unifiedHost?.baseUrl ?? 'http://127.0.0.1:8870');
    }

    if (pathname.startsWith('/api/')) {
      const key = `${req.method} ${pathname}`;
      const handler = this.routes.get(key) ?? this._matchPrefix(req.method, pathname);
      if (!handler) return sendJson(res, 404, { error: `未知接口 ${key}` });

      let body = null;
      if (shim || req.method === 'POST' || req.method === 'PUT') {
        try {
          const raw = await readBody(req);
          // 管理面保留原始字节，包括 PATCH、DELETE 和大整数，交给宿主解析。
          body = shim ? raw : parseJsonBody(raw);
        } catch (err) {
          if (shim || internal) return sendJson(res, err.status ?? 400, {
            ok: false, error: 'invalid_body', message: '请求体过大或格式错误',
          });
          return sendJson(res, 400, { error: err.message });
        }
      }

      const result = await handler({ req, res, url, body, pathname });
      // handler 返回 undefined 表示它自己已经把响应写完了（如图片流）
      if (result === undefined) return undefined;
      return sendJson(res, result.status ?? 200, result.body ?? result);
    }

    return this._serveStatic(pathname, res);
  }

  /** 带路径参数的路由（如 /api/traces/:id）用前缀匹配 */
  _matchPrefix(method, pathname) {
    for (const [key, handler] of this.routes) {
      if (!key.endsWith('*')) continue;
      const [m, prefix] = key.slice(0, -1).split(' ');
      if ((m === method || m === 'ALL') && pathname.startsWith(prefix)) return handler;
    }
    return null;
  }

  _serveStatic(pathname, res) {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const resolved = path.resolve(this.publicDir, rel);

    // 目录穿越防护：解析后的路径必须还在 public/ 里
    const relative = path.relative(this.publicDir, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      return sendJson(res, 403, { error: 'forbidden' });
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return sendJson(res, 404, { error: 'not found' });
    }

    const type = MIME[path.extname(resolved).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    fs.createReadStream(resolved).pipe(res);
    return undefined;
  }
}

/** 把各 API 模块的路由合并成一张表 */
function buildRoutes(deps) {
  const routes = new Map();
  const modules = [
    createDashboardApi(deps),
    createTracesApi(deps),
    createShadowApi(deps),
    createAffectionApi(deps),
    createMemesApi(deps),
    createSandboxApi(deps),
    createConfigApi(deps),
    createHostApi(deps),
    createShimOutboundApi(deps),
    createPortrayalApi(deps),
    createPluginsConfigApi(deps),
  ];
  for (const mod of modules) {
    for (const [key, handler] of Object.entries(mod)) {
      if (routes.has(key)) throw new Error(`面板路由冲突: ${key}`);
      routes.set(key, handler);
    }
  }
  return routes;
}

export function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      if (size > MAX_BODY_BYTES) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error(`请求体超过 ${MAX_BODY_BYTES} 字节上限`), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJsonBody(buffer) {
  const raw = buffer.toString('utf8');
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`请求体不是合法 JSON: ${e.message}`);
  }
}
