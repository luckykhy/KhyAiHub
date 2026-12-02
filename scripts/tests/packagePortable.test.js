'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 被测对象住在拓展 khy-portable 里（[DESIGN-TOOL-002]：删目录即卸载）。经 lib/ext-run
// 解析而不写死 delivery/extension/ 下的路径——拓展被删掉时这里退化成一条说得清的 skip，
// 而不是一条 node 的 Cannot find module。
const { requireExtensionModule } = require('../lib/ext-run');
const _ext = requireExtensionModule('khy-portable', { file: 'package-portable.js' });
if (!_ext) {
  test('拓展 khy-portable 未安装，本文件的被测对象随它一起消失', (ctx) =>
    ctx.skip('delivery/extension/scripts/khy-portable/ 不在磁盘上；放回该目录即恢复，无需注册步骤'));
  return;
}
const {
  ROOT,
  VERSION,
  hostTarget,
  parseArgs,
  windowsPythonCandidates,
  materializeMinimalNodeRuntime,
  disposeMinimalNodeRuntimes,
  resolveRuntimeInputs,
  resolveDevInputs,
  artifactPaths,
  createStages,
  packagePortable,
} = _ext;

function baseOptions(overrides = {}) {
  const target = hostTarget();
  return {
    ...parseArgs([], { platform: target.platform, arch: target.arch }),
    ...overrides,
  };
}

function tempDir(t, name = 'khy portable package-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function listFiles(root, relative = '') {
  const names = [];
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const next = relative ? path.join(relative, entry.name) : entry.name;
    if (entry.isDirectory()) names.push(...listFiles(root, next));
    else names.push(next.split(path.sep).join('/'));
  }
  return names;
}

test('parseArgs defaults to a current-platform runtime release', () => {
  const options = parseArgs([], { platform: 'win32', arch: 'x64' });
  assert.equal(options.kind, 'runtime');
  assert.equal(options.platform, 'win32');
  assert.equal(options.arch, 'x64');
  assert.equal(options.out, path.join(ROOT, 'entries', 'portable', 'releases'));
  assert.equal(options.artifactOut, path.join(ROOT, 'entries', 'portable'));
  assert.equal(options.skipBuild, false);
  assert.equal(options.keepArtifact, false);
});

test('parseArgs accepts development inputs and paths with spaces or Chinese text', () => {
  const options = parseArgs([
    '--kind', 'dev',
    '--out', '临时 输出/releases',
    '--artifact-out', '临时 输出/artifacts',
    '--node-runtime', '运行时/node',
    '--python-runtime', '运行时/python',
    '--npm-cache', '缓存/npm',
    '--pip-cache', '缓存/pip',
    '--skip-build',
    '--keep-artifact',
  ], { platform: 'win32', arch: 'x64' });
  assert.equal(options.kind, 'dev');
  assert.equal(options.out, path.resolve('临时 输出/releases'));
  assert.equal(options.artifactOut, path.resolve('临时 输出/artifacts'));
  assert.equal(options.nodeRuntime, path.resolve('运行时/node'));
  assert.equal(options.pythonRuntime, path.resolve('运行时/python'));
  assert.equal(options.skipBuild, true);
  assert.equal(options.keepArtifact, true);
});

test('hostTarget normalizes supported host names and architectures', () => {
  assert.deepEqual(hostTarget('win32', 'x64'), { platform: 'win32', arch: 'x64' });
  assert.deepEqual(hostTarget('darwin', 'arm64'), { platform: 'darwin', arch: 'arm64' });
  assert.deepEqual(hostTarget('linux', 'ia32'), { platform: 'linux', arch: 'x64' });
});

