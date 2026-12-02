#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { normalizeTarget, platformSlug } = require('./artifact-manifest');
const { generateMemberTable } = require('./zip-member-table');

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const VERSION = require(path.join(ROOT, 'runtime', 'node', 'backend', 'package.json')).version;
const VALID_KINDS = new Set(['runtime', 'dev']);

function hostTarget(platform = process.platform, arch = process.arch) {
  return normalizeTarget(platform, arch === 'arm64' ? 'arm64' : 'x64');
}

function parseArgs(argv, defaults = {}) {
  const target = hostTarget(defaults.platform, defaults.arch);
  const options = {
    kind: 'runtime',
    out: path.join(ROOT, 'entries', 'portable', 'releases'),
    artifactOut: path.join(ROOT, 'entries', 'portable'),
    platform: target.platform,
    arch: target.arch,
    nodeRuntime: '',
    pythonRuntime: '',
    npmCache: '',
    pipCache: '',
    skipBuild: false,
    keepArtifact: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = () => {
      const next = argv[++index];
      if (!next || next.startsWith('--')) throw new Error(`${token} requires a value`);
      return next;
    };
    if (token === '--kind') options.kind = value();
    else if (token === '--out') options.out = path.resolve(value());
    else if (token === '--artifact-out') options.artifactOut = path.resolve(value());
    else if (token === '--node-runtime') options.nodeRuntime = path.resolve(value());
    else if (token === '--python-runtime') options.pythonRuntime = path.resolve(value());
    else if (token === '--npm-cache') options.npmCache = path.resolve(value());
    else if (token === '--pip-cache') options.pipCache = path.resolve(value());
    else if (token === '--skip-build') options.skipBuild = true;
    else if (token === '--keep-artifact') options.keepArtifact = true;
    else if (token === '--help' || token === '-h') options.help = true;
    else throw new Error(`Unknown option: ${token}`);
  }

  if (!VALID_KINDS.has(options.kind)) throw new Error('--kind must be runtime or dev');
  return options;
}

function printHelp() {
  console.log([
    'Usage: node extensions/scripts/khy-portable/package-portable.js [options]',
    '',
    '  --kind <runtime|dev>       Package type (default: runtime)',
    '  --out <dir>                Zip output directory (default: entries/portable/releases)',
    '  --artifact-out <dir>       Assembled artifact parent (default: entries/portable)',
    '  --skip-build               Reuse existing frontend build outputs',
    '  --keep-artifact            Keep the assembled directory after creating the zip',
    '  --node-runtime <dir>       Embedded Node runtime override',
    '  --python-runtime <dir>     Embedded Python runtime override',
    '  --npm-cache <dir>          portable-dev npm cache override',
    '  --pip-cache <dir>          portable-dev pip cache override',
    '  -h, --help                 Show this help',
  ].join('\n'));
}

function commandLabel(command, args) {
  return [command, ...args].map(value => /\s/.test(value) ? JSON.stringify(value) : value).join(' ');
}

function defaultRun(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || ROOT,
    env: options.env || process.env,
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
    windowsHide: true,
  });
  if (result.error) throw new Error(`${commandLabel(command, args)}: ${result.error.message}`);
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`${commandLabel(command, args)} exited with ${result.status}${output ? `\n${output}` : ''}`);
  }
  return String(result.stdout || '').trim();
}

function requirePath(target, label, installHint, type = 'dir') {
  let valid = false;
  try {
    const stat = fs.statSync(target);
    valid = type === 'file' ? stat.isFile() : stat.isDirectory();
  } catch { /* handled below */ }
  if (!valid) throw new Error(`${label} missing: ${target}\nRun: ${installHint}`);
}

