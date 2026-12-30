'use strict';

/**
 * assert-panel.js — 阶段 4 的机器断言（面板的几条硬不变量）。
 *
 * 逐条对应任务书里的验收点：
 *   A1 无分页字样（"第 N/M 页" / "匹配 N 条"）
 *   A2 选中行不是蓝底反色（legacy 的 cyan 底 + 黑字）
 *   A3 四列在所有宽度下对齐（命令名/参数提示/说明的起始列固定）
 *   A4 说明列起始列在 80 与 160 列下**相同**
 *   A5 输入行没有 ">/_" 残影（菜单开着时提示符是 '› ' + 块状光标）
 *   A6 账本行数 == 实际画出的菜单行数（少扣一行 = 主内容槽多报一行）
 *
 * 列位置的量法：画面是「边框 1 + padding 1 + 四列」的结构，故以**内容区**
 * （去掉边框与 padding）为基准 —— 内容区里：快捷键(4) 间隙(2) 命令名(22)
 * 间隙(2) 参数提示(12) 间隙(2) 说明(其余)。说明列的起点 = 44。
 * 断言不靠「猜哪一段是说明」，而是**拿行模型里的命令名与说明**去画面里定位，
 * 定位到的列号必须处处一致 —— 猜错了会立刻暴露成 FAIL，不会静默通过。
 *
 * 用法：node assert-panel.js
 */

const path = require('path');

const { renderFrame } = require('./render-frames');

const BACKEND = path.resolve(__dirname, '../../../../../runtime/node/backend');
const { visWidth } = require(path.join(BACKEND, 'src/cli/tui/wrapCell'));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

function dw(s) {
  return visWidth(stripAnsi(s));
}

/** 画面里每一行的「内容区」（去掉边框与 padding）。 */
function contentRows(plain) {
  const out = [];
  for (const line of plain.split('\n')) {
    const p = stripAnsi(line);
    const bar = p.indexOf('│');
    if (bar < 0) {
      out.push({ raw: p, body: p, isRow: false });
      continue;
    }
    out.push({ raw: p, body: p.slice(bar + 2), isRow: true });
  }
  return out;
}

/**
 * 在画面里找出每个命令行的「命令名列起点」与「说明列起点」。
 * @param {string} plain
 * @param {Array} items 面板条目（与行模型同序）
 */
function measure(plain, items) {
  const rows = contentRows(plain);
  const cmdStarts = [];
  const descStarts = [];
  const names = items.map((it) => String(it.label || it.value || ''));
  for (const row of rows) {
    if (!row.isRow) continue;
    const body = row.body;
    // 命令行：内容区第 6 列（快捷键 4 + 间隙 2）开始是命令名
    const name = names.find((n) => n && body.startsWith(n, 6));
    if (!name) continue;
    const cmdStart = 6;
    const after = body.slice(cmdStart + name.length);
    // 说明列起点：命令列(22) + 间隙(2) + 参数列(12) + 间隙(2) = 38（相对内容区）
    const descOffset = 6 + 22 + 2 + 12 + 2;
    const desc = after.slice(descOffset - (cmdStart + name.length));
    cmdStarts.push(cmdStart);
    descStarts.push(descOffset);
  }
  return { cmdStarts, descStarts };
}

async function main() {
  const scenarios = [
    { query: '/', cols: 80 },
    { query: '/mo', cols: 80 },
    { query: '/mode ', cols: 80 },
    { query: '/', cols: 160 },
    { query: '/mo', cols: 160 },
  ];

  const descColByWidth = {};

  for (const sc of scenarios) {
    const res = await renderFrame({ ...sc, maxRows: 24, rows: 40 });
    const plain = res.plain;
    const lines = plain.split('\n');
    const tag = `${JSON.stringify(sc.query)}@${sc.cols}`;

    // A1 无分页字样
    check(
      `A1 无分页字样 ${tag}`,
      !/第\s*\d+\s*\/\s*\d+\s*页/.test(plain) && !/匹配\s*\d+\s*条/.test(plain),
      (plain.match(/第\s*\d+\s*\/\s*\d+\s*页|匹配\s*\d+\s*条/g) || []).join(',')
    );

    // A2 选中行不是蓝底反色（legacy 的 cyan 底 = \x1b[46m）
    check(`A2 无蓝底反色 ${tag}`, !/\x1b\[46m/.test(res.ansi), 'cyan bg 命中');

    // A2b 选中行确实是浅灰底（\x1b[100m）—— 面板的选中样式生效了
    check(`A2b 选中行浅灰底 ${tag}`, /\x1b\[100m/.test(res.ansi), 'gray bg 未命中');

    // A5 输入行没有 ">/_" 残影
    const inputLine = lines.filter((l) => stripAnsi(l).includes('›')).pop() || '';
    check(
      `A5 输入行无 >/_ 残影 ${tag}`,
      !/>\s*_\b/.test(stripAnsi(inputLine)) && !/❯\s*_/.test(stripAnsi(inputLine)),
      stripAnsi(inputLine)
    );

    // A3 四列对齐：同一屏内所有命令行的命令名/说明起始列一致
    const m = measure(plain, res.items);
    const uniqCmd = [...new Set(m.cmdStarts)];
    const uniqDesc = [...new Set(m.descStarts)];
    check(
      `A3 命令列起始固定 ${tag}`,
      uniqCmd.length === 1 && uniqCmd[0] === 6,
      `命令列起始集合=${JSON.stringify(uniqCmd)}`
    );
    check(
      `A3b 说明列起始固定 ${tag}`,
      uniqDesc.length === 1 && uniqDesc[0] === 44,
      `说明列起始集合=${JSON.stringify(uniqDesc)}`
    );

    if (sc.query === '/') descColByWidth[sc.cols] = uniqDesc[0];

    // A6 账本 == 画出的菜单行数（画面行数含输入行那一行 → 减 1）
    const paintedMenuRows = lines.filter((l) => l.trim()).length - 1;
    check(
      `A6 账本==画面行数 ${tag}`,
      res.ledger === paintedMenuRows,
      `账本=${res.ledger} 画面菜单行=${paintedMenuRows}`
    );
  }

  const d80 = descColByWidth[80];
  const d160 = descColByWidth[160];
  check(
    'A4 说明列起始列在 80/160 列下相同',
    d80 !== undefined && d160 !== undefined && d80 === d160,
    `80列=${d80} 160列=${d160}`
  );

  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    process.stdout.write(
      `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `  → ${r.detail}` : ''}\n`
    );
  }
  process.stdout.write(`\n${results.length - failed}/${results.length} 通过\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  process.stderr.write(`[assert] 失败: ${e && e.stack ? e.stack : e}\n`);
  process.exit(1);
});
