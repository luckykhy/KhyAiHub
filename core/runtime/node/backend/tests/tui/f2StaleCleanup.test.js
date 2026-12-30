'use strict';

/**
 * f2StaleCleanup — T-054 遗留①（批38 收官）：F2 闸判定陈旧后，经存储模块正规写口
 * 清理 recent_models.json 并播报。
 *
 * 背景（批30 留下的遗留）：F2 轮换「最近模型」时，对账闸（isSelectableNow）发现陈旧
 * 条目（投影行消失/池不可见/撞名）只拒绝应用并播说明，**不把陈旧条目清出
 * recent_models.json** —— 用户连按 F2 会反复看到同一条说明（它永远排在下一站）。
 * 本批修法：经 recentModelsStore.removeRecentModel（正规写口，原子 temp→rename，
 * 绝不直写文件）把该条清掉，播「已移除失效的最近模型 X」，recentModels 状态同轮
 * 更新（F2 列表立即不含它）。
 *
 * 本测钉：
 *   ① 清理成功：removed:true、列表不含该条、**磁盘文件里真没了**、播报说人话
 *      （含模型名 + 「已移除失效的最近模型」）；
 *   ② 连按不再重复：清理后同一道闸再算 _f2NextSelection，下一站是别的条目，
 *      同一条说明不会再来；
 *   ③ 无此条/入参畸形 → removed:false + 退回批30 的「已跳过」说明，文件不动；
 *   ④ 标签无关性：带 label 与不带 label（旧文件）的条目都能清理；
 *   ⑤ 卫生纪律（T-057/T-059）：全程钉 KHY_RECENT_MODELS_FILE 到临时文件，
 *      绝不碰用户真实的 recent_models.json；
 *   ⑥ 接线锁：App.js 的 F2 分支调用 _f2StaleCleanup，清理成功走 setRecentModels +
 *      耐久通知，失败回退 showHint，且批30 钉的选择/闸形状不变。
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
  _expect = (actual) => ({
    toBe: (exp) => assert.strictEqual(actual, exp),
    toEqual: (exp) => assert.deepStrictEqual(actual, exp),
    toContain: (sub) => assert.ok(String(actual).includes(sub), `expected to contain: ${sub}`),
    toMatch: (re) => assert.match(String(actual), re),
    toBeTruthy: () => assert.ok(actual),
    toBeNull: () => assert.strictEqual(actual, null),
    toBeGreaterThan: (exp) =>
      assert.ok(actual > exp, `expected ${actual} > ${exp}`),
  });
}

const backendRoot = path.resolve(__dirname, '../..');
const App = require('../../../../../../terminal/src/cli/tui/ink-components/App');
const store = require('../../src/services/gateway/recentModelsStore');

// 复刻用户现场：recent 里同时有陈旧 claude 投影、带斜杠模型名的 opencode 投影、普通 api 条目。
const RECENT = [
  { adapter: 'claude', model: 'step-5-preview' },
  { adapter: 'opencode', model: 'opencode-go/glm-5.3' },
  { adapter: 'api', model: 'deepseek-chat' },
];

// ── 临时文件隔离（T-057/T-059 卫生纪律）────────────────────────────────────
let tmpDir = null;
let tmpFile = null;
const savedEnv = process.env.KHY_RECENT_MODELS_FILE;

function isolateStore(entries) {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f2-stale-'));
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

/** 读磁盘上的原始 JSON（不经 store 缓存）——「文件里真没了」的证据。 */
function readRawFile() {
  return JSON.parse(fs.readFileSync(tmpFile, 'utf-8'));
}

