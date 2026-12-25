/**
 * adapters/hermes/hermes-api.js — Hermes 管理 API 的最小只读客户端
 *
 *   GET /api/sessions                      —— 列会话（message_count / parent_session_id）
 *   GET /api/sessions/{id}                 —— 补查列表缺失的祖先关系
 *   GET /api/sessions/{id}/messages        —— 读会话 transcript（含 display_kind）
 *
 * 为什么需要它：Hermes 的 API Server 是无状态 HTTP 通道，声明了
 * supports_async_delivery=False，后台任务结束后无法主动 push，只能把结果写回
 * 会话 transcript（唤醒自投递）。客户端要拿到这些结果，就得自己回读 transcript ——
 * 这正是 Hermes 自己的 TUI / 桌面端 / dashboard 消费分体投递（DELIVERY 行）的方式。
 *
 * 鉴权、地址全部复用模型出口的配置：同一个 api_server、同一把 API key
 * （模型走 /v1，管理 API 走根路径下的 /api）。
 */

const DEFAULT_TIMEOUT_MS = 8000;

export class HermesSessionApi {
  /**
   * @param {object} opts
   * @param {string} opts.baseUrl  与 model.baseUrl 同源，形如 http://127.0.0.1:8646/v1
   * @param {string} [opts.apiKey]
   * @param {number} [opts.timeoutMs]
   * @param {import('../../core/logger.js').Logger} [opts.logger]
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor(opts = {}) {
    this.root = String(opts.baseUrl ?? '').replace(/\/+$/, '').replace(/\/v1$/, '');
    this.apiKey = opts.apiKey ?? '';
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.log = opts.logger?.child({ component: 'hermes-api' }) ?? console;
  }

  get available() {
    return Boolean(this.root && this.fetchImpl);
  }

  /**
   * 统一的 GET：**永不抛异常**。轮询是后台任务，网络抖动只该被记录与下次重试，
   * 不该把异常抛到调用栈上。
   * @returns {Promise<{ok: boolean, status?: number, data?: any, error?: string}>}
   */
  async _get(pathname, opts = {}) {
    return this._request(pathname, opts);
  }

  async _request(pathname, { query, timeoutMs, body, signal, method = body ? 'POST' : 'GET' } = {}) {
    if (!this.available) return { ok: false, error: 'Hermes 管理 API 未配置' };
    let url;
    try {
      url = new URL(`${this.root}${pathname}`);
    } catch (err) {
      return { ok: false, error: `Hermes 地址非法: ${err.message}` };
    }
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value != null && value !== '') url.searchParams.set(key, String(value));
    }
    const headers = {};
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const timeout = AbortSignal.timeout(timeoutMs ?? this.timeoutMs);
    if (body) headers['Content-Type'] = 'application/json';

    try {
      const res = await this.fetchImpl(url.toString(), {
        headers,
        ...(method !== 'GET' ? { method } : {}),
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let code;
        try { code = JSON.parse(text)?.error?.code; } catch { /* 非 Hermes JSON 错误 */ }
        return { ok: false, status: res.status, code, error: `HTTP ${res.status}: ${String(text).slice(0, 200)}` };
      }
      return { ok: true, status: res.status, data: await res.json() };
    } catch (err) {
      const why =
        err?.name === 'TimeoutError' || err?.name === 'AbortError'
          ? `请求超时 (${timeoutMs ?? this.timeoutMs}ms)`
          : err?.message ?? String(err);
      return { ok: false, error: why };
    }
  }

  /** GET /api/sessions —— 列出持久化会话 */
  listSessions({ source = 'api_server', limit = 200 } = {}) {
    return this._get('/api/sessions', { query: { source, limit } });
  }

  registerNotificationRoute(sessionId, expiresAt, signal) {
    return this._request(`/api/sessions/${encodeURIComponent(sessionId)}/notification-route`, {
      body: { expires_at: expiresAt / 1000 }, signal,
    });
  }

  importRoutedNotifications(sessionId, signal, { activate = false } = {}) {
    return this._request(`/api/sessions/${encodeURIComponent(sessionId)}/notification-route`, {
      body: activate ? { activate: true } : { import: true }, signal,
    });
  }

  fetchModelOptions() {
    return this._get('/api/model/options', { timeoutMs: 25000 });
  }

  setGlobalModel(payload) {
    return this._request('/api/model/default', { body: payload, timeoutMs: 35000 });
  }

  fetchSessionModel(sessionId) {
    return this._get(`/api/sessions/${encodeURIComponent(sessionId)}/model`);
  }

  setSessionModel(sessionId, payload) {
    return this._request(`/api/sessions/${encodeURIComponent(sessionId)}/model`, { body: payload, timeoutMs: 35000 });
  }

  clearSessionModel(sessionId) {
    return this._request(`/api/sessions/${encodeURIComponent(sessionId)}/model`, { method: 'DELETE' });
  }

  fetchSession(sessionId) {
    return this._get(`/api/sessions/${encodeURIComponent(sessionId)}`);
  }

  /** GET /api/sessions/{id}/messages —— 读会话 transcript */
  fetchMessages(sessionId, { order = 'oldest', limit = 500 } = {}) {
    return this._get(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      query: { order, limit },
    });
  }

  /** GET /api/commands —— 动态读取 Hermes 原生与插件斜杠指令清单 */
  fetchCommands({ supportedOnly = false } = {}) {
    return this._get('/api/commands', {
      query: supportedOnly ? { supported_only: '1' } : undefined,
      timeoutMs: 5000,
    });
  }

  /** POST /api/commands/execute —— 在指定会话作用域执行 Hermes 斜杠指令 */
  executeCommand(payload, { timeoutMs = 30000, signal } = {}) {
    return this._request('/api/commands/execute', { body: payload, timeoutMs, signal });
  }
}
