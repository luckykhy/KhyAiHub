'use strict';

/**
 * Colocated contract test for CcSkillCard.js — 「实体卡片 + 渐进式披露」v1 的
 * skill 卡片（存在性证明：今日 TUI 对 skill 零渲染）。
 *
 * 这里钉住的事，逐条对应任务书：
 *   ① 三种 lifecycle 的**符号/色/摘要**三件套同源（账本与画面不分家）。
 *   ② 无计量数据 / 缺 description 都不崩（fail-soft，绝不把渲染树带崩）。
 *   ③ 折叠/展开**行数确定**：`frameRowCount()` 与实际画出来的 Text 行数相等。
 *   ④ 取色全部经 resolvePalette —— 机械判据 = 组件源里无 hex 字面量。
 *   ⑤ 符号只取冻结词表；焦点徽标只在该焦点行出现（§0.7 禁常驻 ▸）。
 *   ⑥ 零新 env 门：组件源里不出现任何 `KHY_` 判定。
 *   ⑦ 不传 skill ⇒ 返 null ⇒ 宿主渲染树与今天逐字节相同（零破坏）。
 *   ⑧ 宿主挂载判据（2026-11-23 任务 B 新增）：`isSkillTool` 只认 `SkillTool`
 *      自己声明的四个名字；`skillCardPropsOfTool` 只填**真有生产者**的字段，
 *      拿不到真技能名 ⇒ null ⇒ 宿主继续画通用工具卡片（不猜、不造形状）。
 *   ⑨ Transcript 挂载分支：没有「画得出卡片」的技能条目时判据为假（⇒ 今天
 *      的单 ProcessGroup 路径）；有则按原相对次序拆成「技能卡 + 过程组」。
 *      这一节**不起 ink**（§0.9.6①），只用假 `h` 遍历元素描述。
 *
 * 本测试**不加载 ink**（tui/AGENTS.md §0.9.6① 的规矩：探针不许自己
 * import('ink')）。ink 命名空间由 props 注入假实现（`Box`/`Text` 取字符串
 * 类型名，`React.createElement` 对字符串类型原样成立），于是可以在**不启动
 * khy、不加载 ink** 的前提下遍历整棵元素树。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const path = require('path');

const React = require('react');

const CcSkillCard = require('./CcSkillCard');
const { resolvePalette } = require('../theme/ccTheme');
const { visWidth } = require('../wrapCell');

const SRC_PATH = path.join(__dirname, 'CcSkillCard.js');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');

/** 注入的假 ink 命名空间（字符串类型名 ⇒ createElement 原样成立，零渲染）。 */
const FAKE_INK = Object.freeze({ Box: 'CcSkillCardBox', Text: 'CcSkillCardText' });

/** 真彩色档色板：与 `ccTheme.js:175` 的 SEMANTIC 原值一致。 */
const PALETTE = resolvePalette({}, { colorDepth: 24, isTTY: true });

/** `src/skills/index.js` `_buildSkill()` 的真实字段形状（抄准，不发明）。 */
function skill(over = {}) {
  return Object.assign(
    {
      name: 'commit',
      description: '生成符合 Conventional Commits 规范的提交信息',
      userInvocable: true,
      trigger: '/commit',
      aliases: [],
      category: 'others',
      tags: ['git'],
      platforms: [],
      paths: null,
      whenToUse: '',
      allowedTools: null,
      disableModelInvocation: false,
      context: 'inline',
      model: null,
      promptPath: null,
      handlerPath: null,
      source: 'built-in',
      dir: 'D:/x/skills/commit',
    },
    over
  );
}

/** `skillCuratorService.js` `recordUsage()` 写的 usage entry 形状。 */
function usage(over = {}) {
  return Object.assign(
    {
      use_count: 3,
      last_activity_at: '2026-11-20T01:02:03.000Z',
      first_used_at: '2026-11-01T00:00:00.000Z',
      state: 'active',
      pinned: true,
      archived_at: null,
      source: 'user',
    },
    over
  );
}

/**
 * 遍历元素树，按文档顺序取出每个 Text 行（文本 + props）。
 * 只认注入的那个 Text 类型名，所以断言不会被 ink 的真实形态干扰。
 */
function rowsOf(el) {
  const out = [];
  const pushText = (props) => {
    const kids = props.children;
    if (Array.isArray(kids)) {
      for (const k of kids) out.push({ text: String(k), props });
    } else {
      out.push({ text: String(kids), props });
    }
  };
  const walk = (node) => {
    if (node == null || node === false || node === true) return;
    if (typeof node === 'string' || typeof node === 'number') return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    if (node.type === FAKE_INK.Text) {
      pushText(node.props || {});
      return;
    }
    const props = node.props || {};
    if (props.children != null) walk(props.children);
  };
  walk(el);
  return out;
}

