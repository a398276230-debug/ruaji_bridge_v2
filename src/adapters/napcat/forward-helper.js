/**
 * adapters/napcat/forward-helper.js — 合并转发消息段与响应载荷解析辅助函数
 *
 * 供 OneBotToolsExecutor (get_forward_messages) 与 NapcatApi (getForwardMsg) 共享：
 *   1. 区分正整数 message_id、非正整数 message_id（SnowLuma <= 0 契约坑）与字符串 resId；
 *   2. 从 get_msg 返回值或嵌套节点中兼容提取 forward 段（支持 array / object / CQ 码 / multimsg JSON）；
 *   3. 兼容提取内联子节点（content / messages / nodes / nodeList）与转发资源 ID（res_id / forward_id / id / message_id）；
 *   4. 从 get_forward_msg 响应信封中提取消息节点数组。
 */

import { parseCqMessage } from './cq.js';

export const FORWARD_SEGMENT_TYPES = new Set([
  'forward',
  'forward_msg',
  'multimsg',
  'nodes',
]);

export const INLINE_NODE_KEYS = [
  'content',
  'messages',
  'nodes',
  'nodeList',
  'message',
];

const RES_ID_KEYS = ['res_id', 'resId', 'resid', 'forward_id', 'forwardId'];
const MESSAGE_ID_KEYS = ['message_id', 'messageId'];

/**
 * 判断一个消息段是否为合并转发段（排除单条节点 type='node'）。
 * @param {unknown} seg
 * @returns {boolean}
 */
export function isForwardSegment(seg) {
  if (!seg || typeof seg !== 'object' || Array.isArray(seg)) return false;
  const t = String(seg.type ?? '').trim().toLowerCase();
  return FORWARD_SEGMENT_TYPES.has(t);
}

/**
 * 对传入的 message_id / id 做数值形态分类（使用 BigInt 兼容 64 位整数 ID）。
 * @param {unknown} rawId
 * @returns {{ id: string, isNumeric: boolean, isNonPositiveNumeric: boolean, isPositiveNumeric: boolean }}
 */
export function classifyForwardTarget(rawId) {
  if (rawId === undefined || rawId === null) {
    return { id: '', isNumeric: false, isNonPositiveNumeric: false, isPositiveNumeric: false };
  }
  const id = String(rawId).trim();
  if (!id) {
    return { id: '', isNumeric: false, isNonPositiveNumeric: false, isPositiveNumeric: false };
  }
  const isNumeric = /^-?\d+$/.test(id);
  if (!isNumeric) {
    return { id, isNumeric: false, isNonPositiveNumeric: false, isPositiveNumeric: false };
  }
  const value = BigInt(id);
  return {
    id,
    isNumeric: true,
    isNonPositiveNumeric: value <= 0n,
    isPositiveNumeric: value > 0n,
  };
}

/**
 * 从 forward 段的 data（或扁平段对象）中提取内联节点列表（如 NapCat parseMultMsg 场景）。
 * 注意：空数组 `[]` 仅记为 hasEmptyInlineArray，不当作有效内联节点，避免协议端占位 `content: []` 掩盖真实 resId 拉取。
 * @param {unknown} rawData
 * @returns {{ nodes: Array|null, hasEmptyInlineArray: boolean, inlineKey: string|null }}
 */
export function extractInlineNodesFromSegmentData(rawData) {
  if (Array.isArray(rawData)) {
    return {
      nodes: rawData.length > 0 ? rawData : null,
      hasEmptyInlineArray: rawData.length === 0,
      inlineKey: null,
    };
  }
  if (!rawData || typeof rawData !== 'object') {
    return { nodes: null, hasEmptyInlineArray: false, inlineKey: null };
  }

  let hasEmptyInlineArray = false;
  let emptyKey = null;

  for (const key of INLINE_NODE_KEYS) {
    const val = rawData[key];
    if (Array.isArray(val)) {
      if (val.length > 0) {
        return { nodes: val, hasEmptyInlineArray: false, inlineKey: key };
      }
      hasEmptyInlineArray = true;
      if (!emptyKey) emptyKey = key;
    } else if (typeof val === 'string' && val.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed)) {
          if (parsed.length > 0) {
            return { nodes: parsed, hasEmptyInlineArray: false, inlineKey: key };
          }
          hasEmptyInlineArray = true;
          if (!emptyKey) emptyKey = key;
        }
      } catch {
        // 非 JSON 数组字符串，忽略
      }
    }
  }

  if (rawData.data && typeof rawData.data === 'object') {
    const nested = extractInlineNodesFromSegmentData(rawData.data);
    if (nested.nodes) return nested;
    if (nested.hasEmptyInlineArray) {
      hasEmptyInlineArray = true;
      if (!emptyKey) emptyKey = nested.inlineKey;
    }
  }

  return { nodes: null, hasEmptyInlineArray, inlineKey: emptyKey };
}

/**
 * 从 forward 段的 data 中提取转发标识及参数倾向（resId 优先还是 message_id 优先）。
 * @param {unknown} rawData
 * @returns {{ id: string, preferResId: boolean, key: string|null }}
 */
