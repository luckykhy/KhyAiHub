'use strict';

/**
 * core/scripts/ci/check-repo-layout.js 的规则测试。
 *
 * 刻意**不**对着真实仓库跑：真仓库的违规数会随治理进度变化，那样的测试
 * 「基线一改就绿」，测不出规则逻辑。这里每个用例建一个临时 git 仓库当
 * fixture，通过 KHY_REPO_LAYOUT_ROOT 把守卫指过去。
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(ROOT, 'core', 'scripts', 'ci', 'check-repo-layout.js');
// 直接 require 守卫取 LAYERS / CROSSCUTTING，而不是在测试里重抄一份目录清单 ——
// 抄一份就等于给「名册与 fixture 各说各话」留了个新入口，而那正是本次要治的病。
const layout = require(SCRIPT);

// 本机是否装了 git。守卫里有若干条规则以 git 为扫描源（git ls-files / git grep）。
// 没装 git 时那些规则**跑不出结论** —— 既不是「测过是 0」，也不是「测过是红」。
// 故：依赖 git 的用例组按「没测」显式标 skip 并写明原因，而不是让它们以 ENOENT
// 崩在 makeFixture() 里、或拿一份缺读数的读数去断言（那正是 BUG-024 的假绿）。
const HAS_GIT = (() => {
  try {
    cp.execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const GIT_MISSING_SKIP = HAS_GIT
  ? false
  : '需要 git（本机未安装）：守卫的 git 扫描源不可用，本组用例跑不出结论';
const tempDirs = [];

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

/**
 * 建一个最小可通过的 fixture 仓库：把 LAYERS / CROSSCUTTING 里每个登记项都**真的建出来**，
 * docs/ 每个分类目录都有排序首位的索引，根目录只有白名单文件。
 * 各用例在此基础上**只加一处**违规，好让断言指向单一原因。
 *
 * 2026-10-15：目录清单改为方案 P 的落点（runtime/ 与 core/delivery/ 之下的六个层），
 * 并补 `core/works/ship` 与 `core/works/record/evidence` 两个横切。旧清单只建了搬走前的层名，
 * 于是 fixture 自己就带着「名册登记了、磁盘上没有」的全套违规 ——
 * 每条用例的 status 断言都因为 layer-registry / layer-registry-stale 而红，
 * 失败原因与被测规则无关。**登记表加了键，这里必须同步加目录。**
 */
function makeFixture(mutate, opts = {}) {
  // 允许 makeFixture(opts) 这种只给选项的写法：git 缺席那组用例没有 mutate 可传。
  if (mutate && typeof mutate !== 'function') {
    opts = mutate;
    mutate = null;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-layout-'));
  tempDirs.push(root);

  const registered = [
    ...Object.keys(layout.LAYERS),
    ...Object.keys(layout.CROSSCUTTING),
  ];
  for (const dir of registered) {
    // core/delivery/extension/ 与 core/delivery/extension/tools/ 是**拓展根**，不是普通目录：
    // 它们下面光秃秃只有一个 .keep 会被 extension-contract 判成「既不是拓展也不是分类目录」。
    // 故这两个走 writeExtension 造一个合规拓展，其余才用 .keep 占位。
    if (dir === 'core/delivery/extension' || dir === 'core/delivery/extension/tools') continue;
    writeFile(root, `${dir}/.keep`, '');
  }
  // L6 = core/delivery/extension/tools/ 本身是一个**分类目录**，里面放一个合规拓展，
  // 既让它在磁盘上真实存在，又不触发 extension-contract 的结构性违规。
  writeFile(root, 'core/delivery/extension/tools/khy-fixture/khy.extension.json',
    `${JSON.stringify({ id: 'khy-fixture', name: 'Fixture', version: '1.0.0', kind: 'reference' }, null, 2)}\n`);
  // L5 = core/delivery/extension/ 的直接子目录同样是分类目录/拓展（扁平形态），补一个合规拓展。
  writeFile(root, 'core/delivery/extension/khy-fixture-flat/khy.extension.json',
    `${JSON.stringify({ id: 'khy-fixture-flat', name: 'FixtureFlat', version: '1.0.0', kind: 'reference' }, null, 2)}\n`);

  writeFile(root, 'README.md', '# fixture\n');
  writeFile(root, 'package.json', JSON.stringify({ name: 'fixture', scripts: { 'check:layout': 'node x.js' } }, null, 2));
  writeFile(root, 'docs/03_DESIGN_设计/00_INDEX_设计-分类索引.md', '# 索引\n');
  writeFile(root, 'docs/03_DESIGN_设计/[DESIGN-ARCH-001] 示例.md', '# 示例\n');
  // 纯资产目录不含 .md，规则应自然跳过它而不需要特例名单。
  writeFile(root, 'docs/19_资产/site/nav-data.js', '// asset\n');

  if (mutate) mutate(root);

  // git 只在「需要 git 仓库」且「本机有 git」时才建：
  //  · opts.git === false 的调用方（git 缺席那组）连建仓库这一步都不该依赖 git；
  //  · 本机没装 git 时不能以 ENOENT 崩在造 fixture 这一步。
  if (opts.git !== false && HAS_GIT) {
    cp.execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    cp.execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
  }
  return root;
}

function runGuard(root, extraArgs = []) {
  const result = cp.spawnSync(process.execPath, [SCRIPT, ...extraArgs], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, KHY_REPO_LAYOUT_ROOT: root },
  });
  return {
    status: result.status,
    stdout: `${result.stdout || ''}${result.stderr || ''}`,
  };
}

