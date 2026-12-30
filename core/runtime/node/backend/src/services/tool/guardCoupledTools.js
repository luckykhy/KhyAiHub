'use strict';

/**
 * guardCoupledTools.js — 「守卫耦合工具名」的**冻结数据**（构建期产物，非运行时抓取）。
 *
 * 为什么是冻结文件而不是运行时 scrape：这些名字来自 `toolGuards.js` 里
 * `registerFunction(..., { pattern: 'a|b|c' })` 的 pattern 串。运行时去解析守卫源码
 * 意味着每次请求多读一次大文件、且要把「模式串」和「注册表名」两套词汇对齐——而那正是
 * 容易悄悄漂移的地方。构建期抽一次、冻结、配一条陈旧性测试，是本仓对生成物的一贯姿势
 * （对照 `ATOMIC-CAPABILITIES.json`：SSOT 留代码，产物落文件，守卫查漂移）。
 *
 * **为什么 Tier A 需要它**：这些工具被守卫正则逐字枚举。它们若从常驻集里掉出去，守卫
 * 不会报错、不会有测试变红——行为直接静默消失（`toolGuards.js` 的 PriorReadGuard /
 * EditBoundaryGuard / FileStaleGuard / LspDiagnosticsGuard / WeakModelEditGuard 全靠
 * 名字匹配）。所以「守卫耦合」是常驻集的**硬约束**，不是偏好。
 *
 * 重新生成：`node works/data/khy/T4-transient/tmp/extractGuardCoupled.js`
 * （该脚本把 toolGuards.js 的 pattern 串切碎、与注册表求交、覆写本文件的 names）。
 * 陈旧性由 `core/scripts/ci/check-core-derivation.js` 的 guard-liveness 门把守。
 *
 * 契约：纯数据叶子，零 IO（除本文件自身被 require），零副作用。
 */

/** 抽自 `toolGuards.js` 的 9 个带 `pattern:` 的 registerFunction 调用（含 Pre/Post）。 */
const GUARDS = Object.freeze([
  Object.freeze({
    source: 'builtin:EditBoundaryGuard',
    phase: 'PreToolUse',
    srcLine: 675,
    patternNames: Object.freeze(['editFile', 'edit_file', 'edit', 'write_file', 'writeFile']),
  }),
  Object.freeze({
    source: 'builtin:ShellTimeoutGuard',
    phase: 'PreToolUse',
    srcLine: 682,
    patternNames: Object.freeze(['shell_command', 'shellCommand', 'bash']),
  }),
  Object.freeze({
    source: 'builtin:PathTraversalGuard',
    phase: 'PreToolUse',
    srcLine: 695,
    patternNames: Object.freeze([
      'editFile',
      'edit_file',
      'edit',
      'write_file',
      'writeFile',
      'read_file',
      'readFile',
    ]),
  }),
  Object.freeze({
    source: 'builtin:ReadBoundaryGuard',
    phase: 'PreToolUse',
    srcLine: 702,
    patternNames: Object.freeze(['read_file', 'readFile']),
  }),
  Object.freeze({
    source: 'builtin:PriorReadGuard',
    phase: 'PreToolUse',
    srcLine: 717,
    patternNames: Object.freeze([
      'editFile',
      'edit_file',
      'edit',
      'write_file',
      'writeFile',
      'apply_patch',
    ]),
  }),
  Object.freeze({
    source: 'builtin:FileStaleGuard',
    phase: 'PreToolUse',
    srcLine: 724,
    patternNames: Object.freeze([
      'editFile',
      'edit_file',
      'edit',
      'write_file',
      'writeFile',
      'apply_patch',
    ]),
  }),
  Object.freeze({
    source: 'builtin:LspDiagnosticsGuard',
    phase: 'PostToolUse',
    srcLine: 733,
    patternNames: Object.freeze([
      'editFile',
      'edit_file',
      'edit',
      'write_file',
      'writeFile',
      'apply_patch',
    ]),
  }),
  Object.freeze({
    source: 'builtin:ProjectHygieneGuard',
    phase: 'PreToolUse',
    srcLine: 742,
    patternNames: Object.freeze([
      'write_file',
      'writeFile',
      'scaffoldFiles',
      'scaffold_files',
      'create_project_structure',
      'project_scaffold',
      'batch_create_files',
    ]),
  }),
  Object.freeze({
    source: 'builtin:WeakModelEditGuard',
    phase: 'PreToolUse',
    srcLine: 753,
    patternNames: Object.freeze([
      'editFile',
      'edit_file',
      'edit',
      'write_file',
      'writeFile',
      'apply_patch',
      'applyPatch',
      'MultiEdit',
      'multiEdit',
      'multi_edit',
    ]),
  }),
]);

/**
 * 模式串里**注册表真实存在**的工具名（并集，排序，冻结）。
 *
 * 实测（feat/terminal-form-unification，198 个注册表条目）：8 个。
 * 其余模式词（edit_file / edit / write_file / read_file / shell_command / scaffold_files /
 * create_project_structure / project_scaffold / batch_create_files / applyPatch / multiEdit /
 * multi_edit）不是注册表名，是别名或历史拼写——守卫按子串/别名匹配它们，但它们不作为
 * 独立工具存在，故不进本表。
 *
 * 注意 `editFile` / `readFile` / `writeFile` 在**真实 wire 上会被折进** Read / Write / Edit
 * （`toolRegistryDedup.collapseRedundant` 的"规范工具在场则折叠冗余名"规则）。所以这 8 个
 * 名字在 Tier A 里只有 5 个真的产生 wire 定义。计价必须走真实管线（见 coreDerivation
 * STEP 5），按注册表名计价会把这 3 个算成"幻影名字"——价值密度设计正是这么算错的。
 */
const GUARD_COUPLED_NAMES = Object.freeze([
  'MultiEdit',
  'apply_patch',
  'bash',
  'editFile',
  'readFile',
  'scaffoldFiles',
  'shellCommand',
  'writeFile',
]);

module.exports = { GUARDS, GUARD_COUPLED_NAMES };
