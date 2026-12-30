'use strict';

/**
 * BootScreen — 启动期节拍表的 TUI 渲染器。
 *
 * 真源：节拍与状态 = [DESIGN-ARCH-115]（`cli/startupBeats.js`）；视觉 = [DESIGN-ARCH-134]（本文）。
 *
 * 本组件**只渲染，不持有节拍状态**。状态在 `cli/startupBeats.js`（启动板块单一真源），
 * TUI / 经典 / pre-Ink 三个渲染器都消费它 —— 这是 [DESIGN-ARCH-102] P8
 * 「一条路径胜过两条」在启动板块的落法。
 *
 * 状态渲染映射：
 *   done              `✓` 绿
 *   active            `⠋` 青（spinner）
 *   failed / critical `✗` 红 —— 阻断，附一行可操作指引
 *   failed / 非 critical `⚠` 黄 —— 降级，启动继续
 *   pending           `·` 灰
 *
 * 视觉契约（[DESIGN-ARCH-134] §3，本次新增的部分）：
 *   1. **水平居中**：根 Box `alignItems: 'center'`。ink 根节点宽度被硬设为终端列数
 *      （`node_modules/ink/build/ink.js:242`）⇒ 竖排容器的子 Box 默认 stretch 满宽，内容左对齐；
 *      给根 Box 加 `alignItems: 'center'` 即居中，**不需要任何尺寸 props**（先例 `CcLogo.js:24`）。
 *   2. **`alignItems` 是逐子元素居中** —— 所以六拍行必须包进一个
 *      `alignItems: 'flex-start'` 的内层 column Box，只让内层这一层居中，否则每行各自居中、
 *      左边缘参差。品牌块同理。
 *   3. **进度行**：复用 `ProgressBar`（kind='count'），**不写第二个进度条实现**。
 *      数据来自 `beats.progress()`（done/total/elapsedMs），耗时格式化复用
 *      `cli/bootPhaseLine.js` 的 `_elapsedMsToStr` —— 同一份人读时长口径。
 *   4. **品牌块**：`cli/tui/logoArt.js` 的一份四叶草 + 字标 + tagline，与欢迎横幅共用同一资产。
 *      按档位降级（F→G→H→I→J），档位由 `cli/tui/bootLayout.js` 的 H1 阶梯决定。
 *
 * 门控 KHY_BOOT_SCREEN：
 *   '1' / 默认   渲染本组件（消费 startupBeats）
 *   '0'          父级跳过本组件，直接进主 UI
 *   'legacy'     同 '0' —— 回退到「引入节拍表之前」的行为。
 *                注意：这不是「恢复旧的四步加载屏」。旧加载屏本身就是被替换的对象，
 *                而引入它之前的启动行为正是「没有启动屏、直接进主 UI」，即 '0' 的语义。
 *
 * 可选 props（App 下发，H8 合规：组件自己不读 process.stdout）：
 *   rows  终端行数 → 决定品牌块档位；缺省时 bootLayout 落 I 档（帧高 15 ≤ 现状 17 ⇒ 不比以前差）
 *   cols  终端列数 → `< 40` 时放弃居中（内容块约 34 列，再窄会折行错位）
 */

const React = require('react');
const inkRuntime = require('../inkRuntime');
const { beats, STATUS } = require('../../startupBeats');
const { markRows, SHADE_COLOR, WORDMARK, TAGLINE } = require('../logoArt');
const { plan } = require('../bootLayout');
const ProgressBar = require('./ProgressBar');
const { _elapsedMsToStr } = require('../../bootPhaseLine');

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
// 帧间隔不再硬编码 80ms —— 改为消费 perfTunables 的**单一真源**。
//
// 历史：此处曾硬编码 80ms，与 [DESIGN-ARCH-102] §5.3 C9 的 160ms 冲突。
// [DESIGN-ARCH-101] §8 冲突 1 已裁定「以 perfTunables 的 160ms 为准」，
// 并明确把 80ms 判为**陈旧第三源**。启动屏却一直没跟 —— 于是同一个 TUI 里
// 主界面 spinner 跑 160ms、启动屏跑 80ms，且 80ms 那条还是被裁定为过时的一方。
//
// 改法取「不新增旋钮、不复制常量」：直接读 perfTunables.spinnerFrameMs()，
// 这样 KHY_SPINNER_FRAME_MS / KHY_TUI_LOW_POWER 对启动屏同样生效，
// 也自动跟随未来的裁决收敛（[DESIGN-ARCH-115] §2.2 的 P1/D10 目标）。
const { spinnerFrameMs } = require('../perfTunables');
const FRAME_MS = spinnerFrameMs();

