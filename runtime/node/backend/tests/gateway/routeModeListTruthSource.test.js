'use strict';

/**
 * routeModeListTruthSource.test.js — 档名列表的唯一真源是档位卡，不是任何一处硬编码。
 *
 * 起因（§16.4aj）：完成度审计新增的「§7 接线点现场在位性」把 `③` 与 `①` 读成 FAIL，
 * 顺着查发现供数点 `gatewayModelChoices.js` 里写着
 * `const ORDER = ['auto', 'extreme', 'perf', 'economy']` —— 它是档位卡的**第二份真源**。
 * 危险不在「现在不一致」，而在不一致时的表现：那个循环是 `if (!mode) continue`，
 * 所以卡里改名或加档 ⇒ 那一行在选择器里静默消失，没有任何测试会红。
 *
 * 漂移修复（批33 · T-054 收尾三线头之三）：下方源码形状锁原钉
 * 「gatewayModelChoices.js 调 listModes(」。批10（ca2e3023，2026-10-25）把模式轴供数
 * 下沉到 `services/gateway/modelEntryCollection.js` 的 collectAutoSpec——ORDER 改由
 * `routingMode.listModes({ card })` 现场派生，硬编码数组连同 `if (!mode) continue`
 * 的静默消失风险一起搬走；gatewayModelChoices 只剩呈现（collectModelEntries 委托 +
 * buildModeChoices 上色）。原锁自此恒红：**供数点漂移，不是回归**。故先立 A/B 行为证
 * （生产路径 collectAutoSpec 换卡即换行，逐字跟随），再把形状锁移到新供数点；负向
 * 断言（不得有第二份硬编码真源）新旧两处都保留——强度只增不减，不为绿灯放宽。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const BE = path.resolve(__dirname, '..', '..');
const rm = require(path.join(BE, 'src/services/gateway/routingMode'));
const autoSelect = require(path.join(BE, 'src/services/gateway/autoModelSelect'));

// 五档卡：**由真卡深拷贝再插一档并改名**，而不是手写一份卡。
// 手写的代价本轮实测过一次：我把 band 的两端写反（真卡是 T0=最强，floor 是较弱那一端），
// `resolveMode` 判「卡坏」直接返回 null ⇒ 测试红的是我的夹具，不是产品。
const REAL_CARD = rm._loadCard();
const FIVE = {
  ...REAL_CARD,
  modes: (() => {
    const m = JSON.parse(JSON.stringify(REAL_CARD.modes));
    const out = {};
    for (const [k, v] of Object.entries(m)) {
      // 两件事一起做：把 perf **改名**（硬编码档名的代码会漏掉这一行）+ 复制出一第五档
      // （硬编码「四行」的代码会少画一行）。
      out[k === 'perf' ? 'fastlane' : k] = v;
      if (k === 'economy') out['eco2'] = { ...v, label: '经济二号' };
    }
    return out;
  })(),
};

test('档位卡说了算：五档卡 ⇒ listModes 出五条且顺序就是卡里的顺序', () => {
  const list = rm.listModes({ card: FIVE });
  assert.deepEqual(
    list.map((m) => m.key),
    ['auto', 'extreme', 'fastlane', 'economy', 'eco2'],
    `列表应逐字跟随卡，实际 ${JSON.stringify(list.map((m) => m.key))}`
  );
  for (const m of list) {
    assert.ok(rm.resolveMode(m.key, { card: FIVE }), `${m.key} 在卡里却解不出档 ⇒ 选择器会静默少一行`);
  }
});

test('正对照：真卡四档 ⇒ 恰好四条，不是硬编码出来的四个名字', () => {
  const real = rm.listModes();
  assert.strictEqual(real.length, 4, `真卡应列出 4 档，实际 ${real.length}`);
  for (const m of real) {
    assert.ok(rm.resolveMode(m.key, { card: REAL_CARD }), `真档 ${m.key} 解不出 ⇒ 下面那条对照无意义`);
  }
  assert.notStrictEqual(
    rm.listModes({ card: FIVE }).length,
    real.length,
    '换卡后条数没变 ⇒ 列表被卡之外的东西钉住了（就是本文件钉的缺陷）'
  );
});

test('渲染侧不补数：给几条 specs 就画几行，costHint 原样带出', () => {
  const specs = rm.listModes({ card: FIVE }).map((m, i) => ({
    key: m.key,
    label: m.label,
    intent: m.intent,
    costHint: `~${i}`,
    preview: '',
    current: i === 0,
  }));
  const rows = autoSelect.buildModeChoices({ modes: specs });
  assert.strictEqual(rows.length, 5, `5 条输入应画 5 行，实际 ${rows.length}`);
  assert.ok(rows.every((r) => /~\d/.test(r.name + r.primary + r.secondary)), 'costHint 被丢了');
  // 空输入必须画空，而不是回落成「四个默认档」——那正是硬编码会藏身的地方。
  assert.deepStrictEqual(autoSelect.buildModeChoices({ modes: [] }), []);
});

// ── 漂移修复（批33）：A/B 行为证——生产供数点确实经 modelEntryCollection 且行为正确 ──
// 形状锁红要先证明是漂移再改锁：这条测试就是证明。生产路径是
// gatewayModelChoices.buildGatewayModelChoices → collectModelEntries →
// collectAutoSpec → routingMode.listModes({ card })；直接测 collectAutoSpec
// （供数点本体）换卡后的产物，换卡即换行 ⇒ 档名只从卡来，没有第二份真源。
test('A/B 行为证：生产供数点（collectAutoSpec）逐字跟随档位卡，换卡即换行', () => {
  const mec = require(path.join(BE, 'src/services/gateway/modelEntryCollection'));
  const entries = [
    { value: { adapter: 'api', model: 'step-5-preview' }, disabled: false },
    { value: { adapter: 'api', model: 'deepseek-chat' }, disabled: false },
  ];
  const savedInline = process.env.KHY_ROUTING_MODES_JSON;
  const savedAdapter = process.env.GATEWAY_PREFERRED_ADAPTER;
  const savedModel = process.env.GATEWAY_PREFERRED_MODEL;
  try {
    // A：变异五档卡（perf 改名 fastlane + 复制出 eco2）经**生产路径**取数。
    // 内联 JSON 是 _loadCard 的第一优先源（先于模块缓存），故不必动磁盘上的真卡。
    process.env.KHY_ROUTING_MODES_JSON = JSON.stringify(FIVE);
    delete process.env.GATEWAY_PREFERRED_ADAPTER;
    delete process.env.GATEWAY_PREFERRED_MODEL;
    const five = mec.collectAutoSpec(entries);
    assert.ok(five && five.kind === 'mode-axis', '模式轴应经生产路径产出');
    assert.deepEqual(
      five.modes.map((m) => m.key),
      ['auto', 'extreme', 'fastlane', 'economy', 'eco2'],
      `生产供数点应逐字跟随卡（含改名档 fastlane 与新档 eco2），实际 ${JSON.stringify(
        five.modes.map((m) => m.key)
      )}`
    );
    // B：同一生产路径换回真卡（撤掉内联 → 落回仓内真卡）→ 恰好四档。
    // 与下方正对照互为 A/B：同一个 collectAutoSpec，输入卡不同，产物行数/档名就不同。
    delete process.env.KHY_ROUTING_MODES_JSON;
    const real = mec.collectAutoSpec(entries);
    assert.deepEqual(
      real.modes.map((m) => m.key),
      ['auto', 'extreme', 'perf', 'economy'],
      `真卡应经生产路径产出四档，实际 ${JSON.stringify(real.modes.map((m) => m.key))}`
    );
  } finally {
    if (savedInline === undefined) delete process.env.KHY_ROUTING_MODES_JSON;
    else process.env.KHY_ROUTING_MODES_JSON = savedInline;
    if (savedAdapter === undefined) delete process.env.GATEWAY_PREFERRED_ADAPTER;
    else process.env.GATEWAY_PREFERRED_ADAPTER = savedAdapter;
    if (savedModel === undefined) delete process.env.GATEWAY_PREFERRED_MODEL;
    else process.env.GATEWAY_PREFERRED_MODEL = savedModel;
  }
});

// 漂移修复后的形状锁：钉**新供数点** modelEntryCollection.js（批10 下沉地块），
// 旧位置 gatewayModelChoices.js 转为「呈现薄壳」看守——负向断言两处都留。
test('供数点不再有第二份档名真源（源码形状锁，钉新供数点 modelEntryCollection）', () => {
  // 新供数点：模式轴规格由 services/gateway/modelEntryCollection.js 的 collectAutoSpec
  // 产出，档名从 listModes({ card }) 现场派生（ORDER 不再是字面量数组）。
  const supply = fs.readFileSync(
    path.join(BE, 'src/services/gateway/modelEntryCollection.js'),
    'utf8'
  );
  assert.match(
    supply,
    /listModes\(/,
    '新供数点应调 listModes() 从档位卡取列表（漂移修复：原锁钉的 gatewayModelChoices 已把供数下沉至此）'
  );
  assert.doesNotMatch(
    supply,
    /ORDER\s*=\s*\[\s*['"]auto['"]/,
    '新供数点里又出现了硬编码档名数组 ⇒ 与档位卡形成第二份真源，卡改名时那一档会静默消失'
  );
  // 旧位置（presentation 薄壳）继续看守两件事：硬编码不许复活；且钉住「供数已下沉」
  // 这一漂移事实——它经 collectModelEntries 委托采集叶，自己不再直接调 listModes
  // （此处复活直接调用 = 出现第二个供数点，正是本文件自 2026-10-07 起钉的缺陷形态）。
  const shell = fs.readFileSync(
    path.join(BE, 'src/cli/handlers/gatewayModelChoices.js'),
    'utf8'
  );
  assert.doesNotMatch(
    shell,
    /ORDER\s*=\s*\[\s*['"]auto['"]/,
    '选择器里又出现了硬编码档名数组 ⇒ 与档位卡形成第二份真源，卡改名时那一档会静默消失'
  );
  assert.doesNotMatch(
    shell,
    /listModes\(/,
    '选择器薄壳不应再直接调 listModes（供数在采集叶；此处复活即第二供数点）'
  );
  assert.match(shell, /collectModelEntries\(/, '选择器应经 collectModelEntries 委托采集叶供数');
});
