#!/usr/bin/env node
/**
 * 仓库层级/结构守卫 —— [DESIGN-LAY-005] 仓库层级板块规范 的强制执行者。
 *
 * Usage:
 *   node core/scripts/ci/check-repo-layout.js
 *   node core/scripts/ci/check-repo-layout.js --strict-warnings
 *   node core/scripts/ci/check-repo-layout.js --promote=root-whitelist,docs-index-first,layer-registry
 *   node core/scripts/ci/check-repo-layout.js --list=cross-layer-require,unresolved-require
 *   node core/scripts/ci/check-repo-layout.js --update-baseline
 *
 * 与 check-change-safety.js 共用一套 finding 形态（id / severity / --promote /
 * --strict-warnings / 未知 id 退 2）。本脚本刻意**全仓扫描**而非 --changed：
 * 层级是仓库的全局属性，只看改动集会漏掉「别人搬走了索引文件」这类破坏。
 *
 * 真源关系（改本脚本必须同步改文档，否则守卫与规范会各说各话）：
 *   - 层级清单 L0-L6 与横切层  → docs/10_规范/DESIGN-LAY/[DESIGN-LAY-005] 仓库层级板块规范.md 第一节
 *   - 根目录封闭白名单          → docs/08_MGMT_项目管理/MGMT-STD/[MGMT-STD-001] 项目文档结构与索引铁律规范.md 第 1.3 条
 *   - 影子数据目录（根 + 子目录）→ CLAUDE.md §二 B8（章程原文：禁止在仓库根**或任何子目录**造 .khy/.khyos/.khy-runtime）
 *   - docs/ 索引首位铁律        → 同上 第 2.1/2.2 条与 CP-5
 *   - 任务入口命名与「每个入口须有脚本」→ [DESIGN-LAY-005] 第五节
 *   - 五域依赖方向 (domain-direction)   → docs/10_规范/registry/DOMAIN-DEPS.json（判据真源 [RESEARCH-018] §4 C-7）
 *   - 功能单元缺件 (functional-unit)     → 同上 §4 C-4 与 §2.3 模板，扫描范围取该表的 D2 roots
 *   - 源码入口缓冲 (entry-buffer)        → 同上 §4 C-5 与 §3 P5，范围/缓冲区/manifest 名取该表的 _entry_buffer 块
 *
 * HOW-TO-EXTEND（给维护者/小模型）：
 *   新增一条规则 = ①写一个 checkXxx(findings) 函数；②把 finding id 加进 ALL_FINDING_IDS；
 *   ③若是 warning-with-baseline 型，把 id 加进 BASELINE_IDS 并在 baseline json 里补一项；
 *   ④在 core/scripts/tests/check-repo-layout.test.js 补用例。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const repoRoot = process.env.KHY_REPO_LAYOUT_ROOT
  // 仅供 core/scripts/tests/check-repo-layout.test.js 指向临时 fixture 仓库使用。
  // 规则逻辑必须能脱离本仓库当时的真实状态被验证，否则「基线一改测试就绿」。
  ? path.resolve(process.env.KHY_REPO_LAYOUT_ROOT)
  : path.resolve(__dirname, '..', '..', '..');
const args = process.argv.slice(2);
const strictWarnings = args.includes('--strict-warnings');
const updateBaseline = args.includes('--update-baseline');
// --approved-by <人>：刷新棘轮基线必须有人点头（2026-11-27 加）。
//
// 为什么加这个闸：`--update-baseline` 的实现是**全量重写**所有 BASELINE_IDS
// 的计数（见下方 updateBaseline 分支），不是只更新变动的那一项。
// 于是「修掉 1 处违规 → 跑一次 --update-baseline」会把另外 9 个 metric
// 一起刷成当前值——包括那些正在腐化的。而原实现**不要求任何批准**，
// 这就是"基线可被悄悄放宽"的技术入口：连跑两次，什么都能被合法化。
//
// 判据要放在会执行的地方，不放在人的记忆里——与 version-mode.js 的
// --approved-by 硬闸同一思路（见 core/scripts/release/version-mode.js:171-187）。
//
// 刷基线的正当理由只有一种：**这次真的修掉了违规**。
// "想让 CI 变绿"不是理由。
const approvedByIndex = args.indexOf('--approved-by');
const baselineApprovedBy = approvedByIndex === -1
  ? ''
  : String(args[approvedByIndex + 1] || '').trim();
// 机读输出：给 check-debt-ledger.js 回调实测用（它此前只能信台账里手抄的 measured）。
const jsonMode = args.includes('--json');
const promotedIds = new Set(
  args
    .filter(arg => arg.startsWith('--promote='))
    .flatMap(arg => arg.slice('--promote='.length).split(','))
    .map(id => id.trim())
    .filter(Boolean)
);

const BASELINE_PATH = path.join(repoRoot, 'core', 'scripts', 'ci', 'repo-layout-baseline.json');

// git 调用失败的原因（首次失败时记下）。空串 = git 一直正常。
// 有值即表示本次扫描有 metric **没测成**——那些 metric 不写 counts，且守卫亮红。
let gitFailure = '';

// --list=<id,id>：把这些 finding 的**全量**清单打出来（默认只打前几条预览）。
// 修存量违规时需要完整名单，翻 CI 日志比重跑一次便宜。
const listIds = new Set(
  args
    .filter(arg => arg.startsWith('--list='))
    .flatMap(arg => arg.slice('--list='.length).split(','))
    .map(id => id.trim())
    .filter(Boolean)
);

const ALL_FINDING_IDS = new Set([
  'root-whitelist',
  'root-shadow-dir',
  'shadow-dir-subtree',
  'root-junk',
  'root-uncatalogued',
  'docs-index-first',
  'layer-registry',
  'layer-registry-stale',
  'dangling-task',
  'cross-layer-require',
  'unresolved-require',
  'docs-index-complete',
  'extension-contract',
  'extension-id-hardcode',
  'extension-path-drift',
  'domain-direction',
  'functional-unit',
  'entry-buffer',
  // S1 observer (PROCESS-008): project dossier drift, advisory only.
  'profile-drift',
]);

// 这几条是「已知违规存量 + 只降不升」型：超过基线才升为 error。
const BASELINE_IDS = new Set([
  'dangling-task',
  'cross-layer-require',
  'unresolved-require',
  'docs-index-complete',
  'extension-contract',
  'extension-id-hardcode',
  'extension-path-drift',
  'domain-direction',
  'functional-unit',
  'entry-buffer',
]);

// ── 层级清单（真源 [DESIGN-LAY-005] 第一节）────────────────────────────────
//
// ★ 2026-10-15：**键一律是仓库根相对路径**，不再是「层名」。
// 此前键写的是层名（`kernel`/`platform`/`services`/`software`/`extensions`/`tools`/
// `packaging`/`_source`/`evidence`），而方案 P 已把这九个目录全部物理化搬走，
// 键却一个没跟 —— 于是 `checkLayerRegistry` 只查「磁盘上多出来的顶层目录」，
// 这批「名册有、磁盘无」的死键**一个都不报**，规则在真正该响的地方全程静默
// （同类事故在本文件里有两处前科：WORKSPACE_ROOTS 与 CROSSLAYER_SEARCH_PATHS，
// 各自因写死旧路径让整条规则恒为 0 = 假绿）。
// 键改成真实落点后，同一张表既回答「磁盘上多出来的是什么」（取路径首段），
// 也回答「名册登记的还在不在」（`layer-registry-stale` 直接 stat 每个键）。
const LAYERS = {
  'core/runtime/boot/kernel': 'L0 手写 OS 内核',
  'core/runtime/substrate/platform': 'L1 Python 启动器 + 共享包 + 交付',
  'core/runtime/node': 'L2 Node 运行时，全部业务逻辑',
  'desktop': 'L3 平台自带桌面端（从 apps/khyos-desktop 搬到顶层 desktop/）',
  'terminal': 'L2 终端产品面（CLI/TUI 入口）',
  'apk': 'L4 手机 App',
  'web': 'L4 Web 管理前端',
  'core/delivery/channel': 'L4 跑在平台之上的内置应用（khyquant / akshare 等）',
  'core/delivery/extension': 'L5 内置拓展，随主包分发',
  'core/delivery/extension/tools': 'L6 独立开发者工具',
  'core/runtime': 'D1 运行时域',
};
// 横切层：服务于所有层，不参与依赖判定（真源同上 第 1.2/1.4 节）。键同样是真���落点。
const CROSSCUTTING = {
  'docs': '全部文档',
  'works': '仓库本机数据根（works/data；gitignore 本机态，DATA-LOCATIONS roots 的真源落点）',
  'core/scripts': '工程任务脚本',
  // 打包清单与板块切分。物理落点是 core/works/ship（modules.json / npm 清单 / installer），
  // 与 DOMAIN-DEPS.json `_roots_reconciliation._applied` 的「D4 packaging → core/works/ship」
  // 同批对齐（域归属仍登记 D4，理由见该文件 _packaging_divergence）。
  'core/works/ship': '打包清单与板块切分（方案 P：顶层 packaging/ → core/works/ship）',
  // 运行时横切（与上面几项的「工程横切」不同类，但同样「服务于所有层、不参与依赖
  // 判定」，故登记在同一张表；真源 [DESIGN-LAY-005] 第 1.2 节）：
  // 多端入口的**真源数据**——有哪些端、入口在哪、怎么起、怎么构建。
  // 它必须待在根：Python 启动器、Node CLI、脚本与文档都要按路径读同一份表，
  // 埋进任何一层的实现目录都会让其余读取方绕路或触碰禁止边。实现（含
  // child_process）仍在 L2 `core/runtime/node/backend/src/services/entrypoints/`。
  // 规范 [DESIGN-ARCH-117]。
  'core/works': '工程产物区（build/ 下含 git 钩子 core/works/build/githooks），',
  'core/entries': '多端入口真源数据（端矩阵 entries.json + 人读地图 + 跨平台入口壳）',
  // 品牌/吉祥物/壁纸资产（根级例外，[DESIGN-LAY-005] §1.4 登记在册）：出图工具
  // 直落根目录、9 个 PNG 被 [DESIGN-ARCH-203]/[DESIGN-ARCH-206]/[DESIGN-LAY-008]
  // 等 5 处已跟踪文件按路径引用，搬走即断链，故登记保留而非迁移。
  // 软著登记底档（真源 [DESIGN-IP-001] C-E4，2026-09-28 由人拍板改为入库；层级登记见
  // [DESIGN-LAY-005] 第 1.2 节）。原登记为根级 `evidence/`，2026-10-02 随 B 档迁入
  // core/works/record/evidence/ —— 读取方本就横跨 L0（kernel 手写层原创规模）、L1/L2
  // （启动器与业务逻辑的开发过程存证）、L3/L4（界面截图）与横切（docs/ 设计决策、
  // core/scripts/evidence/ 采集器），落进 core/works/record/ 与 core/works/record/ai 并排后，
  // 这些引用一律变成同一条路径上的邻接读取。
  // 内容只有两类：人写的说明文档 + 由 core/scripts/evidence/*.js 从仓库实测数据派生的 JSON 与图片。
  'core/works/record/evidence': '软著登记底档（人类贡献与原创性证据：说明文档 + 实测数据 JSON + 图片；2026-10-02 迁入 core/works/record/）',
  // 根级例外目录（真源 [DESIGN-LAY-005] 第 1.4 节）：不属 L0-L6，也不属
  // core/scripts/core/works/ship/docs 这类工程横切，是历史遗留的根级实体，登记在册以免
  // 每次都被 layer-registry 判违规。
  // tests 已迁 docs/05_TEST_测试/tests-debt/（B档 2026-10-02，§22 施工单）；deploy 已迁 core/works/deploy/。
  // 只收**交付物**；过程态工具（探针/扫描脚本/未接线原型）落 .khyos/，判据真源
  // [DESIGN-LAY-002] §3.1（2026-09-29 分流，此前两类混住，见该节表格）。
  // 注：原 `'_产物'` 死指针已随该根目录溶解（2026-09-27）移除——保留会让守卫在
  // 有人重建 `_产物/` 时静默放行（Q1′/Q-1 顺带修）。
  // deploy 已迁 core/works/deploy/（B档 2026-10-02）。
  // patches 已迁 core/works/patches/（B档 §22 R5，pnpm patchedDependencies 同批重指，2026-10-02）
  //
  // 注：原 `_source` 键（加密源码快照与恢复说明）于 2026-10-15 删除，**不是**改指。
  // 它是 [DESIGN-LAY-002] §8 第 ③ 条已裁定为「已废弃登记」的幻影——磁盘上从未存在，
  // 全仓无一处落点，故没有「真实落点」可指；给它硬造一个落点（如 works/source/）只会
  // 把一条无内容的登记包装成合规。该条的清除要求「ARCH-068 §1.2 表格 + 守卫 CROSSCUTTING
  // + baseline」三处同改，本批完成了守卫与 [DESIGN-LAY-005] §1.2 两处，
  // [DESIGN-ARCH-068]（已被 LAY-005 取代的旧版同名规范）与 repo-layout-baseline.json
  // 两处待人拍板后同批清理，见本次交付的 risks。
};
// 构建/打包工具在仓库根生成的目录，不是源码层。保持封闭集合，新增项须有对应忽略规则。
// out：electron-builder / vite 的构建产物根（2026-11-20 实测落过空目录，layer-registry 报警）。
const GENERATED_TOP_LEVEL_DIRS = new Set(['build', 'dist', 'dist-electron', 'out', 'khy_os.egg-info']);

// ── 根目录白名单（真源 [MGMT-STD-001] 第 1.3 条，封闭、严禁扩张）──────────────
// 说明性文件白名单：README 及其语言变体 + 平台/工具链按根路径强制加载的文件。
const ROOT_DOC_WHITELIST = new Set([
  'README.md',
  'LICENSE',
  'LICENSE.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'AGENTS.md',
  'CLAUDE.md',
  'khy.md',
  // 2026-12-09 magpie 借鉴：LESSONS 为工具链按根路径加载的活文档（事故教训 → 毕业进 AGENTS.md），同 khy.md 性质；封闭集合的扩张须有对应真源理由。
  'LESSONS.md',
]);
const README_VARIANT_RE = /^README(?:\.[A-Za-z-]+)?\.md$/;
// 「说明性文件」的扩展名口径（Q1′/Q-1 补洞）：原来只认 `.md`/`.txt`，一个根级
// `SPEC.rst` / `指南.markdown` / `NOTES.adoc` 会两头漏（规则 1 不看它，根级封闭清单
// 又把它当 contract/localdata 之外的散件）。`.html` **刻意不在列**——根级 html 是
// [LAY-5] 强制的 md 孪生形态，不是待收容的散文档。
const ROOT_DOC_EXT_RE = /\.(?:md|mdown|markdown|mdx|rst|adoc|txt)$/i;

// ── 规则 1b：根目录垃圾签名（CP-1 补充）──────────────────────────────────────
// 规则 1 只扫 `.md`/`.txt` 且只扫**文件**，因此下面这些现场真实落地的残留
// 全部在它视野之外、门禁一路绿着放行（历史 commit dafef34c 曾手工清过一批
// 同类垃圾，说明这是复发问题，必须由门禁兜住而不是靠人记得清）：
//   `1` / `console.log(r))` / `console.log((11441+i)+'`  → 重定向或贴错的截断名
//   `tmp-*.js` / `tmp-*.out` / `tmp-*.txt`（20+ 个）      → 临时探测产物
//   `_flagcheck.txt` / `_gitst.txt` / `_p*.txt`            → 下划线开头的一次性笔记
//   `.coverage` / `.tmp_startup_lines.txt`                 → 构建工具残留
//   `-p/`                                                  → shell 事故目录
//
// 取向是**高精度签名**：只抓「明显是临时/事故产物」的名字，不试图枚举合法根文件
// （那需要一个封闭白名单 —— 属方案文档 Phase 2，可随时收严）。
const ROOT_JUNK_FILE_RES = [
  /^tmp[-_.]/i, // tmp-x / tmp_x / tmp.x
  /^_/, // _flagcheck.txt / _gitst.txt / _p2.txt
  /^\d+$/, // 1 之类纯数字（重定向事故）
  /^\.(?:tmp|coverage|nyc_output|eslintcache|stylelintcache)/i, // .coverage / .tmp_*
  /[-+]{1,}$/, // 以运算符结尾（命令被行尾截断的痕迹）
  /[(){}'"`\s]/, // 含 shell/jest 元字符：合法仓库文件名不会带这些
];
// 目录只吃更窄的签名：`_产物`/`对齐` 这类是**未登记**（layer-registry 负责），
// 不是垃圾，不能在这里误伤。
const ROOT_JUNK_DIR_RES = [/^-/, /^tmp[-_.]/i, /[(){}'"`\s]/];

function _matchesAny(res, name) {
  return res.some((re) => re.test(name));
}

/** 根目录条目名是否命中垃圾签名。绝不抛。 */
function isRootJunkName(name) {
  try {
    const n = String(name == null ? '' : name);
    if (!n) {
      return false;
    }
    return _matchesAny(ROOT_JUNK_FILE_RES, n);
  } catch {
    return false;
  }
}

