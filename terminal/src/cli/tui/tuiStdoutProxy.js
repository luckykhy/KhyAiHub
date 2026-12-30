'use strict';

/**
 * tuiStdoutProxy — the stdout object handed to ink's render().
 *
 * Extracted from startInkApp: the Proxy body plus the frame-erase ledger used to
 * live inline, and the combined block pushed startInkApp past the file ratchet's
 * maxFuncLines. This module has no lifecycle of its own; it is created once at
 * mount and discarded with the Ink instance.
 *
 * Write pipeline (order matters):
 *   1. clear-normalizer: strip 3J / rewrite ED2 to in-place ED0 on win32, strip
 *      the redundant <Static> reprint, tailcut the verified live output;
 *   2. frame-erase ledger: rewrite ink's logical erase count to the previous
 *      frame's actual visual rows (soft-wrap aware). It must run AFTER step 1 so
 *      the count matches what was really written (tailcut/stripped frames).
 *   3. sidebar rail clear (before the frame) + paint (after the frame), kept in
 *      the same single write so the screenshot never observes a cleared slot.
 *   4. inkWriteGate: marks the write as ink's own so the command output sink
 *      passes it through instead of collecting it.
 */

const frameEraseLedger = require('../../../../core/runtime/node/backend/src/utils/terminal/frameEraseLedger');

// Same single source as the tailcut budget: CJK/emoji-aware, ANSI-stripped.
const _measureWidth = (s) => require('../formatters').displayWidth(s);

/**
 * @param {object} realOut the real process.stdout
 * @param {{
 *   clearNormalizer: {write:function(*):*, flush:function():string},
 *   scrollbackPreserve: object,
 *   sidebarRail: object,
 *   inkWriteGate: object
 * }} deps
 * @returns {Proxy}
 */
function createTuiStdout(realOut, deps) {
  const { clearNormalizer, scrollbackPreserve, sidebarRail, inkWriteGate } = deps;
  const ledgerOn = frameEraseLedger.isFrameEraseLedgerEnabled(process.env);
  const ledger = frameEraseLedger.createFrameEraseLedger({
    env: process.env,
    getColumns: () => process.stdout.columns,
    measureWidth: _measureWidth,
  });

  return new Proxy(realOut, {
    get(target, prop) {
      if (prop === 'write') {
        return function (chunk, ...rest) {
          let normalized;
          if (ledgerOn) {
            // The ledger must see what the clear-normalizer actually writes:
            // fullscreen frames may have their static reprint stripped and the
            // output tailcut here, and the NEXT erase count must match that.
            const cleared = clearNormalizer.write(chunk);
            const text =
              typeof cleared === 'string' ? cleared : String(cleared == null ? '' : cleared);
            normalized = ledger.write(text);
          } else {
            normalized = clearNormalizer.write(scrollbackPreserve.normalizeFrameErase(chunk));
          }
          const frame = typeof normalized === 'string' ? normalized : String(normalized || '');
          // 注意末项 ED0:win32 的 clearTerminal 已被 scrollbackPreserve 改写成 `\x1b[H\x1b[J`,
          // 若只匹配 2J/3J,全屏重绘时右栏不会重画 → 看板留残影。
          // eslint-disable-next-line no-control-regex
          const forceRailPaint = /\n|\r|\x1b\[2J|\x1b\[3J|\x1b\[J/.test(frame);
          let pre = '';
          let rail = '';
          try { pre = sidebarRail.clearBytes(forceRailPaint); } catch { pre = ''; } // 辅助 UI,永不拖垮渲染
          try { rail = sidebarRail.paintBytes(forceRailPaint); } catch { rail = ''; }
          // 闸内代写:收集叶只收非 ink 的写,帧必须透传。
          const out = (pre || rail) ? pre + normalized + rail : normalized;
          return inkWriteGate.runInkWrite(() => target.write(out, ...rest));
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v; // bind back to real stdout — avoid `this` drift
    },
  });
}

module.exports = { createTuiStdout };
