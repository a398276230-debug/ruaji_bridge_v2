/**
 * orchestration/command-flow.js — 管理与查询命令
 *
 * 命令在本层直接执行，不发给模型。迁移自 bridge.js:1499-1681。
 *
 * 命令、别名、默认权限统一登记在 core/command-registry.js。
 * 管理员逐命令显式授权；敏感命令只对主人开放。
 *
 * /model 通过受鉴权的 Hermes API 管理会话锁及 profile 默认模型，不运行本地脚本。
 *
 * 命令文本一律取自 textOnly（剔除全部 CQ 码），并剥掉开头的名字呼唤——
 * 用 content 会因为 @ 被转成 " @瑞姬 " 而导致 "@瑞姬 /new" 命中不了。
 *
 * 群聊里还要过一道**定向门禁**（isCommandTargetedAtBot）：@ 了别人又没 @ 瑞姬的
 * 消息里的 "/xxx" 是发给那个人的，不是给瑞姬的命令（历史事故：@其他 bot /stop
 * 误触发主人的急停）。私聊与 @ 到瑞姬 / 叫名字 / 不 @ 人的消息照旧。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createOutboundMessage, MESSAGE_TYPES } from '../contracts/messages.js';
import { PreemptedError } from '../contracts/errors.js';
import { deriveCommandText, extractAtTargets } from '../adapters/napcat/inbound-normalizer.js';
import { formatBar, getRelationStage, INITIAL_AFFECTION } from '../storage/affection-store.js';
import { stripAffTags } from '../middleware/affection.js';
import { mergeUnique } from '../storage/portrayal-store.js';
import { getIdentityRole, canUseCommand } from '../core/permission-policy.js';
import { splitIntoSegments } from './sentence-splitter.js';
import { PiSessionStore } from '../storage/pi-session-store.js';
import { ProcessProbe } from '../adapters/pi/process-probe.js';

import { segmentsToText } from '../adapters/napcat/cq.js';
import { isLoopback } from '../plugins/manifest-loader.js';
import { findCommand } from '../core/command-registry.js';
import {
  BRIDGE_UNSUPPORTED_HERMES_HINTS,
  canUseHermesCommand,
  deriveHermesScopeKey,
  indexHermesCommands,
  requiredRoleForHermesInvocation,
  splitSlashCommand,
} from '../core/hermes-command-map.js';
import { sendLaneKey } from './session-send-queue.js';

/**
 * 解析命令末尾的数字参数（如 /画像 @某人 50、/冷暴力 @某人 30）。
 *
 * 必须先剥掉 @提及再匹配：message_format=array 的事件里 raw_message 可能为空，
 * inbound.text 走 segmentsToText 兜底，at 段会被渲染成 "@123456"（cq.js:141）。
 * 不剥的话 "/冷暴力 @2260757842" 会把 QQ 号尾巴当成时长解析出 57842 分钟。
 */
export function parseTrailingInt(text, { min, max, fallback }) {
  const stripped = String(text ?? '')
    .replace(/\[CQ:[^\]]*\]/g, ' ')
    .replace(/@\d+/g, ' ');
  const matched = stripped.match(/(?:^|\s)(\d{1,5})\s*$/);
  if (!matched) return fallback;
  const parsed = parseInt(matched[1], 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

/**
 * 群聊命令定向门禁：这条 "/xxx" 是不是发给瑞姬的？
 *
 * 私聊没有第三方在场，永远算。群聊里 @ 了别人（@别的 bot / @某人 / @全体成员）
 * 又没有 @ 瑞姬时，这条消息是发给那个人的——里面的 "/stop" 只能是给对方的命令，
 * 绝不能拿去掐瑞姬自己在途的生成（实测事故：主人 @其他 bot 发 /stop，桥接误当成
 * 主人的急停执行了）。同时 @ 了瑞姬与别人时以 @ 瑞姬 为准（isAtBot 直接放行）。
 *
 * 判定只读规范化后的契约字段：isAtBot / isAtOthers 都由
 * adapters/napcat/inbound-normalizer 从原始 CQ 码与 segment 里算好，编排层不自己
 * 解析 @ 码（架构职责分层）。
 *
 * 群聊里既不 @ 人也不叫名字的 "/xxx" 照旧放行——保留原行为，只收口"@ 了别人"这一类。
 */
export function isCommandTargetedAtBot(inbound) {
  if (inbound?.messageType !== MESSAGE_TYPES.GROUP) return true;
  if (inbound?.flags?.isAtBot === true) return true;
  return inbound?.flags?.isAtOthers !== true;
}

const MODEL_USAGE = '/model <模型> [--provider <供应商>] [--reasoning <级别>] [--global]；/model --reset 恢复全局默认。';

function parseModelCommand(cmd) {
  const tokens = cmd.replace(/^\/{1,3}model\s*/i, '').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || (tokens.length === 1 && ['list', '列表', 'current', '当前'].includes(tokens[0]))) return { action: 'show' };
  if (tokens.length === 1 && ['--reset', '--default', 'reset'].includes(tokens[0])) return { action: 'reset' };
  const payload = {};
  let global = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith('-')) {
      if (payload.model) throw new Error('只能指定一个模型。');
      payload.model = token;
      continue;
    }
    const at = token.indexOf('=');
    const flag = at < 0 ? token : token.slice(0, at);
    if (at < 0 && ['--global', '-g'].includes(flag) && !global) { global = true; continue; }
    const provider = ['--provider', '-p'].includes(flag);
    const reasoning = ['--reasoning', '--effort'].includes(flag);
    if (!provider && !reasoning) throw new Error(`未知或重复参数：${flag}`);
    const value = at < 0 ? tokens[++i] : token.slice(at + 1);
    if (!value || value.startsWith('-')) throw new Error(`${flag} 缺少参数。`);
    if (provider && !payload.provider) payload.provider = value;
    else if (reasoning && !payload.model_options) {
      const effort = value.toLowerCase();
      if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)) throw new Error('无效 reasoning 级别。');
      payload.model_options = { reasoning_effort: effort };
    } else throw new Error(`重复参数：${flag}`);
  }
  if (!payload.model) throw new Error('请指定模型。');
  return { action: global ? 'global' : 'set', payload };
}

