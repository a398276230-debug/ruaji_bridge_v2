/**
 * core/hermes-command-map.js — Hermes 原生与插件斜杠命令统一映射、命名折算、冲突优先级与权限分级
 *
 * 对齐 Telegram → Hermes 的命令映射契约：
 *   1. Telegram 菜单将连字符 `-` 转为下划线 `_`（如 `/refresh_prompts`、`/ctx_flush`），
 *      Hermes 入站通过 `normalize_command_name` 统一折算回连字符（`refresh-prompts`、`ctx-flush`）。
 *   2. QQ 桥接三级优先级：
 *      Tier 1: QQ 桥接本地命令（COMMANDS：/new、/model、/stop、/see、/approve、/pi、好感/画像/表情等）优先；
 *      Tier 2: Unified Host 垫片动态插件命令（/api/v1/commands）；
 *      Tier 3: Hermes 原生与插件/上下文引擎指令（GET /api/commands 动态发现 + 静态兜底表）。
 *   3. 权限门禁：
 *      - 普通群友（member）一律拒绝触发任何 Hermes 原生/管理指令；
 *      - 管理员（admin）默认拒绝，仅在显式列入 identity.adminCommands（或 identity.hermesAdminCommands）
 *        且命令与参数均属于会话级安全子集（permission !== 'owner'）时放行；
 *      - 主人（owner）可执行全部受支持的 Hermes 指令。
 */

const WRITE_VERBS = new Set(['approve', 'apply', 'reject', 'deny', 'drop', 'approval', 'mode', 'pause', 'resume', 'reset']);

/**
 * 与 OpenAiCompatibleAdapter.getChatScopeKey 同口径的稳定对话作用域键
 */
export function deriveHermesScopeKey(executionKey) {
  const match = /^(group|private)_([1-9]\d{0,19})$/.exec(String(executionKey ?? '').trim());
  return match ? `qq:${match[1]}:${match[2]}` : null;
}

/**
 * 折算斜杠命令词：剥除前导 `/`、剥除 `@bot` 后缀、转小写并将 `_` 统一折算为 `-`
 */
export function normalizeHermesCommandName(rawToken) {
  const head = String(rawToken ?? '')
    .trim()
    .replace(/^\/+/, '')
    .split(/\s+/, 1)[0]
    .split('@', 1)[0]
    .trim()
    .toLowerCase();
  return head.replace(/_/g, '-');
}

/**
 * 解析整条斜杠输入为 `{ rawName, normalizedName, args }`
 */
export function splitSlashCommand(cmdText) {
  const trimmed = String(cmdText ?? '').trim();
  if (!trimmed.startsWith('/')) return null;
  const body = trimmed.replace(/^\/+/, '').trim();
  if (!body) return null;
  const spaceIdx = body.search(/\s/);
  const head = spaceIdx < 0 ? body : body.slice(0, spaceIdx);
  const args = spaceIdx < 0 ? '' : body.slice(spaceIdx + 1).trim();
  const normalizedName = normalizeHermesCommandName(head);
  if (!normalizedName) return null;
  return { rawName: head, normalizedName, args };
}

/**
 * 由桥接本地接管或不支持在无状态 HTTP 桥接侧直接透传的 Hermes 命令说明
 */
export const BRIDGE_UNSUPPORTED_HERMES_HINTS = Object.freeze({
  topic: '该指令（/topic）仅用于原生多话题会话通道；QQ 桥接请使用 /new 管理会话。',
  sethome: '该指令（/sethome）仅用于原生消息适配器绑定通知频道；QQ 桥接由配置文件管理目标。',
  mute: '该指令（/mute）仅用于原生消息适配器静音控制；QQ 桥接请使用群白名单或冷暴力指令。',
  voice: '该指令（/voice）仅用于本地语音播放/录音通道，不支持通过 HTTP API 桥接执行。',
  branch: '该指令（/branch）依赖原生子话题/线程派生；QQ 桥接开启新分支请使用 /new。',
  fork: '该指令（/fork）依赖原生子话题/线程派生；QQ 桥接开启新分支请使用 /new。',
  resume: 'QQ 桥接的会话 ID 由桥接侧按日轮转与 /new 维护，不支持直接透传 /resume 切换底层路由（查看外部会话可用 /pi）。',
  start: '该指令（/start）为平台握手探测指令，无需手动执行。',
});

/**
 * Hermes 尚未重启暴露 GET /api/commands 时的静态兜底目录（网关上线后由动态目录覆盖并扩展）
 */
