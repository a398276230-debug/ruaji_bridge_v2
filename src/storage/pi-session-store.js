/**
 * storage/pi-session-store.js — Pi 会话 JSONL 纯只读存储访问层
 *
 * 铁律：
 *   1. 纯只读访问 `.pi/sessions`，绝不创建、修改、移动或删除任何会话文件。
 *   2. 大型 session jsonl 可能达到数十 MB，严禁同步 readFileSync 整本读入阻塞事件循环。
 *      统一采用 fs.promises.open 分块读取（首部切片读 session 元信息 + 尾部逆向分块读消息）。
 *   3. 容忍末尾半行：Pi 正在追加写入时最后一行可能是不完整 JSON，解析失败时静默忽略。
 */

import fs from 'node:fs';
import path from 'node:path';

const HEAD_CHUNK_BYTES = 32 * 1024;
const TAIL_CHUNK_BYTES = 256 * 1024;
const MAX_TAIL_SCAN_BYTES = 4 * 1024 * 1024;

/**
 * 从 message.content 中提取拼接后的纯文本
 * @param {unknown} content
 * @returns {string}
 */
export function extractTextFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  return parts.join('\n\n').trim();
}

/**
 * 从 assistant message.content 中提取调用的工具名称列表
 * @param {unknown} content
 * @returns {string[]}
 */
export function extractToolNamesFromContent(content) {
  if (!Array.isArray(content)) return [];
  const names = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'toolCall' || item.type === 'tool_use' || item.type === 'toolUse') {
      const name = String(item.name || item.toolName || 'unknown').trim();
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

/**
 * 安全解析多行 JSONL 文本
 * @param {string} rawText
 * @param {object} [opts]
 * @param {boolean} [opts.dropFirstPartial=false] 切片非文件开头时丢弃首行残片
 * @param {boolean} [opts.tolerateTrailingPartial=true] 容忍末尾正在写入的半行
 * @returns {object[]}
 */
export function parseJsonlLines(rawText, { dropFirstPartial = false, tolerateTrailingPartial = true } = {}) {
  if (!rawText) return [];
  const lines = rawText.split(/\r?\n/);
  if (dropFirstPartial && lines.length > 0) {
    lines.shift();
  }
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        records.push(parsed);
      }
    } catch {
      // 末尾半行或切片边界残行静默忽略，绝不抛异常
      if (tolerateTrailingPartial || i === lines.length - 1 || i === 0) {
        continue;
      }
    }
  }
  return records;
}

/**
 * 从文件首部切片读取第一条完整 JSON 行（通常为 type === 'session'）
 * @param {fs.promises.FileHandle} fh
 * @param {number} fileSize
 * @returns {Promise<object|null>}
 */
async function readHeadSessionRecord(fh, fileSize) {
  if (fileSize <= 0) return null;
  const readLen = Math.min(fileSize, HEAD_CHUNK_BYTES);
  const buf = Buffer.allocUnsafe(readLen);
  const { bytesRead } = await fh.read(buf, 0, readLen, 0);
  if (bytesRead <= 0) return null;
  const text = buf.subarray(0, bytesRead).toString('utf8');
  const records = parseJsonlLines(text, { dropFirstPartial: false, tolerateTrailingPartial: true });
  return records.find((r) => r.type === 'session') ?? records[0] ?? null;
}

/**
 * 从文件尾部读取切片并解析 JSONL 记录；若还没找到满足 predicate 的条件，可向前扩展读取
 * @param {fs.promises.FileHandle} fh
 * @param {number} fileSize
 * @param {(records: object[]) => boolean} [isSufficient]
 * @returns {Promise<object[]>}
 */
async function readTailRecords(fh, fileSize, isSufficient) {
  if (fileSize <= 0) return [];
  let bytesToRead = Math.min(fileSize, TAIL_CHUNK_BYTES);
  const maxBytes = Math.min(fileSize, MAX_TAIL_SCAN_BYTES);

  for (;;) {
    const offset = Math.max(0, fileSize - bytesToRead);
    const buf = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await fh.read(buf, 0, bytesToRead, offset);
    if (bytesRead <= 0) return [];
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const records = parseJsonlLines(text, {
      dropFirstPartial: offset > 0,
      tolerateTrailingPartial: true,
    });
    if (!isSufficient || isSufficient(records) || offset === 0 || bytesToRead >= maxBytes) {
      return records;
    }
    bytesToRead = Math.min(maxBytes, bytesToRead * 2);
  }
}

