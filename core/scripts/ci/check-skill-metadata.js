#!/usr/bin/env node
'use strict';

/**
 * check-skill-metadata.js — 技能元数据纪律（SKILL.md frontmatter + 目录级 catalog）的执行器。
 *
 * ## 为什么需要它
 *
 * 技能一多，缺 `version` / `risk_level` / `status` 的 SKILL.md 会静默混进来：运行时
 * `skillLoader.validateSkill()` 只把缺字段堆进 warnings 数组，没有任何东西在提交前拦它；
 * 检索层与将来的 catalog 消费方只能盲信 frontmatter。本守卫把「元数据齐不齐」从人眼
 * 变成可跑的命令。动机与判据来源：`works/data/khy/feedback/desirecore-study/desirecore-study-report.md:92`
 * （最小 frontmatter name / version / risk_level / status / tags + 一份 catalog schema 校验脚本）。
 *
 * ## 判定面（边界写全，漏一条就会误判）
 *
 * | 在面内 | 判什么 |
 * |---|---|
 * | `core/runtime/node/backend/src/skills/` 子树内任意深度的 `SKILL.md` | frontmatter 必填 / 枚举 / 数组形态 |
 * | `core/runtime/node/backend/src/skills/` 子树内任意深度的 `catalog-metadata.v1.json` | 目录级 catalog 结构（存在即校验） |
 *
 * 明确**不在**面内的两处，理由各自不同：
 *
 * 1. `core/runtime/node/backend/src/data/cliAnythingRegistry/skills/` 子树（本轮实测 60 个 SKILL.md，
 *    只有 name / description）。不纳入是因为那是第三方 CLI 的登记数据，不是本仓维护的技能；
 *    纳入前必须先解决解析口径问题 —— 该目录的 `description` 用 `>-` 折叠标量，而共用的
 *    `_parseYamlSimple` 不处理折叠语法，实测得到的是**字面量字符串 `">-"`**（不是空串）。
 *    所以扩判定面会产生的是「description 的值为 >-」这种**内容假阳性**，而非「缺 description」
 *    这种缺失假阳性 —— 写这条注释时按实测结果描述，别按直觉写成空串。
 * 2. `works/data/khy/skills/` 与 `~/.khy/skills/`（项目级 / 用户级技能）是 gitignore 的本机态，
 *    提交前守卫看不到它们，纳进来只会恒报零样本。
 *
 * ## 必填集与运行时真源的分工
 *
 * `REQUIRED_FIELDS` = `skillLoader.validateSkill()` 的六项（name / version / description /
 * layer / tags / platforms，`skillLoader.js:405-422` 逐项 warnings.push，是运行时的唯一真源）
 * **加上** risk_level / status（调研报告 :92）。本表是 validateSkill 的**超集**：按本表放行的
 * 技能在运行时不会再触发缺字段警告，不存在「守卫放行、运行时仍报警」的两套口径。
 * frontmatter 解析也只用 `parseSkillContent` 一个解析器，不另写 YAML。
 *
 * `ENUMS` 里 layer 的取值来自 validateSkill 自己的警告文案「(system|application|domain)」，
 * 不是本守卫发明的枚举；risk_level 与 status 的取值（见 `CATALOG_ENUMS` 同款）取自调研报告
 * 描述的对端形态，**尚待人拍板**（S1 不阻断，改枚举只改这一个常量）。
 *
 * ## catalog 判据今天零样本（如实说明，不是遗漏）
 *
 * 判定面内 6 个自有 SKILL.md 全部没有 catalog 文件（本轮 `dir /s /b ... catalog-metadata*` 实测
 * 无任何文件），故「存在即校验」的 catalog 判据在真实树上样本为 0，只能被 fixture 覆盖。
 * 取「存在即校验」而不是「每个技能目录必须有一个 catalog」：后者一上线就要求给 6 个现存技能
 * 补新文件，那属于另一个改动集。catalog schema 的消费方只有本脚本与它的单测 —— ajv 不在 CI
 * 保证范围内（pr-gate 用 `install:core:ignore-scripts`），故 schema 是约定真源，脚本用一张与它
 * 逐项比对的必填/枚举表实现同样的约束，单测负责钉住两处不漂移。
 *
 * ## 门档语义（规则 8 / PROCESS-008 PP-1..PP-3）
 *
 * `STAGE` 是阶段唯一权威（`FEATURE-OWNERSHIP.json` 的 rollout 段只是镜像，
 * `check-rollout-stage.js` 会比对两者，漂移即报）。S1/S2 时 `severityFor()` 把全部判据
 * 降为 warning 且 `main()` 恒 exit 0；升到 S3 后才派生 error 参与放行 —— 缺一个必填字段
 * 就退出码 1 是 S3 的行为，不是现在的行为。severity 只在 `severityFor()` 一处派生：
 * 写死在判定处的话，S1 与 S3 会输出完全相同的结果，升阶后仍然不拦截而所有守卫全绿。
 *
 * ## 用法
 *
 *   node core/scripts/ci/check-skill-metadata.js                    # 全量（git ls-files）
 *   node core/scripts/ci/check-skill-metadata.js --changed          # commit 快档（只看暂存集）
 *   node core/scripts/ci/check-skill-metadata.js --worktree         # 工作区（含未暂存/未跟踪）
 *   node core/scripts/ci/check-skill-metadata.js --files=a,b        # 指定文件
 *   node core/scripts/ci/check-skill-metadata.js --json             # 机器可读
 *   node core/scripts/ci/check-skill-metadata.js --scenario=<名>     # 离线场景（不读盘）
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
// frontmatter 只用一个解析器：与运行时 skillLoader 共用 _parseYamlSimple。
const { parseSkillContent } = require('../../runtime/node/backend/src/skills/skillLoader');

const ROOT = path.resolve(__dirname, '../../..');

// ── 阶段常量：唯一权威（FEATURE-OWNERSHIP.json 的 rollout 段只是镜像）──────────
const STAGE = 'S1';

const SKILLS_ROOT = 'core/runtime/node/backend/src/skills';
const SKILL_MD_RE = /(?:^|\/)SKILL\.md$/;
const CATALOG_RE = /(?:^|\/)catalog-metadata\.v1\.json$/;
const FRONTMATTER_RE = /^---\s*\n/;

/**
 * 必填 frontmatter 字段。前六项 = skillLoader.validateSkill() 的判据（运行时唯一真源），
 * 后两项 = 调研报告 desirecore-study-report.md:92 的最小集。
 */
