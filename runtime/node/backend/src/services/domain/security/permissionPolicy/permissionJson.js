'use strict';

/**
 * permissionPolicy/permissionJson.js — 权限裁决的**唯一 v2 契约**（对标 mcode 的
 * permission.json v2）。
 *
 * 为什么需要它：Khy 此前有**两套规则格式**各自为政——
 *   (a) `permissionStore` 的 `storePatternRules[]`：扁平的
 *       `{toolName, pattern, decision, scope}`，匹配逻辑内联在 check() 里；
 *   (b) `permissionPolicy` 的策略中间件：按 category 走白名单，规则长在
 *       `filesystem.readWhitelist` / `network.urlWhitelist` 等不同键里。
 * 同一个「这条 npm 命令要允许」在两边是两种形状、两处匹配器，改一处另一处不跟着变。
 * 本模块把三段式（allow / ask / deny）+ matcher{kind, pattern, actions} 收成一份
 * **可手写、可校验、可单测**的契约，两边都调它。
 *
 * 结构（与 mcode v2 对齐）：
 *   {
 *     "version": 2,
 *     "allow": [ { tool_name, matcher? }, ... ],
 *     "ask":   [ ... ],
 *     "deny":  [ ... ]
 *   }
 *   matcher.kind = "command" | "path"
 *     command → pattern 是命令前缀 glob（`npm run *`），复合命令不泛化（fail-closed）
 *     path    → pattern 是路径 glob；可选 actions:["read"|"write"|"delete"]，
 *               因此「同一路径读要授权、写永远拒绝」可表达
 *   matcher 省略 → 只按 tool_name 精确匹配。
 *
 * 判定顺序：**deny 优先**，然后 ask，然后 allow；没有任何命中 → 返回
 * `{decision:null}`，由调用方落回既有链路（本模块绝不擅自放行）。
 *
 * 三条硬约束：
 *   1. **纯叶子**：零 IO、不 require 工具注册表。匹配器经 `opts` 注入，
 *      默认惰性 require `patternMatcher` / `matchers`（同层既有真源，不复制 glob 引擎）。
 *   2. **非法条目明确拒绝**：未知 tool_name / 非法 kind / 坏 glob / 越权 actions
 *      一律进 `errors` 并给出原因，**不静默放行也不静默丢弃**（静默丢弃会让一条
 *      写错的 deny 看起来生效）。
 *   3. **只增不减保护**：本模块的产出只能让裁决更严（deny/ask），调用方仍保留
 *      criticalGate / syscall L2 floor / Hook 单调收紧。
 *
 * @module services/domain/security/permissionPolicy/permissionJson
 */

const SCHEMA_VERSION = 2;

/** 三段式判定词表。 */
const DECISIONS = Object.freeze(['allow', 'ask', 'deny']);

/** matcher.kind 词表。 */
const MATCHER_KINDS = Object.freeze(['command', 'path']);

/** path matcher 的 actions 词表（与 permissionPolicy 的 read/write/delete 白名单口径对齐）。 */
const PATH_ACTIONS = Object.freeze(['read', 'write', 'delete']);

/** v2 文档的三个段名（顺序即文档里的书写顺序，判定优先级另见 evaluate）。 */
const SECTIONS = Object.freeze(['allow', 'ask', 'deny']);

/**
 * 通配工具名：`"*"` 表示「不限工具」。
 *
 * 为什么需要它：permissionPolicy 的 filesystem / network 白名单本是**工具无关**的
 * （「docs/** 可读」不管来的是 read_file 还是 Read），迁到 v2 时必须能表达。
 * mcode 的 v2 没有这个通配符，故这是本仓一个**显式的小扩展**——只在
 * `tool_name` 恰为 `"*"` 时生效，不引入 `bash*` 这类前缀通配（那会让「未知工具名」
 * 的校验失去意义）。
 */
const ANY_TOOL = '*';

/**
 * 原型污染防护：permission.json 是用户手写、不可信输入。`__proto__` 这类键
 * 一旦被当作普通字段复制/赋值，会经 setter 链改写对象原型（one JSON key 影响
 * 之后所有读取）。与 `cli/repl/khySettings.js` 的 `_FORBIDDEN_MERGE_KEYS` 同口径，
 * 在校验期直接拒绝，绝不静默保留。
 */