_describe('T-054 遗留① F2 陈旧条目清理（_f2StaleCleanup）', () => {
  _test('清理成功：removed:true + 列表不含该条 + 磁盘文件里真没了 + 播报说人话', () => {
    isolateStore(RECENT);
    try {
      const res = App._f2StaleCleanup('opencode', 'opencode-go/glm-5.3');
      _expect(res.removed).toBe(true);
      _expect(res.list.length).toBe(2);
      _expect(
        res.list.some((m) => m.adapter === 'opencode' && m.model === 'opencode-go/glm-5.3')
      ).toBe(false);
      // 磁盘证据：文件里真没这条了（原子写口落盘，不是内存里说说）。
      const raw = readRawFile();
      _expect(raw.length).toBe(2);
      _expect(
        raw.some((m) => m.adapter === 'opencode' && m.model === 'opencode-go/glm-5.3')
      ).toBe(false);
      // 播报说人话：点名模型 + 说清「已移除」。
      _expect(res.notice).toContain('已移除失效的最近模型');
      _expect(res.notice).toContain('opencode-go/glm-5.3');
      _expect(res.notice).toContain('opencode');
      // store 缓存同步更新：同轮再读就是剪枝后的列表。
      _expect(store.readRecentModels().length).toBe(2);
    } finally {
      restoreStore();
    }
  });

  _test('连按 F2 第二次不再见同一条说明：清理后下一站换人', () => {
    isolateStore(RECENT);
    try {
      const footer = { adapter: 'claude', model: 'step-5-preview' };
      const gate = (sel) => sel.adapter !== 'opencode'; // opencode 那条已不在快照
      // 第一次按 F2：闸判 opencode 那条陈旧。
      const first = App._f2NextSelection({ recentModels: RECENT, footer, isSelectableNow: gate });
      _expect(first.ok).toBe(false);
      _expect(first.reason).toBe('stale');
      _expect(first.adapter).toBe('opencode');
      // 清理（F2 分支做的就是这一步）。
      const cleanup = App._f2StaleCleanup(first.adapter, first.model);
      _expect(cleanup.removed).toBe(true);
      // 第二次按 F2：用剪枝后的列表 + 同一道闸 → 下一站是 api 条目，不再是 opencode，
      // 于是同一条「已跳过/已移除」说明不会再来。
      const second = App._f2NextSelection({
        recentModels: cleanup.list,
        footer,
        isSelectableNow: gate,
      });
      _expect(second.ok).toBe(true);
      _expect(second.adapter).toBe('api');
      _expect(second.model).toBe('deepseek-chat');
      // 两次播报也不同：第一次「已移除」，第二次直接应用（无说明）。
      _expect(cleanup.notice).toContain('已移除失效的最近模型');
    } finally {
      restoreStore();
    }
  });

  _test('无此条 → removed:false + 退回批30 的「已跳过」说明，文件不动', () => {
    isolateStore(RECENT);
    try {
      const before = readRawFile();
      const res = App._f2StaleCleanup('opencode', 'not-in-list');
      _expect(res.removed).toBe(false);
      _expect(res.list).toBeNull();
      _expect(res.notice).toContain('已跳过');
      _expect(res.notice).toContain('not-in-list');
      _expect(readRawFile()).toEqual(before);
    } finally {
      restoreStore();
    }
  });

  _test('入参畸形（无 adapter）→ removed:false + 已跳过说明，文件不动', () => {
    isolateStore(RECENT);
    try {
      const before = readRawFile();
      const res = App._f2StaleCleanup('', 'step-5-preview');
      _expect(res.removed).toBe(false);
      _expect(res.notice).toContain('已跳过');
      _expect(readRawFile()).toEqual(before);
      const res2 = App._f2StaleCleanup(null, null);
      _expect(res2.removed).toBe(false);
      _expect(readRawFile()).toEqual(before);
    } finally {
      restoreStore();
    }
  });

  _test('旧文件（无 label 字段）的条目正常清理；带 label 的条目也清得掉', () => {
    isolateStore([
      { adapter: 'claude', model: 'step-5-preview' }, // 旧形状：无 label
      {
        adapter: 'opencode',
        model: 'opencode-go/glm-5.3',
        label: 'glm-5.3(opencode-go·opencode-zen)',
        timestamp: 1,
      },
    ]);
    try {
      const r1 = App._f2StaleCleanup('claude', 'step-5-preview');
      _expect(r1.removed).toBe(true);
      _expect(readRawFile().length).toBe(1);
      const r2 = App._f2StaleCleanup('opencode', 'opencode-go/glm-5.3');
      _expect(r2.removed).toBe(true);
      _expect(readRawFile().length).toBe(0);
    } finally {
      restoreStore();
    }
  });

  _test('大小写不敏感匹配（recordKey 口径），且只清命中那几条', () => {
    isolateStore([
      { adapter: 'API', model: 'DeepSeek-Chat' },
      { adapter: 'api', model: 'deepseek-chat' },
      { adapter: 'api', model: 'other' },
    ]);
    try {
      const res = App._f2StaleCleanup('api', 'deepseek-chat');
      _expect(res.removed).toBe(true); // 前两条同 key（大小写不敏感）一并命中
      const raw = readRawFile();
      _expect(raw.length).toBe(1);
      _expect(raw[0].adapter).toBe('api');
      _expect(raw[0].model).toBe('other');
    } finally {
      restoreStore();
    }
  });

  _test('store 不可用（removeRecentModel 缺失）→ 不抛、退回已跳过说明', () => {
    // 不隔离临时文件也安全：store 缺函数时根本不会读写盘。
    const realRemove = store.removeRecentModel;
    try {
      store.removeRecentModel = undefined;
      const res = App._f2StaleCleanup('api', 'deepseek-chat');
      _expect(res.removed).toBe(false);
      _expect(res.list).toBeNull();
      _expect(res.notice).toContain('已跳过');
    } finally {
      store.removeRecentModel = realRemove;
    }
  });
});