function render(props) {
  return CcSkillCard(Object.assign({ ink: FAKE_INK, palette: PALETTE }, props));
}

/** 冻结词表（RULES / [DESIGN-ARCH-102] §7.3）+ 三个带 carve-out 的符号。 */
const FROZEN_GLYPHS = ['✓', '✗', '⚠', 'ℹ', '▸', '▾', '→', '⋯', '⠋', '⠙', '⠹', '⠸', '◆', '•', '💭'];

// ── ① 三种 lifecycle 的符号/色/摘要 ────────────────────────────────────────

test('lifecycle ⇒ 符号/色/摘要 三件套（success / running / error）', () => {
  const cases = [
    { lifecycle: 'success', glyph: '✓', color: PALETTE.success },
    { lifecycle: 'running', glyph: '◆', color: PALETTE.warn },
    { lifecycle: 'error', glyph: '✗', color: PALETTE.danger },
  ];
  for (const c of cases) {
    const el = render({ skill: skill(), lifecycle: c.lifecycle });
    const rows = rowsOf(el);
    assert.equal(rows.length, 1, `${c.lifecycle} 折叠态必须恰好 1 行`);
    assert.ok(
      rows[0].text.startsWith(`${c.glyph} `),
      `${c.lifecycle} 首列符号应为 ${c.glyph}，实得 ${rows[0].text}`
    );
    assert.equal(rows[0].props.color, c.color, `${c.lifecycle} 取色应经 resolvePalette`);
    // 摘要 = 注册表 producer 指向的那个纯函数（去掉焦点徽标后逐字相同）。
    const expected = CcSkillCard.summaryLine({ skill: skill(), lifecycle: c.lifecycle });
    assert.equal(rows[0].text, expected);
    assert.ok(expected.startsWith(`${c.glyph} commit`), `摘要应带技能名：${expected}`);
  }
});

test('六态全部有符号，且只取冻结词表', () => {
  for (const lc of CcSkillCard.LIFECYCLES) {
    const line = CcSkillCard.summaryLine({ skill: skill(), lifecycle: lc });
    const glyph = line.slice(0, 1);
    assert.ok(FROZEN_GLYPHS.includes(glyph), `${lc} 的符号 ${glyph} 不在冻结词表`);
  }
});

test('severity:notice ⇒ • 黄（toolOutcomeSeverity 三档，不新造状态）', () => {
  const rows = rowsOf(render({ skill: skill(), lifecycle: 'success', severity: 'notice' }));
  assert.ok(rows[0].text.startsWith('• '), `实得 ${rows[0].text}`);
  assert.equal(rows[0].props.color, PALETTE.warn);
  // 注册表 producer 与渲染仍逐字同源（severity 分支也走同一条判定）。
  assert.equal(
    rows[0].text,
    CcSkillCard.summaryLine({ skill: skill(), lifecycle: 'success', severity: 'notice' })
  );
});

test('未知 lifecycle 回落 running，不抛', () => {
  const rows = rowsOf(render({ skill: skill(), lifecycle: 'nonsense' }));
  assert.ok(rows[0].text.startsWith('◆ '), `实得 ${rows[0].text}`);
});

// ── ② fail-soft ────────────────────────────────────────────────────────────

test('无计量数据时不崩，且不画空计量行', () => {
  const rows = rowsOf(render({ skill: skill(), expanded: true }));
  assert.equal(rows.length, 1 + 1); // header + description
  assert.ok(!rows.some((r) => r.text.includes('计量')), '没有 usage 就不该有计量行');
  assert.ok(!rows.some((r) => r.text.includes('使用 0 次')), '计数纪律：零值不出段');
});

test('usage 全空字段时不崩', () => {
  const rows = rowsOf(render({ skill: skill(), usage: {}, expanded: true }));
  assert.equal(rows.length, 2);
  assert.ok(!rows.some((r) => r.text.includes('计量')));
});

test('description 缺失时不崩（header 仍在）', () => {
  const rows = rowsOf(render({ skill: skill({ description: '' }), usage: usage(), expanded: true }));
  assert.equal(rows.length, 1 + 1); // header + 计量（描述为空 ⇒ 0 行）
  assert.ok(rows[0].text.includes('commit'));
  assert.ok(rows[1].text.includes('计量'));
});

test('畸形 skill / usage / props 一律不抛', () => {
  const bad = [undefined, null, 42, 'x', {}, { name: '' }, { name: 42 }, { name: '   ' }];
  for (const s of bad) {
    assert.equal(render({ skill: s, expanded: true }), null, `skill=${String(s)} 应返 null`);
  }
  // usage 畸形 ⇒ 只丢计量段，header 照画（skill 本身是好的）。
  for (const u of [7, 'nope', [], true]) {
    const rows = rowsOf(render({ skill: skill(), usage: u, expanded: true }));
    assert.equal(rows.length, 2, `usage=${String(u)} 应只丢计量段`);
    assert.ok(rows[0].text.includes('commit'));
  }
});

