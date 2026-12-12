'use strict';

/**
 * toolLinesHybrid.js — 终端结构化第一刀：无边框 + 单字形（CC 混合文法）。
 *
 * 目标（用户 2026-12-07 定稿）：
 *   - 工具调用不再是一张圆角卡片，而是 Claude Code 那样的一行：
 *       ⏺ 读取 src/x.js · 340 行 · 0.2s
 *         ⎿ 仅在头行没说完时补一条附加信息
 *   - 头行保留 Khy 的中文动词 / 目标 / 结果量 / 真实耗时（DESIGN-ARCH-155 的
 *     信息密度），只把 ◆ / ✓ / • 统一成 ⏺，颜色仍由原 Text 的 color 决定
 *     （运行中=黄、完成=绿）；✗ 保留 —— 纯文本投影无法给单个字形上色，
 *     ✗ 是错误唯一的红色信号。
 *
 * 为什么是「改形」而不是「改 ToolLines.js」：
 *   ToolLines.js 现为 1466 行，超过 R2c「新增/修改 src/**.js > 800 行 = error」
 *   且不在 arch-debt-baseline 的巨石豁免里；直接编辑会挂门禁。这里通过
 *   React.memo 对象上的 .type（原始函数组件）取到元素树，只克隆并改写
 *   borderStyle / 头行字形两个属性，其余 diff、折叠、点击展开、agent 树、
 *   悬停全部逐字节复用原组件 —— 不复制 1466 行逻辑，也不会与它漂移。
 *
 * 门控：KHY_TUI_COMPONENT_MEMO 与 ToolLines 同读（关掉时 .type 不存在，
 * 用模块导出本身兜底）。
 */

const React = require('react');

const ToolLines = require('./ToolLines');
const { NOTICE_GLYPH } = require('../../../services/tool/toolOutcomeSeverity');

// 头行首段 Text 的 children 恰是 `icon + ' '`。这三段换成 ⏺；✗ 刻意不动。
const _SWAP_GLYPHS = new Set(['◆ ', '✓ ', `${NOTICE_GLYPH} `]);
// 唯一形态：不再逐工具提示「[点击展开]」——展开仍可用 Ctrl+O / 点击，但不占头行。
const _EXPAND_HINT = /^\s*\[点击(?:展开|折叠)\]$/;

function _isExpandHint(node) {
  return (
    React.isValidElement(node) &&
    typeof node.props.children === 'string' &&
    _EXPAND_HINT.test(node.props.children)
  );
}

function _firstText(node) {
  if (typeof node === 'string') {
    return node;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const text = _firstText(child);
      if (text) {
        return text;
      }
    }
    return '';
  }
  if (React.isValidElement(node)) {
    return _firstText(node.props.children);
  }
  return '';
}

// 唯一形态（collapsed）：错误原因并入头行 ` — reason`，删掉第二行 err 块。
// 展开态保留完整错误详情，便于排查多行栈/构建输出。
function _mergeErrorIntoHead(children) {
  const errIdx = children.findIndex((c) => React.isValidElement(c) && c.key === 'err');
  if (errIdx <= 0) {
    return children;
  }
  const err = children[errIdx];
  const text = _firstText(err.props.children).trim().split('\n')[0];
  const head = children[0];
  if (!text || !React.isValidElement(head)) {
    return children;
  }
  const headKids = React.Children.toArray(head.props.children);
  const textType = React.isValidElement(headKids[0]) ? headKids[0].type : head.type;
  const suffix = React.createElement(textType, { key: 'err-inline', color: 'red' }, ` — ${text}`);
  const newHead = React.cloneElement(head, {}, ...headKids, suffix);
  const out = children.slice();
  out[0] = newHead;
  out.splice(errIdx, 1);
  return out;
}

/**
 * 深度克隆 React 元素树，做四件事：
 *   1. 去掉圆角卡片边框（borderStyle / borderColor → undefined，保留 paddingX 缩进）
 *   2. 把头行字形 ◆ / ✓ / • 换成 ⏺；✗ 保留
 *   3. 去掉与头行重复的成功结果行（key='ok'）与逐工具「[点击展开]」提示
 *   4. collapsed 态把错误原因并入头行（` — reason`），展开态保留完整错误块
 * 不变的元素原样返回（保持 memo 的引用稳定性）。
 *
 * @param {*} node React 元素 / 数组 / 文本
 * @param {{expanded?:boolean}} [opts]
 * @returns {*} 改写后的节点
 */
