'use strict';

/**
 * cardRegistry.js — 「实体卡片 + 渐进式披露」输出系统的注册表加载 / 校验 / 查询。
 *
 * 谁要：TUI 渲染层（`src/cli/tui/**`）反向 require 本文件取词汇与模板指针；
 * 本文件**不 require 任何 `cli/tui/**`**——语义层叶子落 `src/cli/` 根（D1），
 * 避免 `cli/handlers/**` 反向依赖 `cli/tui/**` 的分层倒置（先例
 * `src/cli/modelChoiceGrouping.js`）。
 *
 * 数据真源：仓库根 `docs/10_规范/registry/CARD-REGISTRY.json`。按 **path 读 JSON、
 * 不 require**（先例 `src/services/entrypoints/registry.js:34`：读一个已登记的真源
 * 数据文件，不构成跨层 import 源码）。
 *
 * 契约（照 toolExecutionGroups.js 的同款纪律，机器可检）：
 *   - 准叶子：IO 只有两处，都是**按 path 读**——① `loadCardRegistry` 读一次注册表 JSON；
 *     ② `checkCardRegistryLockstep` 在 `checkFiles` 为真时读 producer 指向的源文件
 *     （判「点名的函数还在不在」）。除此之外不碰文件系统 / 网络 / 子进程 / 标准流 /
 *     时钟 / 随机数。因此本文件**不在文件头自声明纯叶子**
 *     （`core/scripts/lib/leafContractGuard.js` 的 leaf-io 规则会因这两次据实申报的读文件
 *     而报错）；这些读取是注册表模式的一部分，不是越改越不纯。
 *   - 确定性：同一份 JSON + 同一份 sources ⇒ 同一份结论。不读时钟（`now` 由调用方
 *     注入），不缓存可变状态。
 *   - 绝不抛：任何失败都返回 null 或明确的降级值（查询不到 ⇒ null；取不到字形 ⇒ ''）。
 *     显示层永不因注册表坏掉而崩。
 *
 * fail-soft 语义（**禁止写反**）：加载失败（缺失 / 损坏 / 校验不过）⇒ `loadCardRegistry`
 * 返回 null，消费方**根本不查本表**，tool/reasoning/note/task 的渲染路径逐字节回到
 * 今日行为。注册表只对今日零渲染的 kind（skill/mcp/error）增加渲染。
 * **不得**把降级实现成「退回 defaults 简化子集」——那会让注册表损坏时静默渲染出
 * 第二形态的卡片，比不渲染更糟。
 *
 * 锁步的如实边界：机器判据只管字形集 / kind 集 / 次序 / 别名闭合 / producer 路径
 * 存在性；模板**内容**靠 `producer` 字段点名既有函数 + 守卫断言该路径与符号存在来绑，
 * **不做字符串比对**。代价见 `checkCardRegistryLockstep` 的 JSDoc。
 */

const fs = require('fs');
const path = require('path');

// 相对 <appRoot> 的真源路径。
const REGISTRY_REL = path.join('docs', '10_规范', 'registry', 'CARD-REGISTRY.json');

// 本文件位于 <appRoot>/terminal/src/cli/ ⇒ 上五级即 <appRoot>。
const DEFAULT_APP_ROOT = path.resolve(__dirname, '../../..');

// ── 封闭集合：lockstep 判据的锚点 ───────────────────────────────────────────
// 这三个集合是「注册表必须长成什么样」的期望值。改它们必须同步
// docs/10_规范/registry/CARD-REGISTRY.json 与 core/scripts/ci/check-card-registry.js，
// 否则同目录 cardRegistry.test.js 的红——这是 satisfies Record<Type, true> 的
// JS 等价物。

/** kind 冻结 7 种，次序即渲染序。 */
const EXPECTED_KINDS = Object.freeze([
  'tool', 'skill', 'mcp', 'error', 'reasoning', 'note', 'task',
]);

/** 允许出现的字形全集（RULES 列的 12 个 + 3 个 carve-out）。 */
const ALLOWED_GLYPHS = Object.freeze([
  '✓', '✗', '⚠', 'ℹ', '▸', '▾', '→', '⋯',
  '⠋', '⠙', '⠹', '⠸',
  '◆', '•', '💭',
]);

/** lifecycle 六态（期望值；真源在 toolExecutionGroups.js 的 TOOL_RUN_STATUS）。 */
const EXPECTED_LIFECYCLE = Object.freeze([
  'inputStreaming', 'pendingApproval', 'running', 'success', 'error', 'cancelled',
]);

/** severity 三档（期望值；真源在 toolOutcomeSeverity.js 的 SEVERITY）。 */
const EXPECTED_SEVERITY = Object.freeze(['ok', 'notice', 'error']);