// ── ③ 折叠/展开行数确定 ────────────────────────────────────────────────────

test('frameRowCount 与实际行数相等（折叠与展开）', () => {
  const collapsed = { skill: skill(), usage: usage() };
  const expanded = { skill: skill(), usage: usage(), expanded: true };
  for (const p of [collapsed, expanded]) {
    const el = render(p);
    const rows = rowsOf(el);
    assert.equal(
      CcSkillCard.frameRowCount(p),
      rows.length,
      '账本与画面必须同源（PermissionsPrompt 的同源纪律）'
    );
  }
  assert.equal(rowsOf(render(collapsed)).length, 1, '折叠态恒 1 行');
  assert.ok(rowsOf(render(expanded)).length > 1, '展开态才出 body');
});

test('帧高是输入的确定函数，且封顶', () => {
  const short = { skill: skill({ description: '短' }), usage: usage(), expanded: true };
  const long = {
    skill: skill({ description: '长'.repeat(400) }),
    usage: usage({ use_count: 99999 }),
    expanded: true,
  };
  const cap = 1 + (CcSkillCard.DESCRIPTION_MAX_ROWS + 1) + (CcSkillCard.MEASURE_MAX_ROWS + 1);
  for (const p of [short, long]) {
    const rows = rowsOf(render(p));
    assert.equal(
      CcSkillCard.frameRowCount(p),
      rows.length,
      '账本与画面必须同源（PermissionsPrompt 的同源纪律）'
    );
    assert.ok(rows.length <= cap, `展开态必须封顶在 ${cap} 行内，实得 ${rows.length}`);
    // 同输入两次 ⇒ 同一行数（确定性，不是"看心情"）。
    assert.equal(rowsOf(render(p)).length, rows.length);
  }
  // 如实边界：本卡的描述/计量在封顶内**折行**，所以行数会随长短变化 ——
  // 这一点测试钉住，防止后人把「确定」误读成「与长短无关」而改坏封顶。
  assert.notEqual(
    rowsOf(render(short)).length,
    rowsOf(render(long)).length,
    '封顶内行数应随内容长短变化（这是设计，不是漂移）'
  );
});

test('无 skill ⇒ frameRowCount 返 null（调用方不记账、不扣行）', () => {
  assert.equal(CcSkillCard.frameRowCount({}), null);
  assert.equal(CcSkillCard.frameRowCount(), null);
  assert.equal(render({}), null, '不传 skill ⇒ 组件返 null ⇒ 今日行为逐字节不变');
});

// ── ④ 取色全部经 resolvePalette ───────────────────────────────────────────

test('组件源无 hex 字面量（机械判据）', () => {
  const hexLiteral = /#[0-9a-fA-F]{3,8}\b/.exec(SRC);
  assert.equal(hexLiteral, null, `源里出现 hex 字面量：${hexLiteral && hexLiteral[0]}`);
});

test('所有颜色都是 resolvePalette 的解算值', () => {
  const allowed = new Set(Object.values(PALETTE));
  const seen = new Set();
  for (const lc of CcSkillCard.LIFECYCLES) {
    for (const expanded of [false, true]) {
      for (const r of rowsOf(render({ skill: skill(), usage: usage(), lifecycle: lc, expanded }))) {
        if (r.props.color) seen.add(r.props.color);
      }
    }
  }
  assert.ok(seen.size > 0, '至少该有着色行');
  for (const c of seen) {
    assert.ok(allowed.has(c), `颜色 ${c} 不是 resolvePalette 的解算值`);
  }
});

test('16 色档不把 SGR 拼串喂给 ink（已知缺陷降级到命名色）', () => {
  const degraded = resolvePalette({}, { colorDepth: 4, isTTY: true });
  const rows = rowsOf(
    render({ skill: skill(), lifecycle: 'error', palette: degraded })
  );
  assert.equal(rows[0].props.color, 'red', '16 色档应落 ANSI 命名色，而不是带 hex 的 SGR 串');
});

// ── ⑤ 符号与焦点徽标 ───────────────────────────────────────────────────────

test('焦点徽标只在该焦点行出现，不常驻', () => {
  const plain = rowsOf(render({ skill: skill(), expanded: true }));
  assert.ok(!plain.some((r) => r.text.startsWith('▸')), '未聚焦时任何行都不该有 ▸');
  const focused = rowsOf(render({ skill: skill(), usage: usage(), expanded: true, focused: true }));
  assert.ok(focused[0].text.startsWith('▸ '), '聚焦行首应有 ▸ 前缀');
  assert.ok(!focused.slice(1).some((r) => r.text.startsWith('▸')), '▸ 不许扩散到 body 行');
});

