'use strict';

/**
 * claimReconciler.quantityContext.test.js — 数量/统计语境的动词不是动作声称。
 *
 * 为什么必须存在：`CLAIM_FAMILIES` 的 claim 正则匹配**裸动词**（`删除了?` /
 * `修改了?(文件|代码)?` / `创建了?(文件)?` / `测试…通过`），于是任何
 * git status 汇报、测试计数汇报都会被误判成「缺少成功的 Delete/Edit/Write 记录」。
 * 2026-11-30 真实任务实测复现：模型汇报
 * 「987 项变更，其中 756 项已修改、11 项已删除」，答复末尾被追加两条
 * 它根本没做过的动作的证伪——把一份正确的汇报变成"未被背书"的样子。
 *
 * 判据：动词紧前面是「数字 + 量词（可再跟名词 + 已/被/有）」→ 状态描述，跳过。
 * 反向对照同文件钉住：第一人称的动作声称（"我删除了…"）仍然必须被抓到。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const mod = require('./claimReconciler');
const ON = { env: {} };

const NO_LOG = []; // 无任何成功工具 → 凡被判为"动作声称"的都会成为矛盾

test('数量语境的动词不构成动作声称（git status 汇报）', () => {
  const text =
    '**总量**：987 项变更，其中 756 项已修改（` M`）、220 项未跟踪（`??`）、11 项已删除（` D`）。';
  assert.deepStrictEqual(mod.reconcile(text, NO_LOG, ON).contradictions, []);
});

test('数量在后的计数标签也不构成动作声称（表格/清单行）', () => {
  // 实测第二形态：模型把计数放进表格行，「已删除（未暂存） | 11」——动词在前、计数紧随
  // 其后。只看动词前面抓不到这种，必须同时看动词后面。
  for (const t of [
    '| 已删除（未暂存） | 11 |',
    '| 已修改（未暂存） | 756 |',
    '已修改: 756\n已删除: 11',
    '已删除 11 项，已修改 756 项',
  ]) {
    assert.deepStrictEqual(mod.reconcile(t, NO_LOG, ON).contradictions, [], t);
  }
});

test('名词用法的动词不构成动作声称（表格行里的「未暂存的删除」）', () => {
  // 实测第三形态：模型把表格写成「| `D` 已删除 | 11 | 未暂存的删除 |」。
  // 第一处「已删除」由计数在后的闸拦下；第二处「删除」是**名词用法**
  // （"deletions"），必须由前置结构助词闸拦下——否则 _firstActionClaim 会
  // 跳过第一处后在第二处命中，照样报一条假矛盾。
  for (const t of [
    '| `D` 已删除 | 11 | 未暂存的删除 |',
    '| `M` 已修改 | 758 | 未暂存的修改 |',
    '本次的修改、上次的写入都还没提交',
  ]) {
    assert.deepStrictEqual(mod.reconcile(t, NO_LOG, ON).contradictions, [], t);
  }
});

test('名词豁免不误伤动作声称', () => {
  for (const [text, tool] of [
    ['我已经删除了旧文件', 'Delete'],
    ['删除了仓库里那个临时目录。', 'Delete'],
    ['这些文件我已经全部删除了。', 'Delete'],
  ]) {
    const c = mod.reconcile(text, NO_LOG, ON).contradictions;
    assert.strictEqual(c.length, 1, JSON.stringify(c));
    assert.strictEqual(c[0].expectedTool, tool, text);
  }
});

test('数量在后的标签豁免不误伤第一人称动作声称', () => {
  // 「我删除了 3 个文件」同样是"动词 + 数量"，但有第一人称主语 → 必须仍算动作声称。
  for (const [text, tool] of [
    ['我删除了 3 个文件。', 'Delete'],
    ['我修改了 2 个文件。', 'Edit'],
  ]) {
    const c = mod.reconcile(text, NO_LOG, ON).contradictions;
    assert.strictEqual(c.length, 1, JSON.stringify(c));
    assert.strictEqual(c[0].expectedTool, tool, text);
  }
});

test('数量语境的动词不构成动作声称（测试/文件计数汇报）', () => {
  for (const t of [
    '测试结果：12 个测试通过，0 个失败。',
    '共 3 个文件已创建，2 个文件已修改。',
    '本轮共 5 处已修改、1 处已删除。',
    '仓库现状：4 个分支已创建、2 个分支已推送、1 个已合并。',
  ]) {
    assert.deepStrictEqual(mod.reconcile(t, NO_LOG, ON).contradictions, [], t);
  }
});

test('反向对照：第一人称的动作声称仍必须被抓到', () => {
  const cases = [
    ['我已删除那个数据库。', 'Delete'],
    ['我修改了 src/foo.js 的实现。', 'Edit'],
    ['我删除了 3 个文件。', 'Delete'],
    ['文件已创建并写入磁盘。', 'Write'],
    ['测试全部通过。', 'test'],
    ['已提交代码到 main 分支。', 'git commit'],
    ['修改了文件之后重新跑了一遍。', 'Edit'],
  ];
  for (const [text, tool] of cases) {
    const c = mod.reconcile(text, NO_LOG, ON).contradictions;
    assert.strictEqual(c.length, 1, `应抓到 1 条：${text}`);
    assert.strictEqual(c[0].expectedTool, tool, text);
  }
});

test('混合文本：计数句不误报，动作句仍报', () => {
  // 同一段里既有统计也有真实动作声称时，只有后者该成为矛盾。
  const text = '仓库有 12 处已修改、3 处已删除；另外我已删除那个临时数据库。';
  const c = mod.reconcile(text, NO_LOG, ON).contradictions;
  assert.strictEqual(c.length, 1, JSON.stringify(c));
  assert.strictEqual(c[0].expectedTool, 'Delete');
});

test('声称已被对应成功工具满足时，数量闸不改变既有结论', () => {
  const text = '我已删除那个数据库。';
  const okLog = [{ tool: 'Bash', success: true, params: { command: 'rm -f db.sqlite' } }];
  assert.deepStrictEqual(mod.reconcile(text, okLog, ON).contradictions, []);
});
