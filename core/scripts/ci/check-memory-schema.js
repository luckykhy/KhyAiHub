#!/usr/bin/env node
'use strict';

// MEMORY-002 / MEMORY-003 / MEMORY-005 — assert the memory-record schema
// artifact is complete, that the repository's actual memory write seam is
// registered, and that the authoritative memory layer table is self-consistent.
//
// The schema constrains the WRITER CONTRACT (five fields a writer must supply),
// not the shape of records already on disk: .khy/memory/ holds Markdown prose, so
// this checker must not fail the whole repo for that. See the artifact's
// observed.recordShapeNote.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const repoRoot = process.env.RULEGUARD_REPO_ROOT || path.resolve(__dirname, '../../..');
const SCHEMA_REL = 'docs/10_规范/registry/MEMORY-RECORD-SCHEMA.json';
const DESIGN_REL = 'docs/10_规范/DESIGN-MEM/[DESIGN-MEM-006] 记忆与维护元数据生命周期规范.md';
const SEAM_REL = 'core/runtime/node/backend/src/memdir/memdir.js';

// MEMORY-005 layer-table vocabulary. Declared here, above the check calls:
// the checks run at require time and a const in their own body would still be
// in its temporal dead zone.
const MARKDOWN_MEMORY_ROOT = 'T1-domains/memory/memory';
const NON_LAYER_ROW_ID = 'N';
const LAYER_COLUMNS = ['layer', 'whatLivesHere', 'where', 'whoReads', 'whoWrites', 'retention', 'humanEditable'];
const FILE_EXT = /\.(md|json|db|html|ya?ml|txt)$/i;
// The `where` column carries ONLY data-home-relative paths separated by ';'
// (or the literal 无文件). Prose and code references live in the other six
// columns so the assertions below can tokenise without guessing at delimiters.
const PATH_TOKEN_SPLIT = /[\s,，;；]+/;

const strictWarnings = process.argv.includes('--strict-warnings');
const findings = [];
const add = (severity, id, relFile, line, message) =>
  findings.push({ severity, id, file: relFile, line, message });

const read = (rel) => {
  const abs = path.join(repoRoot, rel);
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
};

let schema = null;
const schemaText = read(SCHEMA_REL);
if (schemaText === null) {
  add('error', 'schema-missing', SCHEMA_REL, 0, '记忆记录 schema 真源工件缺失，MEMORY-002/003 无可断言对象。');
} else {
  try {
    schema = JSON.parse(schemaText);
  } catch (err) {
    add('error', 'schema-invalid-json', SCHEMA_REL, 0, `schema 工件不是合法 JSON：${err.message}`);
  }
}

if (schema) {
  checkSchemaIntegrity(schema);
  checkDesignatedEntries(schema);
}

checkSeamRegistration(schema);
checkMemoryLayers(schema);
checkSsotAlignment(schema);

// ── MEMORY-002: five fields, each with name / type / constraints / required ──
function checkSchemaIntegrity(s) {
  const keys = Array.isArray(s.fiveElements) ? s.fiveElements.map((e) => e.key) : [];
  const expected = ['subject', 'source', 'writtenAt', 'scope', 'cleanup'];

  for (const wanted of expected) {
    if (!keys.includes(wanted)) {
      add('error', 'field-missing', SCHEMA_REL, lineOfField(s, expected, wanted),
        `五要素缺「${wanted}」。DESIGN-MEM-006 §2 要求落盘必带五字段，缺一不得写。`);
    }
  }
  for (const key of keys) {
    if (!expected.includes(key)) {
      add('warn', 'field-undeclared', SCHEMA_REL, lineOfField(s, expected, key),
        `五要素多出未声明字段「${key}」——DESIGN-MEM-006 §2 只列了 ${expected.length} 个字段。`);
    }
  }

  if (Array.isArray(s.fiveElements)) {
    for (const el of s.fiveElements) {
      for (const attr of ['key', 'type', 'required', 'constraints']) {
        if (!(attr in el)) {
          add('error', 'field-attribute-missing', SCHEMA_REL, lineOfField(s, ['key'], el.key),
            `五要素「${el.key || '<未命名>'}」缺属性 ${attr}——字段名/类型/取值约束/必填性四项缺一不可。`);
        }
      }
      if (el.required !== true) {
        add('error', 'field-not-required', SCHEMA_REL, lineOfField(s, ['key'], el.key),
          `五要素「${el.key}」required 必须为 true（DESIGN-MEM-006 §2：缺一不得写）。`);
      }
      if (el.type !== 'string') {
        add('warn', 'field-type-unexpected', SCHEMA_REL, lineOfField(s, ['key'], el.key),
          `五要素「${el.key}」type 为 ${JSON.stringify(el.type)}；原文未声明类型，本台账统一形式化为 string。`);
      }
    }
  }

  // recordIntegrity 必须把「缺一不得写」固化为可断言开关
  if (!s.recordIntegrity || s.recordIntegrity.allFiveRequired !== true) {
    add('error', 'integrity-flag', SCHEMA_REL, 0,
      'recordIntegrity.allFiveRequired 必须为 true，否则「缺一不得写」不可断言。');
  }
  // 凭据策略：五要素不得承载凭据值
  const cp = s.credentialPolicy || {};
  if (!Array.isArray(cp.credentialTokens) || cp.credentialTokens.length === 0) {
    add('error', 'credential-policy-empty', SCHEMA_REL, 0,
      'credentialPolicy.credentialTokens 为空：DESIGN-MEM-006 §2 要求凭据只引用存放位置、不复制值。');
  }
  if (!Array.isArray(cp.appliesToFields) || cp.appliesToFields.length === 0) {
    add('error', 'credential-policy-unscoped', SCHEMA_REL, 0,
      'credentialPolicy.appliesToFields 为空：未说明凭据校验作用于哪些字段。');
  }
}