const FORBIDDEN_RULE_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

/** 新建一份空契约（version 必填，段必为数组）。 */
function emptyDoc() {
  return { version: SCHEMA_VERSION, allow: [], ask: [], deny: [] };
}

// ── 校验 ────────────────────────────────────────────────────────────────

/**
 * glob 的**语法**预检（与 globToRegExp 的编译检查是两层）。
 *
 * 为什么不能只靠 globToRegExp：它把 `[` `]` 当**字面字符**转义，于是 `a[b` 这种
 * 按 glob 惯例非法的模式能正常编译、并且会去匹配字面量 "a[b" —— 一条写错的 deny
 * 看起来生效、实际永不命中，正是「静默失效」的形态。所以在这里先按 glob 惯例拒掉。
 *
 * 规则（都可在错误信息里说清）：
 *   - 不含字符类 `[` / `]`（本仓 glob 引擎不支持，写了会被当字面量）；
 *   - 不含 NUL / 换行（不可能是 sane 的 glob）；
 *   - 能过 globToRegExp 编译。
 *
 * @param {string} pattern
 * @returns {{ok:boolean, reason:string|null}}
 */
function checkGlob(pattern) {
  const p = String(pattern);
  if (p.includes('[') || p.includes(']')) {
    return {
      ok: false,
      reason:
        'glob 含字符类 "[" 或 "]"——本仓 glob 引擎把它们当字面字符，' +
        '写了会得到一条看起来生效、实际永不命中的规则；请改用 "*" / "**" / "?"',
    };
  }
  if (/[\0\r\n]/.test(p)) {
    return { ok: false, reason: 'glob 含 NUL 或换行，不是合法的单行模式' };
  }
  try {
    const { globToRegExp } = require('./matchers');
    globToRegExp(p);
  } catch (err) {
    return { ok: false, reason: `glob 编译失败: ${(err && err.message) || String(err)}` };
  }
  return { ok: true, reason: null };
}

function _isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * 校验**一条**规则。
 *
 * 工具名「是否已知」只在调用方给了 `opts.knownTools`（Set 或 (name)=>bool）时才判——
 * 本叶子不 require 工具注册表（那会把它从纯叶子变成重依赖），注册表由接线方注入。
 * 没给时结果里 `toolNameKnown` 为 null（未判定），**不**因此拒绝。
 *
 * @param {object} rule
 * @param {object} [opts]
 * @param {Set<string>|((name:string)=>boolean)} [opts.knownTools]
 * @param {string} [opts.section] - 该规则所在段（allow/ask/deny），仅用于错误文案
 * @returns {{ok:boolean, errors:string[], toolNameKnown:boolean|null}}
 */