const REQUIRED_FIELDS = [
  'name',
  'version',
  'description',
  'layer',
  'tags',
  'platforms',
  'risk_level',
  'status',
];

/** 取值为枚举的字段（只查必填字段，不替可选字段发明约束）。 */
const ENUMS = {
  risk_level: ['low', 'medium', 'high'],
  status: ['active', 'experimental', 'deprecated'],
  layer: ['system', 'application', 'domain'],
};

/** 必须是数组的字段：`_parseYamlSimple` 对 `[a, b]` 与 block list 都给数组，标量即缺陷。 */
const ARRAY_FIELDS = ['tags', 'platforms'];

// ── catalog 约定（与 schemas/catalog-metadata.v1.schema.json 逐项对应，单测比对）───

const CATALOG_VERSION = '1';
const CATALOG_REQUIRED = ['catalogVersion', 'skills'];
const CATALOG_ALLOWED_KEYS = ['catalogVersion', 'skills'];
const CATALOG_ENTRY_REQUIRED = ['name', 'path'];
const CATALOG_ENTRY_ALLOWED_KEYS = ['name', 'path', 'version', 'riskLevel', 'status'];
const CATALOG_ENUMS = {
  riskLevel: ['low', 'medium', 'high'],
  status: ['active', 'experimental', 'deprecated'],
};

// ── 判定（纯函数，零 I/O，便于离线单测）──────────────────────────────────────

function severityFor(criterion, stage = STAGE) {
  // S1/S2 观察期：一律 warning，且不参与放行（PP-3）
  if (stage === 'S1' || stage === 'S2') return 'warning';
  return 'error';
}

function labelOf(severity) {
  return severity === 'error' ? '[ERROR]' : '[WARN ]';
}

function normalize(rel) {
  return String(rel || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function isJudged(rel) {
  const p = normalize(rel);
  if (!p.startsWith(`${SKILLS_ROOT}/`)) return false;
  return SKILL_MD_RE.test(p) || CATALOG_RE.test(p);
}

/** 空值：未写、写成空串、或数组写成了空列表。 */
function isEmptyValue(v) {
  if (v === undefined || v === null || v === '') return true;
  return Array.isArray(v) && v.length === 0;
}

/** 找 `key:` 首次出现的行号，让 finding 可定位；找不到落 1。 */
function lineOfKey(content, key) {
  const re = new RegExp(`^${key}\\s*:`);
  const lines = String(content).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) return i + 1;
  }
  return 1;
}

