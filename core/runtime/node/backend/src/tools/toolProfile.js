/**
 * Tool Profile — predefined tool sets for different agent roles.
 *
 * Inspired by OpenClaw's tool-catalog.ts profile system:
 *   minimal   → read-only tools for exploration
 *   coding    → minimal + edit/execute/git tools for development
 *   analysis  → minimal + quant/finance tools
 *   full      → all tools (default)
 *
 * Each profile specifies an allow-list of tool names.
 * Tools not in the allow-list are hidden from the AI prompt,
 * reducing token usage and preventing unintended actions.
 */

// ── Profile Definitions ────────────────────────────────────────────

const PROFILES = {
  minimal: {
    description: 'Read-only tools for exploration and search',
    tools: [
      'readFile',
      'glob',
      'grep',
      'search',
      'toolSearch',
      'quote',
      'dataFetch',
      'webSearch',
      'taste',
      // Self-introspection: `KhySelf` is risk:'safe' + isReadOnly()===true, so it
      // carries NO write channel and is legal in a read-only profile
      // ([DESIGN-AGENT-002] A2-2 forbids write channels here, not read-only
      // self-knowledge). It must be visible because the system prompt actively
      // instructs the model to call it ("调 KhySelf(action:self_audit_verify) 取
      // 逐项证据" — selfAuditRegistry.formatForSystemPrompt) and to find its own
      // source via KhySelf(action:location). Without this grant, the Claude
      // direct path (claudeAdapter.buildDirectToolDefs → 'coding') told the model
      // to call a tool that was absent from its list. See [DESIGN-ARCH-153] D2.
      // Granting here covers minimal + everything that `extends` it
      // (coding / analysis / verification).
      'KhySelf',
      'khy_self',
      'self_info',
    ],
  },

  coding: {
    description: 'Development tools: read, edit, execute, test, git',
    extends: 'minimal',
    tools: [
      'editFile',
      'writeFile',
      'scaffoldFiles',
      'scaffold_files',
      'shellCommand',
      'bash',
      'powershell',
      'cmd',
      'MultiEdit',
      'multiEdit',
      'multi_edit',
      'gitStatus',
      'gitDiff',
      'gitCommit',
      // Git 分支族：gitBranch 是**只读**（列分支，risk safe → 自动放行），
      // gitSwitch 是**写操作**（切/建分支，risk medium → 走 L1 确认闸，
      // force 时 isDestructive → L2 红灯）。二者成对：没有 gitBranch 就无从
      // 知道有哪些分支，AI 只能猜分支名或退回裸 shell 命令。
      'gitBranch',
      'gitSwitch',
      // Prefer canonical snake_case names; keep legacy camelCase for compatibility.
      'build_project',
      'run_tests',
      'lint_code',
      'buildProject',
      'runTests',
      'lintCode',
      'compile_file',
      'compileFile',
      'executeCode',
      // Headless browser automation (navigate/click/fill/screenshot/getText/…) so
      // weak (T3) models trimmed to this profile can still drive the web.
      'WebBrowser',
      'web_browser',
      'verify_artifact',
      'verifyArtifact',
      'unpack',
      'projectTemplate',
      'project_template',
      'createDocument',
      'create_document',
      // Image generation (绘图/文生图) + editing (图改图) + video (文生视频) —
      // kept in the coding profile so weak (T3) models, which get trimmed to
      // this profile, can still draw, edit images, and generate video.
      'image_generate',
      'imageGenerate',
      'generate_image',
      'image_edit',
      'imageEdit',
      'edit_image',
      'img2img',
      'video_generate',
      'videoGenerate',
      'generate_video',
      // Computer-use / desktop control (auto-revealed by toolClusterActivation
      // when user intent is desktop). Deferred: hidden until intent-gate fires.
      'ComputerUse',
      'DesktopControl',
      'TerminalCapture',
      // KHY OS bare-metal kernel: deep low-level ops (disk/memory/process/syscall)
      // inside QEMU. Available to coding agents, not just the `full` profile.
      'khyos',
      'KhyOs',
      'kernel_exec',
    ],
  },

  analysis: {
    description: 'Quantitative analysis and financial tools',
    extends: 'minimal',
    tools: ['backtest', 'strategyList', 'optimizeConfig'],
  },

  verification: {
    description: 'Read + execute tools for testing/validation (no file writes)',
    extends: 'minimal',
    tools: [
      'shellCommand',
      'shell_command',
      'bash',
      'powershell',
      'cmd',
      'LSP',
      'lsp',
      'listDir',
      'list_directory',
      'build_project',
      'run_tests',
      'lint_code',
      'buildProject',
      'runTests',
      'lintCode',
      'compile_file',
      'compileFile',
    ],
  },

  explore: {
    description: 'Read-only tools for codebase exploration (search + read only)',
    // [DESIGN-AGENT-002] A2-2: a read-only profile MUST NOT carry any write
    // channel. Bash was removed here because it can write files (redirection,
    // `sed -i`, `tee`) and mutate repo/system state (`git add`, `npm install`) —
    // the prompt-level "never use Bash for mkdir/rm/..." was unenforced text.
    // Roles that genuinely need to run commands (verify: build/test) must be
    // granted `verification` explicitly, not inherit it from `explore`.
    tools: [
      'readFile',
      'Read',
      'read_file',
      'glob',
      'Glob',
      'grep',
      'Grep',
      'search',
      'toolSearch',
      // Read-only self-knowledge: an explorer that cannot locate khy's own source
      // dir or command catalog guesses names and hunts its own files in the user's
      // cwd. `explore` does NOT `extends minimal`, so it needs its own entry.
      'KhySelf',
      'khy_self',
      'self_info',
    ],
  },

  research: {
    description: 'Read-only local investigation plus live web research (no shell or writes)',
    // `search` is the local market/security directory tool, not web search. Keeping
    // it out of this profile prevents a researcher from substituting it for WebSearch.
    tools: [
      'readFile',
      'Read',
      'read_file',
      'glob',
      'Glob',
      'grep',
      'Grep',
      'WebSearch',
      'webSearch',
      'WebFetch',
      'webFetch',
      'toolSearch',
      'KhySelf',
      'khy_self',
      'self_info',
    ],
  },

  // Atomic core — the default surface for a NORMAL turn.
  //
  // Why this exists: the main chat path (`effectiveToolSurface._computeGovernedDefs`)
  // used to hand the model the whole registry (~200 defs, ~59k tokens/turn). The
  // token problem was already papered over by `toolTableBudget.trimToBudget`, but
  // that trims by REGISTRY ORDER — an arbitrary cut, not a semantic one, so which
  // 25 of 191 tools survived depended on load order. This profile names the set
  // explicitly so the cut is a decision instead of an accident.
  //
  // Design constraints (all verified against the live registry, not guessed):
  //   - Every name below resolves to a real registry entry; case twins
  //     (Glob/glob, Grep/grep, WebSearch/webSearch, PowerShell/powershell) are
  //     both listed because `getToolDefinitions`' normalizing dedup collapses
  //     them to one def — listing only one would depend on iteration order.
  //   - `toolSearch` is here and must stay: it is the escape hatch that makes the
  //     cut recoverable. `toolTableBudget.priorityOf` already treats it as
  //     keep-at-any-cost; without it a trimmed list is a permanent capability loss.
  //   - NO tool is renamed and no `action` umbrella is introduced here. Folding
  //     git/task/fs-edit families into one parameterized tool looks attractive but
  //     silently bypasses the guard regexes in `services/tool/toolGuards.js` and
  //     `toolUseLoopCore.js` (they enumerate the old names verbatim, and no test
  //     goes red when they stop matching), and collapses tools that span
  //     risk:'safe' → risk:'high' into a single risk value. Deferred.
  //   - `shouldDefer: true` + 已有专属意图簇的工具**不进**核心集（WebBrowser / REPL /
  //     LSP / compile_file）：它们本来的设计就是"按需揭示"，而 toolClusterActivation
  //     各有对应簇（web-browse / repl-eval / lsp / compile），一轮就能带回来。放在
  //     常驻集里与 shouldDefer 自相矛盾，还白占 1.4K+ token。
  //   - `WebSearch` 收、`webSearch` 不收：两者归一化同名，`getToolDefinitions` 的
  //     `_normalize` 去重只留先加载的那个；小写那个是 shouldDefer 的孪生体，写进
  //     allow-list 只会让人以为两个都在场。
  //   - `createTool` 在表里但常不在场：它的 `isEnabled()` 要求元工具系统启用，
  //     未启用时被注册表正确排除（不是漏收）。
  //
  // Measured (2026-11-25, live registry): 46 declared names → 42 defs on the wire
  // / 17,652 tokens, vs 200 defs / 62,704 tokens unfiltered. The budget trim drops
  // ZERO of them — see `effectiveToolSurface.isAlwaysOnCore` for why that matters.
  //   - git WRITE ops (gitCommit/gitSwitch/gitPush/gitClone) are deliberately
  //     excluded: they are revealed on demand, not carried by default.
  //   - 2026-11-26 (BP4): +3 memory tools → 49 declared names / 45 defs /
  //     18,540 tokens (+888). This set is NOT budget-trimmed (priority 0), so
  //     every name appended below is resident tokens on every normal turn —
  //     the price is paid deliberately, see the memory block's own note.
  atomic: {
    description:
      'Atomic core: one canonical tool per capability + composition primitives (default for normal turns)',
    tools: [
      // ── read / write / search ───────────────────────────────────────
      'Read',
      'Write',
      'Edit',
      'MultiEdit',
      'replaceAtLocation',
      'Glob',
      'glob',
      'Grep',
      'grep',
      'ListDir',
      'search',
      // ── execution ───────────────────────────────────────────────────
      'shellCommand',
      'bash',
      'powershell',
      'PowerShell',
      'cmd',
      'executeCode',
      // BashOutput 是 shouldDefer + monitor 意图簇工具，常驻会让弱模型把它当成
      // Bash 用（传 command 而非 bash_id）后空转。按需召回，不进常驻集。
      'KillShell',
      // ── network ─────────────────────────────────────────────────────
      'WebFetch',
      'WebSearch',
      'httpRequest',
      // ── composition primitives (how complex tasks get assembled) ────
      'Agent',
      'Workflow',
      'toolSearch',
      'createTool',
      'Batch',
      // ── interaction / progress ──────────────────────────────────────
      'AskUserQuestion',
      'TodoWrite',
      'Skill',
      'DiscoverSkills',
      'KhySelf',
      // ── engineering loop ────────────────────────────────────────────
      'build_project',
      'run_tests',
      'lint_code',
      'verify_artifact',
      'unpack',
      // ── git (READ-ONLY family only) ─────────────────────────────────
      'gitStatus',
      'gitDiff',
      'gitLog',
      'gitBlame',
      'gitBranch',
      // ── task board ──────────────────────────────────────────────────
      'TaskCreate',
      'TaskGet',
      'TaskList',
      'TaskUpdate',
      // ── memory (the WRITE side has to be resident, not recallable) ────
      // Why these three are pinned here instead of being left to the recall
      // path: this profile is the DEFAULT surface of a normal turn, and until
      // now the write half of memory was withheld from it entirely — SaveMemory
      // and SaveInstruction resolved to `isAlwaysOnCore() === false` and were
      // reachable only through the `# Additional Tools` recall block, i.e. the
      // model had to already guess that a "save memory" capability existed
      // before it could ask for it. A tool the model cannot see is a tool it
      // never calls, so "remember this" silently degraded into prose that
      // nobody persisted.
      //
      // All three travel together on purpose: SaveInstruction (rules) and
      // SaveMemory (facts) are the two write entry points, and
      // LocalMemoryRecall is their read-back counterpart. Keeping recall
      // without the writers would let the model read a store it can never
      // grow, which is the exact asymmetry the memory visibility spec calls
      // out ([DESIGN-MEM-008]).
      //
      // Cost, stated honestly: the block above records that this set is NOT
      // budget-trimmed (priority 0 in `toolTableBudget.priorityOf`), so these
      // three names are resident tokens on every normal turn — measured
      // +888 tokens (SaveMemory 405 / SaveInstruction 287 / LocalMemoryRecall
      // 199) for 17,652 → 18,540. If that price is ever judged too high the
      // correct fix is shrinking the schemas or the hand-maintained tail, not
      // handing the core set back to the volume-based trim.
      'SaveMemory',
      'SaveInstruction',
      'LocalMemoryRecall',
    ],
  },

  full: {
    description: 'All available tools (default)',
    tools: null, // null = no filtering
  },
};