function checkRuntimePrerequisites() {
  requirePath(path.join(ROOT, 'node_modules'), 'root dependencies', 'corepack pnpm install');
  requirePath(path.join(ROOT, 'delivery', 'channel', 'web', 'ai-frontend', 'node_modules'), 'AI frontend dependencies', 'corepack pnpm install --filter khy-ai-frontend...');
  requirePath(path.join(ROOT, 'delivery', 'channel', 'khyquant', 'frontend', 'node_modules'), 'quant frontend dependencies', 'corepack pnpm install --filter quant-trading-frontend...');
}

function windowsPythonCandidates(env = process.env) {
  const programsDir = env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Python');
  if (!programsDir) return [];
  try {
    return fs.readdirSync(programsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^Python\d+$/i.test(entry.name))
      .map(entry => path.join(programsDir, entry.name, 'python.exe'))
      .filter(candidate => fs.existsSync(candidate))
      .sort((left, right) => right.localeCompare(left, 'en'));
  } catch {
    return [];
  }
}

function resolvePython(run, env = process.env) {
  const candidates = process.platform === 'win32'
    ? [env.PYTHON, 'py', 'python', ...windowsPythonCandidates(env)]
    : [env.PYTHON, 'python3', 'python'];
  for (const candidate of candidates.filter(Boolean)) {
    try {
      const args = path.basename(candidate).toLowerCase() === 'py' ? ['-3', '-c', 'import sys; print(sys.executable)'] : ['-c', 'import sys; print(sys.executable)'];
      const output = run(candidate, args, { capture: true });
      const executable = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean).pop() || '';
      if (executable && fs.existsSync(executable)) return executable;
    } catch { /* try the next command */ }
  }
  throw new Error('Python runtime not found; install Python 3.8+ or pass --python-runtime <dir>');
}

