'use strict';

/**
 * selectionNoticeF2Gate — T-054 项②：F2「最近模型」应用前的对账闸守卫。
 *
 * 背景（2026-11-23 用户实测）：recent_models.json 存着 {model:step-5-preview, adapter:claude}
 * 这条陈旧投影（用户 Claude Code 配置其实指向 StepFun 中继），F2 轮换不经过列表构建，
 * 会把它直接 apply 并覆写偏好；opencode 投影的 model 自带 `provider/model`，旧代码整串
 * split('/') 还会把模型名截成半截，apply 出一个被改写的 (adapter, model)。
 *
 * 本测钉：
 *   ① 陈旧条目（不在可选快照）→ 拒绝（reason 'stale'，且带回 adapter/model 供播说明）；
 *   ② 有效条目 → 放行，且模型名不被截断（第一道斜杠才拆）；
 *   ③ 无闸函数 / 闸抛异常 → fail-open 放行（不阻断正常轮换）；
 *   ④ 少于两条 / 空 → too-few（与今日「什么都不做」同行为）；
 *   ⑤ 当前项定位：模型名带斜杠时也能正确匹配（否则 F2 永远从第 0 项开始）；
 *   ⑥ 接线锁：App.js 的 F2 分支确实调用 _f2NextSelection，且只读调用 isSelectableNow
 *      （gatewayModelChoices.js 那文件正被批26 修改，本批不写它）。
 *
 * 可在 jest(describe/test/expect)与 `node --test` 双跑(下方 shim)。
 */

const fs = require('fs');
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
  });
}

const backendRoot = path.resolve(__dirname, '../..');
const App = require('../../../../../../terminal/src/cli/tui/ink-components/App');

// 复刻用户现场：recent 里同时有陈旧 claude 投影、带斜杠模型名的 opencode 投影、普通 api 条目。
const RECENT = [
  { adapter: 'claude', model: 'step-5-preview' },
  { adapter: 'opencode', model: 'opencode-go/glm-5.3' },
  { adapter: 'api', model: 'deepseek-chat' },
];
const FOOTER = { adapter: 'claude', model: 'step-5-preview' };

_describe('T-054 项② F2 对账闸（_f2NextSelection）', () => {
  _test('陈旧条目（不在可选集）→ 拒绝并带回 adapter/model 供播说明', () => {
    const r = App._f2NextSelection({
      recentModels: RECENT,
      footer: FOOTER,
      isSelectableNow: (sel) => sel.adapter !== 'opencode', // opencode 那条已不在快照
    });
    _expect(r.ok).toBe(false);
    _expect(r.reason).toBe('stale');
    _expect(r.adapter).toBe('opencode');
    _expect(r.model).toBe('opencode-go/glm-5.3');
  });
  _test('有效条目 → 放行；模型名按第一道斜杠拆，不被截断', () => {
    const r = App._f2NextSelection({
      recentModels: RECENT,
      footer: FOOTER,
      isSelectableNow: () => true,
    });
    _expect(r.ok).toBe(true);
    _expect(r.adapter).toBe('opencode');
    _expect(r.model).toBe('opencode-go/glm-5.3');
  });
  _test('无闸函数（无快照/未建列表）→ fail-open 放行', () => {
    const r = App._f2NextSelection({ recentModels: RECENT, footer: FOOTER });
    _expect(r.ok).toBe(true);
    _expect(r.adapter).toBe('opencode');
  });
  _test('闸抛异常 → fail-open 放行（对账层故障不阻断轮换）', () => {
    const r = App._f2NextSelection({
      recentModels: RECENT,
      footer: FOOTER,
      isSelectableNow: () => {
        throw new Error('snapshot exploded');
      },
    });
    _expect(r.ok).toBe(true);
  });
  _test('少于两条 / 空 / 畸形入参 → too-few（今日行为：什么都不做）', () => {
    _expect(
      App._f2NextSelection({ recentModels: [{ adapter: 'a', model: 'b' }], footer: {} }).reason
    ).toBe('too-few');
    _expect(App._f2NextSelection({ recentModels: [], footer: {} }).reason).toBe('too-few');
    _expect(App._f2NextSelection({}).reason).toBe('too-few');
  });
  _test('当前项定位：模型名带斜杠也匹配（旧整串 split 会错位到第 0 项）', () => {
    const r = App._f2NextSelection({
      recentModels: RECENT,
      footer: { adapter: 'opencode', model: 'opencode-go/glm-5.3' },
      isSelectableNow: () => true,
    });
    _expect(r.adapter).toBe('api');
    _expect(r.model).toBe('deepseek-chat');
  });
  _test('当前项不在 recent 里 → 从第 0 项开始（历史行为保持）', () => {
    const r = App._f2NextSelection({
      recentModels: RECENT,
      footer: { adapter: 'zzz', model: 'nope' },
      isSelectableNow: () => true,
    });
    _expect(r.adapter).toBe('claude');
    _expect(r.model).toBe('step-5-preview');
  });
});

_describe('T-054 项② F2 key 拆分（_splitRecentKey）', () => {
  _test('只按第一道斜杠拆：adapter=前段，model=其余全部', () => {
    _expect(App._splitRecentKey('opencode/opencode-go/glm-5.3')).toEqual([
      'opencode',
      'opencode-go/glm-5.3',
    ]);
    _expect(App._splitRecentKey('claude/step-5-preview')).toEqual(['claude', 'step-5-preview']);
  });
  _test('无斜杠 → model 为空串（不抛、不产 undefined）', () => {
    _expect(App._splitRecentKey('noslash')).toEqual(['noslash', '']);
    _expect(App._splitRecentKey('')).toEqual(['', '']);
  });
});

_describe('T-054 项② F2 分支接线锁（App.js 源码形状）', () => {
  _test('F2 分支调用 _f2NextSelection，且只读调用 isSelectableNow', () => {
    const appSrc = fs.readFileSync(
      path.join(backendRoot, 'src/cli/tui/ink-components/App.js'),
      'utf8'
    );
    const start = appSrc.indexOf("key.name === 'f2'");
    _expect(start >= 0).toBe(true);
    const branch = appSrc.slice(start, appSrc.indexOf('// Alt+M', start));
    _expect(branch).toContain('_f2NextSelection({');
    // 只读调用:经 gateway handler 取 isSelectableNow,绝不写 gatewayModelChoices 的内部态。
    _expect(branch).toMatch(/isSelectableNow/);
    _expect(branch).toContain('gwF2.isSelectableNow');
    // 陈旧分支播说明(showHint),有效分支才 resolveModelPicker。
    _expect(branch).toContain('showHint(');
    _expect(branch).toContain(
      'resolveModelPicker({ adapter: f2Next.adapter, model: f2Next.model })'
    );
  });
});