// ── MEMORY-003: designated entries must be registered, with carrier evidence ──
function checkDesignatedEntries(s) {
  const entries = Array.isArray(s.designatedEntries) ? s.designatedEntries : [];
  if (entries.length === 0) {
    add('error', 'no-designated-entry', SCHEMA_REL, 0,
      'designatedEntries 为空：MEMORY-003 要求「先在本表加行登记，再动码」，空表等于无入口。');
    return;
  }
  const seen = new Set();
  for (const e of entries) {
    for (const attr of ['id', 'storage', 'entry']) {
      if (!e[attr]) {
        add('error', 'entry-attribute-missing', SCHEMA_REL, 0,
          `指定入口缺属性 ${attr}（条目 ${e.id || '<未命名>'}）。`);
      }
    }
    if (seen.has(e.id)) add('error', 'entry-duplicate', SCHEMA_REL, 0, `指定入口 id 重复：${e.id}`);
    seen.add(e.id);

    // 已实现条目必须给出可核实的载体
    if (e.implemented === true) {
      if (!e.carrier && !e.entryKind) {
        add('warn', 'entry-no-carrier', SCHEMA_REL, 0,
          `指定入口「${e.id}」标记 implemented=true 但未给 carrier/entryKind，无法核实。`);
      }
      if (e.carrier && !path.isAbsolute(e.carrier) && !read(e.carrier)) {
        add('error', 'entry-carrier-missing', SCHEMA_REL, 0,
          `指定入口「${e.id}」的载体 ${e.carrier} 不存在。`);
      }
    }
    // 未实现条目必须诚实标注原因
    if (e.implemented === false && !e.notImplementedReason) {
      add('warn', 'entry-unimplemented-unexplained', SCHEMA_REL, 0,
        `指定入口「${e.id}」标记 implemented=false 但未说明原因（设计文档 §6 守卫计划仍待工具化）。`);
    }
  }
}

// ── The real write seam must be registered as a designated entry ──
function checkSeamRegistration(s) {
  if (!read(SEAM_REL)) {
    add('error', 'seam-missing', SEAM_REL, 0, '实测记忆写入单点 memdir.js 不存在，schema 工件的 observed 段已过时。');
    return;
  }
  const seam = s && s.observed && s.observed.canonicalWriteSeam;
  if (!seam || seam.file !== SEAM_REL) {
    add('warn', 'seam-not-recorded', SCHEMA_REL, 0,
      '实测写入单点 core/runtime/node/backend/src/memdir/memdir.js 未记入 observed.canonicalWriteSeam。');
    return;
  }
  const registered = Array.isArray(s.designatedEntries) &&
    s.designatedEntries.some((e) => e.carrier === SEAM_REL);
  if (!registered) {
    add('warn', 'seam-unregistered', SCHEMA_REL, 0,
      'memdir.js 是实测唯一的记忆写入 seam，但未登记为 designatedEntries 条目——' +
      'DESIGN-MEM-006 §3 要求「新增记忆持久化模块：先在本表加行登记，再动码」。');
  }
  // 已知绕过点必须如实登记，不得静默
  const bypass = s.observed.bypassWrites;
  if (Array.isArray(bypass)) {
    for (const b of bypass) {
      const text = read(b.file);
      if (text === null) {
        add('error', 'bypass-record-stale', SCHEMA_REL, 0, `登记的绕过点 ${b.file} 不存在。`);
        continue;
      }
      const lines = text.split('\n');
      const hits = (b.lines || []).filter((ln) =>
        /^\s*fs\.(writeFileSync|appendFileSync|unlinkSync)/.test(lines[ln - 1] || ''));
      if (b.lines.length && hits.length === 0) {
        add('error', 'bypass-lines-drifted', SCHEMA_REL, 0,
          `${b.file} 登记的裸写行号 [${b.lines.join(',')}] 已漂移，无一命中 fs.(write|append|unlink)Sync。`);
      } else {
        add('warn', 'seam-bypass-write', b.file, b.lines[0] || 0,
          `绕过 memdir._safeWriteFileSync 裸写：${b.what || '直接 fs.writeFileSync'}`);
      }
    }
  }
}

