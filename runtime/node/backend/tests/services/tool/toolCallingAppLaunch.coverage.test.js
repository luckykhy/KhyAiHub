'use strict';

/**
 * toolCallingAppLaunch.coverage.test.js
 *
 * Jest 覆盖套件：src/services/tool/toolCallingAppLaunch.js
 *   GUI/交互式应用探测、已安装应用索引与别名匹配、跨平台启动与验证、
 *   open-default 目标解析。
 *
 * 约定：
 *   - 零真实网络 / 零真实进程：child_process 与 platformUtils 一律 jest.doMock 注入；
 *   - 真实文件系统只碰 os.tmpdir() 下的临时目录（用完即删）；
 *   - process.platform 用 defineProperty 覆盖以走到各平台分支，afterEach 复位。
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SRC = '../../../src/services/tool/toolCallingAppLaunch';

function setPlatform(value) {
  Object.defineProperty(process, 'platform', {
    value,
    writable: false,
    enumerable: true,
    configurable: true,
  });
}

/** 立即在下一 tick  emit 的假 child，模拟 spawn 成功 / 失败。 */
function fakeChild(behavior = 'spawn') {
  const child = new EventEmitter();
  child.unref = jest.fn();
  process.nextTick(() => {
    if (behavior === 'error') {
      child.emit('error', new Error('spawn failed'));
    } else {
      child.emit('spawn');
    }
  });
  return child;
}

function mockPlatformUtils(overrides = {}) {
  jest.doMock('../../../src/tools/platformUtils', () => ({
    searchExecutable: jest.fn(() => null),
    buildGuiEnv: jest.fn((e) => e || { ...process.env }),
    getDisplay: jest.fn(() => ''),
    getTmpDir: jest.fn(() => os.tmpdir()),
    ...overrides,
  }));
}

function mockChildProcess(overrides = {}) {
  jest.doMock('child_process', () => ({
    spawn: jest.fn(() => fakeChild('spawn')),
    execFileSync: jest.fn(() => ''),
    execSync: jest.fn(() => ''),
    ...overrides,
  }));
}

function load() {
  let mod;
  jest.isolateModules(() => {
    mod = require(SRC);
  });
  return mod;
}