describe('check-repo-layout: 规则命中', { skip: GIT_MISSING_SKIP }, () => {
  test('干净 fixture 全绿，退出码 0', () => {
    const root = makeFixture();
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /无结构发现/);
  });

  test('root-whitelist: 根目录白名单外的 .md / .txt 一律 error', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'FIX_SUMMARY.md', '# 一次性报告\n');
      writeFile(dir, '使用说明.txt', '说明\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /root-whitelist/);
    assert.match(stdout, /FIX_SUMMARY\.md/);
    assert.match(stdout, /使用说明\.txt/);
  });

  test('root-whitelist: 白名单文件与 README 语言变体不报', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'CHANGELOG.md', '# 变更\n');
      writeFile(dir, 'CONTRIBUTING.md', '# 贡献\n');
      writeFile(dir, 'SECURITY.md', '# 安全\n');
      writeFile(dir, 'AGENTS.md', '# agents\n');
      writeFile(dir, 'README.zh-CN.md', '# 中文\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.doesNotMatch(stdout, /root-whitelist/);
  });

  test('root-whitelist: .rst/.markdown/.adoc 等文档扩展名同样入口径（Q1′ 补洞回归）', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'SPEC.rst', 'rst 说明\n');
      writeFile(dir, '指南.markdown', '# md 变体\n');
      writeFile(dir, 'NOTES.adoc', 'asciidoc\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /root-whitelist/);
    assert.match(stdout, /SPEC\.rst/);
    assert.match(stdout, /指南\.markdown/);
    assert.match(stdout, /NOTES\.adoc/);
  });

  test('root-whitelist: 根级 .html 是 md 孪生形态，不按散文档报（刻意排除）', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'README.md', '# 首页\n');
      writeFile(dir, 'README.html', '<p>首页</p>\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.doesNotMatch(stdout, /root-whitelist/);
  });

  test('root-whitelist: 非说明性扩展名（.json/.toml）不在本规则范围内', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'pyproject.toml', '[project]\n');
      writeFile(dir, 'fly.staging.toml', '# fly\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.doesNotMatch(stdout, /root-whitelist/);
  });

  test('docs-index-first: 分类目录缺 00_INDEX_* 是 error', () => {
    const root = makeFixture((dir) => {
      // CP-4 判的是「docs/ 的一级分类目录」有没有就近索引，故文件须直接落在分类目录下。
      writeFile(dir, 'docs/13_传承/KHY-OS-传承书.md', '# 传承\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /docs-index-first/);
    assert.match(stdout, /docs\/13_传承\//);
  });

  test('docs-index-first: 索引存在但排序不在首位也是 error', () => {
    const root = makeFixture((dir) => {
      // "00_INDEX_..." 的字典序高于 "!急件.md"，故索引不再是首位。
      writeFile(dir, 'docs/07_OPS_运维/00_INDEX_运维-分类索引.md', '# 索引\n');
      writeFile(dir, 'docs/07_OPS_运维/!急件.md', '# 插队\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /未居字典序首位/);
  });

  test('docs-index-first: 不含 .md 的资产目录不被误判', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/_ref/sample.html', '<p>x</p>\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.doesNotMatch(stdout, /docs-index-first/);
  });

  test('layer-registry: 未登记的新顶层目录是 error', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'frontend/index.js', '// 该并入 apps/ 或 core/delivery/\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /layer-registry/);
    assert.match(stdout, /frontend/);
  });

  test('layer-registry: 点目录不参与层级体系', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, '.github/workflows/pr-gate.yml', 'name: x\n');
      // 点目录用 `.claude/` 而不是 `.khy/`：`.khy` 是 B8 明令禁止的**影子数据目录**
      // （check-repo-layout 的 root-shadow-dir 会判红），拿它当「普通点目录」的例子
      // 会把本用例的失败原因从「层级体系」换成「影子目录」，与被测规则无关。
      // `.claude` 已在 ROOT_CATALOG 登记（工具根位点），故不会被 root-uncatalogued 拦。
      writeFile(dir, '.claude/state.json', '{}\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    // 只看**这条规则有没有命中**（finding 的 id），别用 /layer-registry/ 裸匹配：
    // 守卫的 counts 行恒含 "layer-registry-stale" 这个键，裸匹配会永远命中。
    assert.doesNotMatch(stdout, /id: layer-registry(?![-a-z])/);
  });

  // ↓ layer-registry-stale：名册只进不出的那一端。2026-10-15 补的规则。
  test('layer-registry-stale: 登记了但磁盘上没有的目录是 error（搬走不销账）', () => {
    const root = makeFixture((dir) => {
      // 复刻真实事故：L0 被搬进 core/runtime/boot/ 之后，名册若还写着顶层 kernel/ 就该报。
      fs.rmSync(path.join(dir, 'core', 'runtime', 'boot'), { recursive: true, force: true });
    });
    const { status, stdout } = runGuard(root, ['--list=layer-registry-stale']);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /layer-registry-stale/);
    // 须点名死键本身（core/runtime/boot/kernel），不是它的顶层段 runtime。
    assert.match(stdout, /· core\/runtime\/boot\/kernel/);
  });

  test('layer-registry-stale: 登记项齐全时不报（干净 fixture 全绿的另一半）', () => {
    const root = makeFixture();
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    // 断言计数为 0 而不是「输出里没有这个 id」—— counts 行永远会列出 id
    // （该规则无条件计数，「已归零」与「没跑」必须可区分，见 checkLayerRegistry 注释）。
    assert.match(stdout, /"layer-registry-stale":0/);
  });

  test('layer-registry-stale: 目录名带斜杠时顶层判定取首段，不误报「未登记」', () => {
    // 反向回归：键改成路径后，顶层判定必须取首段，否则 runtime/ 与 core/delivery/
    // 这两个实际存在的顶层目录会反过来被判成「未登记」。
    const root = makeFixture();
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.doesNotMatch(stdout, /未登记在层级清单/);
  });
});

describe('check-repo-layout: 任务入口与跨层引用', { skip: GIT_MISSING_SKIP }, () => {
  test('dangling-task: 引用了未定义的 npm run 目标 → warning，不阻断', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-002] 验收.md', '跑 `npm run gate:release` 与 `npm run check:layout`。\n');
    });
    const { status, stdout } = runGuard(root, ['--list=dangling-task']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"dangling-task":1/);
    // check:layout 在 fixture 的 package.json 里有定义，不该被算作悬空。
    assert.match(stdout, /· gate:release/);
    assert.doesNotMatch(stdout, /· check:layout/);
  });

  test('dangling-task: 未跟踪的 workspace manifest 也参与脚本解析', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-002] 验收.md', '跑 `npm run fixture:untracked`。\n');
    });
    writeFile(root, 'core/runtime/node/ai-backend/package.json',
      `${JSON.stringify({ name: 'fixture-ai-backend', scripts: { 'fixture:untracked': 'node x.js' } }, null, 2)}\n`);
    const { status, stdout } = runGuard(root, ['--list=dangling-task']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"dangling-task":0/);
    assert.doesNotMatch(stdout, /· fixture:untracked/);
  });

  test('dangling-task: --promote 把它升为 error', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-002] 验收.md', '跑 `npm run gate:release`。\n');
    });
    const { status, stdout } = runGuard(root, ['--promote=dangling-task']);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /promoted from warning/);
  });

  test('cross-layer-require: 跨 workspace 深层相对 require → warning', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/runtime/node/backend/package.json', '{"name":"backend"}\n');
      writeFile(dir, 'core/runtime/node/backend/src/utils/parseBoolean.js', 'module.exports = () => true;\n');
      writeFile(dir, 'core/runtime/node/ai-backend/package.json', '{"name":"ai-backend"}\n');
      writeFile(dir, 'core/runtime/node/ai-backend/src/routes/admin.js',
        "const parseBoolean = require('../../../backend/src/utils/parseBoolean');\nmodule.exports = { parseBoolean };\n");
    });
    const { status, stdout } = runGuard(root, ['--list=cross-layer-require']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /cross-layer-require/);
    // fixture 里 ai-backend 在 core/runtime/node/ 下（方案 P 之后的位置），断言必须跟着走。
    assert.match(stdout, /runtime\/node\/ai-backend\/src\/routes\/admin\.js/);
  });

  test('cross-layer-require: 测试 fixture 不进入运行时依赖计数', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/runtime/node/backend/package.json', '{"name":"backend"}\n');
      writeFile(dir, 'core/runtime/node/backend/src/utils/parseBoolean.js', 'module.exports = () => true;\n');
      writeFile(dir, 'core/runtime/node/ai-backend/package.json', '{"name":"ai-backend"}\n');
      writeFile(dir, 'core/runtime/node/ai-backend/tests/admin.test.js',
        "const parseBoolean = require('../../../backend/src/utils/parseBoolean');\nmodule.exports = { parseBoolean };\n");
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"cross-layer-require":0/);
    assert.match(stdout, /"unresolved-require":0/);
  });

  test('unresolved-require: 散文文档里的 require 引用不计，同路径可执行文件仍计', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/runtime/node/backend/package.json', '{"name":"backend"}\n');
      writeFile(dir, 'core/runtime/node/backend/src/services/sessionPersistence.js', 'module.exports = {};\n');
      // README 位于 domain/session/，照抄的是子目录 session/sessionForestService.js 里
      // 那行三级 ../ 的 require；按 README 自身目录解析必然算到 src/sessionPersistence
      // （不存在）——散文不会执行，这条判据管的是可执行文件的必崩路径。
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/session/README.md',
        "壳转发 `require('../../../sessionPersistence')`。\n");
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/session/README.html',
        "<p>壳转发 <code>require('../../../sessionPersistence')</code>。</p>\n");
      // 同样这行写在可执行文件里 = 真悬空，必须仍然报出来。
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/session/broken.js',
        "module.exports = require('../../../sessionPersistence');\n");
    });
    const { stdout } = runGuard(root, ['--list=unresolved-require']);
    assert.match(stdout, /"unresolved-require":1/, stdout);
    assert.match(stdout, /domain\/session\/broken\.js/, stdout);
    assert.doesNotMatch(stdout, /README\.(md|html):\d+/, stdout);
  });

  test('cross-layer-require: 纯 re-export 壳文件按兼容别名豁免', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/runtime/node/backend/package.json', '{"name":"backend"}\n');
      writeFile(dir, 'core/delivery/channel/khyquant/package.json', '{"name":"khyquant"}\n');
      writeFile(dir, 'core/delivery/channel/khyquant/models/Instrument.js', 'module.exports = {};\n');
      // 壳文件在 core/runtime/node/backend/src/models/（6 段），要 **6** 级 ../ 才回到仓库根。
      writeFile(dir, 'core/runtime/node/backend/src/models/Instrument.js',
        "module.exports = require('../../../../../../core/delivery/channel/khyquant/models/Instrument');\n");
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    // 断言计数为 0 而不是「输出里没有这个 id」—— counts 行永远会列出 id。
    assert.match(stdout, /"cross-layer-require":0/);
    assert.match(stdout, /"_reexport-shims":1/);
  });

  test('cross-layer-require: 注释里举例的路径不算违规', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/runtime/node/backend/package.json', '{"name":"backend"}\n');
      writeFile(dir, 'core/runtime/node/backend/src/utils/parseBoolean.js', 'module.exports = () => true;\n');
      writeFile(dir, 'core/runtime/node/ai-backend/package.json', '{"name":"ai-backend"}\n');
      writeFile(dir, 'core/runtime/node/ai-backend/src/notes.js',
        '/**\n * 反例：不要写 require(\'../../../backend/src/utils/parseBoolean\')。\n */\n'
        + "// 也不要 require('../../../backend/src/utils/parseBoolean')\nmodule.exports = {};\n");
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"cross-layer-require":0/);
    assert.match(stdout, /"unresolved-require":0/);
  });

  test('unresolved-require: 指向不存在路径的深层 require 被单独报出', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/delivery/channel/khyquant/package.json', '{"name":"khyquant"}\n');
      writeFile(dir, 'core/delivery/channel/khyquant/services/marketDataService.js', 'module.exports = {};\n');
      // 少算一级 ../：从 handlers/ 出发解析到 core/delivery/channel/services/…（不存在）。
      writeFile(dir, 'core/delivery/channel/khyquant/handlers/data.js',
        "const svc = require('../../services/marketDataService');\nmodule.exports = { svc };\n");
    });
    const { status, stdout } = runGuard(root, ['--list=unresolved-require']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /unresolved-require/);
    // khyquant 现在在 core/delivery/channel/ 下，少算一级落在 core/delivery/channel/services/。
    assert.match(stdout, /delivery\/channel\/services\/marketDataService/);
  });

  test('unresolved-require: .json 清单散文注记里的 require 文本不算悬空边（Q1′ 修复回归）', () => {
    const root = makeFixture((dir) => {
      // 真实 require 在 JS 里，指向存在的目标 → 不该报。
      writeFile(dir, 'core/delivery/channel/khyquant/package.json', '{"name":"khyquant"}\n');
      writeFile(dir, 'core/delivery/channel/khyquant/services/real.js', 'module.exports = {};\n');
      // khy.module.json 的 _note 散文里出现 `require('../../does-not-exist')` 只是文字说明，
      // JSON 不含可执行 require，扫描必须跳过 .json，否则按清单目录解 ../ 会算出假悬空。
      writeFile(dir, 'core/delivery/channel/khyquant/unit/khy.module.json',
        JSON.stringify({ unit: 'unit', _note: "外部经 require('../../does-not-exist') 命中本单元" }, null, 2) + '\n');
      writeFile(dir, 'core/delivery/channel/khyquant/unit/index.js', "require('../services/real');\n");
    });
    const { status, stdout } = runGuard(root, ['--list=unresolved-require']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"unresolved-require":0/);
    assert.doesNotMatch(stdout, /does-not-exist/);
  });
});