/** 从 readdir 结果里挑出垃圾条目名（文件与目录用各自的签名）。绝不抛。 */
function findRootJunkEntries(entries) {
  try {
    if (!Array.isArray(entries)) {
      return [];
    }
    return entries
      .filter((e) => e && typeof e.name === 'string' && e.name)
      .filter((e) =>
        e.isDirectory ? _matchesAny(ROOT_JUNK_DIR_RES, e.name) : isRootJunkName(e.name)
      )
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

// ── 仓库根影子数据目录（B8）───────────────────────────────────────────────
// `.khy` / `.khyos` / `.khy-runtime` 出现在仓库根，只意味着一件事：某处还在用
// cwd 相对的路径写状态。它们不是"用户自己的目录"，是分叉的第二棵状态树。
//
// 历史（这也是为什么单独立一条守卫而不是只写文档）：2026-10-05 ~ 10-11 之间
// 清理过六次，每次归档进 .khyos/housekeeping/<日期>*，每次都复发——因为 10 处
// path.join(process.cwd(), '.khy') 从未被修。2026-10-12 修了那 10 处，才有这个
// 守卫；没有它，第 N 次清理和第 N+1 次复发之间没有任何东西会响。
//
// 合法形态：数据家在 works/data/khy，生态基座在其内的 T1-domains/base。
// （works/data/khyos 兼容联结已于 2026-11-19 摘除——入口脚本不再钉 KHYOS_HOME，
// getBaseHome() 解析器直落 T1-domains/base。）仓库根不应出现任何一个。
const ROOT_SHADOW_DIRS = ['.khy', '.khyos', '.khy-runtime'];

function checkRootShadowDirs(findings) {
  const offenders = [];
  for (const name of ROOT_SHADOW_DIRS) {
    try {
      if (fs.existsSync(path.join(repoRoot, name))) offenders.push(name);
    } catch { /* 探测失败不当成 offenders */ }
  }
  if (offenders.length === 0) return;
  findings.push({
    id: 'root-shadow-dir',
    severity: 'error',
    message: `仓库根出现 ${offenders.length} 个影子数据目录（CLAUDE.md §二 B8）。`,
    detail:
      `删掉它们，并修掉制造它的 cwd 相对写者：${offenders.join(', ')}。`
      + ' 这些目录意味着某处仍在用 process.cwd() 拼数据家路径；正确做法是经 '
      + 'utils/dataHome 解析器（getDataHome / getDataDir / getProjectDataDir）取址。'
      + ' 清理前先确认内容是否需要合并——影子树里可能存着唯一的状态（历史上 heal-audit.jsonl '
      + '与 heal_escalation*.json 都曾只存在于影子树那一侧）。',
    full: offenders,
  });
}

// ── 影子数据目录（子目录面）─────────────────────────────────────────────
//
// B8 的章程原文是「禁止在仓库根（**或任何子目录**）造 .khy / .khyos /
// .khy-runtime」。root-shadow-dir 只查了根，子目录那一面是盲区：实测
// 2026-11-22 core/runtime/node/backend/.khyos（一份测试用 cwd 相对路径造的暂存树）
// 就藏在源码树里，守卫全程不响 —— 规则没被实现，等于没有。
//
// 扫描面：全仓，但跳过三处
//   - node_modules / .git：第三方与仓库元数据，不是本仓的影子树
//   - works/data/khy：数据家本体，章程指定的合法落点；其下的 .khy* 是各域
//     自己的 app home（perf/msg-home/.khyquant 之类），不是影子树
//   - 符号链接 / 目录联接：用户裁决禁用链接，也不该跟进去（防环）
//
// 根级那三个由 root-shadow-dir 负责，这里只报深度 ≥ 1 的命中，不重复。
const SHADOW_DIR_SCAN_SKIP = new Set(['node_modules', '.git']);
const DATA_HOME_REL = 'works/data/khy';

function checkShadowDirsSubtree(findings) {
  const offenders = [];
  const walk = (dir, rel, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // 读不动的目录不当成命中
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (depth >= 1 && ROOT_SHADOW_DIRS.includes(entry.name)) {
        offenders.push(childRel);
        continue; // 影子树内部不再深挖
      }
      if (SHADOW_DIR_SCAN_SKIP.has(entry.name)) continue;
      if (childRel === DATA_HOME_REL) continue;
      walk(path.join(dir, entry.name), childRel, depth + 1);
    }
  };
  walk(repoRoot, '', 0);

  if (offenders.length === 0) return;
  findings.push({
    id: 'shadow-dir-subtree',
    severity: 'error',
    message: `仓库子目录出现 ${offenders.length} 个影子数据目录（CLAUDE.md §二 B8）。`,
    detail:
      `命中：${offenders.join(', ')}。`
      + ' B8 禁止在仓库根（或任何子目录）造 .khy / .khyos / .khy-runtime —— '
      + '它们意味着某处仍在用 process.cwd() 拼数据家路径，在源码树里分叉出第二棵状态树。'
      + ' 正确做法是经 utils/dataHome 解析器（getDataHome / getDataDir / getProjectDataDir）取址；'
      + ' 清理前先确认内容是否需要合并（影子树里可能存着唯一的状态）。',
    full: offenders,
  });
}

function checkRootJunk(findings) {
  const offenders = findRootJunkEntries(
    fs.readdirSync(repoRoot, { withFileTypes: true }).map((e) => ({
      name: e.name,
      isDirectory: e.isDirectory(),
    }))
  );
  if (offenders.length === 0) return;
  findings.push({
    id: 'root-junk',
    severity: 'error',
    message: `根目录有 ${offenders.length} 个临时/事故残留（[MGMT-STD-001] 第 1.3 条，CP-1 补充）。`,
    detail: `删除或收容进 .khy/tmp 后重跑：${offenders.join(', ')}`,
    full: offenders,
  });
}

// ── 跨层深引用（真源 [DESIGN-LAY-005] 第二节禁止边）─────────────────────────
// workspace 根：一个 require 若从文件所在 workspace 根逃出去，就是跨包深引用。
//
// ★ 2026-10-04：本表曾写 `services/backend` / `services/ai-backend` / `tools/deepseek-eyes`。
// 方案P 迁移后这三条**不再匹配任何文件**，而 `workspaceRootOf()` 返回 null 时
// 调用点直接 `continue` —— 于是**整个后端被跳过**：cross-layer-require 与
// unresolved-require 两条规则自迁移起对 backend 完全失明（计数恒 0 = 假绿）。
// 教训：workspace 根清单必须与真实目录一一对应；迁移后要**逐条验证存在性**，
// 不能只看「列表还在」。守护判据见 core/scripts/maintenance/path-integrity.js。
const WORKSPACE_ROOTS = [
  'core/runtime/node/backend',
  'core/runtime/node/ai-backend',
  'web/ai-frontend',
  'core/delivery/channel/khyquant',
  'core/delivery/channel/khyquant/frontend',
  'core/runtime/substrate/platform/packages/shared',
  'core/runtime/substrate/platform/packages/core',
  'core/runtime/substrate/platform/packages/ui-shared',
  'core/runtime/substrate/platform/packages/plugin-sdk',
  'core/runtime/substrate/platform/packages/moonbit-plugin-sdk',
  'core/runtime/substrate/platform/delivery',
  'core/delivery/extension/tools/khy-markdown',
  'core/entries/tools/deepseek-eyes',
  'core/delivery/extension/bridges/khy-trae-bridge',
];

// git 调用结果。ok=false 表示**命令没跑起来**（git 不在 PATH、当前目录不是 git
// 仓库、输出超 buffer 上限……），与「跑起来了但零命中」是两件不同的事。
//
// ★ 2026-11-22：本函数原先 catch 掉一切异常并返回 ''，于是「git 缺席」被当成
// 「git 跑了、零命中」。后果是**假绿**：无 git 环境下 dangling-task /
// cross-layer-require / unresolved-require / extension-id-hardcode 四个 metric
// 全部读成 0 —— 实测真值是 104 / 37 / 0 / 0，基线 101，也就是「dangling-task
// 超基线 3 处」这条**真实回归**在无 git 环境里整个消失，守卫还打印「无结构发现」。
// 下游 check-debt-ledger --remeasure 更把这个假零当成实测读数，据此关闭过台账条目
// （BUG-024）。
//
// 「没测」与「测过是 0」必须分开（规则 10 A2-7：判定失败禁止静默降级为放行）。
// 命令跑不起来时**不算读数**：由规则亮 error，而不是落成 0。
function git(cmdArgs) {
  try {
    const out = cp.execFileSync('git', cmdArgs, {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: true, out };
  } catch (err) {
    // git grep / git check-ignore 的 exit 1 = 零命中，属正常结果，不是故障。
    if (err && err.status === 1) return { ok: true, out: '' };
    if (!gitFailure) gitFailure = String((err && err.message) || err).split('\n')[0];
    return { ok: false, out: '', error: err };
  }
}

// git 跑不起来时的统一口径：报 error（守卫亮红），并且**不写该 metric 的 count**
// —— 缺键即「本次没有读数」，消费方据此判 unmeasurable，而不是拿 0 去跟台账对账。
function reportGitUnavailable(findings, id, what) {
  findings.push({
    id,
    severity: 'error',
    message: `${what} 扫描未成功（git 调用失败：${gitFailure || '未知原因'}）—— 本规则不 fail-open。`,
    detail: '本次该 metric 没有读数（不写 counts），不得当成 0 参与基线对账或台账实测。',
  });
}

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

// ── 规则 1：根目录说明性文件白名单（CP-1）──────────────────────────────────
function checkRootWhitelist(findings) {
  const offenders = fs
    .readdirSync(repoRoot, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .filter(name => ROOT_DOC_EXT_RE.test(name))
    .filter(name => !ROOT_DOC_WHITELIST.has(name) && !README_VARIANT_RE.test(name))
    .sort();

  if (offenders.length === 0) return;
  findings.push({
    id: 'root-whitelist',
    severity: 'error',
    message: `根目录有 ${offenders.length} 个白名单外的说明性文件（[MGMT-STD-001] 第 1.1/1.2 条，CP-1）。`,
    detail: `须收容进 docs/ 对应子目录：${offenders.join(', ')}`,
    full: offenders,
  });
}

// ── 规则 1c：根级实体封闭清单（Q1′/Q-1，[DESIGN-LAY-008] §19）──────────────────
// checkRootWhitelist 只吃 `.md/.txt`，checkLayerRegistry 只吃**目录**——两者之间
// 有洞：一个不属于任何层、又不是说明文档的根级条目（散落的 .bat/.toml/工具目录/
// 本机态目录）会两头都不报。本清单把**每一个根级实体**显式登记其归属（category）、
// 为何留在根（reason）、复审期限（reviewBy），未登记者判 `root-uncatalogued`
// （**S1 观察者档：只记录，warning，不阻断**，[DESIGN-PROCESS-002]）。
// 分类枚举：domain（层级/横切，由 LAYERS/CROSSCUTTING 兜）、contract（CI/构建/打包/
// 入口/配置契约）、tool-retained（按裁决保留的工具目录）、localdata（本机态/git）、
// pending-retire（已裁决退役待删除）。真源 [DESIGN-LAY-008] §21，终局档位 10。
const ROOT_CATALOG = {
  // '.ai' 已迁 core/works/record/ai（B档 W9′，2026-10-02）；生成器 metadata.js aiDir 同批重指。
  'works': { category: 'tool-retained', reason: '工程产物区：git 钩子（core/works/build/githooks）与构建/发布脚本', reviewBy: '2026-12-31' },
  'delivery': { category: 'domain', reason: 'D4 交付与接入域（方案 P 物理化，[DESIGN-LAY-008] §14 / DOMAIN-DEPS _physicalization；LAYOUT-005 同批登记）', reviewBy: '2026-12-31' },
  'apk': { category: 'domain', reason: '产品面：手机 App（从 core/delivery/channel/mobile 搬到顶层 apk/）', reviewBy: '2026-12-31' },
  'desktop': { category: 'domain', reason: '产品面：Electron 桌面端（从 apps/khyos-desktop 搬到顶层 desktop/）', reviewBy: '2026-12-31' },
  'terminal': { category: 'domain', reason: '产品面：终端（CLI/TUI）', reviewBy: '2026-12-31' },
  'web': { category: 'domain', reason: '产品面：Web 管理前端（从 core/delivery/channel/web 搬到顶层 web/）', reviewBy: '2026-12-31' },
  'core': { category: 'domain', reason: 'D1 运行时域 + 工程脚本（core/runtime + core/scripts）', reviewBy: '2026-12-31' },
  '.github': { category: 'contract', reason: 'CI 工作流与模板', reviewBy: '2026-12-31' },
  '.cursor': { category: 'tool-retained', reason: '编辑器规则目录（裁决 D-4 保留）', reviewBy: '2026-12-31' },
  '.clinerules': { category: 'tool-retained', reason: 'Cline 规则目录（裁决 D-4 保留）', reviewBy: '2026-12-31' },
  '.opencode': { category: 'tool-retained', reason: 'OpenCode 配置（裁决留至复审）', reviewBy: '2026-11-15' },
  '.zcode': { category: 'tool-retained', reason: 'ZCode 对照留档（裁决保留）', reviewBy: '2026-12-31' },
  '.workbuddy': { category: 'tool-retained', reason: '第三方工具目录', reviewBy: '2026-12-31' },
  '.workbuddy-ai': { category: 'tool-retained', reason: '第三方工具目录', reviewBy: '2026-12-31' },
  '.cache': { category: 'localdata', reason: '本机预览/质量门日志缓存（.gitignore 忽略）', reviewBy: '2026-12-31' },
  '.stepcode': { category: 'tool-retained', reason: 'StepCode 工具会话计划文档（受跟踪 plans/）', reviewBy: '2026-12-31' },
  // CodeArts Doer 工具本机状态（skills/agents/mcp/temp 等）。.gitignore 已忽略，
  // 同 .workbuddy/ 先例——登记为 tool-retained 以免 Q-1 在本机误报。
  '.codeartsdoer': { category: 'tool-retained', reason: 'CodeArts Doer 工具本机状态（.gitignore 忽略，同 .workbuddy 先例）', reviewBy: '2026-12-31' },
  // 智能体探测残留（__scope_probe/probe.json），自愈型本机态。注意：受跟踪的 .ai
  // 内容已迁 core/works/record/ai（B档 W9′，2026-10-02），这里登记的是 .gitignore 忽略
  // 的**本机残留目录**，与 .khy/.khyos 同类。
  '.ai': { category: 'localdata', reason: '本机智能体探测残留（.gitignore 忽略，自愈型；受跟踪内容已迁 core/works/record/ai）', reviewBy: '2026-12-31' },
  '.portable': { category: 'localdata', reason: '便携版标记（本机态）', reviewBy: '2026-12-31' },
  '.khy': { category: 'localdata', reason: '运行时数据目录（.gitignore）', reviewBy: '2026-12-31' },
  // 2026-11-04 降级：`pending-retire`，不再是 localdata。CLAUDE.md §二 B8 明令
  // 「禁止在仓库根（或任何子目录）造 .khy / .khyos / .khy-runtime」——此前登记为
  // localdata 等于在守卫里给它背书，与红线直接矛盾，会让下一个人以为它合法。
  // 本条目保留只为兜住 root-shadow-dir 亮红后的排查路径；磁盘上该目录已于
  // 2026-11-04 清空（内含 renGongBuZhiNeng.pdf，按 HK 隔离原则搬至
  // works/data/khy/T4-transient/tmp/book/，未删）。若日后真的不再需要兜底，
  // 应连同 root-shadow-dir 规则一起删，而不是把它改回 localdata。
  '.khyos': { category: 'pending-retire', reason: 'B8 红线禁止的影子数据家（曾 7 次复发）；2026-11-04 已清空，登记仅为兜底排查，不得改回 localdata', reviewBy: '2026-12-31' },
  // 2026-11-19 用户裁决：仓库不再使用 junction/symlink，dataHome 的
  // khy-Trajectory 可见别名机制已整体拆除、不再重建。本条目降级 pending-retire，
  // 只为兜住存量 junction（本机磁盘上仍有一条指向 works/data/khy）被 root-junk
  // 误报；人工摘除后可随规则一并删除，不得改回 tool-retained。
  'khy-Trajectory': { category: 'pending-retire', reason: '2026-11-19 裁决拆除的可见别名（不再重建）；登记仅为兜底存量 junction，不得改回 tool-retained', reviewBy: '2026-12-31' },
  'Dockerfile': { category: 'contract', reason: '镜像构建入口', reviewBy: '2026-12-31' },
  'docker-compose.yml': { category: 'contract', reason: '一键部署编排', reviewBy: '2026-12-31' },
  'fly.staging.toml': { category: 'contract', reason: 'fly.io 预发部署配置', reviewBy: '2026-12-31' },
  'MANIFEST.in': { category: 'contract', reason: 'pip 打包清单件', reviewBy: '2026-12-31' },
  'package.json': { category: 'contract', reason: 'npm 清单 + scripts 入口（版本轨道 G1）', reviewBy: '2026-12-31' },
  'package-lock.json': { category: 'contract', reason: 'npm 锁文件', reviewBy: '2026-12-31' },
  'pnpm-lock.yaml': { category: 'contract', reason: 'pnpm 锁文件', reviewBy: '2026-12-31' },
  'pnpm-workspace.yaml': { category: 'contract', reason: 'pnpm 工作区清单', reviewBy: '2026-12-31' },
  'pyproject.toml': { category: 'contract', reason: 'Python 打包真源（版本轨道 G1）', reviewBy: '2026-12-31' },
  'khy.bat': { category: 'contract', reason: 'Windows CLI 入口壳', reviewBy: '2026-12-31' },
  'khy.sh': { category: 'contract', reason: 'POSIX CLI 入口壳', reviewBy: '2026-12-31' },
  'khy-cli.bat': { category: 'contract', reason: 'Windows CLI 备用入口壳', reviewBy: '2026-12-31' },
  'khy-env.bat': { category: 'contract', reason: 'KHY_* 环境契约单一真源（四个入口共用，止住数据家分叉）', reviewBy: '2026-12-31' },
  // 2026-10-25 补登：Web UI 双击入口（与 khy.bat 同根，参数透传给 khy web open）。
  'start-web.cmd': { category: 'contract', reason: 'Web UI 双击入口壳（与 khy.bat 同根，共用 khy-env.bat 环境契约）', reviewBy: '2026-12-31' },
  // 2026-11-22 补登：khy-os 独立启动入口。%~dp0 自定位项目根 + bin/khy.js 存在性
  // 校验 + node 不在 PATH 时回退 core/runtime/node/bin/node.exe；ASCII-only 是该文件的
  // 硬约束（cmd.exe 按本机码页读 .cmd，非 ASCII 注释会被啃成乱命命令）。
  'khy-standalone.cmd': { category: 'contract', reason: 'khy-os 独立启动入口壳（自定位项目根 + 入口校验 + node 回退）', reviewBy: '2026-12-31' },
  'KhyOS-Desktop.lnk': { category: 'artifact', reason: '桌面端启动快捷方式（指向 dist-electron 构建产物；无空格，见 root-junk 规则）', reviewBy: '2026-12-31' },
  'install-khy.ps1': { category: 'contract', reason: 'PowerShell 安装脚本', reviewBy: '2026-12-31' },
  'portable-setup.bat': { category: 'contract', reason: '便携版初始化（Win）', reviewBy: '2026-12-31' },
  'portable-setup.sh': { category: 'contract', reason: '便携版初始化（POSIX）', reviewBy: '2026-12-31' },
  '.dockerignore': { category: 'contract', reason: '镜像构建忽略（由 BUILD-OUTPUTS 派生）', reviewBy: '2026-12-31' },
  '.editorconfig': { category: 'contract', reason: '编辑器统一格式约定', reviewBy: '2026-12-31' },
  '.env.example': { category: 'contract', reason: '环境变量模板（零硬编码默认值）', reviewBy: '2026-12-31' },
  '.aiignore': { category: 'contract', reason: 'AI 读取排除清单（依赖/产物/本机数据）', reviewBy: '2026-12-31' },
  '.gitattributes': { category: 'contract', reason: 'git 属性（换行/语言判定）', reviewBy: '2026-12-31' },
  '.gitignore': { category: 'contract', reason: '忽略清单（由 BUILD-OUTPUTS 派生）', reviewBy: '2026-12-31' },
  '.npmrc': { category: 'contract', reason: 'npm 源配置（原生源，见 PROCESS-013）', reviewBy: '2026-12-31' },
  'CLAUDE.md': { category: 'contract', reason: 'AI 指令文件（裁决保留，与 AGENTS.md 同源）', reviewBy: '2026-12-31' },
  // Claude Code 本机项目位（仅 settings.local.json，0 跟踪件，未 gitignore）。
  // 与 .cursor/.opencode/.zcode 同性质——AI 工具的根读取位，搬走即断工具链。
  // 2026-10-10 [RESEARCH-026] D0″ 补登：此前 Q-1 一直报它 root-uncatalogued。
  '.claude': { category: 'tool-retained', reason: 'Claude Code 本机项目位（settings.local.json；0 跟踪件，工具按根路径读取，同 .cursor 先例）', reviewBy: '2026-12-31' },
  // Windows 资源管理器快捷方式（827 B，指向本仓自身 D:\Portable\khy-os），
  // 未跟踪也未忽略——纯本机产物，无仓库语义。D9 批拟删除或改 gitignore。
  'khy-os.lnk': { category: 'localdata', reason: 'Windows 快捷方式（未跟踪，指向本仓自身；纯本机产物，无仓库语义）', reviewBy: '2026-12-31' },
  // 2026-10-27 补登：Mavis 工具画布资产本机态（canvas-assets/，工具按根路径读写）。
  // 10-25 误入暂存区的 jpg 已按 HK-3 隔离进 works/data/khy/T4-transient/tmp/housekeeping/20261027/；
  // 未跟踪面由 .gitignore 的 /.mavis/ 规则兜住。此前 Q-1（root-uncatalogued）一直报它。
  '.mavis': { category: 'localdata', reason: 'Mavis 工具画布资产本机态（canvas-assets/；工具按根路径读写，误入暂存区资产已按 HK-3 隔离，未跟踪面由 /.mavis/ 规则覆盖）', reviewBy: '2026-12-31' },
  // 2026-11-04 补登：Qoder 工具本机态（tmp/acc-e2e/ 验收证据 + tmp/probe-*.cjs 探针）。
  // 与 .opencode/.zcode/.workbuddy 同性质——工具按根路径读写，搬走即断工具链。
  // 全部 31 个文件都在 .qoder/tmp/ 下，由 .gitignore:102 的 `tmp/` 规则覆盖，
  // 0 跟踪件；此前 Q-1（root-uncatalogued）一直报它。
  '.qoder': { category: 'tool-retained', reason: 'Qoder 工具本机态（tmp/acc-e2e 验收证据 + tmp/probe-*.cjs 探针；工具按根路径读写，未跟踪面由 .gitignore tmp/ 规则覆盖，同 .opencode 先例）', reviewBy: '2026-12-31' },
  // 2026-11-18 补登：根级品牌/壁纸资产。9 个 PNG 全部 git 已跟踪、工作区干净，文件名带
  // 出图工具的时间戳+哈希后缀（khyos-wallpaper-* / khyos-light-* / khy-mascot-* / khy-pet-*），
  // 是某次出图直接落根目录的产物，没过 [DESIGN-LAY-011] §一 的「交付物落 docs/ 或
  // core/works/record/」分流。判 pending-retire 而非 tool-retained：它不是任何工具的本机态，
  // 是**待归类资产**——要么归进交付面的 assets/ 并登记，要么确认无用后按 HK-3 隔离，
  // 不许继续以「在根上」当既定事实。
  // 2026-12-09 补登：magpie 借鉴方案的「LESSONS」活文档——事故教训沉淀（规则+证据+seen，≥3 毕业进 AGENTS.md/规范真源）。
  // 与 AGENTS.md/CLAUDE.md 同根地位：改代码的人不必跳文件即可读到当前教训，故留根目录。
  'LESSONS.md': { category: 'contract', reason: '事故教训活文档（magpie LESSONS 纪律；seen≥3 毕业进真源）', reviewBy: '2026-12-31' },
};
const ROOT_ALWAYS_OK = new Set(['.git', 'node_modules']);

/**
 * 名册键 → 它们覆盖的**顶层目录名**集合。
 *
 * 键自 2026-10-15 起是仓库根相对路径（`core/runtime/boot/kernel`），而 layer-registry 与
 * root-uncatalogued 判的都是**顶层目录名**（`runtime`）。故顶层名 = 键的首段：
 * 目录搬进了某一层，它仍是那棵树的顶层成员，不该因为登记写细了就变成「未登记」。
 * 键本身就是顶层名时首段即它自己，行为不变。
 */
function topLevelNamesCoveredByRegistry() {
  const out = new Set();
  for (const key of [...Object.keys(LAYERS), ...Object.keys(CROSSCUTTING)]) {
    const top = toPosix(key).split('/')[0];
    if (top) out.add(top);
  }
  return out;
}

/**
 * 根级实体是否已登记（Q1′/Q-1）。绝不抛。
 * @param {Array<{name:string}>} entries
 * @returns {string[]} 未登记的根级条目名（排序）
 */
function findUncataloguedRootEntries(entries) {
  try {
    const catalogued = new Set([
      ...topLevelNamesCoveredByRegistry(),
      ...GENERATED_TOP_LEVEL_DIRS,
      ...ROOT_DOC_WHITELIST,
      ...Object.keys(ROOT_CATALOG),
      ...ROOT_ALWAYS_OK,
    ]);
    return (Array.isArray(entries) ? entries : [])
      .filter(e => e && typeof e.name === 'string' && e.name)
      .filter(e => !catalogued.has(e.name))
      .filter(e => !README_VARIANT_RE.test(e.name))
      .map(e => e.name)
      .sort();
  } catch {
    return [];
  }
}

function checkRootCatalogued(findings, counts) {
  const offenders = findUncataloguedRootEntries(
    fs.readdirSync(repoRoot, { withFileTypes: true }).map(e => ({ name: e.name }))
  );
  // 无条件计数（含 0）：这条是 debt-ledger.json 的 layout.floor-closed-set 读数源，
  // 只在 >0 时记数会让「已归零」和「没测」看起来一样。
  counts['root-uncatalogued'] = offenders.length;
  if (offenders.length === 0) return;
  findings.push({
    id: 'root-uncatalogued',
    severity: 'warning',
    message: `根上有 ${offenders.length} 个实体未在封闭清单登记（Q1′/Q-1，[DESIGN-LAY-008] §19）。`,
    detail:
      `为每个根项补 ROOT_CATALOG 条目（category/reason/reviewBy）或归入既有层：${offenders.join(', ')}`,
    full: offenders,
  });
}

// ── 规则 2：docs/ 分类目录须有排序首位的 00_INDEX_*（第 2.1/2.2 条，CP-5）────
// 只查 docs/ 的一级子目录，且只查「直接含 .md 的目录」——这样 19_资产/（纯资产）
// 与 _ref/（爬取样本）不会被误判，无需维护特例名单。
function checkDocsIndexFirst(findings) {
  const docsRoot = path.join(repoRoot, 'docs');
  if (!fs.existsSync(docsRoot)) return;

  const missing = [];
  const notFirst = [];
  for (const entry of fs.readdirSync(docsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(docsRoot, entry.name);
    const names = fs.readdirSync(dir).sort();
    const markdown = names.filter(n => n.toLowerCase().endsWith('.md'));
    if (markdown.length === 0) continue;

    const indexes = markdown.filter(n => n.startsWith('00_INDEX_'));
    if (indexes.length === 0) {
      missing.push(`docs/${entry.name}/`);
      continue;
    }
    if (markdown[0] !== indexes[0]) {
      notFirst.push(`docs/${entry.name}/ (首位是 ${markdown[0]})`);
    }
  }

  if (missing.length > 0) {
    findings.push({
      id: 'docs-index-first',
      severity: 'error',
      message: `${missing.length} 个 docs/ 分类目录缺总领索引 00_INDEX_*（[MGMT-STD-001] 第 2.1 条，CP-4）。`,
      detail: missing.join(', '),
    });
  }
  if (notFirst.length > 0) {
    findings.push({
      id: 'docs-index-first',
      severity: 'error',
      message: `${notFirst.length} 个 docs/ 分类目录的索引未居字典序首位（第 2.2 条，CP-5）。`,
      detail: notFirst.join(', '),
    });
  }
}

// ── 规则 2.5：主索引须列全每个阶段目录的文档（[MGMT-STD-001] CP-3）──────────
// 规则 2 只管「每个目录有没有就近索引」，管不到「主入口 docs/00_INDEX_文档索引.md
// 有没有漏链」。实测漏链是三位数量级，故走 warning + 基线只降不升，而不是一次性硬门。
//
// 匹配方式：主索引里的链接是百分号编码的（`%5B` = `[`、`%20` = 空格），
// 先把这三种还原再做纯文本包含判断。只要文件名在页面任意处出现（链接或正文提及）
// 就算「已列」——本规则查的是**可达性**，不是链接语法是否规范。
const MASTER_INDEX_REL = 'docs/00_INDEX_文档索引.md';
// 阶段目录 = `01`–`09`（生命周期阶段段）。`10`–`19` 是**跨阶段段**（规范/报告/模板/传承/
// 维护者/维护记录/设计模式/AI协作预设包/归档/资产），不属于任何单一阶段，完整性由各自目录内的
// `00_INDEX_*` 就近索引维护（`docs-index-first` 仍会查它们有没有索引），**不要求**在主索引逐篇点名。
// 真源：`[DESIGN-LAY-005]` §3.1「01–09 阶段 / 10–19 跨阶段」。
// 2026-09-16 前这批目录用 `_` 前缀，天然不被本正则命中；双轴收敛为编号轴后，
// 若仍用 /^\d{2}_/ 会把它们误判为阶段目录（实测一次冒出 78 条假漏链），故收窄为 0[1-9]。
const STAGE_DIR_RE = /^0[1-9]_/;
// 02/09 两个小白向目录**刻意不**要求主索引逐篇点名：它们的可达性由另一条守卫
// core/scripts/docs/check_beginner_docs.js（`npm run docs:check-beginner`）保证——
// 禁孤儿页、禁死链、禁无导航死胡同页，比「主索引里有没有这一行」更强。
// 主索引只链它们的目录入口。改动此豁免须同步改 [MGMT-STD-001] CP-3 的落地说明。
const MASTER_INDEX_EXEMPT_DIRS = new Set(['02_CONCEPTS_概念入门', '09_STORY_修仙学AI']);

// B8（2026-09-18）去重写法：主索引**不再被要求逐篇点名**阶段文档。
// 覆盖判据放宽为「主索引里有」**或**「本阶段目录自己的 00_INDEX_* 就近索引里有」——
// 后者才是清单的真源，主索引退回「导读」角色（[MGMT-PLAN-009] §2 五层骨架 L-D0）。
// 这样做的收益：新增阶段文档只要登记就近索引即合规，不必再往主索引里塞一行，
// 主索引不再因「必须列举全部」而无限膨胀、也不必与就近索引重复同一份清单。
// 仍会亮红的只剩「两处都没有」的真漏链。被就近索引接管的份数另计入
// `docs-index-delegated`（观察口径，不入基线、不判违规）。

function decodeIndexText(raw) {
  return raw
    .replace(/%5B/gi, '[')
    .replace(/%5D/gi, ']')
    .replace(/%20/gi, ' ');
}

function checkDocsIndexComplete(findings, counts) {
  const masterPath = path.join(repoRoot, MASTER_INDEX_REL);
  const docsRoot = path.join(repoRoot, 'docs');
  counts['docs-index-complete'] = 0;
  counts['docs-index-delegated'] = 0;
  if (!fs.existsSync(masterPath) || !fs.existsSync(docsRoot)) return;

  const text = decodeIndexText(fs.readFileSync(masterPath, 'utf8'));
  const stageDirs = fs
    .readdirSync(docsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && STAGE_DIR_RE.test(entry.name))
    .filter(entry => !MASTER_INDEX_EXEMPT_DIRS.has(entry.name))
    .map(entry => entry.name)
    .sort();

  const missing = [];
  const perStage = {};
  let delegated = 0;
  // 读一个目录就近索引的全部正文（可能有多份 00_INDEX_*.md）。
  const nearbyIndexText = (dirPath) =>
    fs
      .readdirSync(dirPath)
      .filter(name => name.toLowerCase().endsWith('.md') && name.startsWith('00_INDEX_'))
      .map(name => decodeIndexText(fs.readFileSync(path.join(dirPath, name), 'utf8')))
      .join('\n');

  for (const dir of stageDirs) {
    const dirPath = path.join(docsRoot, dir);
    // 就近索引：本阶段目录自己的 00_INDEX_*.md —— 阶段内清单的真源（B8）。
    const nearbyText = nearbyIndexText(dirPath);
    let dirMissing = 0;
    // 阶段目录下的正文可能直挂，也可能再分子目录（如 03_DESIGN_设计/DESIGN-ARCH/）。
    // 只扫一层时子目录整棵被跳过——实测 588 份阶段文档 0 份直挂，全部在二层，
    // 于是本检查恒为 0、宣称覆盖的实为空。故下探一层，并让每个子目录的
    // 00_INDEX_*.md 就地充当该子目录的就近索引（子目录无索引时回落到阶段级索引）。
    const subEntries = fs.readdirSync(dirPath, { withFileTypes: true });
    const docDirs = [{ name: dir, abs: dirPath, index: nearbyText }];
    for (const entry of subEntries) {
      if (!entry.isDirectory()) continue;
      const subPath = path.join(dirPath, entry.name);
      const subIndex = nearbyIndexText(subPath);
      docDirs.push({ name: `${dir}/${entry.name}`, abs: subPath, index: subIndex || nearbyText });
    }

    for (const docDir of docDirs) {
      for (const name of fs.readdirSync(docDir.abs).sort()) {
        if (!name.toLowerCase().endsWith('.md')) continue;
        // 就近索引自身不必被主索引逐个点名（主索引按阶段分区链接正文文档）。
        if (name.startsWith('00_INDEX_')) continue;
        if (text.includes(name)) continue;
        // 就近索引已收录 → 视为主索引的合法委派，不再算漏链（B8 去重）。
        if (docDir.index.includes(name)) {
          delegated += 1;
          continue;
        }
        missing.push(`docs/${docDir.name}/${name}`);
        dirMissing += 1;
      }
    }
    if (dirMissing > 0) perStage[dir] = dirMissing;
  }

  counts['docs-index-complete'] = missing.length;
  counts['docs-index-delegated'] = delegated;
  if (missing.length === 0) return;

  const breakdown = Object.entries(perStage)
    .map(([dir, n]) => `${dir} ${n}`)
    .join(' / ');
  findings.push({
    id: 'docs-index-complete',
    severity: 'warning',
    message: `${missing.length} 份阶段文档既不在主索引 ${MASTER_INDEX_REL}、也不在本阶段就近 00_INDEX_* 里（CP-3 漏链）。`,
    detail:
      `分布：${breakdown}。另有 ${delegated} 份由就近索引接管（主索引已不必逐篇点名，B8 去重）；` +
      `排查时以就近索引为准；全量名单用 --list=docs-index-complete。`,
    full: missing,
  });
}


/**
 * 名册死键：登记了、磁盘上却没有。
 *
 * 为什么必须补这一半：`checkLayerRegistry` 原本只有 `.filter(name => !known.has(name))`
 * 一个方向 —— 查「磁盘上多出来的顶层目录」。名册本身是**只进不出**的：目录搬走了
 * （方案 P 把 kernel/platform/services/software/extensions/tools 物理化进 runtime/ 与
 * core/delivery/），键还留在表里，于是守卫对着一批空气宣称「层级合规」。
 * 2026-10-15 实测 9 个键在磁盘上一个都不存在（kernel / platform / services /
 * software / extensions / tools / packaging / _source / evidence），而这一条从不响。
 *
 * 判据成立的前提是「键 = 仓库根相对路径」：LAYERS / CROSSCUTTING 的键自 2026-10-15
 * 起一律写成实际落点（如 `core/runtime/boot/kernel`），故 stale 判定就是一句 statSync。
 * 只查顶层名的老写法下这条判据无法成立——那时键和路径是两回事。
 *
 * 与 layer-registry 是同一张表的两个方向，故紧挨着它报，共用一次磁盘读。
 */
function findStaleRegistryKeys() {
  const registry = { ...LAYERS, ...CROSSCUTTING };
  return Object.keys(registry)
    .filter(key => {
      try {
        return !fs.statSync(path.join(repoRoot, key)).isDirectory();
      } catch {
        return true; // ENOENT 与 stat 失败都算 stale（不 fail-open）
      }
    })
    .sort();
}

function checkLayerRegistry(findings, counts) {
  const known = topLevelNamesCoveredByRegistry();
  const stale = findStaleRegistryKeys();
  // 无条件计数（含 0），与 checkRootCatalogued 同理：只在该 finding 触发时才写 counts，
  // 会让机读消费方（--json / check-debt-ledger）把「已归零」与「这条规则根本没跑」
  // 读成同一个 undefined —— 那正是本规则要治的那类假绿。0 是有意义的读数。
  counts['layer-registry-stale'] = stale.length;
  const unregistered = fs
    .readdirSync(repoRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    // 点目录（.git/.github/.khy…）、node_modules 与声明过的生成目录不属层级体系。
    .filter(name => !name.startsWith('.') && name !== 'node_modules')
    .filter(name => !GENERATED_TOP_LEVEL_DIRS.has(name))
    .filter(name => !known.has(name))
    .sort();

  if (unregistered.length > 0) {
    findings.push({
      id: 'layer-registry',
      severity: 'error',
      message: `${unregistered.length} 个顶层目录未登记在层级清单里。`,
      detail:
        `${unregistered.join(', ')} —— 要新增顶层目录，先改 ` +
        `docs/10_规范/DESIGN-LAY/[DESIGN-LAY-005] 仓库层级板块规范.md 第一节，再改本脚本的 LAYERS / CROSSCUTTING。`,
    });
  }

  if (stale.length === 0) return;
  findings.push({
    id: 'layer-registry-stale',
    severity: 'error',
    message: `${stale.length} 个层级/横切登记项在磁盘上不存在（名册只进不出的一端）。`,
    detail:
      `${stale.join(', ')} —— 这些键登记后目录已被搬走或从未落地。`
      + '两条改法二选一：把键改成该层/该横切的真实落点，或确认它确已废弃后删键。'
      + '改键或删键都必须与 '
      + '`docs/10_规范/DESIGN-LAY/[DESIGN-LAY-005] 仓库层级板块规范.md` 第 1.1/1.2 节表格同改，'
      + '只改一边会让守卫与规范各说各话。',
    full: stale,
  });
}

// ── 规则 8：core/delivery/extension/ 下每个目录都须遵守拓展契约 ────────────────────────
// 真源 docs/10_规范/其它规范/[DESIGN-TOOL-002] 拓展契约与核心边界规范.md 第三节。
// 字段清单同时在 core/runtime/node/backend/src/services/core/delivery/extension/extensionRoots.js 落地；
// 这里刻意**不 require** 那个模块 —— 守卫属横切层，按 [DESIGN-LAY-005] 第二节
// 「任何层 → L5/L6」的禁止边，core/scripts/ 只许按路径操作，不许 import L2 的实现。
// 代价是两处各有一份字段名，收益是守卫不会因为被守卫的代码坏掉而一起坏掉。
const EXTENSION_MANIFEST = 'khy.extension.json';
const EXTENSION_KINDS = new Set(['runtime', 'ide-bridge', 'asset', 'toolchain', 'reference']);

/**
 * 拓展根目录（仓库根相对）。
 *
 * ★ 2026-10-04：本文件曾有 **4 处**各自写死 `path.join(repoRoot, EXTENSION_ROOT_REL)`
 * （checkExtensionContract / checkExtensionIdHardcode / collectExtensionSources /
 * extensionRootOf）。方案P 把拓展搬到 `core/delivery/extension/` 后，这四处全部指向
 * 不存在的目录 ⇒ 三条拓展规则（extension-contract / extension-id-hardcode /
 * extension-path-drift）**静默空转、计数恒 0**。
 *
 * 尤其讽刺：checkExtensionIdHardcode 的注释明写「拓展可能在
 * `core/delivery/extension/<分类>/<id>`……只看一层的话这条守卫会静默变成空转」——
 * **注释知道新路径，代码还指着旧路径**。
 *
 * 故收敛为单一常量；迁移时只改这里一处。
 */
const EXTENSION_ROOT_REL = 'core/delivery/extension';

// 仓库自己的分类名白名单（真源 [DESIGN-TOOL-002] §2.3 的表；来自用户原话枚举的六类：
// tool / plugin / scripts / mcp / software / 协议）。
//
// 加载器**不**认这份表 —— 它只认「有没有 manifest」，任何空壳目录都能当分类（见
// extensionRoots 的 MAX_DEPTH 注释）。收敛分类名纯属**仓库卫生**：不收的话
// core/delivery/extension/ 会长出一棵谁也说不清的树，而那正是本契约要消灭的东西。用户目录与
// KHY_EXTENSION_PATH 下的拓展不受这条约束 —— 那是别人的磁盘，不是本仓的卫生。
const EXTENSION_CATEGORIES = new Set(['tools', 'protocols', 'mcp', 'scripts', 'software', 'bridges']);

function listSubdirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .filter(name => !name.startsWith('.') && name !== 'node_modules')
      .sort();
  } catch {
    return [];
  }
}

/**
 * 枚举 core/delivery/extension/ 下的拓展目录，深度与 extensionRoots.discover() 一致（两层，§2.3）。
 *
 * 刻意重复实现而不 require 那个模块：守卫属横切层，按 [DESIGN-LAY-005] 第二节的禁止边
 * core/scripts/ 不许 import L2 的实现 —— 代价是两份深度逻辑，收益是守卫不会因为被守卫的
 * 代码坏掉而一起坏掉。两处的一致性由 contribToolLifecycle.test.js 的分类用例组兜住。
 *
 * 与加载器的一处**刻意差异**：这里用「manifest 文件存在」判定是不是拓展，加载器用
 * 「manifest 可解析」。于是 JSON 写坏的目录在加载器眼里退化成分类目录（下面没东西 →
 * 静默消失），在守卫眼里仍是一个坏拓展 —— 该报出来，而不是跟着一起消失。
 *
 * @returns {{extensions: Array<{rel:string,abs:string,id:string,category:string|null}>,
 *           structural: string[]}} structural 是布局本身的违规（分类名越界、说不清的目录）
 */
function collectExtensionDirs(extRoot) {
  const extensions = [];
  const structural = [];
  for (const name of listSubdirs(extRoot)) {
    const abs = path.join(extRoot, name);
    if (fs.existsSync(path.join(abs, EXTENSION_MANIFEST))) {
      // 自带 manifest → 是拓展，不再下探（与加载器同一优先级：显式声明胜过结构推断）
      extensions.push({ rel: `core/delivery/extension/${name}`, abs, id: name, category: null });
      continue;
    }
    const children = listSubdirs(abs);
    const inner = children.filter(c => fs.existsSync(path.join(abs, c, EXTENSION_MANIFEST)));
    if (inner.length === 0) {
      structural.push(
        `core/delivery/extension/${name} —— 既不是拓展（缺 ${EXTENSION_MANIFEST}）也不是分类目录（下面没有任何拓展）`
      );
      continue;
    }
    if (!EXTENSION_CATEGORIES.has(name)) {
      structural.push(
        `core/delivery/extension/${name} —— 分类名不在 ${[...EXTENSION_CATEGORIES].join(' / ')} 内`
      );
    }
    for (const child of children) {
      const childAbs = path.join(abs, child);
      if (!inner.includes(child)) {
        structural.push(
          `core/delivery/extension/${name}/${child} —— 缺 ${EXTENSION_MANIFEST}；` +
            `分类目录下只能直接放拓展，不能再套一层分类（发现只下探两层）`
        );
        continue;
      }
      extensions.push({
        rel: `core/delivery/extension/${name}/${child}`,
        abs: childAbs,
        id: child,
        category: name,
      });
    }
  }
  return { extensions, structural };
}

/**
 * v2.0 扩展契约严格校验。
 * 新增校验项：
 *   - kind 不能是 'asset'（应改为 'toolchain' 或 'reference'）
 *   - commands 不能为空数组（应列出所有可执行入口）
 *   - provides 必须存在且非空
 */
function _checkV2ExtensionViolations(manifest, rel, violations) {
  // kind 校验：v2.0 不允许 'asset'（只读资源应使用 'reference' 或 'toolchain'）
  if (manifest.kind === 'asset') {
    violations.push(`${rel} —— v2.0 契约不允许 kind=asset，应改为 toolchain 或 reference`);
  }

  // commands 校验：v2.0 要求列出所有可执行入口（reference 类型豁免）
  if (Array.isArray(manifest.commands) && manifest.commands.length === 0 && 
      manifest.kind !== 'asset' && manifest.kind !== 'reference') {
    violations.push(`${rel} —— v2.0 契约要求 commands 列出所有可执行入口（空数组仅允许 kind=asset 或 kind=reference）`);
  }

  // provides 校验：v2.0 要求声明提供的能力（reference 类型豁免）
  if ((!Array.isArray(manifest.provides) || manifest.provides.length === 0) && 
      manifest.kind !== 'reference') {
    violations.push(`${rel} —— v2.0 契约要求 provides 声明提供的能力（非空数组，reference 类型豁免）`);
  }
}

function checkExtensionContract(findings, counts) {
  const extRoot = path.join(repoRoot, EXTENSION_ROOT_REL);
  if (!fs.existsSync(extRoot)) {
    counts['extension-contract'] = 0;
    return; // 没有 core/delivery/extension/ 目录 → 无可违规（fixture 仓库的常态）
  }
  const { extensions, structural } = collectExtensionDirs(extRoot);

  const violations = [...structural];
  for (const { rel, abs, id: name } of extensions) {
    const manifestPath = path.join(abs, EXTENSION_MANIFEST);
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      violations.push(
        `${rel} —— ${err.code === 'ENOENT' ? `缺 ${EXTENSION_MANIFEST}` : `${EXTENSION_MANIFEST} 不是合法 JSON`}`
      );
      continue;
    }
    if (!manifest || typeof manifest !== 'object') {
      violations.push(`${rel} —— ${EXTENSION_MANIFEST} 顶层不是对象`);
      continue;
    }

    // schemaVersion 校验（v2.0 契约版本化）
    const schemaVersion = manifest.schemaVersion || '1.0';
    if (schemaVersion === '2.0') {
      // v2.0 严格校验
      _checkV2ExtensionViolations(manifest, rel, violations);
    }
    // v1.0 宽松校验（保持向后兼容）
    // id 必须等于**叶子**目录名：否则「删目录即消失」的键就藏在文件内容里，孤儿检测
    // 无从核对。分类名刻意不进 id（§2.3）—— 移进分类目录不得改变拓展身份。
    if (manifest.id !== name) {
      violations.push(`${rel} —— id (${JSON.stringify(manifest.id)}) 与目录名不一致`);
    }
    const kind = manifest.kind === undefined ? 'runtime' : manifest.kind;
    if (!EXTENSION_KINDS.has(kind)) {
      violations.push(`${rel} —— kind (${JSON.stringify(manifest.kind)}) 不在 ${[...EXTENSION_KINDS].join(' / ')} 内`);
    } else if (kind === 'runtime') {
      // runtime 拓展的入口必须现在就能解析到：一个指向空气的 main 只会在首次调用
      // 时才暴露，而那时报的是「未知命令」，没人会想到是 manifest 写错了。
      if (typeof manifest.main !== 'string' || !manifest.main) {
        violations.push(`${rel} —— kind=runtime 但没声明 main`);
      } else if (!fs.existsSync(path.join(abs, manifest.main))) {
        violations.push(`${rel} —— main (${manifest.main}) 在磁盘上不存在`);
      }
    } else if (kind === 'toolchain') {
      // toolchain 的入口不是 main 而是 commands[].script（核经 ext-run 起子进程调它）。
      // 这里必须现在就核对：ext-run 只有在**用户真的敲了那条命令**时才会发现脚本不存在，
      // 而那通常是发布当天。manifest 说得出名字就得指得出脚本。
      for (const cmd of Array.isArray(manifest.commands) ? manifest.commands : []) {
        if (!cmd || typeof cmd.name !== 'string' || !cmd.name) {
          violations.push(`${rel} —— commands 里有一条没有 name`);
          continue;
        }
        if (typeof cmd.script !== 'string' || !cmd.script) {
          violations.push(`${rel} —— kind=toolchain 的命令 "${cmd.name}" 没声明 script`);
        } else if (!fs.existsSync(path.join(abs, cmd.script))) {
          violations.push(`${rel} —— 命令 "${cmd.name}" 的 script (${cmd.script}) 在磁盘上不存在`);
        }
      }
    }
  }

  counts['extension-contract'] = violations.length;
  if (violations.length === 0) return;
  findings.push({
    id: 'extension-contract',
    severity: 'warning',
    message: `${violations.length} 处 core/delivery/extension/ 目录不合拓展契约。`,
    detail:
      `${violations.slice(0, 3).join('；')}${violations.length > 3 ? ' …' : ''} —— 契约见 ` +
      `docs/10_规范/其它规范/[DESIGN-TOOL-002] 拓展契约与核心边界规范.md 第三节；` +
      `全量清单用 --list=extension-contract。`,
    full: violations,
  });
}

// ── 规则：核里不得硬编码拓展 id ──────────────────────────
// 真源 [DESIGN-TOOL-002] §1.3 第四条：「核里**不允许**出现任何拓展 id 的硬编码分支」。
//
// 为什么需要机器强制：这条此前靠人守，而人没守住 —— khy-markdown 一个拓展就在核里
// 积了**三份**互不认识的定位逻辑，其中 docs.js 那份在拓展迁目录后指向空气，
// 而 fail-soft 把失败掩成一句提示，`khy docs browse` 静默坏了一整轮无人发觉。
// 硬编码一个 id 的代价不是「不够优雅」，是下一次移动时多一处会烂掉的路径。
//
// **只算分派用途的字面量**。注释与面向用户的提示文案不算：一句「未找到 khy-markdown
// 拓展」不是分支，禁掉它只会逼人把有用的错误信息写模糊，对架构没有任何好处。
// 判据是字面量是否出现在**代码**里（剥掉注释后仍在）且**不在字符串拼接的提示上下文**。
const CORE_SCAN_DIRS = ['core/runtime/node/backend/src'];
// 允许名单：**文件 → 该文件被豁免的 id 集合**（`'*'` = 整文件豁免）。
//
// 为什么是「文件 + id」而不是整文件：整文件豁免会连带放过这个文件**将来**新写的
// 真·分派分支，等于把守卫在这个文件上永久关掉。按 id 登记则只放过已知的那一条，
// 别的 id 一出现照报。
//
// 什么算正当理由：只有「该字面量不是为了在运行机器上定位一个拓展」。
// 描述**仓库布局**（重建源码包时要复制哪个目录）与记述**历史**（bug 案例的文件清单）
// 都属此类——它们换成服务名既无意义也无从解析，因为那时根本没有一个在位的拓展可解析。
// 名单保持封闭：新增项须在此显式登记并写明理由。
const EXTENSION_ID_ALLOWLIST = new Map([
  // 契约自身的实现件：它必须能写出 id，否则契约模块过不了它自己的规则。
  ['core/runtime/node/backend/src/services/core/delivery/extension/markdownWorkbench.js', '*'], // LEGACY_ID 迁移期兜底
  // pip 源码包重建：它按**仓库布局**逐目录复制（'docs'、'frontend'、'packages/shared' 同理），
  // 描述的是要重建出的那棵树长什么样，不是在这台机器上找一个已安装的拓展。
  ['terminal/src/cli/handlers/publish.js', new Set(['khy-alpine-iso'])],
  // 历史 bug 案例数据集：files[] 记的是**当年那次事故**改了哪些文件，是史料不是分派。
  ['core/runtime/node/backend/src/data/bugCases.js', new Set(['khy-alpine-iso'])],
  // 同机另一条桥的**守护进程状态目录**，不是核要用的拓展能力。
  //
  // phone.js 的 _probeAmoonSegment 是只读探针：读 %LOCALAPPDATA%/khy-amoon-bridge 下的
  // runtime.json 与 capability.json，汇报那条桥装没装、跑没跑，绝不启动它、绝不影响本命令成败。
  // 它要定位的是 daemon 的 stateDir；而 findProvider('amoon-bridge') 返回的是拓展**源码**
  // 目录（core/delivery/extension/bridges/khy-amoon-bridge）——两者不是同一个东西。该桥确有
  // provides: ["amoon-bridge"]，所以「按服务名问一句」是能做的，但问出来的是源码位，
  // 拿 ext.id 反推 stateDir 只在拓展可发现时成立；pip 安装若未随包分发 bridges，
  // 会把「装着但探不到」误报成「未安装」——为了一条守卫读数退化一个诊断，不划算。
  // KHY_AMOON_HOME 是既定的覆盖入口。理想解是桥的 daemon 改用统一 dataHome（B8：
  // 数据家只有一个），那是独立的一次变更，不混进体积/结构化输出这条线。
  ['terminal/src/cli/handlers/phone.js', new Set(['khy-amoon-bridge'])],
]);

/** 该文件的该 id 是否已登记豁免。 */
function _idAllowed(file, id) {
  const entry = EXTENSION_ID_ALLOWLIST.get(file);
  if (!entry) return false;
  return entry === '*' || entry.has(id);
}

/**
 * 把一份源码剥成「只剩会被执行的代码」的逐行数组。
 *
 * 剥掉两类**不算分支**的文本：
 *   ① 注释（行注释 + 跨行块注释）—— 注释记述历史、指路、写迁移说明，本来就该能提 id；
 *   ② 含中文的字符串字面量 —— 面向用户的提示文案。禁掉它只会逼人把
 *      「未找到 khy-markdown 拓展」写成「未找到拓展」，对架构毫无好处，只是让报错变模糊。
 *
 * 必须整文件扫而不是逐行扫：JSDoc 的续行长这样 `  * 底层复用 khy-markdown 拓展`，
 * 单看这一行没有任何注释标记，逐行剥离会把整个文档块当成代码 —— 那正是本规则
 * 第一版 6 个命中里 5 个是误报的原因。块注释状态必须跨行保持。
 *
 * @param {string} text 源码全文
 * @returns {string[]} 与原文行号一一对应的「代码残余」（被剥掉的部分留空串）
 */
function stripToCode(text) {
  const src = text.split(/\r?\n/);
  const out = new Array(src.length).fill("");
  let inBlock = false;
  for (let li = 0; li < src.length; li++) {
    const line = src[li];
    let acc = "";
    let i = 0;
    while (i < line.length) {
      if (inBlock) {
        const close = line.indexOf("*/", i);
        if (close === -1) { i = line.length; break; }
        inBlock = false;
        i = close + 2;
        continue;
      }
      const c = line[i];
      if (c === "/" && line[i + 1] === "/") break;          // 行注释 → 丢弃本行剩余
      if (c === "/" && line[i + 1] === "*") { inBlock = true; i += 2; continue; }
      if (c === "'" || c === "\"" || c === "`") {
        const quote = c;
        let j = i + 1;
        let body = "";
        while (j < line.length) {
          if (line[j] === "\\") { body += line[j + 1] || ""; j += 2; continue; }
          if (line[j] === quote) break;
          body += line[j];
          j += 1;
        }
        // 含中文 → 提示文案，抹掉；纯 ASCII → 可能是分派用的 id，保留。
        acc += /[\u4e00-\u9fa5]/.test(body) ? "" : quote + body + quote;
        i = j + 1;
        continue;
      }
      acc += c;
      i += 1;
    }
    out[li] = acc;
  }
  return out;
}

function checkExtensionIdHardcode(findings, counts) {
  const extRoot = path.join(repoRoot, EXTENSION_ROOT_REL);
  if (!fs.existsSync(extRoot)) {
    counts['extension-id-hardcode'] = 0;
    return;
  }
  // 两层枚举（§2.3）：拓展可能在 core/delivery/extension/<分类>/<id>。只看一层的话，一批拓展
  // 移进分类目录后这条守卫会静默变成空转 —— 「核里不许点名拓展 id」从此不再被检查。
  const ids = collectExtensionDirs(extRoot)
    .extensions
    // kind: ide-bridge 不纳入。它交付的是给外部 IDE 安装的 VSIX，宿主是 IDE 而不是
    // khy 进程（契约 §2.2：核**不激活**它）。核里写它的名字时，拼的是
    // `<IDE globalStorage>/<id>/` 这种由 **IDE 侧**规则决定的路径 —— 那不是
    // 「核为了找拓展而点名它」，而是读一个外部系统按它自己规则存的文件，
    // 改成服务名也无法影响它。强制这类 id 只会造出无法修复的违规。
    .filter(({ abs }) => {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(abs, EXTENSION_MANIFEST), 'utf8'));
        return !m || m.kind !== 'ide-bridge';
      } catch {
        return true; // 读不到 manifest → 保守地纳入（extension-contract 那条会先报它）
      }
    })
    .map(({ id }) => id);
  if (ids.length === 0) {
    counts['extension-id-hardcode'] = 0;
    return;
  }

  // 用目录 pathspec + 后缀过滤，而不是 `${d}/**/*.js`：git 的 pathspec 里 `**`
  // 不是递归通配，`src/**/*.js` 匹配不到直接放在 src/ 下的文件 —— 真实仓库
  // 因为核代码都在子目录里才碰巧有结果，夹具里一放到 src/ 根下就静默漏掉。
  const listed = git(['ls-files', ...CORE_SCAN_DIRS]);
  if (!listed.ok) {
    // git 缺席时 ls-files 返回空 → 核代码一个都不扫 → 读数 0 = 假绿。
    reportGitUnavailable(findings, 'extension-id-hardcode', '核代码硬编码拓展 id');
    return;
  }
  const files = listed.out
    .split('\n')
    .map(x => x.trim())
    .filter(Boolean)
    .filter(f => f.endsWith('.js'))
    .filter(f => !f.includes('node_modules/'))
    .filter(f => EXTENSION_ID_ALLOWLIST.get(f) !== '*');

  const violations = [];
  for (const rel of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    } catch {
      continue;
    }
    // 快通道：整文不含任何 id 就不必逐行剥离。
    if (!ids.some(id => text.includes(id))) continue;
    const lines = stripToCode(text);
    for (let i = 0; i < lines.length; i++) {
      const code = lines[i];
      for (const id of ids) {
        if (code.includes(id) && !_idAllowed(rel, id)) {
          violations.push(`${rel}:${i + 1} —— 硬编码拓展 id ${JSON.stringify(id)}`);
          break;
        }
      }
    }
  }

  counts['extension-id-hardcode'] = violations.length;
  if (violations.length === 0) return;
  findings.push({
    id: 'extension-id-hardcode',
    severity: 'warning',
    message: `${violations.length} 处核代码硬编码了拓展 id。`,
    detail:
      `${violations.slice(0, 3).join('；')}${violations.length > 3 ? ' …' : ''} —— ` +
      `改用服务名定位（manifest 的 provides + extensionRoots.findProvider），契约见 ` +
      `docs/10_规范/其它规范/[DESIGN-TOOL-002] 拓展契约与核心边界规范.md §1.3；` +
      `全量清单用 --list=extension-id-hardcode。`,
    full: violations,
  });
}

