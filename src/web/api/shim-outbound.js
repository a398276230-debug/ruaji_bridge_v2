import { randomUUID } from 'node:crypto';
import { segmentsToText } from '../../adapters/napcat/cq.js';
import { buildSessionId, createOutboundMessage, MESSAGE_TYPES } from '../../contracts/messages.js';
import { sendLaneKey } from '../../orchestration/session-send-queue.js';

function failure(status, error, message) {
  return { status, body: { ok: false, error, message } };
}

function qqId(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null;
  return /^[1-9]\d*$/.test(value) ? String(value) : null;
}

/** 入口的 socket/Origin 校验在 WebServer 读取请求体前完成。 */
export function createShimOutboundApi(deps) {
  return {
    'POST /api/internal/shim/outbound': async ({ body }) => {
      const { mode, targetType, text = '', segments = [], pluginId, correlationId = randomUUID() } = body ?? {};
      const targetId = qqId(body?.targetId);
      if (!['direct_send', 'proactive_turn'].includes(mode) || !targetId ||
          !Object.values(MESSAGE_TYPES).includes(targetType) || typeof text !== 'string' ||
          !Array.isArray(segments) || segments.some(s => !s || typeof s.type !== 'string') ||
          (pluginId != null && typeof pluginId !== 'string') || typeof correlationId !== 'string') {
        return failure(400, 'invalid_outbound', '消息模式、目标或内容格式不合法');
      }
      // Sender 只从 text 构造 NapCat 消息，保留原始段并为纯段消息生成可读正文。
      const message = text.trim() ? text : segmentsToText(segments);
      if (!message) return failure(400, 'empty_message', '缺少可投递的消息正文');

      try {
        if (mode === 'proactive_turn') {
          const userId = qqId(body.userId);
          if (targetType !== MESSAGE_TYPES.GROUP || !userId) {
            return failure(400, 'invalid_turn', '主动接话需要群号及触发用户 ID');
          }
          if (!deps.inboundFlow?.handleProactive) return failure(503, 'flow_unavailable', '主动接话未就绪');
          const { accepted, reason } = await deps.inboundFlow.handleProactive({
            groupId: targetId, userId, message, messageId: correlationId,
            nickname: typeof body.nickname === 'string' ? body.nickname : undefined,
          });
          // Phase 3 HttpCallbacks 读取 ok 判断是否被接受。busy/频控属于正常丢弃。
          return { body: { ok: accepted === true, accepted, reason, correlationId } };
        }

        const outbound = createOutboundMessage({
          correlationId, sessionId: buildSessionId('qq', targetType, targetId),
          target: { type: targetType, id: targetId }, text: message, segments,
          metadata: { origin: 'shim', pluginId, isFirst: true, disableAutoMention: true },
        });
        if (deps.sessionSendQueue) {
          // enqueue 返回 false 代表已积压，不能再调用 Sender 补发。
          deps.sessionSendQueue.enqueue(sendLaneKey(outbound.target), outbound, { owner: 'shim' });
        } else if (deps.sender?.enqueue) {
          deps.sender.enqueue(outbound);
        } else {
          return failure(503, 'sender_unavailable', '发送队列未就绪');
        }
        return { body: { ok: true, accepted: true, correlationId, txId: outbound.txId } };
      } catch {
        return failure(500, 'outbound_failed', '处理垫片消息失败');
      }
    },
  };
}