// ── MEMORY-005: the authoritative memory layer table ───────────────────────
// Four shape-agnostic assertions at ERROR level, plus WARN-only probes for
// existence and for the index reconciliation.
//
// Why the split: the data home has three deployment forms that were never
// measured (jest temp home, pip install, KHY_OS_ROOT relocation). Encoding
// THIS machine's layout as a hard failure would turn an untested form into a
// false CI red, so existence and the MEMORY.md-vs-recall-surface count stay at
// WARN. The four ERROR assertions only constrain the SHAPE of the declared
// table, which is identical in every form.
function checkMemoryLayers(s) {
  if (!s) return;
  const rows = Array.isArray(s.memoryLayers) ? s.memoryLayers : [];
  if (rows.length === 0) {
    add('error', 'layers-missing', SCHEMA_REL, 0,
      'memoryLayers 为空：唯一权威层级表（L0–L6 + N 非层禁地）不在工件中，人与守卫都无从断言「记忆住在哪、谁许改」。');
    return;
  }

  for (const row of rows) {
    for (const col of LAYER_COLUMNS) {
      if (!(col in row)) {
        add('error', 'layers-column-missing', SCHEMA_REL, 0,
          `层级「${row.layer || '<未命名>'}」缺列 ${col}——层级表七列缺一不可。`);
      }
    }
  }

  // The N row enumerates FORBIDDEN locations, so it must be allowed to name
  // .khy/memory/ in order to ban it. Every shape assertion below therefore
  // runs on the seven real layers only.
  const layerRows = rows.filter((r) => layerIdOf(r) !== NON_LAYER_ROW_ID);

  // (1) 前缀禁地：.khy/ 只存在于文档，真实数据家在 T1 树。
  for (const row of layerRows) {
    for (const token of pathTokensOf(row.where)) {
      if (token.split(/[/\\]/).filter(Boolean).includes('.khy')) {
        add('error', 'layers-forbidden-prefix', SCHEMA_REL, 0,
          `层级「${row.layer}」的 where 含 .khy/ 前缀（${token}）：仓根 .khy/ 实测不存在，` +
          `CLAUDE.md §二 B8 禁造 root-shadow-dir，真实家在 ${MARKDOWN_MEMORY_ROOT}。`);
      }
    }
  }

  // (2) 单根：指向 markdown 记忆的根只允许一个。只审视 where 里点名 .md 文件
  // 的行——L6 每项目层登记的是目录且已注明「已知断链」，不算第二个记忆根。
  let rootClaimed = false;
  for (const row of layerRows) {
    for (const token of pathTokensOf(row.where)) {
      if (!/\.md$/i.test(token)) continue;
      const root = concreteDirOf(token);
      if (!root) continue;
      if (root !== MARKDOWN_MEMORY_ROOT && !root.startsWith(`${MARKDOWN_MEMORY_ROOT}/`)) {
        add('error', 'layers-second-markdown-root', SCHEMA_REL, 0,
          `层级「${row.layer}」的 where（${token}）把 markdown 记忆指到第二个根 ${root}：` +
          `唯一权威根是 ${MARKDOWN_MEMORY_ROOT}（BP1 已删便携特判，读/写两侧同指一棵树）。`);
      } else {
        rootClaimed = true;
      }
    }
  }
  if (!rootClaimed) {
    add('error', 'layers-markdown-root-absent', SCHEMA_REL, 0,
      `没有任何一行的 where 指向 markdown 记忆根 ${MARKDOWN_MEMORY_ROOT}——层级表丢了唯一权威根。`);
  }

  // (3) 不重叠：同一个 where 不得被两行同时认领。
  const claimed = new Map();
  for (const row of rows) {
    const key = normalizeWhere(row.where);
    if (!key) continue;
    const first = claimed.get(key);
    if (first !== undefined) {
      add('error', 'layers-where-overlap', SCHEMA_REL, 0,
        `where「${row.where}」被「${first}」与「${row.layer}」两行同时认领——` +
        '同一物理位置两个主人，改谁的不算数无法判定。');
    } else {
      claimed.set(key, row.layer);
    }
  }

  // (4) carrier 登记：L1 行的 carrier 必须出现在 designatedEntries 里。
  const l1 = layerRows.find((r) => layerIdOf(r) === 'L1');
  const carrier = l1 && l1.carrier;
  if (!carrier) {
    add('error', 'layers-carrier-missing', SCHEMA_REL, 0,
      'L1 持久记忆层未声明 carrier——DESIGN-MEM-006 §3「新增记忆持久化模块：先在本表加行登记，再动码」无可核对象。');
  } else {
    const entries = Array.isArray(s.designatedEntries) ? s.designatedEntries : [];
    if (!entries.some((e) => e.carrier === carrier)) {
      add('error', 'layers-carrier-unregistered', SCHEMA_REL, 0,
        `L1 行的 carrier ${carrier} 未出现在 designatedEntries——写入单点未登记，等于没有指定入口。`);
    }
  }

  // 存在性断言与索引对拍降为 WARN：三种数据家形态未测，不能把本机形态导出成 CI error。
  const dataHome = probeDataHome();
  if (!dataHome) {
    add('warn', 'layers-datahome-unresolved', SCHEMA_REL, 0,
      '无法在无副作用的前提下解析数据家（未设 KHY_DATA_HOME / KHY_PROJECT_DATA_HOME，且仓根无 .portable 标记）' +
      '——层级表存在性断言与索引对拍本轮跳过。');
    return;
  }
  for (const row of layerRows) {
    for (const root of concreteRootsOf(row.where)) {
      if (!fs.existsSync(path.join(dataHome, root))) {
        add('warn', 'layers-where-missing', SCHEMA_REL, 0,
          `层级「${row.layer}」的 where（${row.where}）在数据家下实测不存在：${root}——` +
          'jest 临时数据家 / pip 形态 / KHY_OS_ROOT 外置三种形态下属预期，故记 WARN 不记 ERROR。');
      }
    }
  }
  checkIndexReconciliation(dataHome);
}