test('runtime stages build frontends, assemble, verify, and archive in order', () => {
  const options = baseOptions({ kind: 'runtime' });
  const inputs = {
    nodeRuntime: path.dirname(process.execPath),
    pythonRuntime: path.resolve('runtime/python'),
  };
  const stages = createStages(options, inputs);
  assert.deepEqual(stages.map(stage => stage.name), [
    'Build AI frontend',
    'Build quant frontend',
    'Assemble portable artifact',
    'Verify portable artifact',
    'Create zip archive',
  ]);
  assert.equal(stages[2].args[stages[2].args.indexOf('--node-runtime') + 1], inputs.nodeRuntime);
  assert.equal(stages[2].args[stages[2].args.indexOf('--python-runtime') + 1], inputs.pythonRuntime);
  assert.deepEqual(stages.at(-1).args.slice(-2), ['--out', options.out]);
});

test('skip-build reuses runtime outputs but still assembles and verifies the release', () => {
  const options = baseOptions({ kind: 'runtime', skipBuild: true });
  assert.deepEqual(createStages(options, {
    nodeRuntime: path.dirname(process.execPath),
    pythonRuntime: path.resolve('runtime/python'),
  }).map(stage => stage.name), [
    'Assemble portable artifact',
    'Verify portable artifact',
    'Create zip archive',
  ]);
});

test('development stages forward every embedded runtime and cache path', () => {
  const options = baseOptions({ kind: 'dev' });
  const inputs = {
    nodeRuntime: path.resolve('便携 runtime/node'),
    pythonRuntime: path.resolve('便携 runtime/python'),
    npmCache: path.resolve('便携 cache/npm'),
    pipCache: path.resolve('便携 cache/pip'),
  };
  const stages = createStages(options, inputs);
  assert.deepEqual(stages.map(stage => stage.name), [
    'Assemble portable artifact',
    'Verify portable artifact',
    'Create zip archive',
  ]);
  const args = stages[0].args;
  for (const [flag, value] of [
    ['--node-runtime', inputs.nodeRuntime],
    ['--python-runtime', inputs.pythonRuntime],
    ['--npm-cache', inputs.npmCache],
    ['--pip-cache', inputs.pipCache],
  ]) {
    assert.equal(args[args.indexOf(flag) + 1], value);
  }
});

test('minimal node runtime copies only the executable and license files', t => {
  const root = tempDir(t, 'khy node runtime-');
  const fakeRuntime = path.join(root, 'nodejs-runtime');
  const execPath = path.join(fakeRuntime, process.platform === 'win32' ? 'node.exe' : 'bin/node');
  fs.mkdirSync(path.dirname(execPath), { recursive: true });
  fs.writeFileSync(execPath, 'node-binary');
  fs.writeFileSync(path.join(fakeRuntime, 'LICENSE'), 'license text');
  fs.writeFileSync(path.join(fakeRuntime, 'NOTICE.txt'), 'notice text');
  fs.writeFileSync(path.join(fakeRuntime, 'README.md'), 'readme text');
  fs.mkdirSync(path.join(fakeRuntime, 'npm-cache', '_cacache'), { recursive: true });
  fs.writeFileSync(path.join(fakeRuntime, 'npm-cache', '_cacache', 'blob'), 'cache entry');

  const destination = path.join(root, 'minimal');
  const result = materializeMinimalNodeRuntime(destination, execPath, process.platform);

  assert.deepEqual(result.licenses.sort(), ['LICENSE', 'NOTICE.txt']);
  const expected = process.platform === 'win32'
    ? ['LICENSE', 'NOTICE.txt', 'node.exe']
    : ['LICENSE', 'NOTICE.txt', 'bin/node'];
  assert.deepEqual(listFiles(destination).sort(), expected.sort());
});