// ── 规则 4：npm run 目标须能解析到已定义脚本 ──────────────────────────────

// 非目标名的「引用」形态。规则本意是「文档承诺了一条命令，它必须真的存在」，
// 但 `npm run <token>` 这个字面形态在四类语境里并不构成承诺，收进集合只会制造
// 误报（公理 A4：误报比漏报更贵）。这四类全部有实证（2026-09-19 全量 98 条分类）：
//   ① 通配符截断   `npm run check:*` → 正则 `[a-zA-Z0-9:_-]+` 吃到 `check:`；
//      仓内实例：check: / test: / portable: / quality: / memory:restore:
//   ② 占位符与夹具  文档里的 `npm run X`（[DESIGN-LAY-005] §5.1 自己举的反例）、
//      测试夹具里的假命令名（core/scripts/tests/buildDepsCleanup.test.js 用 `npm run x`、
//      `npm run rebuild-me`；check-agent-docs.js 用 `npm run does-not-exist`）。
//      **夹具的假名被当成真违规**，这是最不该发生的误报。
//   ③ 尖括号形式   `npm run <目标>` —— [DESIGN-LAY-005] §5.1 指定的占位符写法。
//   ④ 非命令语境   诊断/对比报告里描述**别人**的做法（[MGMT-RPT-005] 写
//      「KHY 缺 CI pipeline | npm run test:ci」是描述缺失，不是本仓承诺）。
//      这一类靠名字无法判别，仍由基线棘轮兜底，不在此处排除。
const TASK_NON_TARGETS = new Set([
  // ② 占位符 / 测试夹具里的假命令名
  'X', 'x',
  'does-not-exist',
  'rebuild-me',
  'targets',
  'foo', 'bar', 'baz', // 常见的占位示例名
]);

