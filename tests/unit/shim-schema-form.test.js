/**
 * tests/unit/shim-schema-form.test.js — AstrBot 动态 Schema 表单引擎与前端零 Emoji 约束单元测试
 *
 * 覆盖：
 *  1. 路径读写、默认值物化、敏感字段判定、条件表达式求值（标量/数组/嵌套路径/父子域）
 *  2. renderAstrBotSchemaForm 全字段渲染：string/text/int/float/bool/list/dict/object/template_list/
 *     options+labels/slider/editor_mode/invisible/condition/lockedFields/secret 密码掩码/
 *     upgrade_notice/_special(provider/persona)
 *  3. 使用仓库中三个真实插件的 _conf_schema.json 进行无错渲染与往返校验（只读）
 *  4. 新增前端文件（schema-form.js、shim-admin.js 及 index.html 垫片中心段）零彩色 Emoji 约束
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  renderAstrBotSchemaForm,
  evaluateCondition,
  isSensitiveFieldKey,
  resolveSpecialOptionsKey,
  collectSchemaDefaults,
} from '../../src/web/public/schema-form.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');

/**
 * 极简 DOM 桩（覆盖 schema-form.js 使用的 DOM API），无需额外依赖。
 */
function createFakeDocument() {
  class FakeClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    add(...names) { for (const n of names) if (n) this.set.add(n); }
    remove(...names) { for (const n of names) this.set.delete(n); }
    contains(name) { return this.set.has(name); }
    toggle(name, force) {
      if (force === undefined) {
        if (this.set.has(name)) { this.set.delete(name); return false; }
        this.set.add(name); return true;
      }
      if (force) this.set.add(name); else this.set.delete(name);
      return Boolean(force);
    }
    toString() { return [...this.set].join(' '); }
  }

  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.dataset = {};
      this.listeners = new Map();
      this.classList = new FakeClassList(this);
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.open = false;
      this.selected = false;
      this._value = '';
      this._textContent = '';
      this._innerHTML = '';
      this.type = '';
      this.placeholder = '';
      this.autocomplete = '';
      this.rows = 0;
      this.spellcheck = true;
      this.min = '';
      this.max = '';
      this.step = '';
      this.title = '';
      this.style = {};
      this.scrollHeight = 40;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur._isRoot) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get className() { return this.classList.toString(); }
    set className(v) {
      this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
    }
    get value() {
      if (this.tagName === 'SELECT' && this._value === '' && this.children.length) {
        const opt = this.children.find((c) => c.selected) || this.children[0];
        return opt ? opt.value : '';
      }
      return this._value;
    }
    set value(v) {
      this._value = String(v ?? '');
      if (this.tagName === 'SELECT') {
        for (const c of this.children) c.selected = (c.value === this._value);
      }
    }
    get textContent() {
      if (this.children.length) return this._textContent + this.children.map((c) => c.textContent).join('');
      return this._textContent;
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
      this.children = [];
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) { this._innerHTML = String(v ?? ''); }
    appendChild(child) {
      if (typeof child === 'string') {
        this._textContent += child;
        return child;
      }
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    setAttributeNS(_ns, k, v) { this.setAttribute(k, v); }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'class') this.className = v;
      if (k === 'type') this.type = String(v);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    addEventListener(evt, fn) {
      if (!this.listeners.has(evt)) this.listeners.set(evt, []);
      this.listeners.get(evt).push(fn);
    }
    dispatchEvent(evt) {
      const type = typeof evt === 'string' ? evt : evt.type;
      const list = this.listeners.get(type) || [];
      for (const fn of list) fn(typeof evt === 'string' ? { type, target: this } : evt);
    }
    click() { this.dispatchEvent('click'); }
    querySelectorAll(predicateOrSelector) {
      const out = [];
      const match = (el) => {
        if (typeof predicateOrSelector === 'function') return predicateOrSelector(el);
        const sel = String(predicateOrSelector).trim();
        if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
        if (sel.startsWith('[data-sf-path="') && sel.endsWith('"]')) {
          return el.dataset.sfPath === sel.slice(15, -2);
        }
        if (sel.startsWith('[data-field-path="') && sel.endsWith('"]')) {
          return el.dataset.fieldPath === sel.slice(18, -2);
        }
        return el.tagName === sel.toUpperCase();
      };
      const walk = (node) => {
        for (const c of node.children) {
          if (match(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  return {
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (text) => {
      const node = new FakeElement('#TEXT');
      node._textContent = String(text ?? '');
      return node;
    },
    createContainer: () => {
      const el = new FakeElement('div');
      el._isRoot = true;
      return el;
    },
  };
}

test('工具函数：敏感字段判定、_special 选项映射、默认值展开与条件求值', () => {
  assert.equal(isSensitiveFieldKey('apiKey'), true);
  assert.equal(isSensitiveFieldKey('access_token'), true);
  assert.equal(isSensitiveFieldKey('apiKeyEnv'), false);
  assert.equal(isSensitiveFieldKey('token_env'), false);
  assert.equal(isSensitiveFieldKey('max_tokens'), false);

  assert.equal(resolveSpecialOptionsKey({ _special: 'select_provider' }), 'select_provider');
  assert.equal(
    resolveSpecialOptionsKey({ _special: 'select_provider', providerCapability: 'embedding' }),
    'select_embedding_provider',
  );
  assert.equal(resolveSpecialOptionsKey({ _special: 'select_persona' }), 'select_persona');

  const root = { mode: 'hybrid', nested: { enabled: true, level: 2 } };
  assert.equal(evaluateCondition({ mode: 'hybrid' }, root, root), true);
  assert.equal(evaluateCondition({ mode: ['fast', 'hybrid'] }, root, root), true);
  assert.equal(evaluateCondition({ mode: 'off' }, root, root), false);
  assert.equal(evaluateCondition({ 'nested.enabled': true, 'nested.level': 2 }, root, root), true);
  assert.equal(evaluateCondition({ enabled: true }, root, root.nested), true);

  const defaults = collectSchemaDefaults({
    flag: { type: 'bool', default: true },
    group: {
      type: 'object',
      items: {
        score: { type: 'float', default: 0.7 },
        tags: { type: 'list', default: ['a'] },
      },
    },
  });
  assert.deepEqual(defaults, { flag: true, group: { score: 0.7, tags: ['a'] } });
});

test('renderAstrBotSchemaForm：全类型渲染、slider/condition/invisible/locked/secret/template_list/specialOptions', () => {
  const doc = createFakeDocument();
  const prevDoc = globalThis.document;
  globalThis.document = doc;

  try {
    const schema = {
      _upgrade_notice: {
        description: '升级提醒',
        hint: 'v2 配置已迁移到热重载模式',
        _special: 'notice',
      },
      mode: {
        description: '运行模式',
        type: 'string',
        options: ['simple', 'advanced'],
        labels: ['精简模式', '高级模式'],
        default: 'simple',
      },
      ratio: {
        description: '触发阈值',
        type: 'float',
        slider: { min: 0, max: 1, step: 0.05 },
        default: 0.5,
        condition: { mode: 'advanced' },
      },
      chat_provider: {
        description: '对话模型通道',
        type: 'string',
        _special: 'select_provider',
      },
      persona_name: {
        description: '绑定人格',
        type: 'string',
        _special: 'select_persona',
      },
      apiKey: {
        description: '远端密钥',
        type: 'string',
        default: '',
      },
      prompt_tpl: {
        description: '提示词模板',
        type: 'text',
        editor_mode: true,
        editor_language: 'markdown',
        default: 'hello',
      },
      internal_version: {
        description: '内部版本',
        type: 'int',
        invisible: true,
        default: 3,
      },
      tags: {
        description: '关键词列表',
        type: 'list',
        default: ['alpha'],
      },
      extra_map: {
        description: '扩展字典',
        type: 'dict',
        default: { k: 1 },
      },
      access_control: {
        description: '访问控制',
        type: 'object',
        items: {
          owner_ids: {
            description: '主人 QQ',
            type: 'list',
            default: ['3054039169'],
          },
          max_retry: {
            description: '最大重试',
            type: 'int',
            default: 2,
          },
        },
      },
      rules: {
        description: '自定义规则列表',
        type: 'template_list',
        templates: {
          keyword: {
            name: '关键词规则',
            items: {
              pattern: { description: '匹配词', type: 'string', default: 'hi' },
              enabled: { description: '启用', type: 'bool', default: true },
            },
          },
        },
        default: [{ __template_key: 'keyword', pattern: 'hello', enabled: true }],
      },
    };

    const initialValues = {
      mode: 'simple',
      ratio: 0.5,
      chat_provider: 'cpa-main',
      persona_name: 'ruaji',
      apiKey: 'sk-super-secret-value',
      prompt_tpl: '# title',
      internal_version: 9,
      tags: ['alpha', 'beta'],
      extra_map: { foo: 'bar' },
      access_control: { owner_ids: ['3054039169'], max_retry: 4 },
      rules: [{ __template_key: 'keyword', pattern: 'hello', enabled: true }],
    };

    const lockedFields = {
      'access_control.owner_ids': { value: ['3054039169'], reason: '由全局 identity.ownerId 锁定' },
    };
    const specialOptions = {
      select_provider: [
        { value: '', label: '跟随全局默认' },
        { value: 'cpa-main', label: '本地主通道 (cpa-main)' },
      ],
      select_persona: [{ value: 'ruaji', label: 'ruaji (默认)' }],
    };

    let changeCount = 0;
    const container = doc.createContainer();
    const form = renderAstrBotSchemaForm(schema, initialValues, lockedFields, specialOptions, {
      container,
      onChange: () => { changeCount += 1; },
    });

    // 1. 初始条件隐藏：mode=simple 时 ratio 应被隐藏
    const ratioField = container.querySelector('[data-field-path="ratio"]');
    assert.ok(ratioField);
    assert.equal(ratioField.hidden, true);

    // 2. 切换 mode -> advanced 后 ratio 自动显示
    const modeField = container.querySelector('[data-field-path="mode"]');
    const modeSelect = modeField.querySelector('select');
    modeSelect.value = 'advanced';
    modeSelect.dispatchEvent('change');
    assert.equal(ratioField.hidden, false);
    assert.ok(changeCount >= 1);

    // 3. slider 联动：拖动 range 同步 number 并写回 draft
    const rangeInput = ratioField.querySelector('.sf-range-input');
    const numInput = ratioField.querySelector('.sf-number-input');
    rangeInput.value = '0.85';
    rangeInput.dispatchEvent('input');
    assert.equal(numInput.value, '0.85');
    assert.equal(form.getValues().ratio, 0.85);

    // 4. 敏感字段掩码：绝不回显明文 sk-super-secret-value，且未修改时保留原值
    const keyField = container.querySelector('[data-field-path="apiKey"]');
    const pwdInput = keyField.querySelector('input');
    assert.equal(pwdInput.type, 'password');
    assert.equal(pwdInput.value, '');
    assert.equal(form.getValues().apiKey, 'sk-super-secret-value');

    // 5. invisible 字段不在 DOM 展示，但值保留在 getValues()
    assert.equal(container.querySelector('[data-field-path="internal_version"]'), null);
    assert.equal(form.getValues().internal_version, 9);

    // 6. lockedFields 禁用交互并展示锁定标记
    const ownerField = container.querySelector('[data-field-path="access_control.owner_ids"]');
    assert.ok(ownerField.classList.contains('is-locked'));
    assert.ok(ownerField.querySelector('.sf-lock-badge'));
    assert.deepEqual(form.getValues().access_control.owner_ids, ['3054039169']);

    // 7. _special 下拉已注入远端 Provider 与 Persona 选项
    const provSelect = container.querySelector('[data-field-path="chat_provider"]').querySelector('select');
    assert.ok(provSelect.children.some((opt) => opt.value === 'cpa-main'));
    const personaSelect = container.querySelector('[data-field-path="persona_name"]').querySelector('select');
    assert.ok(personaSelect.children.some((opt) => opt.value === 'ruaji'));

    // 8. upgrade_notice 静态提示条已渲染
    const notice = container.querySelector('.sf-callout');
    assert.ok(notice);
    assert.match(notice.textContent, /升级提醒/);

    // 9. template_list 新增条目
    const rulesField = container.querySelector('[data-field-path="rules"]');
    const addBtn = rulesField.querySelectorAll('button').find((b) => b.textContent.includes('新增模板条目'));
    assert.ok(addBtn);
    addBtn.click();
    assert.equal(form.getValues().rules.length, 2);
    assert.equal(form.getValues().rules[1].__template_key, 'keyword');

    // 10. 过滤搜索只命中包含关键词的字段
    form.setFilter('触发阈值');
    assert.equal(ratioField.hidden, false);
    assert.equal(modeField.hidden, true);
    form.setFilter('');
    assert.equal(modeField.hidden, false);

    assert.equal(form.isDirty(), true);
    form.destroy();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('使用仓库三个真实 AstrBot 插件的 _conf_schema.json 完整渲染无异常', () => {
  const doc = createFakeDocument();
  const prevDoc = globalThis.document;
  globalThis.document = doc;

  const pluginSchemaPaths = [
    path.join(ROOT, 'astr/astrbot_plugin_livingmemory/_conf_schema.json'),
    path.join(ROOT, 'astr/astrbot_plugin_Favour_Ultra/_conf_schema.json'),
    path.join(ROOT, 'astr/astrbot_plugin_group_chat_plus/_conf_schema.json'),
  ];

  try {
    for (const schemaPath of pluginSchemaPaths) {
      if (!fs.existsSync(schemaPath)) continue;
      const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
      const defaults = collectSchemaDefaults(schema);
      const container = doc.createContainer();
      const form = renderAstrBotSchemaForm(schema, defaults, {}, {
        select_provider: [{ value: 'chat-main', label: 'chat-main' }],
        select_embedding_provider: [{ value: 'emb-main', label: 'emb-main' }],
        select_rerank_provider: [{ value: 'rerank-main', label: 'rerank-main' }],
        select_persona: [{ value: 'ruaji', label: 'ruaji' }],
      }, { container });

      const out = form.getValues();
      assert.equal(typeof out, 'object');
      assert.ok(Object.keys(out).length > 0, `${path.basename(path.dirname(schemaPath))} 应产出配置项`);
      form.destroy();
    }
  } finally {
    globalThis.document = prevDoc;
  }
});

test('新增前端模块与垫片中心 HTML 严格零彩色 Emoji', () => {
  // 匹配常见彩色 Emoji 区段（Misc Symbols/Pictographs、Emoticons、Transport、Supplemental Symbols 等）
  const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

  const schemaFormSrc = fs.readFileSync(path.join(ROOT, 'src/web/public/schema-form.js'), 'utf8');
  const shimAdminSrc = fs.readFileSync(path.join(ROOT, 'src/web/public/shim-admin.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'src/web/public/index.html'), 'utf8');

  assert.equal(EMOJI_RE.test(schemaFormSrc), false, 'schema-form.js 不得包含彩色 Emoji');
  assert.equal(EMOJI_RE.test(shimAdminSrc), false, 'shim-admin.js 不得包含彩色 Emoji');

  const hostStart = htmlSrc.indexOf('id="view-host"');
  const hostEnd = htmlSrc.indexOf('id="view-plugins-portal"');
  assert.ok(hostStart > 0 && hostEnd > hostStart);
  assert.equal(EMOJI_RE.test(htmlSrc.slice(hostStart, hostEnd)), false, '#view-host 不得包含彩色 Emoji');

  const dialogStart = htmlSrc.indexOf('id="shim-provider-dialog"');
  assert.ok(dialogStart > 0);
  assert.equal(EMOJI_RE.test(htmlSrc.slice(dialogStart)), false, '垫片弹窗与抽屉不得包含彩色 Emoji');
});