function layerIdOf(row) {
  return String((row && row.layer) || '').trim().split(/\s+/)[0];
}

function pathTokensOf(where) {
  if (typeof where !== 'string') return [];
  return where
    .split(PATH_TOKEN_SPLIT)
    .filter(Boolean)
    .filter((t) => t.includes('/') || t.includes('\\') || FILE_EXT.test(t));
}

// Longest leading run of concrete segments. A placeholder ({...}, <...>) or
// glob (*, ?) segment ends the run, and a trailing file segment is dropped, so
// 'T1-domains/memory/memory/{user,feedback}/*.md' probes the memory root.
function concreteDirOf(token) {
  const out = [];
  for (const seg of token.split('/').filter(Boolean)) {
    if (/[{}<>*?]/.test(seg)) break;
    out.push(seg);
  }
  while (out.length && FILE_EXT.test(out[out.length - 1])) out.pop();
  return out.join('/');
}

function concreteRootsOf(where) {
  const roots = [];
  for (const token of pathTokensOf(where)) {
    const root = concreteDirOf(token);
    if (root && !roots.includes(root)) roots.push(root);
  }
  return roots;
}

function normalizeWhere(where) {
  if (typeof where !== 'string') return '';
  return where.trim().replace(/\\/g, '/').replace(/\s+/g, ' ').replace(/\/+$/, '');
}

// Resolve the data home WITHOUT calling getDataHome(): that resolver mkdirs and
// may pin a drive by writing the location pointer, and a read-only gate has no
// business creating ~/.khy/.location.json or D:\.khy-project. Env override
// first, then the portable project data home; null means "cannot probe".
function probeDataHome() {
  const fromEnv = process.env.KHY_DATA_HOME || process.env.KHY_PROJECT_DATA_HOME;
  if (fromEnv) return path.resolve(fromEnv);
  if (fs.existsSync(path.join(repoRoot, '.portable'))) {
    return path.join(repoRoot, 'works', 'data', 'khy');
  }
  return null;
}

