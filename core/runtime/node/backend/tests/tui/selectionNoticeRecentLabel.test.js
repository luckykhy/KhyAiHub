'use strict';

/**
 * selectionNoticeRecentLabel — T-054 项② 收尾（批38 收官）：recent_models 存储条目
 * 带上「选择器展示标签」，F2/自然语言直选路径的通知与经过选择器时同形态（双标注）。
 *
 * 背景（批30 留下的遗留）：recent_models.json 只存 adapter/model 不存标签，F2 与
 * 自然语言直选**不经过选择器**，resolveModelPicker 里 notice 回退旧形态
 * `${model} (${adapter})` —— 批30 的双标注只在经过选择器时生效。
 *
 * 本批修法：
 *   ① store 形状加可选 `label` 字段（旧文件无此字段 → 正常加载，向后兼容）；
 *   ② resolveModelPicker 经选择器应用时，把「选择器里展示的那个标签」随条目落盘；
 *   ③ 通知标签三级回退：choices 投影行 → recent_models.json 存档标签 → 旧形态
 *      （只加信息不减信息）；
 *   ④ 自然语言直选（directPick）把刚构建的 catalog 透传进 resolveModelPicker，
 *      不挂选择器也查得到标签。
 *
 * 本测钉：
 *   ① 存储形状：旧文件（无 label）正常加载；push 带 label 落盘；同条换 label 会刷新；
 *   ② 清理写口 removeRecentModel：精确移除 + 原子落盘 + 无匹配不动盘；
 *   ③ 标签反查叶组：_storedRecentLabel / _pickerPrimaryLabel / _selectionNoticeLabel；
 *   ④ 通知文案：F2 路径（无 choices、有存档标签）→ 含 (来源·池) 后缀的双标注形态；
 *   ⑤ 接线锁：pushRecentModel 带 _pickerPrimaryLabel、notice 走 _selectionNoticeLabel、
 *      directPick 透传 built.modelChoices；
 *   ⑥ 卫生纪律（T-057/T-059）：全程钉 KHY_RECENT_MODELS_FILE 到临时文件，
 *      绝不碰用户真实的 recent_models.json。
 *
 * 可在 jest(describe/test/expect)与 `node --test` 双跑(下方 shim)。
 */

const fs = require('fs');
const os = require('os');
const path = require('node:path');

/* ── jest-or-node:test shim ─────────────────────────────────────────────── */
let _describe = global.describe;
let _test = global.test || global.it;
let _expect = global.expect;
if (typeof _describe !== 'function' || typeof _expect !== 'function') {
  const nodeTest = require('node:test');
  const assert = require('node:assert');
  _describe = nodeTest.describe;
  _test = nodeTest.test;
  // 与 jest 的 expect API 对齐（含 `.not.` 取反），两个 runner 下同一份断言都能跑。
  _expect = (actual) => {
    const m = {
      toBe: (exp) => assert.strictEqual(actual, exp),
      toEqual: (exp) => assert.deepStrictEqual(actual, exp),
      toContain: (sub) => assert.ok(String(actual).includes(sub), `expected to contain: ${sub}`),
      toMatch: (re) => assert.match(String(actual), re),
      toBeTruthy: () => assert.ok(actual),
      toBeNull: () => assert.strictEqual(actual, null),
      toBeGreaterThan: (exp) => assert.ok(actual > exp, `expected ${actual} > ${exp}`),
    };
    m.not = {
      toBe: (exp) => assert.notStrictEqual(actual, exp),
      toEqual: (exp) => assert.notDeepStrictEqual(actual, exp),
      toContain: (sub) =>
        assert.ok(!String(actual).includes(sub), `expected NOT to contain: ${sub}`),
      toBeNull: () => assert.notStrictEqual(actual, null),
    };
    return m;
  };
}

const backendRoot = path.resolve(__dirname, '../..');
const App = require('../../../../../../terminal/src/cli/tui/ink-components/App');
const store = require('../../src/services/gateway/recentModelsStore');

// 选择器里投影行展示的标签：模型名 + (来源·池) 后缀——治 (claude) 错觉的那个形态。
const PICKER_LABEL = 'step-5-preview(claudecode·api.stepfun.com)';
const VALUE = { adapter: 'claude', model: 'step-5-preview' };
const CHOICES = [
  { primary: PICKER_LABEL, value: VALUE },
  { primary: 'deepseek-chat', value: { adapter: 'api', model: 'deepseek-chat' } },
];
const TOKEN = { source: 'local-login', detail: '本地 IDE/CLI 登录态（非显式 API token）' };

// ── 临时文件隔离（T-057/T-059 卫生纪律）────────────────────────────────────
let tmpDir = null;
let tmpFile = null;
const savedEnv = process.env.KHY_RECENT_MODELS_FILE;