function isNonTargetTask(target) {
  if (!target) return true;
  // ① 通配符/示例被截断：`check:*`、`test:<单场景>` 一律留下尾冒号
  if (target.endsWith(':')) return true;
  // ③ 尖括号占位：`<目标>`、`<name>`
  if (/^<.*>$/.test(target)) return true;
  // ② 明确的占位/夹具名单
  if (TASK_NON_TARGETS.has(target)) return true;
  return false;
}

// 返回 null = git 没跑起来（本次没有读数），调用方必须据此亮 error 而不是按 0 算。
function collectDefinedScripts() {
  const listed = git(['ls-files', '*package.json']);
  const untracked = git(['ls-files', '--others', '--exclude-standard', '*package.json']);
  if (!listed.ok || !untracked.ok) return null;
  const defined = new Set();
  const manifests = `${listed.out}\n${untracked.out}`
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean)
    .filter(p => !p.includes('node_modules/'));

  for (const rel of manifests) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8'));
      for (const name of Object.keys(parsed.scripts || {})) defined.add(name);
    } catch {
      /* 坏 json 由 check:json-schemas 负责，这里不重复报 */
    }
  }
  return defined;
}

// 返回 null = git 没跑起来（本次没有读数），调用方必须据此亮 error 而不是按 0 算。
function collectReferencedTasks() {
  // 带文件名（不带 -h）——第 ⑤ 类豁免（设计文档预告的待建脚本）要按**来源文件**
  // 判定「这处引用是否被文档自己标注为尚不存在」，只知道目标名判不了。
  const grep = git(['grep', '-I', '-n', '-E', 'npm run [a-zA-Z0-9:_-]+']);
  if (!grep.ok) return null;
  const referenced = new Map(); // target -> { count, sources: Map(file -> [lineNo]) }
  for (const line of grep.out.split('\n')) {
    const sep1 = line.indexOf(':');
    const sep2 = line.indexOf(':', sep1 + 1);
    if (sep1 < 0 || sep2 < 0) continue;
    const file = toPosix(line.slice(0, sep1));
    const lineNo = Number(line.slice(sep1 + 1, sep2));
    const body = line.slice(sep2 + 1);
    // 一行里可能有**多个** `npm run X`（fixture 里就有
    // 「`npm run gate:release` `npm run arch:god`」这种）。
    // 原实现用 `git grep -o` 每个匹配单独成行；改成带文件名后整行只回来一次，
    // 若只取第一个匹配就会漏掉同行后面的目标 ⇒ 实测数偏小、基线虚高。
    // 这里用全局正则把该行的所有目标都取出来。
    const matches = [...body.matchAll(/npm run ([a-zA-Z0-9:_-]+)/g)];
    if (matches.length === 0) continue;
    for (const match of matches) {
      const target = match[1];
      // `npm run --workspace …` 之类的 flag 形态不是目标名。
      if (target.startsWith('-')) continue;
      // 通配符截断 / 占位符 / 测试夹具里的假命令名 —— 不是「文档承诺了这条命令」，
      // 详见 isNonTargetTask() 上方注释。
      if (isNonTargetTask(target)) continue;
      if (!referenced.has(target)) referenced.set(target, { count: 0, sources: new Map() });
      const entry = referenced.get(target);
      entry.count += 1;
      if (!entry.sources.has(file)) entry.sources.set(file, []);
      entry.sources.get(file).push(lineNo);
    }
  }
  return referenced;
}

