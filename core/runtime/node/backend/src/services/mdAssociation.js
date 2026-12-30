'use strict';

/**
 * mdAssociation — .md 文件关联的单一控制面：权威状态探测 + 注册 / 注销。
 *
 * 与 mdEditorRegister.js 的分工：那个管「首次运行自动注册」（detached fire-and-forget、
 * sentinel、重试预算），本文件管「人主动查看与切换」——同步返回成败，供 CLI、HTTP、
 * Electron 三个消费面共用。混在一起就会重演 ensureMdRegistered 的 detached spawn：
 * API 调用方拿不到结果，失败还没痕迹。
 *
 * 键名真源在此：PROGID / EXTS 与 register-windows.ps1 的 $progId / $exts 对应，
 * mdEditorRegister 的权威探测也从这里取（曾各写一份，漂移成拿 KhyOS.Markdown 探测空气）。
 * 三方一致性由 mdSuggestedAppsPlan.test.js 的契约断言钉死。
 *
 * 状态探测只读注册表，不写任何东西；注册/注销只 spawn 拓展自带的平台脚本
 * （[DESIGN-TOOL-002]：核不硬编码拓展路径，经 markdownWorkbench.resolveDir 发现）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const PROGID = 'KhyosMarkdown.exe';
const EXTS = ['.md', '.markdown', '.mdown', '.mkd'];

const SCRIPT_NAMES = {
  win32: { register: 'register-windows.ps1', unregister: 'unregister-windows.ps1' },
  linux: { register: 'register-linux.sh', unregister: 'unregister-linux.sh' },
};

// reg query 是本地短探测，超时只防挂死。
const REG_QUERY_TIMEOUT = 4000;
// 注册脚本会打印 [n/5] 进度，故用空闲超时：有输出就续期，彻底静默才判卡死。
// 不用墙上时钟——脚本慢但不卡时不能杀（RUNTIME-003）。
const IDLE_LIMIT = 15000;

function _gate(env) {
  try {
    return require('./flagRegistry').isFlagEnabled('KHY_MD_EDITOR', env || process.env);
  } catch (_) {
    return true; // 注册表不可用 → 保持 default-on 语义
  }
}

function _toolsDir() {
  try {
    return require('./domain/extensions/extensions/markdownWorkbench').resolveDir();
  } catch (_) {
    return null; // 模块被裁剪 → 与「没装这个拓展」同一路径
  }
}

/** 读一个注册表键的默认值（reg query <key> /ve）；失败/不存在 → null。 */
function _regDefaultValue(key, deps) {
  const d = deps || {};
  try {
    const spawnSync = d.spawnSync || require('child_process').spawnSync;
    const r = spawnSync('reg', ['query', key, '/ve'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: REG_QUERY_TIMEOUT,
    });
    if (!r || r.status !== 0 || typeof r.stdout !== 'string') return null;
    // 输出形如 "    (默认)    REG_SZ    KhyosMarkdown.exe"；值名随系统语言本地化，
    // 故匹配第一个 REG_SZ 行而不是 "(默认)" 字面量。
    const m = r.stdout.match(/REG_SZ\s+(\S+)/);
    return m ? m[1] : null;
  } catch (_) {
    return null;
  }
}

function _progIdPresent(deps) {
  return _regDefaultValue(`HKCU\\Software\\Classes\\${PROGID}`, deps) !== null;
}

function _extPointsAtProgId(ext, deps) {
  return _regDefaultValue(`HKCU\\Software\\Classes\\${ext}`, deps) === PROGID;
}

function _linuxRegistered(deps) {
  const d = deps || {};
  const env = d.env || process.env;
  const existsSync = d.existsSync || fs.existsSync;
  const base =
    String(env.XDG_DATA_HOME || '').trim() || path.join(os.homedir(), '.local', 'share');
  return !!existsSync(path.join(base, 'applications', 'khyosMarkdown.desktop'));
}

/**
 * 复刻 KhyosMarkdown.exe 找 node 的三个候选（fnm 别名 / Program Files / PATH）——
 * 「注册成功但双击没反应」在这个便携机上真实发生过，根因就是三者皆无。
 * 探测从当前进程环境看：新会话里它与用户环境一致；后端进程若被人为注入过 PATH，
 * 读数会偏乐观，这一点在字段注释里说明，不伪装成机器真理。
 */
function _nodeReady(deps) {
  const d = deps || {};
  const env = d.env || process.env;
  const existsSync = d.existsSync || fs.existsSync;
  const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const candidates = [
    path.join(appData, 'fnm', 'aliases', 'default', 'node.exe'),
  ];
  // env.ProgramFiles 未设时不能拼出绝对路径（拼出相对路径会让 existsSync 按 cwd 解析，
  // 可能假阳性），宁少一个候选不漏报。
  if (env.ProgramFiles) {
    candidates.push(path.join(env.ProgramFiles, 'nodejs', 'node.exe'));
  }
  for (const c of candidates) {
    if (existsSync(c)) return true;
  }
  try {
    const spawnSync = d.spawnSync || require('child_process').spawnSync;
    const r = spawnSync('where', ['node'], { stdio: 'ignore', windowsHide: true });
    return !!(r && r.status === 0);
  } catch (_) {
    return false;
  }
}

/**
 * 权威状态。只读，绝不抛；探测不到的部分给 reason，让三端 UI 有话可说。
 * @returns {{platform:string, supported:boolean, progId:string, exts:string[],
 *   gate:boolean, registered?:boolean, defaultFor?:Object, nodeReady?:boolean,
 *   toolsDir?:string|null, reason?:string}}
 */