test('body 行不带状态符号（§0.7：状态信号不溢出到每一行）', () => {
  const rows = rowsOf(render({ skill: skill(), usage: usage(), expanded: true }));
  for (const r of rows.slice(1)) {
    for (const g of ['✓', '✗', '⚠', '◆', '•']) {
      assert.ok(!r.text.startsWith(g), `body 行不该带状态符号 ${g}：${r.text}`);
    }
  }
});

test('超宽 header 被钳成一行（不许 ink 二次折行把帧高撑爆）', () => {
  CcSkillCard._resetPlanCacheForTest();
  const long = { skill: skill({ name: 'x'.repeat(200), category: 'y'.repeat(80) }), cols: 40 };
  const rows = rowsOf(render(long));
  assert.equal(rows.length, 1, '钳宽后仍必须只有 1 行');
  assert.equal(CcSkillCard.frameRowCount(long), 1, '账本与画面同源');
  assert.ok(visWidth(rows[0].text) <= 38, `实得显示宽 ${visWidth(rows[0].text)}`);
});

// ── ⑥ 零新 env 门 + 注册表绑定 ────────────────────────────────────────────

test('组件源无 KHY_* env 门控', () => {
  const hits = SRC.match(/process\.env(\.|\[)/g) || [];
  assert.deepEqual(hits, [], '本文件不得自己读 env（取色走宿主注入或 resolvePalette 默认参）');
  assert.equal(/KHY_[A-Z0-9_]+/.test(SRC), false, '不得新增 KHY_* 门控');
});

test('注册表绑定：producer 指向本文件的导出', () => {
  const b = CcSkillCard.REGISTRY_BINDING;
  assert.equal(b.kind, 'skill');
  assert.equal(b.component, 'CcSkillCard');
  assert.equal(typeof CcSkillCard[b.producer.split('.')[1]], 'function', 'producer 必须是已导出函数');
  assert.ok(CcSkillCard.LIFECYCLES.includes('success'));
});

// ── R4 与文件卫生 ─────────────────────────────────────────────────────────

test('R4：文件不超过 2500 行；LF 行尾、UTF-8 无 BOM', () => {
  const lines = SRC.split('\n');
  assert.ok(lines.length <= 2500, `实得 ${lines.length} 行`);
  assert.ok(SRC.length > 0);
  assert.notEqual(SRC[0], '\uFEFF', '不得带 BOM');
  const cr = SRC.split('\r').length - 1;
  assert.equal(cr, 0, '新文件必须 LF 行尾');
});

test('render 中不建新对象：计划是冻结的', () => {
  const plan = CcSkillCard.buildPlan({ skill: skill(), expanded: true });
  assert.ok(Object.isFrozen(plan));
  assert.ok(Object.isFrozen(plan.rows));
});

// ── ⑦ 宿主挂载判据（Transcript 的 skill 挂载点只消费这两个导出）────────────

/** `src/tools/SkillTool/index.js` 的真实工具条目形状（live：input 是对象）。 */
function skillToolCall(over = {}) {
  return Object.assign(
    {
      name: 'Skill',
      input: { skill: 'commit', args: "-m 'Fix bug'" },
      result: {
        success: true,
        skill: 'commit',
        output: 'committed',
        message: '技能 /commit 执行成功',
      },
    },
    over
  );
}

test('isSkillTool 只认 SkillTool 自己声明的四个名字', () => {
  for (const n of [
    'Skill',
    'skill',
    'SKILL',
    'slash_command',
    'slashcommand',
    'invoke_skill',
    'invokeskill',
    ' skill ',
  ]) {
    assert.equal(CcSkillCard.isSkillTool({ name: n }), true, `${n} 应被认作技能调用`);
  }
  // toolName / tool 兜底键（与 ToolLines 取工具名的优先级同款）
  assert.equal(CcSkillCard.isSkillTool({ toolName: 'Skill' }), true);
  assert.equal(CcSkillCard.isSkillTool({ tool: 'skill' }), true);
  for (const n of ['Read', 'Bash', 'skillload', 'skilllearning', 'SkillTool', 'toolssearch', '']) {
    assert.equal(CcSkillCard.isSkillTool({ name: n }), false, `${n} 不该被认作技能调用`);
  }
  for (const bad of [undefined, null, 42, 'skill', 'Skill', [], {}, { name: 42 }, { name: null }]) {
    assert.equal(CcSkillCard.isSkillTool(bad), false, `畸形入参 ${String(bad)} 应返 false`);
  }
});

test('live 工具条目 ⇒ props 只有真有生产者的字段', () => {
  const tool = skillToolCall();
  const base = { skill: { name: 'commit' }, lifecycle: 'success' };
  assert.deepEqual(CcSkillCard.skillCardPropsOfTool(tool), base);
  assert.deepEqual(CcSkillCard.skillCardPropsOfTool(tool, {}), base);
  assert.deepEqual(CcSkillCard.skillCardPropsOfTool(tool, undefined), base);
  // expanded 只在宿主显式展开时出现（Ctrl+O 层给，committed 区不给）
  assert.deepEqual(CcSkillCard.skillCardPropsOfTool(tool, { expanded: true }), {
    ...base,
    expanded: true,
  });
});

test('props 的键封闭在白名单内（没有生产者的字段一个都不填）', () => {
  const allowed = ['skill', 'lifecycle', 'severity', 'expanded'];
  for (const opts of [undefined, {}, { expanded: true }]) {
    const p = CcSkillCard.skillCardPropsOfTool(skillToolCall(), opts);
    for (const k of Object.keys(p)) {
      assert.ok(allowed.includes(k), `不得填写没有生产者的键 ${k}`);
    }
    assert.deepEqual(Object.keys(p.skill), ['name'], 'skill 只带 name');
  }
});

test('lifecycle：失败 ⇒ error / 无结果 ⇒ running / notice ⇒ • 档', () => {
  const fail = skillToolCall({
    result: { success: false, skill: 'commit', error: 'Skill "commit" not found' },
  });
  assert.equal(CcSkillCard.skillCardPropsOfTool(fail).lifecycle, 'error');
  const pending = { name: 'Skill', input: { skill: 'commit' } };
  assert.equal(
    CcSkillCard.skillCardPropsOfTool(pending).lifecycle,
    'running',
    '没有结果对象 ⇒ 在途，不假装完成'
  );
  const notice = skillToolCall({ result: { success: false, skill: 'commit', severity: 'notice' } });
  assert.deepEqual(CcSkillCard.skillCardPropsOfTool(notice), {
    skill: { name: 'commit' },
    lifecycle: 'success',
    severity: 'notice',
  });
});

test('技能名的两个真源：入参 skill / 结果 skill（持久化 JSON 字符串也覆盖）', () => {
  // ① 入参（live：对象）
  assert.equal(CcSkillCard.skillCardPropsOfTool(skillToolCall()).skill.name, 'commit');
  // ② 入参是持久化投影写下的 JSON 字符串（_summarizeParamsForPersist）
  const persisted = { name: 'skill', input: '{"skill":"pdf","args":"1"}', result: { success: true } };
  assert.equal(CcSkillCard.skillCardPropsOfTool(persisted).skill.name, 'pdf');
  // ③ 入参没有 skill ⇒ 回落结果的 skill（SkillTool.execute 两种返回值都带它）
  const fromResult = {
    name: 'Skill',
    input: { args: '123' },
    result: { success: true, skill: 'review-pr' },
  };
  assert.equal(CcSkillCard.skillCardPropsOfTool(fromResult).skill.name, 'review-pr');
  // ④ 被 _PARAMS_SUMMARY_MAX 砍断的 JSON 解不动 ⇒ 无卡片，绝不从显示文本猜
  const truncated = {
    name: 'skill',
    input: `{"skill":"commit","args":"${'x'.repeat(300)}`,
    result: { success: true },
  };
  assert.equal(CcSkillCard.skillCardPropsOfTool(truncated), null);
});

test('拿不到真技能名 / 不是技能工具 ⇒ null（宿主继续画通用工具卡片）', () => {
  const cases = [
    { name: 'Skill', input: { args: 'x' }, result: { success: true } }, // 两个真源都没有
    { name: 'Skill', input: 'not json at all', result: { success: true } }, // 解不动
    { name: 'Skill', input: { skill: '   ' }, result: { success: true } }, // 空名字
    { name: 'Read', input: { file_path: 'a.js' }, result: { success: true } },
    { name: 'Bash', input: { command: 'ls' }, result: { success: true } },
  ];
  for (const t of cases) {
    assert.equal(CcSkillCard.skillCardPropsOfTool(t), null, `${t.name} 应回落通用卡片`);
    assert.equal(CcSkillCard.skillCardPropsOfTool(t, { expanded: true }), null);
  }
});

test('畸形入参一律 null，绝不抛', () => {
  const bad = [
    undefined,
    null,
    42,
    'skill',
    'Skill',
    [],
    {},
    true,
    { name: 42 },
    { name: 'Skill', input: 42 },
    { name: 'Skill', input: null, result: null },
    { name: 'Skill', input: '[]', result: { success: true } },
  ];
  for (const t of bad) {
    assert.equal(CcSkillCard.skillCardPropsOfTool(t), null, `${JSON.stringify(t)} 应返 null`);
    assert.equal(CcSkillCard.skillCardPropsOfTool(t, { expanded: true }), null);
  }
});

test('同一 tool 对象反复问 ⇒ 同一份 props（planOf 身份缓存才命中，§0.2）', () => {
  CcSkillCard._resetPlanCacheForTest();
  const tool = skillToolCall();
  const a = CcSkillCard.skillCardPropsOfTool(tool, {});
  const b = CcSkillCard.skillCardPropsOfTool(tool, {});
  assert.equal(a, b, '同一 tool + 同一 expanded ⇒ 必须复用同一份 props（引用相等）');
  assert.ok(Object.isFrozen(a), '复用的 props 也必须是冻结的');
  assert.equal(a.skill, b.skill, 'skill 引用稳定 ⇒ 卡片内部的 planOf 才命中');
  // 展开态是缓存键的一部分：同一 tool 在 committed 区（false）与展开层（true）
  // 必须拿到不同的两份，否则展开层永远画折叠态。
  const open = CcSkillCard.skillCardPropsOfTool(tool, { expanded: true });
  assert.notEqual(open, a);
  assert.equal(open.expanded, true);
  // 换一条 tool（不可变替换出来的新对象）⇒ 重算
  const next = skillToolCall({ input: { skill: 'pdf' } });
  assert.notEqual(CcSkillCard.skillCardPropsOfTool(next, {}), a);
  assert.equal(CcSkillCard.skillCardPropsOfTool(next, {}).skill.name, 'pdf');
  CcSkillCard._resetPlanCacheForTest();
});

test('props 直接喂组件 ⇒ 画出真卡（挂载点下游，帧高仍同源）', () => {
  const cases = [
    { tool: skillToolCall(), glyph: '✓' },
    { tool: skillToolCall({ result: { success: false, skill: 'commit', error: 'x' } }), glyph: '✗' },
    { tool: { name: 'Skill', input: { skill: 'commit' } }, glyph: '◆' },
  ];
  for (const c of cases) {
    const p = CcSkillCard.skillCardPropsOfTool(c.tool, { expanded: true });
    const rows = rowsOf(render(p));
    assert.equal(rows.length, 1, '今日无 description/usage 生产者 ⇒ 展开态也只有 header 一行');
    assert.ok(rows[0].text.startsWith(`${c.glyph} commit`), `实得 ${rows[0].text}`);
    assert.equal(CcSkillCard.frameRowCount(p), rows.length, '账本与画面同源');
  }
});

// ── ⑧ Transcript 挂载分支（不起 ink：只测两个纯判据）────────────────────────

test('Transcript 挂载：没有画得出卡片的技能条目 ⇒ 判据为假（今日路径）', () => {
  const Transcript = require('./Transcript');
  const read = { name: 'Read', input: { file_path: 'a.js' }, result: { success: true } };
  const edit = { name: 'Edit', input: { file_path: 'b.js' }, result: { success: true } };
  assert.equal(Transcript.hasSkillToolEntry([read, edit]), false);
  assert.equal(Transcript.hasSkillToolEntry([]), false);
  assert.equal(Transcript.hasSkillToolEntry(null), false);
  assert.equal(Transcript.hasSkillToolEntry(undefined), false);
  // Skill 工具但拿不到真技能名 ⇒ 仍算「没有」—— 那条今天本就走通用卡片，
  // 判据若为真就会白拆一次、把 key 从 `g${i}` 改成 `g${i}p0`。
  assert.equal(
    Transcript.hasSkillToolEntry([{ name: 'Skill', input: { args: 'x' }, result: { success: true } }]),
    false
  );
  assert.equal(Transcript.hasSkillToolEntry([skillToolCall()]), true);
});

test('Transcript 挂载：按原相对次序拆成「技能卡 + 过程组」', () => {
  const Transcript = require('./Transcript');
  const ProcessGroup = require('./ProcessGroup');
  const h = (type, props) => ({ type, props });
  const read = { name: 'Read', input: { file_path: 'a.js' }, result: { success: true } };
  const edit = { name: 'Edit', input: { file_path: 'b.js' }, result: { success: true } };
  const skill = skillToolCall();

  // 混合：Read → Skill → Edit ⇒ 过程组 / 卡片 / 过程组，次序不乱
  const mixed = Transcript.skillToolSectionNodes([read, skill, edit], false, 'g0', h);
  assert.equal(mixed.length, 3);
  assert.equal(mixed[0].type, ProcessGroup);
  assert.deepEqual(mixed[0].props.tools, [read]);
  assert.equal(mixed[1].type, CcSkillCard);
  assert.deepEqual(mixed[1].props, { key: 'g0s1', skill: { name: 'commit' }, lifecycle: 'success' });
  assert.equal(mixed[2].type, ProcessGroup);
  assert.deepEqual(mixed[2].props.tools, [edit]);
  // 折叠态不传 expanded（committed 区语义）
  assert.equal(mixed[1].props.expanded, undefined);

  // 连续的普通工具仍合成一个过程组（与今天同义）
  const head = Transcript.skillToolSectionNodes([skill, read, edit], false, 'g1', h);
  assert.equal(head.length, 2);
  assert.equal(head[0].type, CcSkillCard);
  assert.equal(head[1].type, ProcessGroup);
  assert.deepEqual(head[1].props.tools, [read, edit]);

  // 展开层：expanded 透传到卡片
  const open = Transcript.skillToolSectionNodes([skill], true, 'g2', h);
  assert.equal(open.length, 1);
  assert.equal(open[0].props.expanded, true);

  // 全是技能 ⇒ 全是卡片；空组 ⇒ 空
  const allSkill = Transcript.skillToolSectionNodes([skill, skillToolCall({ input: { skill: 'pdf' }, result: { success: true, skill: 'pdf' } })], false, 'g3', h);
  assert.equal(allSkill.length, 2);
  for (const n of allSkill) assert.equal(n.type, CcSkillCard);
  assert.deepEqual(Transcript.skillToolSectionNodes([], false, 'g4', h), []);

  // 退化：Skill 工具但拿不到名字 ⇒ 与今天一样合成一个过程组，不出卡片
  const degraded = Transcript.skillToolSectionNodes(
    [{ name: 'Skill', input: { args: 'x' }, result: { success: true } }, read],
    false,
    'g5',
    h
  );
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].type, ProcessGroup);
  assert.equal(degraded[0].props.tools.length, 2);
});