function isolateStore(entries) {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-recent-label-'));
  tmpFile = path.join(tmpDir, 'recent_models.json');
  process.env.KHY_RECENT_MODELS_FILE = tmpFile;
  fs.writeFileSync(tmpFile, JSON.stringify(entries, null, 2), 'utf-8');
  store._resetCache();
}

function restoreStore() {
  try {
    store._resetCache();
  } catch {
    /* 恢复失败不影响后续 */
  }
  if (savedEnv === undefined) {
    delete process.env.KHY_RECENT_MODELS_FILE;
  } else {
    process.env.KHY_RECENT_MODELS_FILE = savedEnv;
  }
  try {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* 临时目录清理失败不该死测试 */
  }
  tmpDir = null;
  tmpFile = null;
}

function readRawFile() {
  return JSON.parse(fs.readFileSync(tmpFile, 'utf-8'));
}

_describe('T-054 项② recent_models 存储形状（label 字段 + 向后兼容）', () => {
  _test('旧文件（无 label 字段）正常加载：形状与改动前逐字节一致', () => {
    isolateStore([
      { adapter: 'claude', model: 'step-5-preview', timestamp: 111 },
      { adapter: 'api', model: 'deepseek-chat', timestamp: 222 },
    ]);
    try {
      const list = store.readRecentModels();
      _expect(list.length).toBe(2);
      _expect(list[0]).toEqual({
        adapter: 'claude',
        model: 'step-5-preview',
        timestamp: 111,
      });
      _expect(list[0].label).toBe(undefined);
      _expect(list[1].label).toBe(undefined);
    } finally {
      restoreStore();
    }
  });

  _test('pushRecentModel 带 label → 落盘；同条同 label → 短路不写', () => {
    isolateStore([]);
    try {
      const changed = store.pushRecentModel({
        adapter: 'claude',
        model: 'step-5-preview',
        label: PICKER_LABEL,
      });
      _expect(changed).toBe(true);
      const raw = readRawFile();
      _expect(raw.length).toBe(1);
      _expect(raw[0].label).toBe(PICKER_LABEL);
      // 同一条 + 同一个 label → 短路（不重复落盘）。
      _expect(
        store.pushRecentModel({
          adapter: 'claude',
          model: 'step-5-preview',
          label: PICKER_LABEL,
        })
      ).toBe(false);
    } finally {
      restoreStore();
    }
  });

  _test('同一条 (adapter, model) 换 label → 刷新落盘（池改名/投影切换不留旧标签）', () => {
    isolateStore([]);
    try {
      store.pushRecentModel({ adapter: 'api', model: 'm1', label: 'm1(pool-a)' });
      const changed = store.pushRecentModel({ adapter: 'api', model: 'm1', label: 'm1(pool-b)' });
      _expect(changed).toBe(true);
      _expect(readRawFile()[0].label).toBe('m1(pool-b)');
    } finally {
      restoreStore();
    }
  });

  _test('无 label 的 push（旧调用方形状）→ 不产出 label 字段，文件形状不变', () => {
    isolateStore([]);
    try {
      store.pushRecentModel({ adapter: 'api', model: 'm1' });
      const raw = readRawFile();
      _expect(raw.length).toBe(1);
      _expect(raw[0].label).toBe(undefined);
      _expect('label' in raw[0]).toBe(false);
    } finally {
      restoreStore();
    }
  });

  _test('removeRecentModel：精确移除 + 原子落盘 + 缓存同步；无匹配不动盘', () => {
    isolateStore([
      { adapter: 'claude', model: 'step-5-preview', label: PICKER_LABEL, timestamp: 1 },
      { adapter: 'api', model: 'deepseek-chat', timestamp: 2 },
    ]);
    try {
      const before = readRawFile();
      const miss = store.removeRecentModel({ adapter: 'api', model: 'nope' });
      _expect(miss.removed).toBe(0);
      _expect(readRawFile()).toEqual(before);
      const res = store.removeRecentModel({ adapter: 'claude', model: 'step-5-preview' });
      _expect(res.removed).toBe(1);
      const raw = readRawFile();
      _expect(raw.length).toBe(1);
      _expect(raw[0].model).toBe('deepseek-chat');
      _expect(store.readRecentModels().length).toBe(1);
      // 畸形入参（无 adapter）→ 零移除不动盘。
      _expect(store.removeRecentModel({ model: 'x' }).removed).toBe(0);
      _expect(readRawFile().length).toBe(1);
    } finally {
      restoreStore();
    }
  });
});

