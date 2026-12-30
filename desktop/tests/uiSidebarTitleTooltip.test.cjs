'use strict';

// uiSidebarTitleTooltip.test.cjs — contract test for issue P1-6:
// WorkspaceSidebar.tsx truncated user-visible names (task titles, folder
// names, account name, ...) with the CSS ellipsis class `truncate` but the
// elements carried no `title` attribute, so once a name was cut off the user
// could not recover the full text on hover and could not tell which task a
// row belonged to.
//
// Contract enforced here (pure source scan, no DOM):
//   1. every `truncate` element that renders a user-visible name (literal
//      text or a {expression}) MUST carry a non-empty `title` attribute;
//   2. decorative `truncate` elements (icon-only / pure punctuation) are
//      exempt — they render no name, so a tooltip would be noise;
//   3. the `title` must be the same real name the element renders (same
//      identifiers) — no extra explanation prose;
//   4. the known sites keep their exact title expressions, pinned below.
//
// runner discipline (same as sidebarProjectClassify.test.cjs): node:test in
// tests/ so jest.config.js keeps this file out of the jest run; never use
// bare describe/test/expect here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SIDEBAR_PATH = path.join(
  __dirname,
  '..',
  'src',
  'renderer',
  'components',
  'layout',
  'WorkspaceSidebar.tsx',
);
const src = fs.readFileSync(SIDEBAR_PATH, 'utf-8');

// ── source scanner ────────────────────────────────────────────────────────

function lineAt(pos) {
  return src.slice(0, pos).split(/\r?\n/).length;
}

// Byte ranges of block / line comments: the word `truncate` inside prose is
// not a className token and must not be scanned as one.
function commentRanges() {
  const ranges = [];
  const re = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g;
  let m;
  while ((m = re.exec(src)) !== null) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}
const COMMENTS = commentRanges();
function inComment(pos) {
  return COMMENTS.some(([from, to]) => pos >= from && pos < to);
}

// Opening JSX tag that contains the `truncate` token at `at`. Quote-aware
// AND brace/paren-depth aware: a `>` inside an attribute expression (e.g.
// `onClick={() => ...}`) must not terminate the tag.
function openingTagAt(at) {
  const start = src.lastIndexOf('<', at);
  if (start < 0 || inComment(start)) return null;
  let quote = null;
  let brace = 0;
  let paren = 0;
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '>' && brace === 0 && paren === 0) {
      const tag = src.slice(start, i + 1);
      if (!/^<[A-Za-z][\w.-]*/.test(tag)) return null; // not a JSX opening tag
      return { tag, start, end: i };
    }
  }
  return null;
}

// Children region: from the end of the opening tag to the first matching
// close tag of the same name. Self-closing tags have no children.
function childrenRegion(tag, tagEnd) {
  if (/\/>\s*$/.test(tag)) return '';
  const name = (/^<([A-Za-z][\w.-]*)/.exec(tag) || [])[1];
  if (!name) return '';
  const closeRe = new RegExp(`</${name}\\s*>`, 'g');
  closeRe.lastIndex = tagEnd + 1;
  const m = closeRe.exec(src);
  return m ? src.slice(tagEnd + 1, m.index) : '';
}

// Split a JSX children region into top-level {expressions} and literal text.
// Brace matching instead of regex so nested braces survive.
function splitChildren(children) {
  const expressions = [];
  let text = '';
  let i = 0;
  while (i < children.length) {
    const ch = children[i];
    if (ch === '{') {
      let depth = 0;
      let j = i;
      while (j < children.length) {
        if (children[j] === '{') depth += 1;
        else if (children[j] === '}') {
          depth -= 1;
          if (depth === 0) break;
        }
        j += 1;
      }
      expressions.push(children.slice(i + 1, j));
      i = j + 1;
      continue;
    }
    text += ch;
    i += 1;
  }
  return { expressions, text };
}

// Extracted title value: the inner text of title="...", title='...' or
// title={...} (one level of nested braces, enough for template literals).
// Returns null when the tag has no title attribute at all.
function titleOf(tag) {
  const m = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\})/.exec(tag);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3] ?? '').trim();
}

