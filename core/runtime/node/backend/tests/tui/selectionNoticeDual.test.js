'use strict';

/**
 * selectionNoticeDual — T-054 项①：模型选择通知的双标注守卫。
 *
 * 背景（2026-11-23 用户实测「三处三个值」）：启动通知打「已选择: step-5-preview (claude)」，
 * 同一屏页脚是「opencode-zen:minimax-m3.1-flash-free」，错误信封证明请求实际走
 * api→opencode-zen 免费池。病因：通知只打 picker value 的一次性快照、且只打裸 adapter key
 * （claudecode 固定映射 adapter:'claude'，模型名在 api 池与 claude 投影间撞名 →「阶跃模型
 * 标了 claude 通道」的错觉），且通知与页脚各解析各的。
 *
 * 本测钉四件事：
 *   ① 门控 KHY_SELECTION_NOTICE_DUAL 默认开；显式 0/false/off/no 关；其余一律开；
 *   ② 双标注：一致时不追加；不一致时追加「· 当前活跃: {footer 解析值}」；
 *   ③ picker 标签：命中 choices → 用选择器里展示的那个标签（含 (来源·池) 后缀），
 *      未命中（F2/自然语言直选）→ 旧形态 `${model} (${adapter})`（只加信息不减信息）；
 *   ④ 门控关 → 与今日单标注逐字节一致；
 *   ⑤ 页脚同源：_footerModelFromLive 与 refreshFooter 是同一叶子（footerModelIntent.
 *      resolveFooterModel）+ 同一组输入（源码形状锁：App.js 里两处调用点键集合相同），
 *      且其返回值与「用手算的同一组输入直调叶子」相等。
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
    toBeNull: () => assert.strictEqual(actual, null),
  });
}

const backendRoot = path.resolve(__dirname, '../..');
const App = require('../../../../../../terminal/src/cli/tui/ink-components/App');
const { resolveFooterModel } = require('../../../../../../terminal/src/cli/footerModelIntent');

const TOKEN = { source: 'local-login', detail: '本地 IDE/CLI 登录态（非显式 API token）' };
const VALUE = { adapter: 'claude', model: 'step-5-preview' };
// 选择器里投影行展示的标签：模型名 + (来源·池) 后缀——这正是治 (claude) 错觉的那个形态。
const PICKER_LABEL = 'step-5-preview(claudecode·api.stepfun.com)';
const CHOICES = [
  { primary: PICKER_LABEL, value: { adapter: 'claude', model: 'step-5-preview' } },
  { primary: 'deepseek-chat', value: { adapter: 'api', model: 'deepseek-chat' } },
];

_describe('T-054 项① 门控 KHY_SELECTION_NOTICE_DUAL', () => {
  _test('缺省 → 开；1/true → 开', () => {
    _expect(App._selectionNoticeDualEnabled({})).toBe(true);
    _expect(App._selectionNoticeDualEnabled({ KHY_SELECTION_NOTICE_DUAL: undefined })).toBe(true);
    _expect(App._selectionNoticeDualEnabled({ KHY_SELECTION_NOTICE_DUAL: '1' })).toBe(true);
    _expect(App._selectionNoticeDualEnabled({ KHY_SELECTION_NOTICE_DUAL: 'true' })).toBe(true);
  });
  _test('显式 0/false/off/no → 关（其余大小写混合也按词表走）', () => {
    for (const off of ['0', 'false', 'off', 'no', 'OFF', 'False', 'No']) {
      _expect(App._selectionNoticeDualEnabled({ KHY_SELECTION_NOTICE_DUAL: off })).toBe(false);
    }
  });
});

_describe('T-054 项① 通知双标注文案', () => {
  _test('一致（picker 标签 vs 页脚解析同一模型）→ 不追加「当前活跃」', () => {
    const text = App._selectionNoticeText({
      value: VALUE,
      tokenInfo: TOKEN,
      pickerLabel: PICKER_LABEL,
      footerModel: 'step-5-preview',
      dual: true,
    });
    _expect(text).toBe(`已选择: ${PICKER_LABEL} · Token: ${TOKEN.source} → ${TOKEN.detail}`);
    _expect(text.includes('当前活跃')).toBe(false);
  });
  _test('不一致 → 追加「· 当前活跃: {footer 解析值}」（用户实测的那条分裂）', () => {
    const text = App._selectionNoticeText({
      value: VALUE,
      tokenInfo: TOKEN,
      pickerLabel: PICKER_LABEL,
      footerModel: 'opencode-zen:minimax-m3.1-flash-free',
      dual: true,
    });
    _expect(text).toContain(`已选择: ${PICKER_LABEL} · Token: ${TOKEN.source} → ${TOKEN.detail}`);
    _expect(text).toContain(' · 当前活跃: opencode-zen:minimax-m3.1-flash-free');
  });
  _test('页脚是 auto（兜底显示而非另一个具体值）→ 不算分歧，不追加', () => {
    const text = App._selectionNoticeText({
      value: { adapter: 'api', model: 'deepseek-chat' },
      tokenInfo: TOKEN,
      pickerLabel: 'deepseek-chat',
      footerModel: 'auto',
      dual: true,
    });
    _expect(text.includes('当前活跃')).toBe(false);
  });
  _test('门控关 → 与今日单标注逐字节一致（含 model 为空的默认模型形态）', () => {
    _expect(
      App._selectionNoticeText({
        value: VALUE,
        tokenInfo: TOKEN,
        pickerLabel: PICKER_LABEL,
        footerModel: 'whatever',
        dual: false,
      })
    ).toBe(`已选择: step-5-preview (claude) · Token: ${TOKEN.source} → ${TOKEN.detail}`);
    _expect(
      App._selectionNoticeText({
        value: { adapter: 'relay', model: null },
        tokenInfo: TOKEN,
        pickerLabel: '默认模型',
        footerModel: null,
        dual: false,
      })
    ).toBe(`已选择: 默认模型 (relay) · Token: ${TOKEN.source} → ${TOKEN.detail}`);
  });
});

_describe('T-054 项① picker 显示标签回填', () => {
  _test('命中 choices → 用选择器里展示的那个标签（含 (来源·池) 后缀）', () => {
    _expect(App._pickerDisplayLabel(VALUE, CHOICES)).toBe(PICKER_LABEL);
    _expect(App._pickerDisplayLabel({ adapter: 'api', model: 'deepseek-chat' }, CHOICES)).toBe(
      'deepseek-chat'
    );
  });
  _test('未命中（F2/自然语言直选不经过选择器）→ 旧形态，只加信息不减信息', () => {
    _expect(App._pickerDisplayLabel({ adapter: 'opencode', model: 'x' }, CHOICES)).toBe(
      'x (opencode)'
    );
    _expect(App._pickerDisplayLabel(VALUE, null)).toBe('step-5-preview (claude)');
    _expect(App._pickerDisplayLabel(VALUE, [])).toBe('step-5-preview (claude)');
  });
  _test('model 为空 → 默认模型（与门控关时的历史文案同形）', () => {
    _expect(App._pickerDisplayLabel({ adapter: 'relay', model: null }, CHOICES)).toBe('默认模型');
  });
});

_describe('T-054 项① 页脚同源（resolveFooterModel 同一叶子）', () => {
  _test('_footerModelFromLive 与「同一组输入直调叶子」相等（不自己发明解析）', () => {
    // 独立重算 refreshFooter 的同一组输入，直调 resolveFooterModel：
    // 两边相等 ⇒ 通知侧没有第二套解析逻辑，两显示位不许静默分叉。
    const gateway = require('../../src/services/gateway/aiGateway');
    const active = gateway.getActiveAdapter ? gateway.getActiveAdapter() : null;
    let autoIntent = false;
    try {
      const autoSelect = require('../../src/services/gateway/autoModelSelect');
      autoIntent =
        autoSelect.isEnabled() &&
        autoSelect.isAutoSelection({
          adapter: process.env.GATEWAY_PREFERRED_ADAPTER,
          model: process.env.GATEWAY_PREFERRED_MODEL,
        });
    } catch {
      /* 叶子不可用 → 与 App.js 的 fail-soft 同口径 */
    }
    const expected = resolveFooterModel({
      activeModel: active && active.activeModel,
      preferredModel: process.env.GATEWAY_PREFERRED_MODEL,
      autoIntent,
    });
    _expect(App._footerModelFromLive()).toBe(expected);
  });
  _test('App.js 里 resolveFooterModel 只有一处调用点，通知/页脚都经它（同源锁）', () => {
    const appSrc = fs.readFileSync(
      path.join(backendRoot, 'src/cli/tui/ink-components/App.js'),
      'utf8'
    );
    // 唯一实现:_resolveFooterFromActive 是页脚与通知共用的那一次解析——出现第二处
    // resolveFooterModel({ 调用就意味着又造了一套解析(病根复发),必须红。
    const calls = appSrc.match(/resolveFooterModel\(\{[\s\S]*?\}\)/g) || [];
    _expect(calls.length).toBe(1);
    for (const c of calls) {
      _expect(c).toContain('activeModel');
      _expect(c).toContain('preferredModel');
      _expect(c).toContain('autoIntent');
    }
    // 两个消费方都接到这个唯一实现上:页脚(refreshFooter)与通知(_footerModelFromLive)。
    const resolveStart = appSrc.indexOf('const resolveModelPicker');
    const refreshStart = appSrc.indexOf('const refreshFooter');
    _expect(refreshStart >= 0).toBe(true);
    _expect(resolveStart > refreshStart).toBe(true);
    _expect(appSrc.slice(refreshStart, resolveStart)).toContain('_resolveFooterFromActive(active)');
    _expect(appSrc.slice(resolveStart)).toContain('_footerModelFromLive()');
    _expect(appSrc).toContain('const live = _resolveFooterFromActive(active);');
  });
  _test('_resolveFooterFromActive：唯一共享解析（activeModel 优先；全空兜底 auto）', () => {
    const savedA = process.env.GATEWAY_PREFERRED_ADAPTER;
    const savedM = process.env.GATEWAY_PREFERRED_MODEL;
    try {
      process.env.GATEWAY_PREFERRED_ADAPTER = '';
      process.env.GATEWAY_PREFERRED_MODEL = '';
      const live = App._resolveFooterFromActive({ activeModel: 'm1' });
      _expect(live.model).toBe('m1');
      _expect(live.autoIntent).toBe(false);
      _expect(App._resolveFooterFromActive(null).model).toBe('auto');
    } finally {
      if (savedA === undefined) delete process.env.GATEWAY_PREFERRED_ADAPTER;
      else process.env.GATEWAY_PREFERRED_ADAPTER = savedA;
      if (savedM === undefined) delete process.env.GATEWAY_PREFERRED_MODEL;
      else process.env.GATEWAY_PREFERRED_MODEL = savedM;
    }
  });
});