_describe('T-054 项② 标签反查叶组（纯函数）', () => {
  _test('_storedRecentLabel：命中（大小写不敏感）→ 存档标签；无 label → null', () => {
    const recent = [
      { adapter: 'claude', model: 'step-5-preview', label: PICKER_LABEL },
      { adapter: 'api', model: 'deepseek-chat' }, // 旧条目：无 label
    ];
    _expect(App._storedRecentLabel(recent, { adapter: 'CLAUDE', model: 'step-5-preview' })).toBe(
      PICKER_LABEL
    );
    _expect(App._storedRecentLabel(recent, { adapter: 'api', model: 'deepseek-chat' })).toBeNull();
    _expect(App._storedRecentLabel(recent, { adapter: 'zzz', model: 'nope' })).toBeNull();
    _expect(App._storedRecentLabel(null, VALUE)).toBeNull();
    _expect(App._storedRecentLabel(recent, { adapter: 'claude', model: '' })).toBeNull();
  });

  _test('_pickerPrimaryLabel：命中 → primary；未命中/非数组/空 primary → null', () => {
    _expect(App._pickerPrimaryLabel(VALUE, CHOICES)).toBe(PICKER_LABEL);
    _expect(App._pickerPrimaryLabel({ adapter: 'opencode', model: 'x' }, CHOICES)).toBeNull();
    _expect(App._pickerPrimaryLabel(VALUE, null)).toBeNull();
    _expect(App._pickerPrimaryLabel(VALUE, [])).toBeNull();
    // 命中条目但 primary 为空 → 继续找；找不到 → null（不拿空串冒充标签）。
    _expect(
      App._pickerPrimaryLabel(VALUE, [{ primary: '', value: VALUE }])
    ).toBeNull();
  });

  _test('_selectionNoticeLabel 三级回退：choices 优先 → 存档标签 → 旧形态', () => {
    const recent = [{ adapter: 'opencode', model: 'opencode-go/glm-5.3', label: 'glm-5.3(opencode-go·opencode-zen)' }];
    // ① choices 命中（经过选择器）→ 投影行标签。
    _expect(App._selectionNoticeLabel(VALUE, CHOICES, [])).toBe(PICKER_LABEL);
    // ② 无 choices（F2 路径）但有存档标签 → 存档标签（本批修的新路径）。
    _expect(
      App._selectionNoticeLabel(
        { adapter: 'opencode', model: 'opencode-go/glm-5.3' },
        null,
        recent
      )
    ).toBe('glm-5.3(opencode-go·opencode-zen)');
    // choices 与存档标签都有 → choices 优先（最新 catalog）。
    _expect(App._selectionNoticeLabel(VALUE, CHOICES, recent)).toBe(PICKER_LABEL);
    // ③ 两级都空 → 旧形态（只加信息不减信息）。
    _expect(App._selectionNoticeLabel(VALUE, null, [])).toBe('step-5-preview (claude)');
    _expect(App._selectionNoticeLabel(VALUE, null, null)).toBe('step-5-preview (claude)');
    // model 为空 → 默认模型（与 _pickerDisplayLabel 同形）。
    _expect(App._selectionNoticeLabel({ adapter: 'relay', model: null }, CHOICES, recent)).toBe(
      '默认模型'
    );
  });

  _test('F2 重复应用同一条：push 的 label 继承存档标签（不冲掉）；无存档则不存', () => {
    // 复刻 resolveModelPicker 里算 push label 的那一行：choices 命中优先，否则继承
    // 该条目已存档的标签——F2 路径没有 choices，若直接存 null 会把标签冲掉。
    const recent = [{ adapter: 'claude', model: 'step-5-preview', label: PICKER_LABEL }];
    const pushLabel =
      App._pickerPrimaryLabel(VALUE, null) || App._storedRecentLabel(recent, VALUE);
    _expect(pushLabel).toBe(PICKER_LABEL);
    // 旧文件（无存档标签）→ null：不把旧形态冒充成标签存进去。
    const noLabel = App._pickerPrimaryLabel(VALUE, null) || App._storedRecentLabel([], VALUE);
    _expect(noLabel).toBe(null);
  });

  _test('_pickerDisplayLabel 契约不变（既有 selectionNoticeDual 套件的钉仍在）', () => {
    _expect(App._pickerDisplayLabel(VALUE, CHOICES)).toBe(PICKER_LABEL);
    _expect(App._pickerDisplayLabel({ adapter: 'opencode', model: 'x' }, CHOICES)).toBe('x (opencode)');
    _expect(App._pickerDisplayLabel(VALUE, null)).toBe('step-5-preview (claude)');
    _expect(App._pickerDisplayLabel(VALUE, [])).toBe('step-5-preview (claude)');
    _expect(App._pickerDisplayLabel({ adapter: 'relay', model: null }, CHOICES)).toBe('默认模型');
  });
});