export function extractForwardSegmentId(rawData) {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    return { id: '', preferResId: false, key: null };
  }

  for (const key of RES_ID_KEYS) {
    const val = rawData[key];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return { id: String(val).trim(), preferResId: true, key };
    }
  }

  if (rawData.id !== undefined && rawData.id !== null && String(rawData.id).trim() !== '') {
    return { id: String(rawData.id).trim(), preferResId: true, key: 'id' };
  }

  for (const key of MESSAGE_ID_KEYS) {
    const val = rawData[key];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return { id: String(val).trim(), preferResId: false, key };
    }
  }

  return { id: '', preferResId: false, key: null };
}

/**
 * 将消息体的 message / content / raw_message 统一规整为段对象数组（只读提取用）。
 * @param {unknown} messageField
 * @param {string} [rawMessageField='']
 * @returns {Array<{type: string, data: object}>}
 */
export function normalizeMessageSegments(messageField, rawMessageField = '') {
  if (Array.isArray(messageField)) {
    return messageField.filter((s) => s && typeof s === 'object');
  }
  if (messageField && typeof messageField === 'object') {
    if (typeof messageField.type === 'string') return [messageField];
  }
  if (typeof messageField === 'string' && messageField.trim()) {
    const trimmed = messageField.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.filter((s) => s && typeof s === 'object');
        if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') return [parsed];
      } catch {
        // 可能是 [CQ:forward,...]，交给下面 parseCqMessage
      }
    }
    return parseCqMessage(messageField);
  }
  if (typeof rawMessageField === 'string' && rawMessageField.trim()) {
    return parseCqMessage(rawMessageField);
  }
  return [];
}

/**
 * 尝试从 com.tencent.multimsg JSON 卡片段中兜底提取 resid。
 * @param {object} segData
 * @returns {string}
 */
function extractResIdFromMultimsgJson(segData) {
  let payload = segData?.data ?? segData;
  if (typeof payload === 'string') {
    const unescaped = payload.replace(/&#44;/g, ',').replace(/&amp;/g, '&');
    try {
      payload = JSON.parse(unescaped);
    } catch {
      return '';
    }
  }
  if (!payload || typeof payload !== 'object') return '';
  if (payload.app !== 'com.tencent.multimsg') return '';
  const detail = payload.meta?.detail;
  const resid = detail?.resid ?? detail?.res_id ?? payload.resid ?? '';
  return resid != null ? String(resid).trim() : '';
}

/**
 * 从 get_msg 的 data 对象中提取 forward 段的 resId 或内联节点。
 * @param {unknown} msgData
 * @returns {{ found: boolean, resId: string, inlineNodes: Array|null }}
 */
export function extractForwardFromMessagePayload(msgData) {
  if (!msgData || typeof msgData !== 'object') {
    return { found: false, resId: '', inlineNodes: null };
  }

  const primarySegments = normalizeMessageSegments(msgData.message ?? msgData.content, '');
  const rawCqSegments =
    typeof msgData.raw_message === 'string' && msgData.raw_message.trim()
      ? parseCqMessage(msgData.raw_message)
      : [];
  const candidateLists = [primarySegments, rawCqSegments];

  for (const list of candidateLists) {
    for (const seg of list) {
      if (!isForwardSegment(seg)) continue;
      const segData = seg.data && typeof seg.data === 'object' ? seg.data : seg;
      const { nodes: inlineNodes } = extractInlineNodesFromSegmentData(segData);
      const { id: resId } = extractForwardSegmentId(segData);
      if (inlineNodes || resId) {
        return { found: true, resId, inlineNodes };
      }
    }
  }

  for (const list of candidateLists) {
    for (const seg of list) {
      if (String(seg?.type ?? '').toLowerCase() !== 'json') continue;
      const resid = extractResIdFromMultimsgJson(seg.data ?? seg);
      if (resid) {
        return { found: true, resId: resid, inlineNodes: null };
      }
    }
  }

  for (const key of RES_ID_KEYS) {
    if (msgData[key] !== undefined && msgData[key] !== null && String(msgData[key]).trim() !== '') {
      return { found: true, resId: String(msgData[key]).trim(), inlineNodes: null };
    }
  }

  return { found: false, resId: '', inlineNodes: null };
}

/**
 * 从 get_forward_msg 响应信封（或已解包的 data）中提取节点数组。
 * 若响应中不存在任何数组载荷（如 data: null / {}），返回 null。
 * @param {unknown} response
 * @returns {Array|null}
 */
export function extractForwardNodesFromResponse(response) {
  if (Array.isArray(response)) return response;
  if (!response || typeof response !== 'object') return null;

  const data = response.data;
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    for (const key of ['messages', 'nodes', 'nodeList', 'content', 'message']) {
      if (Array.isArray(data[key])) return data[key];
    }
  }

  for (const key of ['messages', 'nodes', 'nodeList', 'content']) {
    if (Array.isArray(response[key])) return response[key];
  }

  return null;
}