/**
 * 根据记录序列分析当前会话状态与最新 assistant 回复
 * @param {object[]} records
 * @returns {{
 *   model: string,
 *   provider: string,
 *   status: 'toolUse'|'error'|'aborted'|'stop'|'idle',
 *   statusLabel: string,
 *   stopReason: string,
 *   toolNames: string[],
 *   latestText: string,
 *   stagedText: string,
 *   errorMessage: string,
 *   lastActivityAt: string|null,
 *   hasAssistant: boolean
 * }}
 */
export function summarizeRecords(records) {
  let model = '';
  let provider = '';
  let lastActivityAt = null;
  /** @type {object|null} */
  let latestAssistant = null;
  let latestAssistantIdx = -1;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.timestamp) lastActivityAt = rec.timestamp;
    if (rec.type === 'model_change') {
      if (rec.modelId) model = String(rec.modelId);
      if (rec.provider) provider = String(rec.provider);
    } else if (rec.type === 'message' && rec.message && typeof rec.message === 'object') {
      const msg = rec.message;
      if (msg.model) model = String(msg.model);
      if (msg.provider) provider = String(msg.provider);
      if (msg.role === 'assistant') {
        latestAssistant = msg;
        latestAssistantIdx = i;
      }
    }
  }

  if (!latestAssistant) {
    return {
      model: model || 'unknown',
      provider,
      status: 'idle',
      statusLabel: '等待回复/尚无助手输出',
      stopReason: '',
      toolNames: [],
      latestText: '',
      stagedText: '',
      errorMessage: '',
      lastActivityAt,
      hasAssistant: false,
    };
  }

  const stopReason = String(latestAssistant.stopReason || 'stop');
  const directText = extractTextFromContent(latestAssistant.content);
  const toolNames = extractToolNamesFromContent(latestAssistant.content);
  const rawErr = latestAssistant.errorMessage || latestAssistant.error || '';
  const errorMessage = typeof rawErr === 'string' ? rawErr : JSON.stringify(rawErr);

  // 查找最近一次带有效 text 的阶段性内容（若最后一条是 toolUse 且自身无 text，或需要阶段文本兜底）
  let stagedText = directText;
  if (!stagedText) {
    for (let i = latestAssistantIdx - 1; i >= 0; i--) {
      const rec = records[i];
      if (rec.type !== 'message' || !rec.message) continue;
      if (rec.message.role === 'user') {
        // 遇到本轮 user 起点即可停止向前跨轮搜索；若本轮内没有，再退回更早一轮带文本的 assistant
        break;
      }
      if (rec.message.role === 'assistant') {
        const t = extractTextFromContent(rec.message.content);
        if (t) {
          stagedText = t;
          break;
        }
      }
    }
    if (!stagedText) {
      for (let i = latestAssistantIdx - 1; i >= 0; i--) {
        const rec = records[i];
        if (rec.type === 'message' && rec.message?.role === 'assistant') {
          const t = extractTextFromContent(rec.message.content);
          if (t) {
            stagedText = t;
            break;
          }
        }
      }
    }
  }

  if (stopReason === 'toolUse') {
    const toolLabel = toolNames.length > 0 ? toolNames.join(', ') : 'unknown';
    return {
      model: model || 'unknown',
      provider,
      status: 'toolUse',
      statusLabel: `执行中（正在调用工具：${toolLabel}）`,
      stopReason,
      toolNames,
      latestText: directText,
      stagedText,
      errorMessage: '',
      lastActivityAt,
      hasAssistant: true,
    };
  }

  if (stopReason === 'error' || stopReason === 'aborted') {
    const prefix = stopReason === 'error' ? '报错' : '已中止';
    const reasonText = errorMessage ? `：${errorMessage}` : '';
    return {
      model: model || 'unknown',
      provider,
      status: stopReason,
      statusLabel: `${prefix}${reasonText}`,
      stopReason,
      toolNames,
      latestText: directText,
      stagedText,
      errorMessage,
      lastActivityAt,
      hasAssistant: true,
    };
  }

  return {
    model: model || 'unknown',
    provider,
    status: 'stop',
    statusLabel: '已停笔',
    stopReason,
    toolNames,
    latestText: directText,
    stagedText,
    errorMessage: '',
    lastActivityAt,
    hasAssistant: true,
  };
}

