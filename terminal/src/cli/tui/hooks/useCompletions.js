'use strict';

/**
 * useCompletions — derives the inline completion menu state from the current
 * buffer + caret, Claude-Code style.
 *
 *  - Leading "/"  → slash-command menu (driven by router.getCompletions).
 *  - "@<partial>" token → filesystem path menu (relative to cwd).
 *
 * Returns a descriptor; selection state and accept() live in the component so
 * the menu can be navigated without recomputing the candidate list each frame.
 *
 * 「/」菜单有**两条路**（门控 `KHY_MENU_PANEL`，默认开）：
 *   ① 面板路（开）—— 命令面板：按类目分组、顶部「最近使用」、四列布局、无分页。
 *      数据侧产出的 items 多了 panelCategory/keywords/shortcut/deprecated/argValues，
 *      并额外带一份 panelRows（面板行：组头 / 命令 / 「…更多 n 条」/ 提示）。
 *   ② 候选列表路（关）—— 改造前的「模糊匹配候选列表」，逐字节不变。
 */
const fs = require('fs');
const path = require('path');

const { useMemo } = require('react');

// 刀24:TUI 斜杠菜单过滤/排序路由到既有 rankSlashCommands SSOT(子串/分段/描述匹配,
// 对齐 CC 并与经典 REPL 收敛)。门控关 → 注入式前缀回退,逐字节等价。
// commandRegistry 之外的额外菜单命令(/study /hud …)与经典 REPL 共用同一份 SSOT。
// 此前 TUI 只读 router.SLASH_COMMANDS → 这 13 条命令在 TUI 菜单里完全搜不到;并入后
// 两入口菜单同步(改 slashExtraCommands 一处即可)。fail-soft:叶子不可用则退回原列表。
const { SLASH_EXTRA_COMMANDS, mergeExtraCommands } = require('../../slashExtraCommands');
// @-mention 补全每键对同一目录 readdirSync,大目录阻塞字符回显。按 abs 目录短 TTL 记忆
// readdir 结果,连续按键复用一次系统调用;门控关 → 直读(逐字节回退)。
const completionDirCache = require('../completionDirCache');
const { slashMenuCommandNames, slashMenuCommandEntries } = require('../slashMenuFilter');
// 命令面板的纯模型（行构建 / 分组跳转 / 窗口锚定）与「最近使用」存储。
const panelModel = require('../commandPanelModel');
const { cleanDescription } = require('../../commandDescription');
// 说明的显示列裁剪（ANSI 感知，CJK 按 2 列）。
const { clipCell } = require('../wrapCell');

let _router = null;
function router() {
  if (!_router) {
    _router = require('../../router');
  }
  return _router;
}

let _slashMeta = null;
function slashDescription(cmd) {
  if (_slashMeta === null) {
    _slashMeta = new Map();
    try {
      const list = router().SLASH_COMMANDS || [];
      for (const sc of list) {
        const key = sc.cmd || sc.command || sc.name;
        if (key) {
          _slashMeta.set(key, sc.desc || sc.description || sc.summary || '');
        }
      }
    } catch {
      /* none */
    }
    // 额外命令的描述并入(registry 不含它们),使 TUI 菜单渲染出与经典 REPL 一致的 desc。
    // 既有优先:registry 已提供的 desc 不被 extras 覆盖。
    try {
      for (const ex of SLASH_EXTRA_COMMANDS) {
        if (ex && ex.cmd && !_slashMeta.has(ex.cmd)) {
          _slashMeta.set(ex.cmd, ex.desc || '');
        }
      }
    } catch {
      /* extras 不可用 → 仅缺 desc,不影响命中 */
    }
  }
  return _slashMeta.get(cmd) || '';
}

// 类目真源是 commandSchema(getBuiltinSlashCommands 已物化 inferCategory),键含前导 /。
// 刻意不做 inferCategory('system') 兜底:未登记命令(extras/用户技能/CC 命令)必须
// 保持「无类」落 default,渲染层才区分得了「在册=有色、未登记=灰」。
let _slashCategories = null;
function slashCategory(cmd) {
  if (_slashCategories === null) {
    _slashCategories = new Map();
    try {
      const list = require('../../../../../core/runtime/node/backend/src/constants/commandSchema').getBuiltinSlashCommands();
      for (const row of list) {
        if (row && row.cmd) {
          _slashCategories.set(row.cmd, row.category);
        }
      }
    } catch {
      /* schema 不可用 → Map 空,全部落 default */
    }
  }
  return _slashCategories.get(cmd);
}

