/**
 * middleware/index.js — Middleware 注册与管线装配
 *
 * 顺序完全由配置驱动（bridge.config.json 的 pipelines['response.transform']）。
 * 这里只负责把实例注册进 MiddlewarePipeline，并把配置里的顺序交给它校验。
 */

import { MiddlewarePipeline } from '../core/middleware-pipeline.js';
import { createAffectionMiddleware } from './affection.js';
import { createMemeMiddleware } from './meme.js';
import { createStripMarkdownMiddleware } from './strip-markdown.js';
import { createTypingDelayMiddleware } from './typing-delay.js';
import { createFavourTagsMiddleware } from './favour-tags.js';
import { createMediaExtractMiddleware } from './media-extract.js';
import { createResultDecorateMiddleware } from './result-decorate.js';

export const RESPONSE_TRANSFORM = 'response.transform';
/**
 * 唤醒回推专用管线：Hermes 后台任务完成通知（由 wake-flow 投递）。
 * 只要「脱 Markdown + 拟人节流」—— 好感度/评分/表情包/宿主修饰那几个中间件都挂在
 * 「用户这一轮说了什么」上，而唤醒通知没有 inbound 轮次，跑了会写脏数据。
 */
export const RESPONSE_NOTICE = 'response.notice';

/**
 * @param {object} deps
 * @param {object} deps.config
 * @param {import('../core/logger.js').Logger} deps.logger
 * @param {import('../storage/affection-store.js').AffectionStore} deps.affectionStore
 * @param {import('../storage/meme-store.js').MemeStore} deps.memeStore
 * @param {import('../core/idempotency-store.js').IdempotencyStore} deps.idempotency
 * @param {import('../core/capability-bus.js').CapabilityBus} [deps.capabilityBus]
 * @returns {MiddlewarePipeline}
 */
export function buildMiddlewarePipeline(deps) {
  const { config, logger, affectionStore, memeStore, idempotency, capabilityBus } = deps;

  const pipeline = new MiddlewarePipeline({ logger });

  pipeline
    .register('favour-tags', createFavourTagsMiddleware())
    .register('result-decorate', createResultDecorateMiddleware({ capabilityBus, logger }))
    .register(
      'affection',
      createAffectionMiddleware({
        store: affectionStore,
        identity: config.identity,
        idempotency,
        logger,
        config,
      }),
    )
    .register('meme', createMemeMiddleware({ store: memeStore, logger }))
    .register(
      'media-extract',
      createMediaExtractMiddleware({
        outputDir: config.paths.receivedImagesDir,
        config,
        logger,
      }),
    )
    .register('strip-markdown', createStripMarkdownMiddleware({ logger }))
    .register('typing-delay', createTypingDelayMiddleware({ config, logger }));

  const order = config.pipelines?.[RESPONSE_TRANSFORM] ?? [
    'favour-tags',
    'affection',
    'result-decorate',
    'media-extract',
    'meme',
    'strip-markdown',
    'typing-delay',
  ];
  pipeline.configure(RESPONSE_TRANSFORM, order);

  // 唤醒回推管线：剥离好感度/关系标签 + 脱 Markdown + 拟人节流。
  // 不跑 affection/meme/result-decorate，防无 inbound 轮次写脏好感度或错误调用宿主修饰。
  const noticeOrder = config.pipelines?.[RESPONSE_NOTICE] ?? [
    'favour-tags',
    'media-extract',
    'strip-markdown',
    'typing-delay',
  ];
  pipeline.configure(RESPONSE_NOTICE, noticeOrder);

  return pipeline;
}

/**
 * 构造一次管线执行的上下文。
 * @param {object} input
 */
export function createTransformContext(input) {
  return {
    correlationId: input.correlationId,
    sessionId: input.sessionId,
    inbound: input.inbound,
    /** 本段待处理的文本 */
    text: String(input.text ?? ''),
    /** 完整模型原文，好感度末尾锚定解析要用 */
    rawText: input.rawText ?? null,
    responseId: input.responseId ?? null,
    triggerType: input.triggerType ?? 'at',
    /** true = 这是完整回复的收尾轮，副作用只在这一轮执行 */
    isFinalPass: input.isFinalPass === true,
    signal: input.signal ?? null,
    /** 中间件产出的 CQ 码附件（表情包、图片） */
    attachments: [],
    /** 影子模式下被抑制的副作用记录 */
    suppressedSideEffects: [],
    cancelled: false,
  };
}
