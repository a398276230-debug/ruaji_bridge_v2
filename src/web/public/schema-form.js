/**
 * web/public/schema-form.js — AstrBot `_conf_schema.json` 通用动态表单渲染器（原生 ESM，无构建）
 *
 * 纯数据驱动，零插件名硬编码。完整覆盖 AstrBot v4 Schema 规范：
 *   - invisible: true                隐藏不渲染，保存时原样保留原值
 *   - condition: { key: val }        响应式显隐联动（支持同级键与点分根路径）
 *   - type: bool                     Switch 拨动开关
 *   - type: int / float              数字输入框（支持 min/max/step；含 slider 时双绑 Range + Number）
 *   - type: string / int + options   <select> 下拉（优先 option_labels / labels 展示名）
 *   - _special: select_*             动态渲染 specialOptions（含「跟随全局默认」首项）
 *   - 敏感字段 (password/token/...)  密码掩码输入，不回显明文与 __UNCHANGED__
 *   - type: text                     自动增高 textarea；_upgrade_notice 等 obvious_hint 渲染 Callout 横幅
 *   - type: list                     Tag 胶囊编辑器（回车添加、逐项删除、多行粘贴批量导入）
 *   - type: object + items           可折叠分组卡片（支持多层递归嵌套）
 *   - type: template_list            多态模板条目列表（按模板动态增删排序与子表单）
 *   - type: dict / file              JSON 对象编辑器 / 文件路径输入
 *   - lockedFields[path]             只读禁用 + 线性锁形 SVG 图标 + 锁定说明
 */

/**
 * 与后端 astr/astrbot_shim_v2/transport/contracts.py:confidential 对齐的敏感字段识别。
 * @param {string} name
 * @returns {boolean}
 */
export function isSensitiveFieldKey(name) {
  const snake = String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();
  if (!snake) return false;
  if (
    snake.endsWith('_env')
    || snake.endsWith('_masked')
    || snake === 'has_key'
    || snake === 'dedupe_key'
    || snake === 'plugin_key'
    || snake === 'key'
  ) {
    return false;
  }
  const exact = new Set([
    'token', 'password', 'passwd', 'secret', 'authorization', 'credential', 'credentials', 'cookie',
  ]);
  if (exact.has(snake)) return true;
  for (const item of exact) {
    if (item !== 'token' && snake.endsWith(`_${item}`)) return true;
  }
  return /(^|_)(?:api_?keys?|access_token|auth_token|bearer_token|refresh_token|csrf_token|oauth_token|session_token|id_token|bot_token|webhook_token|private_key|secret_key)(?:$|_)/.test(snake);
}

/**
 * 推导 _special 字段应读取 specialOptions 中的哪个键。
 * @param {object} field
 * @returns {string|null}
 */
export function resolveSpecialOptionsKey(field) {
  if (!field || typeof field !== 'object') return null;
  const raw = typeof field._special === 'string' ? field._special.trim() : '';
  if (!raw) return null;
  if (raw === 'select_provider' && field.providerCapability) {
    const capMap = {
      chat: 'select_provider',
      chat_completion: 'select_provider',
      embedding: 'select_embedding_provider',
      rerank: 'select_rerank_provider',
      stt: 'select_stt_provider',
      speech_to_text: 'select_stt_provider',
      tts: 'select_tts_provider',
      text_to_speech: 'select_tts_provider',
    };
    return capMap[field.providerCapability] || raw;
  }
  return raw;
}

/**
 * 递归按 Schema 展开默认值（用于重置或 template_list 新增条目）。
 * @param {Record<string, object>} schema
 * @returns {Record<string, any>}
 */
export function collectSchemaDefaults(schema) {
  const out = {};
  if (!schema || typeof schema !== 'object') return out;
  for (const [key, field] of Object.entries(schema)) {
    if (!field || typeof field !== 'object') continue;
    const type = field.type;
    if (type === 'object') {
      const base = collectSchemaDefaults(field.items || {});
      if (field.default && typeof field.default === 'object' && !Array.isArray(field.default)) {
        out[key] = { ...base, ...cloneJson(field.default) };
      } else {
        out[key] = base;
      }
    } else if ('default' in field && field.default !== undefined) {
      out[key] = cloneJson(field.default);
    } else if (type === 'bool') {
      out[key] = false;
    } else if (type === 'int' || type === 'float') {
      out[key] = 0;
    } else if (type === 'list' || type === 'template_list') {
      out[key] = [];
    } else if (type === 'dict') {
      out[key] = {};
    } else {
      out[key] = '';
    }
  }
  return out;
}

/**
 * 判断 schema condition 在当前表单状态下是否成立。
 * 支持同级键、点分根路径、单值匹配与数组候选匹配。
 * @param {Record<string, any>|null|undefined} condition
 * @param {Record<string, any>} rootValues
 * @param {Record<string, any>} scopeValues
 * @returns {boolean}
 */
export function evaluateCondition(condition, rootValues, scopeValues) {
  if (!condition || typeof condition !== 'object') return true;
  for (const [depPath, expected] of Object.entries(condition)) {
    const actual = resolveDependencyValue(depPath, rootValues, scopeValues);
    if (Array.isArray(expected)) {
      if (!expected.some((candidate) => looseEqual(actual, candidate))) return false;
    } else if (!looseEqual(actual, expected)) {
      return false;
    }
  }
  return true;
}