test('resolveRuntimeInputs defaults node runtime to a minimal copy, not the whole toolchain dir', t => {
  const root = tempDir(t, 'khy runtime default-');
  const fakeRuntime = path.join(root, 'nodejs-runtime');
  const execPath = path.join(fakeRuntime, process.platform === 'win32' ? 'node.exe' : 'bin/node');
  fs.mkdirSync(path.dirname(execPath), { recursive: true });
  fs.writeFileSync(execPath, 'node-binary');
  fs.writeFileSync(path.join(fakeRuntime, 'LICENSE'), 'license text');
  fs.mkdirSync(path.join(fakeRuntime, 'npm-cache', '_cacache'), { recursive: true });
  fs.writeFileSync(path.join(fakeRuntime, 'npm-cache', '_cacache', 'blob'), 'cache entry');
  const pythonRuntime = path.join(root, 'python');
  const pythonExecutable = path.join(pythonRuntime, process.platform === 'win32' ? 'python.exe' : 'bin/python3');
  fs.mkdirSync(path.dirname(pythonExecutable), { recursive: true });
  fs.writeFileSync(pythonExecutable, 'fixture');
  const warnings = [];
  const inputs = resolveRuntimeInputs(baseOptions({ pythonRuntime }), {
    execPath,
    run() { throw new Error('explicit --python-runtime must not trigger discovery'); },
    warn: message => warnings.push(message),
  });
  t.after(disposeMinimalNodeRuntimes);

  // 旧语义是整棵拷 dirname(execPath)（本机 163,650 文件 / 15.04 GiB），
  // 新语义只带可执行文件与许可文件（[DESIGN-ARCH-232] §8 M1-3）。
  assert.notEqual(path.resolve(inputs.nodeRuntime), path.dirname(execPath));
  assert.match(path.basename(inputs.nodeRuntime), /^khy-node-runtime-/);
  assert.equal(inputs.pythonRuntime, pyRuntimeRoot(pythonExecutable));
  const expected = process.platform === 'win32'
    ? ['LICENSE', 'node.exe']
    : ['LICENSE', 'bin/node'];
  assert.deepEqual(listFiles(inputs.nodeRuntime).sort(), expected.sort());
  assert.deepEqual(warnings, []);
});

function pyRuntimeRoot(executable) {
  const binDir = path.dirname(executable);
  return process.platform === 'win32' ? binDir : path.dirname(binDir);
}

test('development default runtime keeps the npm CLI and still drops the npm cache', t => {
  const root = tempDir(t, 'khy dev runtime-');
  const fakeRuntime = path.join(root, 'nodejs-runtime');
  const win = process.platform === 'win32';
  const execPath = path.join(fakeRuntime, win ? 'node.exe' : 'bin/node');
  const launcherDir = win ? fakeRuntime : path.join(fakeRuntime, 'bin');
  const packageDir = win
    ? path.join(fakeRuntime, 'node_modules', 'npm')
    : path.join(fakeRuntime, 'lib', 'node_modules', 'npm');
  fs.mkdirSync(path.dirname(execPath), { recursive: true });
  fs.writeFileSync(execPath, 'node-binary');
  fs.writeFileSync(path.join(fakeRuntime, 'LICENSE'), 'license text');
  for (const name of win ? ['npm.cmd', 'npx.cmd'] : ['npm', 'npx']) {
    fs.writeFileSync(path.join(launcherDir, name), '#!/bin/sh\n');
  }
  fs.mkdirSync(path.join(packageDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'bin', 'npm-cli.js'), '// npm cli\n');
  fs.mkdirSync(path.join(fakeRuntime, 'npm-cache', '_cacache'), { recursive: true });
  fs.writeFileSync(path.join(fakeRuntime, 'npm-cache', '_cacache', 'blob'), 'cache entry');
  const pythonRuntime = path.join(root, 'python');
  const pythonExecutable = path.join(pythonRuntime, win ? 'python.exe' : 'bin/python3');
  fs.mkdirSync(path.dirname(pythonExecutable), { recursive: true });
  fs.writeFileSync(pythonExecutable, 'fixture');
  const warnings = [];

  const inputs = resolveRuntimeInputs(baseOptions({ kind: 'dev', pythonRuntime }), {
    execPath,
    run() { throw new Error('explicit --python-runtime must not trigger discovery'); },
    warn: message => warnings.push(message),
  });
  t.after(disposeMinimalNodeRuntimes);

  // 方案 §8 M1-3 的最小运行时是给 runtime 包减体积的；dev 启动器把 PATH 首位指向
  // runtime\node 并承诺 npm 离线缓存（[DEPLOY-0101] :75），所以 dev 必须带 npm CLI，
  // 但不该把同目录的 npm-cache 一起搬进去（离线缓存走 --npm-cache → caches/npm）。
  const files = listFiles(inputs.nodeRuntime);
  assert.ok(files.includes(win ? 'npm.cmd' : 'bin/npm'), `dev 运行时缺 npm 启动器：${files.join(', ')}`);
  assert.ok(files.includes(win ? 'node_modules/npm/bin/npm-cli.js' : 'lib/node_modules/npm/bin/npm-cli.js'));
  assert.equal(files.some(name => name.startsWith('npm-cache/')), false);
  assert.deepEqual(warnings, []);
});

