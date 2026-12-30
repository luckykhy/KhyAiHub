'use strict';

/**
 * render-frames.js — 把命令面板渲染成 ANSI 帧（阶段 4 的截图源）。
 *
 * 走真 ink：注册 JSX → 加载 ink → 用**假的 stdout**（Writable）接住 ink 写的
 * 字节。`debug: true` 让 ink 每帧写「完整帧」而不是「擦除+重画」—— 于是抓到
 * 的就是一份可复制的静态终端画面（带 SGR 颜色），交给 ansi2svg 变 SVG，
 * 再由 Edge headless 截成 PNG。
 *
 * 画面构成 = 真的两块（与 App 的区域⑤/⑥ 同一对组件）：
 *   ① <CompletionMenu>  —— 菜单/面板（在输入行上方）
 *   ② <PromptFrame>     —— 输入行（无边框形态，'› ' 提示符 + 块状光标）
 * 菜单开着时输入行的形态由 `menuOpen` prop 决定（与 App 同一口径）。
 *
 * 用法（**环境变量传参**，不要用 argv 传 `/` 开头的东西 —— MSYS 会把它改写成
 * Git 安装目录）：
 *   MSYS_NO_PATHCONV=1 SHOT_QUERY='/' SHOT_COLS=80 node render-frames.js out.ansi
 */

const fs = require('fs');
const path = require('path');
const { Writable } = require('stream');

process.env.FORCE_COLOR = '3';

const BACKEND = path.resolve(__dirname, '../../../../../runtime/node/backend');
const rt = require(path.join(BACKEND, 'src/cli/tui/inkRuntime'));

rt.registerJsx();

const React = require(path.join(BACKEND, 'node_modules/react'));
const uc = require(path.join(BACKEND, 'src/cli/tui/hooks/useCompletions'));
const CM = require(path.join(BACKEND, 'src/cli/tui/ink-components/CompletionMenu'));
const PF = require(path.join(BACKEND, 'src/cli/tui/ink-components/PromptFrame'));

/**
 * 渲染一帧。
 * @param {{query?:string, cols?:number, sel?:number, maxRows?:number, rows?:number}} opts
 * @returns {Promise<{ansi:string, ledger:number, painted:number, plain:string}>}
 */
function renderFrame(opts = {}) {
  const query = opts.query != null ? opts.query : '/';
  const cols = Number(opts.cols || 80);
  const sel = Number(opts.sel || 0);
  const maxRows = Number(opts.maxRows || 20);
  const rows = Number(opts.rows || 30);

  return rt.loadInk().then((ink) => {
    const { Box } = ink;
    const h = React.createElement;

    const comp = uc.computeCompletions(query, query.length);
    if (!comp || !comp.active) {
      throw new Error(`查询 ${JSON.stringify(query)} 没有候选`);
    }

    // 假的 stdout：ink 的每一次写都记成「一帧」。
    const frames = [];
    const cap = new Writable({
      write(chunk, _enc, cb) {
        frames.push(chunk.toString());
        cb();
      },
    });
    cap.columns = cols;
    cap.rows = rows;
    cap.isTTY = true;

    const menuProps = {
      completion: comp,
      selectedIndex: sel,
      marginLeft: 0,
      page: 0,
      cols,
      maxRows,
      query,
    };

    const tree = h(
      Box,
      { flexDirection: 'column' },
      h(CM, menuProps),
      h(PF, {
        value: query,
        offset: query.length,
        borderless: true,
        menuOpen: true,
        width: cols,
        hints: '',
        placeholder: '',
      })
    );

    const inst = ink.render(tree, {
      stdout: cap,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });

    return new Promise((resolve) => {
      setTimeout(() => {
        inst.unmount();
        // ink 在 debug 模式下每次写「完整帧」；卸载时还会写几笔控制序列
        // （清屏 / 显示光标，如 `\x1b[?25h`）—— 那些串非空但没有画面。
        // 取**最长的那一帧**：内容帧最长，控制序列帧只有几字节。
        let ansi = '';
        for (const f of frames) {
          if (typeof f === 'string' && f.length > ansi.length) ansi = f;
        }
        const plain = ansi.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
        const ledger = CM.menuRowCount(menuProps);
        const painted = plain.split('\n').filter((l) => l.trim()).length;
        resolve({ ansi, plain, ledger, painted, items: comp.items || [], panelRows: comp.panelRows || [] });
      }, 400);
    });
  });
}

async function main() {
  const query = process.env.SHOT_QUERY || '/';
  const cols = Number(process.env.SHOT_COLS || 80);
  const sel = Number(process.env.SHOT_SEL || 0);
  const maxRows = Number(process.env.SHOT_MAXROWS || 20);
  const outFile = process.argv[2] || '';
  const res = await renderFrame({ query, cols, sel, maxRows });
  process.stderr.write(
    `[shot] query=${JSON.stringify(query)} cols=${cols} sel=${sel} 账本=${res.ledger} 画面行=${res.painted}\n`
  );
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, res.ansi, 'utf-8');
  } else {
    process.stdout.write(res.plain);
  }
}

module.exports = { renderFrame };

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`[shot] 失败: ${e && e.message ? e.message : e}\n`);
    process.exit(1);
  });
}
