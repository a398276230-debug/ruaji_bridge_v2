/**
 * web/public/shim-admin.js — AstrBot 垫片中心四页签管理台（原生 ESM，无构建）
 *
 * 严格遵循以下边界与规范：
 *   1. 只请求同源 `/api/shim/*`（由 Bridge 反代至垫片 `/api/v2/admin/*`）。
 *   2. 严格零彩色 Emoji，全部图标引用 index.html 的 `<svg class="icon-sprite">` 单色线性符号。
 *   3. 永不回显任何 API Key 明文；凭据输入使用密码掩码并推荐通过 `apiKeyEnv` 绑定环境变量。
 *   4. 所有 DOM 文本均经过转义或 textContent 写入，适配 1280x800 与 390x844 双视口零横向溢出。
 */

import { renderAstrBotSchemaForm } from './schema-form.js';

const CAPABILITY_META = [
  { key: 'chat_completion', short: 'chat', label: 'Chat 对话', routeKey: 'defaultChatProviderId' },
  { key: 'embedding', short: 'embedding', label: 'Embedding 向量', routeKey: 'defaultEmbeddingProviderId' },
  { key: 'rerank', short: 'rerank', label: 'Rerank 重排', routeKey: 'defaultRerankProviderId' },
  { key: 'speech_to_text', short: 'stt', label: 'STT 语音识别', routeKey: 'defaultSttProviderId' },
  { key: 'text_to_speech', short: 'tts', label: 'TTS 语音合成', routeKey: 'defaultTtsProviderId' },
];

const CAPABILITY_BY_KEY = Object.fromEntries(CAPABILITY_META.map((c) => [c.key, c]));