// ── ⑩ 列宽横扫：行/列不变量在全部宽度与极端外部数据下都成立 ─────────────────
//
// 为什么单独立一节：既有用例都用固定列宽，而「帧高账本与画面一致」这条承诺的
// 唯一杀手是**列宽**——header 是拼出来的，body 走 fieldRows/clipCell，
// 任一条在某个宽度下漏钳，ink 就会二次折行：账本记 1 行、画面画 3 行，
// 正是 wrapCell.js 文件头记的那个历史 bug 类。
// 本节把 2026-11-23 的一次性探针（15 列宽 × 展开/焦点 × 12 种极端数据，
// 共 720 组合，探针结果 NO DEFECTS）固化成永久断言。

const SWEEP_COLS = [8, 10, 12, 14, 16, 20, 24, 30, 40, 60, 80, 100, 120, 200, 400];
const SWEEP_SKILL = {
  name: 'commit',
  description: '生成符合 Conventional Commits 规范的提交信息，并根据暂存区变更自动推断类型与范围。',
  category: 'others',
  source: 'built-in',
};
const SWEEP_USAGE = { use_count: 3, first_used_at: 1, last_activity_at: 2, state: 'active', pinned: false };
const SWEEP_EXTREMES = [
  { label: 'regular', skill: SWEEP_SKILL, usage: SWEEP_USAGE },
  { label: '200col-name', skill: Object.assign({}, SWEEP_SKILL, { name: 'x'.repeat(200) }) },
  { label: '200col-category', skill: Object.assign({}, SWEEP_SKILL, { category: 'c'.repeat(200) }) },
  { label: '200col-source', skill: Object.assign({}, SWEEP_SKILL, { source: 's'.repeat(200) }) },
  { label: 'empty-desc', skill: Object.assign({}, SWEEP_SKILL, { description: '' }) },
  { label: 'no-desc-field', skill: { name: 'a', category: 'b', source: 'c' } },
  { label: 'name-not-string', skill: Object.assign({}, SWEEP_SKILL, { name: 42 }) },
  { label: 'name-blank', skill: Object.assign({}, SWEEP_SKILL, { name: '   ' }) },
  { label: 'usage-malformed', skill: SWEEP_SKILL, usage: { use_count: 'abc' } },
  { label: 'usage-missing', skill: SWEEP_SKILL, usage: undefined },
  { label: 'cjk-desc', skill: Object.assign({}, SWEEP_SKILL, { description: '中文描述'.repeat(30) }) },
  { label: 'emoji-desc', skill: Object.assign({}, SWEEP_SKILL, { description: '🎉'.repeat(40) }) },
];