// ── 第 ⑤ 类豁免：设计文档预告的「待建脚本」（2026-11-27 加）───────────────
//
// 规则本意：「文档承诺了一条命令，它必须真的存在」。但有一类引用**不是承诺**：
// 设计文档在施工总案里列出「本轮要新建的脚本」，并**在同一处标注了它现在不存在**
// （如「不存在（本次新增，A4）」「未跑（脚本不存在）」）。
// 那不是"承诺了却没实现"，那是**施工计划本身**——文档已经诚实交代了状态。
//
// 判据（全部满足才豁免）：
//   ① 来源文件是 **.md 源文档**（html 孪生是渲染镜像，跟着源文档走，不单独计）；
//   ② 该引用所在行**上下文 ±2 行**内出现明确的「尚不存在」标注词
//      （不存在 / 尚未实现 / 未跑 / 本次新增 / 待建 / 待实现 / ABSENT / 尚未落地）；
//   ③ 该目标的**所有**引用处都满足 ①②——只要有一处把它当成既有命令承诺，
//      它就是真悬空，不豁免。
//
// 为什么要严格：豁免错了 = 真的承诺被放过（漏报）；判据收紧的代价只是
// 多几条 warning，而本仓的口径是「误报比漏报更贵」——所以宁可漏豁免。
const PENDING_TASK_MARKERS = /不存在|尚未实现|未跑|本次新增|待建|待实现|ABSENT|尚未落地/;

// 该行的上下文（±2 行）里是否有「尚不存在」标注。
// **只对 .md 源文档生效**：docs/html/ 是 md 的渲染孪生（build_docs_site.js 产出），
// 它的行号与上下文都和源文档不对应，且「该目标是否被预告为待建」这件事
// 由源文档说了算 —— 孪生只是镜像，不参与判定。
function isPendingTaskReference(relFile, lineNo) {
  if (!/\.md$/i.test(relFile)) return false;
  let lines;
  try {
    lines = fs.readFileSync(path.join(repoRoot, relFile), 'utf8').split('\n');
  } catch {
    return false;
  }
  if (!Number.isInteger(lineNo) || lineNo < 1) return false;
  const ctx = lines.slice(Math.max(0, lineNo - 3), lineNo + 2).join('\n');
  return PENDING_TASK_MARKERS.test(ctx);
}

function checkDanglingTasks(findings, counts) {
  const defined = collectDefinedScripts();
  const referenced = collectReferencedTasks();
  // 两个来源都是 git。git 缺席时二者皆空 → 「悬空 0 处」= 假绿，
  // 而实测真值是 104（基线 101，即真实存在 3 处超基线回归）。
  if (!defined || !referenced) {
    reportGitUnavailable(findings, 'dangling-task', 'npm run 任务入口悬空');
    return;
  }
  const pendingExempt = [];
  const dangling = [];
  for (const [target, entry] of referenced) {
    if (defined.has(target)) continue;
    // 判定只看 **md 源文档**的引用处：docs/html/ 是渲染孪生，
    // 它的行号与上下文和源文档不对应，不能用它来判断"是否被预告为待建"。
    // 源文档的判定成立 ⇒ 孪生镜像跟着成立（孪生由源文档生成）。
    const mdSources = [...entry.sources.entries()].filter(([file]) => /\.md$/i.test(file));
    const allPending = mdSources.length > 0
      && mdSources.every(([file, lineNos]) => lineNos.every(ln => isPendingTaskReference(file, ln)));
    if (allPending) {
      pendingExempt.push(`${target}（${mdSources.map(([f, ls]) => `${f}:${ls.join(',')}`).join(' | ')}）`);
      continue;
    }
    dangling.push(target);
  }
  dangling.sort();
  counts['dangling-task'] = dangling.length;
  if (dangling.length === 0 && pendingExempt.length === 0) return;

  const preview = dangling.slice(0, 12).join(', ');
  if (dangling.length > 0) {
    findings.push({
      id: 'dangling-task',
      severity: 'warning',
      message: `${dangling.length} 个被引用的 npm run 目标没有对应脚本定义（[DESIGN-LAY-005] 第 5.1 节）。`,
      detail: `${preview}${dangling.length > 12 ? ` …（共 ${dangling.length} 个，全量用 --list=dangling-task）` : ''}`,
      full: dangling,
    });
  }
  // 豁免项单独作为 info 上报：设计文档预告的「待建脚本」不是承诺，
  // 但"有多少条被豁免"必须可见，否则豁免就成了看不见的黑洞。
  if (pendingExempt.length > 0) {
    findings.push({
      id: 'dangling-task-exempt',
      severity: 'info',
      message: `${pendingExempt.length} 个「设计文档预告的待建脚本」已豁免（引用处自标注了尚不存在 = 施工计划，不是承诺）。`,
      detail: `豁免判据见 check-repo-layout.js 的 isPendingTaskReference 注释；`
        + `只要有一处引用把它当成既有命令承诺，它仍会被判悬空。清单：${pendingExempt.join(' | ')}`,
      full: pendingExempt,
    });
  }
}

// ── 规则 5：跨 workspace 的深层相对 require ───────────────────────────────
function workspaceRootOf(relFile) {
  // 取最长匹配，使 core/delivery/channel/khyquant/frontend 优先于 core/delivery/channel/khyquant。
  let best = null;
  for (const root of WORKSPACE_ROOTS) {
    if (relFile === root || relFile.startsWith(`${root}/`)) {
      if (!best || root.length > best.length) best = root;
    }
  }
  return best;
}

// 纯 re-export 壳文件：整个文件（去掉注释与空行）就是一句
// `module.exports = require('…')`。这是仓库里刻意的**兼容别名**手法 ——
// services/backend 保持自己的稳定路径，实现归 core/delivery/channel/khyquant 所有。
// 它不引入逻辑耦合，只是一个路径别名，所以不计入 cross-layer-require；
// 但仍会做存在性校验（落到 unresolved-require），因为壳指空是必崩的。
const SHIM_CACHE = new Map();
function isPureReexportShim(relFile) {
  if (SHIM_CACHE.has(relFile)) return SHIM_CACHE.get(relFile);
  let verdict = false;
  try {
    const body = fs
      .readFileSync(path.join(repoRoot, relFile), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('//'))
      .join(' ');
    verdict = /^module\.exports\s*=\s*require\((['"])[^'"]+\1\);?$/.test(body);
  } catch {
    verdict = false;
  }
  SHIM_CACHE.set(relFile, verdict);
  return verdict;
}

// require 目标能否解析到磁盘上真实存在的东西（Node 的 CJS 解析顺序简化版）。
function resolvesOnDisk(relTarget) {
  const base = path.join(repoRoot, relTarget);
  const candidates = [base, `${base}.js`, `${base}.json`, `${base}.node`, `${base}.cjs`];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return true;
    } catch { /* 忽略 */ }
  }
  try {
    if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
      return ['index.js', 'index.json', 'package.json'].some(n => fs.existsSync(path.join(base, n)));
    }
  } catch { /* 忽略 */ }
  return false;
}

