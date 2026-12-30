
// RULES-REGISTRY: SECURITY-004
/**
 * Permission Store — profile-aware, persistent permission management.
 *
 * Six permission profiles (CC-aligned — see toolCallingPermissions._MODE_TO_PROFILE):
 *   - strict:      All tools require confirmation, including 'safe' tools
 *   - normal:      Safe tools auto-approved, everything else asks (default)
 *   - acceptEdits: normal + non-destructive filesystem edits auto-approved
 *                  (shell/execution and destructive ops still ask). This is
 *                  Claude Code's "auto-accept edits" sweet-spot mode.
 *   - auto:        Routine calls auto-approved (incl. safe shell); destructive or
 *                  high/critical-risk actions still ask. Deterministic analog of
 *                  Claude Code's classifier-gated `auto` — khy has no classifier
 *                  model, so it gates on riskGate's risk/isDestructive signals.
 *   - dontAsk:     Inverse of yolo — deny everything not EXPLICITLY allowed
 *                  (persistent forever-rule / session approval). Fails loudly for
 *                  scripted/CI runs; CC's `dontAsk`.
 *   - yolo:        All tools auto-approved (equivalent to --dangerous)
 *
 * Approvals persist across sessions in ~/.khyquant/permissions.json.
 * Migrates from legacy tool_permissions.json on first load.
 *
 * Inspired by Claude Code's multi-layer permission system.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const atomicWriteJson = require('../utils/atomicWriteJson');

// Portable-aware app home resolved at load (legacy const semantics preserved).
function _appHome() {
  try {
    const { getAppHome } = require('../utils/dataHome');
    return getAppHome();
  } catch {
    return path.join(os.homedir(), '.khyquant');
  }
}
const PERMISSIONS_FILE = path.join(_appHome(), 'permissions.json');
const LEGACY_FILE = path.join(os.homedir(), '.khyquant', 'tool_permissions.json');

const VALID_PROFILES = ['strict', 'normal', 'acceptEdits', 'auto', 'dontAsk', 'yolo'];
const VALID_SCOPES = ['once', 'session', 'forever'];

// 原型污染防护。规则对象可能来自不可信输入（用户手写规则、被手工编辑过的
// permissions.json）。与 `cli/repl/khySettings.js` 的 `_FORBIDDEN_MERGE_KEYS`
// 同口径：`obj["__proto__"] = v` 会经 setter 链改写对象原型，一条规则能影响
// 之后所有读取。落盘前一律把这些键名摘掉。
const _FORBIDDEN_RULE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 返回规则条目的浅拷贝，丢弃原型污染危险键名（写入边界用）。 */
function _sanitizeRuleEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return entry;
  }
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (_FORBIDDEN_RULE_KEYS.has(k)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

// Risk levels that `auto` mode still routes to a prompt. Everything below —
// safe/low/moderate non-destructive — is auto-approved under `auto`. This is
// khy's deterministic threshold analog of CC's classifier-gated auto mode
// (khy has no classifier model); the unbypassable red line in toolCalling
// (criticalGate / isUnbypassableGate) stays in force regardless of profile.
const _AUTO_ASK_RISKS = new Set(['high', 'critical']);

// ── In-memory state ─────────────────────────────────────────────────

let _profile = 'normal';
let _rules = {}; // { toolName: { decision, scope, since, conditions? } }
const _sessionApprovals = new Set(); // Session-only approvals (cleared on restart)
const _sessionDenials = new Set();
// Pattern rules: [{ toolName, pattern, decision, scope, since }]. Holds both
// session-scoped (memory only) and forever-scoped (persisted) entries; _save
// persists forever entries only. Gated by KHY_PERMISSION_PATTERN_RULES
// (default-off) — see _patternRulesEnabled().
let _patternRules = [];
let _loaded = false;

// Gate for the pattern-rule feature. Default-off (opt-in via flagRegistry):
// when off, check() skips the pattern branch entirely (byte-identical legacy
// behavior) and the pattern APIs are explicit no-ops. Registry unavailable →
// fail-closed (feature off).
function _patternRulesEnabled() {
  try {
    const { isFlagEnabled } = require('./flagRegistry');
    return isFlagEnabled('KHY_PERMISSION_PATTERN_RULES');
  } catch {
    return false;
  }
}

/**
 * Gate for the v2 permission.json contract (permissionPolicy/permissionJson).
 * Default-off: when off, the pattern branch uses the historical
 * `patternMatcher.matchPatternRule` loop byte-for-byte; when on, the same
 * in-memory rules are translated into the v2 三段式 document and evaluated
 * through the ONE shared schema (deny > ask > allow) instead of an ad-hoc loop.
 *
 * Two gates must both be on for the v2 path to be reachable
 * (`KHY_PERMISSION_PATTERN_RULES=1` + `KHY_PERMISSION_JSON=1`) — doubly
 * conservative on purpose: turning on pattern rules alone must not silently
 * change the matching semantics.
 */
function _permissionJsonEnabled() {
  try {
    const { isFlagEnabled } = require('./flagRegistry');
    return isFlagEnabled('KHY_PERMISSION_JSON');
  } catch {
    return false;
  }
}

// Memoized v2 view of `_patternRules`. Invalidated by `_patternRulesRev`, which
// every mutation bumps — so a stale doc can never outlive an edit.
let _patternRulesRev = 0;
let _patternRulesDoc = null;
let _patternRulesDocRev = -1;

/** Flat pattern rules → v2 document (allow/ask/deny 三段式). */
function _patternRulesAsJson() {
  if (_patternRulesDocRev === _patternRulesRev) {
    return _patternRulesDoc;
  }
  try {
    const pj = require('./domain/security/permissionPolicy/permissionJson');
    const doc = pj.emptyDoc();
    for (const r of _patternRules) {
      if (!r || typeof r !== 'object') {
        continue;
      }
      const v2 = pj.fromLegacyPatternRule(r);
      delete v2._inferredKind;
      delete v2._legacyDecision;
      const decision = String(r.decision || '');
      if (decision === 'allow' || decision === 'ask' || decision === 'deny') {
        doc[decision].push(v2);
      }
    }
    _patternRulesDoc = doc;
  } catch {
    _patternRulesDoc = null; // schema unavailable → caller falls back to legacy loop
  }
  _patternRulesDocRev = _patternRulesRev;
  return _patternRulesDoc;
}

// ── Persistence ─────────────────────────────────────────────────────

function _ensureDir() {
  const dir = path.dirname(PERMISSIONS_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function _load() {
  if (_loaded) {
    return;
  }
  _loaded = true;

  // Try loading new format first
  try {
    if (fs.existsSync(PERMISSIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(PERMISSIONS_FILE, 'utf-8'));
      _profile = VALID_PROFILES.includes(data.profile) ? data.profile : 'normal';
      _rules = data.rules || {};
      // Field name is `storePatternRules` (NOT `patternRules`): in portable
      // deployments getAppHome() and getDataHome() resolve to the SAME
      // <dataHome>/permissions.json that permissionPolicy/config.js owns, so
      // a store-scoped name avoids any future key collision. Old files
      // without the field → empty array (backward compatible).
      _patternRules = Array.isArray(data.storePatternRules) ? data.storePatternRules : [];
      _patternRulesRev++;
      return;
    }
  } catch {
    /* fall through to migration */
  }

  // Migrate from legacy format
  _migrateLegacy();

  // 首次运行（无配置文件或迁移后仍为空）→ 初始化默认 wildcard 规则
  // 对标 Claude Code 首次信任工作区时的默认授权行为
  _initDefaultPatternRules();
}

function _save() {
  try {
    _ensureDir();
    const data = {
      profile: _profile,
      rules: _rules,
      version: 2,
      updatedAt: new Date().toISOString(),
    };
    // Persist forever-scoped pattern rules only; session-scoped entries stay
    // in memory. Field omitted entirely when empty so files written before
    // this feature (or with the gate off) remain byte-shape identical.
    // _sanitizeRuleEntry drops prototype-polluting key names at the write
    // boundary so no crafted rule can reach a prototype setter on reload.
    const foreverPatterns = _patternRules
      .filter((r) => r && r.scope === 'forever')
      .map(_sanitizeRuleEntry);
    if (foreverPatterns.length > 0) {
      data.storePatternRules = foreverPatterns;
    }
    atomicWriteJson(PERMISSIONS_FILE, data, { mode: 0o666 });
  } catch {
    /* best effort */
  }
}

/**
 * Migrate from legacy tool_permissions.json format.
 * Legacy: { approved: { toolName: true }, denied: {}, dangerousAcknowledged: bool }
 */
function _migrateLegacy() {
  try {
    if (!fs.existsSync(LEGACY_FILE)) {
      return;
    }

    const legacy = JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf-8'));

    // Convert approved tools
    if (legacy.approved && typeof legacy.approved === 'object') {
      for (const [toolName, value] of Object.entries(legacy.approved)) {
        if (value) {
          _rules[toolName] = {
            decision: 'allow',
            scope: 'forever',
            since: new Date().toISOString(),
            migrated: true,
          };
        }
      }
    }

    // Convert denied tools
    if (legacy.denied && typeof legacy.denied === 'object') {
      for (const [toolName, value] of Object.entries(legacy.denied)) {
        if (value) {
          _rules[toolName] = {
            decision: 'deny',
            scope: 'forever',
            since: new Date().toISOString(),
            migrated: true,
          };
        }
      }
    }

    // If dangerous mode was acknowledged, set profile to normal
    // (don't auto-enable yolo — user should opt in explicitly)
    _profile = 'normal';

    // Save migrated data
    _save();
  } catch {
    /* migration failure is non-critical */
  }
}

// ── Default wildcard rules（ZCode / Claude Code 对齐） ─────────────────

/**
 * 默认 wildcard 规则：首次初始化时写入常用安全命令的免审规则。
 * 对标 Claude Code 的 `Bash(npm test *)` 式 wildcard 授权。
 * 仅在 permissions.json 不存在时写入（不覆盖用户已有配置）。
 */
const DEFAULT_PATTERN_RULES = Object.freeze([
  { toolName: 'Bash', pattern: 'npm run *', decision: 'allow', scope: 'forever' },
  { toolName: 'Bash', pattern: 'npm test *', decision: 'allow', scope: 'forever' },
  { toolName: 'Bash', pattern: 'git status *', decision: 'allow', scope: 'forever' },
  { toolName: 'Bash', pattern: 'git log *', decision: 'allow', scope: 'forever' },
  { toolName: 'Bash', pattern: 'git diff *', decision: 'allow', scope: 'forever' },
  { toolName: 'Bash', pattern: 'ls *', decision: 'allow', scope: 'forever' },
  { toolName: 'Bash', pattern: 'cat *', decision: 'allow', scope: 'forever' },
  { toolName: 'Bash', pattern: 'pwd *', decision: 'allow', scope: 'forever' },
  { toolName: 'Bash', pattern: 'rm -rf *', decision: 'deny', scope: 'forever' },
  { toolName: 'Bash', pattern: 'sudo *', decision: 'deny', scope: 'forever' },
]);

/**
 * 初始化默认 wildcard 规则（仅首次：permissions.json 不存在时）。
 * 对标 Claude Code 首次信任工作区时的默认授权行为。
 */
function _initDefaultPatternRules() {
  try {
    if (fs.existsSync(PERMISSIONS_FILE)) {
      return; // 已有配置，不覆盖
    }
    if (!_patternRulesEnabled()) {
      return;
    }
    _load();
    // 仅在无任何规则时写入默认值
    if (_patternRules.length === 0 && Object.keys(_rules).length === 0) {
      for (const rule of DEFAULT_PATTERN_RULES) {
        _patternRules.push({
          ...rule,
          since: new Date().toISOString(),
          default: true,
        });
      }
      _patternRulesRev++;
      _save();
    }
  } catch {
    /* best effort — 默认规则写入失败不影响核心功能 */
  }
}

// ── Public API ──────────────────────────────────────────────────────

/**
 * Set the permission profile.
 * @param {'strict'|'normal'|'acceptEdits'|'yolo'} profileName
 * @param {{persist?: boolean}} [opts] persist=false sets the in-memory profile
 *   ONLY (no disk write). Used by toolCalling.setPermissionMode to keep the two
 *   permission vocabularies coherent within a session without overwriting the
 *   user's durable on-disk profile. Defaults to true (back-compat).
 */
function setProfile(profileName, opts = {}) {
  _load();
  if (!VALID_PROFILES.includes(profileName)) {
    throw new Error(`Invalid profile: ${profileName}. Valid: ${VALID_PROFILES.join(', ')}`);
  }
  _profile = profileName;
  if (opts.persist !== false) {
    _save();
  }
}

/**
 * Get the current permission profile.
 * @returns {string}
 */
function getProfile() {
  _load();
  return _profile;
}

/**
 * Check if a tool call should be allowed, denied, or needs to ask.
 *
 * Decision flow:
 * 1. Profile 'yolo' → always allow
 * 2. Session denial → deny
 * 3. Persistent rules → apply
 * 4. Session approval → allow
 * 5. Profile 'strict' → ask (even for safe tools)
 * 6. Profile 'normal'/'acceptEdits' + safe/readOnly → allow
 * 7. Profile 'acceptEdits' + non-destructive filesystem edit → allow
 * 8. Default → ask
 *
 * @param {string} toolName
 * @param {object} [params]
 * @param {object} [options]
 * @param {string} [options.risk] - Tool risk level
 * @param {string} [options.category] - Tool category (e.g. 'filesystem', 'execution')
 * @returns {'allow'|'deny'|'ask'}
 */
function check(toolName, params, options = {}) {
  _load();

  // Yolo mode = approve everything
  if (_profile === 'yolo') {
    return 'allow';
  }

  // Session denial overrides everything else
  if (_sessionDenials.has(toolName)) {
    return 'deny';
  }

  // Persistent rules
  const rule = _rules[toolName];
  if (rule) {
    if (rule.decision === 'allow' && rule.scope === 'forever') {
      return 'allow';
    }
    if (rule.decision === 'deny' && rule.scope === 'forever') {
      return 'deny';
    }
  }

  // Pattern rules (gated, default-off): evaluated after exact rules, before
  // session approvals. Deny takes priority over allow (fail-closed). Gate
  // off → this branch is skipped entirely, byte-identical legacy behavior.
  //
  // Two matchers behind one gate:
  //   KHY_PERMISSION_JSON off (default) → the historical ad-hoc loop over
  //     `patternMatcher.matchPatternRule` (byte-identical to before).
  //   KHY_PERMISSION_JSON on            → the SAME in-memory rules translated
  //     into the v2 三段式 document and evaluated through the ONE shared schema
  //     (permissionPolicy/permissionJson), so "同一规则两种格式" 的双轨收敛成一份。
  if (_patternRulesEnabled() && _patternRules.length > 0) {
    try {
      let verdict = null;
      if (_permissionJsonEnabled()) {
        const doc = _patternRulesAsJson();
        if (doc) {
          const pj = require('./domain/security/permissionPolicy/permissionJson');
          // 服务器维度随调用传入：规则带 mcp_server 时按 options.mcpServer 精确匹配，
          // 缺失即不命中（fail-closed）。
          const r = pj.evaluate(doc, { toolName, params, mcpServer: options.mcpServer });
          // v2 的 allow/ask/deny 映射到 store 的 allow/deny/ask 词表
          if (r.decision === 'deny') verdict = 'deny';
          else if (r.decision === 'allow') verdict = 'allow';
          else if (r.decision === 'ask') verdict = 'ask';
        }
      } else {
        const { matchPatternRule } = require('../permissions/patternMatcher');
        let patternAllow = false;
        for (const pRule of _patternRules) {
          // 服务器维度的规则旧匹配器无法执行（没有 server 概念）。跳过而不是
          // 放行，避免「按服务器限定的规则」退化成「所有服务器都命中」；要在
          // 旧路径外生效，须开 KHY_PERMISSION_JSON 走 v2 匹配。
          if (pRule && pRule.mcp_server !== undefined) {
            continue;
          }
          if (!matchPatternRule(pRule, toolName, params)) {
            continue;
          }
          if (pRule.decision === 'deny') {
            verdict = 'deny';
            break;
          }
          if (pRule.decision === 'allow') {
            patternAllow = true;
          }
        }
        if (!verdict && patternAllow) {
          verdict = 'allow';
        }
      }
      if (verdict) {
        return verdict;
      }
    } catch {
      /* matcher unavailable — fall through (fail-closed: no allow) */
    }
  }

  // Session approval
  if (_sessionApprovals.has(toolName)) {
    return 'allow';
  }

  // dontAsk mode (CC-aligned, inverse of yolo): deny everything not EXPLICITLY
  // allowed. Explicit allows above (persistent forever-rule + session approval)
  // survive; the learned-ledger and virtual-tool implicit approvals below are
  // intentionally skipped so a scripted/CI run fails loudly rather than silently
  // proceeding on a heuristic. Reachable via KHY_PERMISSION_MODE=dontAsk.
  if (_profile === 'dontAsk') {
    return 'deny';
  }

  // Learned auto-approval (借鉴分析 #6): opt-in, low-risk, non-destructive,
  // repeatedly approved with zero denials. Hard-gated inside approvalLedger;
  // critical-risk calls are still caught by toolCalling's criticalGate, which
  // ignores a learned 'allow'. Best-effort: ledger unavailable → skip.
  try {
    const ledger = require('./approvalLedger');
    if (
      ledger.shouldAutoApprove({
        key: toolName,
        risk: options.risk,
        isDestructive: options.isDestructive,
      })
    ) {
      return 'allow';
    }
  } catch {
    /* approvalLedger unavailable — fall through */
  }

  // Virtual tool mapping: if a shell command maps to a known tool,
  // check that tool's permission as a transparent fallback
  if (options.virtualTool && options.virtualTool !== toolName) {
    const virtualRule = _rules[options.virtualTool];
    if (virtualRule?.decision === 'allow' && virtualRule.scope === 'forever') {
      return 'allow';
    }
    if (_sessionApprovals.has(options.virtualTool)) {
      return 'allow';
    }
  }

  // Strict mode: ask for everything
  if (_profile === 'strict') {
    return 'ask';
  }

  // auto mode (CC-aligned): auto-approve routine tool calls (incl. safe shell),
  // but destructive or high/critical-risk actions still ask. khy has no
  // classifier model like CC's `auto`; the deterministic risk signals
  // (isDestructive + risk, derived upstream by riskGate/commandRiskClassifier)
  // are the honest analog. The unbypassable red line in toolCalling stays in
  // force regardless, so a routine 'allow' here never overrides a critical gate.
  if (_profile === 'auto') {
    if (options.isDestructive === true) {
      return 'ask';
    }
    if (_AUTO_ASK_RISKS.has(options.risk)) {
      return 'ask';
    }
    return 'allow';
  }

  // Normal & acceptEdits: auto-approve safe tools
  if ((_profile === 'normal' || _profile === 'acceptEdits') && options.risk === 'safe') {
    return 'allow';
  }

  // Normal & acceptEdits: auto-approve readOnly tools (behavioral declaration)
  if ((_profile === 'normal' || _profile === 'acceptEdits') && options.isReadOnly === true) {
    return 'allow';
  }

  // acceptEdits sweet spot: auto-approve non-destructive filesystem edits
  // (Edit/Write/MultiEdit/apply_patch/NotebookEdit are category 'filesystem').
  // Shell ('execution') and destructive ops fall through and still ask —
  // criticalGate in toolCalling stays an unbypassable red line regardless.
  if (
    _profile === 'acceptEdits' &&
    options.category === 'filesystem' &&
    options.isReadOnly !== true &&
    options.isDestructive !== true
  ) {
    return 'allow';
  }

  // Destructive tools require explicit approval (unless yolo or already authorized)
  if (options.isDestructive === true && _profile !== 'yolo') {
    const destructiveRule = _rules[toolName];
    if (destructiveRule?.decision === 'allow' && destructiveRule.scope === 'forever') {
      return 'allow';
    }
    if (_sessionApprovals.has(toolName)) {
      return 'allow';
    }
    return 'ask';
  }

  return 'ask';
}

/**
 * Record an approval decision.
 * @param {string} toolName
 * @param {'once'|'session'|'forever'} scope
 * @param {{ risk?:string }} [meta] - optional risk for the learned ledger
 */
function approve(toolName, scope = 'once', meta = {}) {
  _load();

  if (scope === 'session') {
    _sessionApprovals.add(toolName);
    _sessionDenials.delete(toolName);
  } else if (scope === 'forever') {
    _rules[toolName] = {
      decision: 'allow',
      scope: 'forever',
      since: new Date().toISOString(),
    };
    _sessionApprovals.add(toolName);
    _sessionDenials.delete(toolName);
    _save();
  }
  // 'once' = no persistence, just allow this call
  try {
    require('./approvalLedger').record({
      key: toolName,
      decision: 'allow',
      risk: meta && meta.risk,
    });
  } catch {
    /* best effort */
  }
}

/**
 * Record a denial decision.
 * @param {string} toolName
 * @param {'once'|'session'|'forever'} scope
 * @param {{ risk?:string }} [meta] - optional risk for the learned ledger
 */
function deny(toolName, scope = 'once', meta = {}) {
  _load();

  if (scope === 'session') {
    _sessionDenials.add(toolName);
    _sessionApprovals.delete(toolName);
  } else if (scope === 'forever') {
    _rules[toolName] = {
      decision: 'deny',
      scope: 'forever',
      since: new Date().toISOString(),
    };
    _sessionDenials.add(toolName);
    _sessionApprovals.delete(toolName);
    _save();
  }
  try {
    require('./approvalLedger').record({
      key: toolName,
      decision: 'deny',
      risk: meta && meta.risk,
    });
  } catch {
    /* best effort */
  }
}

// ── Pattern-rule API (gated by KHY_PERMISSION_PATTERN_RULES) ─────────

/**
 * Add (or replace) a pattern rule. Scope semantics mirror approve():
 * 'session' → memory only; 'forever' → persisted to permissions.json
 * (storePatternRules field). Gate off → explicit no-op return.
 *
 * @param {string} toolName
 * @param {string} pattern - glob, e.g. 'npm run *'
 * @param {'session'|'forever'} [scope]
 * @param {'allow'|'deny'} [decision] - internal; use denyPattern for deny
 * @returns {{ok:boolean, disabled?:boolean, error?:string, rule?:object}}
 */
function approvePattern(toolName, pattern, scope = 'session', decision = 'allow') {
  // Gate off → no-op with an explicit marker so callers can tell why.
  if (!_patternRulesEnabled()) {
    return { ok: false, disabled: true };
  }
  _load();
  if (!toolName || typeof toolName !== 'string') {
    return { ok: false, error: '无效的工具名' };
  }
  if (!pattern || typeof pattern !== 'string') {
    return { ok: false, error: '无效的模式' };
  }
  if (scope !== 'session' && scope !== 'forever') {
    return { ok: false, error: '无效的作用域' };
  }

  // Replace any existing rule with the same (toolName, pattern) identity that
  // is NOT server-scoped (approvePattern has no server dimension). Legacy rules
  // all have `mcp_server === undefined`, so this stays byte-identical; a
  // server-scoped rule is left to approveRule/denyRule.
  _patternRules = _patternRules.filter(
    (r) => !(r && r.toolName === toolName && r.pattern === pattern && r.mcp_server === undefined)
  );
  const ruleEntry = {
    toolName,
    pattern,
    decision,
    scope,
    since: new Date().toISOString(),
  };
  _patternRules.push(ruleEntry);
  _patternRulesRev++;
  if (scope === 'forever') {
    _save();
  }
  return { ok: true, rule: { ...ruleEntry } };
}

/**
 * Add (or replace) a deny pattern rule. Deny rules take priority over allow
 * rules during check() (fail-closed). Gate off → explicit no-op return.
 *
 * @param {string} toolName
 * @param {string} pattern
 * @param {'session'|'forever'} [scope]
 * @returns {{ok:boolean, disabled?:boolean, error?:string, rule?:object}}
 */
function denyPattern(toolName, pattern, scope = 'session') {
  return approvePattern(toolName, pattern, scope, 'deny');
}

/**
 * 校验并落库一条**结构化**规则（可带服务器维度）。approveRule/denyRule 共用，
 * 与 approvePattern(toolName, pattern) 是**不同签名**——这里收一个规则对象，
 * 这样 `mcp_server` 能随规则一起持久化，而不必把两参签名重载成多参。
 *
 * 身份 = (toolName, pattern, mcp_server)。同一 tool+pattern 在不同服务器上
 * 是**不同**规则（互不覆盖）；无服务器维度时与 approvePattern 的身份一致。
 *
 * @param {{toolName:string, pattern?:string|null, mcp_server?:string, note?:string}} rule
 * @param {'session'|'forever'} [scope]
 * @param {'allow'|'deny'} [decision] - 内部用；deny 走 denyRule
 * @returns {{ok:boolean, disabled?:boolean, error?:string, rule?:object}}
 */
function _upsertStructuredRule(rule, scope = 'session', decision = 'allow') {
  if (!_patternRulesEnabled()) {
    return { ok: false, disabled: true };
  }
  _load();
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    return { ok: false, error: '无效的规则' };
  }
  // 原型污染防护：危险键名一律拒绝（不是静默丢弃，调用方要能看清原因）。
  for (const k of Object.keys(rule)) {
    if (_FORBIDDEN_RULE_KEYS.has(k)) {
      return { ok: false, error: `规则含危险字段 "${k}"（原型污染防护，已拒绝）` };
    }
  }
  const toolName = rule.toolName;
  if (!toolName || typeof toolName !== 'string') {
    return { ok: false, error: '无效的工具名' };
  }
  let pattern = null;
  if (rule.pattern !== undefined && rule.pattern !== null) {
    if (typeof rule.pattern !== 'string') {
      return { ok: false, error: '无效的模式' };
    }
    pattern = rule.pattern;
  }
  let mcpServer;
  if (rule.mcp_server !== undefined && rule.mcp_server !== null) {
    if (typeof rule.mcp_server !== 'string' || rule.mcp_server.trim() === '') {
      return { ok: false, error: '无效的 MCP 服务器名' };
    }
    mcpServer = rule.mcp_server.trim();
  }
  // v2 匹配器是唯一认识服务器维度的实现。没有它时落库只会得到一条永不命中的
  // 死规则（legacy 分支刻意跳过带 mcp_server 的规则）；在写边界显式拒绝，
  // 比让调用方以为规则已生效更诚实。
  if (mcpServer !== undefined && !_permissionJsonEnabled()) {
    return { ok: false, disabled: true };
  }
  if (scope !== 'session' && scope !== 'forever') {
    return { ok: false, error: '无效的作用域' };
  }
  if (decision !== 'allow' && decision !== 'deny') {
    return { ok: false, error: '无效的裁决' };
  }

  // 身份含服务器维度：同 tool+pattern 跨服务器并存，互不覆盖。
  _patternRules = _patternRules.filter(
    (r) =>
      !(
        r &&
        r.toolName === toolName &&
        (r.pattern == null ? null : r.pattern) === pattern &&
        (r.mcp_server == null ? undefined : r.mcp_server) === mcpServer
      )
  );
  const entry = {
    toolName,
    pattern,
    decision,
    scope,
    since: new Date().toISOString(),
  };
  if (mcpServer !== undefined) {
    entry.mcp_server = mcpServer;
  }
  if (rule.note) {
    entry.note = String(rule.note);
  }
  _patternRules.push(entry);
  _patternRulesRev++;
  if (scope === 'forever') {
    _save();
  }
  return { ok: true, rule: { ...entry } };
}

/**
 * 添加（或替换）一条可带服务器维度的 allow 规则。与 approvePattern 是不同
 * 签名：收规则对象 `{toolName, pattern?, mcp_server?, note?}`，把 `mcp_server`
 * 一并持久化，供 v2 匹配器按服务器精确命中。Gate off → 显式 no-op。
 *
 * @param {{toolName:string, pattern?:string|null, mcp_server?:string, note?:string}} rule
 * @param {'session'|'forever'} [scope]
 * @returns {{ok:boolean, disabled?:boolean, error?:string, rule?:object}}
 */
function approveRule(rule, scope = 'session') {
  return _upsertStructuredRule(rule, scope, 'allow');
}

/**
 * 添加（或替换）一条可带服务器维度的 deny 规则（deny 优先，fail-closed）。
 * Gate off → 显式 no-op。
 *
 * @param {{toolName:string, pattern?:string|null, mcp_server?:string, note?:string}} rule
 * @param {'session'|'forever'} [scope]
 * @returns {{ok:boolean, disabled?:boolean, error?:string, rule?:object}}
 */
function denyRule(rule, scope = 'session') {
  return _upsertStructuredRule(rule, scope, 'deny');
}

/**
 * List all active pattern rules (copies). Gate off → empty array.
 * @returns {Array<object>}
 */
function listPatternRules() {
  if (!_patternRulesEnabled()) {
    return [];
  }
  _load();
  return _patternRules.map((r) => ({ ...r }));
}

/**
 * Get list of all approved tool names.
 * @returns {string[]}
 */
function getApprovedTools() {
  _load();
  const approved = new Set(_sessionApprovals);
  for (const [name, rule] of Object.entries(_rules)) {
    if (rule.decision === 'allow') {
      approved.add(name);
    }
  }
  return [...approved];
}

/**
 * Get list of all denied tool names.
 * @returns {string[]}
 */
function getDeniedTools() {
  _load();
  const denied = new Set(_sessionDenials);
  for (const [name, rule] of Object.entries(_rules)) {
    if (rule.decision === 'deny') {
      denied.add(name);
    }
  }
  return [...denied];
}

/**
 * Get all rules for display.
 * @returns {object}
 */
function getAllRules() {
  _load();
  return {
    profile: _profile,
    persistent: { ..._rules },
    sessionApproved: [..._sessionApprovals],
    sessionDenied: [..._sessionDenials],
  };
}

/**
 * Reset all permissions (profile stays, rules cleared).
 */
function reset() {
  _load();
  _rules = {};
  _patternRules = [];
  _patternRulesRev++;
  _sessionApprovals.clear();
  _sessionDenials.clear();
  _save();
}

/**
 * Revoke a specific tool's persistent rule.
 * @param {string} toolName
 */
function revoke(toolName) {
  _load();
  delete _rules[toolName];
  _sessionApprovals.delete(toolName);
  _sessionDenials.delete(toolName);
  _save();
}

module.exports = {
  setProfile,
  getProfile,
  check,
  approve,
  deny,
  approvePattern,
  denyPattern,
  approveRule,
  denyRule,
  listPatternRules,
  getApprovedTools,
  getDeniedTools,
  getAllRules,
  reset,
  revoke,
  VALID_PROFILES,
  DEFAULT_PATTERN_RULES,
  _initDefaultPatternRules,
};