/**
 * 从文件名推导兜底 UUID（当首行 session 记录缺失时使用）
 * @param {string} filename
 * @returns {string}
 */
function fallbackIdFromFilename(filename) {
  const base = path.basename(filename, '.jsonl');
  const idx = base.indexOf('_');
  return idx !== -1 ? base.slice(idx + 1) : base;
}

export class PiSessionStore {
  /**
   * @param {object} [opts]
   * @param {string} [opts.sessionsRoot='F:/harness/.pi/sessions']
   * @param {number} [opts.cacheTtlMs=3000]
   * @param {number} [opts.activeWindowMs=300000]
   * @param {object} [opts.logger]
   */
  constructor(opts = {}) {
    this.sessionsRoot = opts.sessionsRoot ?? 'F:/harness/.pi/sessions';
    this.cacheTtlMs = opts.cacheTtlMs ?? 3000;
    this.activeWindowMs = opts.activeWindowMs ?? 300000;
    this.log = opts.logger?.child?.({ component: 'pi-session-store' }) ?? opts.logger ?? console;
    this._listCache = { expiresAt: 0, items: null };
  }

  /**
   * 扫描 sessionsRoot 下所有会话文件（按 mtimeMs 倒序）
   * @param {object} [opts]
   * @param {boolean} [opts.forceRefresh=false]
   * @returns {Promise<Array<{ filePath: string, slugDir: string, mtimeMs: number, size: number }>>}
   */
  async _scanFiles({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this._listCache.items && now < this._listCache.expiresAt) {
      return this._listCache.items;
    }

    const root = this.sessionsRoot;
    let dirEntries;
    try {
      dirEntries = await fs.promises.readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }

    const candidates = [];
    await Promise.all(
      dirEntries.map(async (entry) => {
        const fullPath = path.join(root, entry.name);
        if (entry.isDirectory()) {
          let subEntries;
          try {
            subEntries = await fs.promises.readdir(fullPath, { withFileTypes: true });
          } catch {
            return;
          }
          await Promise.all(
            subEntries.map(async (sub) => {
              if (!sub.isFile() || !sub.name.endsWith('.jsonl')) return;
              const filePath = path.join(fullPath, sub.name);
              try {
                const st = await fs.promises.stat(filePath);
                if (st.size > 0) {
                  candidates.push({
                    filePath,
                    slugDir: entry.name,
                    mtimeMs: st.mtimeMs,
                    size: st.size,
                  });
                }
              } catch {
                // ignore vanished file
              }
            }),
          );
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          try {
            const st = await fs.promises.stat(fullPath);
            if (st.size > 0) {
              candidates.push({
                filePath: fullPath,
                slugDir: '',
                mtimeMs: st.mtimeMs,
                size: st.size,
              });
            }
          } catch {
            // ignore
          }
        }
      }),
    );

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (this.cacheTtlMs > 0) {
      this._listCache = {
        expiresAt: now + this.cacheTtlMs,
        items: candidates,
      };
    }
    return candidates;
  }