// 静态硬件档位行（[DESIGN-PERF-007] T1）。只在**非 full** 时渲染：全速档（今天的
// 8 核/16GB 机器）不新增画面噪声、启动屏逐字节保持原样；降档是能看见的判断，
// 不是静默行为。tui.json 的 perf.tier 覆盖同口径。
//
// 2026-11-04：从模块加载期挪到首帧之后（useTierLine）。detectTier + loadTuiConfig
// 实测 54ms，而这一行只在非 full 档才显示 —— 绝大多数机器永远看不到它，却让每一台
// 都为它等一帧。押后一帧后 full 档连重绘都不会有（setLine('') 不改变状态）。
function computeTierLine() {
  try {
    const { detectTier, describeTier } = require('../../../../../core/runtime/node/backend/src/services/perfTier');
    const cfg = require('../tuiConfig').loadTuiConfig();
    const tier = detectTier({ override: cfg && cfg.perf ? cfg.perf.tier : undefined });
    return tier.tier === 'full' ? '' : describeTier(tier);
  } catch {
    return '';
  }
}

function useTierLine() {
  const [line, setLine] = React.useState('');
  React.useEffect(() => {
    setLine(computeTierLine());
  }, []);
  return line;
}

const { isBootScreenEnabled } = require('../bootScreenSwitch');

// logoArt 的三档明暗 → ink 颜色。**唯一一份在 logoArt.SHADE_COLOR**
// （启动屏与欢迎横幅共用；此前两处各写一份 'green'/'greenBright'，主标换色时会漂移）。

/**
 * 订阅节拍真源。组件自己驱动重绘，不依赖父组件的渲染周期 ——
 * 历史实现把 tracker 的 `steps` 当 prop 传进来，而 tracker 的 notify 无人订阅，
 * 进度条只在父级因别的理由重绘时「顺带」前进。
 *
 * @param {object} [tracker] 注入的 tracker（测试用）；默认用模块级单例。
 */
function useBeats(tracker) {
  const src = tracker || beats;
  const [steps, setSteps] = React.useState(() => src.beats);
  React.useEffect(() => src.subscribe(() => setSteps(src.beats)), [src]);
  return steps;
}

/** 耗时 ≥ 1s 才显示：前 1 秒「0ms」比不显示更吵。 */
function progressLabel(elapsedMs) {
  const n = Number(elapsedMs) || 0;
  return n >= 1000 ? `启动中 · ${_elapsedMsToStr(n)}` : '启动中';
}

/**
 * @param {{tracker?: object, rows?: number, cols?: number}} props
 */