describe('check-repo-layout: 拓展契约（[DESIGN-TOOL-002]）', { skip: GIT_MISSING_SKIP }, () => {
  // 合规拓展的最小形状：canonical manifest + id 等于目录名 + main 在磁盘上。
  function writeExtension(dir, id, manifest, { withEntry = true } = {}) {
    writeFile(dir, `core/delivery/extension/${id}/khy.extension.json`, `${JSON.stringify(manifest, null, 2)}\n`);
    if (withEntry && manifest.main) {
      writeFile(dir, `core/delivery/extension/${id}/${manifest.main}`, 'module.exports = { activate() {} };\n');
    }
  }

  test('合规拓展不计违规', () => {
    const root = makeFixture((dir) => {
      writeExtension(dir, 'khy-demo', { id: 'khy-demo', name: 'Demo', version: '1.0.0', kind: 'runtime', main: 'index.js' });
      // kind: ide-bridge 不需要 main —— 核不激活它。
      writeExtension(dir, 'khy-bridge', { id: 'khy-bridge', name: 'Bridge', version: '1.0.0', kind: 'ide-bridge' });
      // kind 缺省即 runtime，合规拓展可以不写这一字段。
      writeExtension(dir, 'khy-plain', { id: 'khy-plain', name: 'Plain', version: '1.0.0', main: 'main.js' });
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":0/);
  });

  test('缺 khy.extension.json 的目录被计入', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/delivery/extension/khy-nomanifest/index.js', 'module.exports = {};\n');
    });
    const { status, stdout } = runGuard(root, ['--list=extension-contract']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":1/);
    assert.match(stdout, /khy-nomanifest/);
  });

  test('id 与目录名不一致被计入', () => {
    const root = makeFixture((dir) => {
      writeExtension(dir, 'khy-dir', { id: 'khy-other', name: 'X', version: '1.0.0', kind: 'runtime', main: 'index.js' });
    });
    const { status, stdout } = runGuard(root, ['--list=extension-contract']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":1/);
    assert.match(stdout, /khy-other/);
  });

  test('kind 非法被计入', () => {
    const root = makeFixture((dir) => {
      writeExtension(dir, 'khy-weird', { id: 'khy-weird', name: 'X', version: '1.0.0', kind: 'plugin', main: 'index.js' });
    });
    const { status, stdout } = runGuard(root, ['--list=extension-contract']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":1/);
    assert.match(stdout, /khy-weird/);
  });

  test('runtime 拓展的 main 指向空气被计入', () => {
    const root = makeFixture((dir) => {
      writeExtension(dir, 'khy-ghostmain',
        { id: 'khy-ghostmain', name: 'X', version: '1.0.0', kind: 'runtime', main: 'index.js' },
        { withEntry: false });
    });
    const { status, stdout } = runGuard(root, ['--list=extension-contract']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":1/);
    assert.match(stdout, /khy-ghostmain/);
  });

  test('坏 JSON 与缺 manifest 区分得开（都计一处，但原因不同）', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/delivery/extension/khy-badjson/khy.extension.json', '{ "id": "khy-badjson", \n');
    });
    const { status, stdout } = runGuard(root, ['--list=extension-contract']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":1/);
    assert.match(stdout, /khy-badjson/);
    // 「解析失败」必须与「缺失」措辞不同，否则修的人会去建一个已经存在的文件。
    assert.doesNotMatch(stdout, /khy-badjson[^\n]*缺/);
  });

  test('超基线 → extension-contract 升为 error', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/delivery/extension/khy-nomanifest/index.js', 'module.exports = {};\n');
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ updated: '2026-01-01', counts: { 'dangling-task': 0, 'cross-layer-require': 0, 'unresolved-require': 0, 'docs-index-complete': 0, 'extension-contract': 0 } }, null, 2)}\n`);
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /extension-contract/);
    assert.match(stdout, /promoted from warning/);
  });
});

describe('check-repo-layout: 基线棘轮与参数校验', { skip: GIT_MISSING_SKIP }, () => {
  test('实测数超过基线 → 该 warning 升为 error', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-002] 验收.md', '`npm run gate:release` `npm run arch:god`\n');
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ updated: '2026-01-01', counts: { 'dangling-task': 1, 'cross-layer-require': 0, 'unresolved-require': 0 } }, null, 2)}\n`);
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /超出基线/);
    assert.match(stdout, /promoted from warning/);
  });

  test('实测数等于基线 → 不阻断', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-002] 验收.md', '`npm run gate:release`\n');
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ updated: '2026-01-01', counts: { 'dangling-task': 1, 'cross-layer-require': 0, 'unresolved-require': 0 } }, null, 2)}\n`);
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.doesNotMatch(stdout, /超出基线/);
  });

  test('--update-baseline 缺 --approved-by → 拒绝执行且不写文件（刷棘轮必须人点头）', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-002] 验收.md', '`npm run gate:release`\n');
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ _note: '只降不升', updated: '2026-01-01', counts: { 'dangling-task': 999 } }, null, 2)}\n`);
    });
    const before = fs.readFileSync(path.join(root, 'core', 'scripts', 'ci', 'repo-layout-baseline.json'), 'utf8');
    const { status, stdout } = runGuard(root, ['--update-baseline']);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /必须由人批准|approved-by/);
    // 一个字节都不许写：基线必须原样
    const after = fs.readFileSync(path.join(root, 'core', 'scripts', 'ci', 'repo-layout-baseline.json'), 'utf8');
    assert.equal(after, before, '缺 --approved-by 时基线不得被改动');
  });

  test('--update-baseline 写回实测数并保留 _ 前缀说明字段', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-002] 验收.md', '`npm run gate:release`\n');
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ _note: '只降不升', updated: '2026-01-01', counts: { 'dangling-task': 999 } }, null, 2)}\n`);
    });
    const { status, stdout } = runGuard(root, ['--update-baseline', '--approved-by', '测试批准人']);
    assert.equal(status, 0, stdout);

    const written = JSON.parse(fs.readFileSync(path.join(root, 'core', 'scripts', 'ci', 'repo-layout-baseline.json'), 'utf8'));
    assert.equal(written._note, '只降不升');
    assert.equal(written.counts['dangling-task'], 1);
    assert.equal(written.counts['cross-layer-require'], 0);
    assert.equal(written.counts['unresolved-require'], 0);
    // 留痕：谁刷的 + 每个 metric 的 old→new
    assert.equal(written.approvedBy, '测试批准人');
    assert.equal(written.approval.by, '测试批准人');
    assert.equal(written.approval.deltas['dangling-task'].old, 999);
    assert.equal(written.approval.deltas['dangling-task'].new, 1);
    assert.equal(written.approval.deltas['dangling-task'].delta, -998);
  });

  test('--strict-warnings 把全部 warning 升为 error', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-002] 验收.md', '`npm run gate:release`\n');
    });
    const { status } = runGuard(root, ['--strict-warnings']);
    assert.equal(status, 1);
  });

  test('未知的 --promote id 以退出码 2 失败（不静默放过拼写错误）', () => {
    const root = makeFixture();
    const { status, stdout } = runGuard(root, ['--promote=root-whitelis']);
    assert.equal(status, 2, stdout);
    assert.match(stdout, /未知的 --promote \/ --list id/);
    assert.match(stdout, /root-whitelist/);
  });

  test('未知的 --list id 同样以退出码 2 失败', () => {
    const root = makeFixture();
    const { status } = runGuard(root, ['--list=danglingtask']);
    assert.equal(status, 2);
  });
});

describe('check-repo-layout: 拓展分类目录（[DESIGN-TOOL-002] §2.3）', { skip: GIT_MISSING_SKIP }, () => {
  // 分类是为「二十几个拓展平铺在 core/delivery/extension/ 下没法管」加的一层布局。守卫在这里管两件
  // 加载器**故意不管**的事：分类名不许随手新造，分类目录下不许再套一层。
  // 加载器只认「有没有 manifest」，任何空壳目录都能当分类 —— 收敛分类名属仓库卫生。
  function writeNested(dir, category, id, extra = {}) {
    writeFile(dir, `core/delivery/extension/${category}/${id}/khy.extension.json`,
      `${JSON.stringify({ id, name: id, version: '1.0.0', kind: 'runtime', main: 'index.js', ...extra }, null, 2)}\n`);
    writeFile(dir, `core/delivery/extension/${category}/${id}/index.js`, 'module.exports = {};\n');
  }

  test('分类目录下的合规拓展不计违规', () => {
    const root = makeFixture((dir) => {
      writeNested(dir, 'tools', 'khy-demo');
      writeNested(dir, 'protocols', 'khy-proto');
      // 顶层与分类可以共存：分类是布局手段，不是强制层。
      writeFile(dir, 'core/delivery/extension/khy-top/khy.extension.json',
        `${JSON.stringify({ id: 'khy-top', name: 'Top', version: '1.0.0', kind: 'ide-bridge' }, null, 2)}\n`);
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":0/);
  });

  test('分类名不在白名单里被计入 —— 否则 core/delivery/extension/ 会长出一棵没人说得清的树', () => {
    const root = makeFixture((dir) => {
      writeNested(dir, 'misc', 'khy-demo');
    });
    const { status, stdout } = runGuard(root, ['--list=extension-contract']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":1/);
    assert.match(stdout, /delivery\/extension\/misc —— 分类名不在/);
  });

  test('分类目录下再套一层被计入 —— 发现只下探两层，第三层等于不存在', () => {
    const root = makeFixture((dir) => {
      writeNested(dir, 'tools', 'khy-demo');
      writeFile(dir, 'core/delivery/extension/tools/sub/khy-deep/khy.extension.json', '{}\n');
    });
    const { status, stdout } = runGuard(root, ['--list=extension-contract']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":1/);
    assert.match(stdout, /delivery\/extension\/tools\/sub —— 缺 khy\.extension\.json/);
  });

  test('既不是拓展也不是分类的目录被计入', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/delivery/extension/khy-mystery/README.md', '# 说不清是什么\n');
    });
    const { status, stdout } = runGuard(root, ['--list=extension-contract']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":1/);
    assert.match(stdout, /既不是拓展.*也不是分类目录/);
  });

  test('分类下的 id 必须等于叶子目录名，不含分类前缀', () => {
    // 反过来写（id: 'tools/khy-demo'）是迁移时最容易犯的错：看着「更完整」，
    // 实际把 state 键、冲突键与孤儿检测键一起改掉了。
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/delivery/extension/tools/khy-demo/khy.extension.json',
        `${JSON.stringify({ id: 'tools/khy-demo', name: 'D', version: '1.0.0', kind: 'runtime', main: 'index.js' }, null, 2)}\n`);
      writeFile(dir, 'core/delivery/extension/tools/khy-demo/index.js', 'module.exports = {};\n');
    });
    const { status, stdout } = runGuard(root, ['--list=extension-contract']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-contract":1/);
    assert.match(stdout, /id \("tools\/khy-demo"\) 与目录名不一致/);
  });

  test('核里硬编码分类目录下的拓展 id 同样被抓 —— 分类不是规则的盲区', () => {
    // 这条是分类改造最隐蔽的回归：id 枚举若还只看一层，一批拓展移进分类目录后
    // 「核里不许点名拓展 id」这条守卫就静默变成空转，而计数依然是 0。
    const root = makeFixture((dir) => {
      writeNested(dir, 'tools', 'khy-demo');
      writeFile(dir, 'core/runtime/node/backend/src/x.js', `const DIR = 'khy-demo';\n`);
    });
    const { status, stdout } = runGuard(root, ['--list=extension-id-hardcode']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-id-hardcode":1/);
    assert.match(stdout, /src\/x\.js:1/);
  });
});

describe('check-repo-layout: 核不得硬编码拓展 id（[DESIGN-TOOL-002] §1.3 第四条）', { skip: GIT_MISSING_SKIP }, () => {
  // 每个用例都要有一个「已存在的拓展」，规则才有 id 可查。
  function withDemoExtension(dir) {
    writeFile(dir, 'core/delivery/extension/khy-demo/khy.extension.json',
      `${JSON.stringify({ id: 'khy-demo', name: 'Demo', version: '1.0.0', kind: 'runtime', main: 'index.js' }, null, 2)}\n`);
    writeFile(dir, 'core/delivery/extension/khy-demo/index.js', 'module.exports = {};\n');
  }
  function core(dir, body) {
    writeFile(dir, 'core/runtime/node/backend/src/x.js', body);
  }

  test('核里没有 id 字面量 → 零违规', () => {
    const root = makeFixture((dir) => {
      withDemoExtension(dir);
      core(dir, `const d = require('./svc').findProvider('demo-service');\n`);
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-id-hardcode":0/);
  });

  test('代码里的 id 字面量被计入，且指出行号', () => {
    const root = makeFixture((dir) => {
      withDemoExtension(dir);
      core(dir, `const DIR = 'khy-demo';\n`);
    });
    const { status, stdout } = runGuard(root, ['--list=extension-id-hardcode']);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-id-hardcode":1/);
    assert.match(stdout, /src\/x\.js:1/);
  });

  // 这是本规则最容易做错的地方：第一版逐行剥离注释，而 JSDoc 续行（`  * 复用 khy-demo`）
  // 本身没有任何注释标记，于是真实仓库 6 个命中里 5 个是误报。块注释状态必须跨行保持。
  test('注释里的 id 不计（含跨行 JSDoc 续行）', () => {
    const root = makeFixture((dir) => {
      withDemoExtension(dir);
      core(dir, [
        '/**',
        ' * 底层复用 khy-demo 拓展（core/delivery/extension/khy-demo/）。',
        ' * Pattern mirrors core/delivery/extension/khy-demo/index.js',
        ' */',
        '// 行注释里也提一次 khy-demo',
        'const ok = 1; /* 块注释 khy-demo */',
        '',
      ].join(String.fromCharCode(10)));
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-id-hardcode":0/);
  });

  test('含中文的提示文案不计（禁掉它只会让报错变模糊）', () => {
    const root = makeFixture((dir) => {
      withDemoExtension(dir);
      core(dir, `printError('未找到 khy-demo 拓展，请先安装。');\n`);
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-id-hardcode":0/);
  });

  test('kind: ide-bridge 的 id 不计（其路径由外部 IDE 决定，改服务名也影响不了）', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/delivery/extension/khy-ide/khy.extension.json',
        `${JSON.stringify({ id: 'khy-ide', name: 'IDE', version: '1.0.0', kind: 'ide-bridge' }, null, 2)}\n`);
      core(dir, `const p = path.join(globalStorage, 'khy-ide', 'auth.json');\n`);
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-id-hardcode":0/);
  });

  test('超基线（基线 0）→ 升为 error', () => {
    const root = makeFixture((dir) => {
      withDemoExtension(dir);
      core(dir, `const DIR = 'khy-demo';\n`);
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ updated: '2026-01-01', counts: { 'extension-id-hardcode': 0 } }, null, 2)}\n`);
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /超出基线/);
  });
});