function resolveDependencyValue(depPath, rootValues, scopeValues) {
  if (scopeValues && Object.prototype.hasOwnProperty.call(scopeValues, depPath)) {
    return scopeValues[depPath];
  }
  if (!depPath.includes('.')) {
    return rootValues && Object.prototype.hasOwnProperty.call(rootValues, depPath)
      ? rootValues[depPath]
      : undefined;
  }
  let cursor = rootValues;
  for (const seg of depPath.split('.')) {
    if (cursor == null || typeof cursor !== 'object') return undefined;
    cursor = cursor[seg];
  }
  return cursor;
}

function looseEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'boolean' || typeof b === 'boolean') {
    return String(a).toLowerCase() === String(b).toLowerCase();
  }
  if (typeof a === 'number' || typeof b === 'number') {
    return Number(a) === Number(b) && String(a) !== '' && String(b) !== '';
  }
  return false;
}

function cloneJson(value) {
  if (value == null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

function getByPath(obj, dottedPath) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (!dottedPath) return obj;
  let cur = obj;
  for (const part of dottedPath.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function setByPath(obj, dottedPath, value) {
  const parts = dottedPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!cur[part] || typeof cur[part] !== 'object' || Array.isArray(cur[part])) {
      cur[part] = {};
    }
    cur = cur[part];
  }
  cur[parts[parts.length - 1]] = value;
}

function makeSvgIcon(symbolId, cls = 'shim-icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${symbolId}`);
  svg.appendChild(use);
  return svg;
}

function isCalloutNoticeField(key, field) {
  if (!field || typeof field !== 'object') return false;
  if (field._special === 'notice') return true;
  if (field.type !== 'text') return false;
  if (key === '_upgrade_notice' || key === '_up_notice') return true;
  return key.startsWith('_') && field.obvious_hint === true;
}

function isSectionHeaderField(key, field) {
  if (!field || typeof field !== 'object') return false;
  return field.type === 'string' && key.startsWith('_') && key.endsWith('_section_header');
}

function getSliderSpec(field) {
  if (!field || typeof field !== 'object') return null;
  if (!field.slider || typeof field.slider !== 'object') return null;
  const min = Number(field.slider.min);
  const max = Number(field.slider.max);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return null;
  const step = Number(field.slider.step);
  return {
    min,
    max,
    step: Number.isFinite(step) && step > 0 ? step : (field.type === 'int' ? 1 : 0.1),
  };
}

function autoResizeTextarea(el) {
  if (!el) return;
  el.style.height = 'auto';
  const next = Math.min(320, Math.max(76, el.scrollHeight + 4));
  el.style.height = `${next}px`;
}

/**
 * 渲染 AstrBot `_conf_schema.json` 动态表单。
 *
 * @param {Record<string, object>} schema         标准化 Schema 定义
 * @param {Record<string, any>} values            当前值对象
 * @param {Record<string, {value:any, reason:string}>} lockedFields  总设置层锁定的只读字段映射
 * @param {Record<string, Array<{value:string, label:string}>>} specialOptions  动态下拉候选
 * @param {object} [options]
 * @param {HTMLElement} [options.container]       可选宿主容器（传入时自动清空并挂载）
 * @param {(values: object, dirty: boolean) => void} [options.onChange]
 * @returns {{ element: HTMLElement, getValues: () => object, setFilter: (q: string) => void, isDirty: () => boolean, destroy: () => void }}
 */
export function renderAstrBotSchemaForm(
  schema = {},
  values = {},
  lockedFields = {},
  specialOptions = {},
  options = {},
) {
  const safeSchema = schema && typeof schema === 'object' ? schema : {};
  const safeLocked = lockedFields && typeof lockedFields === 'object' ? lockedFields : {};
  const safeSpecial = specialOptions && typeof specialOptions === 'object' ? specialOptions : {};

  // 状态深拷贝：未渲染的 invisible 字段、未知附加键都保存在 draft 中，保存时绝不丢弃
  const initialDraft = cloneJson(values && typeof values === 'object' ? values : {});
  const draft = cloneJson(initialDraft);
  const initialSnapshot = JSON.stringify(initialDraft);

  // 确保锁定字段在 draft 中为权威值
  for (const [lockPath, lockInfo] of Object.entries(safeLocked)) {
    if (lockInfo && 'value' in lockInfo) {
      setByPath(draft, lockPath, cloneJson(lockInfo.value));
    }
  }

  let dirty = false;
  let currentFilter = '';
  const conditionTrackers = [];
  const searchableNodes = [];
  const groupNodes = [];
  let destroyed = false;

  const root = document.createElement('div');
  root.className = 'sf-root';

  const emptyNotice = document.createElement('p');
  emptyNotice.className = 'empty sf-filter-empty';
  emptyNotice.textContent = '没有匹配当前筛选条件的配置项';
  emptyNotice.hidden = true;

  function notifyChange() {
    if (destroyed) return;
    dirty = JSON.stringify(draft) !== initialSnapshot;
    refreshConditions();
    if (typeof options.onChange === 'function') {
      options.onChange(getValues(), dirty);
    }
  }

  function refreshConditions() {
    for (let i = conditionTrackers.length - 1; i >= 0; i--) {
      const tracker = conditionTrackers[i];
      if (!tracker.element.isConnected && root.isConnected) {
        conditionTrackers.splice(i, 1);
        continue;
      }
      const scopeValues = tracker.scopePath ? getByPath(draft, tracker.scopePath) : draft;
      const visible = evaluateCondition(tracker.condition, draft, scopeValues);
      tracker.element.dataset.condHidden = visible ? '0' : '1';
      applyNodeVisibility(tracker.element);
    }
  }

  function applyNodeVisibility(el) {
    const condHidden = el.dataset.condHidden === '1';
    const filterHidden = el.dataset.filterHidden === '1';
    el.hidden = condHidden || filterHidden;
  }

  function applyFilter(query) {
    currentFilter = String(query ?? '').trim().toLowerCase();
    let visibleCount = 0;

    for (const item of searchableNodes) {
      const matched = !currentFilter || item.searchText.includes(currentFilter);
      item.element.dataset.filterHidden = matched ? '0' : '1';
      applyNodeVisibility(item.element);
      if (matched && item.element.dataset.condHidden !== '1') {
        visibleCount += 1;
      }
    }

    // 自底向上更新分组显隐：任意可见子项存在即显示分组
    for (let i = groupNodes.length - 1; i >= 0; i--) {
      const group = groupNodes[i];
      if (!currentFilter) {
        group.element.dataset.filterHidden = '0';
        applyNodeVisibility(group.element);
        continue;
      }
      const groupSelfMatch = group.searchText.includes(currentFilter);
      if (groupSelfMatch) {
        // 组标题命中时展开并显示组内所有受条件允许的子项
        group.element.dataset.filterHidden = '0';
        group.element.open = true;
        for (const child of group.directChildren) {
          child.dataset.filterHidden = '0';
          applyNodeVisibility(child);
        }
        applyNodeVisibility(group.element);
        visibleCount += 1;
        continue;
      }
      const hasVisibleChild = group.directChildren.some(
        (child) => child.dataset.filterHidden !== '1' && child.dataset.condHidden !== '1',
      );
      group.element.dataset.filterHidden = hasVisibleChild ? '0' : '1';
      if (hasVisibleChild) group.element.open = true;
      applyNodeVisibility(group.element);
    }

    emptyNotice.hidden = !currentFilter || visibleCount > 0;
  }

  function buildSearchText(key, field, path) {
    return [
      key,
      path,
      field?.description,
      field?.hint,
      Array.isArray(field?.options) ? field.options.join(' ') : '',
      Array.isArray(field?.labels) ? field.labels.join(' ') : '',
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
  }

  function renderFieldsInto(container, fieldSchema, scopePath, depth, valueGetter, valueSetter) {
    const renderedChildren = [];
    for (const [key, field] of Object.entries(fieldSchema || {})) {
      if (!field || typeof field !== 'object') continue;
      if (field.invisible === true) {
        // invisible: true 不渲染，原值留在 draft 中原样保留
        continue;
      }
      const fieldPath = scopePath ? `${scopePath}.${key}` : key;
      const node = renderFieldNode(key, field, fieldPath, scopePath, depth, valueGetter, valueSetter);
      if (!node) continue;
      container.appendChild(node);
      renderedChildren.push(node);
    }
    return renderedChildren;
  }

  function renderFieldNode(key, field, fieldPath, scopePath, depth, valueGetter, valueSetter) {
    const type = field.type || 'string';
    const lockInfo = safeLocked[fieldPath] || null;
    const isLocked = Boolean(lockInfo);
    const currentValue = valueGetter(key, field);

    // 1. 嵌套 object 分组卡片
    if (type === 'object' && field.items && typeof field.items === 'object') {
      const details = document.createElement('details');
      details.className = `sf-group sf-depth-${Math.min(depth, 3)}`;
      details.dataset.fieldPath = fieldPath;
      details.open = depth === 0;

      const summary = document.createElement('summary');
      summary.className = 'sf-group-head';

      const chevron = makeSvgIcon('i-chevron', 'shim-icon sf-chevron');
      const titleWrap = document.createElement('div');
      titleWrap.className = 'sf-group-title-wrap';

      const titleRow = document.createElement('div');
      titleRow.className = 'sf-group-title-row';
      const title = document.createElement('span');
      title.className = 'sf-group-title';
      title.textContent = field.description || key;
      const keyCode = document.createElement('code');
      keyCode.className = 'sf-key-code';
      keyCode.textContent = key;
      const visibleItemCount = Object.values(field.items).filter((f) => f && f.invisible !== true).length;
      const countBadge = document.createElement('span');
      countBadge.className = 'sf-count-pill';
      countBadge.textContent = `${visibleItemCount} 项`;

      titleRow.append(title, keyCode, countBadge);
      titleWrap.appendChild(titleRow);

      if (field.hint) {
        const hint = document.createElement('div');
        hint.className = 'sf-group-hint';
        hint.textContent = field.hint;
        titleWrap.appendChild(hint);
      }

      summary.append(chevron, titleWrap);
      details.appendChild(summary);

      const body = document.createElement('div');
      body.className = 'sf-group-body';

      const ensureObj = () => {
        const existing = valueGetter(key, field);
        if (existing && typeof existing === 'object' && !Array.isArray(existing)) return existing;
        const fresh = collectSchemaDefaults(field.items);
        valueSetter(key, fresh);
        return fresh;
      };

      const childNodes = renderFieldsInto(
        body,
        field.items,
        fieldPath,
        depth + 1,
        (childKey, childField) => {
          const obj = ensureObj();
          return childKey in obj ? obj[childKey] : childField.default;
        },
        (childKey, childVal) => {
          const obj = ensureObj();
          obj[childKey] = childVal;
          valueSetter(key, obj);
        },
      );
      details.appendChild(body);

      if (field.condition) {
        conditionTrackers.push({ element: details, condition: field.condition, scopePath });
      }
      groupNodes.push({
        element: details,
        searchText: buildSearchText(key, field, fieldPath),
        directChildren: childNodes,
      });
      return details;
    }

    // 2. 分区视觉标题（如 _xxx_section_header）
    if (isSectionHeaderField(key, field)) {
      const divider = document.createElement('div');
      divider.className = 'sf-section-divider';
      divider.dataset.fieldPath = fieldPath;
      const title = document.createElement('div');
      title.className = 'sf-section-divider-title';
      title.textContent = String(field.description || key).replace(/[═─-]{3,}/g, '').trim() || key;
      divider.appendChild(title);
      if (field.hint) {
        const hint = document.createElement('p');
        hint.className = 'sf-field-hint';
        hint.textContent = field.hint;
        divider.appendChild(hint);
      }
      if (field.condition) {
        conditionTrackers.push({ element: divider, condition: field.condition, scopePath });
      }
      searchableNodes.push({ element: divider, searchText: buildSearchText(key, field, fieldPath) });
      return divider;
    }

    // 3. Callout 信息横幅（_upgrade_notice 等 obvious_hint text）
    if (isCalloutNoticeField(key, field)) {
      const callout = document.createElement('div');
      callout.className = 'sf-callout';
      callout.dataset.fieldPath = fieldPath;

      const iconWrap = document.createElement('div');
      iconWrap.className = 'sf-callout-icon';
      iconWrap.appendChild(makeSvgIcon('i-info', 'shim-icon'));

      const content = document.createElement('div');
      content.className = 'sf-callout-body';
      const title = document.createElement('div');
      title.className = 'sf-callout-title';
      title.textContent = field.description || key;
      const text = document.createElement('p');
      text.className = 'sf-callout-text';
      text.textContent = String(currentValue ?? field.default ?? '');
      content.append(title, text);
      if (field.hint) {
        const hint = document.createElement('p');
        hint.className = 'sf-callout-hint';
        hint.textContent = field.hint;
        content.appendChild(hint);
      }

      callout.append(iconWrap, content);
      if (field.condition) {
        conditionTrackers.push({ element: callout, condition: field.condition, scopePath });
      }
      searchableNodes.push({ element: callout, searchText: buildSearchText(key, field, fieldPath) });
      return callout;
    }

    // 4. 常规字段行容器
    const wrapper = document.createElement('div');
    wrapper.className = `sf-field sf-type-${type}${isLocked ? ' is-locked' : ''}`;
    wrapper.dataset.fieldPath = fieldPath;

    const header = document.createElement('div');
    header.className = 'sf-field-head';

    const labelRow = document.createElement('div');
    labelRow.className = 'sf-field-label-row';
    const labelText = document.createElement('span');
    labelText.className = 'sf-field-label';
    labelText.textContent = field.description || key;
    const keyTag = document.createElement('code');
    keyTag.className = 'sf-key-code';
    keyTag.textContent = key;
    labelRow.append(labelText, keyTag);

    if (isLocked) {
      const lockBadge = document.createElement('span');
      lockBadge.className = 'sf-lock-badge';
      lockBadge.title = lockInfo.reason || '此配置由总设置层锁定';
      lockBadge.append(makeSvgIcon('i-lock', 'shim-icon sf-lock-icon'));
      const lockTxt = document.createElement('span');
      lockTxt.textContent = lockInfo.reason || '总设置锁定';
      lockBadge.appendChild(lockTxt);
      labelRow.appendChild(lockBadge);
    }

    header.appendChild(labelRow);

    const controlSlot = document.createElement('div');
    controlSlot.className = 'sf-control';

    const effectiveValue = isLocked && 'value' in lockInfo ? lockInfo.value : currentValue;

    if (type === 'bool') {
      wrapper.classList.add('sf-field-inline');
      const sw = document.createElement('label');
      sw.className = 'switch';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = Boolean(effectiveValue);
      input.disabled = isLocked;
      input.setAttribute('aria-label', field.description || key);
      input.addEventListener('change', () => {
        valueSetter(key, input.checked);
        notifyChange();
      });
      const track = document.createElement('span');
      track.className = 'switch-track';
      track.setAttribute('aria-hidden', 'true');
      const stateText = document.createElement('span');
      stateText.className = 'sf-switch-state';
      stateText.textContent = input.checked ? '已开启' : '已关闭';
      input.addEventListener('change', () => {
        stateText.textContent = input.checked ? '已开启' : '已关闭';
      });
      sw.append(input, track, stateText);
      controlSlot.appendChild(sw);
    } else if (type === 'template_list') {
      renderTemplateListControl(controlSlot, key, field, fieldPath, effectiveValue, isLocked, depth, valueSetter);
    } else if (type === 'list') {
      renderListTagControl(controlSlot, key, field, effectiveValue, isLocked, valueSetter);
    } else if (type === 'dict') {
      renderDictControl(controlSlot, key, field, effectiveValue, isLocked, valueSetter);
    } else if (resolveSpecialOptionsKey(field)) {
      renderSpecialSelectControl(controlSlot, key, field, effectiveValue, isLocked, valueSetter);
    } else if (Array.isArray(field.options) && field.options.length > 0 && (type === 'string' || type === 'int')) {
      renderOptionsSelectControl(controlSlot, key, field, effectiveValue, isLocked, valueSetter);
    } else if (type === 'int' || type === 'float') {
      renderNumberOrSliderControl(controlSlot, key, field, effectiveValue, isLocked, valueSetter);
    } else if (type === 'text') {
      renderTextAreaControl(controlSlot, key, field, effectiveValue, isLocked, valueSetter);
    } else {
      renderStringControl(controlSlot, key, field, effectiveValue, isLocked, valueSetter);
    }

    wrapper.append(header, controlSlot);

    if (field.hint) {
      const hint = document.createElement('p');
      hint.className = field.obvious_hint ? 'sf-hint-callout' : 'sf-field-hint';
      hint.textContent = field.hint;
      wrapper.appendChild(hint);
    }

    if (field.condition) {
      conditionTrackers.push({ element: wrapper, condition: field.condition, scopePath });
    }
    searchableNodes.push({ element: wrapper, searchText: buildSearchText(key, field, fieldPath) });
    return wrapper;
  }

  function renderNumberOrSliderControl(slot, key, field, currentValue, isLocked, valueSetter) {
    const isInt = field.type === 'int';
    const sliderSpec = getSliderSpec(field);
    const numericVal = currentValue === '' || currentValue == null
      ? (field.default ?? 0)
      : Number(currentValue);
    const safeVal = Number.isFinite(numericVal) ? (isInt ? Math.trunc(numericVal) : numericVal) : 0;

    const parseNumeric = (raw) => {
      const n = Number(raw);
      if (!Number.isFinite(n)) return safeVal;
      return isInt ? Math.trunc(n) : n;
    };

    const numInput = document.createElement('input');
    numInput.type = 'number';
    numInput.className = 'sf-number-input';
    numInput.value = String(safeVal);
    numInput.step = isInt ? '1' : 'any';
    if (sliderSpec) {
      numInput.min = String(sliderSpec.min);
      numInput.max = String(sliderSpec.max);
    } else {
      if (field.min !== undefined) numInput.min = String(field.min);
      if (field.max !== undefined) numInput.max = String(field.max);
    }
    numInput.disabled = isLocked;
    numInput.setAttribute('aria-label', field.description || key);

    if (sliderSpec) {
      const row = document.createElement('div');
      row.className = 'sf-slider-row';

      const rangeInput = document.createElement('input');
      rangeInput.type = 'range';
      rangeInput.className = 'sf-range-input';
      rangeInput.min = String(sliderSpec.min);
      rangeInput.max = String(sliderSpec.max);
      rangeInput.step = String(sliderSpec.step);
      rangeInput.value = String(Math.min(sliderSpec.max, Math.max(sliderSpec.min, safeVal)));
      rangeInput.disabled = isLocked;
      rangeInput.setAttribute('aria-label', `${field.description || key} 滑块`);

      rangeInput.addEventListener('input', () => {
        const v = parseNumeric(rangeInput.value);
        numInput.value = String(v);
        valueSetter(key, v);
        notifyChange();
      });

      numInput.addEventListener('input', () => {
        if (numInput.value.trim() === '' || numInput.value === '-') return;
        const v = parseNumeric(numInput.value);
        rangeInput.value = String(Math.min(sliderSpec.max, Math.max(sliderSpec.min, v)));
        valueSetter(key, v);
        notifyChange();
      });

      const bounds = document.createElement('span');
      bounds.className = 'sf-slider-bounds';
      bounds.textContent = `${sliderSpec.min} – ${sliderSpec.max}`;

      row.append(rangeInput, numInput, bounds);
      slot.appendChild(row);
    } else {
      numInput.addEventListener('input', () => {
        if (numInput.value.trim() === '' || numInput.value === '-') return;
        valueSetter(key, parseNumeric(numInput.value));
        notifyChange();
      });
      slot.appendChild(numInput);
    }
  }

  function renderOptionsSelectControl(slot, key, field, currentValue, isLocked, valueSetter) {
    const select = document.createElement('select');
    select.className = 'sf-select';
    select.disabled = isLocked;
    select.setAttribute('aria-label', field.description || key);

    const optionsList = field.options || [];
    const labels = Array.isArray(field.labels) ? field.labels : [];
    const optLabels = field.option_labels && typeof field.option_labels === 'object' ? field.option_labels : null;
    const curStr = currentValue == null ? '' : String(currentValue);

    let matchedCurrent = false;
    optionsList.forEach((opt, idx) => {
      const optStr = String(opt);
      if (optStr === curStr) matchedCurrent = true;
      const el = document.createElement('option');
      el.value = optStr;
      el.textContent = (optLabels && optLabels[optStr]) || labels[idx] || optStr;
      select.appendChild(el);
    });

    if (curStr && !matchedCurrent) {
      const fallback = document.createElement('option');
      fallback.value = curStr;
      fallback.textContent = `${curStr} (当前值)`;
      select.appendChild(fallback);
    }
    select.value = curStr;

    select.addEventListener('change', () => {
      const raw = select.value;
      const val = field.type === 'int' ? parseInt(raw, 10) : raw;
      valueSetter(key, field.type === 'int' && Number.isNaN(val) ? 0 : val);
      notifyChange();
    });
    slot.appendChild(select);
  }

  function renderSpecialSelectControl(slot, key, field, currentValue, isLocked, valueSetter) {
    const specialKey = resolveSpecialOptionsKey(field);
    const candidates = Array.isArray(safeSpecial[specialKey]) ? safeSpecial[specialKey] : [];

    const select = document.createElement('select');
    select.className = 'sf-select';
    select.disabled = isLocked;
    select.setAttribute('aria-label', field.description || key);

    const curStr = currentValue == null ? '' : String(currentValue);
    let matchedCurrent = false;

    if (!candidates.length) {
      const def = document.createElement('option');
      def.value = '';
      def.textContent = '跟随全局默认';
      select.appendChild(def);
      if (curStr === '') matchedCurrent = true;
    } else {
      for (const opt of candidates) {
        const optVal = String(opt?.value ?? '');
        if (optVal === curStr) matchedCurrent = true;
        const el = document.createElement('option');
        el.value = optVal;
        el.textContent = String(opt?.label ?? optVal);
        select.appendChild(el);
      }
    }

    if (curStr && !matchedCurrent) {
      const custom = document.createElement('option');
      custom.value = curStr;
      custom.textContent = `${curStr} (自定义/未在池中)`;
      select.appendChild(custom);
    }
    select.value = curStr;

    select.addEventListener('change', () => {
      valueSetter(key, select.value);
      notifyChange();
    });

    const wrap = document.createElement('div');
    wrap.className = 'sf-special-wrap';
    wrap.appendChild(select);
    const badge = document.createElement('span');
    badge.className = 'sf-special-tag';
    badge.textContent = specialKey;
    wrap.appendChild(badge);
    slot.appendChild(wrap);
  }

  function renderStringControl(slot, key, field, currentValue, isLocked, valueSetter) {
    const sensitive = isSensitiveFieldKey(key);
    const input = document.createElement('input');
    input.type = sensitive ? 'password' : 'text';
    input.className = 'sf-text-input';
    input.disabled = isLocked;
    input.setAttribute('aria-label', field.description || key);

    if (sensitive) {
      const hasExisting = Boolean(currentValue);
      input.autocomplete = 'new-password';
      input.value = '';
      input.placeholder = hasExisting
        ? '已配置凭据（留空保持不变；不回显明文）'
        : '输入凭据（推荐通过环境变量管理）';
      const originalToken = hasExisting ? '__UNCHANGED__' : '';
      input.addEventListener('input', () => {
        const next = input.value;
        valueSetter(key, next === '' ? originalToken : next);
        notifyChange();
      });

      const wrap = document.createElement('div');
      wrap.className = 'sf-secret-wrap';
      wrap.appendChild(input);
      const note = document.createElement('span');
      note.className = 'sf-secret-note';
      note.append(
        makeSvgIcon('i-key', 'shim-icon'),
        document.createTextNode(hasExisting
          ? '已保存密钥（不回显明文；推荐优先使用环境变量 apiKeyEnv）'
          : '敏感凭据将掩码输入，推荐优先使用环境变量 apiKeyEnv'),
      );
      wrap.appendChild(note);
      slot.appendChild(wrap);
      return;
    }

    input.value = currentValue == null ? '' : String(currentValue);
    if (field.placeholder) input.placeholder = String(field.placeholder);
    input.addEventListener('input', () => {
      valueSetter(key, input.value);
      notifyChange();
    });
    slot.appendChild(input);
  }

  function renderTextAreaControl(slot, key, field, currentValue, isLocked, valueSetter) {
    const sensitive = isSensitiveFieldKey(key);
    if (sensitive) {
      renderStringControl(slot, key, field, currentValue, isLocked, valueSetter);
      return;
    }
    const ta = document.createElement('textarea');
    ta.className = 'sf-textarea';
    ta.rows = 3;
    ta.disabled = isLocked;
    ta.setAttribute('aria-label', field.description || key);
    ta.value = currentValue == null ? '' : String(currentValue);
    ta.addEventListener('input', () => {
      autoResizeTextarea(ta);
      valueSetter(key, ta.value);
      notifyChange();
    });
    slot.appendChild(ta);
    queueMicrotask(() => autoResizeTextarea(ta));
  }

  function renderListTagControl(slot, key, field, currentValue, isLocked, valueSetter) {
    const items = Array.isArray(currentValue) ? cloneJson(currentValue) : [];

    const editor = document.createElement('div');
    editor.className = 'sf-tag-editor';

    const pillsWrap = document.createElement('div');
    pillsWrap.className = 'sf-tag-list';

    function syncTags() {
      pillsWrap.replaceChildren();
      if (!items.length) {
        const empty = document.createElement('span');
        empty.className = 'sf-tag-empty';
        empty.textContent = '空列表';
        pillsWrap.appendChild(empty);
        return;
      }
      items.forEach((item, idx) => {
        const pill = document.createElement('span');
        pill.className = 'sf-tag-pill';
        const txt = document.createElement('span');
        txt.className = 'sf-tag-text';
        txt.textContent = typeof item === 'object' ? JSON.stringify(item) : String(item);
        pill.appendChild(txt);
        if (!isLocked) {
          const rm = document.createElement('button');
          rm.type = 'button';
          rm.className = 'sf-tag-remove';
          rm.title = '移除此项';
          rm.setAttribute('aria-label', `移除 ${txt.textContent}`);
          rm.appendChild(makeSvgIcon('i-x', 'shim-icon'));
          rm.addEventListener('click', () => {
            items.splice(idx, 1);
            valueSetter(key, cloneJson(items));
            syncTags();
            notifyChange();
          });
          pill.appendChild(rm);
        }
        pillsWrap.appendChild(pill);
      });
    }

    function addEntries(rawText) {
      const parts = String(rawText ?? '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!parts.length) return;
      for (const p of parts) {
        items.push(p);
      }
      valueSetter(key, cloneJson(items));
      syncTags();
      notifyChange();
    }

    editor.appendChild(pillsWrap);

    if (!isLocked) {
      const inputRow = document.createElement('div');
      inputRow.className = 'sf-tag-input-row';

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'sf-tag-input';
      input.placeholder = '输入后按回车添加，支持多行粘贴批量导入';
      input.setAttribute('aria-label', `添加 ${field.description || key}`);

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (input.value.trim()) {
            addEntries(input.value);
            input.value = '';
          }
        }
      });

      input.addEventListener('paste', (e) => {
        const text = e.clipboardData?.getData('text') || '';
        if (text.includes('\n')) {
          e.preventDefault();
          addEntries(text);
          input.value = '';
        }
      });

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn sm ghost';
      addBtn.append(makeSvgIcon('i-plus', 'shim-icon'), document.createTextNode('添加'));
      addBtn.addEventListener('click', () => {
        if (input.value.trim()) {
          addEntries(input.value);
          input.value = '';
        }
      });

      inputRow.append(input, addBtn);
      editor.appendChild(inputRow);
    }

    syncTags();
    slot.appendChild(editor);
  }

  function renderDictControl(slot, key, field, currentValue, isLocked, valueSetter) {
    const wrap = document.createElement('div');
    wrap.className = 'sf-dict-wrap';
    const ta = document.createElement('textarea');
    ta.className = 'sf-textarea sf-mono';
    ta.rows = 4;
    ta.disabled = isLocked;
    ta.value = JSON.stringify(currentValue && typeof currentValue === 'object' ? currentValue : {}, null, 2);
    const err = document.createElement('p');
    err.className = 'sf-inline-err';
    err.hidden = true;
    ta.addEventListener('input', () => {
      try {
        const parsed = JSON.parse(ta.value || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('需要 JSON 对象');
        }
        err.hidden = true;
        valueSetter(key, parsed);
        notifyChange();
      } catch (e) {
        err.hidden = false;
        err.textContent = `JSON 格式错误: ${e.message}`;
      }
    });
    wrap.append(ta, err);
    slot.appendChild(wrap);
  }

  function renderTemplateListControl(slot, key, field, fieldPath, currentValue, isLocked, depth, valueSetter) {
    const templates = field.templates && typeof field.templates === 'object' ? field.templates : {};
    const templateKeys = Object.keys(templates);
    const list = Array.isArray(currentValue) ? cloneJson(currentValue) : [];

    const container = document.createElement('div');
    container.className = 'sf-tpl-list';

    const itemsBox = document.createElement('div');
    itemsBox.className = 'sf-tpl-items';

    function inferTemplateKey(entry) {
      if (entry && typeof entry === 'object' && entry.__template_key && templates[entry.__template_key]) {
        return entry.__template_key;
      }
      if (entry && typeof entry === 'object') {
        for (const tplKey of templateKeys) {
          const tplItems = templates[tplKey]?.items || {};
          if (Object.keys(tplItems).some((k) => k in entry)) return tplKey;
        }
      }
      return templateKeys[0] || '';
    }

    function commitList() {
      valueSetter(key, cloneJson(list));
      notifyChange();
    }

    function rerenderItems() {
      itemsBox.replaceChildren();
      if (!list.length) {
        const empty = document.createElement('p');
        empty.className = 'sf-tpl-empty';
        empty.textContent = '暂无模板条目，可在下方选择模板类型新增。';
        itemsBox.appendChild(empty);
        return;
      }

      list.forEach((entry, idx) => {
        const tplKey = inferTemplateKey(entry);
        const tpl = templates[tplKey] || { name: tplKey || '条目', items: {} };

        const card = document.createElement('div');
        card.className = 'sf-tpl-card';

        const cardHead = document.createElement('div');
        cardHead.className = 'sf-tpl-card-head';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'sf-tpl-card-title';
        const indexTag = document.createElement('span');
        indexTag.className = 'sf-count-pill';
        indexTag.textContent = `#${idx + 1}`;
        const tplName = document.createElement('strong');
        tplName.textContent = tpl.name || tplKey || '模板条目';
        const tplCode = document.createElement('code');
        tplCode.className = 'sf-key-code';
        tplCode.textContent = tplKey;
        titleWrap.append(indexTag, tplName, tplCode);

        const actions = document.createElement('div');
        actions.className = 'sf-tpl-actions';
        if (!isLocked) {
          const upBtn = document.createElement('button');
          upBtn.type = 'button';
          upBtn.className = 'btn mini ghost';
          upBtn.textContent = '上移';
          upBtn.disabled = idx === 0;
          upBtn.addEventListener('click', () => {
            if (idx <= 0) return;
            [list[idx - 1], list[idx]] = [list[idx], list[idx - 1]];
            commitList();
            rerenderItems();
          });

          const downBtn = document.createElement('button');
          downBtn.type = 'button';
          downBtn.className = 'btn mini ghost';
          downBtn.textContent = '下移';
          downBtn.disabled = idx === list.length - 1;
          downBtn.addEventListener('click', () => {
            if (idx >= list.length - 1) return;
            [list[idx], list[idx + 1]] = [list[idx + 1], list[idx]];
            commitList();
            rerenderItems();
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn mini ghost danger';
          delBtn.append(makeSvgIcon('i-trash', 'shim-icon'), document.createTextNode('删除'));
          delBtn.addEventListener('click', () => {
            list.splice(idx, 1);
            commitList();
            rerenderItems();
          });
          actions.append(upBtn, downBtn, delBtn);
        }

        cardHead.append(titleWrap, actions);
        card.appendChild(cardHead);

        const cardBody = document.createElement('div');
        cardBody.className = 'sf-tpl-card-body';

        if (!entry || typeof entry !== 'object') {
          list[idx] = { __template_key: tplKey };
        }
        renderFieldsInto(
          cardBody,
          tpl.items || {},
          `${fieldPath}.${idx}`,
          depth + 1,
          (subKey, subField) => (subKey in list[idx] ? list[idx][subKey] : subField.default),
          (subKey, subVal) => {
            list[idx][subKey] = subVal;
            if (tplKey) list[idx].__template_key = tplKey;
            commitList();
          },
        );

        card.appendChild(cardBody);
        itemsBox.appendChild(card);
      });
    }

    container.appendChild(itemsBox);

    if (!isLocked && templateKeys.length > 0) {
      const addBar = document.createElement('div');
      addBar.className = 'sf-tpl-add-bar';

      const tplSelect = document.createElement('select');
      tplSelect.className = 'sf-select';
      tplSelect.setAttribute('aria-label', '选择要新增的模板类型');
      for (const tplKey of templateKeys) {
        const opt = document.createElement('option');
        opt.value = tplKey;
        opt.textContent = templates[tplKey]?.name || tplKey;
        tplSelect.appendChild(opt);
      }

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn sm ghost';
      addBtn.append(makeSvgIcon('i-plus', 'shim-icon'), document.createTextNode('新增模板条目'));
      addBtn.addEventListener('click', () => {
        const chosen = tplSelect.value || templateKeys[0];
        const tpl = templates[chosen] || {};
        const created = {
          __template_key: chosen,
          ...collectSchemaDefaults(tpl.items || {}),
        };
        list.push(created);
        commitList();
        rerenderItems();
      });

      addBar.append(tplSelect, addBtn);
      container.appendChild(addBar);
    }

    rerenderItems();
    slot.appendChild(container);
  }

  // 顶层字段渲染
  const topKeys = Object.keys(safeSchema);
  if (!topKeys.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = '该插件未声明 _conf_schema.json 配置项。';
    root.appendChild(empty);
  } else {
    renderFieldsInto(
      root,
      safeSchema,
      '',
      0,
      (key, field) => (key in draft ? draft[key] : field.default),
      (key, val) => { draft[key] = val; },
    );
    root.appendChild(emptyNotice);
    refreshConditions();
  }

  if (options.container && typeof options.container.replaceChildren === 'function') {
    options.container.replaceChildren(root);
  }

  function getValues() {
    const out = cloneJson(draft);
    for (const [lockPath, lockInfo] of Object.entries(safeLocked)) {
      if (lockInfo && 'value' in lockInfo) {
        setByPath(out, lockPath, cloneJson(lockInfo.value));
      }
    }
    return out;
  }

  return {
    element: root,
    getValues,
    setFilter: applyFilter,
    isDirty: () => dirty,
    destroy: () => {
      destroyed = true;
      root.replaceChildren();
    },
  };
}