// ── Resolved cache (profile → Set<string>) ─────────────────────────

const _resolved = new Map();

// Legacy profile names to canonical tool names.
const LEGACY_TOOL_NAME_ALIASES = Object.freeze({
  buildProject: 'build_project',
  runTests: 'run_tests',
  lintCode: 'lint_code',
  verifyArtifact: 'verify_artifact',
});

const ROLE_PROFILES = Object.freeze({
  explore: 'explore',
  planner: 'explore',
  audit: 'explore',
  reading: 'explore',
  map: 'explore',
  research: 'research',
});

function getProfileForRole(role) {
  if (typeof role !== 'string') {
    return null;
  }
  return ROLE_PROFILES[role.trim().toLowerCase()] || null;
}

/**
 * Resolve a profile's full tool list (following extends chain).
 * @param {string} profileId
 * @returns {Set<string>|null}  null means "all tools"
 */
function _resolve(profileId) {
  // Cache only KNOWN profiles: an unknown id must never be memoized, and must
  // never resolve to "all tools". Fail-closed per [DESIGN-AGENT-002] A2-3.
  if (typeof profileId === 'string' && _resolved.has(profileId)) {
    return _resolved.get(profileId);
  }

  const profile = PROFILES[profileId];
  if (!profile) {
    // Default deny: an unknown profile grants NOTHING (empty set), never
    // everything. Callers that intend full access must pass 'full' explicitly.
    return new Set();
  }

  if (profile.tools === null) {
    _resolved.set(profileId, null);
    return null;
  }

  const set = new Set(profile.tools);
  // Add canonical names for legacy aliases to avoid profile miss and tool starvation.
  for (const name of profile.tools) {
    const canonical = LEGACY_TOOL_NAME_ALIASES[name];
    if (canonical) {
      set.add(canonical);
    }
  }

  // Resolve extends chain
  if (profile.extends) {
    const parent = _resolve(profile.extends);
    if (parent) {
      for (const name of parent) {
        set.add(name);
      }
    }
  }

  _resolved.set(profileId, set);
  return set;
}