/**
 * kindAliases 的哨兵值：`approval → self` 表示「保留原 kind 不变，只加
 * lifecycle:'pendingApproval' 与加性字段 approval」。绝不为 approval 单立 kind。
 */
const ALIAS_SELF = 'self';

/** meta.failSoft 里出现即视为「写成了假回退」的禁用词。 */
const FAILSOFT_FORBIDDEN_RE = /defaults|简化子集/;

// ── 内部小工具（全部纯函数、绝不抛）────────────────────────────────────────

function _obj(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

function _str(raw) {
  return raw == null ? '' : String(raw);
}

function _strList(raw) {
  return Array.isArray(raw) ? raw.map(_str) : [];
}

/** 按 'a.b.c' 取深路径；任一段缺失返回 undefined。 */
function _dig(obj, dotted) {
  let cur = obj;
  for (const seg of _str(dotted).split('.')) {
    const o = _obj(cur);
    if (!o || !(seg in o)) return undefined;
    cur = o[seg];
  }
  return cur;
}

function _nonEmpty(raw) {
  if (raw == null) return false;
  if (typeof raw === 'string') return raw.trim().length > 0;
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === 'object') return Object.keys(raw).length > 0;
  return true;
}

function _finding(findings, severity, id, at, message) {
  try {
    findings.push({ severity, id, path: _str(at), message: _str(message) });
  } catch {
    /* 绝不抛：连收集 finding 都不许炸 */
  }
}

// ── 1. 加载 ────────────────────────────────────────────────────────────────

/**
 * 解析 appRoot：调用方可显式给（测试用），否则按本文件位置推仓库根。
 * @param {string} [raw]
 * @returns {string}
 */
function resolveAppRoot(raw) {
  try {
    const s = _str(raw).trim();
    return s ? path.resolve(s) : DEFAULT_APP_ROOT;
  } catch {
    return DEFAULT_APP_ROOT;
  }
}

/** 分发副本的相对位置：与本文件同目录（`src/cli/`）。
 *  `core/runtime/node/backend/package.json` 的 `files` 已含 `src/`，故这份副本随 npm 包走；
 *  pip 侧的 bundle 通道不在本批范围（见 check-card-registry 的 finding）。 */
const DIST_REL = 'card-registry.json';

/**
 * 注册表的候选位置，按优先级。
 *
 * 为什么有两个：SSOT 在 `<appRoot>/docs/10_规范/registry/`（与 BUILD-OUTPUTS.json、
 * core/entries/entries.json 同一惯例，见 services/entrypoints/registry.js:34,49），
 * 但 `docs/` **不在** npm 包的 `files` 里（也不在 pip wheel 的 staging 里）——
 * 所以安装形态下 SSOT 根本不在盘上，`loadCardRegistry` 恒返回 null，
 * 「接进真实渲染路径」只在源码检出里成立。
 *
 * 解法照 `ATOMIC-CAPABILITIES.json` 的生成物先例：SSOT 留在 docs/，
 * 由 `core/scripts/ci/gen-card-registry-dist.js` 生成一份**逐字节副本**到 `src/cli/`，
 * 随 `src/` 一起进 npm 包；守卫 `check-card-registry.js` 比对两者字节，
 * 漂移即报 `card-registry-dist-stale`。SSOT 仍是唯一真源，副本是生成物。
 *
 * 顺序：**SSOT 优先**。源码检出里两份可能同时在（开发者跑过生成器），
 * 此时必须让 SSOT 赢，否则改 SSOT 不生效、要重跑生成器才能看到效果。
 * 安装形态下只有副本在，自然落到它。
 *
 * ⚠ 显式传 appRoot 时**只返回 SSOT 一个候选**。语义是「调用方指明了仓库/安装根，
 * 就别再去别处找」——否则源码检出里「注册表缺失」永远造不出来（副本恒定在），
 * fail-soft 路径（策略为 null ⇒ 不传参 ⇒ 逐字节今日行为）变得不可达也不可测。
 * 生产调用方（transcriptLines / Transcript）都不传 appRoot，故两份都看；
 * 测试传显式 appRoot，故只认 SSOT——这条规则是可测性的前提，不是权宜。
 *
 * @param {string} [appRoot]
 * @returns {Array<{kind:'ssot'|'dist', abs:string, rel:string}>}
 */
function cardRegistryCandidates(appRoot) {
  const out = [];
  const explicit = typeof appRoot === 'string' && appRoot.trim() !== '';
  try {
    out.push({ kind: 'ssot', abs: cardRegistryPath(appRoot), rel: REGISTRY_REL });
  } catch { /* 不算路径不该让调用方看到异常 */ }
  if (explicit) return out; // 调用方指明了根 ⇒ 只认 SSOT
  try {
    out.push({ kind: 'dist', abs: path.join(__dirname, DIST_REL), rel: DIST_REL });
  } catch { /* 同上 */ }
  return out;
}