test('Windows Python discovery selects the newest standard user install', t => {
  const root = tempDir(t);
  const programs = path.join(root, 'Programs', 'Python');
  const python311 = path.join(programs, 'Python311', 'python.exe');
  const python313 = path.join(programs, 'Python313', 'python.exe');
  fs.mkdirSync(path.dirname(python311), { recursive: true });
  fs.mkdirSync(path.dirname(python313), { recursive: true });
  fs.writeFileSync(python311, 'fixture');
  fs.writeFileSync(python313, 'fixture');
  fs.mkdirSync(path.join(programs, 'Launcher'), { recursive: true });

  assert.deepEqual(windowsPythonCandidates({ LOCALAPPDATA: root }), [python313, python311]);
  assert.deepEqual(windowsPythonCandidates({}), []);
});

test('resolveDevInputs discovers Python and both caches through injected commands', t => {
  const root = tempDir(t);
  const pythonRuntime = path.join(root, 'Python Runtime');
  const npmCache = path.join(root, 'npm cache');
  const pipCache = path.join(root, 'pip 缓存');
  fs.mkdirSync(pythonRuntime, { recursive: true });
  fs.mkdirSync(npmCache, { recursive: true });
  fs.mkdirSync(pipCache, { recursive: true });
  const pythonExecutable = process.platform === 'win32'
    ? path.join(pythonRuntime, 'python.exe')
    : path.join(pythonRuntime, 'bin', 'python3');
  fs.mkdirSync(path.dirname(pythonExecutable), { recursive: true });
  fs.writeFileSync(pythonExecutable, 'fixture');
  const calls = [];
  const run = (command, args) => {
    calls.push({ command, args });
    if (args.some(value => value.includes('sys.executable'))) return `${pythonExecutable}\n`;
    if (args.includes('config')) return `${npmCache}\n`;
    if (args.includes('pip')) return `${pipCache}\n`;
    throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
  };
  const options = baseOptions({ kind: 'dev', nodeRuntime: path.dirname(process.execPath) });
  const result = resolveDevInputs(options, { run, env: { PYTHON: 'fixture-python' } });
  assert.deepEqual(result, {
    nodeRuntime: path.dirname(process.execPath),
    pythonRuntime,
    npmCache,
    pipCache,
  });
  assert.equal(calls.length, 3);
});

test('explicit Python runtime remains usable when only pip cache is discovered', t => {
  const root = tempDir(t);
  const pythonRuntime = path.join(root, 'python');
  const executable = path.join(pythonRuntime, process.platform === 'win32' ? 'python.exe' : 'bin/python3');
  const npmCache = path.join(root, 'npm');
  const pipCache = path.join(root, 'pip');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, 'fixture');
  const calls = [];
  const result = resolveDevInputs(baseOptions({
    kind: 'dev',
    // 本用例只关心 Python 与 pip cache；显式给 nodeRuntime 免得走「最小运行时」的临时拷贝。
    nodeRuntime: path.dirname(process.execPath),
    pythonRuntime,
    npmCache,
  }), {
    run(command, args) {
      calls.push({ command, args });
      return pipCache;
    },
  });
  assert.equal(result.pythonRuntime, pythonRuntime);
  assert.equal(result.pipCache, pipCache);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, executable);
});