_describe('T-054 项② F2 路径通知形态（端到端拼装）', () => {
  _test('F2 应用后 notice 含 (来源·池) 后缀——与经过选择器时同一形态', () => {
    // 复刻 F2 路径：recentModels 里有带存档标签的条目，choices 为 null。
    isolateStore([
      { adapter: 'claude', model: 'step-5-preview', label: PICKER_LABEL, timestamp: 1 },
      { adapter: 'api', model: 'deepseek-chat', label: 'deepseek-chat', timestamp: 2 },
    ]);
    try {
      const recentModels = store.readRecentModels();
      const noticeDual = App._selectionNoticeDualEnabled(process.env);
      const noticeText = App._selectionNoticeText({
        value: VALUE,
        tokenInfo: TOKEN,
        pickerLabel: App._selectionNoticeLabel(VALUE, null, recentModels),
        footerModel: null,
        dual: noticeDual,
      });
      // 双标注形态 + 存档的 (来源·池) 后缀（旧形态会是裸 `step-5-preview (claude)`）。
      _expect(noticeDual).toBe(true);
      _expect(noticeText).toContain(`已选择: ${PICKER_LABEL} · Token: ${TOKEN.source} → ${TOKEN.detail}`);
      _expect(noticeText).not.toContain('已选择: step-5-preview (claude)');
    } finally {
      restoreStore();
    }
  });

  _test('旧文件（无 label）+ F2 路径 → 保持旧形态回退（只加信息不减信息）', () => {
    isolateStore([
      { adapter: 'claude', model: 'step-5-preview', timestamp: 1 },
      { adapter: 'api', model: 'deepseek-chat', timestamp: 2 },
    ]);
    try {
      const recentModels = store.readRecentModels();
      const noticeText = App._selectionNoticeText({
        value: VALUE,
        tokenInfo: TOKEN,
        pickerLabel: App._selectionNoticeLabel(VALUE, null, recentModels),
        footerModel: null,
        dual: true,
      });
      _expect(noticeText).toBe(
        `已选择: step-5-preview (claude) · Token: ${TOKEN.source} → ${TOKEN.detail}`
      );
    } finally {
      restoreStore();
    }
  });
});

_describe('T-054 项② 接线锁（App.js 源码形状）', () => {
  _test('resolveModelPicker：push 带 _pickerPrimaryLabel 标签；notice 走 _selectionNoticeLabel', () => {
    const appSrc = fs.readFileSync(
      path.join(backendRoot, 'src/cli/tui/ink-components/App.js'),
      'utf8'
    );
    const start = appSrc.indexOf('const resolveModelPicker');
    _expect(start >= 0).toBe(true);
    const end = appSrc.indexOf('const openModelPickerForVendor', start);
    _expect(end > start).toBe(true);
    const body = appSrc.slice(start, end);
    // 标签真源：选择器 choices 快照 or 调用方透传的 catalog（自然语言直选）。
    _expect(body).toContain('choicesSnapshot');
    _expect(body).toContain('(modelPicker && modelPicker.choices) || choicesSnapshot || null');
    // 落盘时把标签带上（choices 命中的真标签优先；F2 重复应用时继承已存档标签，
    // 不把标签冲掉；两者都没有才不存）。
    _expect(body).toContain(
      '_pickerPrimaryLabel(value, choices) || _storedRecentLabel(recentModels, value)'
    );
    _expect(body).toContain('store.pushRecentModel({ adapter: value.adapter, model: value.model, label });');
    // 通知标签三级回退（choices → 存档标签 → 旧形态）。
    _expect(body).toContain('pickerLabel: _selectionNoticeLabel(value, choices, recentModels),');
    // recentModels 进 deps（闭包里要有最新的存档标签）。
    const depsIdx = appSrc.indexOf('[query, refreshFooter, modelPicker, recentModels]');
    _expect(depsIdx > start).toBe(true);
    _expect(depsIdx < end).toBe(true);
  });

  _test('自然语言直选（directPick）透传 catalog：不挂选择器也查得到标签', () => {
    const appSrc = fs.readFileSync(
      path.join(backendRoot, 'src/cli/tui/ink-components/App.js'),
      'utf8'
    );
    _expect(appSrc).toContain('await resolveModelPicker(built.directPick, built.modelChoices);');
  });

  _test('新叶子已导出供单测', () => {
    _expect(typeof App._selectionNoticeLabel).toBe('function');
    _expect(typeof App._storedRecentLabel).toBe('function');
    _expect(typeof App._pickerPrimaryLabel).toBe('function');
    _expect(typeof App._f2StaleCleanup).toBe('function');
    _expect(typeof store.removeRecentModel).toBe('function');
  });
});