// 面板元数据（面板类目 / 关键字 / 快捷键 / 弃用标记）。真源同 commandSchema。
let _panelMeta = null;
function panelMetaOf(cmd) {
  if (_panelMeta === null) {
    _panelMeta = new Map();
    try {
      const list = require('../../../../../core/runtime/node/backend/src/constants/commandSchema').getBuiltinSlashCommands();
      for (const row of list) {
        if (row && row.cmd) {
          _panelMeta.set(row.cmd, {
            panelCategory: row.panelCategory || 'tool',
            keywords: Array.isArray(row.keywords) ? row.keywords : [],
            shortcut: row.shortcut || '',
            deprecated: !!row.deprecated,
          });
        }
      }
    } catch {
      /* schema 不可用 → 全部落默认类目 */
    }
  }
  return _panelMeta.get(cmd) || { panelCategory: 'tool', keywords: [], shortcut: '', deprecated: false };
}

// 二级菜单的枚举真源（面板「参数提示」列与参数提示模式共用同一份）。
let _subCommands = null;
function subCommandsOf(cmd) {
  if (_subCommands === null) {
    _subCommands = new Map();
    try {
      const raw = require('../../../../../core/runtime/node/backend/src/constants/commandSchema').getMenuSubCommands() || {};
      for (const [key, values] of Object.entries(raw)) {
        _subCommands.set(key, Array.isArray(values) ? values : []);
      }
    } catch {
      /* schema 不可用 → 无枚举 */
    }
  }
  const name = String(cmd || '').replace(/^\//, '').toLowerCase();
  const direct = _subCommands.get(name);
  if (direct && direct.length) return direct;
  // 别名命令（`/mode` → `persona`、`/sandbox` → `sandbox-toggle`）：枚举挂在**本名**上，
  // 直接查别名会查不到 —— 参数提示模式与「参数提示」列都靠这一步给出真实取值。
  try {
    const aliases = require('../../../../../core/runtime/node/backend/src/constants/commandSchema').getCommandAliases() || {};
    const target = aliases[`/${name}`];
    if (target) {
      const key = String(target).split(' ')[0].toLowerCase();
      const viaAlias = _subCommands.get(key);
      if (viaAlias && viaAlias.length) return viaAlias;
    }
  } catch {
    /* 别名表不可用 → 无枚举 */
  }
  return [];
}

/** 最近使用命令名（新的在前）。存储不可用 → 空数组，面板少一段而已。 */
function recentCommandNames() {
  try {
    const store = require('../recentCommandsStore');
    return store.readRecentCommands() || [];
  } catch {
    return [];
  }
}

/**
 * 面板路的一条命令条目。
 * @param {string} cmd 命令名（含前导 /）
 * @param {string} desc 原始说明
 */
function buildPanelItem(cmd, desc) {
  const meta = panelMetaOf(cmd);
  const clean = cleanDescription(desc);
  return {
    value: cmd,
    label: cmd,
    // 说明在**数据侧**就截到 30 显示列：面板的说明列在 80 列终端上正好 30 列，
    // 数据侧同口径才不会「格子里截一次、底栏又截一次」两套长度。
    desc: clipCell(clean, 30),
    // 完整（清洗过但**未截断**）的说明 —— 面板底部的「选中项说明行」用它，
    // 用户在格子里看到的是省略版、在说明行看到的是全文。
    fullDesc: clean,
    rawDesc: desc,
    // 仅一级斜杠命令带类目;slash-sub 与 @file 的 items 一概不加此键,
    // 渲染层以「无 category 键」为准走旧色。
    category: slashCategory(cmd) || 'default',
    panelCategory: meta.panelCategory,
    keywords: meta.keywords,
    shortcut: meta.shortcut,
    deprecated: meta.deprecated,
    argValues: subCommandsOf(cmd),
  };
}

/**
 * 面板路的排序：相关度优先（同分按面板类目序），再补上「关键字命中」的候选。
 *
 * 关键字命中排在相关度命中之后 —— 用户打的是命令名的片段就该先看到命令名，
 * 中文关键字（「模型」「记忆」）是补充而不是主力。
 */
function _panelRanked(slashCommands, value, env) {
  const entries = (slashMenuCommandEntries(value, { slashCommands }, env) || []).slice();
  // 排序键：相关度优先，同分按面板类目序（类目序 = 组头顺序）。
  // `scoreSlashCommands` 只给分数不排序，排序在这里做（面板的键与经典 REPL 不同）。
  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ga = panelModel.groupOrderOf(panelMetaOf(a.cmd).panelCategory);
    const gb = panelModel.groupOrderOf(panelMetaOf(b.cmd).panelCategory);
    return ga - gb;
  });
  const seen = new Set(entries.map((e) => e.cmd));
  const extra = [];
  const needle = String(value == null ? '' : value).replace(/^\//, '').trim().toLowerCase();
  if (needle) {
    // 拉丁字母的 1 字符噪声太大（见 rankSlashCommands 的低置信档门控），中文不受限。
    const latin = /^[\x20-\x7e]+$/.test(needle);
    if (!latin || needle.length >= 2) {
      for (const sc of slashCommands) {
        const cmd = sc && (sc.cmd || sc.command || sc.name);
        if (!cmd || seen.has(cmd)) continue;
        const meta = panelMetaOf(cmd);
        if (!meta.keywords.length) continue;
        if (meta.keywords.some((k) => String(k).toLowerCase().includes(needle))) {
          seen.add(cmd);
          extra.push(cmd);
        }
      }
    }
  }
  return { entries, extra };
}