// MEMORY.md index entries vs the recall surface, WARN only. The file count
// mirrors memdir._collectMemoryFiles() (memory root + exactly one level of each
// canonical tier subdir, .archive/ and logs/ excluded) instead of requiring the
// runtime module, which would resolve the data home with side effects.
function checkIndexReconciliation(dataHome) {
  const root = path.join(dataHome, MARKDOWN_MEMORY_ROOT);
  const indexPath = path.join(root, 'MEMORY.md');
  if (!fs.existsSync(indexPath)) {
    add('warn', 'layers-index-missing', SCHEMA_REL, 0,
      `L0 索引 ${MARKDOWN_MEMORY_ROOT}/MEMORY.md 实测不存在——模型每轮看到的 memory 段会退化成「currently empty」。`);
    return;
  }
  const text = fs.readFileSync(indexPath, 'utf8');
  const indexed = text.split(/\r?\n/)
    .filter((l) => /^\s*-\s*\[[^\]]+\]\([^)]+\)/.test(l)).length;
  const onDisk = collectMemoryFilesForProbe(root).length;
  if (indexed !== onDisk) {
    add('warn', 'layers-index-mismatch', SCHEMA_REL, 0,
      `MEMORY.md 索引 ${indexed} 条 != 磁盘可召回 ${onDisk} 条——` +
      '索引列了读不回来的条目（如已在 .archive/ 的旧记忆），人对不上账。');
  }
}

function collectMemoryFilesForProbe(root) {
  const out = [];
  const scan = (dir, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.md') || entry.name === 'MEMORY.md') continue;
      out.push(prefix ? `${prefix}/${entry.name}` : entry.name);
    }
  };
  scan(root, '');
  for (const sub of ['user', 'feedback', 'project', 'reference']) {
    scan(path.join(root, sub), sub);
  }
  return out;
}

// ── The five field names must still appear in the design doc ──
function checkSsotAlignment(s) {
  const doc = read(DESIGN_REL);
  if (doc === null) {
    add('error', 'ssot-missing', DESIGN_REL, 0, '语义真源文档不存在，schema 失去对照基准。');
    return;
  }
  const yamlBlock = doc.match(/```yaml([\s\S]*?)```/) || ['', ''];
  for (const key of ['subject', 'source', 'writtenAt', 'scope', 'cleanup']) {
    if (!new RegExp(`^${key}\\s*:`, 'm').test(yamlBlock[1])) {
      add('error', 'ssot-field-drifted', DESIGN_REL, 0,
        `五要素「${key}」已不在 DESIGN-MEM-006 §2 的 yaml 块中——文档与 schema 分叉。`);
    }
  }
  // git 可用性自检：本脚本不依赖 git，但留一条可追溯的登记日
  try {
    execSync('git rev-parse --is-inside-work-tree', { cwd: repoRoot, stdio: 'pipe' });
  } catch (_) {
    add('warn', 'not-a-git-repo', SCHEMA_REL, 0, '当前不在 git 工作树内，登记日的可追溯性无法核实。');
  }
}

function lineOfField(s, group, key) {
  const arr = s.fiveElements || [];
  const idx = arr.findIndex((e) => e.key === key);
  if (idx >= 0) {
    const blob = JSON.stringify(arr.slice(0, idx + 1));
    return Math.max(1, blob.split('\n').length);
  }
  return 1;
}

// ── output ─────────────────────────────────────────────────────────────
findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
const errors = findings.filter((f) => f.severity === 'error');
const warns = findings.filter((f) => f.severity === 'warn');

console.log('check-memory-schema: MEMORY-002/003/005 记忆记录 schema、指定入口与层级表');
console.log(`真源工件: ${SCHEMA_REL}`);
console.log(`语义真源: ${DESIGN_REL}`);

for (const f of findings) {
  const tag = f.severity === 'error' ? 'ERROR' : 'WARN ';
  console.log(`[${tag}] ${f.id} ${f.file}:${f.line}`);
  console.log(`  ${f.message}`);
}

console.log(`\nSummary: ${errors.length} error(s), ${warns.length} warning(s).`);
process.exitCode = errors.length || (strictWarnings && warns.length) ? 1 : 0;
