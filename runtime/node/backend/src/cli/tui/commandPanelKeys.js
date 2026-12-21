'use strict';

/**
 * commandPanelKeys — 命令面板的**键盘决策**（纯函数）。
 *
 * 面板语义（与旧的「模糊匹配候选列表」不同）：
 *   ↑ / ↓      上下选条目（与旧路径同义，不在此重复）
 *   ← / →      **分组跳转**（不是翻页 —— 面板没有页）
 *   PageUp/Dn  整组
 *   Enter      命令名没写全 → **补全**到高亮项；写全了 → 执行
 *   Tab        参数提示模式下**循环**枚举值（菜单不关）
 *   Esc        有过滤词 → 先清过滤（退回首页）；再按一次 → 关菜单
 *
 * 为什么单独成文件：这份语义原先写在 `appKeyHandler.js` 里，而**那个模块真 App
 * 根本没 import**（全仓只有它自己的测试引用）—— 规格里的键盘语义在真机上
 * 一条都没生效。现在真路径在 App.js 的内联按键处理里，而 App.js 与
 * appKeyHandler.js 两处若各写一份必然漂移，故把决策抽成纯函数，两边共用。
 *
 * 契约：纯函数、零 IO、绝不抛。**只决策，不执行** —— 执行要 setText /
 * acceptCompletionItem 这些 React 侧句柄，纯函数给不了。
 */

const panelModel = require('./commandPanelModel');

/**
 * 全量斜杠命令名（惰性 + 缓存）。
 *
 * 「命令名有没有写全」必须查**全表**（260 条），不能查当前过滤后的 items ——
 * 用户打成 `/mo` 时，候选里有 `/model`，但表里没有 `/mo` ⇒ 判定「没写全」。
 *
 * @returns {string[]}
 */
let _cmdNames = null;
function slashCommandNames() {
  if (_cmdNames) return _cmdNames;
  try {
    const r = require('../router');
    const list = require('../slashExtraCommands').mergeExtraCommands(r.SLASH_COMMANDS || []);
    const names = [];
    for (const sc of list) {
      const c = sc && (sc.cmd || sc.command || sc.name);
      if (c) names.push(String(c));
    }
    _cmdNames = names;
  } catch {
    _cmdNames = [];
  }
  return _cmdNames;
}

/** 测试用：清缓存（命令表在单测里被替换过）。 */
function _resetCommandNamesCache() {
  _cmdNames = null;
}

/**
 * 命令名是否已经写全（命令表里逐字命中）。
 * @param {string} name
 * @returns {boolean}
 */
function isExactCommand(name) {
  if (!name || name === '/') return false;
  return slashCommandNames().includes(name);
}

/**
 * 面板路的一次按键决策。
 *
 * @param {object} o
 * @param {object} o.menu        completion 对象（kind / items / panelRows）
 * @param {string} o.menuValue   当前输入行
 * @param {object} o.key         ink 的 key
 * @param {number} [o.selectedIndex] 当前高亮下标
 * @param {boolean} [o.envOverride] 门控覆盖（测试用）
 * @returns {null|{type:string}} null = 不由面板接管（落回旧路径）
 */
function panelKeyAction(o) {
  const menu = o && o.menu;
  if (!menu || !menu.active) return null;
  const env = o.envOverride || process.env;
  if (!panelModel.panelEnabled(env)) return null;

  const key = o.key || {};
  const isPanel = Array.isArray(menu.panelRows) && menu.panelRows.length > 0;
  const isParam = menu.kind === 'slash-sub';

  // ── 参数提示模式（slash-sub）：Tab 循环枚举值 ──────────────────────────
  // 菜单**不关**（一关就没得「循环」了）；按下 Enter 才把高亮的取值填进输入行。
  if (isParam && key.tab) {
    if (menu.items && menu.items.length > 1) return { type: 'cycle' };
    return { type: 'cycle' };
  }

  // 参数提示模式的其他键：旧行为（Enter = 填入取值，Esc = 关菜单）。
  if (isParam) {
    if (key.escape) return { type: 'close' };
    return null;
  }

  // ── 首层面板（slash + panelRows）───────────────────────────────────────
  if (!isPanel) return null;

  // ← / →：分组跳转。面板没有页 ⇒ 键**总是**被面板接管（不然会落进旧路径的
  // 「翻页」，而面板上没有页这回事）。跳不到相邻组时保持高亮不动。
  if (key.leftArrow || key.rightArrow) {
    return { type: 'jumpGroup', dir: key.leftArrow ? -1 : 1 };
  }
  // PageUp / PageDown：面板路 = 整组。
  if (key.pageUp) return { type: 'jumpGroup', dir: -1 };
  if (key.pageDown) return { type: 'jumpGroup', dir: 1 };

  // Esc：先清过滤词（退回首页的分组视图），再按一次才关菜单。
  if (key.escape) {
    const typed = String(o.menuValue == null ? '' : o.menuValue).trim();
    if (typed && typed !== '/') return { type: 'clearFilter' };
    return { type: 'close' };
  }

  // Enter：命令名没写全 → 先补全（把高亮项填进行里），再按一次才执行。
  if (key.return) {
    const item = (menu.items && (menu.items[o.selectedIndex] || menu.items[0])) || null;
    if (!item) return null;
    const typed = String(o.menuValue == null ? '' : o.menuValue).trim();
    const clean = typed === '/' ? '' : typed;
    // 没打过滤词（首页）或命令名已经写全 → 直接执行高亮项。
    if (!clean || clean === String(item.value)) {
      return { type: 'execute', value: null };
    }
    // 名字写全了、只是高亮不在它身上 → 执行它自己。
    if (isExactCommand(clean)) {
      return { type: 'execute', value: clean };
    }
    // 没写全 → 补全，不执行。
    return { type: 'complete' };
  }

  return null;
}

module.exports = {
  panelKeyAction,
  slashCommandNames,
  isExactCommand,
  _resetCommandNamesCache,
};