// Phase 3 导出完整命令名（含父组），默认权限由宿主显式导出为 member。
// 同名注册与父组权限取交集，避免公开别名覆盖受限命令。
function indexShimCommands(rows) {
  const entries = [];
  for (const row of rows) {
    if (typeof row?.command !== 'string' || !row.command.trim()) continue;
    for (const value of [row.command, ...(Array.isArray(row.aliases) ? row.aliases : [])]) {
      if (typeof value !== 'string') continue;
      const name = value.trim().replace(/^[/#]/, '');
      if (name) entries.push({ name, permission: row.permission });
    }
  }
  return entries.sort((a, b) => b.name.length - a.name.length);
}

function allowsShimCommand(role, permission) {
  switch (permission) {
    case 'all': case 'member': return true;
    case 'admin': return role === 'owner' || role === 'admin';
    case 'owner': return role === 'owner';
    default: return false;
  }
}

export class CommandFlow {
  /**
   * @param {object} opts
   * @param {import('../adapters/model/model-router.js').ModelRouter} opts.modelRouter
   * @param {import('../storage/affection-store.js').AffectionStore} opts.affectionStore
   * @param {import('../storage/portrayal-store.js').PortrayalStore} [opts.portrayalStore]
   * @param {import('./portrayal-worker.js').PortrayalWorker} [opts.portrayalWorker]
   * @param {import('../storage/session-store.js').SessionStore} [opts.sessionStore]
   * @param {import('../adapters/napcat/sender.js').Sender} opts.sender
   * @param {object} opts.config
   * @param {import('../core/logger.js').Logger} opts.logger
   */
  constructor(opts = {}) {
    this.models = opts.modelRouter;
    this.hermesApi = opts.hermesApi;
    this.affection = opts.affectionStore;
    this.portrayal = opts.portrayalStore ?? null;
    this.portrayalWorker = opts.portrayalWorker ?? null;
    this.sessions = opts.sessionStore ?? null;
    this.memes = opts.memeStore;
    this.piSessions = opts.piSessionStore ?? (opts.config?.pi ? new PiSessionStore({
      sessionsRoot: opts.config.pi.sessionsRoot,
      cacheTtlMs: opts.config.pi.cacheTtlMs,
      activeWindowMs: opts.config.pi.activeWindowMs,
      logger: opts.logger,
    }) : null);
    this.piProbe = opts.piProcessProbe ?? (opts.config?.pi ? new ProcessProbe({
      cacheTtlMs: opts.config.pi.cacheTtlMs,
      logger: opts.logger,
    }) : null);
    this.sender = opts.sender;
    /** 会话级输出互斥（可选注入）：命令回执不许插进主回复/唤醒通知的分段序列里 */
    this.outputQueue = opts.sessionSendQueue ?? null;
    this.config = opts.config;
    this.log = opts.logger?.child({ component: 'command-flow' }) ?? console;
    this.hostUrl = opts.config?.unifiedHost?.baseUrl || '';
    this.commandCache = { entries: [], expiresAt: 0, pending: null };
    this.hermesCommandCache = { index: indexHermesCommands(), expiresAt: 0, pending: null };
    this.fetch = opts.fetchImpl ?? globalThis.fetch;
  }

  /**
   * @param {object} inbound
   * @returns {Promise<{ handled: boolean, command: string|null }>}
   */
  async handle(inbound) {
    const cmd = deriveCommandText(inbound.text, this.config.identity.botName);
    if (!cmd.startsWith('/') && !cmd.startsWith('#')) return { handled: false, command: null };

    // 群聊定向门禁：@ 了别人又没 @ 瑞姬的消息里的命令不是给她的。
    // 返回 handled:false 而不是静默吞掉——这条消息只是"不是命令"，后续该走
    // 正常群聊链路（裁决 / 忽略 / 插话），不该因为正文带个斜杠就被特殊对待。
    if (!isCommandTargetedAtBot(inbound)) {
      this.log.debug('群聊命令未指向机器人，按普通消息放行', {
        correlationId: inbound.correlationId,
        groupId: inbound.groupId,
        userId: inbound.userId,
        command: cmd,
      });
      return { handled: false, command: null };
    }

    const entry = findCommand(cmd);
    if (!entry) return this._handleShimCommand(inbound, cmd);
    const role = getIdentityRole(inbound.userId, this.config.identity);
    inbound.flags.isCommand = true;
    if (!canUseCommand(role, entry.id, this.config.identity)) return this._deny(inbound, entry.id);
    if (entry.forward) return { handled: false, command: null };
    if (this.config.favourUltraEnabled && entry.favour) {
      const alias = entry.aliases.find((alias) => cmd === alias || (cmd.startsWith(alias) && /^\s/.test(cmd.slice(alias.length))));
      return this._relayFavourCommand(inbound, entry.id + cmd.slice(alias?.length ?? entry.id.length));
    }
    if (entry.template) return this[entry.handler](inbound, entry.template, entry.id);
    return this[entry.handler](inbound, cmd);
  }

  async _shimCommands() {
    const cache = this.commandCache;
    if (Date.now() < cache.expiresAt) return cache.entries;
    if (cache.pending) return cache.pending;
    cache.pending = this._fetchShimCommands().finally(() => { cache.pending = null; });
    return cache.pending;
  }

  async _fetchShimCommands() {
    const cache = this.commandCache;
    try {
      const host = new URL(this.hostUrl);
      if (!isLoopback(host.hostname) || host.protocol !== 'http:' || host.username || host.password ||
          !(Number(host.port) >= 1024)) throw new Error('invalid_host');
      if (host.hostname === 'localhost') host.hostname = '127.0.0.1';
      cache.origin = host.origin;
      const res = await this.fetch(`${host.origin}/api/v1/commands`, {
        headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error('commands_unavailable');
      }
      const data = await res.json();
      if (data?.ok !== true || !Array.isArray(data.commands)) throw new Error('invalid_catalog');
      cache.entries = indexShimCommands(data.commands);
      cache.expiresAt = Date.now() + 30000;
    } catch {
      // 旧宿主没有 commands 端点。短暂负缓存，刷新失败时不沿用过期权限。
      cache.entries = [];
      cache.expiresAt = Date.now() + 5000;
    }
    return cache.entries;
  }

  async _handleShimCommand(inbound, cmd) {
    const text = cmd.slice(1).trim();
    // 固定命令（如不接受参数的 /stop）即使附带参数也不交给同名插件。
    const reserved = findCommand(cmd.split(/\s/, 1)[0]);
    const entries = this.hostUrl && text && !reserved ? await this._shimCommands() : [];
    const matches = entries.filter(({ name }) => text === name ||
      (text.startsWith(name) && /^\s/.test(text.slice(name.length))));
    const role = getIdentityRole(inbound.userId, this.config.identity);
    if (!matches.length) {
      if (cmd.startsWith('/') && !reserved) {
        return this._handleHermesCommand(inbound, cmd, role);
      }
      return role === 'owner' ? { handled: false, command: null } : this._deny(inbound, cmd);
    }
    const command = cmd[0] + matches[0].name;
    inbound.flags.isCommand = true;
    if (!matches.every(({ permission }) => allowsShimCommand(role, permission))) return this._deny(inbound, command);
    try {
      const flags = { ...inbound.flags, role, isAdmin: role === 'admin', isOwner: role === 'owner' };
      const res = await this.fetch(`${this.commandCache.origin}/api/v1/commands/execute`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ ...inbound, event: 'message.received', role, flags,
          isPrivate: inbound.messageType === MESSAGE_TYPES.PRIVATE, command: cmd, text: cmd, content: cmd }),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error('command_failed');
      }
      const data = await res.json();
      if (data?.ok !== true) throw new Error('command_failed');
      const segments = Array.isArray(data.replySegments) ? data.replySegments : [];
      const reply = typeof data.reply === 'string' && data.reply.trim() ? data.reply : segmentsToText(segments);
      if (reply) this._reply(inbound, reply, command, { origin: 'shim' }, { segments });
    } catch {
      this.log.warn('垫片命令中继失败', { correlationId: inbound.correlationId, command });
    }
    return { handled: true, command };
  }

  async _hermesCommands() {
    const cache = this.hermesCommandCache;
    if (!this.hermesApi?.available || typeof this.hermesApi.fetchCommands !== 'function') {
      return cache.index;
    }
    if (Date.now() < cache.expiresAt) return cache.index;
    if (cache.pending) return cache.pending;
    cache.pending = this._fetchHermesCommands().finally(() => { cache.pending = null; });
    return cache.pending;
  }

  async _fetchHermesCommands() {
    const cache = this.hermesCommandCache;
    try {
      const res = await this.hermesApi.fetchCommands();
      if (!res?.ok || !Array.isArray(res.data?.commands)) throw new Error('hermes_commands_unavailable');
      cache.index = indexHermesCommands(res.data.commands);
      cache.expiresAt = Date.now() + 30000;
    } catch {
      cache.index = indexHermesCommands();
      cache.expiresAt = Date.now() + 5000;
    }
    return cache.index;
  }

  async _refreshPromptsCommand(inbound, cmd) {
    const parsed = splitSlashCommand(cmd) ?? { normalizedName: 'refresh-prompts', args: '' };
    const role = getIdentityRole(inbound.userId, this.config.identity);
    const entry = { name: 'refresh-prompts', permission: 'admin', apiSupported: true };
    if (role !== 'owner' && requiredRoleForHermesInvocation(entry, parsed.args) === 'owner') {
      return this._reply(
        inbound,
        '权限不足：全量（all）或指定其他会话（--session）仅限主人执行；请使用不带参数的 /refresh-prompts 仅刷新当前会话。',
        '/refresh-prompts',
        { origin: 'hermes' },
      );
    }
    return this._executeHermesSlashCommand(inbound, entry, parsed.args, role);
  }

  async _handleHermesCommand(inbound, cmd, role) {
    const parsed = splitSlashCommand(cmd);
    if (!parsed) {
      return role === 'owner' ? { handled: false, command: null } : this._deny(inbound, cmd);
    }

    // Hermes 中 /reset 是 /new 的别名；QQ 桥接由本地 ModelSessionStore 维护会话轮换，
    // 直接映射至本地 _resetSession 可避免服务端与桥接侧 X-Hermes-Session-Id 脱节。
    if (parsed.normalizedName === 'reset') {
      inbound.flags.isCommand = true;
      return role === 'owner' ? this._resetSession(inbound) : this._deny(inbound, '/reset');
    }

    const unsupportedHint = BRIDGE_UNSUPPORTED_HERMES_HINTS[parsed.normalizedName];
    if (unsupportedHint) {
      inbound.flags.isCommand = true;
      if (role !== 'owner') return this._deny(inbound, `/${parsed.normalizedName}`);
      return this._reply(inbound, unsupportedHint, `/${parsed.normalizedName}`, { origin: 'hermes' });
    }

    const catalog = await this._hermesCommands();
    const entry = catalog.get(parsed.normalizedName);
    if (!entry) {
      return role === 'owner' ? { handled: false, command: null } : this._deny(inbound, cmd);
    }

    const canonicalSlash = `/${entry.name}`;
    inbound.flags.isCommand = true;

    if (!entry.apiSupported) {
      if (role !== 'owner') return this._deny(inbound, canonicalSlash);
      return this._reply(
        inbound,
        `该 Hermes 指令（${canonicalSlash}）仅支持原生会话终端，不支持通过 HTTP 桥接执行。`,
        canonicalSlash,
        { origin: 'hermes' },
      );
    }

    if (!canUseHermesCommand(role, entry, parsed.args, this.config.identity)) {
      // 若管理员已获得该命令基础授权，但传入了主人级写/全局参数，给出明确说明
      if (role === 'admin' && canUseHermesCommand(role, entry, '', this.config.identity)) {
        return this._reply(
          inbound,
          `权限不足：${canonicalSlash} 的该子参数需要主人权限。`,
          canonicalSlash,
          { origin: 'hermes' },
        );
      }
      return this._deny(inbound, canonicalSlash);
    }

    return this._executeHermesSlashCommand(inbound, entry, parsed.args, role);
  }

  async _executeHermesSlashCommand(inbound, entry, args, role) {
    const canonicalSlash = `/${entry.name}`;
    const reply = (text) => this._reply(inbound, stripAffTags(String(text ?? '')).trim() || '（指令已执行，无文本输出）', canonicalSlash, { origin: 'hermes' });

    if (!this.hermesApi?.available || typeof this.hermesApi.executeCommand !== 'function') {
      return reply('Hermes 管理 API 未配置，无法执行原生斜杠指令。');
    }

    const sessionId = this.models?.getSessionId?.(inbound.executionKey) ?? null;
    const sessionKey = deriveHermesScopeKey(inbound.executionKey);
    const fullCommand = args ? `${canonicalSlash} ${args}` : canonicalSlash;

    const result = await this.hermesApi.executeCommand({
      command: fullCommand,
      args,
      session_id: sessionId,
      session_key: sessionKey,
      actor: {
        platform: 'qq',
        role,
        user_id: String(inbound.userId ?? ''),
        user_name: String(inbound.sender?.displayName ?? ''),
        chat_type: String(inbound.messageType ?? ''),
        chat_id: String(inbound.groupId || inbound.userId || ''),
      },
    });

    if (!result?.ok) {
      if (result?.status === 404 && result?.code === 'session_not_found') {
        return reply('未找到目标 Hermes 会话，请核对会话 ID 或先正常对话一轮。');
      }
      if (result?.status === 404 && result?.code === 'unknown_command') {
        return reply(`当前运行的 Hermes 版本未注册指令 ${canonicalSlash}。`);
      }
      if (result?.status === 404) {
        return reply('Hermes 网关尚未重启加载原生指令接口（/api/commands/execute），重启 Hermes_Gateway 后即可生效。');
      }
      if (result?.status === 401) {
        return reply('Hermes API 密钥无效。');
      }
      if (result?.status === 403) {
        return reply('权限不足：Hermes 服务端拒绝了该指令请求。');
      }
      if (result?.status === 409) {
        return reply(`指令 ${canonicalSlash} 当前无法执行（会话正忙或不支持 HTTP 桥接）。`);
      }
      return reply(`Hermes 指令 ${canonicalSlash} 执行失败${result?.status ? `（HTTP ${result.status}）` : ''}，请稍后重试。`);
    }

    const payload = result.data ?? {};
    const rawReply = typeof payload.reply === 'string' && payload.reply.trim()
      ? payload.reply
      : (payload.type === 'send' && typeof payload.prompt === 'string'
        ? `该指令生成了提示词模板，请在原生终端执行或直接发送具体需求。`
        : '（指令已执行）');
    return this._replyHermesSegmented(inbound, stripAffTags(rawReply).trim(), canonicalSlash);
  }

  _replyHermesSegmented(inbound, cleanText, command) {
    const text = cleanText || '（指令已执行）';
    const maxSegments = 5;
    const maxSegmentLength = 1200;
    if (text.length <= maxSegmentLength) {
      return this._reply(inbound, text, command, { origin: 'hermes' });
    }
    const rawPieces = splitIntoSegments(text, { maxSegments: 50, maxSegmentLength });
    const packed = [];
    for (const piece of rawPieces) {
      if (!piece) continue;
      if (!packed.length) {
        packed.push(piece);
        continue;
      }
      const prev = packed[packed.length - 1];
      const candidate = `${prev}\n${piece}`;
      if (candidate.length <= maxSegmentLength) packed[packed.length - 1] = candidate;
      else packed.push(piece);
    }
    const truncated = packed.length > maxSegments;
    const segments = (truncated ? packed.slice(0, maxSegments) : packed);
    if (!segments.length) {
      return this._reply(inbound, text.slice(0, maxSegmentLength), command, { origin: 'hermes' });
    }
    if (truncated) {
      const notice = '\n…（输出较长，已截断显示前 5 段）';
      const last = segments.length - 1;
      segments[last] = segments[last].length + notice.length > maxSegmentLength
        ? `${segments[last].slice(0, maxSegmentLength - notice.length)}${notice}`
        : `${segments[last]}${notice}`;
    }
    for (let i = 0; i < segments.length; i++) {
      this._reply(inbound, segments[i], command, { origin: 'hermes', isFirst: i === 0, truncated });
    }
    return { handled: true, command, segments, truncated };
  }

  _startCollect(inbound, cmd) {
    const parts = cmd.replace(/^\/(?:收集表情|收集|collect)\s*/, '').trim().split(/\s+/);
    const category = parts[0] || '常用';
    const tag = parts[1] || category;
    return this._reply(inbound, this.memes ? this.memes.startCollect(inbound.userId, category, tag) : '表情包管理器未就绪', '/收集表情');
  }

  _stopCollect(inbound) {
    return this._reply(inbound, this.memes ? this.memes.stopCollect(inbound.userId) : '表情包管理器未就绪', '/完成收集');
  }

  async _relayFavourCommand(inbound, command) {
    if (!this.hostUrl) return { handled: true, command };
    try {
      const res = await fetch(`${this.hostUrl}/api/v1/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ event: 'message.received', ...inbound, text: command, content: command }),
        signal: AbortSignal.timeout(5000),
      });
      const data = await res.json().catch(() => ({}));
      if (data.reply) this._reply(inbound, data.reply, command);
      return { handled: true, command };
    } catch (err) {
      this.log.warn('Favour Ultra 命令中继失败', { command, error: err.message });
      return { handled: true, command };
    }
  }

  async _resetSession(inbound) {
    try {
      const newId = await this.models.resetSession(inbound.executionKey);
      this.log.info('会话已重置', {
        correlationId: inbound.correlationId,
        executionKey: inbound.executionKey,
        newSessionId: newId,
      });
    } catch (err) {
      this.log.error('会话重置失败', { correlationId: inbound.correlationId, error: err.message });
    }
    return this._reply(inbound, '新会话已开启，之前的上下文已清空。', '/new');
  }

  /**
   * /stop 急停：redirect 让主人的普通消息不再打断在途轮后，这是唯一的
   * 手动刹车。三层动作按序执行：
   *   1. 掐桥侧在途生成（分段延迟中的旧回复立即停止投递）
   *   2. 清排队缓冲——bot 互聊场景下队列里全是触发源，不清掉会立刻死灰复燃
   *   3. 通知 Hermes 侧 hard interrupt（级联取消工具与子任务），不等
   *      SSE 断连检测。404（网关未升级）/网络失败都忽略，本地 preempt 已保底。
   */
  async _stopGeneration(inbound) {
    const key = inbound.executionKey;
    const active = this.sessions?.getActive(key) ?? null;
    const wasBusy = Boolean(active && !active.controller.signal.aborted);

    // 防抖窗口内已调度未开跑的一轮也要取消
    const buf = this.sessions?.getBuffer(key);
    let cancelledTimer = false;
    if (buf?.timer) {
      clearTimeout(buf.timer);
      buf.timer = null;
      cancelledTimer = true;
    }

    const drained = this.sessions?.drainBuffer(key).length ?? 0;

    let serverStopped = false;
    if (wasBusy) {
      this.sessions.preempt(
        key,
        new PreemptedError('stopped by authorized /stop command', {
          correlationId: inbound.correlationId,
        }),
      );
      if (typeof this.models?.stop === 'function') {
        try {
          const r = await this.models.stop(active.sessionKey ?? key, { timeoutMs: 2500 });
          serverStopped = Boolean(r?.ok && r?.stopped !== false);
        } catch {
          // 网关未升级或网络抖动：本地 preempt + SSE 断连检测已兜底
        }
      }
    }

    if (!wasBusy && !cancelledTimer && drained === 0) {
      return this._reply(inbound, '当前没有在途生成。', '/stop');
    }

    this.log.info('已授权的 /stop 急停生效', {
      correlationId: inbound.correlationId,
      executionKey: key,
      wasBusy,
      cancelledTimer,
      drained,
      serverStopped,
    });

    const parts = ['⛔ 已停止当前生成'];
    if (drained > 0) parts.push(`（丢弃排队消息 ${drained} 条）`);
    if (wasBusy && !serverStopped) parts.push('服务端将由连接断开自动停止');
    return this._reply(inbound, parts.join('') + '。', '/stop');
  }

  async _viewPortrayal(inbound) {
    const atTargets = extractAtTargets(inbound.rawMessage, inbound.segments).filter(
      (id) => id !== String(this.config.identity.robotId),
    );
    const targetId = atTargets[0] || inbound.userId;
    if (this.portrayal && this.portrayal.isBlacklisted(targetId)) {
      return this._reply(inbound, `该账号【${targetId}】为受保护账号/机器人，不参与画像分析。`, '/查看画像');
    }
    if (!this.portrayal) {
      return this._reply(inbound, '用户画像模块尚未就绪。', '/查看画像');
    }
    const profile = this.portrayal.getProfile(targetId);
    if (!profile) {
      return this._reply(inbound, `暂无该用户【${targetId}】的画像记录，可使用 /画像 @某人 生成。`, '/查看画像');
    }
    const name = profile.nickname || targetId;
    const lines = [
      `【✨ 用户性格画像】${name} (ID: ${targetId})`,
      `━━━━━━━━━━━━━━━━━━`,
      `🏷️ 核心标签: ${profile.tags?.length ? profile.tags.join(' / ') : '暂无'}`,
      `📝 行为简述: ${profile.summary || '暂无'}`,
      `⚡ 沟通雷区: ${profile.taboos || '暂无'}`,
      `💡 相处建议: ${profile.suggestion || '暂无'}`,
      `🕒 更新时间: ${profile.updatedAt ? new Date(profile.updatedAt).toLocaleString('zh-CN') : '未知'}`,
    ];
    return this._reply(inbound, lines.join('\n'), '/查看画像');
  }

  async _generatePortrayal(inbound, templateKey, commandName) {
    const atTargets = extractAtTargets(inbound.rawMessage, inbound.segments).filter(
      (id) => id !== String(this.config.identity.robotId),
    );
    const targetId = atTargets[0] || inbound.userId;
    const targetName = atTargets.length && this.affection.getUser(targetId)?.nickname
      ? this.affection.getUser(targetId).nickname
      : (atTargets.length ? targetId : inbound.sender.displayName);

    if (this.portrayal && this.portrayal.isBlacklisted(targetId)) {
      return this._reply(inbound, `该账号【${targetName}】为受保护账号/机器人，不参与画像分析。`, commandName);
    }

    if (!this.portrayalWorker) {
      return this._reply(inbound, '画像分析器未就绪。', commandName);
    }

    // 提取轮数参数（如 /画像 @群友 50，默认 50 条）
    const limit = parseTrailingInt(inbound.text, { min: 10, max: 200, fallback: 50 });

    // 多源聚合：持久化发言历史 + 内存滑窗 + 磁盘群聊文件，确保凑满 limit 条
    let userTexts = [];

    // 1. 优先取 PortrayalStore 持久化的最近发言
    if (this.portrayal) {
      userTexts = this.portrayal.getUserRecentMessages(targetId);
    }

    // 2. 内存滑窗补全
    if (this.sessions && typeof this.sessions.getUserMessages === 'function') {
      mergeUnique(userTexts, this.sessions.getUserMessages(inbound.sessionId, targetId, limit));
    }

    // 3. 若不足 limit，自动从统一宿主磁盘群聊历史中召回
    if (userTexts.length < limit && typeof this.portrayalWorker.extractDiskHistory === 'function') {
      mergeUnique(userTexts, this.portrayalWorker.extractDiskHistory(targetId, limit));
    }

    // 4. 若依然为空，以当前消息兜底
    if (!userTexts.length && inbound.text) {
      userTexts.push(`${targetName}: ${inbound.text}`);
    }

    // 截取最新的 limit 条
    userTexts = userTexts.slice(-limit);

    try {
      const result = await this.portrayalWorker.analyzeCommand({
        templateKey,
        userId: targetId,
        nickname: targetName,
        messages: userTexts,
        limit,
      });

      const cleanResult = stripAffTags(result);

      return this._reply(
        inbound,
        `【🔮 ${commandName.slice(1)}分析报告 - ${targetName}】\n${cleanResult}`,
        commandName,
      );
    } catch (err) {
      this.log.error('画像分析失败', { error: err.message, userId: targetId });
      return this._reply(inbound, `画像分析失败了…… ${err.message}`, commandName);
    }
  }

  async _modelCommand(inbound, cmd) {
    const reply = (text) => this._reply(inbound, text, '/model');
    let args;
    try { args = parseModelCommand(cmd); }
    catch (err) { return reply(`${err.message}\n${MODEL_USAGE}`); }
    const api = this.hermesApi;
    if (!api?.available) return reply('Hermes 模型管理 API 未配置。');
    // 使用与正常回复相同的模型适配器会话 ID（含每日轮转和 /new 分支）。
    const sid = args.action === 'global' ? null : this.models?.getSessionId(inbound.executionKey);
    const format = ({ model, provider } = {}) => `${model || '未配置模型'}${provider ? `（${provider}）` : ''}`;
    // 不把上游错误体原样发往 QQ；其中可能含 URL、配置路径或供应商响应。
    const failed = (r) => reply(r.status === 404 && r.code === 'session_not_found'
      ? '当前会话尚未在 Hermes 建立，请先正常对话一轮再重试。'
      : `Hermes 模型操作失败${r.status ? `（HTTP ${r.status}）` : ''}：${({
        400: '参数无效，请核对模型、供应商或推理级别。', 401: 'API 密钥无效。', 403: 'API 未授权。',
        404: '当前 Hermes 版本未提供该接口。', 409: '会话模型锁不可用。', 422: '无法解析模型或供应商，请检查该 profile 的配置。',
        504: '供应商发现超时，默认未修改。',
      })[r.status] ?? '服务错误、连接失败或超时，请查询当前状态后重试。'}`);
    if (args.action === 'show') {
      const [catalog, session] = await Promise.all([api.fetchModelOptions(), sid ? api.fetchSessionModel(sid) : null]);
      if (!catalog.ok) return failed(catalog);
      const choices = (catalog.data.providers ?? []).flatMap((row) => (row.models ?? []).slice(0, 2)
        .filter((id) => typeof id === 'string').map((id) => `${row.slug}:${id}`)).slice(0, 8);
      const runtime = session?.data?.runtime;
      const state = runtime ? `${format(runtime)}（${runtime.model_lock === 'confirmed' ? '会话锁定' : runtime.route_source === 'global' ? '跟随全局' : '会话覆盖'}）`
        : (session?.status === 404 || !sid ? '尚未建立，首轮跟随全局' : '未能查询');
      return reply(`当前会话：${state}\n全局默认：${format(catalog.data)}${choices.length ? `\n可选示例：${choices.join('、')}` : ''}\n${MODEL_USAGE}`);
    }
    if (args.action !== 'global' && !sid) return reply('当前模型适配器不支持 Hermes 会话模型锁。');
    const result = args.action === 'global' ? await api.setGlobalModel(args.payload)
      : args.action === 'reset' ? await api.clearSessionModel(sid) : await api.setSessionModel(sid, args.payload);
    if (!result.ok) return failed(result);
    if (args.action === 'global') return reply(`当前 Hermes profile 全局默认已更新为 ${format(result.data)}。下一轮生效；已有会话锁不变。`);
    if (args.action === 'reset') return reply('当前会话模型锁已清除；下一轮跟随全局默认。');
    return reply(`当前会话已锁定为 ${format(result.data.runtime)}，下一轮生效。`);
  }

  /**
   * /pi 只读监控命令集：
   *   /pi                  活跃 Pi 进程概览 + 最近活跃 session 列表
   *   /pi list [n]         列出最近 n 个（默认 8，上限 20）跨项目 session
   *   /pi <id前缀>         查看指定 session 元信息、状态与最新一次 assistant 回复
   *   /pi watch <id前缀>   同上（显式子命令别名）
   *   /pi last             查看最近更新 session 的最新一次回复
   *   /pi tail <id> [n]    查看指定 session 最近 n 轮（默认 3 轮）对话摘要
   *   /pi raw <id前缀>     将指定 session 最新完整回复落盘为 received_files/pi_<shortId>.md
   *   /pi help             输出简明指令帮助
   */
  async _piCommand(inbound, cmd) {
    if (this.config?.pi?.enabled === false) {
      return this._reply(inbound, 'Pi 监控命令当前已禁用。', '/pi');
    }
    const store = this._getPiSessionStore();
    const probe = this._getPiProcessProbe();

    const rawArgs = String(cmd ?? '')
      .replace(/^\/pi\b/i, '')
      .replace(/\[CQ:[^\]]*\]/g, ' ')
      .trim();
    const tokens = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [];
    const first = (tokens[0] || '').toLowerCase();

    if (!first) {
      return this._piOverview(inbound, store, probe);
    }
    if (first === 'help' || first === '帮助' || first === '-h' || first === '--help') {
      return this._piHelp(inbound);
    }
    if (first === 'list') {
      const requested = tokens[1] ? parseInt(tokens[1], 10) : 8;
      const limit = Number.isFinite(requested) && requested > 0 ? Math.min(20, Math.max(1, requested)) : 8;
      return this._piList(inbound, store, limit);
    }
    if (first === 'last') {
      return this._piLast(inbound, store);
    }
    if (first === 'tail') {
      const targetPrefix = tokens[1] || '';
      if (!targetPrefix) {
        return this._reply(inbound, '用法：/pi tail <id前缀> [轮数n，默认3]', '/pi');
      }
      const requestedTurns = tokens[2] ? parseInt(tokens[2], 10) : 3;
      const turnsCount = Number.isFinite(requestedTurns) && requestedTurns > 0
        ? Math.min(10, Math.max(1, requestedTurns))
        : 3;
      return this._piTail(inbound, store, targetPrefix, turnsCount);
    }
    if (first === 'raw') {
      const targetPrefix = tokens[1] || '';
      if (!targetPrefix) {
        return this._reply(inbound, '用法：/pi raw <id前缀>', '/pi');
      }
      return this._piRaw(inbound, store, targetPrefix);
    }
    if (first === 'watch') {
      const targetPrefix = tokens[1] || '';
      if (!targetPrefix) {
        return this._reply(inbound, '用法：/pi watch <id前缀>（也可直接发送 /pi <id前缀>）', '/pi');
      }
      return this._piWatchByPrefix(inbound, store, targetPrefix);
    }

    // 其余情况一律将第一个参数视为 session ID 前缀（兼容 /pi <id前缀> 直查）
    return this._piWatchByPrefix(inbound, store, tokens[0]);
  }

  _getPiSessionStore() {
    if (!this.piSessions) {
      this.piSessions = new PiSessionStore({
        sessionsRoot: this.config?.pi?.sessionsRoot ?? 'F:/harness/.pi/sessions',
        cacheTtlMs: this.config?.pi?.cacheTtlMs ?? 3000,
        activeWindowMs: this.config?.pi?.activeWindowMs ?? 300000,
        logger: this.log,
      });
    }
    return this.piSessions;
  }

  _getPiProcessProbe() {
    if (!this.piProbe) {
      this.piProbe = new ProcessProbe({
        cacheTtlMs: this.config?.pi?.cacheTtlMs ?? 3000,
        logger: this.log,
      });
    }
    return this.piProbe;
  }

  _formatPiTime(tsOrMs) {
    if (!tsOrMs) return '未知时间';
    const ms = typeof tsOrMs === 'number' ? tsOrMs : Date.parse(String(tsOrMs));
    if (!Number.isFinite(ms)) return String(tsOrMs);
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    const timeStr = new Date(ms).toLocaleString('zh-CN', { hour12: false });
    if (diffSec < 60) return `${diffSec}秒前 (${timeStr})`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前 (${timeStr})`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前 (${timeStr})`;
    return `${Math.floor(diffSec / 86400)}天前 (${timeStr})`;
  }

  _piHelp(inbound) {
    const lines = [
      '【🥧 /pi 只读监控命令帮助】',
      '• /pi — 查看运行中 Pi 进程与最近活跃会话概览',
      '• /pi list [n] — 列出最近 n 个跨项目会话（默认 8，上限 20）',
      '• /pi <id前缀> — 查看指定会话状态与最新回复（同 /pi watch <id前缀>）',
      '• /pi last — 查看最近更新会话的最新一次回复',
      '• /pi tail <id前缀> [n] — 查看指定会话最近 n 轮对话摘要（默认 3 轮）',
      '• /pi raw <id前缀> — 将最新完整回复落盘至 received_files/pi_<shortId>.md',
      '• /pi help — 查看本说明',
      '🔒 纯只读安全模式：不提供结束进程、修改会话或自动续跑功能。',
    ];
    return this._reply(inbound, lines.join('\n'), '/pi');
  }

  async _piOverview(inbound, store, probe) {
    const activeWindowMs = this.config?.pi?.activeWindowMs ?? 300000;
    const [processes, activeSessions, recentSessions] = await Promise.all([
      probe.listPiProcesses(),
      store.listActiveSessions({ activeWindowMs }),
      store.listRecentSessions({ limit: 5 }),
    ]);

    const lines = ['【🥧 Pi 实时监控概览（只读）】'];
    lines.push(`━━ 运行中进程 (${processes.length}) ━━`);
    if (processes.length === 0) {
      lines.push('当前未探测到运行中的 Pi 进程。');
    } else {
      for (const p of processes) {
        const startText = p.startedAt ? ` · 启动: ${this._formatPiTime(p.startedAt)}` : '';
        lines.push(`• [PID ${p.pid}] ${p.summary}${startText}`);
      }
    }
    lines.push('（注：运行中进程来自 Win32_Process 实时探测，最近更新会话来自 .pi/sessions 文件状态，两者独立展示、不虚构绑定关系）');

    lines.push(`━━ 最近更新会话 (${activeSessions.length} 活跃) ━━`);
    const shownSessions = activeSessions.length > 0 ? activeSessions : recentSessions.slice(0, 3);
    if (activeSessions.length === 0 && shownSessions.length > 0) {
      lines.push(`最近 ${Math.max(1, Math.round(activeWindowMs / 60000))} 分钟内无活跃写入，以下为最近历史会话：`);
    }
    if (shownSessions.length === 0) {
      lines.push('未发现任何 Pi 会话文件。');
    } else {
      for (const s of shownSessions) {
        lines.push(
          `• [${s.shortId}] ${s.projectName} ｜ ${s.model} ｜ ${this._formatPiTime(s.mtimeMs)} ｜ ${s.statusLabel}`,
        );
      }
      lines.push('💡 发送 /pi <短ID> 查看最新回复，或 /pi list 查看更多会话。');
    }

    return this._reply(inbound, lines.join('\n'), '/pi');
  }

  async _piList(inbound, store, limit) {
    const sessions = await store.listRecentSessions({ limit });
    if (!sessions.length) {
      return this._reply(inbound, '未找到任何 Pi 会话记录。', '/pi');
    }
    const lines = [`【📂 Pi 最近会话列表（Top ${sessions.length}）】`];
    sessions.forEach((s, idx) => {
      lines.push(
        `${idx + 1}. [${s.shortId}] ${s.projectName} ｜ ${s.model} ｜ ${this._formatPiTime(s.mtimeMs)} ｜ ${s.statusLabel}`,
      );
    });
    lines.push('💡 发送 /pi <短ID> 查看最新回复，/pi tail <短ID> 查看多轮摘要。');
    return this._reply(inbound, lines.join('\n'), '/pi');
  }

  async _piLast(inbound, store) {
    const sessions = await store.listRecentSessions({ limit: 1 });
    if (!sessions.length) {
      return this._reply(inbound, '未找到任何 Pi 会话记录。', '/pi');
    }
    return this._piRenderWatch(inbound, sessions[0]);
  }

  async _piWatchByPrefix(inbound, store, prefix) {
    const resolved = await store.resolveSession(prefix);
    if (resolved.status === 'not_found') {
      return this._reply(inbound, `未找到匹配前缀 "${prefix}" 的 Pi 会话。可发送 /pi list 查看最近会话。`, '/pi');
    }
    if (resolved.status === 'ambiguous') {
      return this._reply(inbound, this._formatAmbiguousCandidates(prefix, resolved.candidates), '/pi');
    }
    return this._piRenderWatch(inbound, resolved.session);
  }

  _formatAmbiguousCandidates(prefix, candidates) {
    const lines = [
      `⚠️ 前缀 "${prefix}" 命中 ${candidates.length} 个会话，请补长 ID 前缀消除歧义：`,
    ];
    for (const c of candidates.slice(0, 8)) {
      lines.push(`• ${c.id.slice(0, 12)} (${c.id}) ｜ ${c.projectName} ｜ ${this._formatPiTime(c.mtimeMs)}`);
    }
    return lines.join('\n');
  }

  _buildWatchBody(session) {
    if (!session.hasAssistant) {
      return '（该会话尚无 assistant 回复记录）';
    }
    if (session.status === 'toolUse') {
      const parts = [`⏳ 当前状态：${session.statusLabel}`];
      if (session.latestText) {
        parts.push(session.latestText);
      } else if (session.stagedText) {
        parts.push(`【最近一次阶段性回复】\n${session.stagedText}`);
      } else {
        parts.push('（当前轮次仅发出工具调用，尚无阶段性文本内容）');
      }
      return parts.join('\n\n');
    }
    if (session.status === 'error' || session.status === 'aborted') {
      const parts = [`⚠️ 异常状态：${session.statusLabel}`];
      const text = session.latestText || session.stagedText;
      if (text) {
        parts.push(`【最后输出内容】\n${text}`);
      }
      return parts.join('\n\n');
    }
    return session.latestText || session.stagedText || '（本轮无文本内容）';
  }

  _piRenderWatch(inbound, session) {
    const headerLines = [
      `【🥧 Pi 会话详情】${session.shortId} (${session.id})`,
      `📁 项目: ${session.projectName}${session.cwd ? ` (${session.cwd})` : ''}`,
      `🤖 模型: ${session.model}`,
      `🕒 更新: ${this._formatPiTime(session.lastActivityAt || session.mtimeMs)}`,
      `📌 状态: ${session.statusLabel}`,
      `━━━━━━━━━━━━━━━━━━`,
    ];
    const bodyText = this._buildWatchBody(session);
    const fullText = `${headerLines.join('\n')}\n${bodyText}`;
    return this._replyPiSegmented(inbound, fullText, session.shortId);
  }

  async _piTail(inbound, store, prefix, turnsCount) {
    const res = await store.getRecentTurns(prefix, turnsCount);
    if (res.status === 'not_found') {
      return this._reply(inbound, `未找到匹配前缀 "${prefix}" 的 Pi 会话。`, '/pi');
    }
    if (res.status === 'ambiguous') {
      return this._reply(inbound, this._formatAmbiguousCandidates(prefix, res.candidates), '/pi');
    }
    const { session, turns } = res;
    const lines = [
      `【📜 Pi 最近对话摘要】${session.shortId} ｜ ${session.projectName} ｜ 最近 ${turns.length} 轮`,
      `当前状态: ${session.statusLabel}`,
      `━━━━━━━━━━━━━━━━━━`,
    ];
    if (!turns.length) {
      lines.push('（暂无对话记录）');
    } else {
      turns.forEach((t, idx) => {
        const uSnippet = t.userText.replace(/\s+/g, ' ').slice(0, 140);
        const aRaw = t.assistantText ? t.assistantText.replace(/\s+/g, ' ').slice(0, 220) : '（无文本）';
        lines.push(`#${idx + 1} 👤 User: ${uSnippet}${t.userText.length > 140 ? '…' : ''}`);
        lines.push(`   🤖 Assistant [${t.statusLabel}]: ${aRaw}${t.assistantText && t.assistantText.length > 220 ? '…' : ''}`);
      });
    }
    return this._replyPiSegmented(inbound, lines.join('\n'), session.shortId);
  }

  async _piRaw(inbound, store, prefix) {
    const resolved = await store.resolveSession(prefix);
    if (resolved.status === 'not_found') {
      return this._reply(inbound, `未找到匹配前缀 "${prefix}" 的 Pi 会话。`, '/pi');
    }
    if (resolved.status === 'ambiguous') {
      return this._reply(inbound, this._formatAmbiguousCandidates(prefix, resolved.candidates), '/pi');
    }
    const session = resolved.session;
    const fileName = `pi_${session.shortId}.md`;
    const relPath = `received_files/${fileName}`;
    const rootDir = this.config?.paths?.rootDir || process.cwd();
    const primaryDir = this.config?.pi?.rawDir
      ? path.resolve(rootDir, this.config.pi.rawDir)
      : path.resolve(rootDir, 'received_files');
    const fullPath = path.join(primaryDir, fileName);

    const mdContent = [
      `# Pi Session ${session.id}`,
      ``,
      `- **Short ID**: \`${session.shortId}\``,
      `- **Project**: \`${session.projectName}\` (\`${session.cwd || 'unknown'}\`)`,
      `- **Model**: \`${session.model}\``,
      `- **Status**: ${session.statusLabel}`,
      `- **Updated At**: ${new Date(session.mtimeMs).toISOString()}`,
      ``,
      `## Latest Assistant Output`,
      ``,
      this._buildWatchBody(session),
      ``,
    ].join('\n');

    try {
      await fs.promises.mkdir(primaryDir, { recursive: true });
      await fs.promises.writeFile(fullPath, mdContent, 'utf8');

      // 若 config.paths.receivedFilesDir 显式配置了另一处路径，同步写入一份以兼容两侧查找
      const configuredReceivedDir = this.config?.paths?.receivedFilesDir
        ? path.resolve(this.config.paths.receivedFilesDir)
        : null;
      if (configuredReceivedDir && configuredReceivedDir !== primaryDir) {
        await fs.promises.mkdir(configuredReceivedDir, { recursive: true });
        await fs.promises.writeFile(path.join(configuredReceivedDir, fileName), mdContent, 'utf8');
      }
    } catch (err) {
      this.log.error?.('导出 Pi 会话原始回复失败', { error: err.message, fullPath });
      return this._reply(inbound, `导出失败：${err.message}`, '/pi');
    }

    return this._reply(
      inbound,
      `✅ 已导出会话 [${session.shortId}] 的最新完整回复：\n📄 相对路径: ${relPath}\n📂 绝对路径: ${fullPath}`,
      '/pi',
    );
  }

  /**
   * 使用 splitIntoSegments 控制 /pi 输出的分段数与单段长度，超限时自动截断并提示 /pi raw <shortId>
   */
  _replyPiSegmented(inbound, text, shortId) {
    const maxSegments = this.config?.pi?.maxSegments ?? 5;
    const maxSegmentLength = this.config?.pi?.maxSegmentLength ?? 900;

    // 先交由 splitIntoSegments 按智能句界与单段硬上限切分（保留代码块/引号保护与长句折断）
    const rawPieces = splitIntoSegments(text, {
      maxSegments: Math.max(maxSegments, 50),
      maxSegmentLength,
    });

    // 在不超过 maxSegmentLength 的前提下将相邻短句聚合成段，避免短卡片被拆成多条零碎消息
    const packed = [];
    for (const piece of rawPieces) {
      if (!piece) continue;
      if (packed.length === 0) {
        packed.push(piece);
        continue;
      }
      const prev = packed[packed.length - 1];
      const candidate = `${prev}\n${piece}`;
      if (maxSegmentLength > 0 && candidate.length <= maxSegmentLength) {
        packed[packed.length - 1] = candidate;
      } else {
        packed.push(piece);
      }
    }

    const truncated = packed.length > maxSegments;
    const segments = truncated ? packed.slice(0, maxSegments) : packed;

    if (segments.length === 0) {
      return this._reply(inbound, text || '（空内容）', '/pi');
    }

    if (truncated) {
      const notice = `\n\n…（内容过长已截断，完整内容请发送 /pi raw ${shortId} 查看落盘文件 received_files/pi_${shortId}.md）`;
      const lastIdx = segments.length - 1;
      const lastSeg = segments[lastIdx];
      if (maxSegmentLength > notice.length && lastSeg.length + notice.length > maxSegmentLength) {
        segments[lastIdx] = `${lastSeg.slice(0, maxSegmentLength - notice.length)}${notice}`;
      } else {
        segments[lastIdx] = `${lastSeg}${notice}`;
      }
    }

    for (let i = 0; i < segments.length; i++) {
      this._reply(inbound, segments[i], '/pi', { isFirst: i === 0, truncated });
    }
    return { handled: true, command: '/pi', segments, truncated };
  }

  _liftColdViolenceCommand(inbound) {
    const atTargets = extractAtTargets(inbound.rawMessage, inbound.segments).filter(
      (id) => id !== String(this.config.identity.robotId),
    );
    const targetId = atTargets[0] || inbound.userId;
    if (this.affection.isOwner(targetId)) {
      return this._reply(inbound, '主人不受冷暴力影响。', '/取消冷暴力');
    }
    const ok = this.affection.liftColdViolence(targetId);
    const user = this.affection.getUser(targetId);
    const name = user?.nickname || targetId;
    return this._reply(
      inbound,
      ok ? `已解除【${name}】的冷暴力状态。` : `未找到【${name}】的好感度记录。`,
      '/取消冷暴力',
    );
  }

  _triggerColdViolenceCommand(inbound, cmd) {
    const atTargets = extractAtTargets(inbound.rawMessage, inbound.segments).filter(
      (id) => id !== String(this.config.identity.robotId),
    );
    if (!atTargets.length) {
      return this._reply(inbound, '请 @ 需要施加冷暴力的群友，例如：/冷暴力 @某人 60', '/冷暴力');
    }
    const targetId = atTargets[0];
    if (this.affection.isOwner(targetId)) {
      return this._reply(inbound, '主人不可被施加冷暴力。', '/冷暴力');
    }

    // 显式提取时长参数，钳制在 1 分钟 ~ 24 小时
    const mins = parseTrailingInt(cmd.replace(/(分钟|分|min|m)\s*$/i, ''), {
      min: 1,
      max: 1440,
      fallback: 60,
    });
    const durationMs = mins * 60 * 1000;

    const ok = this.affection.triggerColdViolence(targetId, durationMs);
    const user = this.affection.getUser(targetId);
    const name = user?.nickname || targetId;
    const rem = this.affection.getColdRemainingMinutes(targetId);
    return this._reply(
      inbound,
      ok ? `已将【${name}】置入冷暴力状态（持续 ${rem} 分钟）。` : `操作失败。`,
      '/冷暴力',
    );
  }

  _affectionStats(inbound) {
    const atTargets = extractAtTargets(inbound.rawMessage, inbound.segments).filter(
      (id) => id !== String(this.config.identity.robotId),
    );

    let text;
    try {
      if (inbound.messageType === MESSAGE_TYPES.PRIVATE) {
        text = this._formatAll();
      } else if (atTargets.length) {
        const targetId = atTargets[0];
        const user = this.affection.getUser(targetId);
        text = this._formatOne(targetId, user?.nickname ?? targetId);
      } else {
        text = this._formatOne(inbound.userId, inbound.sender.displayName);
      }
    } catch (err) {
      this.log.error('好感度统计失败', { correlationId: inbound.correlationId, error: err.message });
      text = `好感度统计出错了…… ${err.message}`;
    }
    return this._reply(inbound, text, '/好感度');
  }

  /** 迁移自 affection.js:182-197 */
  _formatAll() {
    const entries = this.affection.listUsers();
    if (!entries.length) return '【好感度统计】\n还没有任何记录……';

    const lines = ['【💖 Favour Ultra 好感度统计】', `共记录 ${entries.length} 位对象`, '——————————'];
    entries.slice(0, 20).forEach(([uid, user], i) => {
      const isOwner = this.affection.isOwner(uid);
      const isCold = this.affection.isColdViolent(uid);
      const coldRem = isCold ? ` [❄️冷暴力中(${this.affection.getColdRemainingMinutes(uid)}m)]` : '';
      const shown = Math.round(user.affection);
      const relation = user.relationship || getRelationStage(user.affection).title;
      lines.push(
        `${i + 1}. ${user.nickname || uid}${isOwner ? ' ★(绑定者)' : ''}${coldRem} ｜ ${shown}/100\n` +
          `    ${formatBar(user.affection)} 关系：${relation} (互动${user.interactions}次)`,
      );
    });
    return lines.join('\n');
  }

  /** 迁移自 affection.js:199-210 */
  _formatOne(uid, nickname) {
    const user = this.affection.getUser(uid) ?? {
      affection: INITIAL_AFFECTION,
      interactions: 0,
      firstSeen: new Date().toISOString(),
    };
    const shown = Math.round(user.affection);
    const isOwner = this.affection.isOwner(uid);
    const isCold = this.affection.isColdViolent(uid);
    const relation = user.relationship || getRelationStage(user.affection).title;
    const lines = [
      `【💖 好感度】${nickname || uid} ｜ ${shown}/100 ${isOwner ? '★(唯一绑定者)' : ''}`,
      formatBar(user.affection),
      `关系阶段：${relation}`,
      `互动 ${user.interactions} 次 · 首次相遇 ${new Date(user.firstSeen).toLocaleDateString()}`,
    ];
    if (isCold) {
      lines.push(`❄️ 处于冷暴力惩罚状态：剩余 ${this.affection.getColdRemainingMinutes(uid)} 分钟`);
    }
    return lines.join('\n');
  }

  _deny(inbound, command) {
    this.log.warn('拒绝未授权的聊天命令', {
      correlationId: inbound.correlationId,
      userId: inbound.userId,
      command,
    });
    // 旧 Bridge 是静默 return（bridge.js:1506），保持一致：不给任何回应
    return { handled: true, command };
  }

  /**
   * 命令/回执的直发路径（不过模型）。
   * @param {object} extraMetadata 追加到 OutboundMessage.metadata 的字段，
   *        如 { replyToMessageId } 让回执带上 OneBot 引用气泡
   * @param {object} [opts]
   * @param {boolean} [opts.immediate] true = 即时回执（redirect ack 这类
   *        "生成在途也要立刻可见"的提示），绕过会话输出租约直发 Sender，
   *        不积压到整轮回复之后。内容型命令回执不要打开这个开关。
   * @param {Array} [opts.segments] 垫片返回的原始 OneBot 消息段
   * @param {string} [opts.owner] 观测用的发送方标注（默认 'command'）
   */
  _reply(inbound, text, command, extraMetadata = {}, opts = {}) {
    const outbound = createOutboundMessage({
      correlationId: inbound.correlationId,
      sessionId: inbound.sessionId,
      target: {
        type: inbound.messageType,
        id: inbound.messageType === MESSAGE_TYPES.GROUP ? inbound.groupId : inbound.userId,
      },
      replyToUserId: inbound.userId,
      text,
      segments: opts.segments,
      metadata: { isFirst: true, command, ...extraMetadata },
    });
    const owner = opts.owner ?? 'command';
    if (this.outputQueue) {
      const laneKey = sendLaneKey(outbound.target);
      if (opts.immediate) {
        // 即时回执：主回复正占着车道也必须现在送达（插进在途分段之间是有意的），
        // 否则"补充已生效"的提示会被压到整轮生成之后，等于失效。
        this.outputQueue.enqueueImmediate(laneKey, outbound, { owner });
      } else {
        // 同目标串行：若主回复/唤醒通知正占着车道，先积压，等它整轮发完再补发
        this.outputQueue.enqueue(laneKey, outbound, { owner });
      }
    } else {
      this.sender.enqueue(outbound);
    }
    this.log.info('命令已执行', { correlationId: inbound.correlationId, command });
    return { handled: true, command };
  }
}