/**
 * 注册表绝对路径（只算路径，不读盘）。
 * @param {string} [appRoot]
 * @returns {string}
 */
function cardRegistryPath(appRoot) {
  return path.join(resolveAppRoot(appRoot), REGISTRY_REL);
}

/**
 * 读 + 解析 + 校验注册表。任何一步失败都返回 **null**（绝不抛）。
 *
 * 候选位置见 `cardRegistryCandidates`：SSOT 优先，分发副本兜底。
 * 加载结果带 `__source`（'ssot' | 'dist'）供诊断与测试断言「安装形态也读得到」——
 * 该键**不是**注册表内容的一部分，`validateCardRegistry` 不认它、消费方不读它。
 *
 * @param {{appRoot?:string, now?:any}} [opts]
 * @param {string} [opts.appRoot] 仓库/安装根；缺省按本文件位置推断
 * @param {any} [opts.now] 调用方注入的时间戳。本叶子**不读时钟**（保确定性），
 *   该参数只作加载信封用；v1 不落缓存，故当前不被使用——保留它是为了让调用方
 *   有一个确定的时间来源，而不是让叶子各自去读 Date.now()。
 * @returns {object|null} 校验通过的注册表对象；失败为 null
 */
function loadCardRegistry(opts = {}) {
  try {
    const o = _obj(opts) || {};
    const candidates = cardRegistryCandidates(o.appRoot);
    for (const c of candidates) {
      let text;
      try {
        text = fs.readFileSync(c.abs, 'utf8');
      } catch {
        continue; // 这个位置没有，试下一个
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue; // 损坏：不抛，试下一个（也可能是唯一一个 ⇒ 最终 null）
      }
      const res = validateCardRegistry(parsed);
      if (!res.ok) continue; // 校验不过 ⇒ 不当它是注册表
      // 只标记来源，不改内容形状之外的任何东西；消费方不读这个键。
      try {
        Object.defineProperty(parsed, '__source', {
          value: c.kind, enumerable: false, configurable: true,
        });
      } catch { /* 冻结对象也不该让加载失败 */ }
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

// ── 2. 校验 ────────────────────────────────────────────────────────────────

/** 必填键（点分路径）。缺任一即 error。 */
const REQUIRED_PATHS = Object.freeze([
  'meta.id',
  'meta.title',
  'meta.version',
  'meta.schemaVersion',
  'meta.updated',
  'meta.ssot',
  'meta.loadMode',
  'meta.failSoft',
  'vocabulary.kinds',
  'vocabulary.kindAliases',
  'vocabulary.lifecycle',
  'vocabulary.statusAliases',
  'vocabulary.severity',
  'vocabulary.glyphs',
  'summaryTemplates',
  'merge',
  'interactions',
  'degrade.nonTty',
  'degrade.noColor',
  'degrade.narrow',
]);

/**
 * 校验注册表对象的**形状**（不是内容锁步——锁步在 checkCardRegistryLockstep）。
 * 绝不抛；任何输入异常都变成 findings。
 *
 * @param {any} obj
 * @returns {{ok:boolean, findings:Array<{severity:string,id:string,path:string,message:string}>}}
 */
function validateCardRegistry(obj) {
  const findings = [];
  try {
    const root = _obj(obj);
    if (!root) {
      _finding(findings, 'error', 'card-not-object', '$', '注册表必须是一个 JSON 对象。');
      return { ok: false, findings };
    }

    // 2a. 必填键
    for (const dotted of REQUIRED_PATHS) {
      const v = _dig(root, dotted);
      if (!_nonEmpty(v)) {
        _finding(findings, 'error', 'card-missing-key', dotted, `必填键缺失或为空：${dotted}`);
      }
    }

    // 2b. meta.schemaVersion 必须是正整数
    const sv = _dig(root, 'meta.schemaVersion');
    if (sv != null && (!Number.isInteger(sv) || sv < 1)) {
      _finding(findings, 'error', 'card-bad-schema-version', 'meta.schemaVersion',
        `meta.schemaVersion 必须是正整数，实测 ${JSON.stringify(sv)}。`);
    }

    // 2c. meta.failSoft 不得写成「退回 defaults 简化子集」
    const failSoft = _str(_dig(root, 'meta.failSoft'));
    if (failSoft && FAILSOFT_FORBIDDEN_RE.test(failSoft)) {
      _finding(findings, 'error', 'card-failsoft-forbidden-shape', 'meta.failSoft',
        'meta.failSoft 写成了「退回 defaults 简化子集」形态。正确语义是：加载失败 ⇒ '
        + '消费方根本不查本表，渲染路径逐字节回到今日行为。');
    }

    // 2d. vocabulary.kinds
    const kinds = _strList(_dig(root, 'vocabulary.kinds'));
    if (kinds.length) {
      const dup = kinds.filter((k, i) => kinds.indexOf(k) !== i);
      if (dup.length) {
        _finding(findings, 'error', 'card-kind-dup', 'vocabulary.kinds',
          `kind 重复：${[...new Set(dup)].join('、')}`);
      }
    }

    // 2e. kindAliases 闭合（值必须在 kinds 里，或是 'self' 哨兵）
    const aliases = _obj(_dig(root, 'vocabulary.kindAliases'));
    if (aliases && kinds.length) {
      const kindSet = new Set(kinds);
      for (const [k, v] of Object.entries(aliases)) {
        if (kindSet.has(k)) {
          _finding(findings, 'error', 'card-alias-shadows-kind', `vocabulary.kindAliases.${k}`,
            `别名键 ${k} 与 canonical kind 同名：别名会遮蔽正名，归一化结果不可判。`);
        }
        if (v !== ALIAS_SELF && !kindSet.has(_str(v))) {
          _finding(findings, 'error', 'card-alias-open', `vocabulary.kindAliases.${k}`,
            `别名 ${k} → ${_str(v)} 不在 kinds 里（唯一合法例外是哨兵 '${ALIAS_SELF}'）。`);
        }
      }
    }

    // 2f. statusAliases 闭合（值必须在 lifecycle 里）
    const lifecycle = _strList(_dig(root, 'vocabulary.lifecycle'));
    const statusAliases = _obj(_dig(root, 'vocabulary.statusAliases'));
    if (statusAliases && lifecycle.length) {
      const lcSet = new Set(lifecycle);
      for (const [k, v] of Object.entries(statusAliases)) {
        if (!lcSet.has(_str(v))) {
          _finding(findings, 'error', 'card-status-alias-open', `vocabulary.statusAliases.${k}`,
            `状态别名 ${k} → ${_str(v)} 不在 lifecycle 里。`);
        }
      }
    }

    // 2g. severity
    const severity = _strList(_dig(root, 'vocabulary.severity'));
    if (severity.length) {
      const dup = severity.filter((s, i) => severity.indexOf(s) !== i);
      if (dup.length) {
        _finding(findings, 'error', 'card-severity-dup', 'vocabulary.severity',
          `severity 重复：${[...new Set(dup)].join('、')}`);
      }
    }

    // 2h. glyphs：每项必须带 char + source（出处）
    const glyphs = _obj(_dig(root, 'vocabulary.glyphs'));
    if (glyphs) {
      for (const [name, entry] of Object.entries(glyphs)) {
        const e = _obj(entry);
        if (!e) {
          _finding(findings, 'error', 'card-glyph-shape', `vocabulary.glyphs.${name}`,
            `字形 ${name} 必须是对象（至少含 char 与 source）。`);
          continue;
        }
        if (!_nonEmpty(e.char)) {
          _finding(findings, 'error', 'card-glyph-no-char', `vocabulary.glyphs.${name}`,
            `字形 ${name} 缺 char。`);
        }
        if (!_nonEmpty(e.source) || !/^[^:]+:\d+$/.test(_str(e.source))) {
          _finding(findings, 'error', 'card-glyph-no-source', `vocabulary.glyphs.${name}`,
            `字形 ${name} 的 source 必须是「文件:行」，实测 ${JSON.stringify(e.source)}。`);
        }
      }
    }

    // 2i. glyphMatrix（可选）：键 `<lifecycle>|<severity>`，值必须是已登记的字形名
    const matrix = _obj(_dig(root, 'glyphMatrix'));
    if (matrix) {
      const lcSet = new Set(lifecycle);
      const sevSet = new Set(severity);
      const glyphNames = glyphs ? new Set(Object.keys(glyphs)) : new Set();
      for (const [key, val] of Object.entries(matrix)) {
        if (key.startsWith('$')) continue; // `$note` 之类的说明键
        const parts = _str(key).split('|');
        if (parts.length !== 2) {
          _finding(findings, 'error', 'card-matrix-key', `glyphMatrix.${key}`,
            `glyphMatrix 键必须是 <lifecycle>|<severity>，实测 ${key}。`);
          continue;
        }
        const [lc, sev] = parts;
        if (lc !== '*' && !lcSet.has(lc)) {
          _finding(findings, 'error', 'card-matrix-lifecycle', `glyphMatrix.${key}`,
            `glyphMatrix 的 lifecycle 位 ${lc} 不在 vocabulary.lifecycle 里。`);
        }
        if (sev !== '*' && !sevSet.has(sev)) {
          _finding(findings, 'error', 'card-matrix-severity', `glyphMatrix.${key}`,
            `glyphMatrix 的 severity 位 ${sev} 不在 vocabulary.severity 里。`);
        }
        if (!glyphNames.has(_str(val))) {
          _finding(findings, 'error', 'card-matrix-glyph', `glyphMatrix.${key}`,
            `glyphMatrix 指向的字形 ${_str(val)} 未在 vocabulary.glyphs 登记。`);
        }
      }
    }

    // 2j. summaryTemplates：kind 必须已知；producer 为 null 或「路径[#符号]」
    const templates = _dig(root, 'summaryTemplates');
    if (Array.isArray(templates)) {
      const kindSet = new Set(kinds);
      templates.forEach((t, i) => {
        const at = `summaryTemplates[${i}]`;
        const e = _obj(t);
        if (!e) {
          _finding(findings, 'error', 'card-template-shape', at, '模板条目必须是对象。');
          return;
        }
        if (!kindSet.has(_str(e.kind))) {
          _finding(findings, 'error', 'card-template-kind', `${at}.kind`,
            `模板 kind ${_str(e.kind)} 不在 vocabulary.kinds 里。`);
        }
        if (e.producer != null) {
          const p = _str(e.producer);
          if (!/^[^#\s]+(#[^#\s]+)?$/.test(p)) {
            _finding(findings, 'error', 'card-template-producer-shape', `${at}.producer`,
              `producer 必须是「路径」或「路径#符号」，实测 ${JSON.stringify(p)}。`);
          }
        } else if (!_nonEmpty(e.producerStatus)) {
          _finding(findings, 'error', 'card-template-producer-null', `${at}.producer`,
            'producer 为 null 时必须带 producerStatus 说明为何无生产者（据实登记，不指假函数）。');
        }
      });
    }
  } catch (err) {
    _finding(findings, 'error', 'card-validate-threw', '$', `校验器自身异常：${_str(err && err.message)}`);
  }

  const ok = !findings.some((f) => f.severity === 'error');
  return { ok, findings };
}

// ── 3. 查询 ────────────────────────────────────────────────────────────────

/**
 * 取词汇表。注册表不可用时返回 **null**（消费方据此根本不查本表）。
 * @param {object|null} reg
 * @returns {{kinds:string[],kindAliases:object,lifecycle:string[],statusAliases:object,severity:string[]}|null}
 */
function getKindVocab(reg) {
  try {
    const root = _obj(reg);
    if (!root) return null;
    const v = _obj(root.vocabulary);
    if (!v) return null;
    return {
      kinds: _strList(v.kinds),
      kindAliases: _obj(v.kindAliases) || {},
      lifecycle: _strList(v.lifecycle),
      statusAliases: _obj(v.statusAliases) || {},
      severity: _strList(v.severity),
    };
  } catch {
    return null;
  }
}

/**
 * kind 归一：notice/gateway → note；approval → 原样（哨兵 self）。
 * @param {object|null} reg
 * @param {string} kind
 * @returns {string} 归一后的 kind；未知 kind 原样返回（调用方自行决定）
 */
function normalizeKind(reg, kind) {
  try {
    const vocab = getKindVocab(reg);
    const k = _str(kind);
    if (!vocab || !k) return k;
    const hit = vocab.kindAliases[k];
    if (hit == null || hit === ALIAS_SELF) return k;
    return _str(hit);
  } catch {
    return _str(kind);
  }
}

/**
 * lifecycle 归一：经 statusAliases 把别称（failed/succeeded/paused…）映到六态。
 * @param {object|null} reg
 * @param {string} status
 * @returns {string}
 */
function normalizeLifecycle(reg, status) {
  try {
    const vocab = getKindVocab(reg);
    const s = _str(status);
    if (!vocab || !s) return s;
    const hit = vocab.statusAliases[s];
    return hit == null ? s : _str(hit);
  } catch {
    return _str(status);
  }
}

/**
 * (lifecycle, severity) → 字形。取不到组合返回 **''**（无字形），绝不猜。
 *
 * 查表序：精确 `lc|sev` → `lc|*` → `*|sev`。
 * @param {object|null} reg
 * @param {{lifecycle?:string, severity?:string}} [state]
 * @returns {string}
 */
function getGlyph(reg, state = {}) {
  try {
    const root = _obj(reg);
    if (!root) return '';
    const matrix = _obj(root.glyphMatrix);
    const glyphs = _obj(root.vocabulary && root.vocabulary.glyphs);
    if (!matrix || !glyphs) return '';
    const st = _obj(state) || {};
    const lc = normalizeLifecycle(root, st.lifecycle);
    const sev = _str(st.severity);
    const keys = [];
    if (lc && sev) keys.push(`${lc}|${sev}`);
    if (lc) keys.push(`${lc}|*`);
    if (sev) keys.push(`*|${sev}`);
    for (const key of keys) {
      const name = matrix[key];
      if (name == null) continue;
      const entry = _obj(glyphs[_str(name)]);
      if (entry && _nonEmpty(entry.char)) return _str(entry.char);
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * 取摘要模板。匹配序：kind + toolType 精确 → kind 且无 toolType 的通目 → null。
 * @param {object|null} reg
 * @param {{kind?:string, toolType?:string}} [want]
 * @returns {object|null}
 */
function getTemplate(reg, want = {}) {
  try {
    const root = _obj(reg);
    if (!root) return null;
    const list = root.summaryTemplates;
    if (!Array.isArray(list) || !list.length) return null;
    const w = _obj(want) || {};
    const kind = normalizeKind(root, w.kind);
    const toolType = _str(w.toolType);
    let fallback = null;
    for (const raw of list) {
      const e = _obj(raw);
      if (!e) continue;
      if (normalizeKind(root, e.kind) !== kind) continue;
      const eType = _str(e.toolType);
      if (toolType && eType === toolType) return e; // 精确
      if (!eType && !fallback) fallback = e; // 通目
    }
    return fallback;
  } catch {
    return null;
  }
}

/**
 * 从注册表渲染提示词片段（机读头 + 词汇 + 生产者指针）。
 * 注册表不可用时返回 **''**（调用方不注入任何片段）。
 *
 * 首行是机读头：`<!-- card-registry schemaVersion=N -->`。
 * @param {object|null} reg
 * @returns {string}
 */
function buildCardPromptFragment(reg) {
  try {
    const root = _obj(reg);
    if (!root) return '';
    const meta = _obj(root.meta) || {};
    const v = _obj(root.vocabulary) || {};
    // 没有 meta 也没有 kinds ⇒ 这不是一份注册表（调用方传了空对象之类）。
    // 返回 '' 而不是一份空骨架片段：宁可不注入，不注入一段没有信息的提示词。
    if (!_nonEmpty(meta.id) && !_strList(v.kinds).length) return '';
    const sv = Number.isInteger(meta.schemaVersion) ? meta.schemaVersion : 0;
    const lines = [];
    lines.push(`<!-- card-registry schemaVersion=${sv} -->`);
    lines.push(`# 卡片注册表（id=${_str(meta.id)} version=${_str(meta.version)}）`);
    lines.push('');
    lines.push(`渲染序（kind，次序即渲染序）：${_strList(v.kinds).join(' > ')}`);
    const aliases = _obj(v.kindAliases) || {};
    const aliasPairs = Object.entries(aliases)
      .map(([k, val]) => `${k}→${_str(val)}`)
      .join('，');
    if (aliasPairs) lines.push(`kind 归一：${aliasPairs}`);
    lines.push(`lifecycle（六态）：${_strList(v.lifecycle).join(' / ')}`);
    lines.push(`severity（三档）：${_strList(v.severity).join(' / ')}`);
    lines.push('字形按状态/焦点出现，不得常驻（禁每行都有 ▸）。');
    lines.push('');
    lines.push('## 摘要模板（内容由生产者给出，本表不复制其文案）');
    const templates = Array.isArray(root.summaryTemplates) ? root.summaryTemplates : [];
    for (const raw of templates) {
      const e = _obj(raw);
      if (!e) continue;
      const label = _str(e.toolType) ? `${_str(e.kind)}/${_str(e.toolType)}` : _str(e.kind);
      const producer = e.producer == null ? `（无既有生产者：${_str(e.producerStatus)}）` : _str(e.producer);
      lines.push(`- ${label}：${producer} —— ${_str(e.line)}`);
    }
    lines.push('');
    lines.push('## 降级');
    const degrade = _obj(root.degrade) || {};
    for (const key of ['nonTty', 'noColor', 'narrow', 'osc8']) {
      const val = _str(degrade[key]);
      if (val) lines.push(`- ${key}：${val}`);
    }
    lines.push('');
    lines.push('注：本片段只作词汇与指针；摘要文案一律由 producer 点名的既有函数给出。');
    return `${lines.join('\n')}\n`;
  } catch {
    return '';
  }
}

// ── 4. 锁步 ────────────────────────────────────────────────────────────────

/**
 * 注册表与代码真源之间的**机器判据**（收窄后的锁步）。
 *
 * 管什么：
 *   - kind 集与**次序**（次序即渲染序，错了就是显示顺序变了）；
 *   - 字形集 ⊆ 允许全集，且每项带 source；
 *   - 别名闭合（kindAliases / statusAliases 的值都落在各自封闭集内）；
 *   - lifecycle / severity 与期望集一致（期望集由调用方从代码真源实测后经
 *     `sources` 注入——叶子自己不读那些文件，保准叶子只有一次 IO）；
 *   - producer 路径存在性（磁盘上真有这个文件）+ `#符号` 在该文件里出现。
 *
 * **明确不做**：模板内容的字符串比对。代价（如实记账，不许宣称全锁步）：
 *   生产者改了文案、或把 `describeToolLine` 的实现整体换掉，本判据**看不见**——
 *   它只保证「表里点名的函数还在、还没被改名」。文案回归由各生产者自己的
 *   同目录测试（toolDisplayLine.test.js 等）与人工评审守。把文案也纳入字符串
 *   比对会让注册表在每次措辞微调时假红，最后被人用 `--force` 常态化绕过，
 *   比不锁更糟。
 *
 * @param {object|null} reg
 * @param {{appRoot?:string, expectedKinds?:string[], allowedGlyphs?:string[],
 *          expectedLifecycle?:string[], expectedSeverity?:string[],
 *          checkProducerFiles?:boolean}} [sources]
 * @returns {{ok:boolean, findings:Array<{severity:string,id:string,path:string,message:string}>}}
 */
function checkCardRegistryLockstep(reg, sources = {}) {
  const findings = [];
  try {
    const root = _obj(reg);
    if (!root) {
      _finding(findings, 'error', 'lockstep-no-registry', '$', '没有可校验的注册表对象。');
      return { ok: false, findings };
    }
    const src = _obj(sources) || {};
    const appRoot = resolveAppRoot(src.appRoot);
    const expectedKinds = _strList(src.expectedKinds).length ? _strList(src.expectedKinds) : [...EXPECTED_KINDS];
    const allowedGlyphs = _strList(src.allowedGlyphs).length ? _strList(src.allowedGlyphs) : [...ALLOWED_GLYPHS];
    const expectedLifecycle = _strList(src.expectedLifecycle).length ? _strList(src.expectedLifecycle) : [...EXPECTED_LIFECYCLE];
    const expectedSeverity = _strList(src.expectedSeverity).length ? _strList(src.expectedSeverity) : [...EXPECTED_SEVERITY];
    const checkFiles = src.checkProducerFiles !== false;

    const vocab = getKindVocab(root) || {
      kinds: [], kindAliases: {}, lifecycle: [], statusAliases: {}, severity: [],
    };

    // 4a. kind 集
    const gotSet = new Set(vocab.kinds);
    const wantSet = new Set(expectedKinds);
    const missing = expectedKinds.filter((k) => !gotSet.has(k));
    const extra = vocab.kinds.filter((k) => !wantSet.has(k));
    if (missing.length) {
      _finding(findings, 'error', 'lockstep-kind-missing', 'vocabulary.kinds',
        `注册表缺 kind：${missing.join('、')}`);
    }
    if (extra.length) {
      _finding(findings, 'error', 'lockstep-kind-extra', 'vocabulary.kinds',
        `注册表多出未期望的 kind：${extra.join('、')}`);
    }

    // 4b. kind 次序（次序即渲染序）
    if (!missing.length && !extra.length && vocab.kinds.join('|') !== expectedKinds.join('|')) {
      _finding(findings, 'error', 'lockstep-kind-order', 'vocabulary.kinds',
        `kind 次序与期望不一致：实测 [${vocab.kinds.join(' > ')}]，期望 [${expectedKinds.join(' > ')}]。`);
    }

    // 4c. 字形集
    const glyphs = _obj(_dig(root, 'vocabulary.glyphs')) || {};
    const allowSet = new Set(allowedGlyphs);
    const used = [];
    for (const [name, entry] of Object.entries(glyphs)) {
      const e = _obj(entry);
      const ch = e ? _str(e.char) : '';
      if (ch) used.push(ch);
      if (!e || !_nonEmpty(e.source)) {
        _finding(findings, 'error', 'lockstep-glyph-no-source', `vocabulary.glyphs.${name}`,
          `字形 ${name} 缺 source（文件:行）：只收有出处的字形。`);
      }
      if (ch && !allowSet.has(ch)) {
        _finding(findings, 'error', 'lockstep-glyph-not-allowed', `vocabulary.glyphs.${name}`,
          `字形 ${ch}（${name}）不在允许全集内：${allowedGlyphs.join(' ')}`);
      }
    }
    const dupChar = used.filter((c, i) => used.indexOf(c) !== i);
    if (dupChar.length) {
      _finding(findings, 'warning', 'lockstep-glyph-char-reused', 'vocabulary.glyphs',
        `同一字符被多个字形名复用：${[...new Set(dupChar)].join(' ')}（如 ▸ 同时作焦点徽标与折叠指示）。`
        + '允许，但请确认两处语义都真有先例。');
    }

    // 4d. lifecycle / severity 与期望集一致
    if (_strList(src.expectedLifecycle).length) {
      if (vocab.lifecycle.join('|') !== expectedLifecycle.join('|')) {
        _finding(findings, 'error', 'lockstep-lifecycle', 'vocabulary.lifecycle',
          `lifecycle 与代码真源不一致：实测 [${vocab.lifecycle.join(' / ')}]，`
          + `期望 [${expectedLifecycle.join(' / ')}]。应逐字复刻 TOOL_RUN_STATUS。`);
      }
    }
    if (_strList(src.expectedSeverity).length) {
      if (vocab.severity.join('|') !== expectedSeverity.join('|')) {
        _finding(findings, 'error', 'lockstep-severity', 'vocabulary.severity',
          `severity 与代码真源不一致：实测 [${vocab.severity.join(' / ')}]，`
          + `期望 [${expectedSeverity.join(' / ')}]。应逐字复刻 SEVERITY。`);
      }
    }

    // 4e. 别名闭合
    const kindSet = new Set(vocab.kinds);
    for (const [k, v] of Object.entries(vocab.kindAliases)) {
      if (kindSet.has(k)) {
        _finding(findings, 'error', 'lockstep-alias-shadows-kind', `vocabulary.kindAliases.${k}`,
          `别名键 ${k} 与 canonical kind 同名。`);
      }
      if (v !== ALIAS_SELF && !kindSet.has(_str(v))) {
        _finding(findings, 'error', 'lockstep-alias-open', `vocabulary.kindAliases.${k}`,
          `别名 ${k} → ${_str(v)} 不落在 kinds 内（唯一合法例外是哨兵 '${ALIAS_SELF}'）。`);
      }
    }
    const lcSet = new Set(vocab.lifecycle);
    for (const [k, v] of Object.entries(vocab.statusAliases)) {
      if (!lcSet.has(_str(v))) {
        _finding(findings, 'error', 'lockstep-status-alias-open', `vocabulary.statusAliases.${k}`,
          `状态别名 ${k} → ${_str(v)} 不落在 lifecycle 内。`);
      }
    }

    // 4f. producer 路径存在性
    const templates = Array.isArray(root.summaryTemplates) ? root.summaryTemplates : [];
    for (let i = 0; i < templates.length; i += 1) {
      const e = _obj(templates[i]);
      if (!e) continue;
      const at = `summaryTemplates[${i}]`;
      const producer = e.producer == null ? '' : _str(e.producer);
      if (!producer) {
        _finding(findings, 'warning', 'lockstep-producer-absent', `${at}.producer`,
          `${_str(e.kind)} 无既有生产者（${_str(e.producerStatus)}）：据实登记，不指假函数。`
          + '该 kind 今日零渲染，v1 不为它编造文案。');
        continue;
      }
      const hash = producer.indexOf('#');
      const rel = hash === -1 ? producer : producer.slice(0, hash);
      const symbol = hash === -1 ? '' : producer.slice(hash + 1);
      const abs = path.join(appRoot, 'core', 'runtime', 'node', 'backend', rel);
      if (!checkFiles) continue;
      let text = null;
      try {
        text = fs.readFileSync(abs, 'utf8');
      } catch {
        _finding(findings, 'error', 'lockstep-producer-missing', `${at}.producer`,
          `producer 路径不存在：${rel}（解析为 ${abs}）。`);
        continue;
      }
      if (symbol && !text.includes(symbol)) {
        _finding(findings, 'warning', 'lockstep-producer-symbol-missing', `${at}.producer`,
          `producer 符号 ${symbol} 在 ${rel} 里搜不到：可能被改名或删除。`);
      }
    }
  } catch (err) {
    _finding(findings, 'error', 'lockstep-threw', '$', `锁步校验自身异常：${_str(err && err.message)}`);
  }

  const ok = !findings.some((f) => f.severity === 'error');
  return { ok, findings };
}

module.exports = {
  REGISTRY_REL,
  EXPECTED_KINDS,
  ALLOWED_GLYPHS,
  EXPECTED_LIFECYCLE,
  EXPECTED_SEVERITY,
  ALIAS_SELF,
  REQUIRED_PATHS,
  resolveAppRoot,
  cardRegistryPath,
  cardRegistryCandidates,
  loadCardRegistry,
  validateCardRegistry,
  getKindVocab,
  normalizeKind,
  normalizeLifecycle,
  getGlyph,
  getTemplate,
  buildCardPromptFragment,
  checkCardRegistryLockstep,
};
