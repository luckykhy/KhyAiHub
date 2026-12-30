'use strict';

/**
 * toolUseLoop.silentExits.test.js — 哑出口回归护栏（node:test）。
 *
 * 背景：`runToolUseLoop` 的 `finally` 会把任何没写终点的出口统一记成
 * `exit-unrecorded`。2026-11 实测 1776 个 run 里 634 个（35.7%）正是这么死的——
 * 「为什么中断」在遥测里永远只有一句无信息的话，之前几轮排查因此无法收敛。
 *
 * 本用例锁住三条结构不变量（静态剖析，不是行为模拟）：
 *   1. `_finalExit` 只定义一次，且定义在**所有**调用点之前（否则 TDZ）；
 *   2. 函数级 `return {…}` 出口要么已被 `_finalExit(...)` 包裹、要么已自带 `_jEnd(...)`；
 *   3. 每个 `_finalExit` 的 reason 都是非空 kebab-case，且 `});` 正确闭合。
 *
 * 判据刻意保守：只扫「与 runToolUseLoop 返回同形状」的出口（含 finalResponse 或
 * 以 tool/text 开头的工具结果形状排除在外），嵌套闭包里的 return 由 BraceStack
 * 排除，避免把子步骤收尾误判成整轮终点。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const CORE = path.resolve(__dirname, '../../src/services/tool/toolUseLoopCore.js');
const SRC = fs.readFileSync(CORE, 'utf8');
const LINES = SRC.split(/\r?\n/);

/** runToolUseLoop 的函数体起点（导出定义行）。 */
const FN_START = LINES.findIndex((l) => /^(async )?function runToolUseLoop\(/.test(l));
assert.ok(FN_START >= 0, 'runToolUseLoop definition not found');

/** journal run 的起点：`_loopRunId = _j.generateRunId()` 所在行。 */
const JOURNAL_START = LINES.findIndex((l) => /_loopRunId = _j\.generateRunId\(\)/.test(l));
assert.ok(JOURNAL_START >= 0, 'journal start not found');

/** `_finalExit` 的定义行（1-indexed），-1 表示未定义。 */
const FINAL_EXIT_LINE = (() => {
  const hits = LINES.map((l, i) => (/const _finalExit = /.test(l) ? i : -1)).filter((i) => i >= 0);
  return hits.length === 1 ? hits[0] : -1;
})();

/**
 * 逐行走括号，同时维护「打开中的函数体」栈。
 * 返回目标行处：是否身处嵌套闭包（不含 runToolUseLoop 本身）。
 */
function nestedFnAt(targetIdx) {
  const FN_OPEN =
    /(=>\s*\{|(^|[\s(,:=\[])(?:async\s+)?function\s*\w*\s*\([^)]*\)\s*\{|(^|[\s(,:=\[])(?:async\s+)?function\s*\w*\s*\(\)\s*\{)/;
  let depth = 0;
  const stack = [];
  let strCh = null;
  for (let i = FN_START; i < targetIdx; i++) {
    const line = LINES[i];
    let inComment = false;
    let opensFn = FN_OPEN.test(line);
    for (let k = 0; k < line.length; k++) {
      const c = line[k];
      const n = line[k + 1];
      if (inComment) {
        if (c === '*' && n === '/') {
          inComment = false;
          k++;
        }
        continue;
      }
      if (strCh) {
        if (c === '\\') {
          k++;
          continue;
        }
        if (c === strCh) strCh = null;
        continue;
      }
      if (c === '/' && n === '/') break;
      if (c === '/' && n === '*') {
        inComment = true;
        k++;
        continue;
      }
      if (c === '"' || c === "'" || c === '`') {
        strCh = c;
        continue;
      }
      if (c === '{') {
        depth++;
        if (opensFn && depth > 1) stack.push(depth);
        opensFn = false;
      } else if (c === '}') {
        while (stack.length && stack[stack.length - 1] >= depth) stack.pop();
        depth--;
      }
    }
  }
  return stack.length > 0;
}

/** 收集所有函数级 `return { … };` 出口（含 open/close 行号）。 */
function functionLevelReturns() {
  const out = [];
  for (let i = FN_START; i < LINES.length; i++) {
    if (!/^\s*return \{\s*$/.test(LINES[i])) continue;
    if (nestedFnAt(i)) continue;
    // 只在 journal run 开始之后的出口才需要写终点：_loopRunId 在 JOURNAL_START 行才被
    // 赋值，早于它的 return（如问候语捷径 L659）连 start 记录都不会产生 —— 那个 run
    // 根本不在 journal 里，_jEnd 也会因 !_loopRunId 直接 no-op，无从"收口"。
    if (i < JOURNAL_START) continue;
    const indent = LINES[i].match(/^\s*/)[0];
    let depth = 0;
    let close = -1;
    for (let j = i; j < LINES.length; j++) {
      for (const ch of LINES[j]) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      if (depth === 0 && j > i) {
        close = j;
        break;
      }
    }
    if (close < 0 || LINES[close] !== `${indent}};`) continue;
    // 只看 runToolUseLoop 形状的出口：工具结果形状（tool/text 开头）排除。
    const first = (LINES[i + 1] || '').trim();
    if (/^(tool|text|filesModified|success):/.test(first)) continue;
    out.push({ open: i, close, first });
  }
  return out;
}

test('_finalExit 只定义一次', () => {
  const hits = LINES.filter((l) => /const _finalExit = /.test(l));
  assert.equal(hits.length, 1, `expected exactly 1 declaration, got ${hits.length}`);
});

test('_finalExit 定义在所有调用点之前（无 TDZ）', () => {
  assert.ok(FINAL_EXIT_LINE >= 0, '_finalExit must be defined');
  const calls = LINES.map((l, i) => (/return _finalExit\(/.test(l) ? i : -1)).filter((i) => i >= 0);
  assert.ok(calls.length > 0, 'expected _finalExit call sites');
  for (const c of calls) {
    assert.ok(c > FINAL_EXIT_LINE, `call at line ${c + 1} precedes definition at line ${FINAL_EXIT_LINE + 1}`);
  }
});

test('每个函数级出口都已收口：_finalExit 包裹或自带 _jEnd', () => {
  const returns = functionLevelReturns();
  const unwrapped = [];
  for (const r of returns) {
    const openText = LINES[r.open];
    if (/return _finalExit\(/.test(openText)) continue;
    // 未包裹 → 必须在出口前（同一语句块内）已有 _jEnd
    const before = LINES.slice(Math.max(0, r.open - 60), r.open).join('\n');
    if (/_jEnd\(/.test(before)) continue;
    unwrapped.push(`L${r.open + 1}: ${openText.trim()}  // next: ${r.first}`);
  }
  assert.deepEqual(
    unwrapped,
    [],
    `这些出口没写终点，会被 finally 记成无信息的 exit-unrecorded：\n${unwrapped.join('\n')}`
  );
});

test('preflight-all-denied 不被「循环自己注入的调用」触发（结构断言）', () => {
  // 语义：auto-web-search / auto-scaffold / proactive-collaboration 注入的调用若在
  // preflight 全被拒，不该把整轮任务带崩——那些调用是循环 speculatively 加的，
  // 不是用户的请求失败；且 headless 运行没有审批器。
  // 这是**结构**断言（判据在源码里），不是行为证明：行为面需要真实通道回归，
  // 见 taskCompletion.e2e.test.js 的 E2E-6 注释里记的实测边界。
  const gate = LINES.find(
    (l) => /pfResult\.denied\.size > 0 && pfResult\.approved\.size === 0/.test(l)
  );
  assert.ok(gate, 'preflight-all-denied 的判定行没找到');
  for (const flag of ['autoWebSearchInjected', 'autoScaffoldInjected', 'autoCollaborationInjected']) {
    assert.ok(
      gate.includes(flag),
      `preflight-all-denied 的门必须排除自行注入的 ${flag}，否则注入调用被拒会熔断整轮`
    );
  }
});

test('_finalExit 的 reason 全部是非空 kebab-case，且 ok 是布尔字面量', () => {
  const seen = new Map();
  LINES.forEach((l, i) => {
    const m = l.match(/return _finalExit\('([^']+)', (true|false), \{/);
    if (!m) return;
    assert.match(m[1], /^[a-z0-9]+(-[a-z0-9]+)*$/, `L${i + 1} reason not kebab-case: ${m[1]}`);
    seen.set(m[1], (seen.get(m[1]) || 0) + 1);
  });
  assert.ok(seen.size >= 15, `expected >=15 distinct reasons, got ${seen.size}`);
});

test('_finalExit 包装后 return 对象仍以 }); 闭合（括号配平）', () => {
  let checked = 0;
  for (let i = FN_START; i < LINES.length; i++) {
    if (!/return _finalExit\('/.test(LINES[i])) continue;
    const indent = LINES[i].match(/^\s*/)[0];
    let depth = 0;
    let close = -1;
    for (let j = i; j < LINES.length; j++) {
      for (const ch of LINES[j]) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      if (depth === 0 && j > i) {
        close = j;
        break;
      }
    }
    assert.ok(close > i, `L${i + 1}: no matching close brace`);
    assert.equal(LINES[close], `${indent}});`, `L${i + 1}: expected "${indent}});" got ${JSON.stringify(LINES[close])}`);
    checked++;
  }
  assert.equal(checked, 19, `expected 19 wrapped exits, verified ${checked}`);
});
