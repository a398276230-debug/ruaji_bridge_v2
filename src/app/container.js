/**
 * app/container.js — 依赖装配
 *
 * 所有组件在这里构造并注入依赖。模块层不允许有可变全局状态——旧 Bridge 的
 * groupContextBuffer / userLocks / activeControllers / sendQueue 全是模块级
 * 全局变量，导致任何一段逻辑都可能改到任何一处状态，也没法单测。
 *
 * 构造顺序即依赖顺序，不做惰性解析：装配期就能发现循环依赖。
 */

import fs from 'node:fs';

import { createLogger } from '../core/logger.js';
import { EventBus } from '../core/event-bus.js';
import { CapabilityBus } from '../core/capability-bus.js';
import { PluginRegistry } from '../core/plugin-registry.js';
import { ContextAggregator } from '../core/context-aggregator.js';
import { IdempotencyStore } from '../core/idempotency-store.js';
import { HealthManager } from '../core/health-manager.js';

import { NapcatApi } from '../adapters/napcat/napcat-api.js';
import { NapcatWebSocketClient } from '../adapters/napcat/websocket-client.js';
import { MediaIngestor } from '../adapters/napcat/media-ingestor.js';
import { InboundNormalizer } from '../adapters/napcat/inbound-normalizer.js';
import { Sender } from '../adapters/napcat/sender.js';
import { InputStatus } from '../adapters/napcat/input-status.js';
import { createModelAdapter, ModelRouter } from '../adapters/model/model-router.js';
import { HermesSessionApi } from '../adapters/hermes/hermes-api.js';
import { ModelSessionStore } from '../storage/model-session-store.js';
import { HandoffStore } from '../storage/handoff-store.js';
import { InboundActivityStore } from '../storage/inbound-activity-store.js';
import { HandoffCoordinator } from '../orchestration/handoff-coordinator.js';
import { WakeCursorStore } from '../storage/wake-cursor-store.js';
import { OpenAiCompatibleAdapter } from '../adapters/model/openai-compatible.js';

import { AffectionStore } from '../storage/affection-store.js';
import { FavourClient } from '../storage/favour-client.js';
import { PortrayalStore } from '../storage/portrayal-store.js';
import { MemeStore } from '../storage/meme-store.js';
import { ShadowLearnStore } from '../storage/shadow-learn-store.js';
import { SessionStore } from '../storage/session-store.js';
import { DedupStore } from '../storage/dedup-store.js';
import { SendQueueStore } from '../storage/send-queue-store.js';
import { PiSessionStore } from '../storage/pi-session-store.js';
import { ProcessProbe } from '../adapters/pi/process-probe.js';

import { buildMiddlewarePipeline } from '../middleware/index.js';
import { DecisionFlow } from '../orchestration/decision-flow.js';
import { ContextFlow } from '../orchestration/context-flow.js';
import { PortrayalWorker } from '../orchestration/portrayal-worker.js';
import { MemeMatcher } from '../orchestration/meme-matcher.js';
import { ReplyFlow } from '../orchestration/reply-flow.js';
import { CommandFlow } from '../orchestration/command-flow.js';
import { InboundFlow } from '../orchestration/inbound-flow.js';
import { FastAckDispatcher } from '../orchestration/fast-ack.js';
import { WakeFlow } from '../orchestration/wake-flow.js';
import { SessionSendQueue } from '../orchestration/session-send-queue.js';
import { ReplyAnchorTracker } from '../orchestration/reply-anchor-tracker.js';
import { Mem0Ingestor } from '../orchestration/mem0-ingestor.js';
import { ShadowRecorder } from '../shadow/comparator.js';
import { TraceCollector } from '../web/trace-collector.js';
import { WebServer } from '../web/server.js';

/**
 * @param {object} config  loadConfig() 的产物
 * @param {object} [overrides] 测试注入点：{ fetchImpl, WebSocketImpl, modelAdapter, logger }
 */