function computeSlash(value) {
  if (value.includes('\n') || !value.startsWith('/')) {
    return null;
  }
  const spaceIdx = value.indexOf(' ');
  if (spaceIdx !== -1) {
    // ── 二级(slash-sub):「/cmd 」(尾空格)展开完整列表、「/cmd partial」按前缀过滤。
    // 单一真源 getMenuSubCommands = ROUTER_SUB_COMMANDS ∪ MENU_SUB_SUGGESTIONS,
    // 与经典 REPL 二级共用。未知命令/无子命令/两级以上自由键入/双空格异常形态
    // → 不弹(fail-closed,不干扰自由键入)。
    const parentCmd = value.slice(0, spaceIdx);
    const partial = value.slice(spaceIdx + 1);
    if (partial.includes(' ')) {
      return null;
    }
    // 枚举查**本名**：别名命令（`/mode` → `persona`）的枚举挂在别名目标上，
    // 直查 `/mode` 查不到 → 参数提示模式对别名命令不弹窗（那就等于没有这个功能）。
    const subs = subCommandsOf(parentCmd);
    if (!subs.length) {
      return null;
    }
    const needle = partial.toLowerCase();
    const _panelOn = panelModel.panelEnabled(process.env);
    const parentDesc = slashDescription(parentCmd);
    const parentClean = cleanDescription(parentDesc);
    const items = subs
      .filter((sub) => String(sub).toLowerCase().startsWith(needle))
      .map((sub) => ({
        value: String(sub),
        label: String(sub),
        // 面板路：说明列写「这些取值属于哪条命令」，详情行给父命令的完整说明。
        // 门控关 → 空串（逐字节回退旧的参数提示样式）。
        desc: _panelOn ? parentCmd : '',
        fullDesc: _panelOn ? parentClean : '',
      }));
    if (items.length === 0) {
      return null;
    }
    // start/end 只覆盖空格后的 partial token,accept 后落在行尾,可继续补参。
    const out = { kind: 'slash-sub', parentCmd, items, start: spaceIdx + 1, end: value.length };
    if (_panelOn) {
      // 参数提示模式也走**面板样式**（四列、浅灰选中行、无页码）——
      // 参数菜单是命令面板的一部分，不能一半新一半旧。
      const built = panelModel.buildFilteredRows(items, panelModel.PANEL_FILTER_LIMIT);
      out.items = built.items;
      out.panelRows = built.rows;
      out.totalCount = items.length;
    }
    return out;
  }
  // First-level menu: still typing the command token (no space yet).
  let items = [];
  let panelRows = null;
  let totalCount = 0;
  try {
    const r = router();
    // registry/router 命令 + 额外命令(/study /hud …)合并后再排序,令两入口菜单收敛。
    let slashCommands = r.SLASH_COMMANDS;
    try {
      slashCommands = mergeExtraCommands(r.SLASH_COMMANDS || []);
    } catch {
      /* fail-soft:退回未合并列表 */
    }
    totalCount = (slashCommands || []).length;
    if (panelModel.panelEnabled(process.env)) {
      const built = _panelItems(slashCommands, value);
      items = built.items;
      panelRows = built.rows;
    } else {
      const names = slashMenuCommandNames(
        value,
        { slashCommands, getCompletionsFn: (v) => r.getCompletions(v) },
        process.env
      );
      items = (names || []).map((cmd) => ({
        value: cmd,
        label: cmd,
        desc: slashDescription(cmd),
        // 仅一级斜杠命令带类目;slash-sub 与 @file 的 items 一概不加此键,
        // 渲染层以「无 category 键」为准走旧色。
        category: slashCategory(cmd) || 'default',
      }));
    }
  } catch {
    items = [];
  }
  if (items.length === 0) {
    return null;
  }
  const out = { kind: 'slash', items, start: 0, end: value.length };
  if (panelRows) {
    out.panelRows = panelRows;
    // 底栏那句「命令 · N 条」说的是**命令表**有多大，不是这一屏有几条。
    out.totalCount = totalCount;
  }
  return out;
}