function BootScreen({ tracker, rows, cols }) {
  const { Box, Text } = inkRuntime.get();
  const h = React.createElement;
  const src = tracker || beats;
  const steps = useBeats(src);
  const [frame, setFrame] = React.useState(0);

  React.useEffect(() => {
    const id = setInterval(() => {
      setFrame((f) => (f + 1) % FRAMES.length);
    }, FRAME_MS);
    return () => clearInterval(id);
  }, []);

  // 帧高阶梯 + 是否居中。纯函数，零 IO；rows 缺省 ⇒ 保守档（不比改造前差）。
  const layout = plan({ rows, cols });
  // 档位行押后一帧（见模块顶部 computeTierLine 的说明）。
  const tierLine = useTierLine();
  const prog = src.progress();

  // 品牌块（整块作为一个子元素参与居中，内部左齐）。
  const brandChildren = [];
  if (layout.mark) {
    markRows().forEach((cells, i) => {
      brandChildren.push(
        h(
          Text,
          { key: `mark-${i}` },
          ...cells.map((c, j) =>
            c.ch === ' '
              ? h(Text, { key: `c${i}-${j}` }, ' ')
              : h(
                  Text,
                  {
                    key: `c${i}-${j}`,
                    color: SHADE_COLOR[c.shade] || SHADE_COLOR.M,
                    dimColor: c.shade === 'D',
                  },
                  c.ch
                )
          )
        )
      );
    });
  }
  if (layout.wordmark) {
    brandChildren.push(
      h(Text, { key: 'wordmark', bold: true, color: SHADE_COLOR.B }, WORDMARK)
    );
  }
  if (layout.tagline) {
    brandChildren.push(h(Text, { key: 'tagline', dimColor: true }, TAGLINE));
  }

  const stepRows = steps.map((step) => {
    const done = step.status === STATUS.DONE;
    const failed = step.status === STATUS.FAILED;
    const active = step.status === STATUS.ACTIVE;

    let glyph = '·';
    let color = 'gray';
    let dim = true;
    if (done) {
      glyph = '✓';
      color = 'green';
      dim = false;
    } else if (failed) {
      // critical 的失败是阻断（红），非 critical 是降级（黄）—— [DESIGN-ARCH-115] §6
      glyph = step.critical ? '✗' : '⚠';
      color = step.critical ? 'red' : 'yellow';
      dim = false;
    } else if (active) {
      glyph = FRAMES[frame];
      color = 'cyan';
      dim = false;
    }

    return h(
      Box,
      { key: step.id },
      h(Text, { dimColor: dim }, '  '),
      h(Text, { dimColor: dim, color }, glyph + ' '),
      h(Text, { dimColor: dim, color }, step.label),
      failed && step.note ? h(Text, { dimColor: true }, '  ' + step.note) : null
    );
  });

  // 底部汇总：阻断优先，其次降级。恒定 1 行（[DESIGN-ARCH-102] H10 单槽瞬时信息只有一条）。
  const blocking = src.blockingFailure();
  const degraded = src.degraded();
  let tailRow = null;
  if (blocking) {
    tailRow = h(Text, { key: 'blocking', color: 'red' }, '  → ' + (blocking.note || '启动中断'));
  } else if (degraded.length > 0) {
    tailRow = h(Text, { key: 'degraded', color: 'yellow' }, `  ! ${degraded.length} 项降级，Ctrl+O 查看`);
  }

  return h(
    Box,
    {
      flexDirection: 'column',
      alignItems: layout.center ? 'center' : 'flex-start',
      paddingX: 2,
      paddingY: 1,
    },
    // 品牌三行**各自**居中（经典 splash 的对称形态）。
    // ⚠ 不要把品牌块包进内层 Box 再整体居中：内层 Box 的宽度 = 最宽的子行（tagline 27 列），
    //   四叶草（13 列）会被带着一起左移 7 列，视觉上偏到左边。实测 ink_width_probe 证实。
    // 节拍块则必须保持一个内层 flex-start Box：六行 label 要左边缘对齐，整块才居中。
    ...brandChildren,
    h(Text, { key: 'gap', dimColor: true }, ''),
    // 进度行：复用 ProgressBar。
    // 条与百分比都用 `prog.percent`（节拍真源的**实时百分比**：以真实拍为硬锚、
    // 按真实流逝时间平滑推进），而**不是** `done/total` 的阶梯值 ——
    // 六拍耗时极不均衡（实测四拍在 0.4s 内做完，render 要 20s+），阶梯值的真实观感
    // 是「一出场就是 67% 然后冻住」。清单行（下方六行）仍然是 done/total 的真实账本，
    // 所以「已完成几拍」的信息没有丢，只是不再冒充进度条。
    h(ProgressBar, {
      key: 'progress',
      kind: 'count',
      current: prog.done,
      total: prog.total,
      percent: prog.percent,
      label: progressLabel(prog.elapsedMs),
    }),
    // 节拍块：同理包一层，否则六行 label 各自居中、左边参差。
    h(
      Box,
      { key: 'beats', flexDirection: 'column', alignItems: 'flex-start' },
      ...stepRows,
      tailRow
    ),
    // 档位行：尾部的一行透明账（非 full 才渲染，见模块顶部 useTierLine）。
    tierLine ? h(Text, { key: 'perf-tier', dimColor: true }, '  ' + tierLine) : null,
    h(Text, { key: 'tail-gap', dimColor: true }, '')
  );
}

module.exports = { BootScreen, isBootScreenEnabled, useBeats };
