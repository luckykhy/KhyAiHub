'use strict';

/**
 * commandDescription — 斜杠命令说明的「清洗」：把**开发者备注**从用户可见文案里剥出来。
 *
 * 病症：菜单里 62 条命令的说明以「对齐 Claude Code /xxx」开头/结尾 —— 那是给维护者看的
 * 迁移备注，不是给用户看的功能说明。用户在一个 260 条的命令面板里只想知道
 * 「这条命令干什么」，不想知道它对齐了谁。
 *
 * 契约（纯叶子、零 IO、绝不抛）：
 *   splitDescription(desc) → { clean, note }
 *     clean = 洗掉备注后的用户说明；
 *     note  = 被剥下来的备注原文（`/help <cmd>` 详情里显示它 —— 备注没丢，只是不外露）。
 *   cleanDescription(desc) → 只要 clean。
 *
 * 备注的形态在真实命令表里有 60 多种，全是同一条规则的不同排版：
 *   `切换行为预设/人格(对齐 Claude Code /mode → khy persona)`   备注在圆括号里
 *   `按上下文列出所有键盘快捷键（可按上下文/关键词过滤，对齐 Claude Code keybindings）`
 *   `重新加载插件(对齐 Claude Code /reload-plugins → khy plugin reload)`
 *   `Claude Code /schedule 的 khy 等价入口 → khy cron(持久化 cron 调度器)`  整条都是备注
 * 所以规则是：**找到「Claude Code」标记 → 把它所在的括号组（或它到句尾的那一段）整段切掉**；
 * 括号里若在标记之前还有正经内容（`（可按版本/数量，…）`），那一截留下来。
 */

/** 备注标记：中文的「对齐 Claude Code」与英文的「Claude Code」都算。 */
const _MARKER = /对齐\s*Claude Code|Claude Code/;

/**
 * 配对的括号组（半角与全角都认）。返回按 open 升序。
 * @param {string} s
 * @returns {Array<{open:number, close:number}>}
 */
function _parenGroups(s) {
  const groups = [];
  const stack = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(' || ch === '（') {
      stack.push({ open: i });
    } else if (ch === ')' || ch === '）') {
      const g = stack.pop();
      if (g) groups.push({ open: g.open, close: i });
    }
  }
  return groups.sort((a, b) => a.open - b.open);
}

/** 去掉收尾的标点与空白（切掉一段之后常留下悬空的 `，` `；`）。 */
function _stripTail(s) {
  return String(s || '').replace(/[\s,，、;；:：]+$/g, '');
}

/** 去掉开头的标点与空白。 */
function _stripHead(s) {
  return String(s || '').replace(/^[\s,，、;；:：]+/g, '');
}

/**
 * 收尾清洗：合并空白、去掉空括号、去掉悬空标点。
 * @param {string} s
 * @returns {string}
 */
function _tidy(s) {
  let out = String(s || '').replace(/\s+/g, ' ').trim();
  out = out.replace(/[（(]\s*[)）]/g, ''); // 空括号
  out = out.replace(/[，,]\s*[，,]/g, '，');
  out = _stripHead(_stripTail(out));
  return out;
}

/**
 * 备注里若有**不成对**的括号（真实命令表里有 8 条原文如此），切到配平为止 ——
 * `/help` 详情里显示半个括号比不显示更糟。
 * @param {string} note
 * @returns {string}
 */
function _balancedNote(note) {
  const s = String(note == null ? '' : note);
  let depth = 0;
  let firstOpen = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(' || ch === '（') {
      if (depth === 0) firstOpen = i;
      depth++;
    } else if (ch === ')' || ch === '）') {
      if (depth === 0) return s.slice(0, i).trim(); // 多了个闭括号
      depth--;
    }
  }
  if (depth > 0 && firstOpen >= 0) return s.slice(0, firstOpen).trim();
  return s;
}

/**
 * 把一条说明拆成「用户说明」与「开发者备注」。
 * @param {string} desc 原始说明
 * @returns {{clean: string, note: string}}
 */
function splitDescription(desc) {
  const raw = String(desc == null ? '' : desc).replace(/\s+/g, ' ').trim();
  if (!raw) return { clean: '', note: '' };
  const m = _MARKER.exec(raw);
  if (!m) return { clean: raw, note: '' };

  const markerStart = m.index;
  const markerEnd = markerStart + m[0].length;
  const groups = _parenGroups(raw);
  // 备注落在哪个括号组里？（标记必须在组内，且组还没闭合）
  const grp = groups.find((g) => markerStart > g.open && markerEnd <= g.close + 1);

  let note = '';
  let clean = '';
  if (grp) {
    // 括号组里、标记之前的那截（`（可按版本/数量，…）` 里的「可按版本/数量」）——
    // 有正经内容就留下，只有标点就整组切掉。
    const inner = raw.slice(grp.open + 1, markerStart);
    const kept = _stripTail(inner).replace(/[，,、;；:：\s]+$/g, '');
    // 备注只取**标记那一段**（`可按版本/数量` 是用户说明的一部分，不是备注）。
    // 标记前面那截已经含开括号了 ⇒ 备注里的闭括号是**不成对**的（`… → khy persona)`），
    // 展示时要去掉它，否则 `/help` 详情里会出现半个括号。
    note = raw.slice(markerStart, grp.close + 1).trim();
    if (!/[（(]/.test(note)) {
      note = note.replace(/[)）]\s*$/, '');
    }
    const before = _stripTail(raw.slice(0, grp.open));
    const after = _stripHead(raw.slice(grp.close + 1));
    const parts = [];
    if (before) parts.push(before);
    if (kept) parts.push(kept);
    if (after) parts.push(after);
    clean = parts.join('，');
  } else {
    // 标记不在括号里 → 备注只吃到**下一个分隔符**为止。
    // `对齐 Claude Code /model：切换模型` 里，「：切换模型」是用户说明，
    // 不能被备注整段吞掉（否则清洗后为空 —— 面板上那条命令就成了一行空白）。
    const SEP = /[：:，,、;；]/g;
    SEP.lastIndex = markerEnd;
    const sep = SEP.exec(raw);
    const segEnd = sep ? sep.index : raw.length;
    note = raw.slice(markerStart, segEnd).trim();
    const before = _stripTail(raw.slice(0, markerStart));
    const after = _stripHead(raw.slice(segEnd));
    clean = [before, after].filter(Boolean).join('，');
  }

  clean = _tidy(clean);
  if (!clean) {
    // 整条说明都是备注 —— 真说明通常藏在最后一个括号组里
    // （`Claude Code /schedule 的 khy 等价入口 → khy cron(持久化 cron 调度器)`）。
    const last = groups.length ? groups[groups.length - 1] : null;
    if (last) {
      const inner = raw.slice(last.open + 1, last.close);
      // 括号里若还是备注本身（`（对齐 Claude Code）`），不能拿它当用户说明 ——
      // 拿了就等于把备注又洗回菜单里。
      if (!_MARKER.test(inner)) {
        clean = _tidy(inner);
        note = _stripTail(raw.slice(0, last.open));
      }
    }
  }
  return { clean, note: _tidy(_balancedNote(note)) };
}

/**
 * 只要洗过的用户说明。
 * @param {string} desc 原始说明
 * @returns {string}
 */
function cleanDescription(desc) {
  return splitDescription(desc).clean;
}

module.exports = { splitDescription, cleanDescription };