const STATE_LABELS = {
  active: { text: 'ACTIVE', cls: 'ok' },
  disabled: { text: 'DISABLED', cls: 'disabled' },
  initializing: { text: 'INITIALIZING', cls: 'auto' },
  error: { text: 'ERROR', cls: 'error' },
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function icon(id, cls = 'shim-icon') {
  return `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;
}

function splitList(raw) {
  return String(raw ?? '')
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitLines(raw) {
  return String(raw ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function fmtMs(ms) {
  if (ms == null || Number.isNaN(Number(ms))) return '—';
  const n = Number(ms);
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const m = Math.floor(n / 60000);
  if (m < 60) return `${m}m${Math.floor((n % 60000) / 1000)}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

function fmtBytes(n) {
  if (n == null || Number.isNaN(Number(n))) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i ? 1 : 0)} ${units[i]}`;
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return String(ts);
  return `${d.toLocaleTimeString('zh-CN', { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function cloneJson(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

async function shimApi(subPath, options = {}) {
  const path = subPath.startsWith('/api/shim/') ? subPath : `/api/shim/${subPath.replace(/^\/+/, '')}`;
  const init = {
    method: options.method || 'GET',
    headers: { Accept: 'application/json', ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  };
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP_${res.status}`, message: `HTTP ${res.status}` }));
  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.message || data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.error || `HTTP_${res.status}`;
    throw err;
  }
  return data;
}

function openDialog(el) {
  if (!el) return;
  if (typeof el.showModal === 'function') {
    if (!el.open) el.showModal();
  } else {
    el.setAttribute('open', '');
  }
}

function closeDialog(el) {
  if (!el) return;
  if (typeof el.close === 'function' && el.open) el.close();
  else el.removeAttribute('open');
}

/**
 * 创建并挂载 AstrBot 垫片中心控制器。
 * @param {object} deps
 * @param {(msg: string, isError?: boolean) => void} deps.toast
 * @param {(url: string, title?: string) => void} deps.onOpenPluginPortal
 */
export function createShimAdmin({ toast, onOpenPluginPortal }) {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  const st = {
    activeTab: 'global',
    overview: null,
    globalConfig: null,
    providersData: null,
    providerCategory: 'all',
    probeResults: new Map(),
    plugins: [],
    pluginQuery: '',
    pluginStateFilter: 'all',
    selectedSchemaPluginId: '',
    tabSchemaForm: null,
    tabSchemaAutoReload: true,
    drawerPluginId: '',
    drawerSchemaForm: null,
    drawerAutoReload: true,
    introspect: null,
    introspectTab: 'handlers',
    introspectQuery: '',
    rules: null,
    rulesDraft: null,
    traces: [],
    traceKindFilter: 'all',
    traceLimit: 50,
    selectedTraceIndex: null,
    editingProviderId: null,
    bound: false,
    shimError: null,
  };

  // ========================================================== 顶部页签与总调度

  function setSubTab(tab) {
    st.activeTab = tab;
    $$('.shim-subtab').forEach((btn) => {
      const active = btn.dataset.shimTab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $$('.shim-panel').forEach((panel) => {
      const active = panel.id === `shim-tab-${tab}`;
      panel.classList.toggle('active', active);
      panel.hidden = !active;
    });
    renderActiveTab().catch((err) => toast(`加载垫片页签失败：${err.message}`, true));
  }

  function showConnectionBanner(err) {
    const banner = $('#shim-conn-banner');
    if (!banner) return;
    if (!err) {
      banner.hidden = true;
      banner.replaceChildren();
      return;
    }
    banner.hidden = false;
    banner.innerHTML = `
      <div class="shim-banner-icon">${icon('i-alert')}</div>
      <div class="shim-banner-body">
        <strong>AstrBot Shim v2 管理面未连接</strong>
        <p>${esc(err.message)}（请确认 <code>astrbot_shim_v2</code> 已启动并在「客制化设置 → 统一宿主地址」指向其监听端口）。</p>
      </div>
      <button class="btn sm ghost" type="button" id="shim-retry-btn">${icon('i-refresh')}重试连接</button>
    `;
    const retry = $('#shim-retry-btn');
    if (retry) retry.onclick = () => refresh();
  }

  async function refresh() {
    bindOnce();
    await renderActiveTab();
  }

  async function renderActiveTab() {
    if (st.activeTab === 'global') {
      await renderGlobalTab();
    } else if (st.activeTab === 'plugins') {
      await renderPluginsTab();
    } else if (st.activeTab === 'schema') {
      await renderSchemaTab();
    } else if (st.activeTab === 'behavior') {
      await renderBehaviorTab();
    }
  }

  // ========================================================== Tab 1: 全局总设置与模型池

  async function renderGlobalTab() {
    try {
      const [overview, cfgRes, provRes] = await Promise.all([
        shimApi('overview'),
        shimApi('global-config'),
        shimApi('providers'),
      ]);
      st.shimError = null;
      st.overview = overview;
      st.globalConfig = cfgRes.config;
      st.providersData = provRes;
      showConnectionBanner(null);
    } catch (err) {
      st.shimError = err;
      showConnectionBanner(err);
      renderSummaryBarEmpty();
      return;
    }

    renderSummaryBar();
    fillGlobalConfigForm(st.globalConfig);
    renderProviderPool();
    renderStorageSummary();
  }

  function renderSummaryBarEmpty() {
    const bar = $('#shim-summary-bar');
    if (bar) {
      bar.innerHTML = `<div class="shim-summary-empty">等待连接 AstrBot Shim v2 管理接口…</div>`;
    }
  }

  function renderSummaryBar() {
    const bar = $('#shim-summary-bar');
    const headerStatus = $('#shim-header-status');
    const ov = st.overview;
    if (!bar || !ov) return;

    const shim = ov.shim || {};
    const counts = ov.counts || {};
    const statusCls = shim.status === 'healthy' ? 'healthy' : shim.status === 'degraded' ? 'degraded' : 'info';

    if (headerStatus) {
      headerStatus.innerHTML = `
        <span class="dot ${statusCls}"></span>
        <span class="mono">${esc(shim.name || 'AstrBot Shim v2')}</span>
        <span class="tag ${statusCls}">${esc(shim.status || 'unknown')}</span>
        <span class="pill ghost">AstrBot v${esc(shim.astrbotCompatVersion || '—')}</span>
      `;
    }

    bar.innerHTML = `
      <div class="shim-kpi">
        <span class="shim-kpi-label">${icon('i-cpu')}垫片版本</span>
        <strong class="shim-kpi-val mono">v${esc(shim.astrbotCompatVersion || '—')}</strong>
        <span class="shim-kpi-sub mono">:${esc(shim.port ?? '—')} · PID ${esc(shim.pid ?? '—')}</span>
      </div>
      <div class="shim-kpi">
        <span class="shim-kpi-label">${icon('i-shield')}影子模式</span>
        <div class="shim-kpi-switch">
          <label class="switch" title="影子模式下阻断插件主动发信，仅记录审计轨迹">
            <input type="checkbox" id="shim-shadow-toggle" ${shim.shadowMode ? 'checked' : ''}>
            <span class="switch-track" aria-hidden="true"></span>
            <span class="tag ${shim.shadowMode ? 'auto' : 'ok'}">${shim.shadowMode ? 'SHADOW' : 'LIVE'}</span>
          </label>
        </div>
        <span class="shim-kpi-sub">${shim.shadowMode ? '仅审计不外发' : '允许真实动作'}</span>
      </div>
      <div class="shim-kpi">
        <span class="shim-kpi-label">${icon('i-activity')}运行时长</span>
        <strong class="shim-kpi-val mono">${esc(fmtMs(shim.uptimeMs))}</strong>
        <span class="shim-kpi-sub">状态: ${esc(shim.status || '—')}</span>
      </div>
      <div class="shim-kpi">
        <span class="shim-kpi-label">${icon('i-plug')}已激活插件</span>
        <strong class="shim-kpi-val mono">${counts.pluginsActive ?? 0}<span class="shim-kpi-dim"> / ${counts.pluginsDiscovered ?? 0}</span></strong>
        <span class="shim-kpi-sub">${counts.pluginsError ? `异常 ${counts.pluginsError} 个` : '全部正常'}</span>
      </div>
      <div class="shim-kpi">
        <span class="shim-kpi-label">${icon('i-layers')}导出 MCP 工具</span>
        <strong class="shim-kpi-val mono">${counts.toolsExported ?? 0}</strong>
        <span class="shim-kpi-sub">指令 ${counts.commandsExported ?? 0} · Handler ${counts.handlersRegistered ?? 0}</span>
      </div>
    `;

    const shadowToggle = $('#shim-shadow-toggle');
    if (shadowToggle) {
      shadowToggle.onchange = async () => {
        const nextVal = shadowToggle.checked;
        shadowToggle.disabled = true;
        try {
          await shimApi('global-config', {
            method: 'PUT',
            body: { config: { host: { shadowMode: nextVal } } },
          });
          toast(`影子模式已${nextVal ? '开启' : '关闭'}`);
          await renderGlobalTab();
        } catch (err) {
          shadowToggle.checked = !nextVal;
          toast(`切换影子模式失败：${err.message}`, true);
        } finally {
          shadowToggle.disabled = false;
        }
      };
    }
  }

  function fillGlobalConfigForm(cfg) {
    if (!cfg) return;
    const host = cfg.host || {};
    const id = cfg.identity || {};
    const persona = cfg.persona || {};
    const net = cfg.network || {};
    const cb = cfg.bridgeCallback || {};

    const setVal = (sel, v) => { const el = $(sel); if (el) el.value = v ?? ''; };
    const setChk = (sel, v) => { const el = $(sel); if (el) el.checked = Boolean(v); };

    setVal('#sg-host-name', host.name || '');
    const portPill = $('#sg-host-port-pill');
    if (portPill) portPill.textContent = `:${host.port ?? '—'}（启动参数控制）`;
    setVal('#sg-enrich-timeout', host.enrichTimeoutMs ?? 5000);
    setVal('#sg-event-timeout', host.eventTimeoutMs ?? 20000);
    setVal('#sg-decision-timeout', host.decisionTimeoutMs ?? 15000);

    setVal('#sg-platform-id', id.platformId || 'aiocqhttp');
    setVal('#sg-bot-name', id.botName || '');
    setVal('#sg-robot-id', id.robotId || '');
    setVal('#sg-owner-id', id.ownerId || '');
    setVal('#sg-admin-ids', (id.adminIds || []).join(', '));
    setVal('#sg-wake-prefixes', (id.wakePrefixes || []).join(', '));
    setVal('#sg-command-prefixes', (id.commandPrefixes || ['/']).join(', '));
    setVal('#sg-access-token-env', id.accessTokenEnv || '');

    setVal('#sg-persona-id', persona.defaultPersonaId || 'default');
    setChk('#sg-sync-soul', persona.syncWithSoulMd === true);
    setVal('#sg-soul-path', persona.soulMdPath || '');
    setVal('#sg-fallback-prompt', persona.fallbackSystemPrompt || '');

    setChk('#sg-loopback-direct', net.loopbackDirect !== false);
    setVal('#sg-external-proxy', net.externalProxyUrl || '');
    setVal('#sg-no-proxy-hosts', (net.noProxyHosts || []).join(', '));
    setVal('#sg-max-conn', net.maxConnections ?? 32);
    setVal('#sg-max-keepalive', net.maxKeepaliveConnections ?? 16);
    setVal('#sg-net-timeout', net.timeoutS ?? 30);

    setVal('#sg-outbound-url', cb.outboundUrl || '');
    setChk('#sg-proactive-enabled', cb.proactiveEnabled === true);
    setVal('#sg-callback-token-env', cb.tokenEnv || '');
    setVal('#sg-plugin-dirs', (cfg.pluginDirs || []).join('\n'));
  }

  async function saveGlobalConfig(e) {
    if (e) e.preventDefault();
    const btn = $('#sg-save-btn');
    if (btn) btn.disabled = true;

    try {
      const enrichTimeoutMs = Number($('#sg-enrich-timeout').value);
      const eventTimeoutMs = Number($('#sg-event-timeout').value);
      const decisionTimeoutMs = Number($('#sg-decision-timeout').value);
      const maxConnections = Number($('#sg-max-conn').value);
      const maxKeepaliveConnections = Number($('#sg-max-keepalive').value);
      const timeoutS = Number($('#sg-net-timeout').value);

      if (!Number.isInteger(enrichTimeoutMs) || enrichTimeoutMs <= 0) throw new Error('enrichTimeoutMs 须为正整数');
      if (!Number.isInteger(eventTimeoutMs) || eventTimeoutMs <= 0) throw new Error('eventTimeoutMs 须为正整数');
      if (!Number.isInteger(decisionTimeoutMs) || decisionTimeoutMs <= 0) throw new Error('decisionTimeoutMs 须为正整数');
      if (!Number.isInteger(maxConnections) || maxConnections <= 0) throw new Error('maxConnections 须为正整数');
      if (!Number.isInteger(maxKeepaliveConnections) || maxKeepaliveConnections < 0) throw new Error('maxKeepaliveConnections 须为非负整数');
      if (!Number.isFinite(timeoutS) || timeoutS <= 0) throw new Error('网络超时须为正数');

      const commandPrefixes = splitList($('#sg-command-prefixes').value);
      const externalProxyUrl = $('#sg-external-proxy').value.trim();
      const soulMdPath = $('#sg-soul-path').value.trim();
      const accessTokenEnv = $('#sg-access-token-env').value.trim();
      const callbackTokenEnv = $('#sg-callback-token-env').value.trim();

      const payload = {
        config: {
          host: {
            name: $('#sg-host-name').value.trim() || 'AstrBot Shim v2',
            enrichTimeoutMs,
            eventTimeoutMs,
            decisionTimeoutMs,
          },
          identity: {
            platformId: $('#sg-platform-id').value.trim() || 'aiocqhttp',
            botName: $('#sg-bot-name').value.trim(),
            robotId: $('#sg-robot-id').value.trim(),
            ownerId: $('#sg-owner-id').value.trim(),
            adminIds: splitList($('#sg-admin-ids').value),
            wakePrefixes: splitList($('#sg-wake-prefixes').value),
            commandPrefixes: commandPrefixes.length ? commandPrefixes : ['/'],
            ...(accessTokenEnv ? { accessTokenEnv } : {}),
          },
          persona: {
            defaultPersonaId: $('#sg-persona-id').value.trim() || 'default',
            syncWithSoulMd: $('#sg-sync-soul').checked,
            soulMdPath: soulMdPath || null,
            fallbackSystemPrompt: $('#sg-fallback-prompt').value,
          },
          network: {
            trustEnv: false,
            loopbackDirect: $('#sg-loopback-direct').checked,
            externalProxyUrl: externalProxyUrl || null,
            noProxyHosts: splitList($('#sg-no-proxy-hosts').value),
            maxConnections,
            maxKeepaliveConnections,
            timeoutS,
          },
          bridgeCallback: {
            outboundUrl: $('#sg-outbound-url').value.trim(),
            proactiveEnabled: $('#sg-proactive-enabled').checked,
            ...(callbackTokenEnv ? { tokenEnv: callbackTokenEnv } : {}),
          },
          pluginDirs: splitLines($('#sg-plugin-dirs').value),
        },
      };

      const res = await shimApi('global-config', { method: 'PUT', body: payload });
      st.globalConfig = res.config;
      toast('AstrBot 全局核心设置已保存并热生效');
      await renderGlobalTab();
    } catch (err) {
      toast(`保存全局设置失败：${err.message}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderProviderPool() {
    const data = st.providersData;
    const listEl = $('#shim-provider-list');
    const modePill = $('#shim-provider-mode-pill');
    const routingEl = $('#shim-routing-strip');
    if (!data || !listEl) return;

    const mode = data.mode || 'offline';
    const routing = data.routing || {};
    const providers = data.providers || [];

    if (modePill) {
      modePill.className = `tag ${mode === 'online' ? 'ok' : 'auto'}`;
      modePill.textContent = mode === 'online' ? 'ONLINE' : 'OFFLINE';
    }

    if (routingEl) {
      routingEl.innerHTML = CAPABILITY_META.slice(0, 3).map((cap) => {
        const current = routing[cap.routeKey] || '未绑定';
        return `<div class="shim-route-chip"><span class="shim-route-cap">${esc(cap.label)}</span><code class="shim-route-val">${esc(current)}</code></div>`;
      }).join('');
    }

    // 过滤分类按钮高亮
    $$('.shim-cap-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.cap === st.providerCategory);
    });

    const filtered = providers.filter((p) => {
      if (st.providerCategory === 'all') return true;
      if (st.providerCategory === 'audio') {
        return p.capability === 'speech_to_text' || p.capability === 'text_to_speech';
      }
      return p.capability === st.providerCategory;
    });

    if (!filtered.length) {
      listEl.innerHTML = '<p class="empty">当前分类下暂无 Provider 通道，可点击右上角「新增通道」。</p>';
      return;
    }

    // 按能力分组展示
    const groups = new Map();
    for (const p of filtered) {
      const cap = p.capability || 'chat_completion';
      if (!groups.has(cap)) groups.set(cap, []);
      groups.get(cap).push(p);
    }

    listEl.innerHTML = [...groups.entries()].map(([capKey, items]) => {
      const meta = CAPABILITY_BY_KEY[capKey] || { label: capKey, routeKey: 'defaultChatProviderId' };
      const defaultRouteTarget = String(routing[meta.routeKey] || '').split(':')[0];

      return `
        <div class="shim-cap-group">
          <div class="shim-cap-group-head">
            <h4>${esc(meta.label)}</h4>
            <span class="sf-count-pill">${items.length} 个通道</span>
          </div>
          <div class="shim-provider-cards">
            ${items.map((p) => renderProviderCard(p, meta, defaultRouteTarget === p.id)).join('')}
          </div>
        </div>
      `;
    }).join('');

    bindProviderCardActions();
  }

  function renderProviderCard(p, capMeta, isDefault) {
    const probe = st.probeResults.get(p.id);
    const models = Array.isArray(p.availableModels) ? p.availableModels : [];
    const proxyLabel = p.useProxy === true ? '走代理' : p.useProxy === false ? '直连' : '自动路由';
    const keyState = p.hasKey
      ? `<span class="tag ok">${icon('i-key', 'shim-icon-xs')}已注入 (${esc(p.apiKeyEnv || 'ENV')})</span>`
      : p.apiKeyEnv
        ? `<span class="tag auto">${icon('i-key', 'shim-icon-xs')}待设 env: ${esc(p.apiKeyEnv)}</span>`
        : `<span class="tag disabled">未绑定 apiKeyEnv</span>`;

    const modelOptionsHtml = models.length
      ? `
        <div class="shim-model-picker">
          <label class="shim-model-picker-label">已拉取模型候选 (${models.length})</label>
          <div class="shim-model-picker-row">
            <select class="shim-quick-model-select" data-pid="${esc(p.id)}">
              ${models.map((m) => `<option value="${esc(m)}" ${m === p.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}
            </select>
            <button class="btn mini ghost shim-apply-model-btn" type="button" data-pid="${esc(p.id)}">应用模型</button>
          </div>
        </div>`
      : '';

    const probeBanner = probe
      ? `<div class="shim-probe-status ${probe.ok ? 'ok' : 'err'}">${
        probe.ok
          ? `${icon('i-check', 'shim-icon-xs')}探活正常 · ${esc(fmtMs(probe.elapsedMs))} · 发现 ${probe.modelsCount} 个模型`
          : `${icon('i-alert', 'shim-icon-xs')}探活失败：${esc(probe.error)}`
      }</div>`
      : '';

    return `
      <article class="shim-provider-card ${isDefault ? 'is-default' : ''} ${p.enabled ? '' : 'is-disabled'}">
        <div class="shim-pc-head">
          <div class="shim-pc-title-wrap">
            <div class="shim-pc-title-row">
              <strong>${esc(p.displayName || p.id)}</strong>
              <code class="sf-key-code">${esc(p.id)}</code>
              ${isDefault ? '<span class="tag ok">当前默认</span>' : ''}
              ${p.enabled ? '' : '<span class="tag disabled">已禁用</span>'}
            </div>
            <div class="shim-pc-url mono">${esc(p.baseUrl || '(离线占位，无 Base URL)')}</div>
          </div>
        </div>

        <div class="shim-pc-meta">
          <span class="shim-meta-chip">模型 <code>${esc(p.model || '—')}</code></span>
          ${p.embeddingDim ? `<span class="shim-meta-chip">维度 <code>${esc(p.embeddingDim)}</code></span>` : ''}
          <span class="shim-meta-chip">${icon('i-globe', 'shim-icon-xs')}${esc(proxyLabel)}</span>
          ${keyState}
        </div>

        <div class="shim-pc-stats mono">
          调用 ${p.stats?.calls ?? 0} · 失败 ${p.stats?.failures ?? 0} · 均耗 ${fmtMs(p.stats?.avgLatencyMs)}
        </div>

        ${probeBanner}
        ${modelOptionsHtml}

        <div class="shim-pc-actions">
          <button class="btn mini ${isDefault ? 'ghost' : 'primary'} shim-btn-set-default" type="button"
            data-pid="${esc(p.id)}" data-route-key="${esc(capMeta.routeKey)}" ${isDefault || !p.enabled ? 'disabled' : ''}>
            ${icon('i-check', 'shim-icon-xs')}${isDefault ? '已是默认' : '设为默认'}
          </button>
          <button class="btn mini ghost shim-btn-probe" type="button" data-pid="${esc(p.id)}">
            ${icon('i-zap', 'shim-icon-xs')}探活
          </button>
          <button class="btn mini ghost shim-btn-models" type="button" data-pid="${esc(p.id)}">
            ${icon('i-refresh', 'shim-icon-xs')}拉取 /models
          </button>
          <button class="btn mini ghost shim-btn-edit" type="button" data-pid="${esc(p.id)}">
            ${icon('i-edit', 'shim-icon-xs')}编辑
          </button>
          <button class="btn mini ghost danger shim-btn-del" type="button" data-pid="${esc(p.id)}" ${isDefault ? 'title="请先切换默认路由后再删除"' : ''}>
            ${icon('i-trash', 'shim-icon-xs')}删除
          </button>
        </div>
      </article>
    `;
  }

  function bindProviderCardActions() {
    $$('.shim-btn-set-default').forEach((btn) => {
      btn.onclick = async () => {
        const pid = btn.dataset.pid;
        const routeKey = btn.dataset.routeKey;
        btn.disabled = true;
        try {
          const res = await shimApi('providers/routing', {
            method: 'PUT',
            body: { routing: { [routeKey]: pid } },
          });
          st.providersData = res;
          toast(`已将 ${pid} 设为默认通道`);
          await renderGlobalTab();
        } catch (err) {
          toast(`切换默认路由失败：${err.message}`, true);
          btn.disabled = false;
        }
      };
    });

    $$('.shim-btn-probe').forEach((btn) => {
      btn.onclick = async () => {
        const pid = btn.dataset.pid;
        btn.disabled = true;
        try {
          const res = await shimApi(`providers/${encodeURIComponent(pid)}/probe`, { method: 'POST' });
          st.probeResults.set(pid, {
            ok: true,
            elapsedMs: res.elapsedMs,
            modelsCount: (res.models || []).length,
          });
          toast(`通道 ${pid} 探活成功 (${fmtMs(res.elapsedMs)})，返回 ${(res.models || []).length} 个模型`);
          st.providersData = await shimApi('providers');
          renderProviderPool();
        } catch (err) {
          st.probeResults.set(pid, { ok: false, error: err.message });
          toast(`通道 ${pid} 探活失败：${err.message}`, true);
          renderProviderPool();
        }
      };
    });

    $$('.shim-btn-models').forEach((btn) => {
      btn.onclick = async () => {
        const pid = btn.dataset.pid;
        btn.disabled = true;
        try {
          const res = await shimApi(`providers/${encodeURIComponent(pid)}/models`);
          const models = res.models || [];
          st.probeResults.set(pid, { ok: true, elapsedMs: res.elapsedMs, modelsCount: models.length });
          st.providersData = await shimApi('providers');
          toast(`已从 ${pid} 拉取 ${models.length} 个可用模型`);
          renderProviderPool();
        } catch (err) {
          st.probeResults.set(pid, { ok: false, error: err.message });
          toast(`拉取模型列表失败：${err.message}`, true);
          renderProviderPool();
        }
      };
    });

    $$('.shim-apply-model-btn').forEach((btn) => {
      btn.onclick = async () => {
        const pid = btn.dataset.pid;
        const sel = $(`.shim-quick-model-select[data-pid="${CSS.escape(pid)}"]`);
        const model = sel?.value?.trim();
        if (!model) return;
        btn.disabled = true;
        try {
          const res = await shimApi(`providers/${encodeURIComponent(pid)}`, {
            method: 'PUT',
            body: { model },
          });
          st.providersData = res;
          toast(res.warning || `通道 ${pid} 模型已切换为 ${model}`, Boolean(res.warning));
          await renderGlobalTab();
        } catch (err) {
          toast(`更新模型失败：${err.message}`, true);
          btn.disabled = false;
        }
      };
    });

    $$('.shim-btn-edit').forEach((btn) => {
      btn.onclick = () => {
        const provider = (st.providersData?.providers || []).find((x) => x.id === btn.dataset.pid);
        if (provider) openProviderModal(provider);
      };
    });

    $$('.shim-btn-del').forEach((btn) => {
      btn.onclick = async () => {
        const pid = btn.dataset.pid;
        if (!confirm(`确定删除 Provider 通道「${pid}」吗？若它是默认路由需先切换默认后再删。`)) return;
        try {
          const res = await shimApi(`providers/${encodeURIComponent(pid)}`, { method: 'DELETE' });
          st.providersData = res;
          st.probeResults.delete(pid);
          toast(`通道 ${pid} 已删除`);
          await renderGlobalTab();
        } catch (err) {
          toast(`删除失败：${err.message}`, true);
        }
      };
    });
  }

  function renderStorageSummary() {
    const tbody = $('#shim-storage-table tbody');
    if (!tbody) return;
    const rows = st.overview?.storage || [];
    tbody.innerHTML = rows.length
      ? rows.map((s) => `
          <tr>
            <td class="mono">${esc(s.pluginId)}</td>
            <td class="num"><strong>${esc(s.sizeReadable || fmtBytes(s.sizeBytes))}</strong> <span class="hint">(${Number(s.sizeBytes || 0).toLocaleString()} B)</span></td>
          </tr>
        `).join('')
      : '<tr><td colspan="2" class="empty">暂无插件数据目录</td></tr>';
  }

  // ---------- Provider 新增/编辑弹窗 ----------

  function syncProviderModalFields() {
    const cap = $('#sp-capability').value;
    const embWrap = $('#sp-emb-dim-wrap');
    const voiceWrap = $('#sp-voice-wrap');
    if (embWrap) embWrap.hidden = cap !== 'embedding';
    if (voiceWrap) voiceWrap.hidden = cap !== 'text_to_speech';
  }

  function openProviderModal(provider = null) {
    st.editingProviderId = provider ? provider.id : null;
    const isEdit = Boolean(provider);
    $('#sp-dialog-title').textContent = isEdit ? `编辑 Provider 通道 · ${provider.id}` : '新增 Provider 通道';
    $('#sp-error').hidden = true;
    $('#sp-error').textContent = '';

    const idEl = $('#sp-id');
    idEl.value = provider?.id || '';
    idEl.readOnly = isEdit;
    idEl.disabled = isEdit;

    $('#sp-display-name').value = provider?.displayName || '';
    $('#sp-capability').value = provider?.capability || 'chat_completion';
    $('#sp-enabled').checked = provider ? provider.enabled !== false : true;
    $('#sp-adapter-type').value = provider?.adapterType || '';
    $('#sp-base-url').value = provider?.baseUrl || '';
    $('#sp-model').value = provider?.model || '';
    $('#sp-emb-dim').value = provider?.embeddingDim ?? (provider?.capability === 'embedding' ? 1024 : '');
    $('#sp-voice').value = provider?.voice || 'alloy';
    $('#sp-aliases').value = (provider?.aliases || []).join(', ');
    $('#sp-use-proxy').value = provider?.useProxy === true ? 'true' : provider?.useProxy === false ? 'false' : 'auto';
    $('#sp-timeout-s').value = provider?.timeoutS ?? '';
    $('#sp-max-retries').value = provider?.maxRetries ?? 0;

    // 凭据字段：优先 apiKeyEnv；密码框始终留空绝不回显明文
    $('#sp-api-key-env').value = provider?.apiKeyEnv || '';
    const keyInput = $('#sp-api-key');
    keyInput.value = '';
    keyInput.placeholder = provider?.hasKey
      ? `已通过环境变量 ${provider.apiKeyEnv || ''} 注入（不回显明文）`
      : '仅作安全掩码占位；请优先填写上方 apiKeyEnv';
    const keyStatus = $('#sp-key-status');
    if (keyStatus) {
      keyStatus.textContent = provider?.hasKey
        ? `当前密钥状态：已通过环境变量 ${provider.apiKeyEnv} 生效（不回显明文）`
        : '推荐填写环境变量名 apiKeyEnv（如 LLM_API_KEY），配置文件永不保存明文密钥';
    }

    const dl = $('#sp-models-datalist');
    if (dl) {
      dl.innerHTML = (provider?.availableModels || []).map((m) => `<option value="${esc(m)}"></option>`).join('');
    }
    const fetchModelsBtn = $('#sp-fetch-models-btn');
    if (fetchModelsBtn) fetchModelsBtn.hidden = !isEdit;

    syncProviderModalFields();
    openDialog($('#shim-provider-dialog'));
  }

  async function submitProviderModal(e) {
    if (e) e.preventDefault();
    const errEl = $('#sp-error');
    const saveBtn = $('#sp-save-btn');
    errEl.hidden = true;
    saveBtn.disabled = true;

    try {
      const isEdit = Boolean(st.editingProviderId);
      const id = $('#sp-id').value.trim();
      const capability = $('#sp-capability').value;
      const model = $('#sp-model').value.trim();
      if (!id) throw new Error('Provider ID 不能为空');
      if (!model) throw new Error('模型名称不能为空');

      const useProxyRaw = $('#sp-use-proxy').value;
      const useProxy = useProxyRaw === 'true' ? true : useProxyRaw === 'false' ? false : null;
      const timeoutRaw = $('#sp-timeout-s').value.trim();
      const timeoutS = timeoutRaw === '' ? null : Number(timeoutRaw);
      const maxRetries = Number($('#sp-max-retries').value || 0);
      const apiKeyEnv = $('#sp-api-key-env').value.trim();
      const apiKeyRaw = $('#sp-api-key').value.trim();

      if (apiKeyRaw) {
        throw new Error('AstrBot Shim v2 禁止落盘明文 API Key：请清空「API Key」框，并将密钥放入环境变量后填写上方 apiKeyEnv');
      }

      const payload = {
        ...(isEdit ? {} : { id }),
        displayName: $('#sp-display-name').value.trim(),
        capability,
        enabled: $('#sp-enabled').checked,
        adapterType: $('#sp-adapter-type').value.trim(),
        baseUrl: $('#sp-base-url').value.trim(),
        model,
        aliases: splitList($('#sp-aliases').value),
        useProxy,
        timeoutS: timeoutS != null && Number.isFinite(timeoutS) ? timeoutS : null,
        maxRetries: Number.isInteger(maxRetries) ? maxRetries : 0,
      };

      if (capability === 'embedding') {
        const dim = Number($('#sp-emb-dim').value);
        if (!Number.isInteger(dim) || dim <= 0) throw new Error('Embedding 通道必须填写正整数向量维度 (embeddingDim)');
        payload.embeddingDim = dim;
      } else {
        payload.embeddingDim = null;
      }

      if (capability === 'text_to_speech') {
        payload.voice = $('#sp-voice').value.trim() || 'alloy';
      }

      if (apiKeyEnv) {
        payload.apiKeyEnv = apiKeyEnv;
      } else if (isEdit) {
        // 留空保持不变，避免误清空已有绑定
      }

      const res = isEdit
        ? await shimApi(`providers/${encodeURIComponent(st.editingProviderId)}`, { method: 'PUT', body: payload })
        : await shimApi('providers', { method: 'POST', body: payload });

      st.providersData = res;
      closeDialog($('#shim-provider-dialog'));
      toast(res.warning || (isEdit ? `通道 ${st.editingProviderId} 已更新` : `通道 ${id} 已新增`), Boolean(res.warning));
      await renderGlobalTab();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  }

  // ========================================================== Tab 2: 插件热拔插管理中心

  async function renderPluginsTab() {
    try {
      const [plugRes, rulesRes, tracesRes] = await Promise.all([
        shimApi('plugins'),
        shimApi('behavior/rules').catch(() => ({ rules: null })),
        shimApi('behavior/traces?limit=50').catch(() => ({ traces: [] })),
      ]);
      st.shimError = null;
      st.plugins = plugRes.plugins || [];
      if (rulesRes.rules) st.rules = rulesRes.rules;
      st.traces = tracesRes.traces || [];
      showConnectionBanner(null);
    } catch (err) {
      st.shimError = err;
      showConnectionBanner(err);
      const grid = $('#shim-plugin-grid');
      if (grid) grid.innerHTML = `<p class="empty err">无法读取插件列表：${esc(err.message)}</p>`;
      return;
    }

    renderPluginCards();
  }

  function resolvePluginPortalTargets(plugin) {
    const pages = [];
    for (const wp of plugin.webPages || []) {
      if (wp?.url) pages.push({ title: wp.title || plugin.displayName || plugin.id, url: wp.url, mode: wp.mode || 'shim_native' });
    }
    const managed = st.rules?.plugin_profiles?.[plugin.id]?.managed_web_server;
    if (managed?.enabled && managed?.port) {
      pages.push({
        title: `${plugin.displayName || plugin.id} (:${managed.port})`,
        url: `/proxy/plugin/${managed.port}/`,
        mode: 'managed_port',
      });
    }
    return pages;
  }

  function renderPluginCards() {
    const grid = $('#shim-plugin-grid');
    const countEl = $('#shim-plugin-count');
    if (!grid) return;

    const q = st.pluginQuery.trim().toLowerCase();
    const stateFilter = st.pluginStateFilter;

    const filtered = st.plugins.filter((p) => {
      if (stateFilter !== 'all' && p.state !== stateFilter) return false;
      if (!q) return true;
      const hay = `${p.id} ${p.name} ${p.displayName} ${p.author} ${p.description}`.toLowerCase();
      return hay.includes(q);
    });

    if (countEl) {
      const activeCount = st.plugins.filter((p) => p.state === 'active').length;
      countEl.textContent = `共 ${st.plugins.length} 个插件 · 运行中 ${activeCount} · 显示 ${filtered.length}`;
    }

    if (!filtered.length) {
      grid.innerHTML = '<p class="empty">没有匹配的插件。可点击「扫描新插件」刷新发现目录。</p>';
      return;
    }

    grid.innerHTML = filtered.map((p) => {
      const badge = STATE_LABELS[p.state] || { text: String(p.state || 'UNKNOWN').toUpperCase(), cls: 'disabled' };
      const portalTargets = resolvePluginPortalTargets(p);
      const primaryPortal = portalTargets[0] || null;
      const errTraces = p.state === 'error'
        ? st.traces.filter((t) => t.pluginId === p.id && String(t.kind || '').includes('error'))
        : [];

      const errorBlock = p.state === 'error'
        ? `
          <details class="shim-error-box">
            <summary>${icon('i-alert', 'shim-icon-xs')}展开异常诊断信息</summary>
            <div class="shim-error-detail">
              <p><strong>错误摘要：</strong>${esc(p.error || '插件扫描或加载失败')}</p>
              <p class="mono">路径：${esc(p.path || '—')}</p>
              ${errTraces.length
                ? `<pre class="code">${esc(JSON.stringify(errTraces.slice(0, 5), null, 2))}</pre>`
                : '<p class="hint">暂无额外轨迹堆栈记录（可查看「行为对应与审计台 → 最近轨迹」）。</p>'}
            </div>
          </details>`
        : '';

      return `
        <article class="shim-plugin-card state-${esc(p.state || 'disabled')}">
          <div class="shim-plug-head">
            <div class="shim-plug-title-wrap">
              <div class="shim-plug-title-row">
                <h4>${esc(p.displayName || p.name || p.id)}</h4>
                <span class="tag ${badge.cls}">${esc(badge.text)}</span>
              </div>
              <div class="shim-plug-sub mono">
                ${esc(p.id)}${p.version ? ` · v${esc(p.version)}` : ''}${p.author ? ` · ${esc(p.author)}` : ''}
              </div>
            </div>
            <label class="switch" title="${p.enabled ? '停用插件' : '启用插件'}">
              <input type="checkbox" class="shim-plug-toggle" data-pid="${esc(p.id)}" ${p.enabled ? 'checked' : ''}>
              <span class="switch-track" aria-hidden="true"></span>
            </label>
          </div>

          <p class="shim-plug-desc" title="${esc(p.description || '')}">${esc(p.description || '无插件描述')}</p>

          <div class="shim-plug-metrics">
            <div class="shim-metric-box"><span>Handlers</span><strong class="mono">${p.stats?.handlers ?? 0}</strong></div>
            <div class="shim-metric-box"><span>Tools</span><strong class="mono">${p.stats?.tools ?? 0}</strong></div>
            <div class="shim-metric-box"><span>Commands</span><strong class="mono">${p.stats?.commands ?? 0}</strong></div>
            <div class="shim-metric-box"><span>数据占用</span><strong class="mono">${esc(fmtBytes(p.stats?.dataSizeBytes ?? 0))}</strong></div>
          </div>

          <div class="shim-plug-path mono" title="${esc(p.path || '')}">${esc(p.path || '—')}</div>

          <div class="shim-plug-actions">
            <button class="btn sm ghost shim-plug-reload" type="button" data-pid="${esc(p.id)}" ${p.enabled ? '' : 'disabled'}>
              ${icon('i-rotate', 'shim-icon-xs')}热重载
            </button>
            <button class="btn sm ghost shim-plug-config" type="button" data-pid="${esc(p.id)}" ${p.hasSchema ? '' : 'disabled'}>
              ${icon('i-sliders', 'shim-icon-xs')}插件设置
            </button>
            ${primaryPortal
              ? `<button class="btn sm primary shim-plug-portal" type="button" data-url="${esc(primaryPortal.url)}" data-title="${esc(primaryPortal.title)}">
                   ${icon('i-external', 'shim-icon-xs')}原生面板
                 </button>`
              : `<button class="btn sm ghost" type="button" disabled title="该插件未注册 Web 页面">
                   ${icon('i-external', 'shim-icon-xs')}无原生页
                 </button>`}
          </div>

          ${errorBlock}
        </article>
      `;
    }).join('');

    $$('.shim-plug-toggle').forEach((input) => {
      input.onchange = async () => {
        const pid = input.dataset.pid;
        const action = input.checked ? 'enable' : 'disable';
        input.disabled = true;
        try {
          const res = await shimApi(`plugins/${encodeURIComponent(pid)}/${action}`, { method: 'POST' });
          st.plugins = res.plugins || st.plugins;
          toast(`插件 ${pid} 已${action === 'enable' ? '启用' : '停用'} (${fmtMs(res.elapsedMs)})`);
          renderPluginCards();
        } catch (err) {
          input.checked = !input.checked;
          toast(`${action === 'enable' ? '启用' : '停用'} ${pid} 失败：${err.message}`, true);
          await renderPluginsTab();
        } finally {
          input.disabled = false;
        }
      };
    });

    $$('.shim-plug-reload').forEach((btn) => {
      btn.onclick = async () => {
        const pid = btn.dataset.pid;
        btn.disabled = true;
        try {
          const res = await shimApi(`plugins/${encodeURIComponent(pid)}/reload`, { method: 'POST' });
          st.plugins = res.plugins || st.plugins;
          toast(`插件 ${pid} 热重载完成 (${fmtMs(res.elapsedMs)})`);
          renderPluginCards();
        } catch (err) {
          toast(`热重载 ${pid} 失败：${err.message}`, true);
          await renderPluginsTab();
        }
      };
    });

    $$('.shim-plug-config').forEach((btn) => {
      btn.onclick = () => openSchemaDrawer(btn.dataset.pid);
    });

    $$('.shim-plug-portal').forEach((btn) => {
      btn.onclick = () => {
        if (typeof onOpenPluginPortal === 'function') {
          onOpenPluginPortal(btn.dataset.url, btn.dataset.title);
        }
      };
    });
  }

  async function scanPlugins() {
    const btn = $('#shim-plugin-scan-btn');
    if (btn) btn.disabled = true;
    try {
      const res = await shimApi('plugins/scan', { method: 'POST' });
      st.plugins = res.plugins || [];
      toast(`插件目录扫描完成，共发现 ${st.plugins.length} 个插件 (${fmtMs(res.elapsedMs)})`);
      renderPluginCards();
    } catch (err) {
      toast(`扫描失败：${err.message}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ========================================================== Tab 3 & Drawer: 动态 Schema 表单

  async function ensurePluginsList() {
    if (st.plugins.length) return st.plugins;
    const res = await shimApi('plugins');
    st.plugins = res.plugins || [];
    return st.plugins;
  }

  async function renderSchemaTab() {
    const sel = $('#shim-schema-plugin-select');
    const mount = $('#shim-schema-form-mount');
    const metaBar = $('#shim-schema-meta');
    if (!sel || !mount) return;

    try {
      await ensurePluginsList();
      st.shimError = null;
      showConnectionBanner(null);
    } catch (err) {
      st.shimError = err;
      showConnectionBanner(err);
      mount.innerHTML = `<p class="empty err">无法加载插件清单：${esc(err.message)}</p>`;
      return;
    }

    const withSchema = st.plugins.filter((p) => p.hasSchema);
    const listToShow = withSchema.length ? withSchema : st.plugins;

    sel.replaceChildren();
    for (const p of listToShow) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${p.displayName || p.id} (${p.id}) · ${p.state}`;
      sel.appendChild(opt);
    }

    if (!listToShow.length) {
      mount.innerHTML = '<p class="empty">当前没有可用的插件配置 Schema。</p>';
      if (metaBar) metaBar.textContent = '';
      return;
    }

    if (!st.selectedSchemaPluginId || !listToShow.some((p) => p.id === st.selectedSchemaPluginId)) {
      st.selectedSchemaPluginId = listToShow[0].id;
    }
    sel.value = st.selectedSchemaPluginId;

    await loadAndMountConfig({
      pluginId: st.selectedSchemaPluginId,
      mountEl: mount,
      metaEl: metaBar,
      filterInput: $('#shim-schema-filter'),
      dirtyBadge: $('#shim-schema-dirty'),
      saveBtn: $('#shim-schema-save-btn'),
      resetBtn: $('#shim-schema-reset-btn'),
      isDrawer: false,
    });
  }

  async function openSchemaDrawer(pluginId) {
    const drawer = $('#shim-schema-drawer');
    const scrim = $('#shim-drawer-scrim');
    if (!drawer) {
      // 兜底直接切到 Tab 3
      st.selectedSchemaPluginId = pluginId;
      setSubTab('schema');
      return;
    }
    st.drawerPluginId = pluginId;
    const plugin = st.plugins.find((p) => p.id === pluginId);
    $('#shim-drawer-title').textContent = `${plugin?.displayName || pluginId} · 动态设置`;
    $('#shim-drawer-sub').textContent = pluginId;
    $('#shim-drawer-filter').value = '';
    drawer.hidden = false;
    if (scrim) scrim.hidden = false;
    document.body.classList.add('shim-drawer-open');

    await loadAndMountConfig({
      pluginId,
      mountEl: $('#shim-drawer-mount'),
      metaEl: $('#shim-drawer-meta'),
      filterInput: $('#shim-drawer-filter'),
      dirtyBadge: $('#shim-drawer-dirty'),
      saveBtn: $('#shim-drawer-save-btn'),
      resetBtn: $('#shim-drawer-reset-btn'),
      isDrawer: true,
    });
  }

  function closeSchemaDrawer() {
    const drawer = $('#shim-schema-drawer');
    const scrim = $('#shim-drawer-scrim');
    if (drawer) drawer.hidden = true;
    if (scrim) scrim.hidden = true;
    document.body.classList.remove('shim-drawer-open');
    if (st.drawerSchemaForm) {
      st.drawerSchemaForm.destroy();
      st.drawerSchemaForm = null;
    }
    st.drawerPluginId = '';
  }

  async function loadAndMountConfig({ pluginId, mountEl, metaEl, filterInput, dirtyBadge, saveBtn, resetBtn, isDrawer }) {
    if (!mountEl) return;
    mountEl.innerHTML = '<p class="empty">正在读取插件 Schema 与生效配置…</p>';
    if (dirtyBadge) dirtyBadge.hidden = true;
    if (saveBtn) saveBtn.disabled = true;
    if (resetBtn) resetBtn.disabled = true;

    try {
      const data = await shimApi(`plugins/${encodeURIComponent(pluginId)}/config`);
      const prevForm = isDrawer ? st.drawerSchemaForm : st.tabSchemaForm;
      if (prevForm) prevForm.destroy();

      const form = renderAstrBotSchemaForm(
        data.schema || {},
        data.values || {},
        data.lockedFields || {},
        data.specialOptions || {},
        {
          container: mountEl,
          onChange: (_vals, dirty) => {
            if (dirtyBadge) dirtyBadge.hidden = !dirty;
          },
        },
      );

      if (isDrawer) st.drawerSchemaForm = form;
      else st.tabSchemaForm = form;

      if (filterInput) {
        form.setFilter(filterInput.value);
        filterInput.oninput = () => form.setFilter(filterInput.value);
      }

      const lockCount = Object.keys(data.lockedFields || {}).length;
      if (metaEl) {
        metaEl.innerHTML = `
          <span class="mono">配置路径：${esc(data.configPath || '—')}</span>
          ${lockCount ? `<span class="sf-lock-badge">${icon('i-lock', 'shim-icon-xs')}锁定字段 ${lockCount} 项</span>` : ''}
        `;
      }

      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.onclick = () => savePluginConfig({ pluginId, form, isDrawer, saveBtn, metaEl, dirtyBadge });
      }
      if (resetBtn) {
        resetBtn.disabled = false;
        resetBtn.onclick = () => resetPluginConfig({
          pluginId, mountEl, metaEl, filterInput, dirtyBadge, saveBtn, resetBtn, isDrawer,
        });
      }
    } catch (err) {
      mountEl.innerHTML = `<p class="empty err">加载插件配置失败：${esc(err.message)}</p>`;
    }
  }

  async function savePluginConfig({ pluginId, form, isDrawer, saveBtn, metaEl, dirtyBadge }) {
    const autoReload = isDrawer ? $('#shim-drawer-autoreload').checked : $('#shim-schema-autoreload').checked;
    saveBtn.disabled = true;
    try {
      const res = await shimApi(`plugins/${encodeURIComponent(pluginId)}/config`, {
        method: 'PUT',
        body: { values: form.getValues(), autoReload },
      });
      if (dirtyBadge) dirtyBadge.hidden = true;
      toast(`插件 ${pluginId} 配置已保存${res.reloaded ? '并热重载' : ''} (${fmtMs(res.elapsedMs)})`);
      if (metaEl) {
        const stamp = metaEl.querySelector('.shim-save-stamp') || document.createElement('span');
        stamp.className = 'tag ok shim-save-stamp';
        stamp.textContent = `${res.reloaded ? '已保存并重载' : '已保存'} · ${fmtMs(res.elapsedMs)}`;
        if (!stamp.isConnected) metaEl.appendChild(stamp);
      }
      // 同步刷新插件列表状态
      const plugRes = await shimApi('plugins').catch(() => null);
      if (plugRes?.plugins) {
        st.plugins = plugRes.plugins;
        if (st.activeTab === 'plugins') renderPluginCards();
      }
    } catch (err) {
      toast(`保存 ${pluginId} 配置失败：${err.message}`, true);
    } finally {
      saveBtn.disabled = false;
    }
  }

  async function resetPluginConfig(ctx) {
    if (!confirm(`确定将插件「${ctx.pluginId}」的配置恢复为 _conf_schema.json 默认值吗？（总设置锁定字段将继续保持锁定）`)) {
      return;
    }
    ctx.resetBtn.disabled = true;
    try {
      const res = await shimApi(`plugins/${encodeURIComponent(ctx.pluginId)}/config/reset`, { method: 'POST' });
      toast(`插件 ${ctx.pluginId} 已恢复默认配置${res.reloaded ? '并重载' : ''}`);
      await loadAndMountConfig(ctx);
    } catch (err) {
      toast(`重置配置失败：${err.message}`, true);
      ctx.resetBtn.disabled = false;
    }
  }

  // ========================================================== Tab 4: 行为对应与审计台

  async function renderBehaviorTab() {
    try {
      const [introspect, rulesRes, tracesRes] = await Promise.all([
        shimApi('behavior/introspect'),
        shimApi('behavior/rules'),
        shimApi(`behavior/traces?limit=${st.traceLimit}`),
      ]);
      st.shimError = null;
      st.introspect = introspect;
      st.rules = rulesRes.rules || { version: 2, defaults: {}, global_guards: [], plugin_profiles: {} };
      st.rulesDraft = cloneJson(st.rules);
      st.traces = tracesRes.traces || [];
      showConnectionBanner(null);
    } catch (err) {
      st.shimError = err;
      showConnectionBanner(err);
      return;
    }

    renderStagePipeline();
    renderGuardsAndDefaults();
    renderIntrospectTable();
    renderTracesPanel();
  }

  function renderStagePipeline() {
    const flowEl = $('#shim-stage-flow');
    if (!flowEl || !st.rulesDraft) return;

    const profiles = st.rulesDraft.plugin_profiles || {};
    const defaultOrder = st.rulesDraft.defaults?.context_stage_order ?? 50;
    const knownPlugins = new Set([
      ...(st.introspect?.stages || []).map((s) => s.pluginId),
      ...Object.keys(profiles),
    ]);

    const items = [...knownPlugins].map((pluginId) => {
      const prof = profiles[pluginId] || {};
      const order = Number.isInteger(prof.context_stage_order)
        ? prof.context_stage_order
        : (st.introspect?.stages || []).find((s) => s.pluginId === pluginId)?.contextStageOrder ?? defaultOrder;
      return {
        pluginId,
        order,
        slot: prof.context_slot || st.rulesDraft.defaults?.context_slot || 'extra',
      };
    });

    items.sort((a, b) => a.order - b.order || a.pluginId.localeCompare(b.pluginId));

    // 按 stage order 分组展示并发桶 -> 串行链路
    const buckets = new Map();
    for (const item of items) {
      if (!buckets.has(item.order)) buckets.set(item.order, []);
      buckets.get(item.order).push(item);
    }

    if (!buckets.size) {
      flowEl.innerHTML = '<p class="empty">当前未发现参与上下文阶段的插件。</p>';
      return;
    }

    const bucketEntries = [...buckets.entries()];
    flowEl.innerHTML = bucketEntries.map(([order, group], idx) => `
      <div class="shim-stage-bucket">
        <div class="shim-stage-head">
          <span class="tag info">Stage ${order}</span>
          <span class="shim-stage-mode">${group.length > 1 ? '同阶并发' : '串行阶段'}</span>
        </div>
        <div class="shim-stage-plugins">
          ${group.map((item) => `
            <div class="shim-stage-node">
              <div class="shim-stage-node-name mono" title="${esc(item.pluginId)}">${esc(item.pluginId)}</div>
              <div class="shim-stage-node-ctrl">
                <label class="shim-stage-order-label">
                  <span>权重</span>
                  <input type="number" class="shim-stage-order-input" data-pid="${esc(item.pluginId)}" value="${item.order}" step="1">
                </label>
                <span class="sf-count-pill">slot: ${esc(item.slot)}</span>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
      ${idx < bucketEntries.length - 1 ? `<div class="shim-stage-arrow">${icon('i-arrow-right')}</div>` : ''}
    `).join('');

    $$('.shim-stage-order-input').forEach((input) => {
      input.onchange = () => {
        const pid = input.dataset.pid;
        const val = parseInt(input.value, 10);
        if (Number.isNaN(val)) return;
        st.rulesDraft.plugin_profiles = st.rulesDraft.plugin_profiles || {};
        st.rulesDraft.plugin_profiles[pid] = {
          ...(st.rulesDraft.plugin_profiles[pid] || {}),
          context_stage_order: val,
        };
        syncRawRulesEditor();
        renderStagePipeline();
      };
    });
  }

  function renderGuardsAndDefaults() {
    const guardsEl = $('#shim-guards-list');
    const defaultsEl = $('#shim-defaults-controls');
    const draft = st.rulesDraft;
    if (!draft) return;

    if (guardsEl) {
      const guards = draft.global_guards || [];
      guardsEl.innerHTML = guards.length
        ? guards.map((g, idx) => {
            const enabled = g.enabled !== false;
            const conds = Object.entries(g.skip_when || {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
            return `
              <div class="shim-guard-row">
                <div class="shim-guard-info">
                  <div class="shim-guard-title">
                    <code class="mono">${esc(g.id || `guard_${idx + 1}`)}</code>
                    <span class="tag ${enabled ? 'ok' : 'disabled'}">${enabled ? '生效中' : '已停用'}</span>
                  </div>
                  ${g.description ? `<p class="hint">${esc(g.description)}</p>` : ''}
                  <div class="shim-guard-pills">
                    ${(g.applies_to_plugins || []).map((p) => `<span class="sf-count-pill">插件: ${esc(p)}</span>`).join('')}
                    ${(g.events || []).map((ev) => `<span class="sf-count-pill">事件: ${esc(ev)}</span>`).join('')}
                    ${conds.map((c) => `<span class="sf-count-pill">跳过: ${esc(c)}</span>`).join('')}
                  </div>
                </div>
                <label class="switch" title="开关此全局护栏">
                  <input type="checkbox" class="shim-guard-toggle" data-guard-idx="${idx}" ${enabled ? 'checked' : ''}>
                  <span class="switch-track" aria-hidden="true"></span>
                </label>
              </div>
            `;
          }).join('')
        : '<p class="empty">当前未配置 global_guards 规则。</p>';

      $$('.shim-guard-toggle').forEach((input) => {
        input.onchange = () => {
          const idx = Number(input.dataset.guardIdx);
          if (draft.global_guards?.[idx]) {
            draft.global_guards[idx].enabled = input.checked;
            syncRawRulesEditor();
            renderGuardsAndDefaults();
          }
        };
      });
    }

    if (defaultsEl) {
      const d = draft.defaults || {};
      defaultsEl.innerHTML = `
        <div class="shim-default-toggles">
          <label class="switch">
            <input type="checkbox" id="sb-allow-proactive" ${d.allow_proactive_send !== false ? 'checked' : ''}>
            <span class="switch-track" aria-hidden="true"></span>
            <span>允许插件主动发信 (allow_proactive_send)</span>
          </label>
          <label class="switch">
            <input type="checkbox" id="sb-allow-startup" ${d.allow_startup_broadcast === true ? 'checked' : ''}>
            <span class="switch-track" aria-hidden="true"></span>
            <span>允许启动阶段广播 (allow_startup_broadcast)</span>
          </label>
        </div>
        <div class="field-row">
          <label>群滑窗条数上限 (group_window_size)
            <input type="number" id="sb-group-window" min="0" max="500" step="1" value="${esc(d.group_window_size ?? 20)}">
          </label>
          <label>允许的 OneBot Actions (逗号分隔)
            <input type="text" id="sb-onebot-actions" value="${esc((d.allowed_onebot_actions || []).join(', '))}">
          </label>
        </div>
      `;

      $('#sb-allow-proactive').onchange = (e) => {
        draft.defaults = draft.defaults || {};
        draft.defaults.allow_proactive_send = e.target.checked;
        syncRawRulesEditor();
      };
      $('#sb-allow-startup').onchange = (e) => {
        draft.defaults = draft.defaults || {};
        draft.defaults.allow_startup_broadcast = e.target.checked;
        syncRawRulesEditor();
      };
      $('#sb-group-window').oninput = (e) => {
        const n = parseInt(e.target.value, 10);
        if (!Number.isNaN(n)) {
          draft.defaults = draft.defaults || {};
          draft.defaults.group_window_size = n;
          syncRawRulesEditor();
        }
      };
      $('#sb-onebot-actions').oninput = (e) => {
        draft.defaults = draft.defaults || {};
        draft.defaults.allowed_onebot_actions = splitList(e.target.value);
        syncRawRulesEditor();
      };
    }

    syncRawRulesEditor();
  }

  function syncRawRulesEditor() {
    const rawEl = $('#shim-rules-raw');
    if (rawEl && document.activeElement !== rawEl) {
      rawEl.value = JSON.stringify(st.rulesDraft, null, 2);
    }
  }

  async function saveBehaviorRules() {
    const btn = $('#shim-rules-save-btn');
    if (btn) btn.disabled = true;
    try {
      let toSave = st.rulesDraft;
      const rawEl = $('#shim-rules-raw');
      const rawDetails = $('#shim-rules-raw-details');
      if (rawDetails?.open && rawEl?.value.trim()) {
        toSave = JSON.parse(rawEl.value);
      }
      const res = await shimApi('behavior/rules', {
        method: 'PUT',
        body: { rules: toSave },
      });
      st.rules = res.rules;
      st.rulesDraft = cloneJson(res.rules);
      toast('行为对应规则已热更新并重新绑定插件策略');
      await renderBehaviorTab();
    } catch (err) {
      toast(`保存行为规则失败：${err.message}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderIntrospectTable() {
    const wrap = $('#shim-introspect-table-wrap');
    const data = st.introspect;
    if (!wrap || !data) return;

    const handlers = data.handlers || [];
    const tools = data.tools || [];
    const commands = data.commands || [];

    const updateCount = (id, n) => { const el = $(id); if (el) el.textContent = String(n); };
    updateCount('#shim-count-handlers', handlers.length);
    updateCount('#shim-count-tools', tools.length);
    updateCount('#shim-count-commands', commands.length);

    $$('.shim-intro-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.introTab === st.introspectTab);
    });

    const q = st.introspectQuery.trim().toLowerCase();

    if (st.introspectTab === 'handlers') {
      const rows = handlers.filter((h) => !q || `${h.pluginId} ${h.name} ${h.hook} ${h.event || ''} ${(h.filters || []).join(' ')}`.toLowerCase().includes(q));
      wrap.innerHTML = `
        <table>
          <thead>
            <tr><th>插件</th><th>AstrBot Hook</th><th>Bridge 事件</th><th>过滤条件</th><th class="num">优先级</th><th class="num">命中</th></tr>
          </thead>
          <tbody>
            ${rows.length ? rows.map((h) => `
              <tr>
                <td class="mono">${esc(h.pluginId)}</td>
                <td>
                  <div class="mono">${esc(h.hook)}</div>
                  <div class="hint mono" title="${esc(h.name)}">${esc(String(h.name || '').split(':').pop())}</div>
                </td>
                <td>${h.event ? `<span class="tag info">${esc(h.event)}</span>` : '<span class="hint">内部</span>'}</td>
                <td class="mono">${esc((h.filters || []).join(', ') || '—')}</td>
                <td class="num">${esc(h.priority ?? 0)}</td>
                <td class="num"><strong>${esc(h.hits ?? 0)}</strong></td>
              </tr>
            `).join('') : '<tr><td colspan="6" class="empty">无匹配的 Handler</td></tr>'}
          </tbody>
        </table>
      `;
    } else if (st.introspectTab === 'tools') {
      const rows = tools.filter((t) => !q || `${t.name} ${t.pluginId} ${t.description}`.toLowerCase().includes(q));
      wrap.innerHTML = `
        <table>
          <thead>
            <tr><th>MCP 工具名</th><th>所属插件</th><th>描述与参数 Schema</th></tr>
          </thead>
          <tbody>
            ${rows.length ? rows.map((t) => {
              const props = Object.keys(t.parameters?.properties || t.inputSchema?.properties || {});
              return `
                <tr>
                  <td class="mono"><strong>${esc(t.name)}</strong></td>
                  <td class="mono">${esc(t.pluginId || 'core')}</td>
                  <td>
                    <div>${esc(t.description || '—')}</div>
                    <details class="shim-inline-details">
                      <summary>参数 (${props.length} 项：${esc(props.join(', ') || '无')})</summary>
                      <pre class="code">${esc(JSON.stringify(t.parameters || t.inputSchema || {}, null, 2))}</pre>
                    </details>
                  </td>
                </tr>
              `;
            }).join('') : '<tr><td colspan="3" class="empty">无匹配的导出工具</td></tr>'}
          </tbody>
        </table>
      `;
    } else {
      const rows = commands.filter((c) => !q || `${c.command} ${(c.aliases || []).join(' ')} ${c.pluginId} ${c.desc}`.toLowerCase().includes(q));
      wrap.innerHTML = `
        <table>
          <thead>
            <tr><th>指令</th><th>别名</th><th>所属插件</th><th>权限</th><th>说明</th></tr>
          </thead>
          <tbody>
            ${rows.length ? rows.map((c) => `
              <tr>
                <td class="mono"><strong>/${esc(c.command)}</strong>${c.group ? ' <span class="tag info">组</span>' : ''}</td>
                <td class="mono">${esc((c.aliases || []).map((a) => `/${a}`).join(', ') || '—')}</td>
                <td class="mono">${esc(c.pluginId)}</td>
                <td><span class="tag ${c.permission === 'admin' || c.permission === 'owner' ? 'auto' : 'ok'}">${esc(c.permission || 'member')}</span></td>
                <td>${esc(c.desc || '—')}</td>
              </tr>
            `).join('') : '<tr><td colspan="5" class="empty">无匹配的插件指令</td></tr>'}
          </tbody>
        </table>
      `;
    }
  }

  function renderTracesPanel() {
    const listEl = $('#shim-traces-list');
    const detailEl = $('#shim-trace-detail');
    const countEl = $('#shim-traces-count');
    if (!listEl || !detailEl) return;

    const filter = st.traceKindFilter;
    const filtered = st.traces.filter((t) => {
      if (filter === 'all') return true;
      const k = String(t.kind || '');
      if (filter === 'plugin') return k.startsWith('plugin.');
      if (filter === 'api') return !['context.stage', 'guard', 'outbound'].includes(k) && !k.startsWith('plugin.');
      return k === filter;
    });

    if (countEl) countEl.textContent = `${filtered.length} / ${st.traces.length} 条`;

    if (!filtered.length) {
      listEl.innerHTML = '<p class="empty">暂无垫片轨迹记录（消息流经 /api/v1/* 或插件生命周期操作后会自动记录）。</p>';
      detailEl.innerHTML = '<p class="empty">点击上方轨迹条目可展开完整 diff 与拦截详情。</p>';
      return;
    }

    if (st.selectedTraceIndex == null || st.selectedTraceIndex >= filtered.length) {
      st.selectedTraceIndex = 0;
    }

    listEl.innerHTML = filtered.map((t, idx) => {
      const kindCls = t.blocked || t.degraded || String(t.kind).includes('error')
        ? 'error'
        : t.kind === 'guard'
          ? 'auto'
          : t.kind === 'context.stage'
            ? 'info'
            : 'ok';
      const summaryParts = [];
      if (t.pluginId) summaryParts.push(t.pluginId);
      if (t.stage != null) summaryParts.push(`Stage ${t.stage}`);
      if (t.diffChars != null) summaryParts.push(`+${t.diffChars} chars`);
      if (t.reason) summaryParts.push(t.reason);
      if (t.blocked) summaryParts.push('BLOCKED');
      if (t.degraded) summaryParts.push('DEGRADED');

      return `
        <button type="button" class="shim-trace-row ${idx === st.selectedTraceIndex ? 'selected' : ''}" data-tidx="${idx}">
          <span class="tag ${kindCls}">${esc(t.kind || 'trace')}</span>
          <span class="shim-trace-summary mono">${esc(summaryParts.join(' · ') || '—')}</span>
          <span class="shim-trace-time mono">${t.elapsedMs != null ? `${esc(fmtMs(t.elapsedMs))} · ` : ''}${esc(fmtTime(t.timestamp))}</span>
        </button>
      `;
    }).join('');

    const showDetail = (idx) => {
      const item = filtered[idx];
      if (!item) return;
      detailEl.innerHTML = `
        <div class="shim-trace-detail-head">
          <strong>轨迹详情 · <code>${esc(item.kind || 'trace')}</code></strong>
          <span class="mono hint">${esc(fmtTime(item.timestamp))}</span>
        </div>
        <pre class="code">${esc(JSON.stringify(item, null, 2))}</pre>
      `;
    };

    showDetail(st.selectedTraceIndex);

    $$('.shim-trace-row', listEl).forEach((row) => {
      row.onclick = () => {
        st.selectedTraceIndex = Number(row.dataset.tidx);
        $$('.shim-trace-row', listEl).forEach((r) => r.classList.toggle('selected', Number(r.dataset.tidx) === st.selectedTraceIndex));
        showDetail(st.selectedTraceIndex);
      };
    });
  }

  // ========================================================== 一次性事件绑定

  function bindOnce() {
    if (st.bound) return;
    st.bound = true;

    $$('.shim-subtab').forEach((btn) => {
      btn.onclick = () => setSubTab(btn.dataset.shimTab);
    });

    const globalForm = $('#shim-global-form');
    if (globalForm) globalForm.onsubmit = saveGlobalConfig;
    const globalReloadBtn = $('#sg-reload-btn');
    if (globalReloadBtn) globalReloadBtn.onclick = () => renderGlobalTab();

    // Provider 分类筛选与新增弹窗
    $$('.shim-cap-btn').forEach((btn) => {
      btn.onclick = () => {
        st.providerCategory = btn.dataset.cap;
        renderProviderPool();
      };
    });
    const addProvBtn = $('#shim-add-provider-btn');
    if (addProvBtn) addProvBtn.onclick = () => openProviderModal(null);

    const spDialog = $('#shim-provider-dialog');
    const spForm = $('#shim-provider-form');
    if (spForm) spForm.onsubmit = submitProviderModal;
    const spCap = $('#sp-capability');
    if (spCap) spCap.onchange = syncProviderModalFields;
    const spClose = $('#sp-close-btn');
    if (spClose) spClose.onclick = () => closeDialog(spDialog);
    const spCancel = $('#sp-cancel-btn');
    if (spCancel) spCancel.onclick = () => closeDialog(spDialog);
    const spFetchModels = $('#sp-fetch-models-btn');
    if (spFetchModels) {
      spFetchModels.onclick = async () => {
        if (!st.editingProviderId) return;
        spFetchModels.disabled = true;
        try {
          const res = await shimApi(`providers/${encodeURIComponent(st.editingProviderId)}/models`);
          const models = res.models || [];
          const dl = $('#sp-models-datalist');
          if (dl) dl.innerHTML = models.map((m) => `<option value="${esc(m)}"></option>`).join('');
          toast(`已拉取 ${models.length} 个远端模型候选`);
        } catch (err) {
          toast(`拉取模型列表失败：${err.message}`, true);
        } finally {
          spFetchModels.disabled = false;
        }
      };
    }

    // Tab 2 插件筛选与扫描
    const plugSearch = $('#shim-plugin-search');
    if (plugSearch) {
      plugSearch.oninput = () => {
        st.pluginQuery = plugSearch.value;
        renderPluginCards();
      };
    }
    const plugState = $('#shim-plugin-state');
    if (plugState) {
      plugState.onchange = () => {
        st.pluginStateFilter = plugState.value;
        renderPluginCards();
      };
    }
    const plugScan = $('#shim-plugin-scan-btn');
    if (plugScan) plugScan.onclick = scanPlugins;

    // Tab 3 插件切换
    const schemaSel = $('#shim-schema-plugin-select');
    if (schemaSel) {
      schemaSel.onchange = () => {
        st.selectedSchemaPluginId = schemaSel.value;
        $('#shim-schema-filter').value = '';
        loadAndMountConfig({
          pluginId: st.selectedSchemaPluginId,
          mountEl: $('#shim-schema-form-mount'),
          metaEl: $('#shim-schema-meta'),
          filterInput: $('#shim-schema-filter'),
          dirtyBadge: $('#shim-schema-dirty'),
          saveBtn: $('#shim-schema-save-btn'),
          resetBtn: $('#shim-schema-reset-btn'),
          isDrawer: false,
        });
      };
    }

    // Drawer 控制
    const drawerClose = $('#shim-drawer-close');
    if (drawerClose) drawerClose.onclick = closeSchemaDrawer;
    const drawerScrim = $('#shim-drawer-scrim');
    if (drawerScrim) drawerScrim.onclick = closeSchemaDrawer;
    const drawerExpand = $('#shim-drawer-expand');
    if (drawerExpand) {
      drawerExpand.onclick = () => {
        const pid = st.drawerPluginId;
        closeSchemaDrawer();
        if (pid) {
          st.selectedSchemaPluginId = pid;
          setSubTab('schema');
        }
      };
    }

    // Tab 4 行为对应与审计
    const rulesSave = $('#shim-rules-save-btn');
    if (rulesSave) rulesSave.onclick = saveBehaviorRules;
    const rulesReload = $('#shim-rules-reload-btn');
    if (rulesReload) rulesReload.onclick = () => renderBehaviorTab();

    $$('.shim-intro-tab').forEach((btn) => {
      btn.onclick = () => {
        st.introspectTab = btn.dataset.introTab;
        renderIntrospectTable();
      };
    });
    const introSearch = $('#shim-intro-search');
    if (introSearch) {
      introSearch.oninput = () => {
        st.introspectQuery = introSearch.value;
        renderIntrospectTable();
      };
    }

    const traceKind = $('#shim-trace-kind');
    if (traceKind) {
      traceKind.onchange = () => {
        st.traceKindFilter = traceKind.value;
        st.selectedTraceIndex = 0;
        renderTracesPanel();
      };
    }
    const traceLimit = $('#shim-trace-limit');
    if (traceLimit) {
      traceLimit.onchange = async () => {
        st.traceLimit = Number(traceLimit.value) || 50;
        const res = await shimApi(`behavior/traces?limit=${st.traceLimit}`).catch(() => ({ traces: [] }));
        st.traces = res.traces || [];
        st.selectedTraceIndex = 0;
        renderTracesPanel();
      };
    }
    const traceRefresh = $('#shim-trace-refresh');
    if (traceRefresh) {
      traceRefresh.onclick = async () => {
        const res = await shimApi(`behavior/traces?limit=${st.traceLimit}`).catch((err) => {
          toast(`刷新轨迹失败：${err.message}`, true);
          return null;
        });
        if (res) {
          st.traces = res.traces || [];
          renderTracesPanel();
        }
      };
    }

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && st.drawerPluginId) closeSchemaDrawer();
    });
  }

  return {
    refresh,
    setSubTab,
    openSchemaDrawer,
    closeSchemaDrawer,
  };
}