function validateRule(rule, opts = {}) {
  const errors = [];
  const section = opts.section ? `${opts.section} ` : '';
  let toolNameKnown = null;

  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    return { ok: false, errors: [`${section}规则必须是对象`], toolNameKnown };
  }

  // tool_name
  if (!_isNonEmptyString(rule.tool_name)) {
    errors.push(`${section}规则缺少非空 tool_name（字符串）`);
  } else if (rule.tool_name === ANY_TOOL) {
    // 通配工具名合法，且**不**参与「是否已知」的校验（它本来就不指向某个具体工具）
    toolNameKnown = null;
  } else if (opts.knownTools) {
    const known =
      typeof opts.knownTools === 'function'
        ? !!opts.knownTools(rule.tool_name)
        : opts.knownTools instanceof Set && opts.knownTools.has(rule.tool_name);
    toolNameKnown = known;
    if (!known) {
      errors.push(
        `${section}规则 tool_name="${rule.tool_name}" 不在已知工具表里（拼写错误？` +
          '已知表由调用方经 opts.knownTools 注入）'
      );
    }
  }

  // mcp_server（可选）：把规则限定到某一个 MCP 服务器。省略 = 不限服务器
  // （任意来源的调用都能命中）。一旦出现必须是**非空字符串**——空串/非字符串
  // 会让 matchRule 的比较退化成「永不命中」或「恒命中」，两种都是静默失效。
  if (rule.mcp_server !== undefined) {
    if (!_isNonEmptyString(rule.mcp_server)) {
      errors.push(`${section}规则 mcp_server 必须是非空字符串（省略表示不限服务器）`);
    }
  }

  // matcher（可选）
  const matcher = rule.matcher;
  if (matcher === undefined || matcher === null) {
    // 省略 matcher = 只按工具名匹配，合法
  } else if (typeof matcher !== 'object' || Array.isArray(matcher)) {
    errors.push(`${section}规则 matcher 必须是对象`);
  } else {
    if (!MATCHER_KINDS.includes(matcher.kind)) {
      errors.push(
        `${section}规则 matcher.kind="${String(matcher.kind)}" 非法（应为 ${MATCHER_KINDS.join(' / ')}）`
      );
    }
    if (!_isNonEmptyString(matcher.pattern)) {
      errors.push(`${section}规则 matcher.pattern 缺少非空字符串`);
    } else {
      const g = checkGlob(matcher.pattern);
      if (!g.ok) {
        errors.push(`${section}规则 matcher.pattern="${matcher.pattern}" 非法：${g.reason}`);
      }
    }

    if (matcher.actions !== undefined) {
      if (matcher.kind !== 'path') {
        errors.push(
          `${section}规则 matcher.actions 只对 kind="path" 有意义（当前 kind="${String(matcher.kind)}"）——` +
            'command matcher 带 actions 是无法执行的越权声明'
        );
      } else if (!Array.isArray(matcher.actions) || matcher.actions.length === 0) {
        errors.push(`${section}规则 matcher.actions 必须是非空数组`);
      } else {
        const bad = matcher.actions.filter((a) => !PATH_ACTIONS.includes(a));
        if (bad.length > 0) {
          errors.push(
            `${section}规则 matcher.actions 含越权值 ${JSON.stringify(bad)}（应为 ${PATH_ACTIONS.join(' / ')} 的子集）`
          );
        }
      }
    }
  }

  // 未知字段（防「以为生效其实被忽略」）；危险键名单独以原型污染口径拒绝。
  const allowedKeys = new Set(['tool_name', 'matcher', 'note', 'mcp_server']);
  for (const k of Object.keys(rule)) {
    if (FORBIDDEN_RULE_KEYS.includes(k)) {
      errors.push(`${section}规则含危险字段 "${k}"（原型污染防护，已拒绝）`);
    } else if (!allowedKeys.has(k)) {
      errors.push(`${section}规则含未知字段 "${k}"（已忽略——请删掉它，避免以为生效）`);
    }
  }

  return { ok: errors.length === 0, errors, toolNameKnown };
}

/**
 * 校验整份 v2 文档。
 *
 * @param {object} doc
 * @param {object} [opts] - 同 validateRule
 * @returns {{ok:boolean, errors:string[], stats:{allow:number, ask:number, deny:number}}}
 */
function validatePermissionJson(doc, opts = {}) {
  const errors = [];
  const stats = { allow: 0, ask: 0, deny: 0 };
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, errors: ['permission.json 必须是对象'], stats };
  }
  if (doc.version !== SCHEMA_VERSION) {
    errors.push(`version 必须是 ${SCHEMA_VERSION}（实测 ${JSON.stringify(doc.version)}）`);
  }
  for (const section of SECTIONS) {
    const list = doc[section];
    if (list === undefined) {
      errors.push(`缺少 "${section}" 段（三段式必须齐全）`);
      continue;
    }
    if (!Array.isArray(list)) {
      errors.push(`"${section}" 段必须是数组`);
      continue;
    }
    stats[section] = list.length;
    list.forEach((rule, i) => {
      const r = validateRule(rule, { ...opts, section: `${section}[${i}]` });
      for (const e of r.errors) {
        errors.push(e);
      }
    });
  }
  return { ok: errors.length === 0, errors, stats };
}

// ── 匹配 ────────────────────────────────────────────────────────────────

function _commandMatcher() {
  return require('../../../../permissions/patternMatcher');
}

function _pathMatcher() {
  return require('./matchers');
}

/** 从 params 里取出命令文本（与 patternMatcher 的序列化口径一致）。 */
function _commandText(params) {
  if (!params || typeof params !== 'object') {
    return '';
  }
  return String(params.command || params.cmd || '');
}

