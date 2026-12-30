'use strict';

/**
 * ansi2svg.js — 把 ANSI 帧变成一张**像素级对齐**的 SVG（终端画面）。
 *
 * 为什么不用 HTML：HTML 里的等宽字体的字宽取决于本机装了什么字体，截图的
 * 字符网格会漂（CJK 宽窄也不受控）。SVG 里每个字符**自己带 x 坐标**，格宽
 * 由我们定 ⇒ 终端网格 100% 对齐，跨机器截图可复现。
 *
 * 用法：node ansi2svg.js <in.ansi> <out.svg> [标题]
 */

const fs = require('fs');
const path = require('path');

const BACKEND = path.resolve(__dirname, '../../../../../runtime/node/backend');
const { visWidth } = require(path.join(BACKEND, 'src/cli/tui/wrapCell'));

// 终端网格（像素）
const CHAR_W = 9;
const LINE_H = 20;
const FONT_SIZE = 15;
const PAD = 18;

const FG = {
  30: '#000000', 31: '#cd0000', 32: '#00cd00', 33: '#cdcd00',
  34: '#0000ee', 35: '#cd00cd', 36: '#00cdcd', 37: '#e5e5e5',
  90: '#7f7f7f', 91: '#ff0000', 92: '#00ff00', 93: '#ffff00',
  94: '#5c5cff', 95: '#ff00ff', 96: '#00ffff', 97: '#ffffff',
};
const BG = {
  40: '#000000', 41: '#cd0000', 42: '#00cd00', 43: '#cdcd00',
  44: '#0000ee', 45: '#cd00cd', 46: '#00cdcd', 47: '#e5e5e5',
  100: '#7f7f7f', 101: '#ff0000', 102: '#00ff00', 103: '#ffff00',
  104: '#5c5cff', 105: '#ff00ff', 106: '#00ffff', 107: '#ffffff',
};
const DEFAULT_FG = '#d4d4d4';
const DEFAULT_BG = '#1b1b1b';

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * ANSI 帧 → 单元格网格。
 * @returns {Array<Array<{ch:string,w:number,style:object}>>}
 */
function parse(ansi) {
  const text = String(ansi == null ? '' : ansi).replace(/\r\n/g, '\n');
  const style = { fg: null, bg: null, bold: false, dim: false, underline: false, inverse: false };
  const lines = [];
  let row = [];

  const pushChar = (ch) => {
    const w = Math.max(1, visWidth(ch));
    row.push({ ch, w, style: { ...style } });
    if (w === 2) row.push({ ch: '', w: 0, style: { ...style } }); // 宽字符的占位格
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\x1b' && text[i + 1] === '[') {
      const m = /^\x1b\[([0-9;?]*)([a-zA-Z])/.exec(text.slice(i));
      if (m) {
        const raw = m[1];
        const cmd = m[2];
        if (cmd === 'm') {
          const codes = raw === '' ? [0] : raw.split(';').map((x) => Number(x) || 0);
          for (const code of codes) {
            if (code === 0) {
              style.fg = null; style.bg = null; style.bold = false;
              style.dim = false; style.underline = false; style.inverse = false;
            } else if (code === 1) style.bold = true;
            else if (code === 2) style.dim = true;
            else if (code === 4) style.underline = true;
            else if (code === 7) style.inverse = true;
            else if (code === 22) { style.bold = false; style.dim = false; }
            else if (code === 24) style.underline = false;
            else if (code === 27) style.inverse = false;
            else if (code === 39) style.fg = null;
            else if (code === 49) style.bg = null;
            else if (FG[code]) style.fg = FG[code];
            else if (BG[code]) style.bg = BG[code];
          }
        }
        i += m[0].length - 1;
        continue;
      }
    }
    if (ch === '\n') {
      lines.push(row);
      row = [];
      continue;
    }
    if (ch === '\r') continue;
    pushChar(ch);
  }
  lines.push(row);
  return lines;
}

function cellColors(cell) {
  let fg = cell.style.fg || DEFAULT_FG;
  let bg = cell.style.bg || DEFAULT_BG;
  if (cell.style.inverse) {
    const t = fg; fg = bg; bg = t;
  }
  return { fg, bg };
}

function buildSvg(ansi, title) {
  const lines = parse(ansi);
  // 末尾的空行去掉（ink 帧以换行收尾）
  while (lines.length && lines[lines.length - 1].every((c) => !c.ch || !c.ch.trim())) {
    lines.pop();
  }
  let cols = 0;
  for (const l of lines) {
    let w = 0;
    for (const c of l) w += c.w;
    cols = Math.max(cols, w);
  }
  const width = cols * CHAR_W + PAD * 2;
  const height = lines.length * LINE_H + PAD * 2;

  const out = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
  );
  out.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${DEFAULT_BG}"/>`);

  lines.forEach((line, rowIndex) => {
    const y = PAD + rowIndex * LINE_H;
    // 先铺底色带（选中行 = 整行浅灰底）
    let x = PAD;
    for (const cell of line) {
      if (!cell.ch) { x += cell.w * CHAR_W; continue; }
      const { fg, bg } = cellColors(cell);
      if (bg !== DEFAULT_BG) {
        out.push(
          `<rect x="${x}" y="${y}" width="${cell.w * CHAR_W}" height="${LINE_H}" fill="${bg}"/>`
        );
      }
      x += cell.w * CHAR_W;
    }
    // 再画字
    x = PAD;
    const baseline = y + LINE_H - 5;
    for (const cell of line) {
      if (!cell.ch) { x += cell.w * CHAR_W; continue; }
      const { fg, bg } = cellColors(cell);
      const attrs = [
        `x="${x + (cell.w * CHAR_W) / 2}"`,
        `y="${baseline}"`,
        `text-anchor="middle"`,
        `fill="${fg}"`,
        `font-family="Cascadia Mono, Consolas, DejaVu Sans Mono, monospace"`,
        `font-size="${FONT_SIZE}"`,
      ];
      if (cell.style.bold) attrs.push('font-weight="bold"');
      if (cell.style.dim) attrs.push('opacity="0.62"');
      if (cell.style.underline) attrs.push('text-decoration="underline"');
      if (bg !== DEFAULT_BG) attrs.push('style="paint-order:stroke"');
      out.push(`<text ${attrs.join(' ')}>${esc(cell.ch)}</text>`);
      x += cell.w * CHAR_W;
    }
  });

  out.push('</svg>');
  return { svg: out.join('\n'), width, height };
}

function main() {
  const inFile = process.argv[2];
  const outFile = process.argv[3];
  const title = process.argv[4] || '';
  if (!inFile || !outFile) {
    process.stderr.write('usage: node ansi2svg.js <in.ansi> <out.svg> [title]\n');
    process.exit(2);
  }
  const ansi = fs.readFileSync(inFile, 'utf-8');
  const { svg, width, height } = buildSvg(ansi, title);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, svg, 'utf-8');
  process.stderr.write(`[svg] ${outFile} ${width}x${height}\n`);
}

module.exports = { parse, buildSvg };

if (require.main === module) main();