const FALLBACK_CATALOG_ROWS = [
  // Session & Context
  { name: 'refresh-prompts', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'status', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'context', aliases: ['ctx'], permission: 'admin', source: 'builtin' },
  { name: 'compress', aliases: ['compact'], permission: 'admin', source: 'builtin' },
  { name: 'title', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'agents', aliases: ['tasks'], permission: 'admin', source: 'builtin' },
  { name: 'usage', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'insights', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'bundles', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'skills', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'memory', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'platforms', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'help', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'whoami', aliases: [], permission: 'admin', source: 'builtin' },
  { name: 'version', aliases: ['v'], permission: 'admin', source: 'builtin' },
  { name: 'profile', aliases: [], permission: 'owner', source: 'builtin' },
  // Owner-only control / config / system commands
  { name: 'reload', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'pause', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'restart', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'update', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'autoprune', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'personality', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'reasoning', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'fast', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'verbose', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'footer', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'busy', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'yolo', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'approvals', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'debug', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'billing', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'save', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'diff', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'rollback', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'discard', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'kanban', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'goal', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'loop', aliases: [], permission: 'owner', source: 'builtin' },
  { name: 'curator', aliases: [], permission: 'owner', source: 'builtin' },
  // PiMC Context Engine commands
  { name: 'ctx-status', aliases: [], permission: 'admin', source: 'context_engine' },
  { name: 'ctx-inspect', aliases: [], permission: 'admin', source: 'context_engine' },
  { name: 'ctx-flush', aliases: [], permission: 'admin', source: 'context_engine' },
  { name: 'ctx-dream', aliases: [], permission: 'owner', source: 'context_engine' },
  { name: 'ctx-embed', aliases: [], permission: 'owner', source: 'context_engine' },
  { name: 'ctx-recomp', aliases: [], permission: 'owner', source: 'context_engine' },
  { name: 'ctx-wrapup', aliases: [], permission: 'owner', source: 'context_engine' },
];

/**
 * 将 GET /api/commands 返回的目录（与静态兜底项合并）索引为 Map<normalizedAliasOrName, entry>
 */
export function indexHermesCommands(dynamicRows = []) {
  const map = new Map();
  const register = (row) => {
    if (!row || typeof row.name !== 'string') return;
    const canonical = normalizeHermesCommandName(row.name);
    if (!canonical) return;
    const entry = {
      name: canonical,
      aliases: Array.isArray(row.aliases) ? row.aliases.map(normalizeHermesCommandName).filter(Boolean) : [],
      permission: row.permission === 'owner' ? 'owner' : 'admin',
      source: row.source || 'builtin',
      apiSupported: row.api_supported !== false && !(canonical in BRIDGE_UNSUPPORTED_HERMES_HINTS),
      description: row.description || '',
    };
    map.set(canonical, entry);
    for (const alias of entry.aliases) {
      if (!map.has(alias)) map.set(alias, entry);
    }
    if (typeof row.telegram_name === 'string' && row.telegram_name) {
      const tgNorm = normalizeHermesCommandName(row.telegram_name);
      if (tgNorm && !map.has(tgNorm)) map.set(tgNorm, entry);
    }
  };

  for (const row of FALLBACK_CATALOG_ROWS) register(row);
  for (const row of Array.isArray(dynamicRows) ? dynamicRows : []) register(row);
  return map;
}

/**
 * 判断某次具体调用所需的最低角色（参数级提权收口，防止管理员通过子参数越权）
 * @returns {'admin' | 'owner'}
 */
export function requiredRoleForHermesInvocation(entry, args = '') {
  if (!entry || entry.permission === 'owner') return 'owner';
  const trimmed = String(args ?? '').trim();
  const firstWord = trimmed ? trimmed.split(/\s+/, 1)[0].toLowerCase() : '';

  if (entry.name === 'refresh-prompts') {
    if (!trimmed || ['here', 'current', 'session', '--here', '--current', 'help', '--help', '-h', '?'].includes(firstWord)) {
      return 'admin';
    }
    // `all` / `--all` / `--session <id>` 跨会话刷新严格仅限主人
    return 'owner';
  }
  if (['skills', 'memory', 'platforms', 'usage'].includes(entry.name) && firstWord && WRITE_VERBS.has(firstWord)) {
    return 'owner';
  }
  return 'admin';
}

/**
 * 校验 QQ 调用者是否有权执行某条 Hermes 斜杠指令：
 * - 普通群友（member）：一律禁止；
 * - 主人（owner）：允许；
 * - 管理员（admin）：仅当所需角色为 admin，且该命令在 identity.adminCommands 或 identity.hermesAdminCommands 显式授权时允许。
 */
export function canUseHermesCommand(role, entry, args = '', identity = {}) {
  if (role === 'owner') return true;
  if (role !== 'admin' || !entry) return false;
  if (requiredRoleForHermesInvocation(entry, args) === 'owner') return false;

  const slashId = `/${entry.name}`;
  const underscoreId = `/${entry.name.replace(/-/g, '_')}`;
  const grants = [
    ...(Array.isArray(identity?.adminCommands) ? identity.adminCommands : []),
    ...(Array.isArray(identity?.hermesAdminCommands) ? identity.hermesAdminCommands : []),
  ];
  return grants.includes(slashId) || grants.includes(underscoreId) || grants.includes('hermes:session');
}
