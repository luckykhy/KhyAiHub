'use strict';

/**
 * shots.js — 一次产完命令面板的全部截图（阶段 4）。
 *
 * 链路：ink 真渲染 → ANSI 帧 → SVG（像素级字符网格）→ Edge headless → PNG。
 * 每张图同时打印**账本行数**与**实际画出的行数**（两者必须相等 —— 账本少扣
 * 一行 = 主内容槽多报一行 = 备用缓冲区下整片转录被抹掉，BUG-59/60 同族）。
 *
 * 用法：node shots.js
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { renderFrame } = require('./render-frames');
const { buildSvg } = require('./ansi2svg');

const HERE = __dirname;
const OUT = path.resolve(HERE, '../shots');
// 截图工具依赖本机 Edge；路径不进源码，由 env 或 Windows 的 ProgramFiles 变量派生。
const EDGE = process.env.KHY_EDGE_PATH
  || path.join(process.env['ProgramFiles(x86)'] || process.env['ProgramFiles'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
if (!EDGE || !fs.existsSync(EDGE)) {
  console.error(`Edge not found: ${EDGE || '(unset)'}；设置 KHY_EDGE_PATH 指向 msedge.exe 后重试`);
  process.exit(1);
}

// 「最近使用」段落的种子数据：面板首页要有一段最近用过的命令。
const SEED_DIR = path.join(HERE, 'shotdata');
process.env.KHY_DATA_HOME = SEED_DIR;

const SCENARIOS = [
  {
    name: '01-home-80',
    title: '命令面板首页（分组 + 最近使用）· 80 列',
    query: '/',
    cols: 80,
    sel: 0,
  },
  {
    name: '02-filter-80',
    title: '输入 /mo 过滤（相关度排序，无分页）· 80 列',
    query: '/mo',
    cols: 80,
    sel: 0,
  },
  {
    name: '03-param-80',
    title: '参数提示模式（/mode + 空格 → 枚举取值）· 80 列',
    query: '/mode ',
    cols: 80,
    sel: 0,
  },
  {
    name: '04-home-160',
    title: '命令面板首页 · 160 列（四列在宽屏下仍固定对齐）',
    query: '/',
    cols: 160,
    sel: 0,
  },
  {
    name: '05-filter-160',
    title: '输入 /mo 过滤 · 160 列',
    query: '/mo',
    cols: 160,
    sel: 0,
  },
  {
    name: '06-home-80-selected',
    title: '首页选中第 6 条（选中行 = 浅灰底 + 加粗白字，无蓝底反色）· 80 列',
    query: '/',
    cols: 80,
    sel: 5,
  },
];

function seed() {
  fs.mkdirSync(SEED_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(SEED_DIR, 'recent_commands.json'),
    JSON.stringify(['/model', '/doctor', '/help'], null, 2),
    'utf-8'
  );
}

function edgeShot(svgPath, pngPath, width, height) {
  const res = spawnSync(
    EDGE,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      `--window-size=${width},${height}`,
      `--screenshot=${pngPath}`,
      `file:///${svgPath.replace(/\\/g, '/')}`,
    ],
    { encoding: 'utf-8', timeout: 60000 }
  );
  return res.status === 0 && fs.existsSync(pngPath);
}

async function main() {
  seed();
  fs.mkdirSync(OUT, { recursive: true });
  const report = [];
  for (const sc of SCENARIOS) {
    const res = await renderFrame({
      query: sc.query,
      cols: sc.cols,
      sel: sc.sel,
      maxRows: 24,
      rows: 40,
    });
    const { svg, width, height } = buildSvg(res.ansi, sc.title);
    const svgPath = path.join(OUT, `${sc.name}.svg`);
    const pngPath = path.join(OUT, `${sc.name}.png`);
    fs.writeFileSync(svgPath, svg, 'utf-8');
    const ok = edgeShot(svgPath, pngPath, width, height);
    const lines = [
      `# ${sc.title}`,
      '',
      `查询：\`${sc.query}\`　终端宽：${sc.cols} 列　选中：第 ${sc.sel + 1} 条`,
      '',
      '```text',
      res.plain.replace(/\s+$/, ''),
      '```',
      '',
      `账本行数（menuRowCount）= **${res.ledger}**　画面行数（含输入行）= **${res.painted}**`,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(OUT, `${sc.name}.md`), lines, 'utf-8');
    report.push({ ...sc, ledger: res.ledger, painted: res.painted, png: ok });
    process.stdout.write(
      `[shots] ${sc.name} 账本=${res.ledger} 画面=${res.painted} png=${ok ? 'ok' : 'FAIL'}\n`
    );
  }
  fs.writeFileSync(
    path.join(OUT, 'index.json'),
    JSON.stringify(report, null, 2),
    'utf-8'
  );
}

main().catch((e) => {
  process.stderr.write(`[shots] 失败: ${e && e.stack ? e.stack : e}\n`);
  process.exit(1);
});