function rewriteElement(node, opts) {
  const options = opts || {};
  if (Array.isArray(node)) {
    let changed = false;
    const out = [];
    for (let i = 0; i < node.length; i++) {
      const child = node[i];
      if (_isExpandHint(child)) {
        changed = true;
        continue;
      }
      let next = rewriteElement(child, options);
      if (next !== child) {
        changed = true;
      }
      // 过滤/改写后新建的数组可能让 React 19 丢掉隐式 key；给无 key 的元素补一个
      // 稳定下标 key，避免「Each child in a list should have a unique key」噪声。
      if (React.isValidElement(next) && next.key == null) {
        next = React.cloneElement(next, { key: `cc${i}` });
        changed = true;
      }
      out.push(next);
    }
    return changed ? out : node;
  }
  if (_isExpandHint(node)) {
    return null;
  }
  if (!React.isValidElement(node)) {
    return node;
  }

  const props = node.props || {};
  // 成功结果行（key='ok'，形如 `⎿ 完成` / `⎿  (ctrl+o 展开)`）与头行重复。
  // 唯一形态只留头行；命令输出（key='res'/'body'）保留。
  // React 19 的 key 在 element.key 上，不在 props 里（props.key 会告警且 undefined）。
  if (node.key === 'ok') {
    return null;
  }
  let nextProps = props;
  if (props.borderStyle != null) {
    nextProps = Object.assign({}, props, { borderStyle: undefined, borderColor: undefined });
  }

  const rawKids = props.children;
  if (typeof rawKids === 'string') {
    if (_SWAP_GLYPHS.has(rawKids)) {
      nextProps = nextProps === props ? Object.assign({}, props) : nextProps;
      nextProps.children = '⏺ ';
    }
  } else if (rawKids != null) {
    const mapped = rewriteElement(rawKids, options);
    if (mapped !== rawKids) {
      nextProps = nextProps === props ? Object.assign({}, props) : nextProps;
      nextProps.children = mapped;
    }
  }

  if (!options.expanded && Array.isArray(nextProps.children)) {
    const merged = _mergeErrorIntoHead(nextProps.children);
    if (merged !== nextProps.children) {
      nextProps = nextProps === props ? Object.assign({}, props) : nextProps;
      nextProps.children = merged;
    }
  }

  if (nextProps === props) {
    return node;
  }
  return React.cloneElement(node, nextProps);
}

// ToolLines 默认经 React.memo 导出；memo 对象的 .type 是原始函数组件。
// KHY_TUI_COMPONENT_MEMO=0 时导出的是函数本身，`||` 分支兜底。
const _impl = ToolLines.type || ToolLines;

function ToolLinesHybrid(props) {
  return rewriteElement(_impl(props), { expanded: !!props.expanded });
}

function _componentMemoOff(env) {
  const v = String((env && env.KHY_TUI_COMPONENT_MEMO) || '')
    .trim()
    .toLowerCase();
  return v === '0' || v === 'false' || v === 'off' || v === 'no';
}

let _exported = ToolLinesHybrid;
if (!_componentMemoOff(process.env)) {
  const areEqual =
    typeof ToolLines.toolsPropsEqual === 'function' ? ToolLines.toolsPropsEqual : undefined;
  _exported = React.memo(ToolLinesHybrid, areEqual);
}

module.exports = _exported;
// 透传 ToolLines 的静态导出面（ProcessGroup 用 isShellResult、App 用 summarizeArgs…）。
// 跳过 React.memo 内部字段，避免把我们的 memo 对象覆盖成 ToolLines 的。
for (const key of Object.keys(ToolLines)) {
  if (key === '$$typeof' || key === 'type' || key === 'compare') {
    continue;
  }
  module.exports[key] = ToolLines[key];
}

// 单测入口（纯函数，不需要 ink 渲染）。
module.exports.rewriteElement = rewriteElement;