/** 从 params 里取出目标路径（与 matchers.extractPath 口径一致）。 */
function _targetPath(params) {
  if (!params || typeof params !== 'object') {
    return null;
  }
  return params.file_path || params.filePath || params.path || params.target || null;
}

/**
 * 把一个 tool call 归到 read/write/delete 三个动作之一（path matcher 的 actions 用）。
 * 复用 matchers.detectCategory 的 fileRead/fileWrite/fileDelete 分类，与既有
 * read/write/delete 路径白名单**同一口径**；归不出来的（如 shell）返 null。
 */
function deriveAction(toolName, params, ctx = {}) {
  const cat = _pathMatcher().detectCategory(toolName, params, ctx || {});
  if (cat === 'fileRead') return 'read';
  if (cat === 'fileWrite') return 'write';
  if (cat === 'fileDelete') return 'delete';
  return null;
}

/**
 * 一条 v2 规则是否命中本次调用。
 *
 * 三种形态（与 mcode 一致）：
 *   (a) 无 matcher → 只按 tool_name 精确匹配；
 *   (b) kind='command' → 抽简单命令前缀后 glob 匹配（复合命令 → 不匹配，fail-closed）；
 *   (c) kind='path' → 路径 glob 匹配；带 actions 时还要求本次调用动作在 actions 里。
 *
 * 服务器维度（规则带 mcp_server 时）：在工具名之后、matcher 之前判定——本次调用的
 * `call.mcpServer` 必须精确等于规则的 `mcp_server`。调用方没给（undefined）即
 * **不命中（fail-closed）**：一条按服务器限定的规则绝不能退化成「不限服务器」。
 *
 * @param {object} rule
 * @param {{toolName:string, params?:object, action?:string|null, ctx?:object, mcpServer?:string}} call
 * @returns {boolean}
 */
function matchRule(rule, call = {}) {
  try {
    if (!rule || typeof rule !== 'object') {
      return false;
    }
    // `tool_name: "*"` = 不限工具（见 ANY_TOOL 注释）；其余按字符串精确匹配
    // （与旧路径 `rule.toolName !== toolName` 的口径一致，不做大小写归一——
    //  归一会让 'Bash' 与 'bash' 两条规则互相吞并）。
    if (rule.tool_name !== ANY_TOOL && String(rule.tool_name || '') !== String(call.toolName || '')) {
      return false;
    }
    // 服务器维度：规则带 mcp_server 时必须精确匹配本次调用；缺失即不命中。
    if (rule.mcp_server !== undefined) {
      if (typeof call.mcpServer !== 'string' || call.mcpServer !== rule.mcp_server) {
        return false;
      }
    }
    const matcher = rule.matcher;
    if (!matcher) {
      return true; // (a)
    }
    if (!MATCHER_KINDS.includes(matcher.kind) || !_isNonEmptyString(matcher.pattern)) {
      return false; // 非法规则永不命中（fail-closed）
    }

    if (matcher.kind === 'command') {
      const command = _commandText(call.params);
      if (!command) {
        return false;
      }
      const prefix = _commandMatcher().extractCommandPrefix(command);
      if (prefix === null) {
        return false; // 复合命令不泛化
      }
      const { globToRegExp } = _pathMatcher();
      return globToRegExp(String(matcher.pattern)).test(prefix);
    }

    // kind === 'path'
    const target = _targetPath(call.params);
    if (!target) {
      return false;
    }
    if (Array.isArray(matcher.actions) && matcher.actions.length > 0) {
      const action = call.action != null ? call.action : deriveAction(call.toolName, call.params, call.ctx);
      if (!action || !matcher.actions.includes(action)) {
        return false;
      }
    }
    return _pathMatcher().matchPath(target, [String(matcher.pattern)]);
  } catch {
    return false; // fail-closed：匹配器任何异常 → 不命中
  }
}

/**
 * 按 v2 契约裁决一次调用。**deny 优先**，然后 ask，然后 allow。
 *
 * @param {object} doc - v2 文档
 * @param {{toolName:string, params?:object, ctx?:object, mcpServer?:string}} call
 * @returns {{decision:'allow'|'ask'|'deny'|null, section:string|null, rule:object|null, reason:string}}
 *          decision 为 null 表示没有任何规则命中，调用方应落回既有链路。
 */