// git grep 按行匹配，会把注释里举例的 require 也抓进来（本仓库注释里大量引用
// 路径做说明）。只用行内特征排除，够用且零依赖：行首是 // 或 *（块注释续行）
// 或 #，或者 // 出现在 require( 之前。
function looksLikeComment(rawLine, requireIndex) {
  const trimmed = rawLine.trimStart();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('#')) {
    return true;
  }
  const lineComment = rawLine.indexOf('//');
  return lineComment >= 0 && lineComment < requireIndex;
}

// ── 防御性懒 require 识别（domain-direction 的第三条豁免）──────────────────
//
// 为什么需要它：`constants/prompts.js` 这类**共享底座**为了在调用期拿到
// 「业务侧的可选增强」（人设、角色、地理位置、引用清单…），用的是
// `try { require('../services/x') } catch { /* 缺失即降级 */ }`。
// 这种写法**不建立静态依赖**（模块缺失时功能降级而非崩），但 git grep
// 只认字面量 require，于是把它判成「D3 反向 require D1」的架构违规。
//
// 这与本守卫既有的一处口径完全一致——`unresolved-require` 的基线说明里
// 写着：「5 处…在 try/catch 内的**可选 require**（缺失即降级，**是设计
// 而非崩溃**）」。d3-purity 只是漏了同一条豁免，于是 37 处设计意图被
// 当成架构债记进基线，基线从此虚高、棘轮从此失灵。
//
// 判据（必须够严，否则会放过真违规）：
//   ① require **在某个 try {…} 块体内**（含嵌套，取最小的那个 try）；
//   ② 该 try 有**配套的 catch**（try-without-catch 不是豁免）；
//   ③ catch 块体内**没有 throw**（重抛 = 仍然把失败当致命，不豁免）。
// 三条全中才算防御性。顶层硬依赖、catch 里重抛的，一律照旧判违规。
//
// 实现：零依赖（与本文件只用 node 内置模块的约束一致），做括号配对。
// 字符串内容保留（路径在引号里，抹掉就匹配不到），但把其中的括号字符
// 替换成空格以免干扰配对；模板串内容全抹（可能含任意 ${} 插值）。
function maskForBraceScan(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === '/' && c2 === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (c === '/' && c2 === '*') {
      out += '  '; i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i += 1; }
      out += '  '; i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c; out += q; i += 1;
      while (i < n) {
        if (src[i] === '\\') { out += src[i] + (src[i + 1] || ' '); i += 2; continue; }
        if (src[i] === q) { out += q; i += 1; break; }
        const ch = src[i];
        out += (ch === '(' || ch === ')' || ch === '{' || ch === '}') ? ' ' : ch;
        i += 1;
      }
      continue;
    }
    if (c === '`') {
      out += '`'; i += 1;
      while (i < n) {
        if (src[i] === '\\') { out += '  '; i += 2; continue; }
        if (src[i] === '`') { out += '`'; i += 1; break; }
        out += src[i] === '\n' ? '\n' : ' '; i += 1;
      }
      continue;
    }
    out += c; i += 1;
  }
  return out;
}

// 找出所有 try {…} 及其配套 catch，返回每个 try 的区间与 catch 体。
function collectTryBlocks(masked) {
  const blocks = [];
  const re = /\btry\s*\{/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    const braceStart = masked.indexOf('{', m.index);
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < masked.length; i += 1) {
      if (masked[i] === '{') depth += 1;
      else if (masked[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) continue;
    const after = masked.slice(end + 1, end + 400);
    const cm = /^\s*catch\s*(\([^)]*\))?\s*\{/.exec(after);
    if (!cm) {
      blocks.push({ tryStart: m.index, tryEnd: end, catchBody: null });
      continue;
    }
    const catchBrace = end + 1 + after.indexOf('{', cm.index);
    let cdepth = 0;
    let cend = -1;
    for (let i = catchBrace; i < masked.length; i += 1) {
      if (masked[i] === '{') cdepth += 1;
      else if (masked[i] === '}') {
        cdepth -= 1;
        if (cdepth === 0) { cend = i; break; }
      }
    }
    blocks.push({
      tryStart: m.index,
      tryEnd: end,
      catchBody: cend > 0 ? masked.slice(catchBrace, cend) : '',
    });
  }
  return blocks;
}

// 判断某个 require 是否为防御性懒 require。
// 传入该文件里**所有** require 的位置与 spec，按 spec 匹配到具体那一条。
function buildDefensiveRequireIndex(relFile) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(repoRoot, relFile), 'utf8');
  } catch {
    return new Map();
  }
  const masked = maskForBraceScan(raw);
  const blocks = collectTryBlocks(masked);
  const index = new Map();
  const re = /require\(\s*['"](\.[^'"]*)['"]\s*\)/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    const owner = blocks
      .filter(b => m.index > b.tryStart && m.index < b.tryEnd)
      .sort((a, b) => (b.tryEnd - b.tryStart) - (a.tryEnd - a.tryStart))[0];
    let defensive = false;
    if (owner && typeof owner.catchBody === 'string') {
      // catch 里重抛 = 失败仍是致命的，不算防御性
      defensive = !/\bthrow\b/.test(owner.catchBody);
    }
    // 行号：masked 与 raw 的行结构一致（只替换字符不改行数），
    // 但 CRLF 的 \r 也算一个字符——用换行符计数，避免 \r 造成偏移。
    const line = masked.slice(0, m.index).split('\n').length;
    if (!index.has(m[1])) index.set(m[1], []);
    index.get(m[1]).push({ index: m.index, line, defensive });
  }
  return index;
}

function isTestFixture(relFile) {
  return /(?:^|\/)(?:tests?|__tests__)(?:\/|$)/.test(relFile)
    || /(?:^|\.)test\.[cm]?js$/.test(relFile);
}

// ── 拓展路径漂移（[DESIGN-TOOL-002] §4.1 的机器化）─────────────────────────
// 为什么单列一条而不是靠 unresolved-require：那条只看 `../../` 起步的深层 require，
// 于是漏掉两类「搬目录搬坏了」的典型：
//   ① 单层 `../lib/x` —— 拓展从 core/scripts/<子目录>/ 挪到 core/delivery/extension/scripts/<id>/ 后，
//      同一个 `../lib` 指向的已经不是同一个地方了；
//   ② `path.resolve(__dirname, '../../..')` 这类爬根算术 —— 它**不会**在加载期抛错，
//      只会静默算出一个错的根，然后在运行时表现为「什么都没探测到」。②比①危险得多。
// 只查 core/delivery/extension/：拓展是会被整体搬动的那类目录，深度敏感的代码在这里最脆。
function collectExtensionSources() {
  const out = [];
  const root = path.join(repoRoot, EXTENSION_ROOT_REL);
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { return; }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'vendor' || entry.name === '.git') continue;
        walk(abs);
      } else if (/\.[cm]?js$/.test(entry.name)) {
        out.push(abs);
      }
    }
  };
  walk(root);
  return out;
}

// 从任意目录往上找到它所属拓展的根（带 khy.extension.json 的那一层）。
// 找不到就返回 null —— core/delivery/extension/ 下也存在还没上契约的目录，那由 extension-contract 管。
function extensionRootOf(dir) {
  const stop = path.join(repoRoot, EXTENSION_ROOT_REL);
  let cur = dir;
  while (cur.startsWith(stop) && cur !== stop) {
    if (fs.existsSync(path.join(cur, 'khy.extension.json'))) return cur;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return null;
}

function checkExtensionPathDrift(findings, counts) {
  const RELATIVE_REQUIRE = /require\(\s*['"](\.[^'"]*)['"]\s*\)/g;
  // 只接全字面量参数：出现变量就判不了，交给人。
  // 不认死 `path.` 这个接收者：`require('path').resolve(...)`、`nodePath.join(...)` 一样要认。
  // 第一个实参就是 __dirname 已经是足够强的特征，再要求接收者叫 path 只会漏。
  const DIRNAME_JOIN = /\.(?:join|resolve)\(\s*__dirname\s*,([^)]*)\)/g;
  const LITERAL = /^\s*(['"])(.*?)\1\s*$/;
  const broken = [];

  for (const abs of collectExtensionSources()) {
    const rel = toPosix(path.relative(repoRoot, abs));
    let src;
    try {
      src = fs.readFileSync(abs, 'utf8');
    } catch { continue; }
    const dir = path.dirname(abs);
    const lineOf = (index) => src.slice(0, index).split('\n').length;
    const lineTextOf = (index) => src.slice(src.lastIndexOf('\n', index) + 1, src.indexOf('\n', index) + 1 || undefined);

    RELATIVE_REQUIRE.lastIndex = 0;
    for (let m = RELATIVE_REQUIRE.exec(src); m; m = RELATIVE_REQUIRE.exec(src)) {
      const lineText = lineTextOf(m.index);
      if (looksLikeComment(lineText, lineText.indexOf('require('))) continue;
      const target = path.resolve(dir, m[1]);
      if (!resolvesOnDisk(toPosix(path.relative(repoRoot, target)))) {
        broken.push(`${rel}:${lineOf(m.index)} → require('${m[1]}')（不存在）`);
      }
    }

    DIRNAME_JOIN.lastIndex = 0;
    for (let m = DIRNAME_JOIN.exec(src); m; m = DIRNAME_JOIN.exec(src)) {
      const pieces = m[1].split(',').map(x => x.trim()).filter(Boolean);
      const parts = [];
      let allLiteral = pieces.length > 0;
      for (const piece of pieces) {
        const lm = piece.match(LITERAL);
        if (!lm) { allLiteral = false; break; }
        parts.push(...lm[2].split('/').filter(Boolean));
      }
      // 只查「往上爬」的：不以 .. 开头的是脚本自己旁边的路径（如运行时自建的输出
      // 目录），与所在深度无关，天然不会因为搬家而漂。
      if (!allLiteral || parts[0] !== '..') continue;
      const lineText = lineTextOf(m.index);
      if (looksLikeComment(lineText, 0)) continue;
      const target = path.resolve(dir, ...parts);

      if (parts.every(part => part === '..')) {
        // 纯 `..` 序列 = 拿某个祖先目录当基准。在拓展里只有两个落点说得通：
        // **仓库根**（要读仓库里的东西）或**本拓展内部**（含自己的根，如 test/ 往上一层）。
        // 落在两者之间的 core/delivery/extension/ 或 core/delivery/extension/<分类>/ 上没有任何意义 —— 那是布局
        // 的中间层，不是谁的根 —— 而这恰恰是拓展被搬深一层后必然出现的症状。
        // 这一条不能靠「路径存不存在」来判：那些中间目录**都存在**，正是它让这类漂移
        // 完全无声（不抛错、不报缺失，只是从此什么都探测不到）。所以直接钉死落点。
        const extRoot = extensionRootOf(dir);
        const inExt = extRoot && (target === extRoot || target.startsWith(extRoot + path.sep));
        if (path.resolve(target) !== path.resolve(repoRoot) && !inExt) {
          broken.push(`${rel}:${lineOf(m.index)} → __dirname/${parts.join('/')} `
            + `落在 ${toPosix(path.relative(repoRoot, target)) || '.'}，`
            + '既不是仓库根也不在本拓展内（爬根层数算错）');
        }
        continue;
      }

      // 带具体段的：有的当 require 说明符用（无扩展名），所以要试模块后缀；
      // 这里问的是「存不存在」，不是「node 能不能 require」——用 existsSync 而不是
      // resolvesOnDisk，后者会因为目录里没有 index.js 就把一个真实存在的目录判为不存在。
      const hit = ['', '.js', '.cjs', '.mjs', '.json'].some(ext => fs.existsSync(target + ext));
      if (!hit) {
        broken.push(`${rel}:${lineOf(m.index)} → __dirname/${parts.join('/')}（不存在）`);
      }
    }
  }

  counts['extension-path-drift'] = broken.length;
  if (broken.length > 0) {
    findings.push({
      id: 'extension-path-drift',
      severity: 'warning',
      message: `${broken.length} 处拓展内的相对路径指向磁盘上不存在的位置（搬目录时级数算错）。`,
      detail: '相对 require 会在加载期抛 MODULE_NOT_FOUND；__dirname 爬根算术不抛错，'
        + `只会静默算错根、到运行时才表现为「什么都没找到」。首例：${broken.slice(0, 4).join(' | ')}`,
      full: broken,
    });
  }
}

function checkCrossLayerRequires(findings, counts) {
  // 搜索范围**从 WORKSPACE_ROOTS 派生**，不再另写一份目录清单。
  //
  // ★ 2026-10-04：此前这里硬编码 `services apps software platform tools extensions`。
  // 方案P 迁移后**六个目录全部不存在**，`git grep` 对不存在的 pathspec 返回空
  // —— 整个规则从未执行，`cross-layer-require` / `unresolved-require` 恒为 0。
  // 与 WORKSPACE_ROOTS 的失效是**同一处真源的两次写死**：修一个漏一个。
  // 故此处只保留一份真源（WORKSPACE_ROOTS 的顶层段），迁移后自动跟随。
  const SEARCH_PATHS = [...new Set(WORKSPACE_ROOTS.map((r) => r.split('/')[0]))];
  const grep = git([
    'grep',
    '-n',
    '-I',
    '-E',
    "require\\(['\"](\\.\\./){2,}",
    '--',
    ...SEARCH_PATHS,
  ]);
  if (!grep.ok) {
    // git 缺席时 grep 返回空 → 两个 metric 都读成 0 = 假绿（实测 cross-layer-require
    // 真值 37，基线 37 —— 假绿会把这个「刚好卡在基线上」的存量也一起藏掉）。
    reportGitUnavailable(findings, 'cross-layer-require', '跨 workspace 深层 require');
    return;
  }
  const out = grep.out;

  const offenders = [];
  const unresolved = [];
  let shimCount = 0;

  for (const line of out.split('\n')) {
    if (!line.trim() || line.includes('node_modules/')) continue;
    const firstColon = line.indexOf(':');
    const secondColon = line.indexOf(':', firstColon + 1);
    if (firstColon < 0 || secondColon < 0) continue;
    const file = toPosix(line.slice(0, firstColon));
    // require() 只可能出现在 JS 里；.json 清单（如 khy.module.json 的 `_test_dialect_note`
    // 等散文注记）里提到 `require('../../x')` 只是文字说明，git grep 会连它一起抓，
    // 再按清单自身目录解析 `../` 必然算出双写路径的假悬空。排除非可执行 JSON。
    // 同理排除散文文档：模块 README 常**引用**别的源文件里那行 require（照抄 ../ 级数），
    // 但按 README 自己的目录解析必然算错一级——README.html 是它的 LAY-5 孪生，同一类。
    // 判据始终是「可执行文件里的 require 指向不存在路径 = 必崩」，散文不会执行，不在此列。
    if (file.endsWith('.json') || file.endsWith('.md') || file.endsWith('.markdown')
      || file.endsWith('.html')) continue;
    // 这条规则约束可发布的运行时模块图。测试可直接加载相邻 workspace 的
    // fixture / implementation 做契约验证，不会形成产品运行时依赖边。
    if (isTestFixture(file)) continue;
    const lineNo = line.slice(firstColon + 1, secondColon);
    const body = line.slice(secondColon + 1);

    const specMatch = body.match(/require\(['"]((?:\.\.\/){2,}[^'"]*)['"]\)?/);
    if (!specMatch) continue;
    if (looksLikeComment(body, specMatch.index)) continue;
    const spec = specMatch[1];

    const wsRoot = workspaceRootOf(file);
    if (!wsRoot) continue;

    // 解析 require 目标，判断是否逃出了 workspace 根。
    const resolved = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)));
    const escapes = !(resolved === wsRoot || resolved.startsWith(`${wsRoot}/`));

    // 指向不存在的路径 = 潜伏崩溃（多半是搬文件时 ../ 少算/多算一级）。
    // 惰性 require（写在函数体里）不会在启动期暴露，只在跑到那条命令时炸。
    if (!resolvesOnDisk(resolved)) {
      unresolved.push(`${file}:${lineNo} → ${resolved}（不存在）`);
      continue;
    }

    if (!escapes) continue;

    if (isPureReexportShim(file)) {
      shimCount += 1;
      continue;
    }
    offenders.push(`${file}:${lineNo} → ${resolved}`);
  }

  counts['cross-layer-require'] = offenders.length;
  counts['unresolved-require'] = unresolved.length;
  if (shimCount > 0) counts['_reexport-shims'] = shimCount;

  if (offenders.length > 0) {
    findings.push({
      id: 'cross-layer-require',
      severity: 'warning',
      message: `${offenders.length} 处跨 workspace 的深层相对 require（[DESIGN-LAY-005] 第二节禁止边）。`
        + `${shimCount > 0 ? ` 另有 ${shimCount} 处纯 re-export 壳文件按兼容别名豁免。` : ''}`,
      detail: `应改为 workspace 包名（如 @khy/shared）。首例：${offenders.slice(0, 3).join(' | ')}`,
      full: offenders,
    });
  }

  if (unresolved.length > 0) {
    findings.push({
      id: 'unresolved-require',
      severity: 'warning',
      message: `${unresolved.length} 处深层相对 require 指向磁盘上不存在的路径（潜伏崩溃）。`,
      detail: `多为搬迁文件时 ../ 级数算错；惰性 require 只在跑到那条命令时才炸。首例：${unresolved.slice(0, 4).join(' | ')}`,
      full: unresolved,
    });
  }
}

