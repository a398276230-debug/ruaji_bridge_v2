/**
 * storage/session-store.js — 会话状态（v2 独立存储，绝不碰旧 Bridge 数据）
 *
 * 承载三件旧 Bridge 用全局变量维护的东西：
 *   groupContextBuffer   群聊滑窗（bridge.js:23）
 *   consecutiveReplies   限流窗口（bridge.js:27）
 *
 * 频控采用的是**滑动窗口计数**：记下每次实际回复的时刻，判定时只看窗口内剩几条。
 * 阈值与窗口本身不在这里决定——那是 core/rate-limit-policy.js 的职责，本类
 * 只负责时间戳的存取（并按调用方给的窗口裁剪）。
 *   activeControllers    在途生成与打断（bridge.js:408, 1731-1739）
 *
 * 全部按 sessionId / executionKey 隔离，不再是模块级可变全局。
 */

export class SessionStore {
  /**
   * @param {object} opts
   * @param {number} [opts.windowSize=15]        滑窗保留条数
   * @param {number} [opts.rateLimitWindowMs=300000]
   * @param {() => number} [opts.now]
   */
  constructor(opts = {}) {
    this.windowSize = opts.windowSize ?? 15;
    this.rateLimitWindowMs = opts.rateLimitWindowMs ?? 300000;
    this.now = opts.now ?? Date.now;

    /** sessionId -> [{ nickname, text, time, userId }] */
    this.contextWindows = new Map();
    /** userId -> number[] 回复时间戳 */
    this.replyTimestamps = new Map();
    /** groupId -> number[] 群级回复时间戳（群白名单频控，与用户级分开存，避免群号/QQ号串账） */
    this.groupReplyTimestamps = new Map();
    /** executionKey -> { controller, startedAt, source, correlationId } */
    this.activeExecutions = new Map();
    /** executionKey -> { pending: [], timer } */
    this.pendingBuffers = new Map();
    this.stopBarriers = new Map();
  }

  // ===== 群聊滑窗 =====

  recordContext(sessionId, entry) {
    if (!sessionId || !entry?.text) return;
    let window = this.contextWindows.get(sessionId);
    if (!window) {
      window = [];
      this.contextWindows.set(sessionId, window);
    }
    window.push({
      messageId: entry.messageId ?? null,
      nickname: entry.nickname,
      text: entry.text,
      userId: entry.userId ?? null,
      time: entry.time ?? formatClock(this.now()),
    });
    while (window.length > this.windowSize) window.shift();
  }

  /**
   * 取最近 N 条历史消息（排除当前正在处理的消息）。
   * 第三参支持单个 messageId（旧用法）或整批 messageId 数组——
   * 防抖合并批次里每条都已入窗，只排最后一条会让先到的消息出现两遍（P1 联动）。
   */
  renderContext(sessionId, count, excludeMessageId = null) {
    if (!count || count <= 0) return '';
    let window = this.contextWindows.get(sessionId) ?? [];
    if (excludeMessageId) {
      const exclude = new Set(
        (Array.isArray(excludeMessageId) ? excludeMessageId : [excludeMessageId]).map(String),
      );
      window = window.filter((m) => !exclude.has(String(m.messageId)));
    }
    return window
      .slice(-count)
      .map((m) => `[${m.time}] ${m.nickname}: ${m.text}`)
      .join('\n');
  }

  getContextWindow(sessionId) {
    return [...(this.contextWindows.get(sessionId) ?? [])];
  }

  /** 获取指定用户在某会话中的最近发言列表 */
  getUserMessages(sessionId, userId, count = 50) {
    const window = this.contextWindows.get(sessionId) ?? [];
    const targetUid = String(userId);
    return window
      .filter((m) => String(m.userId) === targetUid)
      .slice(-count)
      .map((m) => `${m.nickname}: ${m.text}`);
  }

  // ===== 限流 =====