function getStatus(deps) {
  const d = deps || {};
  const platform = d.platform || process.platform;
  const st = {
    platform,
    supported: platform === 'win32' || platform === 'linux',
    progId: PROGID,
    exts: EXTS.slice(),
    gate: _gate(d.env),
  };
  if (!st.supported) {
    st.reason = `平台 ${platform} 暂无注册脚本（现覆盖 win32 / linux）`;
    return st;
  }
  if (!st.gate) {
    st.reason = 'Markdown 工作台已禁用（KHY_MD_EDITOR=0）';
    return st;
  }
  const toolsDir = d.toolsDir !== undefined ? d.toolsDir : _toolsDir();
  st.toolsDir = toolsDir || null;
  if (!toolsDir) {
    st.reason = '未找到 khy-markdown 拓展';
    return st;
  }
  if (platform === 'win32') {
    st.registered = _progIdPresent(d);
    st.defaultFor = {};
    for (const ext of EXTS) {
      st.defaultFor[ext] = _extPointsAtProgId(ext, d);
    }
    st.nodeReady = _nodeReady(d);
  } else {
    st.registered = _linuxRegistered(d);
  }
  return st;
}

/**
 * 跑平台注册脚本，带输出与空闲超时。
 * @returns {Promise<{ok:boolean, exitCode:number|null, reason:string|null, output:string}>}
 */
function runScript(action, deps) {
  const d = deps || {};
  const platform = d.platform || process.platform;
  const names = SCRIPT_NAMES[platform];
  if (!names) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      reason: 'unsupported-platform',
      output: `平台 ${platform} 暂无注册脚本（现覆盖 win32 / linux）`,
    });
  }
  const toolsDir = d.toolsDir !== undefined ? d.toolsDir : _toolsDir();
  if (!toolsDir) {
    return Promise.resolve({ ok: false, exitCode: null, reason: 'tools-missing', output: '未找到 khy-markdown 拓展' });
  }
  const script = path.join(toolsDir, names[action]);
  const existsSync = d.existsSync || fs.existsSync;
  if (!existsSync(script)) {
    return Promise.resolve({ ok: false, exitCode: null, reason: 'script-missing', output: `注册脚本缺失：${script}` });
  }

  const cmd = platform === 'win32' ? 'powershell' : 'bash';
  const args = platform === 'win32'
    ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]
    : [script];

  return new Promise((resolve) => {
    let settled = false;
    let lastActivity = Date.now();
    let idleTimer = null;
    let output = '';
    let child = null;

    const touch = () => {
      lastActivity = Date.now();
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(onIdle, IDLE_LIMIT);
    };
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      resolve(result);
    };
    const onIdle = () => {
      try {
        if (child) child.kill();
      } catch (_) {
        /* 已退出 */
      }
      done({
        ok: false,
        exitCode: null,
        reason: 'idle-timeout',
        output: `${output}\n[脚本 ${IDLE_LIMIT / 1000}s 无输出，已中断]`,
      });
    };

    try {
      const spawn = d.spawn || require('child_process').spawn;
      child = spawn(cmd, args, {
        cwd: toolsDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      done({ ok: false, exitCode: null, reason: 'spawn-failed', output: `启动 ${cmd} 失败：${e.message}` });
      return;
    }

    touch();
    if (child.stdout) child.stdout.on('data', (c) => { output += String(c); touch(); });
    if (child.stderr) child.stderr.on('data', (c) => { output += String(c); touch(); });
    child.on('error', (e) => {
      done({ ok: false, exitCode: null, reason: 'spawn-failed', output: `启动 ${cmd} 失败：${e.message}` });
    });
    child.on('close', (code) => {
      done({
        ok: code === 0,
        exitCode: typeof code === 'number' ? code : null,
        reason: code === 0 ? null : 'nonzero-exit',
        output,
      });
    });
  });
}

function register(deps) {
  return runScript('register', deps);
}

function unregister(deps) {
  return runScript('unregister', deps);
}

// 失败 → 用户能动手的消息（规则 2.2：问题 + 识别码 + 修复）。路由 / CLI / 桌面端
// 三个消费面共用这一份——各写一份就是三套措辞，迟早漂移。
const FIX_HINTS = {
  'tools-missing': '可设置 KHY_MD_TOOLS_DIR 指向 khy-markdown 拓展目录后重试',
  'script-missing': '请确认拓展目录完整（register/unregister 脚本应在位）',
  'unsupported-platform': '自动注册现仅覆盖 Windows / Linux',
  'idle-timeout': '可重试；或直接运行拓展目录下的 register-windows.ps1 查看完整过程',
  'spawn-failed': '请确认 powershell（Windows）/ bash（Linux）可执行',
  'nonzero-exit': '可在终端运行 khy md register 查看完整过程',
};

function describeFailure(action, out) {
  const verb = action === 'register' ? '注册' : '注销';
  const o = out || {};
  const tail = String(o.output || '').trim().split('\n').slice(-3).join(' | ').slice(0, 300);
  const head =
    o.reason === 'nonzero-exit'
      ? `${verb}失败（退出码 ${o.exitCode}）`
      : `${verb}失败（${o.reason || 'unknown'}）`;
  const hint = FIX_HINTS[o.reason];
  return `${head}${tail ? `：${tail}` : ''}${hint ? `。建议：${hint}` : ''}`;
}

module.exports = {
  PROGID,
  EXTS,
  getStatus,
  register,
  unregister,
  describeFailure,
};