/**
 * 面板路：命令条目 + 面板行。
 *
 * 首页（只打了 '/'）：最近使用段 + 类目段，每组预览若干条。
 * 过滤后：相关度序的扁平列表，超出上限的折叠成一句「继续输入以缩小范围」。
 *
 * @param {Array} slashCommands 全量命令表
 * @param {string} value 当前输入（'/' 或 '/mo' …）
 * @returns {{items: Array, rows: Array, hidden: number}}
 */
function _panelItems(slashCommands, value) {
  const isHome = value === '/';
  const { entries, extra } = _panelRanked(slashCommands, value, process.env);
  const query = String(value || '').replace(/^\//, '').trim().toLowerCase();

  // 弃用命令默认不出现；只有用户打出全名才露出来（并由渲染层标 [已弃用]）。
  const keep = (cmd) => {
    const meta = panelMetaOf(cmd);
    if (!meta.deprecated) return true;
    return query.length > 0 && cmd.toLowerCase() === `/${query}`;
  };

  const byCmd = new Map();
  for (const sc of slashCommands) {
    const cmd = sc && (sc.cmd || sc.command || sc.name);
    if (cmd && !byCmd.has(cmd)) byCmd.set(cmd, sc);
  }

  if (isHome) {
    const all = slashCommands
      .map((sc) => (sc && (sc.cmd || sc.command || sc.name)) || '')
      .filter((cmd) => cmd && keep(cmd))
      .map((cmd) => buildPanelItem(cmd, slashDescription(cmd)));
    const { items, rows } = panelModel.buildHomeRows(all, recentCommandNames());
    return { items, rows, hidden: 0 };
  }

  const ranked = entries.map((e) => e.cmd).filter((cmd) => cmd && keep(cmd));
  const withExtra = ranked.concat(extra.filter((cmd) => keep(cmd)));
  const picked = [];
  const seen = new Set();
  for (const cmd of withExtra) {
    if (seen.has(cmd)) continue;
    seen.add(cmd);
    picked.push(buildPanelItem(cmd, slashDescription(cmd)));
  }
  const { items, rows, hidden } = panelModel.buildFilteredRows(picked, panelModel.PANEL_FILTER_LIMIT);
  return { items, rows, hidden };
}

function computeFile(value, offset) {
  // Find the @-token that ends at the caret.
  const before = value.slice(0, offset);
  const m = before.match(/(^|\s)@([^\s]*)$/);
  if (!m) {
    return null;
  }
  const partial = m[2];
  const atStart = offset - partial.length - 1; // position of '@'
  // References aliases (opencode-aligned): when the token has NO slash yet
  // (still at the alias root), merge configured reference aliases into the
  // completion list so `@docs/…` can be selected. Fail-soft: service
  // unavailable → cwd-only list (historical behavior).
  if (!partial.includes('/')) {
    let refItems = [];
    try {
      const { listRefEntries } = require('../../../../../core/runtime/node/backend/src/services/referencesService');
      refItems = listRefEntries(process.cwd())
        .filter((r) => r.name.toLowerCase().startsWith(partial.toLowerCase()))
        .map((r) => ({
          value: `@${r.name}/`,
          label: `${r.name}/`,
          desc: r.desc || '引用',
          isDir: true,
          isRef: true,
        }));
    } catch {
      refItems = [];
    }
    if (refItems.length > 0) {
      return { kind: 'file', items: refItems, start: atStart, end: offset };
    }
  }
  // `@alias/子路径` — resolve the reference root and list INSIDE it, so the
  // completion continues inside the reference tree (not cwd). Fail-soft to the
  // historical cwd-relative listing when no alias matches.
  let refRoot = null;
  try {
    const { resolveMentionAbs } = require('../../../../../core/runtime/node/backend/src/services/referencesService');
    const [first] = partial.split('/');
    if (first && partial.includes('/')) {
      refRoot = resolveMentionAbs(first, process.cwd());
    }
  } catch {
    refRoot = null;
  }
  let listDir;
  if (refRoot) {
    const sub = partial.slice(partial.indexOf('/') + 1); // path inside the ref
    listDir = sub.includes('/') ? path.join(refRoot, sub) : refRoot;
  } else {
    const dir = partial.includes('/') ? path.dirname(partial) : '.';
    listDir = path.resolve(process.cwd(), dir);
  }
  const base = partial.includes('/') ? path.basename(partial) : partial;
  let entries = [];
  try {
    entries = completionDirCache
      .readdirCached(listDir, (p) => fs.readdirSync(p, { withFileTypes: true }))
      .filter((e) => !e.name.startsWith('.') || base.startsWith('.'))
      .filter((e) => e.name.toLowerCase().startsWith(base.toLowerCase()))
      .slice(0, 50)
      .map((e) => {
        const isDir = e.isDirectory();
        // Keep the `@alias/…` prefix when listing inside a reference root so
        // the accepted mention stays resolvable by referencesService.
        let rel;
        if (refRoot) {
          // `alias` (the alias segment) lives in the resolveMentionAbs block
          // scope above; rederive it here so the ReferenceError cannot silently
          // zero out the whole listing.
          const alias = partial.slice(0, partial.indexOf('/'));
          const inRef = path.relative(refRoot, listDir).split(path.sep).join('/');
          rel = inRef ? `${alias}/${inRef}/${e.name}` : `${alias}/${e.name}`;
        } else {
          const dir = partial.includes('/') ? path.dirname(partial) : '.';
          rel = dir === '.' ? e.name : `${dir}/${e.name}`;
        }
        return {
          value: `@${rel}${isDir ? '/' : ''}`,
          label: `${e.name}${isDir ? '/' : ''}`,
          desc: isDir ? '目录' : '文件',
          isDir,
        };
      });
  } catch {
    entries = [];
  }
  if (entries.length === 0) {
    return null;
  }
  return { kind: 'file', items: entries, start: atStart, end: offset };
}

/**
 * Pure derivation behind the hook — one source of truth for "which menu would
 * this buffer open?". App also calls it on the *live* input mirror when a second
 * key arrives inside the same input packet, before React committed the first
 * one, so the menu branch is not skipped on a stale closure (BUG-64).
 */
function computeCompletions(value, offset) {
  if (!value) {
    return { active: false, items: [] };
  }
  const slash = computeSlash(value);
  if (slash) {
    return { active: true, ...slash };
  }
  const file = computeFile(value, offset);
  if (file) {
    return { active: true, ...file };
  }
  return { active: false, items: [] };
}

function useCompletions(value, offset) {
  return useMemo(
    () => computeCompletions(value, offset),
    [value, offset]
  );
}

/** Build the replacement buffer when an item is accepted. */
function applyCompletion(value, comp, item) {
  const before = value.slice(0, comp.start);
  const after = value.slice(comp.end);
  // Slash commands (and their sub-commands) get a trailing space; directories
  // keep the trailing slash (so the user can keep drilling down), files get a
  // trailing space.
  let insert = item.value;
  if (comp.kind === 'slash' || comp.kind === 'slash-sub') {
    insert = `${item.value} `;
  } else if (comp.kind === 'file' && !item.isDir) {
    insert = `${item.value} `;
  }
  const text = before + insert + after;
  return { text, offset: (before + insert).length };
}

module.exports = { useCompletions, applyCompletion, computeCompletions, computeFile, computeSlash };