  /**
   * 记录一次实际回复（仅对命中频控名单的用户调用）。
   *
   * windowMs 允许按用户覆盖（名单条目可以带自己的窗口）：调用方从
   * rate-limit-policy 拿到该用户实际生效的窗口再传进来，避免"全局窗口
   * 改了但某个用户的单独窗口没跟着改"。
   *
   * @param {string|number} userId
   * @param {number} [windowMs=this.rateLimitWindowMs]
   */
  recordReply(userId, windowMs = this.rateLimitWindowMs) {
    const key = String(userId);
    const list = this._prune(this.replyTimestamps.get(key) ?? [], windowMs);
    list.push(this.now());
    // 兜底上限：窗口被配得很大（例如 24h）又持续刷屏时不让数组无限长
    if (list.length > MAX_REPLY_HISTORY) list.splice(0, list.length - MAX_REPLY_HISTORY);
    this.replyTimestamps.set(key, list);
  }

  /**
   * 统计窗口内的回复条数。**只读**——不用查询用的窗口去改写存储，
   * 否则同一份时间戳被两个不同窗口先后查询时会互相截断。
   *
   * @param {string|number} userId
   * @param {number} [windowMs=this.rateLimitWindowMs]
   */
  countRecentReplies(userId, windowMs = this.rateLimitWindowMs) {
    const key = String(userId);
    return this._prune(this.replyTimestamps.get(key) ?? [], windowMs).length;
  }

  /**
   * 记录一次该群实际产生的回复（仅对配了额度的群调用）。
   *
   * 与用户级计数分开存：一个数字可能既是群号又是 QQ 号，共用一个 Map 会串账。
   * windowMs 同样由调用方从 rate-limit-policy 取该群实际生效的窗口再传进来。
   *
   * @param {string|number} groupId
   * @param {number} [windowMs=this.rateLimitWindowMs]
   */
  recordGroupReply(groupId, windowMs = this.rateLimitWindowMs) {
    const key = String(groupId);
    const list = this._prune(this.groupReplyTimestamps.get(key) ?? [], windowMs);
    list.push(this.now());
    if (list.length > MAX_REPLY_HISTORY) list.splice(0, list.length - MAX_REPLY_HISTORY);
    this.groupReplyTimestamps.set(key, list);
  }

  /**
   * 取窗口内该群的回复时间戳（乱序，由策略层自行排序）。
   * **只读**——不用查询用的窗口去改写存储，与 countRecentReplies 同理。
   *
   * @param {string|number} groupId
   * @param {number} [windowMs=this.rateLimitWindowMs]
   * @returns {number[]}
   */
  getRecentGroupReplies(groupId, windowMs = this.rateLimitWindowMs) {
    return this._prune(this.groupReplyTimestamps.get(String(groupId)) ?? [], windowMs);
  }

  /**
   * 统计窗口内该群的回复条数。只读。
   *
   * @param {string|number} groupId
   * @param {number} [windowMs=this.rateLimitWindowMs]
   */
  countRecentGroupReplies(groupId, windowMs = this.rateLimitWindowMs) {
    return this.getRecentGroupReplies(groupId, windowMs).length;
  }

  _prune(list, windowMs = this.rateLimitWindowMs) {
    const cutoff = this.now() - (windowMs > 0 ? windowMs : this.rateLimitWindowMs);
    return list.filter((t) => t > cutoff);
  }

  // ===== 在途生成与打断 =====

  getActive(executionKey) {
    return this.activeExecutions.get(executionKey) ?? null;
  }

  holdForStop(executionKey) {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    this.stopBarriers.set(executionKey, pending);
    return () => {
      if (this.stopBarriers.get(executionKey) === pending) this.stopBarriers.delete(executionKey);
      release();
    };
  }

  async waitForStop(executionKey) {
    while (this.stopBarriers.has(executionKey)) await this.stopBarriers.get(executionKey);
  }

  isBusy(executionKey) {
    const active = this.activeExecutions.get(executionKey);
    return Boolean(active && !active.controller.signal.aborted);
  }

  beginExecution(executionKey, { controller, source, correlationId, sessionKey, wake, phase }) {
    this.activeExecutions.set(executionKey, {
      controller,
      source: source ?? 'direct',
      correlationId: correlationId ?? null,
      /** 该在途轮的模型会话键（redirect 目标），与 modelRequest.sessionKey 同源 */
      sessionKey: sessionKey ?? null,
      ...(wake ? { wake } : {}),
      ...(phase ? { phase } : {}),
      startedAt: this.now(),
    });
  }