// ── Public API ─────────────────────────────────────────────────────

/**
 * Get the list of tool names allowed by a profile.
 * @param {string} profileId  One of: minimal, coding, analysis, verification, explore, research, atomic, full
 * @returns {string[]|null}   null means all tools are allowed (only for `full`);
 *                            an unknown profile returns [] (deny-all, not allow-all)
 */
function getProfileTools(profileId) {
  if (profileId === 'full') {
    return null;
  }
  const set = _resolve(profileId);
  return set ? [...set] : [];
}

/**
 * Filter a tools Map by profile.
 * @param {Map<string, object>} toolsMap
 * @param {string} profileId
 * @returns {Map<string, object>}  Filtered map (or original if full)
 */
function filterToolsByProfile(toolsMap, profileId) {
  // Only an EXPLICIT 'full' (or omitted profile) means "all tools". An unknown
  // profile name is a configuration error, NOT a licence for full access
  // ([DESIGN-AGENT-002] A2-3: authorization must never fail open).
  if (!profileId || profileId === 'full') {
    return toolsMap;
  }

  const allowed = _resolve(profileId);
  if (!allowed || allowed.size === 0) {
    return new Map();
  }

  const filtered = new Map();
  for (const [name, tool] of toolsMap) {
    if (allowed.has(name)) {
      filtered.set(name, tool);
    }
    // Also check aliases
    if (tool.aliases && Array.isArray(tool.aliases)) {
      for (const alias of tool.aliases) {
        if (allowed.has(alias) && !filtered.has(name)) {
          filtered.set(name, tool);
          break;
        }
      }
    }
  }
  return filtered;
}

/**
 * List all available profile IDs and their descriptions.
 * @returns {Array<{id: string, description: string, toolCount: number|string}>}
 */
function listProfiles() {
  return Object.entries(PROFILES).map(([id, p]) => ({
    id,
    description: p.description,
    toolCount: p.tools === null ? 'all' : _resolve(id)?.size || 0,
  }));
}

module.exports = { getProfileTools, filterToolsByProfile, getProfileForRole, listProfiles, PROFILES };