describe('toolCallingAppLaunch — pure helpers', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');

  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    if (original) Object.defineProperty(process, 'platform', original);
  });

  test('_normalizeAppQuery: trim + 小写 + 去空白/标点；空输入 → ""', () => {
    const { _normalizeAppQuery } = require(SRC);
    expect(_normalizeAppQuery('  Chrome  ')).toBe('chrome');
    expect(_normalizeAppQuery('Fire Fox')).toBe('firefox');
    expect(_normalizeAppQuery('火狐浏览器')).toBe('火狐浏览器');
    expect(_normalizeAppQuery('chrome!?')).toBe('chrome');
    expect(_normalizeAppQuery('')).toBe('');
    expect(_normalizeAppQuery(null)).toBe('');
    expect(_normalizeAppQuery(undefined)).toBe('');
  });

  test('_buildAppCandidates: 空 → []；原名 + 归一 + 别名展开', () => {
    const { _buildAppCandidates } = require(SRC);
    expect(_buildAppCandidates('')).toEqual([]);
    expect(_buildAppCandidates('   ')).toEqual([]);
    const cands = _buildAppCandidates('Chrome');
    expect(cands).toContain('chrome');
    expect(cands).toContain('google-chrome');
    // 中文别名直查 + 归一后包含匹配
    const cn = _buildAppCandidates('火狐');
    expect(cn).toContain('firefox');
    // 每条都非空
    expect(_buildAppCandidates('华为应用市场').every(Boolean)).toBe(true);
  });

  test('_splitExecLine: 引号 / 单引号 / 连续空白；空 → []', () => {
    const { _splitExecLine } = require(SRC);
    expect(_splitExecLine('')).toEqual([]);
    expect(_splitExecLine('   ')).toEqual([]);
    expect(_splitExecLine('foo')).toEqual(['foo']);
    expect(_splitExecLine('a "b c" d')).toEqual(['a', 'b c', 'd']);
    expect(_splitExecLine("a 'b c'  d")).toEqual(['a', 'b c', 'd']);
    expect(_splitExecLine('  spaced   out  ')).toEqual(['spaced', 'out']);
  });

  test('_looksLikePowerShellCommand: cmdlet → true；原生 exe / 路径 / 已知 shell → false', () => {
    const { _looksLikePowerShellCommand } = require(SRC);
    expect(_looksLikePowerShellCommand('Get-ChildItem -Path .')).toBe(true);
    expect(_looksLikePowerShellCommand('  New-Item foo.txt')).toBe(true);
    expect(_looksLikePowerShellCommand('powershell -NoProfile -c "Get-Content x"')).toBe(false);
    expect(_looksLikePowerShellCommand('cmd /c dir')).toBe(false);
    expect(_looksLikePowerShellCommand('C:\\Windows\\System32\\cmd.exe /c dir')).toBe(false);
    expect(_looksLikePowerShellCommand('..\\scripts\\run.ps1')).toBe(false);
    expect(_looksLikePowerShellCommand('notepad.exe file.txt')).toBe(false);
    expect(_looksLikePowerShellCommand('ls -la')).toBe(false);
    expect(_looksLikePowerShellCommand('')).toBe(false);
    expect(_looksLikePowerShellCommand(null)).toBe(false);
  });

  test('_looksLikeShellAppProbe: 探测型命令识别', () => {
    const { _looksLikeShellAppProbe } = require(SRC);
    expect(_looksLikeShellAppProbe('which feishu')).toBe(true);
    expect(_looksLikeShellAppProbe('command -v lark')).toBe(true);
    expect(_looksLikeShellAppProbe('nohup code &')).toBe(true);
    expect(_looksLikeShellAppProbe('pgrep -i wechat')).toBe(true);
    expect(_looksLikeShellAppProbe('ps aux | grep docker')).toBe(true);
    expect(_looksLikeShellAppProbe('ls -la')).toBe(false);
    expect(_looksLikeShellAppProbe('')).toBe(false);
  });

  test('_extractAppTargetFromCommand: which/nohup/gtk-launch/直启；管道 → null', () => {
    const { _extractAppTargetFromCommand } = require(SRC);
    expect(_extractAppTargetFromCommand('which feishu')).toBe('feishu');
    expect(_extractAppTargetFromCommand('whereis  lark')).toBe('lark');
    expect(_extractAppTargetFromCommand('command -v code')).toBe('code');
    expect(_extractAppTargetFromCommand('type -p node')).toBe('node');
    expect(_extractAppTargetFromCommand('nohup wechat &')).toBe('wechat');
    expect(_extractAppTargetFromCommand('gtk-launch feishu.desktop')).toBe('feishu');
    expect(_extractAppTargetFromCommand('gio launch org.gimp.GIMP')).toBe('org.gimp.GIMP');
    expect(_extractAppTargetFromCommand('feishu --arg')).toBe('feishu');
    expect(_extractAppTargetFromCommand('cat a | grep b | wc -l')).toBe(null);
    expect(_extractAppTargetFromCommand('')).toBe('');
  });

  test('_formatLaunchOutput: verified / 未验证 / unverifiable / no-new-process 四种文案', () => {
    const { _formatLaunchOutput } = require(SRC);
    expect(_formatLaunchOutput('飞书', 'gtk-launch feishu', { verified: true })).toBe(
      '已启动并验证: 飞书 (gtk-launch feishu)'
    );
    expect(_formatLaunchOutput('飞书', 'hint', null)).toBe('已发送启动请求: 飞书 (hint)（未验证）');
    expect(_formatLaunchOutput('飞书', 'hint', { mode: 'unverifiable' })).toBe(
      '已发送启动请求: 飞书 (hint)（未验证：无法识别目标进程）'
    );
    expect(
      _formatLaunchOutput('飞书', 'hint', { reason: 'no-new-process-detected', imageName: 'feishu.exe' })
    ).toBe('已发送启动请求: 飞书 (hint)（未验证：未检测到新进程 feishu.exe）');
    expect(_formatLaunchOutput('飞书', 'hint', { reason: 'something-else' })).toBe(
      '已发送启动请求: 飞书 (hint)（未验证）'
    );
  });

  test('_isGuiApplication: 空 → false；CLI 工具 → false；xdg-open → true', () => {
    mockPlatformUtils();
    const { _isGuiApplication } = load();
    expect(_isGuiApplication('')).toBe(false);
    expect(_isGuiApplication(null)).toBe(false);
    expect(_isGuiApplication('ls')).toBe(false);
    expect(_isGuiApplication('git')).toBe(false);
    expect(_isGuiApplication('/usr/bin/grep')).toBe(false);
    expect(_isGuiApplication('xdg-open')).toBe(true);
  });

  test('_isGuiApplication: 解析到 /opt 路径判为 GUI；解析不到 → false', () => {
    mockPlatformUtils({
      searchExecutable: jest.fn((bin) => (bin === 'gimp' ? '/opt/gimp/bin/gimp' : null)),
    });
    const { _isGuiApplication } = load();
    expect(_isGuiApplication('gimp')).toBe(true);
    expect(_isGuiApplication('totally-unknown-bin')).toBe(false);
  });

  test('_isGuiApplication: darwin 的 open / win32 的 start 是 GUI 启动器', () => {
    mockPlatformUtils();
    const { _isGuiApplication } = load();
    setPlatform('darwin');
    expect(_isGuiApplication('open')).toBe(true);
    expect(_isGuiApplication('Open')).toBe(true);
    setPlatform('win32');
    expect(_isGuiApplication('start')).toBe(true);
    setPlatform('linux');
    // 同一条命令在别的平台不是 GUI 启动器
    expect(_isGuiApplication('start')).toBe(false);
    expect(_isGuiApplication('open')).toBe(false);
  });

  test('_isGuiApplication: linux 下存在同名 .desktop 文件 → true', () => {
    setPlatform('linux');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-gui-'));
    const appsDir = path.join(home, '.local', 'share', 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    fs.writeFileSync(path.join(appsDir, 'gimp.desktop'), 'Type=Application\nExec=gimp\n');
    jest.doMock('os', () => ({ ...jest.requireActual('os'), homedir: () => home }));
    mockPlatformUtils({ searchExecutable: jest.fn(() => null) });
    const { _isGuiApplication } = load();
    expect(_isGuiApplication('gimp')).toBe(true);
    expect(_isGuiApplication('krita')).toBe(false);
    jest.dontMock('os');
    fs.rmSync(home, { recursive: true, force: true });
  });

  test('_buildGuiAppCache: 各平台都返回 Set 且不抛', () => {
    const { _buildGuiAppCache } = require(SRC);
    setPlatform('linux');
    expect(_buildGuiAppCache()).toBeInstanceOf(Set);
    setPlatform('darwin');
    expect(_buildGuiAppCache()).toBeInstanceOf(Set);
    setPlatform('win32');
    expect(_buildGuiAppCache()).toBeInstanceOf(Set);
  });

  test('_commandExists: platformUtils.searchExecutable 命中与否', () => {
    mockPlatformUtils({
      searchExecutable: jest.fn((bin) => (bin === 'gio' ? '/usr/bin/gio' : null)),
    });
    const { _commandExists } = load();
    expect(_commandExists('gio')).toBe(true);
    expect(_commandExists('nope')).toBe(false);
    expect(_commandExists('')).toBe(false);
  });

  test('_hasGraphicalSession: 非 linux → true', () => {
    const { _hasGraphicalSession } = require(SRC);
    setPlatform('win32');
    expect(_hasGraphicalSession()).toBe(true);
    setPlatform('darwin');
    expect(_hasGraphicalSession()).toBe(true);
  });

  test('_hasGraphicalSession: linux 且无 DISPLAY / WAYLAND_DISPLAY → false', () => {
    mockPlatformUtils({ getDisplay: jest.fn(() => String(process.env.DISPLAY || '')) });
    const { _hasGraphicalSession } = load();
    setPlatform('linux');
    const savedDisplay = process.env.DISPLAY;
    const savedWayland = process.env.WAYLAND_DISPLAY;
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    expect(_hasGraphicalSession()).toBe(false);
    process.env.DISPLAY = ':0';
    expect(_hasGraphicalSession()).toBe(true);
    delete process.env.DISPLAY;
    process.env.WAYLAND_DISPLAY = 'wayland-0';
    expect(_hasGraphicalSession()).toBe(true);
    if (savedDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = savedDisplay;
    if (savedWayland === undefined) delete process.env.WAYLAND_DISPLAY;
    else process.env.WAYLAND_DISPLAY = savedWayland;
  });
});