test('packagePortable stops on a failed stage before archive creation', async t => {
  const root = tempDir(t, 'khy package failure-');
  const options = baseOptions({
    kind: 'runtime',
    skipBuild: true,
    out: path.join(root, '发布 输出'),
    artifactOut: path.join(root, '展开 产物'),
  });
  const calls = [];
  await assert.rejects(
    packagePortable(options, {
      runtimeInputs: {
        nodeRuntime: path.dirname(process.execPath),
        pythonRuntime: path.resolve('runtime/python'),
      },
      run(command, args) {
        calls.push({ command, args });
        if (calls.length === 2) throw new Error('health check failed');
      },
      allowMissingArchive: true,
    }),
    /health check failed/
  );
  assert.equal(calls.length, 2);
  assert.equal(calls.some(call => call.args.includes('pack-portable.js')), false);
});

test('packagePortable reports the expected zip and cleans the intermediate artifact', async t => {
  const root = tempDir(t, 'khy package success-');
  const removed = [];
  const memberRequests = [];
  const options = baseOptions({
    kind: 'runtime',
    skipBuild: true,
    out: path.join(root, '发布 输出'),
    artifactOut: path.join(root, '展开 产物'),
  });
  const paths = artifactPaths(options);
  const result = await packagePortable(options, {
    runtimeInputs: {
      nodeRuntime: path.dirname(process.execPath),
      pythonRuntime: path.resolve('runtime/python'),
    },
    run(command, args) {
      if (args.some(value => value.endsWith('pack-portable.js'))) {
        fs.mkdirSync(path.dirname(paths.archivePath), { recursive: true });
        fs.writeFileSync(paths.archivePath, 'zip fixture');
      }
    },
    generateMemberTable(request) {
      memberRequests.push(request);
      return { memberCount: 4, assemblyBytes: 1234, membersPath: 'members-x.json.gz', manifestPath: 'manifest-x.json' };
    },
    remove(target) { removed.push(target); },
  });
  assert.equal(result.archivePath, path.join(options.out, `portable-runtime-${VERSION}-${paths.slug}.zip`));
  assert.equal(result.size, Buffer.byteLength('zip fixture'));
  assert.deepEqual(removed, [paths.artifactDir]);
  // 成员表必须针对刚出的那只 zip 生成（[DESIGN-ARCH-232] §3.3-1）。
  assert.deepEqual(memberRequests, [{
    zipPath: paths.archivePath,
    platform: options.platform,
    arch: options.arch,
    outDir: options.out,
  }]);
  assert.equal(result.memberTable.memberCount, 4);
});

test('packagePortable ships the whole zip when the member table is refused', async t => {
  const root = tempDir(t, 'khy package members-');
  const options = baseOptions({
    kind: 'runtime',
    skipBuild: true,
    out: path.join(root, '发布 输出'),
    artifactOut: path.join(root, '展开 产物'),
  });
  const paths = artifactPaths(options);
  const result = await packagePortable(options, {
    runtimeInputs: {
      nodeRuntime: path.dirname(process.execPath),
      pythonRuntime: path.resolve('runtime/python'),
    },
    run(command, args) {
      if (args.some(value => value.endsWith('pack-portable.js'))) {
        fs.mkdirSync(path.dirname(paths.archivePath), { recursive: true });
        fs.writeFileSync(paths.archivePath, 'zip fixture');
      }
    },
    generateMemberTable() {
      throw new Error('成员表与 MANIFEST.json 不同步，拒绝产出');
    },
    remove() {},
  });

  // 方案 §3.3：生成器拒绝 = 拒绝发布成员表（该版本只能整包），不是打包失败。
  // 打包失败会让 CI 的 build job 变红，连整包都不产出（§8 M1 要求整包可下载）。
  assert.equal(result.memberTable, null);
  assert.match(result.memberTableError, /成员表与 MANIFEST\.json 不同步/);
  assert.equal(fs.existsSync(result.archivePath), true);
  assert.ok(result.size > 0);
});