describe('check-repo-layout: 拓展路径漂移（搬目录搬坏了）', { skip: GIT_MISSING_SKIP }, () => {
  // 这一组盯的是「文件被挪深一层，路径算术没跟着改」这一类。它在本仓库真实发生过：
  // extensions/core/scripts/<id>/x.js（3 段）迁到 core/delivery/extension/scripts/<id>/x.js（5 段）之后，
  // `../lib/y` 和 `path.resolve(__dirname, '../../..')` 全部指错，而后者**不抛任何错**。
  // ⇒ 所有 fixture 的「正确级数」是 5，不是迁移前的 3。
  function ext(dir, id, files) {
    writeFile(dir, `core/delivery/extension/scripts/${id}/khy.extension.json`,
      `${JSON.stringify({ id, name: id, version: '1.0.0', kind: 'toolchain', commands: [] }, null, 2)}\n`);
    for (const [rel, body] of Object.entries(files)) writeFile(dir, `core/delivery/extension/scripts/${id}/${rel}`, body);
  }

  test('路径都对得上时不计违规', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/scripts/lib/thing.js', 'module.exports = {};\n');
      // 拓展现在在 core/delivery/extension/scripts/<id>/（5 段），回到仓库根要 5 级 —— 比迁移前的
      // extensions/core/scripts/<id>/（3 段）多一级。这一条就是「级数算对了」的正例。
      ext(dir, 'khy-ok', {
        'run.js': "const t = require('../../../../../core/scripts/lib/thing');\nconst ROOT = require('path').resolve(__dirname, '..', '..', '..', '..', '..');\n",
      });
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-path-drift":0/);
  });

  test('单层相对 require 指空 → 计入（unresolved-require 只看 ../../ 起步，够不着这里）', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/scripts/lib/thing.js', 'module.exports = {};\n');
      ext(dir, 'khy-req', { 'run.js': "const t = require('../lib/thing');\n" });
    });
    const { status, stdout } = runGuard(root, ['--list=extension-path-drift']);
    assert.match(stdout, /"extension-path-drift":1/);
    assert.match(stdout, /khy-req\/run\.js/);
    assert.match(stdout, /"unresolved-require":0/, '正是 unresolved-require 的盲区，所以才要单列一条');
  });

  test('爬根少算（落在 core/delivery/extension/，该目录真实存在）→ 计入', () => {
    // 这条是整组的理由：core/delivery/extension/ 是存在的，所以任何「路径存不存在」式的检查
    // 都看不见这处漂移 —— 它不报错，只是从此把仓库根认成了 core/delivery/extension/。
    // 正确级数是 5（core/delivery/extension/scripts/<id> → 仓库根），这里只爬 2 级。
    const root = makeFixture((dir) => {
      ext(dir, 'khy-short', { 'run.js': "const ROOT = require('path').resolve(__dirname, '..', '..');\n" });
    });
    const { status, stdout } = runGuard(root, ['--list=extension-path-drift']);
    assert.match(stdout, /"extension-path-drift":1/);
    assert.match(stdout, /既不是仓库根也不在本拓展内/);
  });

  test('爬根多算（爬出仓库）→ 计入', () => {
    const root = makeFixture((dir) => {
      // 5 级才是仓库根；爬 6 级就出了仓库。
      ext(dir, 'khy-long', { 'run.js': "const ROOT = require('path').resolve(__dirname, '..', '..', '..', '..', '..', '..');\n" });
    });
    const { status, stdout } = runGuard(root, ['--list=extension-path-drift']);
    assert.match(stdout, /"extension-path-drift":1/);
  });

  test('爬到本拓展自己的根 → 不计违规', () => {
    // 拓展内部的 test/ 往上一层拿包目录当 root 是正当写法，不能误报。
    const root = makeFixture((dir) => {
      ext(dir, 'khy-self', { 'test/smoke.js': "const ROOT = require('path').join(__dirname, '..');\n" });
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-path-drift":0/);
  });

  test('脚本旁边的相对路径（不含 ..）与深度无关 → 不计违规', () => {
    // 运行时自建的输出目录属于这一类，误报它会逼着人给规则加豁免名单。
    const root = makeFixture((dir) => {
      ext(dir, 'khy-side', { 'run.js': "const OUT = require('path').join(__dirname, 'traces');\n" });
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-path-drift":0/);
  });

  test('注释里举例的路径不计违规', () => {
    const root = makeFixture((dir) => {
      ext(dir, 'khy-cmt', { 'run.js': "// 迁移前写的是 require('../lib/thing')\nmodule.exports = {};\n" });
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"extension-path-drift":0/);
  });

  test('超基线（基线 0）→ 升为 error', () => {
    const root = makeFixture((dir) => {
      ext(dir, 'khy-reg', { 'run.js': "const ROOT = require('path').resolve(__dirname, '..', '..');\n" });
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ updated: '2026-01-01', counts: { 'extension-path-drift': 0 } }, null, 2)}\n`);
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /超出基线/);
  });
});

// ── domain-direction：五域依赖方向（判据全部来自 DOMAIN-DEPS.json）──────────
// 这组用例同时证明一件事：守卫**不硬编码**路径清单。fixture 里给一份两域的迷你登记表，
// 规则就照那份表判 —— 登记表才是真源（[RESEARCH-018] §2.1/§4 C-7）。
describe('check-repo-layout: domain-direction', { skip: GIT_MISSING_SKIP }, () => {
  const MINI_DECL = {
    domains: {
      D1: { name: '运行时内核', roots: ['core/runtime/node/backend/src/services'] },
      D3: { name: '共享底座', roots: ['core/runtime/node/backend/src/utils'] },
      D5: { name: '工程与档案', roots: ['core/scripts'] },
    },
    enforced: [
      { id: 'd3-purity', from: ['D3'], forbidTargets: ['D1', 'D5'] },
      { id: 'no-reach-into-archive', from: ['D1', 'D3'], forbidTargets: ['D5'] },
    ],
  };

  test('默认 fixture 无规范登记区 → 规则静默（不误红临时仓库）', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'core/runtime/node/backend/src/utils/a.js', "require('../services/b');\n");
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.doesNotMatch(stdout, /跨域禁止边/);
  });

  test('D3 → D1 命中，且按判据 id 分组计数', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(MINI_DECL, null, 2));
      writeFile(dir, 'core/runtime/node/backend/src/utils/gateOn.js', "const f = require('../services/flagRegistry');\nmodule.exports = f;\n");
      writeFile(dir, 'core/runtime/node/backend/src/services/flagRegistry.js', 'module.exports = {};\n');
    });
    const { stdout } = runGuard(root, ['--list=domain-direction']);
    assert.match(stdout, /"domain-direction":1/);
    assert.match(stdout, /d3-purity 1 处/);
    assert.match(stdout, /utils\/gateOn\.js:1 D3→D1/);
  });

  test('允许方向 D1 → D3 不计违规', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(MINI_DECL, null, 2));
      writeFile(dir, 'core/runtime/node/backend/src/services/consumer.js', "const u = require('../utils/leaf');\nmodule.exports = u;\n");
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"domain-direction":0/);
  });

  test('任何域 → D5 命中 no-reach-into-archive', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(MINI_DECL, null, 2));
      // restorer.js 在 core/runtime/node/backend/src/services/（6 段），要 **6** 级 ../ 才回到仓库根。
      writeFile(dir, 'core/runtime/node/backend/src/services/restorer.js', "const r = require('../../../../../../core/scripts/restore/restore-check');\nmodule.exports = r;\n");
      writeFile(dir, 'core/scripts/restore/restore-check.js', 'module.exports = {};\n');
    });
    const { stdout } = runGuard(root);
    assert.match(stdout, /"domain-direction":1/);
    assert.match(stdout, /no-reach-into-archive 1 处/);
  });

  test('注释行与测试文件不计（与相邻规则同一口径）', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(MINI_DECL, null, 2));
      writeFile(dir, 'core/runtime/node/backend/src/utils/commented.js', "// 以前写的是 require('../services/flagRegistry')\nmodule.exports = {};\n");
      writeFile(dir, 'core/runtime/node/backend/src/utils/__tests__/gateOn.test.js', "require('../../services/flagRegistry');\n");
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /"domain-direction":0/);
  });

  test('有规范登记区但 DOMAIN-DEPS.json 缺失 → error（判据不可用不得当成全绿）', () => {
  // ── 第 ⑤ 类豁免：设计文档预告的待建脚本（2026-11-27 加）──────────────────
  // 规则本意：「文档承诺了一条命令，它必须真的存在」。但施工总案里列出的
  // 「本轮要新建的脚本」并**在同一处标注了它现在不存在**，那不是承诺，
  // 那是**施工计划本身**。
  test('引用处自标注「尚不存在」→ 豁免，不计入 dangling-task', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-219] 施工总案.md',
        '| 命令 | 今天是否存在 | 状态 |\n| --- | --- | --- |\n| `npm run suite:validate` | **不存在（本次新增）** | 待建 |\n');
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ updated: '2026-01-01', counts: { 'dangling-task': 0 } }, null, 2)}\n`);
    });
    const { status, stdout } = runGuard(root, ['--list=dangling-task']);
    assert.match(stdout, /"dangling-task":0/);
    assert.match(stdout, /待建脚本/);
  });

  test('引用处没有自标注 → 仍判悬空（不能靠上下文蒙混过关）', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-219] 施工总案.md',
        '| 命令 | 用途 |\n| --- | --- |\n| `npm run suite:validate` | 校验装配 |\n');
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ updated: '2026-01-01', counts: { 'dangling-task': 1 } }, null, 2)}\n`);
    });
    const { stdout } = runGuard(root, ['--list=dangling-task']);
    assert.match(stdout, /"dangling-task":1/);
  });

  test('同一目标只要有一处把它当既有命令承诺 → 整体不豁免', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/03_DESIGN_设计/[DESIGN-ARCH-219] 施工总案.md',
        '| 命令 | 今天是否存在 | 状态 |\n| --- | --- | --- |\n| `npm run suite:validate` | **不存在（本次新增）** | 待建 |\n');
      // 第二处：无自标注的承诺
      writeFile(dir, 'docs/07_OPS_运维/[OPS-MAN-001] 手册.md',
        '验收命令：`npm run suite:validate`，必须存在。\n');
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ updated: '2026-01-01', counts: { 'dangling-task': 1 } }, null, 2)}\n`);
    });
    const { stdout } = runGuard(root, ['--list=dangling-task']);
    assert.match(stdout, /"dangling-task":1/);
  });

  // ── 防御性懒 require 豁免（2026-11-27 加）────────────────────────────────
  // 背景：本仓 shared 基座（constants/prompts.js 等）用
  //   try { require('../services/x') } catch { /* 缺失即降级 */ }
  // 拿业务侧的可选增强。git grep 只认字面量 require，于是把它判成
  // 「D3 反向 require D1」的架构违规，把 37 处**设计意图**记进了棘轮基线。
  // 与守卫既有口径一致（unresolved-require 的基线说明写着「try/catch 内的
  // 可选 require 是设计而非崩溃」），d3-purity 只是漏了同一条豁免。
  test('try{require}catch{不重抛} → 豁免，不计入 domain-direction', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(MINI_DECL, null, 2));
      writeFile(dir, 'core/runtime/node/backend/src/utils/defensive.js',
        "function get() {\n  try {\n    return require('../services/flagRegistry').x;\n  } catch {\n    return null;\n  }\n}\nmodule.exports = get;\n");
      writeFile(dir, 'core/runtime/node/backend/src/services/flagRegistry.js', 'module.exports = {};\n');
    });
    const { stdout } = runGuard(root, ['--list=domain-direction']);
    assert.match(stdout, /"domain-direction":0/);
    // 豁免项必须**可见**（单独作为 info 上报），不许静默丢弃
    assert.match(stdout, /防御性懒 require/);
  });

  test('catch 里重抛 → 不豁免，照旧判违规', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(MINI_DECL, null, 2));
      writeFile(dir, 'core/runtime/node/backend/src/utils/rethrowing.js',
        "function get() {\n  try {\n    return require('../services/flagRegistry').x;\n  } catch (e) {\n    throw e;\n  }\n}\nmodule.exports = get;\n");
      writeFile(dir, 'core/runtime/node/backend/src/services/flagRegistry.js', 'module.exports = {};\n');
    });
    const { stdout } = runGuard(root, ['--list=domain-direction']);
    assert.match(stdout, /"domain-direction":1/);
    assert.match(stdout, /d3-purity 1 处/);
  });

  test('顶层 require（不在 try 内）→ 不豁免', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(MINI_DECL, null, 2));
      writeFile(dir, 'core/runtime/node/backend/src/utils/toplevel.js',
        "const f = require('../services/flagRegistry');\ntry { f.x(); } catch {}\nmodule.exports = f;\n");
      writeFile(dir, 'core/runtime/node/backend/src/services/flagRegistry.js', 'module.exports = {};\n');
    });
    const { stdout } = runGuard(root, ['--list=domain-direction']);
    assert.match(stdout, /"domain-direction":1/);
  });

  test('try 无配套 catch → 不豁免', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(MINI_DECL, null, 2));
      writeFile(dir, 'core/runtime/node/backend/src/utils/tryOnly.js',
        "function get() {\n  try {\n    return require('../services/flagRegistry').x;\n  } finally {\n    cleanup();\n  }\n}\nmodule.exports = get;\n");
      writeFile(dir, 'core/runtime/node/backend/src/services/flagRegistry.js', 'module.exports = {};\n');
    });
    const { stdout } = runGuard(root, ['--list=domain-direction']);
    assert.match(stdout, /"domain-direction":1/);
  });

  test('豁免只认 try 体内的 require：try 块外的同文件 require 仍判违规', () => {
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(MINI_DECL, null, 2));
      // 前半段：try 内（应豁免）；后半段：try 已闭合后的顶层 require（应判违规）
      writeFile(dir, 'core/runtime/node/backend/src/utils/mixed.js',
        "function a() {\n  try {\n    return require('../services/flagRegistry').x;\n  } catch {\n    return null;\n  }\n}\nconst b = require('../services/flagRegistry');\nmodule.exports = { a, b };\n");
      writeFile(dir, 'core/runtime/node/backend/src/services/flagRegistry.js', 'module.exports = {};\n');
    });
    const { stdout } = runGuard(root, ['--list=domain-direction']);
    // 两处同 spec：一处防御性豁免、一处硬依赖判违规 ⇒ 计数为 1
    assert.match(stdout, /"domain-direction":1/);
  });

    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DATA-LOCATIONS.json', '{}\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /DOMAIN-DEPS\.json/);
  });
});

