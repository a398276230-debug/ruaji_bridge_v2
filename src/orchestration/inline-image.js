import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from '../core/config.js';

// 与 Hermes session_ingress_media.sniff_image_mime 一致，不信任文件名或下载响应头。
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const JPEG = Buffer.from('ffd8ff', 'hex');

export function sniffInlineImageMime(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (buffer.subarray(0, 8).equals(PNG)) return 'image/png';
  if (buffer.subarray(0, 3).equals(JPEG)) return 'image/jpeg';
  const header = buffer.toString('latin1', 0, 6);
  if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  if (header.startsWith('RIFF') && buffer.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export function inlineImageBudget(context = {}) {
  return {
    remainingCount: Math.min(context.inlineImageMaxCount ?? DEFAULTS.context.inlineImageMaxCount, 10),
    maxBytes: context.inlineImageMaxBytes ?? DEFAULTS.context.inlineImageMaxBytes,
    remainingBase64Bytes: context.inlineImageMaxTotalBase64Bytes ?? DEFAULTS.context.inlineImageMaxTotalBase64Bytes,
  };
}

// 只在调用方实际挂入 part 时扣预算，坏图不得占用后续图片的配额。
export function tryEncodeLocalImageDataUrl(image, budget) {
  const file = image?.localPath;
  if (image?.deferred || typeof file !== 'string' || !file.trim()) return { ok: false, reason: 'no_local_file' };
  if (budget.remainingCount <= 0) return { ok: false, reason: 'count_limit' };
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || !stat.size) return { ok: false, reason: 'empty_or_not_file' };
    if (stat.size > budget.maxBytes) return { ok: false, reason: 'image_limit' };
    if (4 * Math.ceil(stat.size / 3) > budget.remainingBase64Bytes) return { ok: false, reason: 'total_limit' };
    const bytes = fs.readFileSync(file);
    if (bytes.length !== stat.size) return { ok: false, reason: 'file_changed' };
    const mime = sniffInlineImageMime(bytes);
    if (!mime) return { ok: false, reason: 'unsupported_image' };
    const base64 = bytes.toString('base64');
    if (base64.length > budget.remainingBase64Bytes) return { ok: false, reason: 'total_limit' };
    return { ok: true, dataUrl: `data:${mime};base64,${base64}`, base64Bytes: base64.length };
  } catch {
    return { ok: false, reason: 'read_failed' };
  }
}

export function isRemoteImageUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\/[^/\s]/i.test(url) || /[\s\\]/.test(url)) return false;
  try { return Boolean(new URL(url).hostname); } catch { return false; }
}

// 全局只有一个活配置，单槽缓存避免切换路径后长期保留历史正文。
let promptCache;
let warnedFile;

export function readInlineImagePrompt(file, rootDir, logger) {
  if (typeof file !== 'string' || !file.trim()) return '';
  const filename = path.resolve(rootDir ?? '.', file);
  try {
    const stat = fs.statSync(filename);
    if (!stat.isFile() || !stat.size || stat.size >= 10_000_000) throw new Error('invalid_file');
    if (promptCache?.filename === filename && promptCache.mtimeMs === stat.mtimeMs && promptCache.size === stat.size) {
      return promptCache.text;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(filename))
      .replaceAll('\0', '').replace(/[\r\n]+$/, '');
    if (!text.trim()) throw new Error('empty_text');
    promptCache = { filename, mtimeMs: stat.mtimeMs, size: stat.size, text };
    warnedFile = undefined;
    return text;
  } catch {
    promptCache = undefined;
    if (warnedFile !== filename) {
      warnedFile = filename;
      logger?.warn?.('图片轮前置文本不可用，已跳过；请检查 context.inlineImagePromptFile');
    }
    return '';
  }
}