  /**
   * 读取单个会话文件的头部元信息与尾部状态
   * @param {{ filePath: string, slugDir?: string, mtimeMs?: number, size?: number }} fileMeta
   * @returns {Promise<object|null>}
   */
  async inspectSessionFile(fileMeta) {
    const filePath = typeof fileMeta === 'string' ? fileMeta : fileMeta.filePath;
    let fh;
    try {
      const st =
        typeof fileMeta === 'object' && fileMeta.size != null && fileMeta.mtimeMs != null
          ? fileMeta
          : await fs.promises.stat(filePath);
      fh = await fs.promises.open(filePath, 'r');
      const head = await readHeadSessionRecord(fh, st.size);
      const tailRecords = await readTailRecords(fh, st.size, (recs) => {
        // 至少找到一条带文本的 assistant 或已覆盖到文件开头
        let hasAssistant = false;
        let hasTextAssistant = false;
        for (const r of recs) {
          if (r.type === 'message' && r.message?.role === 'assistant') {
            hasAssistant = true;
            if (extractTextFromContent(r.message.content)) {
              hasTextAssistant = true;
              break;
            }
          }
        }
        return hasTextAssistant || (hasAssistant && recs.some((r) => r.type === 'message' && r.message?.role === 'user'));
      });

      const id = String(head?.id || fallbackIdFromFilename(filePath));
      const shortId = id.slice(0, 8);
      const cwd = String(head?.cwd || '');
      const projectName = cwd ? path.basename(cwd.replace(/[\\/]+$/, '')) || cwd : (fileMeta.slugDir || 'unknown');
      const startedAt = head?.timestamp || null;
      const summary = summarizeRecords(tailRecords);

      return {
        id,
        shortId,
        cwd,
        projectName,
        startedAt,
        filePath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        ...summary,
      };
    } catch (err) {
      this.log.warn?.('读取 Pi session 文件失败', { filePath, error: err.message });
      return null;
    } finally {
      if (fh) {
        await fh.close().catch(() => {});
      }
    }
  }

  /**
   * 列出最近更新的 N 个 session（按文件 mtime 倒序）
   * @param {object} [opts]
   * @param {number} [opts.limit=8]
   * @param {boolean} [opts.forceRefresh=false]
   * @returns {Promise<object[]>}
   */
  async listRecentSessions({ limit = 8, forceRefresh = false } = {}) {
    const files = await this._scanFiles({ forceRefresh });
    const slice = files.slice(0, Math.max(1, Math.min(50, limit)));
    const results = await Promise.all(slice.map((f) => this.inspectSessionFile(f)));
    return results.filter(Boolean);
  }

  /**
   * 获取最近活跃的 session 列表（在 activeWindowMs 内更新，或最后一条仍处于 toolUse 状态）
   * @param {object} [opts]
   * @param {number} [opts.activeWindowMs]
   * @param {number} [opts.maxScan=20]
   * @param {number} [opts.nowMs]
   * @returns {Promise<object[]>}
   */
  async listActiveSessions({ activeWindowMs = this.activeWindowMs, maxScan = 20, nowMs = Date.now() } = {}) {
    const recent = await this.listRecentSessions({ limit: maxScan });
    return recent.filter((s) => {
      const ageMs = Math.max(0, nowMs - s.mtimeMs);
      if (ageMs <= activeWindowMs) return true;
      // 刚在短时间内进入 toolUse 的也视为活跃
      if (s.status === 'toolUse' && ageMs <= activeWindowMs * 3) return true;
      return false;
    });
  }

  /**
   * 按短 ID 前缀、完整 ID 或文件路径解析唯一 session
   * @param {string} idOrPrefix
   * @returns {Promise<{ status: 'ok', session: object } | { status: 'ambiguous', candidates: object[] } | { status: 'not_found', candidates: [] }>}
   */
  async resolveSession(idOrPrefix) {
    const query = String(idOrPrefix ?? '').trim();
    if (!query) return { status: 'not_found', candidates: [] };

    // 若直接传入了存在的 jsonl 路径
    if (query.endsWith('.jsonl') && fs.existsSync(query)) {
      const session = await this.inspectSessionFile(query);
      if (session) return { status: 'ok', session };
    }

    const qLower = query.toLowerCase();
    const files = await this._scanFiles();

    // 先通过文件名快速筛选（Pi 会话文件名格式为 `<timestamp>_<uuid>.jsonl`），
    // 再对文件名不含 uuid 的自定义 fixture 文件做首行读取匹配
    const fastMatches = [];
    const needHeadInspect = [];
    for (const f of files) {
      const base = path.basename(f.filePath, '.jsonl').toLowerCase();
      const underscoreIdx = base.indexOf('_');
      const fileUuid = underscoreIdx !== -1 ? base.slice(underscoreIdx + 1) : base;
      if (fileUuid.startsWith(qLower) || base.startsWith(qLower)) {
        fastMatches.push(f);
      } else {
        needHeadInspect.push(f);
      }
    }

    let matchedSessions = (await Promise.all(fastMatches.map((f) => this.inspectSessionFile(f)))).filter(Boolean);

    // 若快速文件名未命中，或存在自定义文件名，扫描其余文件的真实首行 session.id（限制上限防海量文件卡顿）
    if (matchedSessions.length === 0 || needHeadInspect.length <= 100) {
      const extraFiles = needHeadInspect.slice(0, 150);
      const extraSessions = (await Promise.all(extraFiles.map((f) => this.inspectSessionFile(f)))).filter(Boolean);
      for (const s of extraSessions) {
        if (s.id.toLowerCase().startsWith(qLower) && !matchedSessions.some((m) => m.filePath === s.filePath)) {
          matchedSessions.push(s);
        }
      }
    }

    // 精确过滤一次：确保 session.id 或文件名确实前缀匹配
    matchedSessions = matchedSessions.filter((s) => {
      const idLower = s.id.toLowerCase();
      const baseLower = path.basename(s.filePath, '.jsonl').toLowerCase();
      return idLower.startsWith(qLower) || baseLower.startsWith(qLower);
    });

    // 若有完全精确命中某个完整 ID，则直接唯一返回
    const exact = matchedSessions.find((s) => s.id.toLowerCase() === qLower);
    if (exact) return { status: 'ok', session: exact };

    if (matchedSessions.length === 1) {
      return { status: 'ok', session: matchedSessions[0] };
    }
    if (matchedSessions.length > 1) {
      return { status: 'ambiguous', candidates: matchedSessions.slice(0, 10) };
    }
    return { status: 'not_found', candidates: [] };
  }