// ── functional-unit：功能单元缺件（[RESEARCH-018] §4 C-4）────────────────────
// 扫描范围也取自 DOMAIN-DEPS.json 的 D2 roots：这组用例顺带证明守卫不硬编码目录清单。
describe('check-repo-layout: functional-unit', { skip: GIT_MISSING_SKIP }, () => {
  const DECL_WITH_D2 = {
    domains: {
      D1: { name: '运行时内核', roots: ['core/runtime/node/backend/src/services'] },
      D2: { name: '业务上下文', roots: ['core/runtime/node/backend/src/services/domain'] },
      D3: { name: '共享底座', roots: ['core/runtime/node/backend/src/utils'] },
    },
    enforced: [{ id: 'd3-purity', from: ['D3'], forbidTargets: ['D1', 'D2'] }],
  };
  const DECL_NO_D2 = {
    domains: {
      D1: { name: '运行时内核', roots: ['core/runtime/node/backend/src/services'] },
      D3: { name: '共享底座', roots: ['core/runtime/node/backend/src/utils'] },
    },
    enforced: [{ id: 'd3-purity', from: ['D3'], forbidTargets: ['D1'] }],
  };

  function withDecl(dir, decl) {
    writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(decl, null, 2));
    // 让 enforced.from 点名的 roots 真实存在，否则这些用例会先撞上 domain-direction 的
    // 「无扫描源」error —— 本组用例要判的是 functional-unit，不能被邻居规则挡道。
    writeFile(dir, 'core/runtime/node/backend/src/utils/pure.js', 'module.exports = {};');
    writeFile(dir, 'core/runtime/node/backend/src/services/kernel.js', 'module.exports = {};');
  }

  test('登记表未声明 D2 → 规则静默（老的迷你登记表用例不受影响）', () => {
    const root = makeFixture((dir) => {
      withDecl(dir, DECL_NO_D2);
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/messaging/loose.js', 'module.exports = {};');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.ok(stdout.includes('"functional-unit":0'), stdout);
  });

  test('上下文缺 README + 源文件缺同名同目录测试 → 两条子判据分开计数', () => {
    const root = makeFixture((dir) => {
      withDecl(dir, DECL_WITH_D2);
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/trajectory/capability/traceRecorder.js', 'module.exports = {};');
    });
    const { stdout } = runGuard(root, ['--list=functional-unit']);
    assert.ok(stdout.includes('"functional-unit":2'), stdout);
    assert.ok(stdout.includes('readme-missing 1 处'), stdout);
    assert.ok(stdout.includes('test-colocated 1 处'), stdout);
    assert.ok(stdout.includes('domain/trajectory/ 缺 README.md'), stdout);
    assert.ok(stdout.includes('traceRecorder.js 缺 traceRecorder.test.js'), stdout);
  });

  test('README 与同名同目录测试齐备 → 0 违规；node_modules 不参与计数', () => {
    const root = makeFixture((dir) => {
      withDecl(dir, DECL_WITH_D2);
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/trajectory/README.md', '# trajectory');
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/trajectory/capability/traceRecorder.js', 'module.exports = {};');
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/trajectory/capability/traceRecorder.test.js', 'module.exports = {};');
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/trajectory/node_modules/junk/orphan.js', 'module.exports = {};');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.ok(stdout.includes('"functional-unit":0'), stdout);
  });

  test('测试放在同级 __tests__/ 子目录不算共置（§2.3 原话是「与源同目录」）', () => {
    const root = makeFixture((dir) => {
      withDecl(dir, DECL_WITH_D2);
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/trajectory/README.md', '# trajectory');
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/trajectory/capability/traceRecorder.js', 'module.exports = {};');
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/trajectory/__tests__/traceRecorder.test.js', 'module.exports = {};');
    });
    const { stdout } = runGuard(root);
    assert.ok(stdout.includes('"functional-unit":1'), stdout);
    assert.ok(stdout.includes('test-colocated 1 处'), stdout);
  });

  test('裸挂在 D2 root 上的源文件只要求测试，不要求 README', () => {
    const root = makeFixture((dir) => {
      withDecl(dir, DECL_WITH_D2);
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/loose.js', 'module.exports = {};');
    });
    const { stdout } = runGuard(root);
    assert.ok(stdout.includes('"functional-unit":1'), stdout);
    assert.ok(stdout.includes('test-colocated 1 处'), stdout);
    assert.ok(!stdout.includes('readme-missing'), stdout);
  });

  test('声明了 D2 但 roots 在磁盘上不存在 → error（判据目标消失不得当成全绿）', () => {
    const root = makeFixture((dir) => {
      withDecl(dir, DECL_WITH_D2);
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.ok(stdout.includes('无扫描源'), stdout);
  });

  test('超基线 → functional-unit 升为 error（新规则同样受只降不升的棘轮约束）', () => {
    const root = makeFixture((dir) => {
      withDecl(dir, DECL_WITH_D2);
      writeFile(dir, 'core/scripts/ci/repo-layout-baseline.json',
        `${JSON.stringify({ updated: '2026-01-01', counts: { 'functional-unit': 1 } }, null, 2)}\n`);
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/trajectory/a.js', 'module.exports = {};');
      writeFile(dir, 'core/runtime/node/backend/src/services/domain/trajectory/b.js', 'module.exports = {};');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.ok(stdout.includes('functional-unit 超出基线'), stdout);
    assert.ok(stdout.includes('promoted from warning'), stdout);
  });
});

// ── entry-buffer：源码入口缓冲（[RESEARCH-018] §4 C-5 / §3 P5）────────────────
// 核心域清单、缓冲区路径、manifest 文件名、阶段取值全部来自 DOMAIN-DEPS.json 的
// _entry_buffer 块 —— 这组用例用一份自带该块的迷你登记表跑，顺带证明守卫没硬编码。
describe('check-repo-layout: entry-buffer', { skip: GIT_MISSING_SKIP }, () => {
  const DECL_EB = {
    domains: {
      D1: { name: '运行时内核', roots: ['core/runtime/node/backend/src/services'], mayDependOn: ['D1', 'D2', 'D3'] },
      D2: { name: '业务上下文', roots: ['core/runtime/node/backend/src/services/domain'], mayDependOn: ['D2', 'D3'] },
      D3: { name: '共享底座', roots: ['core/runtime/node/backend/src/utils'], mayDependOn: ['D3'] },
    },
    enforced: [{ id: 'd3-purity', from: ['D3'], forbidTargets: ['D1', 'D2'] }],
    _entry_buffer: {
      coreDomains: ['D2'],
      bufferRoot: 'core/scripts/quarantine',
      manifestName: 'khy.module.json',
      stages: ['staged', 'stable'],
    },
  };
  const UNIT = 'core/runtime/node/backend/src/services/domain/trajectory';

  function withEb(dir, mutate) {
    writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(DECL_EB, null, 2));
    writeFile(dir, 'core/runtime/node/backend/src/utils/pure.js', 'module.exports = {};');
    writeFile(dir, 'core/runtime/node/backend/src/services/kernel.js', 'module.exports = {};');
    // 缓冲区目录默认建好，好让 buffer-missing 只在专门用例里亮。
    writeFile(dir, 'core/scripts/quarantine/keep.txt', 'fixture buffer\n');
    if (mutate) mutate(dir);
  }

  const manifest = (over = {}) => JSON.stringify({
    name: 'trajectory',
    domain: 'D2',
    mayDependOn: [],
    fanIn: 2,
    lifecycle: { stage: 'stable', since: '2026-01-01' },
    ...over,
  }, null, 2);

  test('登记表没有 _entry_buffer 块 → 整条规则静默（未采纳机制的仓库不受判）', () => {
    const root = makeFixture((dir) => {
      withEb(dir);
      const decl = { ...DECL_EB };
      delete decl._entry_buffer;
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(decl, null, 2));
      writeFile(dir, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.ok(stdout.includes('"entry-buffer":0'), stdout);
    assert.ok(!stdout.includes('入口缓冲缺件'), stdout);
  });

  test('核心域里一个无记录的文件 → manifest-missing 一处，并点名向上走到的边界', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};'));
    });
    const { stdout } = runGuard(root, ['--list=entry-buffer']);
    assert.ok(stdout.includes('manifest-missing 1 处'), stdout);
    assert.ok(stdout.includes('traceRecorder.js 无生命周期记录'), stdout);
    assert.ok(stdout.includes('core/runtime/node/backend/src/services/domain 边界内找不到 khy.module.json'), stdout);
  });

  test('合格单元（stable + README + 整数 fanIn + 同名同目录测试）→ 0 违规', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        writeFile(d, `${UNIT}/khy.module.json`, manifest());
        writeFile(d, `${UNIT}/README.md`, '# trajectory\n');
        writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
        writeFile(d, `${UNIT}/traceRecorder.test.js`, "require('node:test');");
      });
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.ok(stdout.includes('"entry-buffer":0'), stdout);
  });

  test('一份 manifest 覆盖其下所有文件（单元 = 目录层，不是逐文件挂）', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        writeFile(d, `${UNIT}/khy.module.json`, manifest());
        writeFile(d, `${UNIT}/README.md`, '# trajectory\n');
        writeFile(d, `${UNIT}/capability/traceRecorder.js`, 'module.exports = {};');
        writeFile(d, `${UNIT}/capability/traceRecorder.test.js`, "require('node:test');");
        writeFile(d, `${UNIT}/adapter/traceStore.js`, 'module.exports = {};');
        writeFile(d, `${UNIT}/adapter/traceStore.test.js`, "require('node:test');");
      });
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.ok(stdout.includes('"entry-buffer":0'), stdout);
  });

  test('staged 且三条晋级判据全缺 → 单元级两条并一行、共置测试单列', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        writeFile(d, `${UNIT}/khy.module.json`,
          manifest({ mayDependOn: undefined, fanIn: undefined, lifecycle: { stage: 'staged' } }));
        writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
      });
    });
    const { stdout } = runGuard(root, ['--list=entry-buffer']);
    assert.ok(stdout.includes('promotion-incomplete 2 处'), stdout);
    assert.ok(stdout.includes('缺单元级 README.md'), stdout);
    assert.ok(stdout.includes('fan-in 未声明'), stdout);
    assert.ok(stdout.includes('traceRecorder.js（stage=staged）缺同名同目录测试'), stdout);
  });

  test('stage=stable 但判据不齐 → 照样亮（已签字的假合格证比 staged 更该亮）', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        writeFile(d, `${UNIT}/khy.module.json`, manifest({ fanIn: undefined }));
        writeFile(d, `${UNIT}/README.md`, '# trajectory\n');
        writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
      });
    });
    const { stdout } = runGuard(root);
    assert.ok(stdout.includes('promotion-incomplete 2 处'), stdout);
    assert.ok(stdout.includes('stage=stable'), stdout);
  });

  test('manifest 不是合法 JSON → manifest-invalid（不得当成无记录少计一类）', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        writeFile(d, `${UNIT}/khy.module.json`, '{ nope');
        writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
      });
    });
    const { stdout } = runGuard(root);
    assert.ok(stdout.includes('manifest-invalid 1 处'), stdout);
    assert.ok(stdout.includes('不是合法 JSON'), stdout);
    assert.ok(!stdout.includes('manifest-missing'), stdout);
  });

  test('lifecycle.stage 取值不在枚举 → manifest-invalid，并把实测值写进消息', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        writeFile(d, `${UNIT}/khy.module.json`, manifest({ lifecycle: { stage: 'prod' } }));
        writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
      });
    });
    const { stdout } = runGuard(root);
    assert.ok(stdout.includes('manifest-invalid 1 处'), stdout);
    assert.ok(stdout.includes('实测 "prod"'), stdout);
  });

  test('manifest 声明的 domain 不在五域表 → manifest-invalid', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        writeFile(d, `${UNIT}/khy.module.json`, manifest({ domain: 'D9' }));
        writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
      });
    });
    const { stdout } = runGuard(root);
    assert.ok(stdout.includes('manifest-invalid 1 处'), stdout);
    assert.ok(stdout.includes('五域表里没有这一域'), stdout);
  });

  test('manifest 的 mayDependOn 宽于名义边界 → overstates（声明面不得高于执行面）', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        writeFile(d, `${UNIT}/khy.module.json`, manifest({ mayDependOn: ['D2', 'D1'] }));
        writeFile(d, `${UNIT}/README.md`, '# trajectory\n');
        writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
        writeFile(d, `${UNIT}/traceRecorder.test.js`, "require('node:test');");
      });
    });
    const { stdout } = runGuard(root);
    assert.ok(stdout.includes('manifest-overstates-edge 1 处'), stdout);
    assert.ok(stdout.includes('超出 D2 名义边界'), stdout);
  });

  test('缓冲区目录本身不存在 → buffer-missing 一处（与核心域记录数分开计）', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
        fs.rmSync(path.join(d, 'core', 'scripts', 'quarantine'), { recursive: true, force: true });
      });
    });
    const { stdout } = runGuard(root);
    assert.ok(stdout.includes('buffer-missing 1 处'), stdout);
    assert.ok(stdout.includes('manifest-missing 1 处'), stdout);
    assert.ok(stdout.includes('core/scripts/quarantine/ 缓冲区目录不存在'), stdout);
  });

  test('D1 与 D2 的 root 重叠时同一物理文件只计一次（棘轮不重复计价）', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        const decl = JSON.parse(JSON.stringify(DECL_EB));
        decl._entry_buffer.coreDomains = ['D1', 'D2'];
        writeFile(d, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(decl, null, 2));
        // kernel.js 与 traceRecorder.js：前者只在 D1 root，后者同时落在 D1 与 D2 两个 root 之下。
        writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
      });
    });
    const { stdout } = runGuard(root);
    assert.ok(stdout.includes('"entry-buffer":2'), stdout);
    assert.ok(stdout.includes('manifest-missing 2 处'), stdout);
  });

  test('声明了 coreDomains 但 roots 磁盘上都不存在 → error（本规则不 fail-open）', () => {
    const root = makeFixture((dir) => {
      const decl = JSON.parse(JSON.stringify(DECL_EB));
      decl.domains.D2.roots = ['core/runtime/node/backend/src/services/nonexistent'];
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(decl, null, 2));
      writeFile(dir, 'core/scripts/quarantine/keep.txt', 'fixture buffer\n');
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.ok(stdout.includes('entry-buffer 无扫描源'), stdout);
  });

  test('超基线 → entry-buffer 升为 error（新写的文件绕开缓冲区即亮红）', () => {
    const root = makeFixture((dir) => {
      withEb(dir, (d) => {
        writeFile(d, 'core/scripts/ci/repo-layout-baseline.json',
          `${JSON.stringify({ updated: '2026-01-01', counts: { 'entry-buffer': 0 } }, null, 2)}\n`);
        writeFile(d, `${UNIT}/traceRecorder.js`, 'module.exports = {};');
      });
    });
    const { status, stdout } = runGuard(root);
    assert.equal(status, 1, stdout);
    assert.ok(stdout.includes('entry-buffer 超出基线'), stdout);
    assert.ok(stdout.includes('promoted from warning'), stdout);
  });
});

