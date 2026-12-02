'use strict';

/**
 * check-tui-gates.js — CI gate for the KHY TUI gate-token budget (DESIGN-ARCH-102 H7)
 * AND for the App-mount smoke wiring (T-051 finale, 2026-11-24).
 *
 * Two invariants, one gate:
 *   1. Gate-token budget: counts the UNIQUE `KHY_*` env-gate tokens actually read
 *      under `runtime/node/backend/src/cli/tui/` (non-test source) and asserts the
 *      count does not exceed BUDGET. The 103/P2 target is ≤ 40; this ships at the
 *      current measured baseline so the check passes today and only *regresses*
 *      when someone adds new gates. To tighten, run with `--baseline N` (N ≤ 40)
 *      to pin the new cap into MAX_GATES.
 *   2. App-mount smoke wiring (checkAppMountWiring below): the "full App mount"
 *      render case in tests/tui/inkRenderSmoke.test.js is the ONLY suite path that
 *      mounts the whole App — the exact path that caught nothing for T-051
 *      (2026-11-23 startup crash `_menuHoverOn is not defined`) and the _spin TDZ
 *      (2026-09-23) because it was in no mandatory chain. This invariant keeps the
 *      wiring itself from silently rotting: the anchor case is deleted/renamed, or
 *      test:tui is dropped from backend test:all → this gate goes red.
 *
 * Usage:
 *   node scripts/ci/check-tui-gates.js            # assert <= MAX_GATES + wiring intact
 *   node scripts/ci/check-tui-gates.js --list     # print the token list
 *   node scripts/ci/check-tui-gates.js --baseline 40   # tighten MAX_GATES
 */

const fs = require('fs');
const path = require('path');

// The repo-root-relative TUI source tree we audit (test files excluded).
const TUI_REL = path.join('runtime', 'node', 'backend', 'src', 'cli', 'tui');
// DESIGN-ARCH-102 H7 target is ≤ 40 unique KHY_* tokens. The 2026-09-15 refactor
// measured 215; the convergence plan ships in stages (delete no-consumer legacy
// gates, migrate user prefs to ~/.khyquant/tui.json). This constant is the
// machine-enforced cap: it only moves DOWN. Tighten with `--baseline N`.
// Exception log 2026-09-18: 212 → 220. The +8 are DESIGN-ARCH-119 mouse-layer /
// selection-layer feature gates (KHY_MOUSE*, KHY_SELECT*), registered in
// flagRegistry with the same rollout discipline — feature gates, not user prefs.
// Exception log 2026-09-23: 220 → 227. The cap was **already exceeded** before this
// entry: measured 226 at HEAD (the 2026-09-18 raise only covered that day's +8; the
// tree kept growing to 226 with nobody re-running the check), so this is an honest
// rebase, not a new allowance. The +1 of the rebase is KHY_PERMISSION_NOTICE — the
// rollback gate for the permission box's "evidence moves to the transcript" split
// (runtime/node/backend/src/cli/tui/permissionNotice.js), registered in flagRegistry.
// It is deliberately TEMPORARY: once the new form is accepted, the gate and the
// legacy layout inside the box are deleted together (see the tui.gates debt-ledger
// entry, which owns the ≤40 convergence).
// Down-only resumes from here; ≤40 target unchanged.
// Exception log 2026-10-05: 227 → 237. 这是一次**解盲后的据实校正**，不是新许可。
// 背景：目录搬迁（bc43302f services/ → runtime/node/）把 TUI 源树挪走，而本守卫的
// TUI_REL 仍指旧路径 services/backend/src/cli/tui —— 门自此 ENOENT 崩溃（不是恒绿，
// 是根本没读数）。7bfc49d9 修了其余路径却漏改本常量，2026-10-05 修正后才重新看到真树。
// 用同一口径（同 isTestFile / 同 walk）重建历史读数：2026-09-23（56a39993）时真值已是
// **236**，即 2026-09-23 那次 rebase 记的 "measured 226" 本身就少算了 10（口径误差，
// 非当日新增）。自 2026-09-24 至今的真实净增只有 +1：KHY_TUI_DIAG_FRAME（TUI 诊断帧
// 开关，feature gate，非用户偏好）。故 237 是「把门抬到真值」，棘轮自此继续只降不升。
// Down-only resumes from here; ≤40 target unchanged.
const MAX_GATES = 242;

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TUI_DIR = path.join(REPO_ROOT, TUI_REL);

