/**
 * src/tools/onebot-tools.js —— Bridge 层的 OneBot (NapCat/LLBot) 原生工具执行器。
 * 
 * 职责：
 * 承接 Hermes Agent / MCP 调用的 21 个 QQ 基础工具（群文件、历史消息、戳一戳、语音转换等），
 * 直连 NapCat HTTP API 执行，彻底消除 Python 统一宿主的反向代理耦合。
 * 
 * 契约保证：
 * 工具名、输入参数 Schema、返回值 JSON 结构与原 Python 宿主 100% 严格一致。
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { parseCqMessage } from '../adapters/napcat/cq.js';
import {
  INLINE_NODE_KEYS,
  isForwardSegment,
  classifyForwardTarget,
  extractInlineNodesFromSegmentData,
  extractForwardSegmentId,
  extractForwardFromMessagePayload,
  extractForwardNodesFromResponse,
} from '../adapters/napcat/forward-helper.js';

export const DEFAULT_FORWARD_MAX_DEPTH = 6;
export const HARD_FORWARD_MAX_DEPTH = 10;
export const DEFAULT_FORWARD_MAX_API_CALLS = 30;
export const HARD_FORWARD_MAX_API_CALLS = 100;
export const DEFAULT_FORWARD_REQUEST_TIMEOUT_MS = 12000;
export const DEFAULT_FORWARD_TOTAL_TIMEOUT_MS = 45000;
export const DEFAULT_FORWARD_MAX_NODES = 500;

function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function isEmptyForwardPayloadResponse(res) {
  const msg = String(res?.message ?? res?.wording ?? res?.msg ?? '').toLowerCase();
  return msg.includes('download forward message payload is empty');
}

function describeFailureReason(failure) {
  if (!failure || typeof failure !== 'object') return '未知错误';
  const detail = failure.message ?? failure.wording ?? failure.msg ?? failure.error;
  return detail ? String(detail) : '未知错误';
}

function stripRawInlineArrays(rawData) {
  const out = { ...rawData };
  for (const key of INLINE_NODE_KEYS) {
    if (Array.isArray(out[key])) {
      delete out[key];
    } else if (typeof out[key] === 'string' && out[key].trim().startsWith('[')) {
      delete out[key];
    }
  }
  return out;
}

export const ONEBOT_TOOLS_MANIFEST = [
  {
    name: 'list_group_files',
    description: '查看 QQ 群文件列表（根目录或指定子文件夹）。返回群文件的文件名、大小、上传者、上传时间及 file_id。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '目标 QQ 群号。' },
        folder_id: { type: 'string', description: '可选。子文件夹 ID。不传则查询根目录。', default: '' },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'download_group_file',
    description: '下载指定的 QQ 群文件到本地 received_files 目录，并返回绝对路径供读取和分析。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: 'QQ 群号。' },
        file_id: { type: 'string', description: '群文件 ID（从 list_group_files 获取）。' },
        busid: { type: 'integer', description: '文件 busid，默认 102。', default: 102 },
        file_name: { type: 'string', description: '可选。期望保存的文件名。', default: '' },
      },
      required: ['group_id', 'file_id'],
    },
  },
  {
    name: 'upload_group_file',
    description: '将本地文件上传到指定 QQ 群的群文件中。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '目标 QQ 群号。' },
        file_path: { type: 'string', description: '本地文件的绝对路径。' },
        name: { type: 'string', description: '可选。上传后在群文件中显示的文件名（默认取本地文件名）。', default: '' },
        folder_id: { type: 'string', description: '可选。目标群文件夹 ID（不填则传到根目录）。', default: '' },
      },
      required: ['group_id', 'file_path'],
    },
  },
  {
    name: 'download_url_file',
    description: '通过底层协议端或直接下载网络直链文件 / 闪传文件到本地 received_files 缓存。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '可选。文件的网络直链 URL。', default: '' },
        name: { type: 'string', description: '可选。保存的文件名。', default: '' },
        share_link: { type: 'string', description: '可选。闪传文件链接（share_link）。', default: '' },
      },
    },
  },
  {
    name: 'fetch_chat_history',
    description: '翻查指定 QQ 群聊或私聊的真实历史消息记录。用于还原此前对话上下文、查找某人刚才说了什么。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '可选。群号（查群聊历史时必填）。', default: '' },
        user_id: { type: 'string', description: '可选。用户 QQ 号（查私聊历史时必填）。', default: '' },
        count: { type: 'integer', description: '拉取的历史消息条数，默认 20，最大 50。', default: 20 },
      },
    },
  },
  {
    name: 'get_forward_messages',
    description: '解包并递归展开合并转发消息（聊天记录包，支持多层套娃嵌套展开）。可提供消息 message_id（含负数 ID）或转发资源 id / res_id。',
    parameters: {
      type: 'object',
      properties: {
        message_id: {
          type: 'string',
          description: '合并转发消息的 message_id（支持正/负数消息 ID，也可直接传入 forward 段的 id / res_id）。',
        },
        id: {
          type: 'string',
          description: '可选。直接指定 forward 段的资源 ID（resId / forward_id）；与 message_id 二选一即可。',
          default: '',
        },
        max_depth: {
          type: 'integer',
          description: '可选。最大递归展开层数（含最外层，默认 6，范围 1-10）。',
          default: DEFAULT_FORWARD_MAX_DEPTH,
        },
      },
    },
  },
  {
    name: 'voice_to_text',
    description: '使用 QQ 官方原生接口将指定的语音消息转换为文字。需要提供语音消息的 message_id。',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: '语音消息的 message_id。' },
      },
      required: ['message_id'],
    },
  },
  {
    name: 'send_poke',
    description: '在群内或私聊中向指定用户发送戳一戳（双击头像互动）。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '可选。群聊中戳人时填群号。', default: '' },
        user_id: { type: 'string', description: '目标用户的 QQ 号。' },
      },
      required: ['user_id'],
    },
  },
  {
    name: 'get_group_file_system_info',
    description: '查询指定 QQ 群的文件系统容量与统计信息（文件总数、空间上限、已用空间）。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '目标 QQ 群号。' },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'upload_private_file',
    description: '将本地文件通过私聊发送给指定好友（如发送生成的报告、音频、代码文件）。',
    parameters: {
      type: 'object',
      properties: {
        user_id: { type: 'string', description: '目标用户的 QQ 号。' },
        file_path: { type: 'string', description: '本地文件的绝对路径。' },
        name: { type: 'string', description: '可选。私聊窗口显示的文件名（默认取本地文件名）。', default: '' },
      },
      required: ['user_id', 'file_path'],
    },
  },
  {
    name: 'get_image_detail',
    description: '获取消息中图片的本地缓存绝对路径或高清下载直链。需要提供图片的 file 标识。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '图片的 file 标识（如 CQ 码中的 file=... 或文件名）。' },
      },
      required: ['file'],
    },
  },
  {
    name: 'download_chat_file',
    description: '让 QQ 客户端在后台静默下载消息中的文件并返回本地绝对路径。需要提供文件的 file 标识。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '文件的 file 标识（如 CQ 码中的 file=... 或 file_id）。' },
      },
      required: ['file'],
    },
  },
  {
    name: 'convert_voice_to_mp3',
    description: '将消息中的语音（腾讯专有 silk 格式）在协议端自动转码为标准 MP3 并返回本地文件路径。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '语音消息的 file 标识。' },
      },
      required: ['file'],
    },
  },
  {
    name: 'list_joined_groups',
    description: '获取机器人当前加入的所有 QQ 群列表（包含群号 group_id、群名称 group_name、成员总数、群主 QQ 等）。',
    parameters: {
      type: 'object',
      properties: {
        no_cache: { type: 'boolean', description: '是否强制刷新缓存，默认 false。', default: false },
      },
    },
  },
  {
    name: 'get_group_info',
    description: '获取指定 QQ 群的详细资料（群名称、公告 memo、创建时间、成员数与上限、群主等）。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '目标 QQ 群号。' },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'list_group_members',
    description: '获取指定 QQ 群的完整群成员列表（每个群员的 QQ、昵称、群名片 card、角色 role（owner/admin/member）、专属头衔 title 等）。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '目标 QQ 群号。' },
        no_cache: { type: 'boolean', description: '是否强制刷新缓存，默认 false。', default: false },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'get_group_member_info',
    description: '获取指定 QQ 群里某个具体群成员的详细资料（群名片、角色身份、头衔、禁言状态等）。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '目标 QQ 群号。' },
        user_id: { type: 'string', description: '目标群成员的 QQ 号。' },
        no_cache: { type: 'boolean', description: '是否强制刷新缓存，默认 false。', default: false },
      },
      required: ['group_id', 'user_id'],
    },
  },
  {
    name: 'get_message_detail',
    description: '精确查询单条消息的原始详情（发送者昵称、真实卡片、原始图片直链、CQ码与时间戳）。需要提供消息 ID (message_id)。',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: '消息 ID。' },
      },
      required: ['message_id'],
    },
  },
  {
    name: 'forward_message',
    description: '以 QQ 原生消息卡片形式，将某条指定消息转发到目标群聊或私聊好友中。',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: '要转发的消息 ID。' },
        target_group_id: { type: 'string', description: '可选。转发目标群号（群聊转发时填）。', default: '' },
        target_user_id: { type: 'string', description: '可选。转发目标好友 QQ 号（私聊转发时填）。', default: '' },
      },
      required: ['message_id'],
    },
  },
  {
    name: 'get_ai_characters',
    description: '获取群 AI 语音可用的声色列表（如酥心御姐、元气少女、傲娇少女、小新、四郎等）。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '目标 QQ 群号。' },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'send_group_ai_record',
    description: '在指定群聊中，以指定的 AI 声色生成语音条并直接发送到群里。',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '目标 QQ 群号。' },
        character: { type: 'string', description: '声色 ID（如 lucy-voice-suxinjiejie 等，从 get_ai_characters 获取）。' },
        text: { type: 'string', description: '要转成语音发送的文本内容。' },
      },
      required: ['group_id', 'character', 'text'],
    },
  },
];

export class OneBotToolsExecutor {
  constructor(opts = {}) {
    this.httpUrl = String(opts.httpUrl || process.env.NAPCAT_HTTP_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
    this.accessToken = String(opts.accessToken || process.env.NAPCAT_ACCESS_TOKEN || '');
    this.downloadDir = resolve(opts.downloadDir || process.env.NAPCAT_DOWNLOAD_DIR || './data/received_files');
    this._fetchImpl = opts.fetchImpl ?? null;
    this.forwardMaxDepth = clampInt(opts.forwardMaxDepth, DEFAULT_FORWARD_MAX_DEPTH, 1, HARD_FORWARD_MAX_DEPTH);
    this.forwardMaxApiCalls = clampInt(opts.forwardMaxApiCalls, DEFAULT_FORWARD_MAX_API_CALLS, 1, HARD_FORWARD_MAX_API_CALLS);
    this.forwardRequestTimeoutMs = clampInt(opts.forwardRequestTimeoutMs, DEFAULT_FORWARD_REQUEST_TIMEOUT_MS, 50, 120000);
    this.forwardTotalTimeoutMs = clampInt(opts.forwardTotalTimeoutMs, DEFAULT_FORWARD_TOTAL_TIMEOUT_MS, 50, 180000);
    this.forwardMaxNodes = clampInt(opts.forwardMaxNodes, DEFAULT_FORWARD_MAX_NODES, 10, 5000);
  }

  get fetchFn() {
    return this._fetchImpl ?? globalThis.fetch;
  }

  isSupported(name) {
    return ONEBOT_TOOLS_MANIFEST.some(t => t.name === name);
  }

  getManifest() {
    return ONEBOT_TOOLS_MANIFEST;
  }

  async _onebotRequest(action, { method = 'GET', query = null, body = null, timeoutMs = 60000 } = {}) {
    const url = new URL(`${this.httpUrl}/${action}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    }
    const headers = { 'Content-Type': 'application/json' };
    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }

    const init = {
      method: method.toUpperCase(),
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body) {
      init.body = JSON.stringify(body);
    }

    let res;
    try {
      res = await this.fetchFn(url, init);
    } catch (err) {
      return {
        ok: false,
        error: 'onebot_unreachable',
        message: `连不上 OneBot (${this.httpUrl}): ${err.message}`,
      };
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        error: 'http_error',
        status: res.status,
        message: `OneBot HTTP ${res.status}: ${text.slice(0, 300)}`,
      };
    }

    try {
      const data = await res.json();
      return data && typeof data === 'object' ? data : { ok: true, data };
    } catch {
      const text = await res.text().catch(() => '');
      return { ok: true, text };
    }
  }

  _isSucceeded(res) {
    if (!res || typeof res !== 'object') return false;
    if (res.ok === false) return false;
    if ('retcode' in res) {
      return Number(res.retcode) === 0;
    }
    if ('status' in res) {
      return String(res.status).toLowerCase() === 'ok';
    }
    return true;
  }

  _formatFailure(res, defaultError = 'onebot_failed') {
    const out = { ok: false, error: res?.error || defaultError };
    if (res && typeof res === 'object') {
      for (const k of ['status', 'retcode', 'message', 'wording', 'msg']) {
        if (res[k] !== undefined && res[k] !== null) out[k] = res[k];
      }
      out.raw = res;
    }
    return out;
  }

  _asQq(val) {
    const s = String(val ?? '').trim();
    return /^\d+$/.test(s) ? Number(s) : val;
  }

  async execute(name, args = {}) {
    const started = Date.now();
    try {
      let result;
      switch (name) {
        case 'list_group_files': {
          const gid = String(args.group_id || '').trim();
          if (!gid) return { ok: false, error: 'missing_group_id', message: '必须提供群号 group_id' };
          const fid = String(args.folder_id || '').trim();
          const action = fid ? 'get_group_files_by_folder' : 'get_group_root_files';
          const query = { group_id: gid };
          if (fid) query.folder_id = fid;
          const res = await this._onebotRequest(action, { query });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          const data = res.data || {};
          result = {
            ok: true,
            groupId: gid,
            folderId: fid || 'root',
            files: data.files || [],
            folders: data.folders || [],
          };
          break;
        }

        case 'download_group_file': {
          const gid = String(args.group_id || '').trim();
          const fid = String(args.file_id || '').trim();
          const busid = Number(args.busid) || 102;
          const fileName = String(args.file_name || '').trim();
          if (!gid || !fid) return { ok: false, error: 'missing_params', message: '必须提供 group_id 和 file_id' };
          const urlRes = await this._onebotRequest('get_group_file_url', {
            query: { group_id: gid, file_id: fid, busid },
          });
          if (!this._isSucceeded(urlRes)) return this._formatFailure(urlRes, 'get_url_failed');
          const fileUrl = urlRes.data?.url;
          if (!fileUrl) return { ok: false, error: 'get_url_failed', message: '协议端没给出文件链接', raw: urlRes };

          const cleanPath = String(fileUrl).replace(/^file:\/\/\/?/, '');
          if (existsSync(cleanPath)) {
            result = { ok: true, localPath: resolve(cleanPath), url: fileUrl, cached: true };
            break;
          }

          if (!existsSync(this.downloadDir)) mkdirSync(this.downloadDir, { recursive: true });
          const fname = fileName || `group_file_${Date.now()}_${basename(fid)}`;
          const targetPath = resolve(this.downloadDir, basename(fname));

          const dlRes = await this.fetchFn(fileUrl, { signal: AbortSignal.timeout(120000) });
          if (!dlRes.ok) return { ok: false, error: 'download_failed', status: dlRes.status };
          const buffer = Buffer.from(await dlRes.arrayBuffer());
          writeFileSync(targetPath, buffer);
          result = { ok: true, localPath: targetPath, sizeBytes: buffer.length, url: fileUrl };
          break;
        }

        case 'upload_group_file': {
          const gid = String(args.group_id || '').trim();
          const fpath = String(args.file_path || '').trim();
          if (!gid || !fpath) return { ok: false, error: 'missing_params', message: '必须提供 group_id 和 file_path' };
          const absPath = resolve(fpath);
          if (!existsSync(absPath)) return { ok: false, error: 'file_not_found', message: `本地文件不存在: ${absPath}` };
          const uploadName = String(args.name || '').trim() || basename(absPath);
          const body = { group_id: this._asQq(gid), file: absPath.replace(/\\/g, '/'), name: uploadName };
          if (args.folder_id) body.folder = String(args.folder_id).trim();
          const res = await this._onebotRequest('upload_group_file', { method: 'POST', body, timeoutMs: 120000 });
          if (!this._isSucceeded(res)) return this._formatFailure(res, 'upload_failed');
          result = { ok: true, groupId: gid, fileName: uploadName, data: res.data };
          break;
        }

        case 'download_url_file': {
          const { url, name: fname, share_link } = args;
          if (share_link) {
            const res = await this._onebotRequest('download_flash_file', { method: 'POST', body: { share_link } });
            if (!this._isSucceeded(res)) return this._formatFailure(res);
            result = { ok: true, type: 'flash_file', data: res.data ?? res };
            break;
          }
          if (url) {
            const res = await this._onebotRequest('download_file', {
              method: 'POST',
              body: { url, name: fname || 'downloaded_file' },
            });
            if (!this._isSucceeded(res)) return this._formatFailure(res);
            result = { ok: true, type: 'direct_url', data: res.data ?? res };
            break;
          }
          return { ok: false, error: 'missing_url_or_link', message: '必须提供 url 或 share_link' };
        }

        case 'fetch_chat_history': {
          const gid = String(args.group_id || '').trim();
          const uid = String(args.user_id || '').trim();
          const count = Math.max(1, Math.min(Number(args.count) || 20, 50));
          let action, query, kind, key, ident;
          if (gid) {
            action = 'get_group_msg_history';
            query = { group_id: gid, count };
            kind = 'group';
            key = 'groupId';
            ident = gid;
          } else if (uid) {
            action = 'get_friend_msg_history';
            query = { user_id: uid, count };
            kind = 'private';
            key = 'userId';
            ident = uid;
          } else {
            return { ok: false, error: 'missing_target', message: '必须提供 group_id 或 user_id' };
          }
          const res = await this._onebotRequest(action, { query });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          let msgs = res.data?.messages ?? res.data;
          msgs = Array.isArray(msgs) ? msgs : [];
          result = { ok: true, type: kind, [key]: ident, count: msgs.length, messages: msgs };
          break;
        }

        case 'get_forward_messages': {
          result = await this._executeGetForwardMessages(args, started);
          if (!result.ok) return result;
          break;
        }

        case 'voice_to_text': {
          const mid = String(args.message_id || '').trim();
          if (!mid) return { ok: false, error: 'missing_message_id', message: '必须提供 message_id' };
          const res = await this._onebotRequest('voice_msg_to_text', { query: { message_id: mid } });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          const text = res.data?.text ?? res.text;
          if (!text) return { ok: false, error: 'empty_transcript', message: '协议端没给出转写文本', raw: res };
          result = { ok: true, messageId: mid, text: String(text) };
          break;
        }

        case 'send_poke': {
          const uid = String(args.user_id || '').trim();
          const gid = String(args.group_id || '').trim();
          if (!uid) return { ok: false, error: 'missing_user_id', message: '必须提供 user_id' };
          const body = { user_id: this._asQq(uid), target_id: this._asQq(uid) };
          if (gid) body.group_id = this._asQq(gid);
          const res = await this._onebotRequest('send_poke', { method: 'POST', body });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          result = { ok: true, targetId: uid, groupId: gid || null };
          break;
        }

        case 'get_group_file_system_info': {
          const gid = String(args.group_id || '').trim();
          if (!gid) return { ok: false, error: 'missing_group_id', message: '必须提供 group_id' };
          const res = await this._onebotRequest('get_group_file_system_info', { query: { group_id: gid } });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          result = { ok: true, groupId: gid, data: res.data };
          break;
        }

        case 'upload_private_file': {
          const uid = String(args.user_id || '').trim();
          const fpath = String(args.file_path || '').trim();
          if (!uid || !fpath) return { ok: false, error: 'missing_params', message: '必须提供 user_id 和 file_path' };
          const absPath = resolve(fpath);
          if (!existsSync(absPath)) return { ok: false, error: 'file_not_found', message: `本地文件不存在: ${absPath}` };
          const uploadName = String(args.name || '').trim() || basename(absPath);
          const body = { user_id: this._asQq(uid), file: absPath.replace(/\\/g, '/'), name: uploadName };
          const res = await this._onebotRequest('upload_private_file', { method: 'POST', body, timeoutMs: 120000 });
          if (!this._isSucceeded(res)) return this._formatFailure(res, 'upload_failed');
          result = { ok: true, userId: uid, fileName: uploadName, data: res.data };
          break;
        }

        case 'get_image_detail': {
          const f = String(args.file || '').trim();
          if (!f) return { ok: false, error: 'missing_file', message: '必须提供图片的 file 标识' };
          const res = await this._onebotRequest('get_image', { query: { file: f } });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          const data = res.data || {};
          result = {
            ok: true,
            file: f,
            localPath: data.file,
            url: data.url,
            fileSize: data.file_size,
            fileName: data.file_name,
          };
          break;
        }

        case 'download_chat_file': {
          const f = String(args.file || '').trim();
          if (!f) return { ok: false, error: 'missing_file', message: '必须提供文件的 file 标识' };
          const res = await this._onebotRequest('get_file', { method: 'POST', body: { file: f, download: true } });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          const data = res.data || {};
          result = {
            ok: true,
            file: f,
            localPath: data.file,
            url: data.url,
            fileSize: data.file_size,
            fileName: data.file_name,
          };
          break;
        }

        case 'convert_voice_to_mp3': {
          const f = String(args.file || '').trim();
          if (!f) return { ok: false, error: 'missing_file', message: '必须提供语音的 file 标识' };
          const res = await this._onebotRequest('get_record', { method: 'POST', body: { file: f, out_format: 'mp3' } });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          const data = res.data || {};
          result = {
            ok: true,
            file: f,
            localPath: data.file,
            fileSize: data.file_size,
            fileName: data.file_name,
            base64: Boolean(data.base64),
          };
          break;
        }

        case 'list_joined_groups': {
          const res = await this._onebotRequest('get_group_list', { query: { no_cache: Boolean(args.no_cache) } });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          const groups = Array.isArray(res.data) ? res.data : [];
          result = { ok: true, count: groups.length, groups };
          break;
        }

        case 'get_group_info': {
          const gid = String(args.group_id || '').trim();
          if (!gid) return { ok: false, error: 'missing_group_id', message: '必须提供 group_id' };
          const res = await this._onebotRequest('get_group_info', { query: { group_id: gid } });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          result = { ok: true, groupId: gid, data: res.data };
          break;
        }

        case 'list_group_members': {
          const gid = String(args.group_id || '').trim();
          if (!gid) return { ok: false, error: 'missing_group_id', message: '必须提供 group_id' };
          const res = await this._onebotRequest('get_group_member_list', {
            query: { group_id: gid, no_cache: Boolean(args.no_cache) },
          });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          const members = Array.isArray(res.data) ? res.data : [];
          result = { ok: true, groupId: gid, count: members.length, members };
          break;
        }

        case 'get_group_member_info': {
          const gid = String(args.group_id || '').trim();
          const uid = String(args.user_id || '').trim();
          if (!gid || !uid) return { ok: false, error: 'missing_params', message: '必须提供 group_id 和 user_id' };
          const res = await this._onebotRequest('get_group_member_info', {
            query: { group_id: gid, user_id: uid, no_cache: Boolean(args.no_cache) },
          });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          result = { ok: true, groupId: gid, userId: uid, data: res.data };
          break;
        }

        case 'get_message_detail': {
          const mid = String(args.message_id || '').trim();
          if (!mid) return { ok: false, error: 'missing_message_id', message: '必须提供 message_id' };
          const res = await this._onebotRequest('get_msg', { query: { message_id: mid } });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          result = { ok: true, messageId: mid, data: res.data };
          break;
        }

        case 'forward_message': {
          const mid = String(args.message_id || '').trim();
          const gid = String(args.target_group_id || '').trim();
          const uid = String(args.target_user_id || '').trim();
          if (!mid) return { ok: false, error: 'missing_message_id', message: '必须提供 message_id' };
          let action, body, tail;
          if (gid) {
            action = 'forward_group_single_msg';
            body = { group_id: this._asQq(gid), message_id: this._asQq(mid) };
            tail = { type: 'group', targetGroupId: gid };
          } else if (uid) {
            action = 'forward_friend_single_msg';
            body = { user_id: this._asQq(uid), message_id: this._asQq(mid) };
            tail = { type: 'private', targetUserId: uid };
          } else {
            return { ok: false, error: 'missing_target', message: '必须提供 target_group_id 或 target_user_id' };
          }
          const res = await this._onebotRequest(action, { method: 'POST', body });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          result = { ok: true, messageId: mid, data: res.data, ...tail };
          break;
        }

        case 'get_ai_characters': {
          const gid = String(args.group_id || '').trim();
          if (!gid) return { ok: false, error: 'missing_group_id', message: '必须提供 group_id' };
          const res = await this._onebotRequest('get_ai_characters', { query: { group_id: gid, chat_type: 1 } });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          result = { ok: true, groupId: gid, characters: res.data };
          break;
        }

        case 'send_group_ai_record': {
          const gid = String(args.group_id || '').trim();
          const char = String(args.character || '').trim();
          const txt = String(args.text || '').trim();
          if (!gid || !char || !txt) {
            return { ok: false, error: 'missing_params', message: '必须提供 group_id, character 和 text' };
          }
          const res = await this._onebotRequest('send_group_ai_record', {
            method: 'POST',
            body: { group_id: this._asQq(gid), character: char, text: txt },
          });
          if (!this._isSucceeded(res)) return this._formatFailure(res);
          result = { ok: true, groupId: gid, character: char, data: res.data };
          break;
        }

        default:
          return { ok: false, error: 'unsupported_tool', message: `OneBot 工具 ${name} 未实现` };
      }

      result.elapsedMs = Date.now() - started;
      return result;
    } catch (err) {
      return {
        ok: false,
        error: 'internal_error',
        message: `${err.name}: ${err.message}`,
        elapsedMs: Date.now() - started,
      };
    }
  }

  async _executeGetForwardMessages(args = {}, started = Date.now()) {
    const hasMessageIdArg =
      args.message_id !== undefined && args.message_id !== null && String(args.message_id).trim() !== '';
    const explicitResVal =
      args.res_id ?? args.resId ?? args.forward_id ?? args.forwardId ?? args.id;
    const hasExplicitResArg =
      explicitResVal !== undefined && explicitResVal !== null && String(explicitResVal).trim() !== '';

    const rawTarget = hasMessageIdArg ? args.message_id : explicitResVal;
    const targetId = rawTarget !== undefined && rawTarget !== null ? String(rawTarget).trim() : '';
    if (!targetId) {
      return { ok: false, error: 'missing_message_id', message: '必须提供 message_id' };
    }

    const preferResId = !hasMessageIdArg && hasExplicitResArg;
    const maxDepth = clampInt(args.max_depth, this.forwardMaxDepth, 1, HARD_FORWARD_MAX_DEPTH);
    const maxApiCalls = clampInt(args.max_api_calls, this.forwardMaxApiCalls, 1, HARD_FORWARD_MAX_API_CALLS);
    const totalTimeoutMs = this.forwardTotalTimeoutMs;

    const ctx = {
      maxDepth,
      maxApiCalls,
      maxNodes: this.forwardMaxNodes,
      requestTimeoutMs: this.forwardRequestTimeoutMs,
      totalTimeoutMs,
      deadline: started + totalTimeoutMs,
      apiCalls: 0,
      processedNodes: 0,
      reachedDepth: 0,
      truncated: false,
      truncationReasons: new Set(),
      activeIds: new Set(),
      activeObjectRefs: new WeakSet(),
      fetchCache: new Map(),
      stats: {
        expandedForwards: 0,
        inlineForwards: 0,
        failedForwards: 0,
        truncatedForwards: 0,
      },
    };

    const rootOutcome = await this._resolveForwardTarget(targetId, { preferResId, ctx });
    if (!rootOutcome.ok) {
      return rootOutcome.failure || {
        ok: false,
        error: 'onebot_failed',
        message: '获取合并转发消息失败',
      };
    }

    ctx.stats.expandedForwards += 1;
    if (rootOutcome.source === 'inline') {
      ctx.stats.inlineForwards += 1;
    }

    const addedActiveIds = [];
    for (const id of [targetId, rootOutcome.resolvedId]) {
      if (id && !ctx.activeIds.has(id)) {
        ctx.activeIds.add(id);
        addedActiveIds.push(id);
      }
    }
    if (Array.isArray(rootOutcome.messages)) {
      ctx.activeObjectRefs.add(rootOutcome.messages);
    }

    let messages;
    try {
      messages = await this._expandForwardNodes(rootOutcome.messages, 1, ctx);
    } finally {
      for (const id of addedActiveIds) ctx.activeIds.delete(id);
      if (Array.isArray(rootOutcome.messages)) {
        ctx.activeObjectRefs.delete(rootOutcome.messages);
      }
    }

    return {
      ok: true,
      messageId: targetId,
      ...(rootOutcome.resolvedId && rootOutcome.resolvedId !== targetId
        ? { resolvedForwardId: rootOutcome.resolvedId }
        : {}),
      messages,
      truncated: ctx.truncated,
      truncationReasons: Array.from(ctx.truncationReasons),
      stats: {
        apiCalls: ctx.apiCalls,
        maxDepth: ctx.maxDepth,
        maxApiCalls: ctx.maxApiCalls,
        reachedDepth: ctx.reachedDepth,
        expandedForwards: ctx.stats.expandedForwards,
        inlineForwards: ctx.stats.inlineForwards,
        failedForwards: ctx.stats.failedForwards,
        truncatedForwards: ctx.stats.truncatedForwards,
      },
    };
  }

  async _guardedForwardRequest(ctx, action, { query } = {}) {
    const remainingMs = ctx.deadline - Date.now();
    if (remainingMs <= 0) {
      return {
        ok: false,
        timeoutBudgetExceeded: true,
        error: 'timeout_budget_exceeded',
        message: `合并转发展开总耗时已达上限 (${ctx.totalTimeoutMs}ms)`,
      };
    }
    if (ctx.apiCalls >= ctx.maxApiCalls) {
      return {
        ok: false,
        budgetExceeded: true,
        error: 'api_budget_exceeded',
        message: `合并转发单次调用 API 请求次数已达上限 (${ctx.maxApiCalls})`,
      };
    }

    ctx.apiCalls += 1;
    const reqTimeoutMs = Math.max(50, Math.min(ctx.requestTimeoutMs, remainingMs));
    const res = await this._onebotRequest(action, { query, timeoutMs: reqTimeoutMs });
    if (res?.ok === false && res?.error === 'onebot_unreachable' && Date.now() >= ctx.deadline) {
      return {
        ...res,
        timeoutBudgetExceeded: true,
        error: 'timeout_budget_exceeded',
      };
    }
    return res;
  }

  async _callGetForwardMsgByResId(ctx, resId, { allowMessageIdFallback = true } = {}) {
    const res1 = await this._guardedForwardRequest(ctx, 'get_forward_msg', { query: { id: resId } });
    if (res1?.budgetExceeded || res1?.timeoutBudgetExceeded) {
      return {
        ok: false,
        budgetExceeded: Boolean(res1.budgetExceeded),
        timeoutBudgetExceeded: Boolean(res1.timeoutBudgetExceeded),
        resolvedId: resId,
        failure: res1,
      };
    }

    if (this._isSucceeded(res1)) {
      const nodes = extractForwardNodesFromResponse(res1);
      if (nodes !== null) {
        return { ok: true, messages: nodes, resolvedId: resId, source: 'api' };
      }
      return {
        ok: false,
        resolvedId: resId,
        failure: {
          ok: false,
          error: 'empty_forward_payload',
          message: '协议端返回空的合并转发载荷',
          raw: res1,
        },
      };
    }

    const canFallbackToMessageId =
      allowMessageIdFallback &&
      res1?.error !== 'onebot_unreachable' &&
      !isEmptyForwardPayloadResponse(res1) &&
      !classifyForwardTarget(resId).isNonPositiveNumeric;

    if (canFallbackToMessageId && ctx.apiCalls < ctx.maxApiCalls && Date.now() < ctx.deadline) {
      const res2 = await this._guardedForwardRequest(ctx, 'get_forward_msg', { query: { message_id: resId } });
      if (!res2?.budgetExceeded && !res2?.timeoutBudgetExceeded && this._isSucceeded(res2)) {
        const nodes = extractForwardNodesFromResponse(res2);
        if (nodes !== null) {
          return { ok: true, messages: nodes, resolvedId: resId, source: 'api' };
        }
      }
    }

    return {
      ok: false,
      resolvedId: resId,
      failure: this._formatFailure(res1),
    };
  }

  async _resolveForwardTarget(rawTargetId, { preferResId = false, ctx }) {
    const target = classifyForwardTarget(rawTargetId);
    const { id, isNumeric, isNonPositiveNumeric, isPositiveNumeric } = target;
    if (!id) {
      return {
        ok: false,
        failure: { ok: false, error: 'missing_forward_id', message: '缺少合并转发 ID' },
      };
    }

    const cacheKey = `${preferResId || !isNumeric ? 'res' : 'msg'}:${id}`;
    if (ctx.fetchCache.has(cacheKey)) {
      return ctx.fetchCache.get(cacheKey);
    }

    // 1. 负数或 0 的 message_id：SnowLuma 直接传给 get_forward_msg 会跳过 getMessage 并报空 payload，
    //    必须先调 get_msg 提取 forward 段内的 resId，再用 { id: resId } 调 get_forward_msg。
    if (isNonPositiveNumeric) {
      const msgRes = await this._guardedForwardRequest(ctx, 'get_msg', { query: { message_id: id } });
      if (msgRes?.budgetExceeded || msgRes?.timeoutBudgetExceeded) {
        return {
          ok: false,
          budgetExceeded: Boolean(msgRes.budgetExceeded),
          timeoutBudgetExceeded: Boolean(msgRes.timeoutBudgetExceeded),
          failure: msgRes,
        };
      }

      if (this._isSucceeded(msgRes)) {
        const extracted = extractForwardFromMessagePayload(msgRes.data);
        if (extracted.inlineNodes) {
          const out = {
            ok: true,
            messages: extracted.inlineNodes,
            resolvedId: extracted.resId || id,
            source: 'inline',
          };
          ctx.fetchCache.set(cacheKey, out);
          return out;
        }
        if (extracted.resId) {
          if (ctx.activeIds.has(extracted.resId)) {
            return { ok: false, cycleDetected: true, resolvedId: extracted.resId };
          }
          if (ctx.fetchCache.has(`res:${extracted.resId}`)) {
            return ctx.fetchCache.get(`res:${extracted.resId}`);
          }
          const viaResId = await this._callGetForwardMsgByResId(ctx, extracted.resId, {
            allowMessageIdFallback: !classifyForwardTarget(extracted.resId).isNonPositiveNumeric,
          });
          if (viaResId.ok) {
            ctx.fetchCache.set(cacheKey, viaResId);
            ctx.fetchCache.set(`res:${extracted.resId}`, viaResId);
          }
          return { ...viaResId, resolvedId: extracted.resId };
        }
      }

      if (msgRes?.error === 'onebot_unreachable') {
        return { ok: false, failure: this._formatFailure(msgRes) };
      }

      // 兜底：极端情况下某协议端允许 { id: "-..." } 直接查（绝不传负数 message_id）
      if (ctx.apiCalls < ctx.maxApiCalls && Date.now() < ctx.deadline) {
        const directById = await this._callGetForwardMsgByResId(ctx, id, { allowMessageIdFallback: false });
        if (directById.ok) {
          ctx.fetchCache.set(cacheKey, directById);
          return directById;
        }
      }

      if (this._isSucceeded(msgRes)) {
        return {
          ok: false,
          failure: {
            ok: false,
            error: 'missing_forward_res_id',
            message: `消息 ${id} 中未找到可解包的合并转发 forward 段或 resId`,
            raw: msgRes,
          },
        };
      }
      return { ok: false, failure: this._formatFailure(msgRes) };
    }

    // 2. 非数字字符串（resId）或显式标记为 resId 的标识：优先 { id: resId }，兼容回退 { message_id: resId }
    if (!isNumeric || (isPositiveNumeric && preferResId)) {
      const fwdOut = await this._callGetForwardMsgByResId(ctx, id, { allowMessageIdFallback: true });
      if (fwdOut.ok || fwdOut.budgetExceeded || fwdOut.timeoutBudgetExceeded) {
        if (fwdOut.ok) ctx.fetchCache.set(cacheKey, fwdOut);
        return fwdOut;
      }

      // 若嵌套段里放的其实是正整数常规 message_id，再用 get_msg 反查一次 resId
      if (isPositiveNumeric && fwdOut.failure?.error !== 'onebot_unreachable') {
        const msgRes = await this._guardedForwardRequest(ctx, 'get_msg', { query: { message_id: id } });
        if (msgRes?.budgetExceeded || msgRes?.timeoutBudgetExceeded) {
          return fwdOut;
        }
        if (this._isSucceeded(msgRes)) {
          const extracted = extractForwardFromMessagePayload(msgRes.data);
          if (extracted.inlineNodes) {
            const out = {
              ok: true,
              messages: extracted.inlineNodes,
              resolvedId: extracted.resId || id,
              source: 'inline',
            };
            ctx.fetchCache.set(cacheKey, out);
            return out;
          }
          if (extracted.resId && extracted.resId !== id) {
            if (ctx.activeIds.has(extracted.resId)) {
              return { ok: false, cycleDetected: true, resolvedId: extracted.resId };
            }
            const viaResId = await this._callGetForwardMsgByResId(ctx, extracted.resId);
            if (viaResId.ok) {
              ctx.fetchCache.set(cacheKey, viaResId);
              ctx.fetchCache.set(`res:${extracted.resId}`, viaResId);
            }
            return { ...viaResId, resolvedId: extracted.resId };
          }
        }
      }

      return fwdOut;
    }

    // 3. 正整数 message_id：保持原有单次 get_forward_msg({ message_id }) 主路径，失败时走 get_msg -> { id: resId } 回退
    const res1 = await this._guardedForwardRequest(ctx, 'get_forward_msg', { query: { message_id: id } });
    if (res1?.budgetExceeded || res1?.timeoutBudgetExceeded) {
      return {
        ok: false,
        budgetExceeded: Boolean(res1.budgetExceeded),
        timeoutBudgetExceeded: Boolean(res1.timeoutBudgetExceeded),
        failure: res1,
      };
    }

    if (this._isSucceeded(res1)) {
      const nodes = extractForwardNodesFromResponse(res1);
      if (nodes !== null) {
        const out = { ok: true, messages: nodes, resolvedId: id, source: 'api' };
        ctx.fetchCache.set(cacheKey, out);
        return out;
      }
    }

    if (res1?.error === 'onebot_unreachable') {
      return { ok: false, failure: this._formatFailure(res1) };
    }

    const msgRes = await this._guardedForwardRequest(ctx, 'get_msg', { query: { message_id: id } });
    if (msgRes?.budgetExceeded || msgRes?.timeoutBudgetExceeded) {
      return {
        ok: false,
        budgetExceeded: Boolean(msgRes.budgetExceeded),
        timeoutBudgetExceeded: Boolean(msgRes.timeoutBudgetExceeded),
        failure: msgRes,
      };
    }

    if (this._isSucceeded(msgRes)) {
      const extracted = extractForwardFromMessagePayload(msgRes.data);
      if (extracted.inlineNodes) {
        const out = {
          ok: true,
          messages: extracted.inlineNodes,
          resolvedId: extracted.resId || id,
          source: 'inline',
        };
        ctx.fetchCache.set(cacheKey, out);
        return out;
      }
      if (extracted.resId) {
        if (ctx.activeIds.has(extracted.resId)) {
          return { ok: false, cycleDetected: true, resolvedId: extracted.resId };
        }
        if (ctx.fetchCache.has(`res:${extracted.resId}`)) {
          return ctx.fetchCache.get(`res:${extracted.resId}`);
        }
        const viaResId = await this._callGetForwardMsgByResId(ctx, extracted.resId, {
          allowMessageIdFallback: extracted.resId !== id,
        });
        if (viaResId.ok) {
          ctx.fetchCache.set(cacheKey, viaResId);
          ctx.fetchCache.set(`res:${extracted.resId}`, viaResId);
        }
        return { ...viaResId, resolvedId: extracted.resId };
      }
    }

    // 兼容协议端只认 { id } 而不认 { message_id } 的情形
    if (ctx.apiCalls < ctx.maxApiCalls && Date.now() < ctx.deadline) {
      const resById = await this._callGetForwardMsgByResId(ctx, id, { allowMessageIdFallback: false });
      if (resById.ok) {
        ctx.fetchCache.set(cacheKey, resById);
        return resById;
      }
    }

    const fallbackFailure = this._isSucceeded(res1)
      ? { ok: false, error: 'empty_forward_payload', message: '协议端返回空的合并转发载荷', raw: res1 }
      : this._formatFailure(res1);
    return { ok: false, failure: fallbackFailure };
  }

  async _expandForwardNodes(rawNodes, depth, ctx) {
    if (!Array.isArray(rawNodes)) return [];
    ctx.reachedDepth = Math.max(ctx.reachedDepth, depth);

    const out = [];
    for (const rawNode of rawNodes) {
      if (ctx.processedNodes >= ctx.maxNodes) {
        ctx.truncated = true;
        ctx.truncationReasons.add('node_budget_exceeded');
        out.push({
          type: 'system_notice',
          truncated: true,
          truncationReason: 'node_budget_exceeded',
          placeholder: `[合并转发节点总数已达安全上限 ${ctx.maxNodes} 条，后续节点已省略]`,
        });
        break;
      }
      ctx.processedNodes += 1;
      out.push(await this._expandSingleNode(rawNode, depth, ctx));
    }
    return out;
  }

  async _expandSingleNode(rawNode, depth, ctx) {
    if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) {
      return rawNode;
    }

    // 若节点数组里直接放了 forward 段（极少数内联形态）
    if (isForwardSegment(rawNode)) {
      return this._expandForwardSegment(rawNode, depth, ctx);
    }

    const nodeType = String(rawNode.type ?? '').toLowerCase();
    if (nodeType === 'node' && rawNode.data && typeof rawNode.data === 'object' && !Array.isArray(rawNode.data)) {
      const dataClone = { ...rawNode.data };
      await this._expandNodeContainer(dataClone, depth, ctx);
      return { ...rawNode, data: dataClone };
    }

    const nodeClone = { ...rawNode };
    await this._expandNodeContainer(nodeClone, depth, ctx);
    return nodeClone;
  }

  async _expandNodeContainer(container, depth, ctx) {
    if (container.message !== undefined && container.message !== null) {
      await this._expandSegmentCarrier(container, 'message', container.raw_message, depth, ctx);
      return;
    }
    if (container.content !== undefined && container.content !== null) {
      await this._expandSegmentCarrier(container, 'content', container.raw_message, depth, ctx);
      return;
    }
    if (typeof container.raw_message === 'string' && container.raw_message.includes('[CQ:')) {
      await this._expandCqStringIntoForwards(container, container.raw_message, depth, ctx);
    }
  }

  async _expandSegmentCarrier(container, key, rawMessageFallback, depth, ctx) {
    const carrier = container[key];

    if (Array.isArray(carrier)) {
      const nextSegments = [];
      for (const seg of carrier) {
        if (isForwardSegment(seg)) {
          nextSegments.push(await this._expandForwardSegment(seg, depth, ctx));
        } else {
          nextSegments.push(seg);
        }
      }
      container[key] = nextSegments;
      return;
    }

    if (carrier && typeof carrier === 'object') {
      if (isForwardSegment(carrier)) {
        container[key] = await this._expandForwardSegment(carrier, depth, ctx);
      }
      return;
    }

    if (typeof carrier === 'string') {
      const trimmed = carrier.trim();
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed) && parsed.some((s) => isForwardSegment(s))) {
            const expandedSegs = [];
            for (const seg of parsed) {
              if (isForwardSegment(seg)) {
                expandedSegs.push((await this._expandForwardSegment(seg, depth, ctx)).data);
              }
            }
            if (expandedSegs.length > 0) container.forwards = expandedSegs;
            return;
          }
          if (isForwardSegment(parsed)) {
            container.forwards = [(await this._expandForwardSegment(parsed, depth, ctx)).data];
            return;
          }
        } catch {
          // 非 JSON 字符串，继续走 CQ 解析
        }
      }

      const expandedFromCarrier = await this._expandCqStringIntoForwards(container, carrier, depth, ctx);
      if (!expandedFromCarrier && typeof rawMessageFallback === 'string' && rawMessageFallback !== carrier) {
        await this._expandCqStringIntoForwards(container, rawMessageFallback, depth, ctx);
      }
    }
  }

  async _expandCqStringIntoForwards(container, rawStr, depth, ctx) {
    if (!rawStr || !/\[CQ:(?:forward|forward_msg|multimsg|nodes)\b/i.test(rawStr)) {
      return false;
    }
    const parsedSegments = parseCqMessage(rawStr);
    const forwardSegments = parsedSegments.filter((seg) => isForwardSegment(seg));
    if (forwardSegments.length === 0) return false;

    const expandedForwards = [];
    for (const seg of forwardSegments) {
      const expandedSeg = await this._expandForwardSegment(seg, depth, ctx);
      expandedForwards.push(expandedSeg.data);
    }
    container.forwards = expandedForwards;
    return true;
  }

  async _expandForwardSegment(seg, depth, ctx) {
    const rawData = seg.data && typeof seg.data === 'object' && !Array.isArray(seg.data)
      ? { ...seg.data }
      : {};
    const { nodes: inlineNodes, hasEmptyInlineArray } = extractInlineNodesFromSegmentData(
      seg.data !== undefined ? seg.data : seg,
    );
    const { id: forwardId, preferResId } = extractForwardSegmentId(
      Object.keys(rawData).length > 0 ? rawData : seg,
    );
    const idLabel = forwardId ? `(id=${forwardId})` : '';
    const nextDepth = depth + 1;

    const markTruncated = (reason, placeholder, extra = {}) => {
      ctx.truncated = true;
      ctx.truncationReasons.add(reason);
      ctx.stats.truncatedForwards += 1;
      const cleanBase = stripRawInlineArrays(rawData);
      if (inlineNodes) cleanBase.inlineNodeCount = inlineNodes.length;
      return {
        ...seg,
        data: {
          ...cleanBase,
          ...extra,
          expanded: false,
          truncated: true,
          truncationReason: reason,
          placeholder,
        },
      };
    };

    // 1. 环检测（字符串 ID active path + 内联对象引用 WeakSet）
    if (
      (forwardId && ctx.activeIds.has(forwardId)) ||
      (inlineNodes && ctx.activeObjectRefs.has(inlineNodes)) ||
      ctx.activeObjectRefs.has(seg)
    ) {
      return markTruncated(
        'cycle_detected',
        `[嵌套合并转发${idLabel}: 检测到循环引用，已停止展开]`,
      );
    }

    // 2. 深度上限保护
    if (nextDepth > ctx.maxDepth) {
      return markTruncated(
        'max_depth_exceeded',
        `[嵌套合并转发${idLabel}: 已达最大展开深度 ${ctx.maxDepth} 层]`,
      );
    }

    // 3. 本地内联节点优先展开（NapCat parseMultMsg 场景，不消耗远程 API 预算）
    if (inlineNodes) {
      ctx.stats.inlineForwards += 1;
      ctx.stats.expandedForwards += 1;
      const addedId = forwardId && !ctx.activeIds.has(forwardId) ? forwardId : null;
      if (addedId) ctx.activeIds.add(addedId);
      ctx.activeObjectRefs.add(inlineNodes);
      ctx.activeObjectRefs.add(seg);

      let childMessages;
      try {
        childMessages = await this._expandForwardNodes(inlineNodes, nextDepth, ctx);
      } finally {
        if (addedId) ctx.activeIds.delete(addedId);
        ctx.activeObjectRefs.delete(inlineNodes);
        ctx.activeObjectRefs.delete(seg);
      }

      const cleanBase = stripRawInlineArrays(rawData);
      return {
        ...seg,
        data: {
          ...cleanBase,
          expanded: true,
          source: 'inline',
          messages: childMessages,
        },
      };
    }

    // 4. 无内联节点且无可用 ID
    if (!forwardId) {
      if (hasEmptyInlineArray) {
        const cleanBase = stripRawInlineArrays(rawData);
        return {
          ...seg,
          data: {
            ...cleanBase,
            expanded: true,
            source: 'inline',
            messages: [],
          },
        };
      }
      ctx.stats.failedForwards += 1;
      return {
        ...seg,
        data: {
          ...rawData,
          expanded: false,
          error: 'missing_forward_id',
          errorMessage: 'forward 段缺少有效的 id / res_id',
          placeholder: '[嵌套合并转发: 缺少有效 id，无法展开]',
        },
      };
    }

    // 5. 远程拉取前先检查耗时与 API 调用预算
    if (Date.now() >= ctx.deadline) {
      return markTruncated(
        'timeout_budget_exceeded',
        `[嵌套合并转发${idLabel}: 已达展开总耗时上限]`,
      );
    }

    const targetInfo = classifyForwardTarget(forwardId);
    const cacheKey = `${preferResId || !targetInfo.isNumeric ? 'res' : 'msg'}:${forwardId}`;
    if (!ctx.fetchCache.has(cacheKey) && ctx.apiCalls >= ctx.maxApiCalls) {
      return markTruncated(
        'api_budget_exceeded',
        `[嵌套合并转发${idLabel}: 已达单次调用 API 请求上限 ${ctx.maxApiCalls} 次]`,
      );
    }

    const outcome = await this._resolveForwardTarget(forwardId, { preferResId, ctx });
    const resolvedExtra =
      outcome.resolvedId && outcome.resolvedId !== forwardId
        ? { resolved_id: outcome.resolvedId }
        : {};

    if (outcome.cycleDetected) {
      return markTruncated(
        'cycle_detected',
        `[嵌套合并转发${idLabel}: 检测到循环引用，已停止展开]`,
        resolvedExtra,
      );
    }
    if (outcome.budgetExceeded) {
      return markTruncated(
        'api_budget_exceeded',
        `[嵌套合并转发${idLabel}: 已达单次调用 API 请求上限 ${ctx.maxApiCalls} 次]`,
        resolvedExtra,
      );
    }
    if (outcome.timeoutBudgetExceeded) {
      return markTruncated(
        'timeout_budget_exceeded',
        `[嵌套合并转发${idLabel}: 已达展开总耗时上限]`,
        resolvedExtra,
      );
    }

    // 6. 内层拉取失败容错：保留原 id 与失败占位，绝不中断外层或兄弟节点展开
    if (!outcome.ok) {
      ctx.stats.failedForwards += 1;
      const reason = describeFailureReason(outcome.failure);
      const cleanBase = stripRawInlineArrays(rawData);
      return {
        ...seg,
        data: {
          ...cleanBase,
          ...resolvedExtra,
          expanded: false,
          error: outcome.failure?.error || 'forward_fetch_failed',
          errorMessage: reason,
          placeholder: `[嵌套合并转发${idLabel}: 内容获取失败（${reason}）]`,
        },
      };
    }

    // 7. 拉取成功，推入 activeIds 递归展开子节点
    ctx.stats.expandedForwards += 1;
    if (outcome.source === 'inline') {
      ctx.stats.inlineForwards += 1;
    }

    const addedIds = [];
    for (const id of [forwardId, outcome.resolvedId]) {
      if (id && !ctx.activeIds.has(id)) {
        ctx.activeIds.add(id);
        addedIds.push(id);
      }
    }
    if (Array.isArray(outcome.messages)) {
      ctx.activeObjectRefs.add(outcome.messages);
    }

    let childMessages;
    try {
      childMessages = await this._expandForwardNodes(outcome.messages, nextDepth, ctx);
    } finally {
      for (const id of addedIds) ctx.activeIds.delete(id);
      if (Array.isArray(outcome.messages)) {
        ctx.activeObjectRefs.delete(outcome.messages);
      }
    }

    const cleanBase = stripRawInlineArrays(rawData);
    return {
      ...seg,
      data: {
        ...cleanBase,
        ...resolvedExtra,
        expanded: true,
        source: outcome.source || 'api',
        messages: childMessages,
      },
    };
  }
}