  /**
   * 更新在途轮的执行阶段（preparing -> generating -> settling）。
   * 只有当前登记的 controller/signal 才允许更新，避免旧轮覆盖新轮。
   */
  setExecutionPhase(executionKey, signalOrController, phase) {
    const active = this.activeExecutions.get(executionKey);
    if (!active) return false;
    if (
      signalOrController
      && active.controller !== signalOrController
      && active.controller.signal !== signalOrController
    ) {
      return false;
    }
    active.phase = phase;
    return true;
  }

  /** 只有当前登记的 controller 才允许清理，避免误删后来者 */
  endExecution(executionKey, controller) {
    const active = this.activeExecutions.get(executionKey);
    if (!active || active.controller !== controller) return;
    this.activeExecutions.delete(executionKey);
    // 超时从交还会话起算，避免巡检抢在防抖定时器之前丢掉排队消息。
    if (active.wake || active.waitingForOutput) {
      for (const item of this.pendingBuffers.get(executionKey)?.pending ?? []) item.queuedAt = this.now();
    }
  }

  /**
   * 打断在途生成。
   * @returns {boolean} 是否真的打断了
   */
  preempt(executionKey, reason) {
    const active = this.activeExecutions.get(executionKey);
    if (!active || active.controller.signal.aborted) return false;
    active.controller.abort(reason);
    return true;
  }

  listActive() {
    return [...this.activeExecutions.entries()].map(([key, v]) => ({
      executionKey: key,
      source: v.source,
      correlationId: v.correlationId,
      startedAt: v.startedAt,
      elapsedMs: this.now() - v.startedAt,
    }));
  }

  // ===== 防抖缓冲 =====

  getBuffer(executionKey) {
    let buf = this.pendingBuffers.get(executionKey);
    if (!buf) {
      buf = { pending: [], timer: null };
      this.pendingBuffers.set(executionKey, buf);
    }
    return buf;
  }

  drainBuffer(executionKey) {
    const buf = this.getBuffer(executionKey);
    const items = buf.pending;
    buf.pending = [];
    return items;
  }

  /**
   * 把 drain 出来但本轮不处理的消息按原序放回队首。
   * 放回队首而不是队尾：drain 之后可能已经有新消息 push 进来，
   * 挂到队尾会让先到的消息排在后到的后面。
   */
  requeue(executionKey, items) {
    if (!items?.length) return;
    const buf = this.getBuffer(executionKey);
    buf.pending.unshift(...items);
  }

  /**
   * 从所有排队缓冲里切出已超时的排队项，其余原序保留。
   * 排队超时用：在途生成迟迟不结束时，等太久的消息直接舍弃并回执，
   * 不让后来的人无限堵在队列里。单项的入队时间记在 item.queuedAt。
   *
   * @param {number} maxAgeMs 超时阈值；<=0 视为关闭，恒返回空
   * @param {number} [now] 当前时间，默认 this.now()
   * @returns {{ inbound: object, decision: object, queuedAt: number }[]}
   */
  drainExpiredPending(maxAgeMs, now = this.now()) {
    const expired = [];
    if (!(Number(maxAgeMs) > 0)) return expired;
    const cutoff = now - maxAgeMs;
    for (const [key, buf] of this.pendingBuffers) {
      // 唤醒轮可能长时间运行工具，真实入站必须等到它交还会话。
      const active = this.getActive(key);
      if (!buf.pending.length || active?.wake || active?.waitingForOutput) continue;
      const keep = [];
      for (const item of buf.pending) {
        if (item.queuedAt != null && item.queuedAt <= cutoff) expired.push(item);
        else keep.push(item);
      }
      buf.pending = keep;
    }
    return expired;
  }

  clearAllTimers() {
    for (const buf of this.pendingBuffers.values()) {
      if (buf.timer) {
        clearTimeout(buf.timer);
        buf.timer = null;
      }
    }
  }
}

/** 单个用户保留的回复时间戳上限，防极端刷屏 + 超大窗口把内存撑爆 */
const MAX_REPLY_HISTORY = 500;

function formatClock(ts) {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}