_describe('T-054 遗留① F2 分支接线锁（App.js 源码形状）', () => {
  _test('F2 分支：_f2NextSelection 闸 → _f2StaleCleanup 清理 → setRecentModels + 耐久通知；失败回退 showHint', () => {
    const appSrc = fs.readFileSync(
      path.join(backendRoot, 'src/cli/tui/ink-components/App.js'),
      'utf8'
    );
    const start = appSrc.indexOf("key.name === 'f2'");
    _expect(start >= 0).toBe(true);
    const branch = appSrc.slice(start, appSrc.indexOf('// Alt+M', start));
    // 批30 钉的形状仍在（既有 selectionNoticeF2Gate 套件的断言不破）。
    _expect(branch).toContain('_f2NextSelection({');
    _expect(branch).toContain('gwF2.isSelectableNow');
    _expect(branch).toContain(
      'resolveModelPicker({ adapter: f2Next.adapter, model: f2Next.model })'
    );
    // 批38 新增：陈旧条目经存储模块正规写口清理 + 播报。
    _expect(branch).toContain('_f2StaleCleanup(f2Next.adapter, f2Next.model)');
    _expect(branch).toContain('setRecentModels(staleCleanup.list)');
    _expect(branch).toContain("role: 'notice'");
    _expect(branch).toContain('staleCleanup.notice');
    // 清理没成功（store 不可用/条目已不在）→ 退回批30 的瞬态说明，不新增噪音。
    _expect(branch).toContain('showHint(staleCleanup.notice)');
    // 清理叶子的契约：成功才 removed:true；绝不禁声删数据（两种文案都必须存在）。
    const leafStart = appSrc.indexOf('function _f2StaleCleanup(');
    _expect(leafStart >= 0).toBe(true);
    const leaf = appSrc.slice(leafStart, appSrc.indexOf('// ── App.js 模块作用域助手', leafStart));
    _expect(leaf).toContain('store.removeRecentModel');
    _expect(leaf).toContain('已移除失效的最近模型');
    _expect(leaf).toContain('已跳过');
  });

  _test('store.removeRecentModel 是原子 temp→rename 写口（与 push/prune 同纪律）', () => {
    const src = fs.readFileSync(
      path.join(backendRoot, 'src/services/gateway/recentModelsStore.js'),
      'utf-8'
    );
    const start = src.indexOf('function removeRecentModel(');
    _expect(start >= 0).toBe(true);
    const body = src.slice(start, src.indexOf('module.exports', start));
    _expect(body).toContain('renameSync');
    _expect(body).toContain('.tmp');
    _expect(body).toContain('recordKey');
  });
});