/**
 * SKILL.md 的 frontmatter 判据。
 *
 * frontmatter 整段缺失时只报一条：此时每个必填字段都「缺」，逐字段报会把一个文件
 * 撑成 8 条同源 finding，快档信噪比归零。
 */
function skillFindings(content, rel, push) {
  if (!FRONTMATTER_RE.test(content)) {
    push(
      'skill-frontmatter-absent',
      1,
      `${rel} 没有 YAML frontmatter（文件须以 --- 开头）；运行时 skillLoader 会把整个文件当正文，元数据判据全部落空`
    );
    return;
  }

  const { meta } = parseSkillContent(content, rel);
  for (const key of REQUIRED_FIELDS) {
    const value = meta[key];
    if (isEmptyValue(value)) {
      push('skill-frontmatter-missing-field', lineOfKey(content, key), `${rel} 缺必填 frontmatter 字段 ${key}`);
      continue;
    }
    if (ARRAY_FIELDS.includes(key) && !Array.isArray(value)) {
      push(
        'skill-frontmatter-bad-type',
        lineOfKey(content, key),
        `${rel} 的 ${key} 应为数组（[a, b] 或 block list），实为标量 ${JSON.stringify(value)}`
      );
      continue;
    }
    if (ENUMS[key] && !ENUMS[key].includes(value)) {
      push(
        'skill-frontmatter-bad-enum',
        lineOfKey(content, key),
        `${rel} 的 ${key}=${JSON.stringify(value)} 不在枚举 ${ENUMS[key].join(' / ')} 内`
      );
    }
  }
}