function evaluate(doc, call = {}) {
  const empty = { decision: null, section: null, rule: null, reason: '没有规则命中' };
  if (!doc || typeof doc !== 'object') {
    return empty;
  }
  const action = deriveAction(call.toolName, call.params, call.ctx);
  const probe = { toolName: call.toolName, params: call.params, ctx: call.ctx, action, mcpServer: call.mcpServer };
  // deny 优先（fail-closed）
  for (const section of ['deny', 'ask', 'allow']) {
    const list = doc[section];
    if (!Array.isArray(list)) {
      continue;
    }
    for (const rule of list) {
      if (matchRule(rule, probe)) {
        return {
          decision: section,
          section,
          rule,
          reason: `命中 ${section} 规则：${rule.tool_name}${
            rule.matcher ? ` (${rule.matcher.kind}: ${rule.matcher.pattern})` : ''
          }`,
        };
      }
    }
  }
  return empty;
}

// ── 与既有两种格式的互转（迁移用）───────────────────────────────────────

/**
 * 把 `permissionStore` 的扁平 pattern 规则（`{toolName, pattern, decision, scope}`）
 * 或 `permissions/rules.js` 的同形规则翻成 v2 规则。
 *
 * kind 推断：shell 类工具 → command；pattern 长得像路径（含分隔符 / 以 ~ 或 . 开头）
 * → path；其余 → command（与 legacy「命令前缀 glob + 参数 glob」的主口径一致）。
 * 推断结果写在返回值的 `_inferredKind` 上，供迁移比对脚本说明差异来源。
 */
function fromLegacyPatternRule(rule, opts = {}) {
  const out = { tool_name: String((rule && rule.toolName) || '') };
  // 服务器维度原样带过（扁平规则的键名就是 `mcp_server`，与 v2 一致）。
  if (rule && rule.mcp_server !== undefined && rule.mcp_server !== null) {
    out.mcp_server = String(rule.mcp_server);
  }
  const pattern = rule && rule.pattern != null && String(rule.pattern).trim() !== '' ? String(rule.pattern) : null;
  let inferredKind = null;
  if (pattern) {
    inferredKind = _inferKind(out.tool_name, pattern, opts);
    out.matcher = { kind: inferredKind, pattern };
  }
  if (rule && rule.note) {
    out.note = String(rule.note);
  }
  out._inferredKind = inferredKind;
  out._legacyDecision = rule && rule.decision ? String(rule.decision) : null;
  return out;
}

function _inferKind(toolName, pattern, opts = {}) {
  const isShell =
    typeof opts.isShellTool === 'function'
      ? !!opts.isShellTool(toolName)
      : _defaultIsShell(toolName);
  if (isShell) {
    return 'command';
  }
  const p = String(pattern);
  if (p.includes('/') || p.includes('\\') || p.startsWith('~') || p.startsWith('.')) {
    return 'path';
  }
  return 'command';
}

function _defaultIsShell(toolName) {
  try {
    const { detectCategory } = require('./matchers');
    return detectCategory(toolName, { command: 'x' }, {}) === 'shell';
  } catch {
    return false;
  }
}

/** v2 规则 → 扁平 pattern 规则（回写 permissionStore 用）。 */
function toLegacyPatternRule(rule) {
  const out = {
    toolName: String((rule && rule.tool_name) || ''),
    pattern: rule && rule.matcher ? String(rule.matcher.pattern) : null,
  };
  // 服务器维度原样带回（缺失时不写键，保持旧规则的字节形状）。
  if (rule && rule.mcp_server !== undefined && rule.mcp_server !== null) {
    out.mcp_server = String(rule.mcp_server);
  }
  return out;
}