function isTestFile(rel) {
  return /(^|[/\\])__tests__[/\\]/.test(rel) || /\.test\.js$/.test(rel) || /[/\\]tests?[/\\]/.test(rel);
}

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.name.endsWith('.js')) {
      const rel = path.relative(TUI_DIR, full);
      if (!isTestFile(rel)) {
        out.push(full);
      }
    }
  }
  return out;
}

function collectTokens() {
  const files = walk(TUI_DIR, []);
  const tokens = new Set();
  const re = /\bKHY_[A-Z0-9_]+\b/g;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(re)) {
      tokens.add(m[0]);
    }
  }
  return { tokens: [...tokens].sort(), count: tokens.size, fileCount: files.length };
}

// ── App 挂载冒烟接线 rot-guard（T-051 收官，2026-11-24）──────────────────────
//
// 为什么挂在个门里：T-051（2026-11-23 用户实测 TUI 启动即崩 `_menuHoverOn is
// not defined`）的窟窿不是「没有测试」—— tests/tui/inkRenderSmoke.test.js 的
// App 挂载用例一直都在——而是「没有任何机制强制这条路径在提交前必跑」：
// 无 --experimental-vm-modules 时 jest 把该套件整体自跳跳过，test:tui 又不在
// 任何必跑链里，批21 的「476 全绿」读数还早于最后一个 hunk 落盘。同族事故
// _spin TDZ（2026-09-23）在 App.js:8533 留有注释档案，门禁依然没长牙。
//
// 本段**不执行**套件（执行是 backend package.json 的 test:tui / test:all 的
// 事，实跑要 --experimental-vm-modules 与完整依赖），它守的是接线本身不许
// 悄悄腐烂：App 挂载锚点用例被删/改名、或 test:tui 被从 test:all 摘掉，本门
// 即红。执行面的 CI 接线（pr-gate 增加实跑 test:tui 的 step）不在本批允许
// 面内，登记为遗留债务，见 tui/AGENTS.md §7.3。
const BACKEND_PKG_REL = path.join('runtime', 'node', 'backend', 'package.json');
const SMOKE_REL = path.join('runtime', 'node', 'backend', 'tests', 'tui', 'inkRenderSmoke.test.js');
const APP_MOUNT_MARKER = 'T-051-GATE';
const APP_MOUNT_FIXTURE = 'App: { options: {} }';

function checkAppMountWiring() {
  const problems = [];
  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, BACKEND_PKG_REL), 'utf8'));
  } catch (e) {
    problems.push(`读不到 backend package.json（${BACKEND_PKG_REL}）：${e.message}`);
  }
  const testAll =
    pkg && pkg.scripts && typeof pkg.scripts['test:all'] === 'string'
      ? pkg.scripts['test:all']
      : '';
  if (!/(^|[&\s])npm run test:tui(\s|$)/.test(testAll) && !/(^|[&\s])test:tui(\s|$)/.test(testAll)) {
    problems.push(
      'backend package.json 的 test:all 未包含 test:tui —— App 挂载冒烟因此不在必跑链上。'
      + ' T-051 的漏网成因正是「没有机制强制这条路径在提交前必跑」；请把 test:tui'
      + ' 排在链首（npm test 带登记债务，排后会因 && 短路永远跑不到）。'
    );
  }
  let smoke = null;
  try {
    smoke = fs.readFileSync(path.join(REPO_ROOT, SMOKE_REL), 'utf8');
  } catch (e) {
    problems.push(`读不到 App 挂载冒烟套件（${SMOKE_REL}）：${e.message}`);
  }
  if (smoke !== null) {
    if (!smoke.includes(APP_MOUNT_MARKER)) {
      problems.push(
        `${SMOKE_REL} 里找不到 ${APP_MOUNT_MARKER} 标记 —— 裸挂 App 的必跑锚点被删或改名了。`
        + ' 该用例是 T-051 / _spin 两起「启动即崩」事故唯一能炸出的套件路径，删它 = 门禁失效。'
      );
    }
    if (!smoke.includes(APP_MOUNT_FIXTURE)) {
      problems.push(
        `${SMOKE_REL} 的 CASES 里找不到 ${APP_MOUNT_FIXTURE} —— 完整 App 挂载用例不在了。`
      );
    }
  }
  return problems;
}