// All truncate hits in the file, each with its opening tag, rendered
// children classification and title value.
function truncateSites() {
  const sites = [];
  const re = /\btruncate\b/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (inComment(m.index)) continue;
    const opened = openingTagAt(m.index);
    if (!opened) continue;
    const children = childrenRegion(opened.tag, opened.end).replace(
      /\{\s*\/\*[\s\S]*?\*\/\s*\}/g,
      '', // JSX block comments inside the children region
    );
    const { expressions, text } = splitChildren(children);
    const bareText = text.replace(/<[^>]*>/g, '').replace(/\s+/g, '');
    sites.push({
      line: lineAt(m.index),
      tag: opened.tag,
      expressions,
      bareText,
      title: titleOf(opened.tag),
    });
  }
  return sites;
}

// A site renders a user-visible name when it has any {expression} child or
// any literal text containing letters/digits. Icon-only or pure-punctuation
// children are decorative and exempt.
function rendersVisibleName(site) {
  return site.expressions.length > 0 || /[\p{L}\p{N}]/u.test(site.bareText);
}

const KEYWORDS = new Set(['true', 'false', 'null', 'undefined', 'typeof', 'void', '$']);
function identifiersOf(code) {
  const ids = code.match(/[A-Za-z_$][\w$]*/g) || [];
  return new Set(ids.filter((id) => !KEYWORDS.has(id)));
}

// ── P1-6 contract ────────────────────────────────────────────────────────

test('P1-6: every truncate element rendering a user-visible name carries a title', () => {
  const sites = truncateSites();
  assert.ok(
    sites.length >= 7,
    `expected at least the 7 known truncate sites in WorkspaceSidebar.tsx, found ${sites.length}`,
  );
  const missing = sites
    .filter((s) => rendersVisibleName(s) && s.title === null)
    .map((s) => `line ${s.line}: ${s.tag.replace(/\s+/g, ' ').slice(0, 90)}`);
  assert.deepStrictEqual(missing, [], 'truncate name elements without title (P1-6 regression)');
});

test('P1-6: title values are non-empty where present', () => {
  for (const s of truncateSites()) {
    if (s.title !== null) {
      assert.notStrictEqual(s.title, '', `line ${s.line}: title must not be empty`);
    }
  }
});

test('P1-6: title references the same name as the rendered children (no extra prose)', () => {
  for (const s of truncateSites()) {
    if (s.title === null) continue;
    const childIds = identifiersOf([...s.expressions, s.bareText].join(' '));
    const uncovered = [...identifiersOf(s.title)].filter((id) => !childIds.has(id));
    assert.deepStrictEqual(
      uncovered,
      [],
      `line ${s.line}: title references names the element does not render`,
    );
  }
});

// Pinned sites: [description, exact title source text, minimum occurrences].
// The title must be the same real name that is rendered — the pinned exact
// strings are what forbid decorative prose like title="任务标题".
// `title={task.title}` appears twice on purpose: the active list row and the
// archived-task row are two separate truncate sites.
const PINNED = [
  ['folder name (tree header)', 'title={folder.name}', 1],
  ['task title (active + archived rows)', 'title={task.title}', 2],
  ['group item (move-to-group menu)', 'title={g.name}', 1],
  ['account name (footer chip)', 'title={accountName}', 1],
  ['default project name (register dialog)', "title={`默认项目名：${baseName(projectDialog.path) || '—'}`}", 1],
  ['account menu label (MenuItem)', 'title={label}', 1],
];

test('P1-6: pinned sites keep the exact real-name title expressions', () => {
  for (const [site, expr, min] of PINNED) {
    const count = src.split(expr).length - 1;
    assert.ok(count >= min, `${site}: expected at least ${min}x ${expr}, found ${count}`);
  }
});

// ── classifier unit checks (documents the decorative exemption) ───────────

test('classifier: icon-only / pure-punctuation children are decorative', () => {
  assert.strictEqual(rendersVisibleName({ expressions: [], bareText: '' }), false);
  assert.strictEqual(rendersVisibleName({ expressions: [], bareText: '#' }), false);
  assert.strictEqual(rendersVisibleName({ expressions: [], bareText: '…' }), false);
});

test('classifier: expression or letter/digit text counts as user-visible name', () => {
  assert.strictEqual(rendersVisibleName({ expressions: ['task.title'], bareText: '' }), true);
  assert.strictEqual(rendersVisibleName({ expressions: [], bareText: '默认项目名：' }), true);
  assert.strictEqual(rendersVisibleName({ expressions: [], bareText: '3' }), true);
});