describe('toolCallingAppLaunch — installed app index', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');

  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    if (original) Object.defineProperty(process, 'platform', original);
  });

  const APPS = [
    {
      bin: 'code',
      name: 'vscode',
      nameCn: 'VS Code',
      keywords: ['code editor'],
      searchText: 'vscode code editor',
    },
    {
      bin: 'notepad',
      name: 'notepad',
      nameCn: '记事本',
      keywords: ['text'],
      searchText: 'notepad text',
    },
    {
      bin: 'feishu',
      name: 'feishu',
      nameCn: '飞书',
      keywords: ['im'],
      searchText: 'feishu im',
    },
  ];

  test('_matchInstalledApp: exact bin > startsWith > includes > nameCn > keywords', () => {
    const { _matchInstalledApp, _primeInstalledAppsForTest } = require(SRC);
    _primeInstalledAppsForTest(APPS);
    expect(_matchInstalledApp('notepad').bin).toBe('notepad');
    expect(_matchInstalledApp('  Notepad  ').bin).toBe('notepad');
    expect(_matchInstalledApp('note').bin).toBe('notepad'); // startsWith
    expect(_matchInstalledApp('epad').bin).toBe('notepad'); // includes
    expect(_matchInstalledApp('记事本').bin).toBe('notepad'); // nameCn
    expect(_matchInstalledApp('code editor').bin).toBe('code'); // keywords/searchText
    expect(_matchInstalledApp('飞书').bin).toBe('feishu');
    expect(_matchInstalledApp('CODE').bin).toBe('code'); // 大小写折叠
    expect(_matchInstalledApp('definitely-not-installed')).toBe(null);
    _primeInstalledAppsForTest(null);
  });

  test('hasInstalledAppMatch: 命中 true / 未命中 false，异常不抛', () => {
    const { hasInstalledAppMatch, _primeInstalledAppsForTest } = require(SRC);
    _primeInstalledAppsForTest(APPS);
    expect(hasInstalledAppMatch('notepad')).toBe(true);
    expect(hasInstalledAppMatch('nope-xyz')).toBe(false);
    _primeInstalledAppsForTest(null);
    expect(typeof hasInstalledAppMatch('notepad')).toBe('boolean');
  });

  test('hasInstalledAppMatch: 索引里有坏记录（匹配抛错）→ false，绝不外抛', () => {
    const { hasInstalledAppMatch, _primeInstalledAppsForTest } = require(SRC);
    // null 记录会让 apps.find 回调里读 a.bin 抛 TypeError —— 闸门必须吞掉
    _primeInstalledAppsForTest([null]);
    expect(hasInstalledAppMatch('anything')).toBe(false);
    _primeInstalledAppsForTest(null);
  });

  test('_getInstalledApps: win32 扫描 Start Menu 快捷方式（APPDATA 指向临时目录）', () => {
    setPlatform('win32');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-applaunch-'));
    const progDir = path.join(tmp, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Feishu');
    fs.mkdirSync(progDir, { recursive: true });
    fs.writeFileSync(path.join(progDir, 'Feishu.lnk'), 'x');
    fs.writeFileSync(path.join(progDir, 'notes.txt'), 'x');

    const savedAppData = process.env.APPDATA;
    const savedProgramData = process.env.ProgramData;
    const savedGate = process.env.KHY_APP_PATHS_REGISTRY;
    process.env.APPDATA = tmp;
    process.env.ProgramData = path.join(tmp, 'no-such-programdata');
    process.env.KHY_APP_PATHS_REGISTRY = '0'; // 关掉 reg query 真实探测

    const { _getInstalledApps, _primeInstalledAppsForTest, _matchInstalledApp } = require(SRC);
    _primeInstalledAppsForTest(null); // 复位缓存强制重扫
    const apps = _getInstalledApps();
    expect(Array.isArray(apps)).toBe(true);
    const names = apps.map((a) => a.name);
    expect(names).toContain('Feishu');
    expect(names).not.toContain('notes');
    const feishu = apps.find((a) => a.name === 'Feishu');
    expect(feishu.bin).toBe('feishu');
    expect(feishu.file).toBe('Feishu.lnk');
    // 索引即查即用
    expect(_matchInstalledApp('Feishu').name).toBe('Feishu');

    if (savedAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = savedAppData;
    if (savedProgramData === undefined) delete process.env.ProgramData;
    else process.env.ProgramData = savedProgramData;
    if (savedGate === undefined) delete process.env.KHY_APP_PATHS_REGISTRY;
    else process.env.KHY_APP_PATHS_REGISTRY = savedGate;
    fs.rmSync(tmp, { recursive: true, force: true });
    _primeInstalledAppsForTest(null);
  });

  test('_getInstalledApps: win32 App Paths 注册表补齐 Start Menu 缺失的应用', () => {
    setPlatform('win32');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-apppaths-'));
    const progDir = path.join(
      tmp,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Feishu'
    );
    fs.mkdirSync(progDir, { recursive: true });
    fs.writeFileSync(path.join(progDir, 'Feishu.lnk'), 'x');

    const savedAppData = process.env.APPDATA;
    const savedProgramData = process.env.ProgramData;
    const savedGate = process.env.KHY_APP_PATHS_REGISTRY;
    process.env.APPDATA = tmp;
    process.env.ProgramData = path.join(tmp, 'no-such-programdata');
    delete process.env.KHY_APP_PATHS_REGISTRY; // 门控默认开

    jest.doMock('child_process', () => ({
      spawn: jest.fn(() => fakeChild('spawn')),
      execFileSync: jest.fn((cmd) => {
        expect(cmd).toBe('reg');
        return [
          'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\quark.exe',
          '    (Default)    REG_SZ    D:\\Apps\\Quark\\quark.exe',
          '',
          'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\feishu.exe',
          '    (默认)    REG_EXPAND_SZ    D:\\Apps\\Feishu\\feishu.exe',
          '',
          'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\empty.exe',
        ].join('\r\n');
      }),
      execSync: jest.fn(() => ''),
    }));

    const { _getInstalledApps, _primeInstalledAppsForTest } = load();
    _primeInstalledAppsForTest(null);
    const apps = _getInstalledApps();
    const byBin = new Map(apps.map((a) => [a.bin, a]));
    expect(byBin.has('feishu')).toBe(true); // Start Menu 先到，注册表不覆盖
    expect(byBin.get('feishu').exec).toBe(path.join(progDir, 'Feishu.lnk'));
    expect(byBin.has('quark')).toBe(true); // 注册表补齐
    expect(byBin.get('quark').exec).toBe('D:\\Apps\\Quark\\quark.exe');
    expect(byBin.get('quark').source).toBe('app-paths');
    expect(byBin.has('empty')).toBe(false); // 无 (Default) 值的键被跳过

    if (savedAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = savedAppData;
    if (savedProgramData === undefined) delete process.env.ProgramData;
    else process.env.ProgramData = savedProgramData;
    if (savedGate === undefined) delete process.env.KHY_APP_PATHS_REGISTRY;
    else process.env.KHY_APP_PATHS_REGISTRY = savedGate;
    fs.rmSync(tmp, { recursive: true, force: true });
    _primeInstalledAppsForTest(null);
  });

  test('_buildGuiAppCache: win32 扫 Start Menu .lnk（小写去扩展名）', () => {
    setPlatform('win32');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-guicache-'));
    const progDir = path.join(
      tmp,
      'AppData',
      'Roaming',
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Tools'
    );
    fs.mkdirSync(progDir, { recursive: true });
    fs.writeFileSync(path.join(progDir, 'Feishu.lnk'), 'x');
    // 注意：GUI 缓存走 os.homedir()（不是 APPDATA），与 _getInstalledApps 不同源。
    jest.doMock('os', () => ({ ...jest.requireActual('os'), homedir: () => tmp }));
    const { _buildGuiAppCache } = load();
    const cache = _buildGuiAppCache();
    expect(cache).toBeInstanceOf(Set);
    expect(cache.has('feishu')).toBe(true);
    jest.dontMock('os');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('_getInstalledApps: TTL 内命中注入缓存，不重复扫盘', () => {
    const { _getInstalledApps, _primeInstalledAppsForTest } = require(SRC);
    _primeInstalledAppsForTest(APPS);
    expect(_getInstalledApps()).toHaveLength(3);
    expect(_getInstalledApps()[0].bin).toBe('code');
    _primeInstalledAppsForTest(null);
  });

  test('_getInstalledApps: linux 无 .desktop 目录 → 空数组', () => {
    setPlatform('linux');
    const { _getInstalledApps, _primeInstalledAppsForTest } = require(SRC);
    _primeInstalledAppsForTest(null);
    expect(_getInstalledApps()).toEqual([]);
    _primeInstalledAppsForTest(null);
  });

  test('_buildGuiAppCache + _getInstalledApps: linux 解析 .desktop（Exec/env/字段码/Type=Service）', () => {
    setPlatform('linux');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-desktop-'));
    const appsDir = path.join(home, '.local', 'share', 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    fs.writeFileSync(
      path.join(appsDir, 'feishu.desktop'),
      [
        'Type=Application',
        'Name=Feishu',
        'Name[zh_CN]=飞书',
        'Exec=env GTK_IM_MODULE=ibus feishu %f',
        'Keywords=im;chat;lark',
        'Comment=Team collaboration',
        'Comment[zh_CN]=团队协作',
      ].join('\n')
    );
    fs.writeFileSync(path.join(appsDir, 'hidden.desktop'), 'Type=Service\nExec=/usr/bin/ghost\n');
    fs.writeFileSync(path.join(appsDir, 'broken.desktop'), 'Type=Application\nName=NoExec\n');

    jest.doMock('os', () => ({ ...jest.requireActual('os'), homedir: () => home }));
    const {
      _buildGuiAppCache,
      _getInstalledApps,
      _primeInstalledAppsForTest,
    } = load();

    const cache = _buildGuiAppCache();
    expect(cache.has('feishu')).toBe(true); // env 前缀与 %f 都被剥掉
    // 注意：GUI 缓存不看 Type=Service（与 _getInstalledApps 的过滤不对称），
    // 这里锁住实测行为，防止有人「顺手」给缓存加过滤而改变 _isGuiApplication 判定。
    expect(cache.has('ghost')).toBe(true);

    _primeInstalledAppsForTest(null);
    const apps = _getInstalledApps();
    expect(apps).toHaveLength(1);
    const app = apps[0];
    expect(app.bin).toBe('feishu');
    expect(app.name).toBe('Feishu');
    expect(app.nameCn).toBe('飞书');
    expect(app.exec).toBe('feishu');
    expect(app.keywords).toEqual(['im', 'chat', 'lark']);
    expect(app.desktopId).toBe('feishu');
    expect(app.desktopPath).toBe(path.join(appsDir, 'feishu.desktop'));
    expect(app.searchText).toContain('团队协作');
    expect(app.searchText).toContain('飞书');
    expect(apps.some((a) => a.name === 'NoExec')).toBe(false);

    fs.rmSync(home, { recursive: true, force: true });
    _primeInstalledAppsForTest(null);
  });

  test('_getInstalledApps: 缓存超过 TTL(60s) → 重新扫盘', () => {
    jest.dontMock('os'); // 上一个用例注入的 homedir 不复位
    setPlatform('linux');
    const { _getInstalledApps, _primeInstalledAppsForTest } = require(SRC);
    _primeInstalledAppsForTest([{ bin: 'stale', name: 'stale', keywords: [], searchText: 'stale' }]);
    expect(_getInstalledApps()).toHaveLength(1);
    const realNow = Date.now;
    const spy = jest.spyOn(Date, 'now').mockReturnValue(realNow() + 61 * 1000);
    try {
      // 过期后重扫：linux 上无 .desktop → 空
      expect(_getInstalledApps()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    _primeInstalledAppsForTest(null);
  });
});

describe('toolCallingAppLaunch — open-default target resolution', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  let tmp;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-opendefault-'));
    fs.writeFileSync(path.join(tmp, 'page.html'), '<html></html>');
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  afterEach(() => {
    jest.resetModules();
    if (original) Object.defineProperty(process, 'platform', original);
  });

  test('URL scheme 原样委派；可执行后缀留在 app-launch 路径', () => {
    const { _resolveOpenDefaultTarget } = require(SRC);
    expect(_resolveOpenDefaultTarget('https://example.com/a?b=c')).toBe('https://example.com/a?b=c');
    expect(_resolveOpenDefaultTarget('HTTP://EXAMPLE.COM')).toBe('HTTP://EXAMPLE.COM');
    expect(_resolveOpenDefaultTarget('file:///C:/x/y.html')).toBe('file:///C:/x/y.html');
    expect(_resolveOpenDefaultTarget('C:\\Program Files\\X\\X.exe')).toBe(null);
    expect(_resolveOpenDefaultTarget('setup.msi')).toBe(null);
    expect(_resolveOpenDefaultTarget('app.lnk')).toBe(null);
  });

  test('已存在文件 → 绝对路径；不存在的名字 → null（交给应用匹配）', () => {
    const { _resolveOpenDefaultTarget } = require(SRC);
    expect(_resolveOpenDefaultTarget(path.join(tmp, 'page.html'))).toBe(path.join(tmp, 'page.html'));
    expect(_resolveOpenDefaultTarget('firefox')).toBe(null);
    expect(_resolveOpenDefaultTarget('')).toBe(null);
    expect(_resolveOpenDefaultTarget(null)).toBe(null);
  });

  test('相对路径以 cwd 为基解析', () => {
    const { _resolveOpenDefaultTarget } = require(SRC);
    expect(_resolveOpenDefaultTarget('page.html', tmp)).toBe(path.join(tmp, 'page.html'));
    expect(_resolveOpenDefaultTarget('missing.html', tmp)).toBe(null);
  });
});

describe('toolCallingAppLaunch — spawn / launch paths (child_process mocked)', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');

  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    if (original) Object.defineProperty(process, 'platform', original);
  });

  test('_launchLinuxDesktopEntry: 非 linux → unsupported-platform', async () => {
    setPlatform('win32');
    const { _launchLinuxDesktopEntry } = require(SRC);
    await expect(_launchLinuxDesktopEntry({ desktopId: 'feishu' })).resolves.toEqual({
      launched: false,
      reason: 'unsupported-platform',
    });
  });

  test('_launchLinuxDesktopEntry: 无可用 launcher → launcher-not-found', async () => {
    setPlatform('linux');
    mockPlatformUtils({ searchExecutable: jest.fn(() => null) });
    mockChildProcess();
    const { _launchLinuxDesktopEntry } = load();
    await expect(
      _launchLinuxDesktopEntry({ desktopId: 'feishu', desktopPath: '/x/feishu.desktop' })
    ).resolves.toEqual({ launched: false, reason: 'launcher-not-found' });
  });

  test('_launchLinuxDesktopEntry: gtk-launch 可用 → detached 启动成功', async () => {
    setPlatform('linux');
    mockPlatformUtils({
      searchExecutable: jest.fn((bin) => (bin === 'gtk-launch' ? '/usr/bin/gtk-launch' : null)),
    });
    const spawn = jest.fn(() => fakeChild('spawn'));
    mockChildProcess({ spawn });
    const { _launchLinuxDesktopEntry } = load();
    const res = await _launchLinuxDesktopEntry({ desktopId: 'feishu', desktopPath: '/x/feishu.desktop' });
    expect(res.launched).toBe(true);
    expect(res.mode).toBe('desktop-entry');
    expect(res.command).toBe('gtk-launch');
    expect(res.args).toEqual(['feishu']);
    expect(res.hint).toBe('gtk-launch feishu');
    expect(spawn).toHaveBeenCalledWith(
      'gtk-launch',
      ['feishu'],
      expect.objectContaining({ detached: true, env: expect.any(Object) })
    );
  });

  test('_launchLinuxDesktopEntry: 全部 launcher 失败 → all-launchers-failed', async () => {
    setPlatform('linux');
    mockPlatformUtils({
      searchExecutable: jest.fn((bin) => (bin === 'gio' ? '/usr/bin/gio' : null)),
    });
    const spawn = jest.fn(() => fakeChild('error'));
    mockChildProcess({ spawn });
    const { _launchLinuxDesktopEntry } = load();
    const res = await _launchLinuxDesktopEntry({ desktopPath: '/x/feishu.desktop' });
    expect(res.launched).toBe(false);
    expect(res.reason).toBe('all-launchers-failed');
    expect(res.error).toBeInstanceOf(Error);
  });

  test('_spawnDetached: 非 win32 走 detached + stdio ignore，成功 resolve child', async () => {
    setPlatform('linux');
    mockPlatformUtils();
    const spawn = jest.fn(() => fakeChild('spawn'));
    mockChildProcess({ spawn });
    const { _spawnDetached } = load();
    const child = await _spawnDetached('feishu', ['--flag'], { env: { A: '1' } });
    expect(child).toBeTruthy();
    expect(spawn).toHaveBeenCalledWith(
      'feishu',
      ['--flag'],
      expect.objectContaining({ detached: true, stdio: 'ignore' })
    );
    expect(child.unref).toHaveBeenCalled();
  });

  test('_spawnDetached: spawn 抛错 → reject', async () => {
    setPlatform('linux');
    mockPlatformUtils();
    mockChildProcess({ spawn: jest.fn(() => { throw new Error('ENOENT'); }) });
    const { _spawnDetached } = load();
    await expect(_spawnDetached('nope', [])).rejects.toThrow('ENOENT');
  });

  test('_spawnDetached: child error 事件 → reject', async () => {
    setPlatform('linux');
    mockPlatformUtils();
    mockChildProcess({ spawn: jest.fn(() => fakeChild('error')) });
    const { _spawnDetached } = load();
    await expect(_spawnDetached('nope', [])).rejects.toThrow('spawn failed');
  });

  test('_spawnDetached: win32 .lnk 走 explorer.exe；.msi 走 cmd start', async () => {
    setPlatform('win32');
    process.env.COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
    mockPlatformUtils();
    const spawn = jest.fn(() => fakeChild('spawn'));
    mockChildProcess({ spawn });
    const { _spawnDetached } = load();
    await _spawnDetached('C:\\x\\Feishu.lnk', ['arg']);
    expect(spawn).toHaveBeenCalledWith(
      'explorer.exe',
      ['C:\\x\\Feishu.lnk', 'arg'],
      expect.objectContaining({ windowsHide: true, detached: true })
    );
    spawn.mockClear();
    await _spawnDetached('C:\\x\\setup.msi', []);
    expect(spawn).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', 'start', '', 'C:\\x\\setup.msi'],
      expect.objectContaining({ windowsHide: true })
    );
    spawn.mockClear();
    await _spawnDetached('explorer', ['C:\\']);
    expect(spawn).toHaveBeenCalledWith('explorer.exe', ['C:\\'], expect.anything());
    delete process.env.COMSPEC;
  });

  test('_trySpawnInTerminal: linux 加 stdio ignore；spawn 事件 → resolve child 并 unref', async () => {
    setPlatform('linux');
    const spawn = jest.fn(() => fakeChild('spawn'));
    const { _trySpawnInTerminal } = require(SRC);
    const child = await _trySpawnInTerminal(spawn, { command: 'wt', args: ['-w', '0'] }, {}, { X: '1' });
    expect(child).toBeTruthy();
    expect(child.unref).toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledWith(
      'wt',
      ['-w', '0'],
      expect.objectContaining({ detached: true, stdio: 'ignore' })
    );
  });

  test('_trySpawnInTerminal: win32 默认不带 stdio；error → null', async () => {
    setPlatform('win32');
    const spawn = jest.fn(() => fakeChild('spawn'));
    const { _trySpawnInTerminal } = require(SRC);
    await _trySpawnInTerminal(spawn, { command: 'wt', args: [] }, {}, {});
    const opts = spawn.mock.calls[0][2];
    expect(opts.detached).toBe(true);
    expect('stdio' in opts).toBe(false);

    const badSpawn = jest.fn(() => fakeChild('error'));
    await expect(_trySpawnInTerminal(badSpawn, { command: 'x', args: [] }, {}, {})).resolves.toBe(null);
  });

  test('_trySpawnInTerminal: win32 且 built.windowsHide → 传 windowsHide，不带 stdio', async () => {
    setPlatform('win32');
    const spawn = jest.fn(() => fakeChild('spawn'));
    const { _trySpawnInTerminal } = require(SRC);
    await _trySpawnInTerminal(spawn, { command: 'cmd', args: ['/c'], windowsHide: true }, {}, {});
    const opts = spawn.mock.calls[0][2];
    expect(opts.windowsHide).toBe(true);
    expect('stdio' in opts).toBe(false);
  });

  test('_trySpawnInTerminal: 传 options.cwd 时透传给 spawn', async () => {
    setPlatform('linux');
    const spawn = jest.fn(() => fakeChild('spawn'));
    const { _trySpawnInTerminal } = require(SRC);
    await _trySpawnInTerminal(spawn, { command: 'wt', args: [] }, { cwd: '/work/dir' }, {});
    expect(spawn.mock.calls[0][2].cwd).toBe('/work/dir');
  });

  test('_trySpawnInTerminal: spawn 同步抛错 → null', async () => {
    const spawn = jest.fn(() => {
      throw new Error('boom');
    });
    const { _trySpawnInTerminal } = require(SRC);
    await expect(_trySpawnInTerminal(spawn, { command: 'x', args: [] }, {}, {})).resolves.toBe(null);
  });

  test('_spawnDetached: 交互式 TUI 代理走新终端 argv（terminalLaunchCommand）', async () => {
    setPlatform('linux');
    mockPlatformUtils();
    jest.doMock('../../../src/services/terminalLaunchCommand', () => ({
      isEnabled: jest.fn(() => true),
      isInteractiveTerminalApp: jest.fn(() => true),
      buildTerminalLaunchArgv: jest.fn(() => ({
        command: 'x-terminal-emulator',
        args: ['-e', 'opencode'],
        windowsHide: false,
      })),
    }));
    const spawn = jest.fn(() => fakeChild('spawn'));
    mockChildProcess({ spawn });
    const { _spawnDetached } = load();
    await _spawnDetached('opencode', ['--model', 'x'], {});
    expect(spawn).toHaveBeenCalledWith(
      'x-terminal-emulator',
      ['-e', 'opencode'],
      expect.objectContaining({ detached: true })
    );
  });

  test('_spawnDetached: 终端启动失败 → 回落历史 detached 启动', async () => {
    setPlatform('linux');
    mockPlatformUtils();
    jest.doMock('../../../src/services/terminalLaunchCommand', () => ({
      isEnabled: jest.fn(() => true),
      isInteractiveTerminalApp: jest.fn(() => true),
      buildTerminalLaunchArgv: jest.fn(() => ({
        command: 'x-terminal-emulator',
        args: ['-e', 'opencode'],
      })),
    }));
    const spawn = jest.fn(() => fakeChild('error'));
    mockChildProcess({ spawn });
    const { _spawnDetached } = load();
    await expect(_spawnDetached('opencode', [])).rejects.toThrow('spawn failed');
    expect(spawn).toHaveBeenCalledTimes(2); // 终端一次 + 回落一次
    expect(spawn.mock.calls[1][0]).toBe('opencode');
  });

  test('_spawnDetached: win32 普通 exe 直接 spawn（无特判分支）', async () => {
    setPlatform('win32');
    jest.dontMock('../../../src/services/terminalLaunchCommand');
    mockPlatformUtils();
    const spawn = jest.fn(() => fakeChild('spawn'));
    mockChildProcess({ spawn });
    const { _spawnDetached } = load();
    await _spawnDetached('C:\\Apps\\feishu.exe', ['--flag']);
    expect(spawn).toHaveBeenCalledWith(
      'C:\\Apps\\feishu.exe',
      ['--flag'],
      expect.objectContaining({ detached: true, stdio: 'ignore', windowsHide: true })
    );
  });

  test('_launchLinuxDesktopEntry: 仅 xdg-open 可用时走 xdg-open', async () => {
    setPlatform('linux');
    mockPlatformUtils({
      searchExecutable: jest.fn((bin) => (bin === 'xdg-open' ? '/usr/bin/xdg-open' : null)),
    });
    const spawn = jest.fn(() => fakeChild('spawn'));
    mockChildProcess({ spawn });
    const { _launchLinuxDesktopEntry } = load();
    const res = await _launchLinuxDesktopEntry({ desktopPath: '/x/feishu.desktop' });
    expect(res.command).toBe('xdg-open');
    expect(res.args).toEqual(['/x/feishu.desktop']);
    expect(res.hint).toBe('xdg-open /x/feishu.desktop');
  });
});

describe('toolCallingAppLaunch — windows verification', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');

  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    if (original) Object.defineProperty(process, 'platform', original);
  });

  test('_getWindowsProcessPids: 空 imageName → 空 Set；CSV 解析出 pid', () => {
    const execFileSync = jest.fn(() =>
      [
        'INFO: no tasks are running',
        '"feishu.exe","4242","Console","1","100,000 K"',
        '"orphan-row-without-pid"',
        '"junk line without quotes"',
        '"feishu.exe","not-a-number","Console","1","1 K"',
        '"feishu.exe","0","Console","1","1 K"',
      ].join('\r\n')
    );
    mockChildProcess({ execFileSync });
    const { _getWindowsProcessPids } = load();
    expect(_getWindowsProcessPids('')).toEqual(new Set());
    const pids = _getWindowsProcessPids('feishu.exe');
    expect(pids).toBeInstanceOf(Set);
    expect([...pids]).toEqual([4242]);
    expect(execFileSync).toHaveBeenCalledWith(
      'tasklist',
      ['/FI', 'IMAGENAME eq feishu.exe', '/FO', 'CSV', '/NH'],
      expect.objectContaining({ encoding: 'utf8', timeout: 2000 })
    );
  });

  test('_getWindowsProcessPids: tasklist 抛错 → 空 Set（绝不抛）', () => {
    mockChildProcess({
      execFileSync: jest.fn(() => {
        throw new Error('tasklist missing');
      }),
    });
    const { _getWindowsProcessPids } = load();
    expect(_getWindowsProcessPids('feishu.exe')).toEqual(new Set());
  });

  test('_verifyWindowsLaunch: 出现新 pid → verified(process-diff)', async () => {
    mockChildProcess({
      execFileSync: jest.fn(() => '"feishu.exe","5150","Console","1","10 K"\r\n'),
    });
    const { _verifyWindowsLaunch } = load();
    const res = await _verifyWindowsLaunch('feishu', new Set([1000]), 1000, { imageName: 'feishu.exe' });
    expect(res.verified).toBe(true);
    expect(res.mode).toBe('process-diff');
    expect(res.imageName).toBe('feishu.exe');
    expect(res.pid).toBe(5150);
  });

  test('_verifyWindowsLaunch: 无新进程 → no-new-process-detected', async () => {
    mockChildProcess({
      execFileSync: jest.fn(() => '"feishu.exe","1000","Console","1","10 K"\r\n'),
    });
    const { _verifyWindowsLaunch } = load();
    const res = await _verifyWindowsLaunch('feishu', new Set([1000]), 0, { imageName: 'feishu.exe' });
    expect(res).toEqual({
      verified: false,
      mode: 'process-diff',
      imageName: 'feishu.exe',
      reason: 'no-new-process-detected',
    });
  });

  test('_verifyWindowsLaunch: 认不出目标进程 → unverifiable', async () => {
    mockChildProcess();
    const { _verifyWindowsLaunch } = load();
    await expect(_verifyWindowsLaunch('', new Set(), 0, {})).resolves.toEqual({
      verified: false,
      mode: 'unverifiable',
      reason: 'process-name-unknown',
    });
  });

  test('_inferWindowsImageName: exe/普通名/引号/非可识别后缀', () => {
    setPlatform('win32');
    const { _inferWindowsImageName } = require(SRC);
    expect(_inferWindowsImageName('')).toBe('');
    expect(_inferWindowsImageName(null)).toBe('');
    expect(_inferWindowsImageName('C:\\Apps\\Feishu\\feishu.exe')).toBe('feishu.exe');
    expect(_inferWindowsImageName('"C:\\Apps\\Feishu\\feishu.exe"')).toBe('feishu.exe');
    expect(_inferWindowsImageName('notepad')).toBe('notepad.exe');
    expect(_inferWindowsImageName('explorer')).toBe('');
    expect(_inferWindowsImageName('C:\\explorer.exe')).toBe('');
    expect(_inferWindowsImageName('run.bat')).toBe('');
    expect(_inferWindowsImageName('script.ps1')).toBe('');
    expect(_inferWindowsImageName('a b')).toBe('');
  });

  test('_inferWindowsImageName: .lnk 经 shortcut 目标解析出镜像名', () => {
    setPlatform('win32');
    mockPlatformUtils({
      searchExecutable: jest.fn((bin) => (bin === 'pwsh' ? 'C:\\pwsh.exe' : null)),
    });
    mockChildProcess({ execFileSync: jest.fn(() => 'C:\\Apps\\Feishu\\feishu.exe') });
    const { _inferWindowsImageName } = load();
    expect(_inferWindowsImageName('C:\\Users\\a\\Desktop\\Feishu.lnk')).toBe('feishu.exe');
  });

  test('_resolveWindowsShortcutTarget: 非 win32 → ""；非 .lnk → ""', () => {
    setPlatform('linux');
    const { _resolveWindowsShortcutTarget } = require(SRC);
    expect(_resolveWindowsShortcutTarget('C:\\x\\Feishu.lnk')).toBe('');
    setPlatform('win32');
    expect(_resolveWindowsShortcutTarget('C:\\x\\Feishu.txt')).toBe('');
    expect(_resolveWindowsShortcutTarget('')).toBe('');
  });

  test('_resolveWindowsShortcutTarget: powershell 命中 → trim 后的 TargetPath', () => {
    setPlatform('win32');
    mockPlatformUtils({
      searchExecutable: jest.fn((bin) => (bin === 'pwsh' ? 'C:\\pwsh.exe' : null)),
    });
    const execFileSync = jest.fn(() => '  "C:\\Apps\\Feishu\\feishu.exe"  \r\n');
    mockChildProcess({ execFileSync });
    const { _resolveWindowsShortcutTarget } = load();
    expect(_resolveWindowsShortcutTarget('C:\\Users\\a\\Desktop\\Feishu.lnk')).toBe(
      'C:\\Apps\\Feishu\\feishu.exe'
    );
    expect(execFileSync).toHaveBeenCalledWith(
      'pwsh',
      ['-NoProfile', '-NonInteractive', '-Command', expect.stringContaining('Feishu.lnk')],
      expect.objectContaining({ encoding: 'utf8', timeout: 4000 })
    );
  });

  test('_resolveWindowsShortcutTarget: 无 powershell / 执行失败 → ""', () => {
    setPlatform('win32');
    mockPlatformUtils({ searchExecutable: jest.fn(() => null) });
    mockChildProcess();
    const mod = load();
    expect(mod._resolveWindowsShortcutTarget('C:\\x\\Feishu.lnk')).toBe('');

    jest.resetModules();
    mockPlatformUtils({
      searchExecutable: jest.fn((bin) => (bin === 'powershell' ? 'C:\\powershell.exe' : null)),
    });
    mockChildProcess({
      execFileSync: jest.fn(() => {
        throw new Error('WScript.Shell unavailable');
      }),
    });
    expect(load()._resolveWindowsShortcutTarget('C:\\x\\Feishu.lnk')).toBe('');
  });
});