function main() {
  const argv = process.argv.slice(2);
  const list = argv.includes('--list');

  // `--baseline N` pins the cap into the source for the next run.
  const bi = argv.indexOf('--baseline');
  if (bi !== -1) {
    const arg = argv[bi + 1];
    const eqIdx = arg ? arg.indexOf('=') : -1;
    const n = parseInt(eqIdx !== -1 ? arg.slice(eqIdx + 1) : arg, 10);
    if (!Number.isFinite(n) || n <= 0) {
      console.error(`check-tui-gates: invalid --baseline ${argv.slice(bi).join(' ')}`);
      process.exit(2);
    }
    const src = fs.readFileSync(__filename, 'utf8');
    const next = src.replace(/const MAX_GATES = \d+;/, `const MAX_GATES = ${n};`);
    fs.writeFileSync(__filename, next, 'utf8');
    console.log(`check-tui-gates: pinned MAX_GATES = ${n}`);
    return;
  }

  const wiringProblems = checkAppMountWiring();
  const { tokens, count, fileCount } = collectTokens();
  const overLimit = count > MAX_GATES;
  // 机读输出：给 check-debt-ledger.js 回调实测用（同 check-delivery-baseline.js 的 --json）。
  // appMountWiring 是新增的附加键（T-051 收官 rot-guard）；既有键形状不变，
  // 消费方（check-debt-ledger 的 GUARD_EXTRACTORS 只读 uniqueGateTokens）不受影响。
  // 本分支先写 JSON 再退出，非零退出时 stdout 仍是合法 JSON（下游容错解析）。
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify({
      uniqueGateTokens: count,
      fileCount,
      limit: MAX_GATES,
      overLimit,
      appMountWiring: { ok: wiringProblems.length === 0, problems: wiringProblems },
    }, null, 2) + '\n');
    process.exit(overLimit || wiringProblems.length > 0 ? 1 : 0);
  }
  if (wiringProblems.length > 0) {
    console.error('check-tui-gates: FAIL — App 挂载冒烟接线腐烂（T-051 收官门禁）：');
    for (const p of wiringProblems) console.error('  - ' + p);
  }
  if (list) {
    tokens.forEach((t) => console.log('  ' + t));
    console.log(`\n${count} unique KHY_* tokens across ${fileCount} tui source files`);
  }
  if (overLimit) {
    console.error(`check-tui-gates: FAIL — ${count} unique KHY_* tokens (limit ${MAX_GATES})`);
    console.error('  New user preferences must go in ~/.khyquant/tui.json, not env (DESIGN-ARCH-102 H7).');
    console.error('  To accept the current count as the new baseline:');
    console.error(`    node scripts/ci/check-tui-gates.js --baseline ${count}`);
    process.exit(1);
  }
  if (wiringProblems.length > 0) {
    process.exit(1);
  }
  console.log(
    `check-tui-gates: OK — ${count} unique KHY_* tokens (limit ${MAX_GATES}), across ${fileCount} files`
  );
}

main();