test('sweep: every row visible width <= content width (no ink re-wrap)', () => {
  const bad = [];
  for (const e of SWEEP_EXTREMES) {
    for (const cols of SWEEP_COLS) {
      for (const expanded of [false, true]) {
        for (const focused of [false, true]) {
          const plan = CcSkillCard.buildPlan({
            skill: e.skill, usage: e.usage, cols, expanded, focused,
          });
          if (!plan) continue;
          for (let i = 0; i < plan.rows.length; i += 1) {
            const w = visWidth(plan.rows[i]);
            if (w > plan.cols) {
              bad.push(`${e.label} cols=${cols} exp=${expanded} foc=${focused} row#${i} w=${w}>${plan.cols}`);
            }
          }
        }
      }
    }
  }
  assert.deepStrictEqual(bad, [], 'a row exceeds the content width - ink will re-wrap and the ledger will lie');
});

test('sweep: frameRowCount equals the real row count at every width', () => {
  const bad = [];
  for (const e of SWEEP_EXTREMES) {
    for (const cols of SWEEP_COLS) {
      for (const expanded of [false, true]) {
        for (const focused of [false, true]) {
          const plan = CcSkillCard.buildPlan({
            skill: e.skill, usage: e.usage, cols, expanded, focused,
          });
          const fr = CcSkillCard.frameRowCount({
            skill: e.skill, usage: e.usage, cols, expanded, focused,
          });
          // plan 为 null（如 name 非字符串）时 frameRowCount 返 null、行数 0 —— 两者等价，
          // 不能拿 null !== 0 判失败（第一版就这么假红）。
          const rows = plan ? plan.rows.length : 0;
          if ((fr || 0) !== rows) bad.push(`${e.label} cols=${cols} exp=${expanded}: frameRowCount=${fr} rows=${rows}`);
        }
      }
    }
  }
  assert.deepStrictEqual(bad, [], 'frameRowCount disagrees with the painted row count');
});