  /**
   * 提取指定会话最近 N 轮（user 提问 + assistant 回复摘要）
   * @param {object|string} sessionOrId
   * @param {number} [turnsCount=3]
   * @returns {Promise<{ status: string, session?: object, turns?: Array<{ userText: string, assistantText: string, statusLabel: string, timestamp: string|null }>, candidates?: object[] }>}
   */
  async getRecentTurns(sessionOrId, turnsCount = 3) {
    let session = typeof sessionOrId === 'object' && sessionOrId?.filePath ? sessionOrId : null;
    if (!session) {
      const resolved = await this.resolveSession(String(sessionOrId ?? ''));
      if (resolved.status !== 'ok') return resolved;
      session = resolved.session;
    }

    let fh;
    try {
      const st = await fs.promises.stat(session.filePath);
      fh = await fs.promises.open(session.filePath, 'r');
      const records = await readTailRecords(fh, st.size, (recs) => {
        const userCount = recs.filter((r) => r.type === 'message' && r.message?.role === 'user').length;
        return userCount >= turnsCount;
      });

      const turns = [];
      let currentTurn = null;

      for (const rec of records) {
        if (rec.type !== 'message' || !rec.message) continue;
        const msg = rec.message;
        if (msg.role === 'user') {
          if (currentTurn) turns.push(currentTurn);
          currentTurn = {
            userText: extractTextFromContent(msg.content) || '(非文本输入)',
            assistantText: '',
            statusLabel: '等待回复',
            timestamp: rec.timestamp || null,
          };
        } else if (msg.role === 'assistant') {
          if (!currentTurn) {
            currentTurn = {
              userText: '(更早的提问)',
              assistantText: '',
              statusLabel: '',
              timestamp: rec.timestamp || null,
            };
          }
          const t = extractTextFromContent(msg.content);
          if (t) currentTurn.assistantText = t;
          const sr = String(msg.stopReason || 'stop');
          if (sr === 'toolUse') {
            const tools = extractToolNamesFromContent(msg.content);
            currentTurn.statusLabel = `执行中（工具：${tools.join(', ') || 'unknown'}）`;
          } else if (sr === 'error' || sr === 'aborted') {
            const err = msg.errorMessage || msg.error || '';
            currentTurn.statusLabel = `${sr === 'error' ? '报错' : '已中止'}${err ? `：${err}` : ''}`;
          } else {
            currentTurn.statusLabel = '已停笔';
          }
          if (rec.timestamp) currentTurn.timestamp = rec.timestamp;
        }
      }
      if (currentTurn) turns.push(currentTurn);

      return {
        status: 'ok',
        session,
        turns: turns.slice(-Math.max(1, Math.min(10, turnsCount))),
      };
    } catch (err) {
      this.log.warn?.('读取 Pi session 对话轮次失败', { filePath: session.filePath, error: err.message });
      return { status: 'ok', session, turns: [] };
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }
}