/**
 * 一次性迁移器：把一份**旧格式**配置翻成 v2 契约。
 *
 * 输入形状（均可选）：
 *   {
 *     storePatternRules: [...],   // permissionStore 的扁平规则
 *     rules: [...],               // permissions/rules.js 的同形规则
 *     policy: { filesystem: { readWhitelist, writeWhitelist, deleteWhitelist, pathWhitelist },
 *               network: { urlWhitelist } }
 *   }
 *
 * 语义保证：
 *   - **纯函数**：同一份输入永远得到同一份输出（幂等的第一半）。
 *   - 已是 v2 的输入（带 version:2 与三段式）→ 原样返回，不重复迁移（幂等的第二半）。
 *   - 只迁移**能无损表达**的部分：URL 白名单在 v2 里没有对应 matcher
 *     （mcode 也只有 command/path），故**不迁**，在 `skipped` 里逐条说明。
 *
 * @returns {{doc:object, migrated:number, skipped:Array<{source:string, reason:string}>, idempotent:boolean}}
 */
function migrateLegacy(input, opts = {}) {
  const skipped = [];
  let migrated = 0;

  if (input && input.version === SCHEMA_VERSION && Array.isArray(input.allow)) {
    // 已是 v2 —— 不重复迁移
    return { doc: input, migrated: 0, skipped, idempotent: true };
  }

  const doc = emptyDoc();
  const push = (decision, rule) => {
    if (decision === 'allow' || decision === 'ask' || decision === 'deny') {
      doc[decision].push(rule);
      migrated++;
    } else {
      skipped.push({ source: JSON.stringify(rule), reason: `未知 decision "${decision}"，未迁移` });
    }
  };

  const flatLists = [
    ['storePatternRules', input && input.storePatternRules],
    ['rules', input && input.rules],
  ];
  for (const [source, list] of flatLists) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const r of list) {
      if (!r || typeof r !== 'object') {
        skipped.push({ source, reason: '非对象条目，未迁移' });
        continue;
      }
      const v2 = fromLegacyPatternRule(r, opts);
      delete v2._inferredKind;
      delete v2._legacyDecision;
      push(String(r.decision || 'ask'), v2);
    }
  }

  const policy = input && input.policy;
  if (policy && typeof policy === 'object') {
    const fsCfg = policy.filesystem || {};
    const verbMap = [
      ['read', fsCfg.readWhitelist],
      ['write', fsCfg.writeWhitelist],
      ['delete', fsCfg.deleteWhitelist],
    ];
    for (const [verb, list] of verbMap) {
      if (!Array.isArray(list)) continue;
      for (const glob of list) {
        // 路径白名单的既有语义是「auto 模式下的放行面」→ 迁成 allow + actions:[verb]
        doc.allow.push({
          tool_name: '*',
          matcher: { kind: 'path', pattern: String(glob), actions: [verb] },
          note: `migrated from policy.filesystem.${verb}Whitelist`,
        });
        migrated++;
      }
    }
    if (Array.isArray(fsCfg.pathWhitelist)) {
      for (const glob of fsCfg.pathWhitelist) {
        doc.allow.push({
          tool_name: '*',
          matcher: { kind: 'path', pattern: String(glob) },
          note: 'migrated from policy.filesystem.pathWhitelist',
        });
        migrated++;
      }
    }
    if (Array.isArray((policy.network || {}).urlWhitelist)) {
      for (const pat of policy.network.urlWhitelist) {
        skipped.push({
          source: `policy.network.urlWhitelist: ${pat}`,
          reason: 'v2 matcher 只有 command/path 两种，URL 白名单无法无损表达；' +
            '该口径继续由 permissionPolicy 的 network.urlWhitelist  authoritative 承担',
        });
      }
    }
  }

  return { doc, migrated, skipped, idempotent: true };
}

/**
 * 迁移**幂等性**证明：对同一份输入连跑两次，第二次必须是第一次的固定点。
 * @returns {{first:object, second:object, stable:boolean}}
 */
function migrateTwice(input, opts = {}) {
  const first = migrateLegacy(input, opts).doc;
  const second = migrateLegacy(first, opts).doc;
  const stable = JSON.stringify(first) === JSON.stringify(second);
  return { first, second, stable };
}

module.exports = {
  SCHEMA_VERSION,
  DECISIONS,
  MATCHER_KINDS,
  PATH_ACTIONS,
  SECTIONS,
  ANY_TOOL,
  emptyDoc,
  checkGlob,
  validateRule,
  validatePermissionJson,
  matchRule,
  evaluate,
  deriveAction,
  fromLegacyPatternRule,
  toLegacyPatternRule,
  migrateLegacy,
  migrateTwice,
};
