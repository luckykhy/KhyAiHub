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