test('sweep: expanded row count has a hard cap (frame height determinism)', () => {
  const cap = 1 + (CcSkillCard.DESCRIPTION_MAX_ROWS + 1) + (CcSkillCard.MEASURE_MAX_ROWS + 1);
  for (const e of SWEEP_EXTREMES) {
    for (const cols of SWEEP_COLS) {
      const plan = CcSkillCard.buildPlan({ skill: e.skill, usage: e.usage, cols, expanded: true });
      if (plan) {
        assert.ok(
          plan.rows.length <= cap,
          `${e.label} cols=${cols} expanded ${plan.rows.length} rows > cap ${cap}`
        );
      }
    }
  }
});

test('sweep: malformed cols never throws and falls back to the 80-col rule', () => {
  for (const cols of ['abc', -5, 0, 11, null, undefined, {}, [], NaN, Infinity]) {
    for (const expanded of [false, true]) {
      const plan = CcSkillCard.buildPlan({ skill: SWEEP_SKILL, usage: SWEEP_USAGE, cols, expanded });
      assert.ok(plan, `cols=${JSON.stringify(cols)} exp=${expanded} returned null`);
      assert.ok(plan.cols > 0, `cols=${JSON.stringify(cols)} resolved to a non-positive content width`);
      for (const row of plan.rows) assert.ok(visWidth(row) <= plan.cols);
    }
  }
});