// ── 规则 11：五域（D1–D5）依赖方向 ───────────────────────────────────────
// 判据真源：docs/10_规范/registry/DOMAIN-DEPS.json（域划分与禁止边都在那里，本函数
// 不硬编码任何路径清单 —— 改登记表即改守卫）。设计依据：5-3-1 §5「单向依赖」，
// 落地口径见 [RESEARCH-018] §2.1/§2.3 与 §4 C-7。
// 为什么只管两条边（D3 纯净性、任何域 →D5）：D2→D1 与 archDebtScan R1
// （src/services/** → src/cli/**）是同一批边，两处判定就是两份真源
// （[MGMT-STD-008] §2.2「重叠即违规」）；那条归 R1 的基线棘轮管。
const DOMAIN_DEPS_PATH = path.join(repoRoot, 'docs', '10_规范', 'registry', 'DOMAIN-DEPS.json');

function loadDomainDeclaration() {
  try {
    return JSON.parse(fs.readFileSync(DOMAIN_DEPS_PATH, 'utf8'));
  } catch {
    return null;
  }
}

// 登记表里的 roots 拍平成 (prefix, domain) 表；同一文件命中多个前缀时取**最长前缀**，
// 于是 core/runtime/node/backend/src/services/domain 归 D2 而不是它的父集 services。
function buildDomainPrefixes(decl) {
  const out = [];
  for (const [id, def] of Object.entries(decl.domains || {})) {
    for (const root of def.roots || []) {
      const prefix = toPosix(String(root)).replace(/\/+$/, '');
      if (prefix) out.push({ prefix, domain: id });
    }
  }
  return out;
}

function domainOf(rel, prefixes) {
  let best = null;
  for (const p of prefixes) {
    if (rel === p.prefix || rel.startsWith(`${p.prefix}/`)) {
      if (!best || p.prefix.length > best.prefix.length) best = p;
    }
  }
  return best ? best.domain : null;
}

function checkDomainDirection(findings, counts) {
  // 不预置 counts['domain-direction'] = 0：本规则有几条**没测成**的路径
  // （声明缺失 / 无扫描源 / git 跑不起来），预置 0 会让它们读成「测过是 0」=
  // 假绿。读数只在真正扫完时写（见下方 violations.length）。
  const decl = loadDomainDeclaration();
  if (!decl) {
    // 只在「本仓确实有规范登记表目录」时把缺失判成 error：测试用临时 fixture 指向
    // 一个最小仓库（core/scripts/tests/check-repo-layout.test.js），那里根本没有规范区，
    // 报 error 会让所有既有 fixture 用例误红。
    const hasRegistryDir = fs.existsSync(path.join(repoRoot, 'docs', '10_规范', 'registry'));
    if (!hasRegistryDir) return;
    // 声明缺失时守卫没有判据 —— 这不是「全绿」，必须亮红，否则域边界会无声消失。
    findings.push({
      id: 'domain-direction',
      severity: 'error',
      message: '五域依赖声明缺失：docs/10_规范/registry/DOMAIN-DEPS.json 读不到或不是合法 JSON。',
      detail: 'domain-direction 规则的全部判据来自该登记表（真源 [RESEARCH-018] §2.1/§4 C-7）。',
    });
    return;
  }

  const prefixes = buildDomainPrefixes(decl);
  const enforced = (decl.enforced || []).map(rule => ({
    id: rule.id,
    clause: rule.clause || '',
    from: new Set(rule.from || []),
    forbid: new Set(rule.forbidTargets || []),
  }));
  if (prefixes.length === 0 || enforced.length === 0) {
    findings.push({
      id: 'domain-direction',
      severity: 'error',
      message: '五域依赖声明为空（domains[].roots 或 enforced[] 缺项），规则无法判定。',
      detail: `已解析 domains=${Object.keys(decl.domains || {}).length} enforced=${enforced.length}`,
    });
    return;
  }

  // 扫描源 = 所有被 enforced.from 点名的域的 roots（D5 作为源不受限：工程脚本读
  // 运行时代码是它的职责，见登记表的 _asymmetry）。
  const fromDomains = new Set(enforced.flatMap(r => [...r.from]));
  const sourceRoots = [...new Set(
    prefixes.filter(p => fromDomains.has(p.domain)).map(p => p.prefix)
  )].filter(root => fs.existsSync(path.join(repoRoot, root)));
  if (sourceRoots.length === 0) {
    findings.push({
      id: 'domain-direction',
      severity: 'error',
      message: 'domain-direction 无扫描源：DOMAIN-DEPS.json 点名的域 roots 在磁盘上一个都不存在。',
      detail: `enforced.from=${[...fromDomains].join('/')}`,
    });
    return;
  }

  // 不复用 git()：它在任何异常时返回空串，对本规则等于「扫不到 = 全绿」的 fail-open
  // （规则 10 A2-7：判定失败禁止静默降级为放行）。这里要区分「没有违规」与「没扫成」。
  let out;
  try {
    out = cp.execFileSync('git', ['grep', '-n', '-I', '-E', "require\\(['\"]\\.", '--', ...sourceRoots], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (err) {
    // git grep 的「零命中」是 exit 1 且无输出，那不是故障；其余（含 buffer 超限）必须报出来。
    if (err.status === 1 && !err.stdout) out = '';
    else {
      // 不写 counts['domain-direction']：本次**没读数**，不是「读数是 0」。
      // 预置 0 会让下游把「没扫成」当成实测 0 去跟台账对账（BUG-024 的假零来源）。
      findings.push({
        id: 'domain-direction',
        severity: 'error',
        message: `domain-direction 扫描未成功（git grep 失败：${String(err.message).split('\n')[0]}）—— 本规则不 fail-open。`,
        detail: `扫描源：${sourceRoots.join(', ')}；本次该 metric 没有读数，不得当成 0 参与对账。`,
      });
      return;
    }
  }

  const violations = [];
  const byRule = {};
  const defensiveExempt = [];
  const defensiveIndexCache = new Map();
  for (const line of out.split('\n')) {
    if (!line.trim() || line.includes('node_modules/')) continue;
    const firstColon = line.indexOf(':');
    const secondColon = line.indexOf(':', firstColon + 1);
    if (firstColon < 0 || secondColon < 0) continue;
    const file = toPosix(line.slice(0, firstColon));
    if (!/\.[cm]?js$/.test(file)) continue;
    if (isTestFixture(file)) continue;
    const lineNo = line.slice(firstColon + 1, secondColon);
    const body = line.slice(secondColon + 1);

    const specMatch = body.match(/require\(\s*(['"])(\.[^'"]*)\1/);
    if (!specMatch) continue;
    if (looksLikeComment(body, specMatch.index)) continue;

    const srcDomain = domainOf(file, prefixes);
    if (!srcDomain) continue;

    const rawTarget = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(file), specMatch[2])));
    const target = rawTarget.replace(/\.[cm]?js$|\.json$/, '');
    const dstDomain = domainOf(target, prefixes);
    if (!dstDomain) continue;

    const rule = enforced.find(r => r.from.has(srcDomain) && r.forbid.has(dstDomain));
    if (!rule) continue;

    // 防御性懒 require 豁免：try{require(...)}catch{不重抛} = 设计意图，
    // 不是架构债（判据见 buildDefensiveRequireIndex 的注释）。
    // 豁免的**单独计数并上报**，不静默丢弃——棘轮看到的是真违规数。
    if (!defensiveIndexCache.has(file)) {
      defensiveIndexCache.set(file, buildDefensiveRequireIndex(file));
    }
    const candidates = defensiveIndexCache.get(file).get(specMatch[2]) || [];
    // 同一 spec 在同文件可能有多处 require，且可能一处防御性、一处不是。
    // **按行号精确配对**：取「行号与本次违规行一致」的那条；
    // 行号对不上时（git grep 行号与文件偏移换算口径不同）退化为
    // 「该 spec 的所有候选都是防御性」才豁免——保守方向。
    const lineNoNum = Number(lineNo);
    const sameLine = candidates.find(c => c.line === lineNoNum);
    const isDefensive = sameLine
      ? sameLine.defensive
      : (candidates.length > 0 && candidates.every(c => c.defensive));
    if (isDefensive) {
      defensiveExempt.push(`${file}:${lineNo} ${srcDomain}→${dstDomain} → ${target}`);
      continue;
    }

    byRule[rule.id] = (byRule[rule.id] || 0) + 1;
    violations.push(`${file}:${lineNo} ${srcDomain}→${dstDomain} → ${target}`);
  }

  counts['domain-direction'] = violations.length;
  if (violations.length === 0 && defensiveExempt.length === 0) return;

  const breakdown = Object.entries(byRule)
    .map(([id, n]) => `${id} ${n} 处`)
    .join('，');
  findings.push({
    id: 'domain-direction',
    severity: 'warning',
    message: `${violations.length} 处跨域禁止边（${breakdown}；判据 DOMAIN-DEPS.json，真源 [RESEARCH-018] §4 C-7）。`,
    detail: '共享底座 D3（utils/ + constants/）不得反向 require 运行时/业务/交付面；'
      + `任何运行时代码不得伸进工程档案区 D5。首例：${violations.slice(0, 4).join(' | ')}`,
    full: violations,
  });

  // 豁免项单独作为 info 上报：它们不是违规，但要让"有多少条设计意图被豁免"可见，
  // 否则豁免就成了看不见的黑洞。
  if (defensiveExempt.length > 0) {
    findings.push({
      id: 'domain-direction-exempt',
      severity: 'info',
      message: `${defensiveExempt.length} 处「防御性懒 require」已豁免（try{require(...)}catch{不重抛} = 缺失即降级，是设计而非架构债）。`,
      detail: `豁免判据见 check-repo-layout.js 的 buildDefensiveRequireIndex 注释；`
        + `顶层硬依赖与 catch 里重抛的仍照旧判违规。首例：${defensiveExempt.slice(0, 4).join(' | ')}`,
      full: defensiveExempt,
    });
  }
}

// ── functional-unit：功能单元缺件（[RESEARCH-018] §4 C-4）────────────────────
// 判据两半的**范围**都取自 DOMAIN-DEPS.json 的 D2 roots，功能单元 = root 的直接子目录
// （§2.3 模板里 `D2/trajectory/` 那一整个业务上下文）。守卫里刻意不再另列一份目录清单，
// 否则「什么算 D2」会长出两份真源（[MGMT-STD-008] §2.2）。
//
// 这条是**存在性**判据，不是质量判据：它只问「同名测试在不在同一个目录、单元目录里有
// 没有 README」，不问测试是否有效、README 是否空洞。§5 结论 2 写明共置率「不是目录问题，
// 搬目录治不了」，所以本规则的作用是把缺口变成一根只降不升的读数，供 P3 逐上下文补件时
// 计量，而不是替代人判断内容。
const FUNCTIONAL_UNIT_SUBRULES = {
  'test-colocated': '5-3-1 §3 功能单元含测试 / [RESEARCH-018] §2.3「*.test.js 与源同目录」',
  'readme-missing': '5-3-1 §3 功能单元含文档 / [RESEARCH-018] §2.3 README.md（谁要 / 为什么 / 怎么验）',
};

const SOURCE_UNIT_EXT_RE = /\.(?:[cm]?js)$/;
const COLOCATED_TEST_EXTS = ['.test.js', '.test.cjs', '.test.mjs'];

function listUnitSourceFiles(absDir, relDir, acc) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const abs = path.join(absDir, entry.name);
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!entry.name.startsWith('.') && entry.name !== 'node_modules') {
        listUnitSourceFiles(abs, rel, acc);
      }
      continue;
    }
    if (!entry.isFile() || !SOURCE_UNIT_EXT_RE.test(entry.name)) continue;
    if (COLOCATED_TEST_EXTS.some(ext => entry.name.endsWith(ext))) continue;
    acc.push({ abs, rel, base: entry.name.replace(SOURCE_UNIT_EXT_RE, '') });
  }
  return acc;
}

