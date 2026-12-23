/**
 * adapters/model/openai-compatible.js — 唯一的模型出口
 *
 * 验收标准 9：模型调用只通过 Model Adapter。编排层不允许出现
 * fetch('/v1/chat/completions')。
 *
 * 迁移自 hermes_adapter.js（SSE 解析、X-Hermes-Session-Id 会话隔离）与
 * bridge.js:932-967（OpenClaw 分支的 SSE 解析）。两条几乎一样的解析代码合成一份。
 *
 * Hermes 特有的会话头在这里被封装成 adapter option，编排层只知道 sessionKey。
 */

import { createModelResponse } from '../../contracts/messages.js';
import { validateModelRequest } from '../../contracts/schemas/index.js';
import { ModelError } from '../../contracts/errors.js';
import { ModelSessionStore } from '../../storage/model-session-store.js';
import { randomUUID } from 'node:crypto';

export class OpenAiCompatibleAdapter {
  /**
   * @param {object} opts
   * @param {string} opts.baseUrl        形如 http://127.0.0.1:8642/v1
   * @param {string} opts.model
   * @param {string} [opts.apiKey]
   * @param {string} [opts.sessionHeader] 会话隔离头名，Hermes 用 X-Hermes-Session-Id
   * @param {string} [opts.sessionKeyHeader] 稳定对话作用域头名，Hermes 用 X-Hermes-Session-Key
   * @param {string} [opts.sessionPrefix]
   * @param {number} [opts.sessionCutoffHour]  每日轮转分界整点（北京时间，默认 7）
   * @param {number} [opts.sessionRotationsPerDay]  每日轮转次数，须整除 24（默认 1）
   * @param {boolean} [opts.sessionRotationEnabled]  是否启用每日会话轮转（默认 true；false 时保持同一会话直到 /new）
   * @param {number} [opts.timeoutMs]
   * @param {number} [opts.maxRetries=0]
   * @param {import('../../core/logger.js').Logger} [opts.logger]
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {object} [opts.sessionStore] 共享的 ModelSessionStore（进程内唯一），优先于 cacheDir
   * @param {string} [opts.cacheDir] 兜底：自建 store，仅限单 adapter 场景
   */
  constructor(opts = {}) {
    this.baseUrl = String(opts.baseUrl ?? '').replace(/\/$/, '');
    this.model = opts.model;
    this.apiKey = opts.apiKey ?? '';
    this.sessionHeader = opts.sessionHeader ?? null;
    this.sessionKeyHeader = opts.sessionKeyHeader ?? null;
    this.sessionPrefix = opts.sessionPrefix ?? '';
    // 0 点是合法分界，不能用 `|| 7` 兜底（会把 0 和 "0" 一起吃掉）
    const cutoff = Number(opts.sessionCutoffHour);
    this.sessionCutoffHour = Number.isInteger(cutoff) && cutoff >= 0 && cutoff <= 23 ? cutoff : 7;
    // 每日轮转次数 N：必须整除 24 才能得到均匀的轮转点（合法值 1/2/3/4/6/8/12）
    const rotations = Number(opts.sessionRotationsPerDay);
    this.sessionRotationsPerDay = Number.isInteger(rotations) && rotations >= 1 && rotations <= 12 && 24 % rotations === 0
      ? rotations
      : 1;
    this.sessionRotationEnabled = opts.sessionRotationEnabled !== false;
    this.timeoutMs = opts.timeoutMs ?? 1800000;
    this.maxRetries = opts.maxRetries ?? 0;
    this.log = opts.logger?.child({ component: 'model-adapter' }) ?? console;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    // 会话映射存储：正常由 container 建好全局唯一实例后注入（多个 adapter 必须共用同一个，
    // 否则各自的内存快照落盘时会整文件覆盖，抹掉对方的 /new 分支）。
    // cacheDir 只是独立跑单个 adapter 时的兜底；无二者则退化为内存 Map（mock/沙箱零侵入）。
    this.sessionStore = opts.sessionStore
      ?? (opts.cacheDir ? new ModelSessionStore({ cacheDir: opts.cacheDir, logger: opts.logger }) : new Map());
  }

  get chatUrl() {
    return `${this.baseUrl}/chat/completions`;
  }