function findPythonExecutable(runtimeDir) {
  const candidates = process.platform === 'win32'
    ? ['python.exe', 'python3.exe']
    : ['bin/python3', 'bin/python'];
  for (const relative of candidates) {
    const candidate = path.join(runtimeDir, relative);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Python executable missing in runtime: ${runtimeDir}`);
}

function npmInvocation(env = process.env) {
  if (process.platform !== 'win32') return { command: 'npm', args: [] };
  const candidates = [
    env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean);
  const cli = candidates.find(candidate => fs.existsSync(candidate));
  if (!cli) throw new Error('npm CLI not found next to the active Node runtime');
  return { command: process.execPath, args: [cli] };
}

function runtimeRootForExecutable(executable, platform = process.platform) {
  const binDir = path.dirname(executable);
  return platform === 'win32' ? binDir : path.dirname(binDir);
}

const NODE_LICENSE_RE = /^(?:LICEN[CS]E|NOTICE|COPYRIGHT)(?:\.[A-Za-z0-9]+)?$/i;
const NPM_CLI_NAMES = ['npm', 'npm.cmd', 'npm.ps1', 'npx', 'npx.cmd', 'npx.ps1'];

// npm 在发行目录里的位置随平台不同：Windows 是 <root>/{npm,npx} + <root>/node_modules/npm，
// POSIX 是 <root>/bin/{npm,npx} + <root>/lib/node_modules/npm（POSIX 的 shim 用
// $basedir/../lib 找回自己的包）。拷贝必须保持同一形状，否则 dev 启动器 PATH 里
// 的 npm 会指向一个不存在的 npm-cli.js。
function npmCliSources(runtimeRoot, platform) {
  if (platform === 'win32') {
    return {
      launcherDir: runtimeRoot,
      launcherRel: '',
      packageDir: path.join(runtimeRoot, 'node_modules', 'npm'),
      packageRel: path.join('node_modules', 'npm'),
    };
  }
  return {
    launcherDir: path.join(runtimeRoot, 'bin'),
    launcherRel: 'bin',
    packageDir: path.join(runtimeRoot, 'lib', 'node_modules', 'npm'),
    packageRel: path.join('lib', 'node_modules', 'npm'),
  };
}

// 默认 node 运行时的临时落点。清理责任在 packagePortable——resolveRuntimeInputs
// 也会被测试单独调用，在那里删会让调用方拿到一个已不存在的目录。
const minimalNodeRuntimeDirs = new Set();

function materializeMinimalNodeRuntime(destination, execPath = process.execPath, platform = process.platform, options = {}) {
  const runtimeRoot = runtimeRootForExecutable(execPath, platform);
  const executable = platform === 'win32'
    ? path.join(destination, 'node.exe')
    : path.join(destination, 'bin', 'node');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.copyFileSync(execPath, executable);
  if (platform !== 'win32') fs.chmodSync(executable, 0o755);
  const licenses = fs.readdirSync(runtimeRoot, { withFileTypes: true })
    .filter(entry => entry.isFile() && NODE_LICENSE_RE.test(entry.name))
    .map(entry => entry.name);
  for (const name of licenses) fs.copyFileSync(path.join(runtimeRoot, name), path.join(destination, name));
  let npm = null;
  if (options.includeNpm) {
    const layout = npmCliSources(runtimeRoot, platform);
    const launchers = NPM_CLI_NAMES.filter(name => fs.existsSync(path.join(layout.launcherDir, name)));
    if (launchers.length > 0 && fs.existsSync(layout.packageDir)) {
      fs.cpSync(layout.packageDir, path.join(destination, layout.packageRel), { recursive: true });
      for (const name of launchers) {
        const target = path.join(destination, layout.launcherRel, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(layout.launcherDir, name), target);
      }
      npm = launchers;
    }
  }
  return { runtimeRoot, licenses, npm };
}

function disposeMinimalNodeRuntimes() {
  for (const dir of minimalNodeRuntimeDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* 临时目录清不掉不该盖掉真正的失败原因 */ }
    minimalNodeRuntimeDirs.delete(dir);
  }
}

function resolveRuntimeInputs(options, dependencies = {}) {
  const run = dependencies.run || defaultRun;
  const env = dependencies.env || process.env;
  const warn = dependencies.warn || (message => console.warn(message));
  const execPath = dependencies.execPath || process.execPath;
  const pythonExecutable = options.pythonRuntime
    ? findPythonExecutable(options.pythonRuntime)
    : resolvePython(run, env);
  let nodeRuntime;
  if (options.nodeRuntime) {
    nodeRuntime = path.resolve(options.nodeRuntime.trim());
  } else {
    // 默认不再整棵拷 dirname(process.execPath)：2026-11 实测该目录 163,650 文件 /
    // 15.04 GiB，九成以上是 npm-cache，产出的包永远传不上去。产物只需要 node
    // 可执行文件与它的许可文件（[DESIGN-ARCH-232] §8 M1-3 / 风险 2）。
    // dev 例外：其启动器把 PATH 首位指向 runtime\node、npm_config_cache 指到
    // caches\npm（build-portable-artifact.js:247,255），开发版也承诺离线可用 npm
    // （docs/06_DEPLOY_部署/DEPLOY/[DEPLOY-0101] PORTABLE.md:75），所以 dev 额外带上
    // npm/npx CLI 与 npm 包本体——但依旧不带那个 npm-cache 目录（离线缓存由
    // --npm-cache 单独拷进 caches/npm）。
    const includeNpm = options.kind === 'dev';
    nodeRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-node-runtime-'));
    minimalNodeRuntimeDirs.add(nodeRuntime);
    const minimal = materializeMinimalNodeRuntime(nodeRuntime, execPath, options.platform || process.platform, { includeNpm });
    if (!minimal.licenses.length) {
      warn(`[portable-package] 默认运行时目录没有 Node 许可文件（${minimal.runtimeRoot}）；产物只含可执行文件，请用 --node-runtime 指定完整发行目录`);
    }
    if (includeNpm && !minimal.npm) {
      warn(`[portable-package] 默认运行时目录没有 npm CLI（${minimal.runtimeRoot}）——dev 包将不含 npm，请用 --node-runtime 指定完整发行目录`);
    }
  }
  return {
    nodeRuntime: path.resolve(nodeRuntime),
    pythonRuntime: path.resolve((options.pythonRuntime || runtimeRootForExecutable(pythonExecutable)).trim()),
  };
}

function resolveDevInputs(options, dependencies = {}) {
  const run = dependencies.run || defaultRun;
  const env = dependencies.env || process.env;
  const runtimeInputs = resolveRuntimeInputs(options, dependencies);
  const pythonExecutable = findPythonExecutable(runtimeInputs.pythonRuntime);
  const npm = npmInvocation(env);
  const npmCache = options.npmCache || run(npm.command, [...npm.args, 'config', 'get', 'cache'], { capture: true });
  const pipArgs = path.basename(pythonExecutable).toLowerCase() === 'py.exe'
    ? ['-3', '-m', 'pip', 'cache', 'dir']
    : ['-m', 'pip', 'cache', 'dir'];
  const pipCache = options.pipCache || run(pythonExecutable, pipArgs, { capture: true });
  return {
    ...runtimeInputs,
    npmCache: path.resolve(npmCache.trim()),
    pipCache: path.resolve(pipCache.trim()),
  };
}

function artifactPaths(options) {
  const slug = platformSlug(options.platform, options.arch);
  const name = `portable-${options.kind}-${VERSION}-${slug}`;
  return {
    slug,
    name,
    artifactDir: path.join(options.artifactOut, name),
    archivePath: path.join(options.out, `${name}.zip`),
  };
}

function createStages(options, runtimeInputs) {
  const paths = artifactPaths(options);
  const node = process.execPath;
  const npm = npmInvocation();
  const stages = [];

  if (options.kind === 'runtime' && !options.skipBuild) {
    stages.push(
      { name: 'Build AI frontend', command: npm.command, args: [...npm.args, 'run', 'build', '--prefix', 'delivery/channel/web/ai-frontend'] },
      { name: 'Build quant frontend', command: npm.command, args: [...npm.args, 'run', 'build', '--prefix', 'delivery/channel/khyquant/frontend'] },
    );
  }

  const buildArgs = [
    'delivery/extension/scripts/khy-portable/build-portable-artifact.js',
    '--kind', `portable-${options.kind}`,
    '--platform', options.platform,
    '--arch', options.arch,
    '--out', options.artifactOut,
    '--force',
  ];
  buildArgs.push(
    '--node-runtime', runtimeInputs.nodeRuntime,
    '--python-runtime', runtimeInputs.pythonRuntime,
  );
  if (options.kind === 'dev') {
    buildArgs.push(
      '--npm-cache', runtimeInputs.npmCache,
      '--pip-cache', runtimeInputs.pipCache,
    );
  }
  stages.push(
    { name: 'Assemble portable artifact', command: node, args: buildArgs },
    // 方案 P 后拓展搬到 delivery/extension/scripts/；这两个路径曾写 extensions/
    // （仓库根旧位），走到这里整条打包链才炸。
    { name: 'Verify portable artifact', command: node, args: ['delivery/extension/scripts/khy-portable/portable-health-check.js', '--artifact', paths.artifactDir] },
    { name: 'Create zip archive', command: node, args: ['delivery/extension/scripts/khy-portable/pack-portable.js', '--artifact', paths.artifactDir, '--out', options.out] },
  );
  return stages;
}

async function packagePortable(options, dependencies = {}) {
  const run = dependencies.run || defaultRun;
  const log = dependencies.log || console.log;
  const remove = dependencies.remove || (target => fs.rmSync(target, { recursive: true, force: true }));
  const paths = artifactPaths(options);

  const current = hostTarget();
  if (options.platform !== current.platform || options.arch !== current.arch) {
    throw new Error(`Local packaging only supports ${platformSlug(current.platform, current.arch)}; use the CI matrix for ${paths.slug}`);
  }
  if (options.kind === 'runtime' && !options.skipBuild && !dependencies.skipPrerequisiteCheck) {
    checkRuntimePrerequisites();
  }
  const runtimeInputs = dependencies.runtimeInputs || (options.kind === 'dev'
    ? resolveDevInputs(options, dependencies)
    : resolveRuntimeInputs(options, dependencies));
  const stages = createStages(options, runtimeInputs);
  fs.mkdirSync(options.out, { recursive: true });

  let memberTable = null;
  let memberTableError = null;
  try {
    for (let index = 0; index < stages.length; index += 1) {
      const stage = stages[index];
      log(`[${index + 1}/${stages.length}] ${stage.name}`);
      run(stage.command, stage.args, { cwd: ROOT });
    }

    if (!fs.existsSync(paths.archivePath) && !dependencies.allowMissingArchive) {
      throw new Error(`Archive was not created: ${paths.archivePath}`);
    }
    if (fs.existsSync(paths.archivePath)) {
      log(`[members] 解析 ${path.basename(paths.archivePath)} 的中央目录`);
      try {
        memberTable = await (dependencies.generateMemberTable || generateMemberTable)({
          zipPath: paths.archivePath,
          platform: options.platform,
          arch: options.arch,
          outDir: options.out,
        });
        log(`[members] ${memberTable.memberCount} 个成员，解压后 ${memberTable.assemblyBytes} B`);
      } catch (error) {
        // 成员表是产物的派生（[DESIGN-ARCH-232] §3.3），不是发布的第二道闸：生成器的
        // 每一条拒绝（zip64 / 压缩方法 / 0 层或多层顶层前缀 / 与 MANIFEST 不同步）在
        // 方案里的后果都是「拒绝发布成员表，该版本只能整包」。把它抛成打包失败会让
        // CI 的 build job 变红（build-executables.yml:122 的 upload-artifact 用默认
        // if: success()），连整包都不产出，与 §8 M1「先让整包真的可下载」相反。
        // 下游本来就认这一点：update-index.js 的 sidecarBlock 缺资产时不写 members 块，
        // 客户端整包回落；zip-member-table.js 自己的注释也写「宁可这一版只发整包」。
        memberTableError = error.message;
        log(`[members] 成员表未产出：${error.message}；该版本只发整包（[DESIGN-ARCH-232] §3.3）`);
      }
    }
  } finally {
    disposeMinimalNodeRuntimes();
  }

  const size = fs.existsSync(paths.archivePath) ? fs.statSync(paths.archivePath).size : 0;
  if (!options.keepArtifact) remove(paths.artifactDir);
  return { ...paths, size, keptArtifact: options.keepArtifact, memberTable, memberTableError };
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return 0;
  }
  const result = await packagePortable(options);
  console.log('');
  console.log(`Portable package ready: ${result.archivePath}`);
  console.log(`Size: ${(result.size / (1024 * 1024)).toFixed(1)} MB`);
  if (result.memberTable) {
    console.log(`Members: ${result.memberTable.memberCount} 个（成员表 ${result.memberTable.membersPath}）`);
    console.log(`Manifest asset: ${result.memberTable.manifestPath}`);
  } else if (result.memberTableError) {
    console.log(`Members: 未产出（整包发布）— ${result.memberTableError}`);
  }
  console.log(result.keptArtifact ? `Artifact kept: ${result.artifactDir}` : 'Intermediate artifact removed');
  return 0;
}

module.exports = {
  ROOT,
  VERSION,
  hostTarget,
  parseArgs,
  defaultRun,
  checkRuntimePrerequisites,
  windowsPythonCandidates,
  resolvePython,
  findPythonExecutable,
  runtimeRootForExecutable,
  materializeMinimalNodeRuntime,
  disposeMinimalNodeRuntimes,
  npmInvocation,
  resolveRuntimeInputs,
  resolveDevInputs,
  artifactPaths,
  createStages,
  packagePortable,
  main,
};

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(`[portable-package] ${error.message}`);
    process.exitCode = 1;
  });
}