// ── 影子数据目录：子目录面（B8「仓库根或任何子目录」）────────────────────
//
// 根级那三个由 root-shadow-dir 负责；在此之前，**子目录**那一面根本没人看：
// 实测 2026-11-22 core/runtime/node/backend/.khyos（一棵用 cwd 相对路径造的暂存树）
// 藏在源码树里，守卫全程不响 —— 规则没被实现，等于没有。这几条把子目录面钉住。
//
// 刻意不用 makeFixture()：它建的是 git 仓库（git init），而本组用例与 git 无关；
// 在没装 git 的机器上 makeFixture 会直接崩，连带把与被测规则无关的失败混进结果。
// 故自己造最小 fixture，只断言影子目录这一条 id。
describe('check-repo-layout: 影子数据目录（子目录面）', () => {
  function makeShadowFixture(mutate) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-layout-shadow-'));
    tempDirs.push(root);
    writeFile(root, 'core/runtime/node/backend/src/app.js', '// app\n');
    if (mutate) mutate(root);
    return root;
  }

  test('shadow-dir-subtree: 子目录里的 .khyos 影子树要报出来', () => {
    const root = makeShadowFixture((dir) => {
      writeFile(dir, 'core/runtime/node/backend/.khyos/tmp/probe.txt', 'x\n');
    });
    const { stdout } = runGuard(root);
    assert.match(stdout, /shadow-dir-subtree/);
    assert.match(stdout, /runtime\/node\/backend\/\.khyos/);
  });

  test('shadow-dir-subtree: 干净目录不报（不凭空造红）', () => {
    const root = makeShadowFixture();
    const { stdout } = runGuard(root);
    assert.doesNotMatch(stdout, /shadow-dir-subtree/);
  });

  test('shadow-dir-subtree: 数据家 works/data/khy 下的 .khy* 不算影子树', () => {
    // 数据家本体是章程指定的合法落点，其下的 .khy* 是各域自己的 app home，
    // 不是「用 cwd 拼出来的第二棵状态树」，故必须豁免。
    const root = makeShadowFixture((dir) => {
      writeFile(dir, 'works/data/khy/T1-domains/perf/msg-home/.khyos/keep.txt', 'x\n');
    });
    const { stdout } = runGuard(root);
    assert.doesNotMatch(stdout, /shadow-dir-subtree/);
  });

  test('shadow-dir-subtree: 根级影子目录只由 root-shadow-dir 报，不重复计', () => {
    const root = makeShadowFixture((dir) => {
      writeFile(dir, '.khyos/tmp/probe.txt', 'x\n');
    });
    const { stdout } = runGuard(root);
    assert.match(stdout, /root-shadow-dir/);
    assert.doesNotMatch(stdout, /shadow-dir-subtree/);
  });

  test('shadow-dir-subtree: 规则函数可独立于整条守卫单测（纯函数口径）', () => {
    // 直接 require 守卫取规则函数，不跑整条守卫：规则逻辑必须能脱离本仓库当时的
    // 真实状态被验证（守卫头部对 repoRoot 的注释也是这个要求），否则一次
    // 「基线一改测试就绿」就会把规则的失效盖住。守卫只在作为 CLI 直接运行时
    // 才执行 main()，所以 require 进来是安全的。
    const root = makeShadowFixture((dir) => {
      writeFile(dir, 'core/runtime/node/backend/.khyos/tmp/probe.txt', 'x\n');
      writeFile(dir, 'works/data/khy/T1-domains/perf/msg-home/.khyos/keep.txt', 'x\n');
    });
    const probe = `
      const layout = require(${JSON.stringify(SCRIPT)});
      const findings = [];
      layout.checkShadowDirsSubtree(findings);
      process.stdout.write(JSON.stringify(findings.map((f) => ({ id: f.id, full: f.full }))));
    `;
    const result = cp.spawnSync(process.execPath, ['-e', probe], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, KHY_REPO_LAYOUT_ROOT: root },
    });
    assert.equal(result.status, 0, `${result.stdout || ''}${result.stderr || ''}`);
    const findings = JSON.parse(result.stdout);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].id, 'shadow-dir-subtree');
    // 数据家本体豁免：只命中源码树那一棵
    assert.deepEqual(findings[0].full, ['core/runtime/node/backend/.khyos']);
  });
});
// ── git 缺席：扫描「没测」不等于「测过是 0」（BUG-024）────────────────────
//
// 这组用例是 2026-11-22 那次假绿的锁。事故链条：
//   git 不在 PATH → git() 把异常吞成 '' → dangling-task / cross-layer-require /
//   unresolved-require / extension-id-hardcode 四个 metric 全部读成 0 →
//   「dangling-task 实测 104 超基线 101」这条**真实回归**在无 git 环境里整个消失，
//   守卫还打印「无结构发现」→ 下游 check-debt-ledger --remeasure 把假零当成实测
//   读数，据此关闭过台账条目。
//
// 修法：命令跑不起来 = **没有读数**。守卫亮 error，counts 里不写该 metric，
// 下游据此判 unmeasurable。断言三件事：亮红、不落成 0、findings 说清是 git 缺席。
describe('check-repo-layout: git 缺席时不得假绿', () => {
  // 抽掉 PATH 让 git 不可用：守卫内部 execFileSync('git') 直接 ENOENT。
  function runGuardWithoutGit(root, extraArgs = []) {
    const env = { ...process.env, KHY_REPO_LAYOUT_ROOT: root };
    env.PATH = '';
    const result = cp.spawnSync(process.execPath, [SCRIPT, ...extraArgs], {
      cwd: root,
      encoding: 'utf8',
      env,
    });
    return {
      status: result.status,
      stdout: `${result.stdout || ''}${result.stderr || ''}`,
      json: (() => {
        try { return JSON.parse(result.stdout); } catch { return null; }
      })(),
    };
  }

  test('git 不可用 → 退出码 1，且报出「扫描未成功」', () => {
    const root = makeFixture({ git: false });
    const { status, stdout } = runGuardWithoutGit(root);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /扫描未成功/);
    assert.match(stdout, /git/);
    // 假绿的标志物：「无结构发现」不能出现。
    assert.doesNotMatch(stdout, /无结构发现/);
  });

  test('git 不可用 → 受影响 metric 不落成 0（没有读数 ≠ 读数是 0）', () => {
    const root = makeFixture({ git: false });
    const { json } = runGuardWithoutGit(root, ['--json']);
    assert.ok(json, '必须输出可解析的 JSON');
    for (const metric of ['dangling-task', 'cross-layer-require', 'unresolved-require',
      'extension-id-hardcode', 'domain-direction']) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(json.counts, metric), false,
        `${metric} 不得在扫描没跑成时写出读数（实测 counts=${JSON.stringify(json.counts)}）`
      );
    }
    // 不依赖 git 的 metric 照常给读数 —— 不是整个守卫罢工。
    assert.equal(typeof json.counts['functional-unit'], 'number');
  });

  test('git 不可用 → 每个受影响 metric 各有一条 error finding', () => {
    const root = makeFixture({ git: false });
    const { json } = runGuardWithoutGit(root, ['--json']);
    const errIds = (json.findings || [])
      .filter((f) => f.severity === 'error')
      .map((f) => f.id);
    // domain-direction 不在此列：默认 fixture 没有规范登记区，该规则整体不适用
    // （既不报 finding 也不给读数），与 git 无关 —— 它的 git 缺席场景单独用
    // 迷你登记表覆盖。
    for (const id of ['dangling-task', 'cross-layer-require', 'extension-id-hardcode']) {
      assert.ok(errIds.includes(id), `${id} 缺少 error finding（实际：${errIds.join(',')}）`);
    }
  });

  test('git 不可用 → domain-direction 也不落成 0（有登记表时）', () => {
    const decl = {
      domains: {
        D1: { name: '运行时内核', roots: ['core/runtime/node/backend/src/services'] },
        D3: { name: '共享底座', roots: ['core/runtime/node/backend/src/utils'] },
        D5: { name: '工程与档案', roots: ['scripts'] },
      },
      enforced: [{ id: 'd3-purity', from: ['D3'], forbidTargets: ['D1'] }],
    };
    const root = makeFixture((dir) => {
      writeFile(dir, 'docs/10_规范/registry/DOMAIN-DEPS.json', JSON.stringify(decl, null, 2));
      writeFile(dir, 'core/runtime/node/backend/src/utils/pure.js', 'module.exports = {};');
      writeFile(dir, 'core/runtime/node/backend/src/services/kernel.js', 'module.exports = {};');
    }, { git: false });
    const { status, json } = runGuardWithoutGit(root, ['--json']);
    assert.equal(status, 1, JSON.stringify(json && json.findings));
    assert.equal(
      Object.prototype.hasOwnProperty.call(json.counts, 'domain-direction'), false,
      `domain-direction 不得在扫描没跑成时写出读数（实测 counts=${JSON.stringify(json.counts)}）`
    );
    const errIds = (json.findings || []).filter((f) => f.severity === 'error').map((f) => f.id);
    assert.ok(errIds.includes('domain-direction'), `domain-direction 缺少 error finding（实际：${errIds.join(',')}）`);
  });

  // 这一例要的是「有 git 时守卫照常全绿」——所以 fixture 必须**是**一个真的 git 仓库
  // （不能用 opts.git=false，那会造出一个非仓库目录，git 反而会因「不在仓库内」失败，
  // 测到的就不是「git 可用」这条路径了）。
  test('git 可用时同一 fixture 仍然全绿（别把守卫修成永远红）', { skip: HAS_GIT ? false : '需要 git（本机未安装）' }, () => {
    const root = makeFixture();
    const { status, stdout } = runGuard(root);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /无结构发现/);
  });
});