export function createContainer(config, overrides = {}) {
  const logger = overrides.logger ?? createLogger(config, config.paths.rootDir);
  const fetchImpl = overrides.fetchImpl;

  try { fs.mkdirSync(config.paths.cacheDir, { recursive: true }); } catch { /* ignore */ }

  // ===== 核心总线 =====
  const idempotency = new IdempotencyStore();
  const eventBus = new EventBus({ logger, idempotency });
  const capabilityBus = new CapabilityBus({ logger });
  const pluginRegistry = new PluginRegistry({ eventBus, capabilityBus, logger, fetchImpl });
  const health = new HealthManager({ config, logger, pluginRegistry });

  // 运维面板的追踪采集器。构造总是发生（一个环形缓冲，成本可忽略），
  // 但只有 web.enabled 时才挂到总线上 —— 关掉面板就该是彻底零开销。
  const traceCollector = new TraceCollector({ maxTraces: config.web?.maxTraces ?? 200 });

  // ===== 存储 =====
  const affectionStore = new AffectionStore({
    file: config.paths.affectionFile,
    ownerId: config.identity.ownerId,
    robotId: config.identity.robotId,
    persistEnabled: config.reply.sideEffectsEnabled,
    logger,
  });
  /**
   * Favour Ultra 权威好感数据（走宿主通用页面 API）。
   * favourUltraEnabled=false 或未配置宿主地址时 enabled=false，
   * 消费者自动回落旧存储，宿主挂掉也不影响回复。
   */
  const favourClient = new FavourClient({
    baseUrl: config.favourUltraEnabled ? (config.unifiedHost?.baseUrl ?? '') : '',
    timeoutMs: config.context?.collectTimeoutMs ?? 5000,
    logger,
    fetchImpl,
  });
  const portrayalStore = new PortrayalStore({
    file: config.paths.portrayalFile,
    blacklistUsers: config.portrayal.blacklistUsers,
    msgInterval: config.portrayal.msgInterval,
    initialThreshold: config.portrayal.initialThreshold,
    cooldownMs: config.portrayal.cooldownHours * 60 * 60 * 1000,
    persistEnabled: config.reply.sideEffectsEnabled,
    logger,
  });
  const memeStore = new MemeStore({
    dataFile: config.paths.memeDataFile,
    memeRoot: config.paths.memeRoot,
    logger,
    config,
  });
  const shadowLearnStore = new ShadowLearnStore({
    file: config.paths.shadowLearnFile,
    persistEnabled: config.reply.sideEffectsEnabled,
    logger,
  });
  const sessionStore = new SessionStore({
    windowSize: config.decision.localWindowSize,
    rateLimitWindowMs: config.decision.rateLimit.windowMs,
  });
  const inboundActivityStore = new InboundActivityStore({
    cacheDir: config.paths.cacheDir,
    persistEnabled: config.reply.sideEffectsEnabled,
    cutoffHour: config.model.sessionCutoffHour,
    rotationsPerDay: config.model.sessionRotationsPerDay,
    logger,
  });
  const dedupStore = new DedupStore();
  const sendQueueStore = new SendQueueStore({
    cacheDir: config.paths.cacheDir,
    maxAgeMs: config.reply.maxSendAgeMs,
    logger,
  });
  const piSessionStore = overrides.piSessionStore ?? new PiSessionStore({
    sessionsRoot: config.pi?.sessionsRoot ?? 'F:/harness/.pi/sessions',
    cacheTtlMs: config.pi?.cacheTtlMs ?? 3000,
    activeWindowMs: config.pi?.activeWindowMs ?? 300000,
    logger,
  });
  const piProcessProbe = overrides.piProcessProbe ?? new ProcessProbe({
    cacheTtlMs: config.pi?.cacheTtlMs ?? 3000,
    logger,
  });
  /** 异步唤醒回推的游标/去重记录（必须持久化：重启后只补发没投递过的通知） */
  const wakeCursorStore = new WakeCursorStore({
    cacheDir: config.paths.cacheDir,
    retainDays: config.wakeDelivery?.retainDays,
    // 与好感度/画像这类"用户数据"不同，这是运行态游标：影子模式下也照写，
    // 否则同一份通知在重启后会再推一遍（live 模式切回非影子时就会真实复读）。
    persistEnabled: true,
    logger,
  });

  // ===== NapCat 适配 =====
  const napcatApi = new NapcatApi({
    httpUrl: config.napcat.httpUrl,
    accessToken: config.secrets.napcatAccessToken,
    requestTimeoutMs: config.napcat.requestTimeoutMs,
    sendTimeoutMs: config.napcat.sendTimeoutMs,
    logger,
    fetchImpl,
  });
  const mediaIngestor = new MediaIngestor({
    napcatApi,
    imagesDir: config.paths.receivedImagesDir,
    filesDir: config.paths.receivedFilesDir,
    logger,
    fetchImpl,
  });
  const inputStatus = new InputStatus({ napcatApi, config, logger });
  const normalizer = new InboundNormalizer({
    identity: config.identity,
    wake: config.wake,
    mediaIngestor,
    napcatApi,
    logger,
  });
  const websocket = new NapcatWebSocketClient({
    wsUrl: config.napcat.wsUrl,
    accessToken: config.secrets.napcatAccessToken,
    minBackoffMs: config.napcat.reconnect.minBackoffMs,
    maxBackoffMs: config.napcat.reconnect.maxBackoffMs,
    logger,
    WebSocketImpl: overrides.WebSocketImpl,
  });
  const sender = new Sender({
    napcatApi,
    store: sendQueueStore,
    eventBus,
    idempotency,
    health,
    config,
    logger,
  });

  // 会话级输出互斥（缺陷一）：主回复流与异步唤醒流争同一个 QQ 目标时严格串行，
  // 后到的等前一轮完全发完再开始，绝不把两套切句分段交错投递。
  const outputMutexConfig = config.reply?.outputMutex ?? {};
  const sessionSendQueue = outputMutexConfig.enabled === false
    ? null
    : new SessionSendQueue({
        sender,
        eventBus,
        logger,
        timeoutMs: outputMutexConfig.timeoutMs,
      });

  // ===== 模型 =====
  // 会话映射存储全进程唯一：主对话与画像 adapter 必须共用同一个实例。
  // 各建各的会导致两份内存快照整文件互相覆盖，重启后 /new 分支丢失。
  const modelSessionStore = overrides.modelSessionStore ?? new ModelSessionStore({
    cacheDir: config.paths.cacheDir,
    logger,
  });
  const modelAdapter = overrides.modelAdapter
    ?? createModelAdapter(config, { logger, fetchImpl, sessionStore: modelSessionStore });
  const modelRouter = new ModelRouter({ defaultAdapter: modelAdapter, logger });
  const hermesApi = overrides.hermesApi ?? new HermesSessionApi({
    baseUrl: config.model.baseUrl,
    apiKey: config.secrets.modelApiKey,
    timeoutMs: config.wakeDelivery?.requestTimeoutMs,
    logger,
    fetchImpl,
  });
  // 交接是上游会话写入；影子运行或关闭副作用时不启动。
  // 即使 handoff 当前关闭也保留实例，面板开启时才能无需重启补启巡检。
  const handoffCoordinator = config.mode !== 'shadow' && config.reply.sideEffectsEnabled !== false
    ? new HandoffCoordinator({
        config, logger, modelRouter, modelSessionStore, sessionStore, inboundActivityStore, hermesApi,
        // 真实入站只决定是否准备摘要，不能成为跨日后台回执的门禁。
        isWakeBusy: (id) => wakeFlow.hasPendingWake(id),
        store: new HandoffStore({ cacheDir: config.paths.cacheDir, sessionPrefix: config.model.sessionPrefix, logger }),
      })
    : null;

  // 画像分析可单独指一个更轻量的 endpoint；不填 baseUrl 就继续走主对话模型。
  // 走 ModelRouter 预留的 addRule，按 sessionKey 前缀分流（见 portrayal-worker 的请求构造）。
  if (config.portrayal.baseUrl) {
    const portrayalAdapter = overrides.portrayalAdapter ?? new OpenAiCompatibleAdapter({
      baseUrl: config.portrayal.baseUrl,
      model: config.portrayal.model || config.model.model,
      apiKey: config.secrets?.portrayalApiKey ?? '',
      sessionHeader: config.model.sessionHeader,
      sessionKeyHeader: config.model.sessionKeyHeader,
      sessionPrefix: config.model.sessionPrefix,
      sessionCutoffHour: config.model.sessionCutoffHour,
      sessionRotationsPerDay: config.model.sessionRotationsPerDay,
      sessionRotationEnabled: config.model.sessionRotationEnabled,
      sessionStore: modelSessionStore,
      timeoutMs: config.model.timeoutMs,
      maxRetries: config.model.maxRetries,
      logger,
      fetchImpl,
    });
    modelRouter.addRule((req) => (String(req.sessionKey ?? '').startsWith('portrayal_') ? portrayalAdapter : null));
    logger.info('画像分析已启用独立模型通道', {
      baseUrl: config.portrayal.baseUrl,
      model: config.portrayal.model || config.model.model,
    });
  }

  const portrayalWorker = new PortrayalWorker({
    portrayalStore,
    affectionStore,
    favourClient,
    modelRouter,
    config,
    rootDir: config.paths.rootDir,
    logger,
  });

  // 后置表情匹配：可单独指一个轻量 endpoint；matcherBaseUrl 留空则回落视觉打标端点。
  // 走 ModelRouter 的 addRule 按 sessionKey 前缀分流（见 meme-matcher 的请求构造）。
  // 只要有效端点非空就无条件注册：面板热切换 matcherEnabled 立即生效，无需重启。
  const memeMatcherBaseUrl = String(config.meme?.matcherBaseUrl || config.meme?.visionBaseUrl || '').trim();
  if (memeMatcherBaseUrl) {
    const memeMatcherAdapter = overrides.memeMatcherAdapter ?? new OpenAiCompatibleAdapter({
      baseUrl: memeMatcherBaseUrl,
      model: config.meme.matcherModel || config.meme.visionModel,
      apiKey: config.secrets?.memeMatcherApiKey ?? '',
      sessionHeader: config.model.sessionHeader,
      sessionKeyHeader: config.model.sessionKeyHeader,
      sessionPrefix: config.model.sessionPrefix,
      sessionCutoffHour: config.model.sessionCutoffHour,
      sessionRotationsPerDay: config.model.sessionRotationsPerDay,
      sessionRotationEnabled: config.model.sessionRotationEnabled,
      sessionStore: modelSessionStore,
      timeoutMs: config.meme.matcherTimeoutMs,
      // 语义重试（烂 JSON / 捏造 ID 的带反馈重试）由 MemeMatcher 自己管
      maxRetries: 0,
      logger,
      fetchImpl,
    });
    modelRouter.addRule((req) => (String(req.sessionKey ?? '').startsWith('memematch_') ? memeMatcherAdapter : null));
    logger.info('后置表情匹配已启用独立模型通道', {
      baseUrl: memeMatcherBaseUrl,
      model: config.meme.matcherModel || config.meme.visionModel,
    });
  }

  const memeMatcher = new MemeMatcher({
    models: modelRouter,
    memeStore,
    config,
    logger,
  });

  // ===== 编排 =====
  const contextAggregator = new ContextAggregator({
    capabilityBus,
    logger,
    totalCharacterBudget: config.context.totalCharacterBudget,
    perSourceCharacterBudget: config.context.perSourceCharacterBudget,
    collectTimeoutMs: config.context.collectTimeoutMs,
  });
  const contextFlow = new ContextFlow({
    aggregator: contextAggregator,
    sessionStore,
    affectionStore,
    favourClient,
    portrayalStore,
    portrayalWorker,
    shadowStore: shadowLearnStore,
    config,
    logger,
    traceCollector,
  });
  const pipeline = buildMiddlewarePipeline({
    config,
    logger,
    affectionStore,
    memeStore,
    idempotency,
    capabilityBus,
  });
  const fastAck = new FastAckDispatcher({ config, logger });
  const replyFlow = new ReplyFlow({
    modelRouter,
    pipeline,
    sender,
    eventBus,
    contextFlow,
    sessionStore,
    health,
    config,
    logger,
    fastAck,
    memeMatcher,
    traceCollector,
    sessionSendQueue,
    handoffCoordinator,
  });
  const decisionFlow = new DecisionFlow({
    fetchImpl,
    affectionStore,
    capabilityBus,
    sessionStore,
    normalizer,
    modelRouter,
    config,
    logger,
  });
  const commandFlow = new CommandFlow({
    modelRouter,
    hermesApi,
    affectionStore,
    portrayalStore,
    portrayalWorker,
    sessionStore,
    memeStore,
    piSessionStore,
    piProcessProbe,
    sender,
    sessionSendQueue,
    config,
    logger,
  });
  const shadowRecorder = new ShadowRecorder({
    shadowDir: config.paths.shadowDir,
    config,
    logger,
  });
  // 只构造，不 start()。容器的职责是接线；订阅事件总线属于生命周期动作，
  // 放在 lifecycle.start() 里，才有对应的 stop() 能把它关掉。
  const mem0Ingestor = new Mem0Ingestor({
    eventBus,
    config,
    logger,
    fetchImpl,
  });
  const inboundFlow = new InboundFlow({
    normalizer,
    dedupStore,
    sessionStore,
    inboundActivityStore,
    eventBus,
    decisionFlow,
    contextFlow,
    replyFlow,
    inputStatus,
    commandFlow,
    affectionStore,
    memeStore,
    mediaIngestor,
    health,
    shadowRecorder,
    traceCollector,
    config,
    logger,
  });

  // 异步完成通知的引用锚点：把"派发那条消息"的真实 message_id 记在 wakeCursorStore 里，
  // wake-flow 投递完成通知时引用它。常驻订阅 message.sent（与面板无关，无开关）。
  const replyAnchorTracker = new ReplyAnchorTracker({
    config,
    logger,
    cursorStore: wakeCursorStore,
  });
  replyAnchorTracker.attach(eventBus);

  const wakeFlow = new WakeFlow({
    config,
    logger,
    sender,
    pipeline,
    hermesApi,
    cursorStore: wakeCursorStore,
    anchorTracker: replyAnchorTracker,
    health,
    modelRouter,
    sessionStore,
    onRelayEnd: (key) => inboundFlow.resumePending(key),
    sessionSendQueue,
    handoffCoordinator,
  });

  const container = {
    config,
    logger,
    fetchImpl,
    // core
    eventBus,
    capabilityBus,
    pluginRegistry,
    contextAggregator,
    idempotency,
    health,
    traceCollector,
    // storage
    affectionStore,
    favourClient,
    portrayalStore,
    memeStore,
    shadowLearnStore,
    sessionStore,
    modelSessionStore,
    dedupStore,
    sendQueueStore,
    wakeCursorStore,
    piSessionStore,
    // adapters
    napcatApi,
    mediaIngestor,
    inputStatus,
    normalizer,
    websocket,
    sender,
    sessionSendQueue,
    modelAdapter,
    modelRouter,
    hermesApi,
    piProcessProbe,
    // orchestration
    pipeline,
    contextFlow,
    decisionFlow,
    replyFlow,
    commandFlow,
    portrayalWorker,
    memeMatcher,
    inboundFlow,
    fastAck,
    wakeFlow,
    handoffCoordinator,
    inboundActivityStore,
    replyAnchorTracker,
    mem0Ingestor,
    shadowRecorder,
  };

  // 面板依赖整个容器，所以必须最后装配。挂观察者也放在这里：
  // 关掉 web 时两条总线的 observer 保持 null，热路径上连一次判空都省了。
  if (config.web?.enabled !== false) {
    traceCollector.attach({ eventBus, capabilityBus, pipeline });
    container.webServer = new WebServer(container);
  } else {
    container.webServer = null;
  }

  return container;
}