  /** 会话名只允许安全字符，防止注入（迁移自 hermes_adapter.js:54-56） */
  static sanitizeSessionKey(key) {
    return String(key ?? '').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 60);
  }

  /**
   * 主对话的稳定作用域：私聊按 QQ 号、群聊按群号，和会随 /new 轮换的
   * X-Hermes-Session-Id 分离。画像/表情匹配等 utility 会话不映射。
   */
  static getChatScopeKey(sessionKey) {
    const match = /^(group|private)_([1-9]\d{0,19})$/.exec(String(sessionKey ?? '').trim());
    return match ? `qq:${match[1]}:${match[2]}` : null;
  }

  /**
   * 计算以北京时间 (UTC+8) 每日 cutoffHour 点为首个分界的业务日期标记。
   * N=1（默认）输出 YYYYMMDD；N>1 追加周期后缀 _P（P 从 1 起，每 24/N 小时一个周期），
   * 分界瞬间归属新周期。默认 7 点、每日 1 轮，可由 model.sessionCutoffHour /
   * model.sessionRotationsPerDay 配置。严格基于 UTC 偏移计算，不受运行环境时区干扰。
   */
  static getBusinessDateTag(now = new Date(), cutoffHour = 7, rotationsPerDay = 1) {
    const d = now instanceof Date ? now : new Date(now);
    const bjAdjusted = new Date(d.getTime() + (8 - cutoffHour) * 3600000);
    const y = bjAdjusted.getUTCFullYear();
    const m = String(bjAdjusted.getUTCMonth() + 1).padStart(2, '0');
    const day = String(bjAdjusted.getUTCDate()).padStart(2, '0');
    const base = `${y}${m}${day}`;
    if (rotationsPerDay > 1) {
      // 位移后 getUTCHours() 恰为「距 cutoff 的小时数」(0-23)，直接按周期长度切段
      const period = Math.floor(bjAdjusted.getUTCHours() / (24 / rotationsPerDay)) + 1;
      return `${base}_${period}`;
    }
    return base;
  }

  getSessionId(sessionKey, now = new Date()) {
    const key = OpenAiCompatibleAdapter.sanitizeSessionKey(sessionKey);
    const currentTag = OpenAiCompatibleAdapter.getBusinessDateTag(now, this.sessionCutoffHour, this.sessionRotationsPerDay);
    const entry = this.sessionStore.get(key);
    if (this.sessionRotationEnabled === false) {
      if (entry?.sessionId) {
        if (entry.persistent !== true) this.sessionStore.set(key, { ...entry, persistent: true });
        return entry.sessionId;
      }
      const newId = `${this.sessionPrefix}${key}_${currentTag}`;
      this.sessionStore.set(key, { tag: currentTag, sessionId: newId, counter: 1, persistent: true });
      return newId;
    }
    if (!entry || entry.tag !== currentTag) {
      const newId = `${this.sessionPrefix}${key}_${currentTag}`;
      this.sessionStore.set(key, { tag: currentTag, sessionId: newId, counter: 1 });
      return newId;
    }
    return entry.sessionId;
  }

  /**
   * 重置会话：保留服务端旧会话以便后续查询，仅轮换会话 id 切换到新会话。
   * Hermes 的"新会话"语义 = 调用方轮换会话头，模型侧不解析 /new 文本。
   */
  async resetSession(sessionKey, now = new Date()) {
    const key = OpenAiCompatibleAdapter.sanitizeSessionKey(sessionKey);
    const currentTag = OpenAiCompatibleAdapter.getBusinessDateTag(now, this.sessionCutoffHour, this.sessionRotationsPerDay);
    const oldEntry = this.sessionStore.get(key);
    const prevCounter = (oldEntry?.tag === currentTag && Number.isInteger(oldEntry.counter)) ? oldEntry.counter : 1;
    const nextCounter = prevCounter + 1;
    const counterStr = String(nextCounter).padStart(2, '0');
    const newId = `${this.sessionPrefix}${key}_${currentTag}_#${counterStr}`;
    const next = { tag: currentTag, sessionId: newId, counter: nextCounter };
    if (this.sessionRotationEnabled === false) next.persistent = true;
    this.sessionStore.set(key, next);
    return newId;
  }

  /**
   * 生成回复。
   * @param {object} modelRequest  createModelRequest() 的产物
   * @param {object} [opts]
   * @param {(chunk: string) => void} [opts.onText] 流式回调，每收到一段文本触发
   * @param {(event: {id: string|null, name: string, status: string, args?: object, label?: string}) => void} [opts.onToolProgress] 工具开始通知（仅调用侧参数/摘要，不含结果）
   * @param {AbortSignal} [opts.signal]
   * @param {number} [opts.maxRetries] 单次调用重试上限；交接等持久写入不能自动重发
   * @returns {Promise<object>} ModelResponse
   */
  async generate(modelRequest, opts = {}) {
    const check = validateModelRequest(modelRequest);
    if (!check.valid) {
      throw new ModelError(`ModelRequest 非法: ${check.errors.join('; ')}`, {
        kind: 'protocol',
        correlationId: modelRequest?.correlationId,
        retryable: false,
      });
    }

    let lastError = null;
    const maxRetries = opts.maxRetries ?? this.maxRetries;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      opts.signal?.throwIfAborted();
      // 本次尝试是否已经把可见文本交给消费者（onText）。一旦吐过字，重试就会
      // 从头再流一遍，消费者那边看到的就是「第一段话发两遍」。
      const streamState = { emitted: false };
      try {
        return await this._generateOnce(modelRequest, { ...opts, streamState });
      } catch (err) {
        lastError = err;
        // 取消、鉴权、协议错误都不重试
        if (err?.name === 'AbortError') throw err;
        if (err instanceof ModelError && !err.retryable) throw err;
        if (streamState.emitted) {
          // 宁可少发也不复读：已经发出去的前缀撤不回来，重试只会让它出现两次。
          this.log.warn('流式响应已吐出可见文本，放弃重试以防复读', {
            attempt: attempt + 1,
            correlationId: modelRequest.correlationId,
            error: err.message,
          });
          throw err;
        }
        if (attempt < maxRetries) {
          this.log.warn('模型调用失败，重试', {
            attempt: attempt + 1,
            correlationId: modelRequest.correlationId,
            error: err.message,
          });
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }
      }
    }
    throw lastError;
  }

  async _generateOnce(modelRequest, opts) {
    const startedAt = Date.now();
    const stream = modelRequest.stream !== false;

    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (this.sessionHeader) {
      // sessionOverrideId：直接对指定上游会话发轮次（唤醒自投递），不走 sessionKey 派生
      const upstreamSessionId = modelRequest.sessionOverrideId
        || (modelRequest.sessionKey ? this.getSessionId(modelRequest.sessionKey) : null);
      if (upstreamSessionId) headers[this.sessionHeader] = upstreamSessionId;
    }
    if (this.sessionKeyHeader && modelRequest.sessionKey) {
      const scopeKey = OpenAiCompatibleAdapter.getChatScopeKey(modelRequest.sessionKey);
      if (scopeKey) headers[this.sessionKeyHeader] = scopeKey;
    }

    const body = {
      model: modelRequest.model ?? this.model,
      messages: modelRequest.messages,
      stream,
      ...modelRequest.generation,
    };
    if (modelRequest.tools?.length) body.tools = modelRequest.tools;

    const controller = new AbortController();
    const timeoutError = new ModelError('模型请求超时', {
      kind: 'timeout',
      correlationId: modelRequest.correlationId,
    });
    const timer = setTimeout(() => controller.abort(timeoutError), this.timeoutMs);

    const external = opts.signal;
    const onAbort = () => controller.abort(external.reason ?? new Error('interrupted'));
    if (external) {
      if (external.aborted) controller.abort(external.reason);
      else external.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const res = await this.fetchImpl(this.chatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new ModelError(`模型 API ${res.status}: ${errText.slice(0, 300)}`, {
          kind: res.status === 401 || res.status === 403 ? 'auth' : 'transport',
          status: res.status,
          correlationId: modelRequest.correlationId,
          retryable: res.status >= 500,
        });
      }

      const parsed = stream
        ? await this._readStream(res, opts.onText, opts.streamState, opts.onToolProgress)
        : await this._readJson(res, opts.onToolProgress);

      return createModelResponse({
        correlationId: modelRequest.correlationId,
        responseId: parsed.responseId ?? randomUUID(),
        model: body.model,
        rawText: parsed.text,
        toolCalls: parsed.toolCalls,
        usage: parsed.usage,
        latencyMs: Date.now() - startedAt,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        if (reason instanceof ModelError) throw reason;
        const aborted = new Error(reason?.message ?? '模型请求被取消');
        aborted.name = 'AbortError';
        throw aborted;
      }
      if (err instanceof ModelError) throw err;
      throw new ModelError(err?.message ?? String(err), {
        kind: 'transport',
        correlationId: modelRequest.correlationId,
        cause: err,
      });
    } finally {
      clearTimeout(timer);
      if (external) external.removeEventListener('abort', onAbort);
    }
  }

  /** 解析 SSE 流。合并自 hermes_adapter.js:150-199 与 bridge.js:945-966。 */
  async _readStream(res, onText, streamState, onToolProgress) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let responseId = null;
    const usage = { inputTokens: 0, outputTokens: 0 };
    const toolCalls = [];
    const callsByIndex = new Map();
    const notified = new Set();
    let eventType = '';
    let dataLines = [];
    const notify = (id, name, detail = {}) => {
      if (typeof name !== 'string' || !name || name.startsWith('_')) return;
      const key = id || name;
      if (notified.has(key)) return;
      notified.add(key);
      if (onToolProgress) {
        if (streamState) streamState.emitted = true;
        this._notifyToolProgress(onToolProgress, { id: id || null, name, status: 'running', ...detail });
      }
    };

    const handleData = (jsonStr, type) => {
      if (!jsonStr || jsonStr === '[DONE]') return;

      let json;
      try {
        json = JSON.parse(jsonStr);
      } catch {
        return; // 半截 JSON，忽略
      }

      if (type === 'hermes.tool.progress') {
        if (json.status === 'running') notify(json.toolCallId, json.tool,
          typeof json.label === 'string' ? { label: json.label } : {});
        return;
      }
      // 其他具名事件（思考、审批等）不属于回复文本或工具开始通知。
      if (type && type !== 'message') return;
      if (json.id && !responseId) responseId = json.id;
      if (json.usage) {
        usage.inputTokens = json.usage.prompt_tokens ?? usage.inputTokens;
        usage.outputTokens = json.usage.completion_tokens ?? usage.outputTokens;
      }

      const delta = json.choices?.[0]?.delta;
      if (delta?.content) {
        text += delta.content;
        // 标记「本次尝试吐过可见文本」：上层据此禁止重试，避免首段复读
        if (streamState) streamState.emitted = true;
        if (onText) onText(delta.content);
      }
      if (Array.isArray(delta?.tool_calls)) {
        for (const part of delta.tool_calls) {
          const index = part.index ?? 0;
          let call = callsByIndex.get(index);
          if (!call) {
            call = { id: '', type: 'function', function: { name: '', arguments: '' } };
            callsByIndex.set(index, call);
            toolCalls.push(call);
          }
          if (part.id) call.id = part.id;
          if (part.function?.name) call.function.name += part.function.name;
          if (part.function?.arguments) call.function.arguments += part.function.arguments;
          // 等完整调用参数，避免半截 JSON 抢占去重键而丢失摘要。
          const args = this._toolProgressArgs(call.function.arguments);
          if (args) notify(call.id || `index:${index}`, call.function.name, { args });
        }
      }
      if (json.choices?.[0]?.finish_reason) {
        for (const [index, call] of callsByIndex) {
          const args = this._toolProgressArgs(call.function.arguments);
          notify(call.id || `index:${index}`, call.function.name, args ? { args } : {});
        }
      }
    };
    const flushEvent = () => {
      if (dataLines.length) handleData(dataLines.join('\n'), eventType);
      eventType = '';
      dataLines = [];
    };
    const handleLine = (line) => {
      const cleaned = line.replace(/\r$/, '');
      if (!cleaned) { flushEvent(); return; }
      if (cleaned.startsWith('event:')) eventType = cleaned.slice(6).trim();
      if (cleaned.startsWith('data:')) dataLines.push(cleaned.slice(5).replace(/^ /, ''));
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);
    flushEvent();
    for (const [index, call] of callsByIndex) {
      const args = this._toolProgressArgs(call.function.arguments);
      notify(call.id || `index:${index}`, call.function.name, args ? { args } : {});
    }

    return { text, responseId, usage, toolCalls };
  }

  _toolProgressArgs(value) {
    try {
      const args = JSON.parse(value);
      return args && typeof args === 'object' && !Array.isArray(args) ? args : null;
    } catch { return null; }
  }

  _notifyToolProgress(callback, event) {
    // 进度回调失败不能导致模型重试，更不能重复执行工具。
    try {
      const pending = callback(event);
      if (pending?.catch) pending.catch(() => {});
    } catch {
      this.log.warn('工具进度回调失败（已忽略）');
    }
  }

  async _readJson(res, onToolProgress) {
    const json = await res.json();
    const choice = json.choices?.[0];
    if (onToolProgress) {
      for (const call of choice?.message?.tool_calls ?? []) {
        if (call.function?.name && !call.function.name.startsWith('_')) {
          const args = this._toolProgressArgs(call.function.arguments);
          this._notifyToolProgress(onToolProgress, { id: call.id || null, name: call.function.name, status: 'running', ...(args ? { args } : {}) });
        }
      }
    }
    return {
      text: choice?.message?.content ?? '',
      responseId: json.id ?? null,
      usage: {
        inputTokens: json.usage?.prompt_tokens ?? 0,
        outputTokens: json.usage?.completion_tokens ?? 0,
      },
      toolCalls: choice?.message?.tool_calls ?? [],
    };
  }

  /** 轻量探针：/models，避免真的消耗一次推理（迁移自 preflight.js:104） */
  async ping(timeoutMs = 8000) {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/models`, {
        headers: this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {},
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, detail: `鉴权失败 (HTTP ${res.status})：模型 apiKey 与服务端不一致` };
      }
      if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
      const data = await res.json().catch(() => ({}));
      const names = (data.data ?? []).map((m) => m.id);
      return { ok: true, detail: names.length ? `模型: ${names.slice(0, 3).join(', ')}` : '就绪' };
    } catch (err) {
      const why = err.name === 'TimeoutError' || err.name === 'AbortError' ? '请求超时' : err.message;
      return { ok: false, detail: `无法连接 ${this.baseUrl}: ${why}` };
    }
  }

  /**
   * 硬停该会话的在途轮（/stop 急停）。服务端对 agent 施加 hard interrupt，
   * 级联取消工具与子任务。无在途轮时 stopped=false（幂等，不算错误）。
   *
   * @param {string} sessionKey 与 generate() 同一的会话键
   * @returns {Promise<{ ok: boolean, stopped?: boolean, code?: string, detail?: string }>}
   */
  async stop(sessionKey, { timeoutMs = 8000 } = {}) {
    const key = OpenAiCompatibleAdapter.sanitizeSessionKey(sessionKey);
    if (!key) return { ok: false, code: 'invalid_input', detail: '空的会话键' };

    const url = `${this.baseUrl.replace(/\/v1$/, '')}/v1/chat/stop`;
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (this.sessionHeader) headers[this.sessionHeader] = this.getSessionId(sessionKey);

    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return { ok: true, stopped: Boolean(data.stopped) };
      return {
        ok: false,
        status: res.status,
        code: data.error?.code ?? `http_${res.status}`,
        detail: data.error?.message ?? `HTTP ${res.status}`,
      };
    } catch (err) {
      const why = err.name === 'TimeoutError' || err.name === 'AbortError' ? '请求超时' : err.message;
      return { ok: false, code: 'network_error', detail: why };
    }
  }

  /**
   * 把补充文本并入该会话正在生成的轮次（Hermes 原生 redirect）。
   * 服务端会取消在途模型请求、保留已生成前缀、把 correction 作为 user
   * 消息追加后继续；若该轮正在执行工具则降级为 steer（等工具跑完再注入）。
   *
   * @param {string} sessionKey 与 generate() 同一的会话键
   * @param {string} text 补充文本
   * @returns {Promise<{ ok: boolean, code?: string, detail?: string }>}
   *   ok=false 且 code='no_active_run'/'redirect_not_accepted' 表示没有在途轮可并入，
   *   调用方应回退到下一轮排队或硬打断。
   */
  async redirect(sessionKey, text, { timeoutMs = 8000, sessionOverrideId } = {}) {
    const key = OpenAiCompatibleAdapter.sanitizeSessionKey(sessionKey);
    const cleaned = String(text ?? '').trim();
    if (!key || !cleaned) return { ok: false, code: 'invalid_input', detail: '空的会话键或文本' };

    const url = `${this.baseUrl.replace(/\/v1$/, '')}/v1/chat/redirect`;
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (this.sessionHeader) headers[this.sessionHeader] = sessionOverrideId || this.getSessionId(sessionKey);

    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: cleaned }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.accepted) return { ok: true };
      return {
        ok: false,
        status: res.status,
        code: data.error?.code ?? `http_${res.status}`,
        detail: data.error?.message ?? `HTTP ${res.status}`,
      };
    } catch (err) {
      const why = err.name === 'TimeoutError' || err.name === 'AbortError' ? '请求超时' : err.message;
      return { ok: false, code: 'network_error', detail: why };
    }
  }
}