/** 目录级 catalog 判据：只查结构，不解析 path 指向的文件（那是 I/O，判定函数不读盘）。 */
function catalogFindings(content, rel, push) {
  let data;
  try {
    data = JSON.parse(content);
  } catch (err) {
    push('skill-catalog-invalid-json', 1, `${rel} 不是合法 JSON：${err.message}`);
    return;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    push('skill-catalog-malformed', 1, `${rel} 顶层必须是对象（catalogVersion + skills）`);
    return;
  }

  for (const key of CATALOG_REQUIRED) {
    if (!(key in data)) push('skill-catalog-malformed', 1, `${rel} 缺必填字段 ${key}`);
  }
  for (const key of Object.keys(data)) {
    if (!CATALOG_ALLOWED_KEYS.includes(key)) {
      push('skill-catalog-malformed', 1, `${rel} 含未登记字段 ${key}（schema additionalProperties:false）`);
    }
  }
  if ('catalogVersion' in data && data.catalogVersion !== CATALOG_VERSION) {
    push(
      'skill-catalog-malformed',
      1,
      `${rel} 的 catalogVersion 必须为 "${CATALOG_VERSION}"（文件名里的 v1），实为 ${JSON.stringify(data.catalogVersion)}`
    );
  }

  if (!('skills' in data)) return;
  if (!Array.isArray(data.skills)) {
    push('skill-catalog-malformed', 1, `${rel} 的 skills 应为数组，实为 ${typeof data.skills}`);
    return;
  }

  data.skills.forEach((item, index) => {
    const where = `skills[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      push('skill-catalog-malformed', 1, `${rel} 的 ${where} 必须是对象`);
      return;
    }
    for (const key of CATALOG_ENTRY_REQUIRED) {
      if (isEmptyValue(item[key])) push('skill-catalog-malformed', 1, `${rel} 的 ${where} 缺必填字段 ${key}`);
    }
    for (const key of Object.keys(item)) {
      if (!CATALOG_ENTRY_ALLOWED_KEYS.includes(key)) {
        push('skill-catalog-malformed', 1, `${rel} 的 ${where} 含未登记字段 ${key}`);
      }
    }
    for (const [key, allowed] of Object.entries(CATALOG_ENUMS)) {
      if (key in item && !allowed.includes(item[key])) {
        push(
          'skill-catalog-malformed',
          1,
          `${rel} 的 ${where}.${key}=${JSON.stringify(item[key])} 不在枚举 ${allowed.join(' / ')} 内`
        );
      }
    }
  });
}

/**
 * 判定一个文件的内容。纯函数：同样输入必得同样输出，不读盘、不看时间。
 * @param {{path:string, content:string}} entry
 * @param {{stage?:string}} [opts]
 * @returns {Array<{criterion:string,severity:string,line:number,message:string}>}
 */
function evaluateFile(entry, opts = {}) {
  const stage = opts.stage || STAGE;
  const rel = normalize(entry.path);
  if (!isJudged(rel)) return [];
  const content = String(entry.content == null ? '' : entry.content);
  const out = [];
  const push = (criterion, line, message) => {
    out.push({ criterion, severity: severityFor(criterion, stage), line, message });
  };
  if (SKILL_MD_RE.test(rel)) skillFindings(content, rel, push);
  else catalogFindings(content, rel, push);
  return out;
}

/** 对一批条目求值。纯函数。 */
function evaluate(entries, opts = {}) {
  const stage = opts.stage || STAGE;
  const findings = [];
  for (const entry of entries || []) {
    const rel = normalize(entry.path);
    for (const hit of evaluateFile(entry, { stage })) findings.push({ ...hit, file: rel });
  }
  return findings;
}

function summarize(findings) {
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  return { errors, warnings, total: findings.length };
}

// ── 采集（唯一的 I/O 面）─────────────────────────────────────────────────────

function gitLines(args) {
  try {
    return execFileSync('git', args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 1e8,
    })
      .split(/\r?\n/)
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 解析 `--files=`：必须区分「传了但为空」与「没传」—— 空值会静默落到真实暂存集，
 * 而本仓暂存集常有数千项，视角会整个错位。
 */
function filesArgOrNull(argv) {
  const hit = argv.find((a) => a.startsWith('--files='));
  return hit ? hit.slice('--files='.length) : null;
}

function collect(argv) {
  const explicit = filesArgOrNull(argv);
  let candidates;
  if (explicit !== null) {
    candidates = explicit.split(',').map((s) => normalize(s.trim())).filter(Boolean);
  } else if (argv.includes('--changed')) {
    candidates = gitLines(['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
  } else if (argv.includes('--worktree')) {
    candidates = gitLines(['ls-files', '-m', '-o', '--exclude-standard']).concat(gitLines(['ls-files', '-c']));
  } else {
    candidates = gitLines(['ls-files']);
  }

  const wanted = [...new Set(candidates)].filter(isJudged);
  const entries = [];
  for (const rel of wanted) {
    try {
      entries.push({ path: rel, content: fs.readFileSync(path.join(ROOT, rel), 'utf8') });
    } catch {
      /* 已删除或不可读：跳过，不阻断 */
    }
  }
  const mode = explicit !== null ? 'files'
    : argv.includes('--changed') ? 'changed'
      : argv.includes('--worktree') ? 'worktree' : 'full';
  return { entries, scanned: wanted.length, mode };
}

// ── 离线场景（供人工复核与测试复现，不读盘）──────────────────────────────────

const COMPLIANT_SKILL = [
  '---',
  'name: demo-skill',
  'version: 1.0.0',
  'description: 合规样例，供离线场景与单测复现。',
  'layer: application',
  'lifecycle: development',
  'tags: [demo, fixture]',
  'platforms: [khy-os]',
  'risk_level: low',
  'status: active',
  '---',
  '',
  '# Demo Skill',
  '',
].join('\n');

const COMPLIANT_CATALOG = JSON.stringify(
  {
    catalogVersion: '1',
    skills: [
      { name: 'demo-skill', path: 'demo-skill/SKILL.md', version: '1.0.0', riskLevel: 'low', status: 'active' },
    ],
  },
  null,
  2
);

const SCENARIOS = {
  compliant: [
    { path: 'core/runtime/node/backend/src/skills/demo/demo-skill/SKILL.md', content: COMPLIANT_SKILL },
    { path: 'core/runtime/node/backend/src/skills/demo/catalog-metadata.v1.json', content: COMPLIANT_CATALOG },
  ],
  'missing-required': [
    {
      path: 'core/runtime/node/backend/src/skills/quant/quant-analysis/SKILL.md',
      // 现树真实形态：六项齐、缺 risk_level 与 status
      content: [
        '---',
        'name: quant-analysis',
        'version: 1.0.0',
        'description: 现树样例。',
        'layer: domain',
        'tags: [quant, analysis]',
        'platforms: [khy-quant]',
        '---',
        '',
      ].join('\n'),
    },
  ],
  'bad-enum': [
    {
      path: 'core/runtime/node/backend/src/skills/quant/quant-analysis/SKILL.md',
      content: COMPLIANT_SKILL.replace('risk_level: low', 'risk_level: critical'),
    },
  ],
  'scalar-array-field': [
    {
      path: 'core/runtime/node/backend/src/skills/quant/quant-analysis/SKILL.md',
      content: COMPLIANT_SKILL.replace('tags: [demo, fixture]', 'tags: demo'),
    },
  ],
  'absent-frontmatter': [
    { path: 'core/runtime/node/backend/src/skills/quant/quant-analysis/SKILL.md', content: '# 没有 frontmatter 的正文\n' },
  ],
  // cliAnythingRegistry 的 description 用 `>-` 折叠标量。共用解析器不处理折叠语法，
  // 得到的是字面量 ">-"（**不是空串**）—— 故它不产生「缺 description」，而是
  // 「description 的值为 >-」这种内容问题。钉住这个实测行为，别让注释与实现漂移。
  'folded-scalar-literal': [
    {
      path: 'core/runtime/node/backend/src/skills/quant/quant-analysis/SKILL.md',
      content: COMPLIANT_SKILL.replace('description: 合规样例，供离线场景与单测复现。', 'description: >-'),
    },
  ],
  'catalog-broken': [
    {
      path: 'core/runtime/node/backend/src/skills/demo/catalog-metadata.v1.json',
      content: JSON.stringify({
        catalogVersion: '2',
        skills: [{ name: 'demo', path: '', riskLevel: 'extreme', bogus: 1 }],
        extra: true,
      }),
    },
  ],
  'catalog-invalid-json': [
    { path: 'core/runtime/node/backend/src/skills/demo/catalog-metadata.v1.json', content: '{ catalogVersion: "1", }\n' },
  ],
  'out-of-surface': [
    // schema 文件与判定面外的 SKILL.md 都不进判定
    { path: 'core/runtime/node/backend/src/skills/schemas/catalog-metadata.v1.schema.json', content: '{"required":[]}' },
    {
      path: 'core/runtime/node/backend/src/data/cliAnythingRegistry/skills/cli-anything-adguardhome/SKILL.md',
      content: '---\nname: adguardhome\ndescription: >-\n---\n',
    },
    { path: 'core/runtime/node/backend/src/skills/evals/skill-eval-baseline.json', content: '{"version":"1"}' },
  ],
};

// ── 渲染与入口 ───────────────────────────────────────────────────────────────

function render(findings, meta) {
  const L = [];
  L.push('═══ 技能元数据纪律（SKILL.md frontmatter + 目录级 catalog）═══');
  L.push(`阶段 ${STAGE}（观察期，只记录不阻断）｜模式 ${meta.mode}｜扫描 ${meta.scanned} 个文件`);
  L.push('');
  if (!findings.length) {
    L.push('OK 判定面内 SKILL.md frontmatter 与 catalog 结构均合规。');
    return L.join('\n');
  }
  for (const f of findings) {
    L.push(`${labelOf(f.severity)} ${f.criterion} ${f.file}:${f.line}`);
    L.push(`  ${f.message}`);
  }
  return L.join('\n');
}

function main() {
  const argv = process.argv.slice(2);

  const scenarioArg = argv.find((a) => a.startsWith('--scenario='));
  let entries;
  let meta;

  if (scenarioArg) {
    const name = scenarioArg.slice('--scenario='.length);
    const preset = SCENARIOS[name];
    if (!preset) {
      process.stderr.write(`未知场景 ${name}；可用：${Object.keys(SCENARIOS).join(', ')}\n`);
      return 2;
    }
    entries = preset;
    meta = { mode: `scenario:${name}`, scanned: preset.length };
  } else {
    const c = collect(argv);
    entries = c.entries;
    meta = { mode: c.mode, scanned: c.scanned };
  }

  const findings = evaluate(entries, { stage: STAGE });
  const s = summarize(findings);

  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ stage: STAGE, meta, findings, summary: s }, null, 2)}\n`);
    process.stdout.write(`\nSummary: ${s.errors} error(s), ${s.warnings} warning(s).\n`);
    return s.errors > 0 ? 1 : 0;
  }

  process.stdout.write(`${render(findings, meta)}\n\n`);
  process.stdout.write(`Summary: ${s.errors} error(s), ${s.warnings} warning(s).\n`);

  // S1 恒 exit 0；升 S3 后由 severityFor 派生 error 才阻断
  return s.errors > 0 ? 1 : 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  STAGE,
  SCENARIOS,
  REQUIRED_FIELDS,
  ENUMS,
  ARRAY_FIELDS,
  CATALOG_VERSION,
  CATALOG_REQUIRED,
  CATALOG_ALLOWED_KEYS,
  CATALOG_ENTRY_REQUIRED,
  CATALOG_ENTRY_ALLOWED_KEYS,
  CATALOG_ENUMS,
  isJudged,
  isEmptyValue,
  lineOfKey,
  severityFor,
  labelOf,
  evaluateFile,
  evaluate,
  summarize,
  normalize,
};