// 磁盘扫描会把 gitignore 掉的**构建产物**当成核心域源文件。实测事故：
// core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs（17.7 MB，.gitignore:137 命中）
// 单独把 entry-buffer 从基线 2667 顶到 2668 并升级为 error —— 而 C-5 判据管的是
// 「新**代码**禁直写核心域」，产物不是代码，补 manifest 既无意义也不该做。
// 一次 `git check-ignore --stdin` 批量剔除；git 不可用（迷你 fixture 仓）时**不剔**，
// 宁可保留原读数，也不给规则开出静默放行的口子。
function dropGitIgnoredSources(files) {
  if (!files.length) return files;
  let out;
  try {
    out = cp.execFileSync('git', ['check-ignore', '--stdin', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
      input: files.map((f) => toPosix(f.rel)).join('\0'),
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    return files;
  }
  const ignored = new Set(String(out).split('\0').filter(Boolean));
  if (ignored.size === 0) return files;
  return files.filter((f) => !ignored.has(toPosix(f.rel)));
}

function checkFunctionalUnit(findings, counts) {
  counts['functional-unit'] = 0;
  // 与 domain-direction 共用声明文件：读不到时那边已经亮红，这里不重复报，
  // 免得一份坏 JSON 变成两条 finding 互相掩盖真实原因。
  const decl = loadDomainDeclaration();
  if (!decl) return;
  // 登记表里没声明 D2 = 这个仓库还没有「业务上下文」这一域，规则无从判起（测试用的
  // 迷你登记表正是这种仓库）。声明了 D2 但 roots 落空则相反 —— 那是判据目标消失了，
  // 按「判定失败禁止静默降级为放行」（规则 10 A2-7）亮 error。
  if (!decl.domains || !decl.domains.D2) return;
  const roots = (decl.domains.D2.roots || []).filter(Boolean);
  const present = roots.filter(root => {
    try {
      return fs.statSync(path.join(repoRoot, root)).isDirectory();
    } catch {
      return false;
    }
  });
  if (roots.length === 0 || present.length === 0) {
    findings.push({
      id: 'functional-unit',
      severity: 'error',
      message: 'functional-unit 无扫描源：DOMAIN-DEPS.json 声明了 D2，但它的 roots 在磁盘上一个都不存在。',
      detail: `roots=${JSON.stringify(roots)}（真源 [RESEARCH-018] §4 C-4）。本规则不 fail-open。`,
    });
    return;
  }

  const violations = [];
  const byRule = {};
  const bump = (ruleId) => { byRule[ruleId] = (byRule[ruleId] || 0) + 1; };
  let unitTotal = 0;
  let contextTotal = 0;

  for (const root of present) {
    const rootAbs = path.join(repoRoot, root);
    // 判据 ①README：功能单元 = root 的直接子目录（§2.3 模板的 D2/<上下文>/ 那一层）。
    for (const context of listSubdirs(rootAbs)) {
      contextTotal += 1;
      if (fs.existsSync(path.join(rootAbs, context, 'README.md'))) continue;
      bump('readme-missing');
      violations.push(`${root}/${context}/ 缺 README.md（${FUNCTIONAL_UNIT_SUBRULES['readme-missing']}）`);
    }
    // 判据 ②共置测试：D2 内每个源文件（含裸挂在 root 上的，它只是没有归属单元，
    // 测试共置仍要求）。
    for (const src of dropGitIgnoredSources(listUnitSourceFiles(rootAbs, root, []))) {
      unitTotal += 1;
      const hit = COLOCATED_TEST_EXTS.some(ext => fs.existsSync(path.join(path.dirname(src.abs), src.base + ext)));
      if (hit) continue;
      bump('test-colocated');
      violations.push(`${src.rel} 缺 ${src.base}.test.js（${FUNCTIONAL_UNIT_SUBRULES['test-colocated']}）`);
    }
  }
  violations.sort();

  counts['functional-unit'] = violations.length;
  if (violations.length === 0) return;

  const breakdown = Object.entries(byRule)
    .map(([id, n]) => `${id} ${n} 处`)
    .join('，');
  findings.push({
    id: 'functional-unit',
    severity: 'warning',
    message: `${violations.length} 处功能单元缺件（${breakdown}；判据 [RESEARCH-018] §4 C-4，范围取 DOMAIN-DEPS.json 的 D2 roots）。`,
    detail: `D2 实测 ${contextTotal} 个功能单元目录、${unitTotal} 个源文件。两半都是纯新增可降项：`
      + '补一份单元级 README 降一处，补一个同名同目录测试降一处。'
      + `首例：${violations.slice(0, 3).join(' | ')}`,
    full: violations,
  });
}

// ── 规则：源码入口缓冲（entry-buffer）───────────────────────────────────────
// 判据真源 [RESEARCH-018] §4 C-5「核心域内新文件必须带 lifecycle: staged→stable 记录」
// 与 §3 P5 行「新代码必须先落 D5/quarantine/<日期>/ 再晋级，晋级判据 = 有测试 + 有 README
// + fan-in 声明」。适用范围（核心域）、缓冲区位置、manifest 文件名与阶段取值都取自
// DOMAIN-DEPS.json 的 _entry_buffer 块 —— 不在这里硬编码目录清单（同一张表已是域清单真源）。
const ENTRY_BUFFER_SUBRULES = {
  'manifest-missing': '5-3-1 §4「新代码禁直写核心域」/ [RESEARCH-018] §4 C-5「核心域内新文件必须带 lifecycle: staged→stable 记录」',
  'manifest-invalid': '同上 C-5：记录存在但不可用（JSON 非法 / domain 不在五域表 / lifecycle.stage 取值非法）',
  'manifest-overstates-edge': '5-3-1 §5 依赖方向 / [RESEARCH-018] §2.3「khy.module.json 声明允许依赖的域」—— 单元自述的依赖面不得宽于本表名义边界',
  'promotion-incomplete': '[RESEARCH-018] §3 P5 晋级判据 = 有测试 + 有 README + fan-in 声明',
  'buffer-missing': '5-3-1 §4 入口缓冲：缓冲区目录本身不存在，「先入缓冲再晋级」这条路径就无从谈起',
};

// 从文件所在目录向上走到它所属 declared root（含 root 本身），取第一份 manifest。
// 一个单元 = 一层目录，§2.3 模板里 khy.module.json 住在单元目录而不是逐文件挂。
function findGoverningManifest(startDir, stopDir, manifestName) {
  let dir = path.resolve(startDir);
  const stop = path.resolve(stopDir);
  for (;;) {
    const candidate = path.join(dir, manifestName);
    if (fs.existsSync(candidate)) return { abs: candidate, dir };
    if (dir === stop || !dir.startsWith(`${stop}${path.sep}`)) return null;
    dir = path.dirname(dir);
  }
}

function checkEntryBuffer(findings, counts) {
  counts['entry-buffer'] = 0;
  // 与 domain-direction / functional-unit 共用声明文件：读不到时那边已经亮红，
  // 这里不重复报，免得一份坏 JSON 变成两条 finding 互相掩盖真实原因。
  const decl = loadDomainDeclaration();
  if (!decl) return;
  const eb = decl._entry_buffer;
  // 本仓还没采纳入口缓冲机制（测试用的迷你登记表正是这种仓库）→ 整条规则静默。
  if (!eb) return;
  const manifestName = eb.manifestName || 'khy.module.json';
  const stages = eb.stages || ['staged', 'stable'];
  const coreIds = (eb.coreDomains || []).filter(Boolean);
  const domains = decl.domains || {};

  const rootsOf = [];
  let declaredRoots = 0;
  for (const id of coreIds) {
    for (const root of ((domains[id] && domains[id].roots) || []).filter(Boolean)) {
      declaredRoots += 1;
      try {
        if (fs.statSync(path.join(repoRoot, root)).isDirectory()) {
          rootsOf.push({ id, root: toPosix(root).replace(/\/+$/, '') });
        }
      } catch { /* 磁盘上不存在 = 未落地的 root，不参与扫描 */ }
    }
  }
  // 声明了核心域却一个扫描源都没有：判据目标消失，按规则 10 A2-7 不 fail-open。
  if (coreIds.length === 0 || declaredRoots === 0 || rootsOf.length === 0) {
    findings.push({
      id: 'entry-buffer',
      severity: 'error',
      message: 'entry-buffer 无扫描源：DOMAIN-DEPS.json 声明了 _entry_buffer，但它的 coreDomains 在本表里找不到任何落地 roots。',
      detail: `coreDomains=${JSON.stringify(coreIds)}（真源 [RESEARCH-018] §4 C-5）。本规则不 fail-open。`,
    });
    return;
  }

  const violations = [];
  const byRule = {};
  const bump = (ruleId) => { byRule[ruleId] = (byRule[ruleId] || 0) + 1; };

  if (eb.bufferRoot && !fs.existsSync(path.join(repoRoot, eb.bufferRoot))) {
    bump('buffer-missing');
    violations.push(`${eb.bufferRoot}/ 缓冲区目录不存在（${ENTRY_BUFFER_SUBRULES['buffer-missing']}）`);
  }

  // D2 的 root 嵌在 D1 的 root 里（domain/ 在 services/ 之下），同一物理文件只记一次。
  const files = new Map();
  for (const { root } of rootsOf) {
    for (const src of dropGitIgnoredSources(listUnitSourceFiles(path.join(repoRoot, root), root, []))) {
      if (!files.has(src.rel)) files.set(src.rel, { ...src, root });
    }
  }

  const manifestCache = new Map();
  const loadManifest = (abs) => {
    if (manifestCache.has(abs)) return manifestCache.get(abs);
    let parsed = null;
    let error = null;
    try {
      parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      error = err.message;
    }
    const hit = { parsed, error };
    manifestCache.set(abs, hit);
    return hit;
  };
  // README / fan-in 是**单元级**判据，一个 manifest 只报一次；共置测试是文件级判据。
  const unitLevelReported = new Set();
  let recorded = 0;

  const sorted = [...files.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const src of sorted) {
    const rootEntry = rootsOf.find(r => r.root === src.root);
    const gov = findGoverningManifest(path.dirname(src.abs), path.join(repoRoot, rootEntry.root), manifestName);
    const short = `${src.rel}`;
    if (!gov) {
      bump('manifest-missing');
      violations.push(`${short} 无生命周期记录：从所在目录到 ${src.root} 边界内找不到 ${manifestName}（${ENTRY_BUFFER_SUBRULES['manifest-missing']}）`);
      continue;
    }
    const { parsed, error } = loadManifest(gov.abs);
    const relManifest = toPosix(path.relative(repoRoot, gov.abs));
    if (error) {
      bump('manifest-invalid');
      violations.push(`${short} 的记录 ${relManifest} 不是合法 JSON：${error}（${ENTRY_BUFFER_SUBRULES['manifest-invalid']}）`);
      continue;
    }
    const stage = parsed && parsed.lifecycle ? parsed.lifecycle.stage : null;
    const domainId = parsed ? parsed.domain : null;
    if (!stages.includes(stage)) {
      bump('manifest-invalid');
      violations.push(`${short} 的记录 ${relManifest} 缺 lifecycle.stage 或取值不在 ${JSON.stringify(stages)}（实测 ${JSON.stringify(stage)}）（${ENTRY_BUFFER_SUBRULES['manifest-invalid']}）`);
      continue;
    }
    if (!domains[domainId]) {
      bump('manifest-invalid');
      violations.push(`${short} 的记录 ${relManifest} 声明 domain=${JSON.stringify(domainId)}，五域表里没有这一域（${ENTRY_BUFFER_SUBRULES['manifest-invalid']}）`);
      continue;
    }
    recorded += 1;

    const nominal = (domains[domainId].mayDependOn || []);
    const declared = Array.isArray(parsed.mayDependOn) ? parsed.mayDependOn : null;
    if (declared) {
      const overstates = declared.filter(id => !nominal.includes(id));
      if (overstates.length > 0) {
        bump('manifest-overstates-edge');
        violations.push(`${relManifest} 声明 mayDependOn 含 ${JSON.stringify(overstates)}，超出 ${domainId} 名义边界 ${JSON.stringify(nominal)}（${ENTRY_BUFFER_SUBRULES['manifest-overstates-edge']}）`);
      }
    }

    // 晋级判据对两个阶段都判：staged 是「还没达标」，stable 是「声称已晋级却判据不齐」——
    // 后者更该亮，因为它是一张已经被人签过字的假合格证。
    const unitKey = gov.abs;
    const unitMissing = [];
    if (!fs.existsSync(path.join(gov.dir, 'README.md'))) unitMissing.push('缺单元级 README.md');
    if (!Number.isInteger(parsed.fanIn)) unitMissing.push(`fan-in 未声明（fanIn=${JSON.stringify(parsed.fanIn)}，须为整数）`);
    if (unitMissing.length > 0 && !unitLevelReported.has(unitKey)) {
      unitLevelReported.add(unitKey);
      bump('promotion-incomplete');
      violations.push(`${relManifest}（stage=${stage}）：${unitMissing.join('、')}（${ENTRY_BUFFER_SUBRULES['promotion-incomplete']}）`);
    }
    const hasTest = COLOCATED_TEST_EXTS.some(ext => fs.existsSync(path.join(path.dirname(src.abs), src.base + ext)));
    if (!hasTest) {
      bump('promotion-incomplete');
      violations.push(`${short}（stage=${stage}）缺同名同目录测试 ${src.base}.test.js（${ENTRY_BUFFER_SUBRULES['promotion-incomplete']}）`);
    }
  }

  counts['entry-buffer'] = violations.length;
  if (violations.length === 0) return;
  const breakdown = Object.entries(byRule).map(([id, n]) => `${id} ${n} 处`).join('，');
  findings.push({
    id: 'entry-buffer',
    severity: 'warning',
    message: `${violations.length} 处入口缓冲缺件（${breakdown}；判据 [RESEARCH-018] §4 C-5，范围取 DOMAIN-DEPS.json 的 _entry_buffer.coreDomains）。`,
    detail: `核心域实测 ${files.size} 个源文件，其中 ${recorded} 个已有可用记录。降法只有两种：`
      + '给单元补一份 khy.module.json（覆盖其下所有文件，一次降多处），或让 staged 单元补齐晋级判据。'
      + `首例：${violations.slice(0, 3).join(' | ')}`,
    full: violations,
  });
}

// ── 基线 ────────────────────────────────────────────────────────────────
function loadBaseline() {
  try {
    return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

// ── 规则：项目画像漂移（S1 观察者，advisory only）──────────────────────────
// 画像包 core/works/record/ai/PROFILE.yaml 是「视图」：里面的路径、规则 ID、门禁命令
// 必须仍与仓库一致。漂移只记录、不阻断（PROCESS-008 PP-3：S1/S2 必须旁路记录）。
function checkProjectProfile(findings) {
  const profileFile = path.join(repoRoot, 'core/works/record/ai/PROFILE.yaml');
  if (!fs.existsSync(profileFile)) {
    return;
  }
  try {
    const {
      loadProfilePack,
      validateProfilePack,
    } = require('../../../core/runtime/node/backend/src/services/domain/project/projectProfile/profilePack');
    const loaded = loadProfilePack(repoRoot);
    if (!loaded.ok) {
      findings.push({
        id: 'profile-drift',
        severity: 'info',
        message: `项目画像无法解析（${loaded.reason}），本段不参与判定`,
        detail: loaded.error || '',
      });
      return;
    }
    const res = validateProfilePack(loaded.pack, repoRoot);
    for (const f of res.findings) {
      findings.push({
        id: 'profile-drift',
        severity: 'info',
        message: `项目画像漂移：${f.kind} — ${f.detail}`,
      });
    }
  } catch (err) {
    findings.push({
      id: 'profile-drift',
      severity: 'info',
      message: `项目画像检查失败：${err && err.message ? err.message : 'unknown'}`,
    });
  }
}

function main() {
  const unknown = [...promotedIds, ...listIds].filter(id => !ALL_FINDING_IDS.has(id));
  if (unknown.length > 0) {
    console.error(`check-repo-layout: 未知的 --promote / --list id: ${unknown.join(', ')}`);
    console.error(`  可用 id: ${[...ALL_FINDING_IDS].join(', ')}`);
    process.exit(2);
  }

  const findings = [];
  const counts = {};

  checkRootWhitelist(findings);
  checkRootShadowDirs(findings);
  checkShadowDirsSubtree(findings);
  checkRootJunk(findings);
  checkDocsIndexFirst(findings);
  checkDocsIndexComplete(findings, counts);
  checkLayerRegistry(findings, counts);
  checkRootCatalogued(findings, counts);
  checkDanglingTasks(findings, counts);
  checkCrossLayerRequires(findings, counts);
  checkExtensionContract(findings, counts);
  checkExtensionIdHardcode(findings, counts);
  checkExtensionPathDrift(findings, counts);
  checkDomainDirection(findings, counts);
  checkFunctionalUnit(findings, counts);
  checkEntryBuffer(findings, counts);
  checkProjectProfile(findings);

  if (updateBaseline) {
    // ── 批准硬闸（2026-11-27 加）────────────────────────────────────────
    // 刷棘轮基线必须有人点头。缺 --approved-by 时**拒绝执行且一个字节都不写**。
    // 理由见文件头 --approved-by 处的注释：原实现是全量重写所有 metric 的
    // 计数且不要求任何批准 ⇒ "想让 CI 变绿"就能合法化任何新增违规。
    if (!baselineApprovedBy || baselineApprovedBy.startsWith('--')) {
      console.error('check-repo-layout: 刷新棘轮基线必须由人批准。');
      console.error('  基线是「实测存量」的快照，不是愿望；只许因**真的修掉了违规**而下调，');
      console.error('  不许因「想让检查通过」而刷新。');
      console.error('  请先说明：这次刷新是因为修掉了哪几处违规、降幅是否与修复逐条对上，');
      console.error('  然后带上批准人重跑：');
      console.error('    node core/scripts/ci/check-repo-layout.js --update-baseline --approved-by <批准人>');
      process.exit(1);
    }
    // 基线是**实测存量**，不是愿望。git 跑不起来时有几个 metric 根本没读数
    // （counts 里缺键），`counts[id] || 0` 会把「没测」写成 0 —— 那不是把
    // 基线调低，是把棘轮拆了。拒绝写入。
    if (gitFailure) {
      console.error('check-repo-layout: git 不可用 —— 拒绝更新基线。');
      console.error(`  git 错误：${gitFailure}`);
      console.error('  本次有 metric 没有读数（未测 ≠ 0），写进基线等于把「没测」固化成「测过是 0」。');
      process.exit(1);
    }
    // 保留 baseline json 里 `_` 前缀的说明字段（_note/_source/_meaning），
    // 否则每次下调基线都会把「只降不升」这条约定的解释顺手删掉。
    const prev = loadBaseline() || {};
    const prevCounts = (prev && prev.counts) || {};
    const next = {};
    for (const [k, v] of Object.entries(prev)) {
      if (k.startsWith('_')) next[k] = v;
    }
    next.updated = new Date().toISOString().slice(0, 10);
    next.counts = {};
    for (const id of BASELINE_IDS) next.counts[id] = counts[id] || 0;
    // ── 留痕（2026-11-27 加）────────────────────────────────────────────
    // 原实现只写一个 updated 日期，**看不出谁刷的、为什么刷、哪些 metric 变了**。
    // 留痕让「刷基线」这个动作可审计：谁、何时、每个 metric 的 old→new。
    next.approvedBy = baselineApprovedBy;
    next.approval = {
      by: baselineApprovedBy,
      at: new Date().toISOString(),
      reason: String(
        (args.find(a => a.startsWith('--reason=')) || '--reason=').slice('--reason='.length) || ''
      ).trim() || '(未填写理由)',
      deltas: Object.fromEntries(
        Array.from(BASELINE_IDS).map(id => [id, {
          old: prevCounts[id] === undefined ? null : prevCounts[id],
          new: next.counts[id],
          delta: prevCounts[id] === undefined ? null : next.counts[id] - prevCounts[id],
        }])
      ),
    };
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    console.log(`check-repo-layout: 基线已更新 → ${toPosix(path.relative(repoRoot, BASELINE_PATH))}`);
    console.log(`  ${JSON.stringify(next.counts)}`);
    console.log(`  批准人：${baselineApprovedBy}`);
    console.log(`  变化：${JSON.stringify(next.approval.deltas)}`);
    return;
  }

  const baseline = loadBaseline();
  const regressions = [];
  for (const id of BASELINE_IDS) {
    const allowed = baseline && baseline.counts && Number.isInteger(baseline.counts[id])
      ? baseline.counts[id]
      : null;
    const actual = counts[id] || 0;
    if (allowed === null) continue;
    if (actual > allowed) regressions.push({ id, allowed, actual });
  }

  // 基线只降不升：超出即升为 error（这才是棘轮，不然基线只是个数字）。
  const effectiveSeverity = (finding) => {
    if (finding.severity !== 'warning') return finding.severity;
    if (finding.id && promotedIds.has(finding.id)) return 'error';
    if (regressions.some(r => r.id === finding.id)) return 'error';
    if (strictWarnings) return 'error';
    return 'warning';
  };

  if (jsonMode) {
    // 与 check-delivery-baseline.js 的 --json 同形：counts 即各 metric 的实测值，
    // findings 带 id，消费方按 id 取数即可。
    process.stdout.write(JSON.stringify({
      counts,
      baseline: (baseline && baseline.counts) || null,
      baselineUpdated: (baseline && baseline.updated) || null,
      regressions,
      findings: findings.map((f) => ({ id: f.id, severity: f.severity, message: f.message })),
    }, null, 2));
    process.stdout.write('\n');
  } else {
    console.log('check-repo-layout: 层级/结构守卫（真源 [DESIGN-LAY-005] + [MGMT-STD-001]）');
    console.log(`counts: ${JSON.stringify(counts)}`);
  }
  if (baseline && baseline.counts && !jsonMode) {
    console.log(`baseline: ${JSON.stringify(baseline.counts)} (updated ${baseline.updated || 'n/a'})`);
  } else if (!jsonMode) {
    console.log('baseline: 缺失 —— 跑 node core/scripts/ci/check-repo-layout.js --update-baseline 建立');
  }

  if (jsonMode) {
    if (regressions.length > 0 || findings.some(finding => effectiveSeverity(finding) === 'error')) {
      process.exit(1);
    }
    return;
  }

  if (findings.length === 0) {
    console.log('result: 无结构发现，层级规范全绿。');
  } else {
    console.log('result:');
    for (const finding of findings) {
      const eff = effectiveSeverity(finding);
      const mark = eff !== finding.severity ? ` (promoted from ${finding.severity})` : '';
      console.log(` - [${eff}]${mark} ${finding.message} (id: ${finding.id})`);
      if (finding.detail) console.log(`   ${finding.detail}`);
      if (listIds.has(finding.id) && Array.isArray(finding.full)) {
        for (const item of finding.full) console.log(`     · ${item}`);
      }
    }
  }

  for (const r of regressions) {
    console.error(`check-repo-layout: ${r.id} 超出基线（基线 ${r.allowed}，实测 ${r.actual}）—— 只允许下降。`);
    console.error('  修掉新增违规，或在确有正当理由时用 --update-baseline 显式下调/记录。');
  }

  if (findings.some(finding => effectiveSeverity(finding) === 'error')) {
    process.exit(1);
  }
}

// 只在作为 CLI 直接运行时才执行 —— main() 会在有 error 时 process.exit(1)，
// 若在 require 时无条件跑，任何想复用下面这些纯函数的测试都会被直接终止进程。
if (require.main === module) {
  main();
}

module.exports = {
  isRootJunkName,
  findRootJunkEntries,
  checkRootShadowDirs,
  checkShadowDirsSubtree,
  checkRootJunk,
  checkProjectProfile,
  ROOT_JUNK_FILE_RES,
  ROOT_JUNK_DIR_RES,
  findUncataloguedRootEntries,
  topLevelNamesCoveredByRegistry,
  findStaleRegistryKeys,
  LAYERS,
  CROSSCUTTING,
  ROOT_CATALOG,
};
