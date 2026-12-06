/** 使用编排键而非 Hermes 前缀，禁止把别的模型调用或任意路径当作 QQ 会话。 */
export function parseHandoffKey(sessionKey) {
  const match = /^(group|private)_([1-9]\d{0,19})$/.exec(sessionKey);
  return match && match[0] === sessionKey ? { chatType: match[1], targetId: match[2], sessionKey } : null;
}

export function isHandoffTag(tag) {
  if (typeof tag !== 'string' || !/^\d{8}(?:_(?:[1-9]|1[0-2]))?$(?![\s\S])/.test(tag)) return false;
  const day = `${tag.slice(0, 4)}-${tag.slice(4, 6)}-${tag.slice(6, 8)}`;
  const parsed = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(+parsed) && parsed.toISOString().startsWith(day);
}

export function compareHandoffTags(a, b) {
  return Number(a.slice(0, 8)) - Number(b.slice(0, 8)) || Number(a.slice(9)) - Number(b.slice(9));
}

export function parseHandoffSession(sessionId, prefix) {
  if (typeof sessionId !== 'string' || !sessionId.startsWith(prefix)) return null;
  const match = /^((?:group|private)_[1-9]\d{0,19})_(\d{8}(?:_\d+)?)(?:_#\d{2,})?$/.exec(sessionId.slice(prefix.length));
  if (!match || match[0] !== sessionId.slice(prefix.length) || !isHandoffTag(match[2])) return null;
  return { ...parseHandoffKey(match[1]), tag: match[2] };
}

/** /new 分支也必须归属于同一目标、同一轮转 tag；不接受模糊前缀。 */
export function matchesHandoffSession(sessionId, scope, tag, prefix) {
  const parsed = parseHandoffSession(sessionId, prefix);
  return parsed?.sessionKey === scope.sessionKey && parsed.tag === tag;
}

export const HANDOFF_MODES = Object.freeze({
  immediate: 'immediate', immediate_silent: 'immediate',
  first_message: 'first_message', lazy_first_message: 'first_message',
});

export const HANDOFF_DAY_MS = 86400000;
export const HANDOFF_UTC8_MS = 28800000;

/** null 表示沿用模型分界；准备默认比分界早 20 分钟，包含跨午夜的情况。 */
export function handoffTimes(handoff, model) {
  const cutoff = Number(model.sessionCutoffHour ?? 7) * 60;
  const deliver = (handoff.deliverHour ?? cutoff / 60) * 60 + (handoff.deliverMinute ?? 0);
  const defaultPrepare = (cutoff + 1440 - 20) % 1440;
  const prepare = (handoff.prepareHour ?? Math.floor(defaultPrepare / 60)) * 60
    + (handoff.prepareMinute ?? defaultPrepare % 60);
  return { cutoff, deliver, leadMinutes: (cutoff - prepare + 1440) % 1440 };
}