// ── (11) A booked gap: the mounted path yields a header-only card ──────────
//
// Not a defect - a BLOCKED enhancement, pinned here so the next round does not
// mistake it for a regression. `skillCardPropsOfTool` fills only
// `{skill:{name}, lifecycle, severity?, expanded?}`, because the producers for
// description / category / source / usage are NOT on the render path:
//   - description/category/source truth is `src/skills/index.js` (`_buildSkill()`),
//     and `src/cli/tui/**` has ZERO require precedent for `src/skills` (grep: 0 hits);
//   - usage truth is `services/skillCuratorService.js`, which the TUI also does not read.
// Filling them opens a new cross-layer edge - a layering ruling (DOMAIN-DEPS /
// cross-layer-require), not a rendering detail. Until that ruling lands, the
// DESCRIPTION_MAX_ROWS / MEASURE_MAX_ROWS machinery legitimately produces no
// second row on the mounted path. Known state, not broken.

test('booked gap: a live tool yields name-only props, so the mounted card is one row', () => {
  const props = CcSkillCard.skillCardPropsOfTool({
    name: 'Skill', input: { skill: 'commit', args: 'x' }, result: { success: true, skill: 'commit' },
  }, { expanded: true });
  assert.ok(props, 'no props');
  assert.deepStrictEqual(Object.keys(props.skill), ['name'], 'only name has a producer');
  const plan = CcSkillCard.buildPlan(props);
  assert.equal(plan.rows.length, 1, 'the mounted path is header-only - this is the booked gap');
  assert.ok(plan.rows[0].includes('commit'), 'the header should carry the skill name');
});

test('booked gap: with the fields explicitly supplied, the body rows do appear (machinery is sound)', () => {
  const plan = CcSkillCard.buildPlan({
    skill: SWEEP_SKILL, usage: SWEEP_USAGE, expanded: true, cols: 80,
  });
  assert.ok(plan.rows.length > 1, 'body rows should appear once the fields are present');
  // 标签常量：DESC_LABEL = '  '（缩进）、MEASURE_LABEL = '计量 '
  // （CcSkillCard.js:215-216）——断言按真实常量写，不按想象写。
  assert.ok(plan.rows.some((r) => r.startsWith('  ') && r.trim().length > 2),
    'a description row should exist');
  assert.ok(plan.rows.some((r) => r.startsWith('计量 ')), 'a measure row should exist');
  assert.ok(plan.rows.join('\n').includes('使用 3 次'), 'the measure row should carry the usage count');
});
