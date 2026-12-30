'use strict';

/**
 * clipboardAsyncIo.js — asynchronous system clipboard read/write.
 *
 * Every call spawns the platform clipboard helper asynchronously so a poll
 * never blocks the event loop that also serves WSS frames. Calls are queued
 * serially: a poll read cannot overlap a write triggered by an inbound phone
 * update on the same clipboard.
 *
 * Windows uses PowerShell -Sta with an encoded script because the console
 * code page mangles Chinese and clip.exe writes ANSI; Set-Clipboard/GetText
 * round-trip UTF-8 text and exact line endings. Other platforms use native
 * pbpaste/pbcopy, wl-clipboard, xclip, or xsel. Normalization (CRLF -> LF,
 * one trailing LF removed) happens one layer up in the sync service.
 */

const { spawn } = require('child_process');
const { POWERSHELL_BINS } = require('../../../tools/platformUtils');

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

const WIN_READ_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms;',
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;',
  'if ([System.Windows.Forms.Clipboard]::ContainsText()) {',
  '[Console]::Out.Write([System.Windows.Forms.Clipboard]::GetText())',
  '} else {',
  '$d=[System.Windows.Forms.Clipboard]::GetDataObject();',
  'if ($d -and $d.GetFormats().Count -gt 0) { exit 2 } else { exit 0 }',
  '}',
].join(' ');

const WIN_WRITE_SCRIPT = [
  '[Console]::InputEncoding=[System.Text.Encoding]::UTF8;',
  '$t=[System.IO.StreamReader]::new([Console]::OpenStandardInput(),[System.Text.Encoding]::UTF8).ReadToEnd();',
  'if ($t.Length -eq 0) { Set-Clipboard -Value $null } else { Set-Clipboard -Value $t }',
].join(' ');

function _encodedCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

const WIN_READ_ARGS = Object.freeze(['-NoProfile', '-NonInteractive', '-Sta', '-EncodedCommand', _encodedCommand(WIN_READ_SCRIPT)]);
const WIN_WRITE_ARGS = Object.freeze(['-NoProfile', '-NonInteractive', '-Sta', '-EncodedCommand', _encodedCommand(WIN_WRITE_SCRIPT)]);

const LINUX_READ = Object.freeze([
  { bin: 'wl-paste', args: [] },
  { bin: 'xclip', args: ['-selection', 'clipboard', '-o'] },
  { bin: 'xsel', args: ['--clipboard', '--output'] },
]);

const LINUX_WRITE = Object.freeze([
  { bin: 'wl-copy', args: [] },
  { bin: 'xclip', args: ['-selection', 'clipboard', '-i'] },
  { bin: 'xsel', args: ['--clipboard', '--input'] },
]);

function _timeoutResult(action, target, timeoutMs) {
  return {
    ok: false,
    code: 'CLIPBOARD_IO_TIMEOUT',
    message: `${action}${target}超时（${timeoutMs}ms）：请检查桌面会话与系统剪贴板服务后重试`,
  };
}

function _processFailureResult(action, target, err) {
  const reason = String((err && err.message) || err || 'unknown');
  const missing = err && err.code === 'ENOENT';
  return {
    ok: false,
    code: missing ? 'CLIPBOARD_IO_UNAVAILABLE' : 'CLIPBOARD_IO_ERROR',
    message: missing
      ? `${action}${target}失败：找不到剪贴板命令（${reason}），请安装 PowerShell 或系统剪贴板工具后重试`
      : `${action}${target}失败（${reason}）：请检查桌面会话与系统剪贴板服务后重试`,
  };
}

/**
 * Spawn one helper and collect output. Resolves (never rejects):
 *   { ok:true, exitCode, stdout, stderr }
 *   { ok:false, code, message } for timeout / spawn failure / oversized output
 */
function _runProcess(spawnImpl, bin, args, options = {}) {
  const action = options.action || '访问';
  const target = options.target || '系统剪贴板';
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let timedOut = false;
    let outputBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        try { clearTimeout(timer); } catch { /* noop */ }
        timer = null;
      }
      resolve(result);
    };

    let child;
    try {
      child = spawnImpl(bin, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      finish(_processFailureResult(action, target, err));
      return;
    }
    if (!child || typeof child.on !== 'function') {
      finish(_processFailureResult(action, target, new Error('spawn returned no child process')));
      return;
    }

    // Short-lived clipboard I/O bound: an unresponsive PowerShell is killed and
    // reported, never left to hang the serial polling loop (rule 3 exception).
    timer = setTimeout(() => {
      timedOut = true;
      try { if (typeof child.kill === 'function') child.kill(); } catch { /* gone */ }
      finish(_timeoutResult(action, target, timeoutMs));
    }, timeoutMs);

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        if (settled) return;
        outputBytes += chunk.length;
        if (outputBytes > MAX_OUTPUT_BYTES) {
          try { if (typeof child.kill === 'function') child.kill(); } catch { /* gone */ }
          finish({
            ok: false,
            code: 'CLIPBOARD_IO_TOO_LARGE',
            message: `${action}${target}失败：输出超过 ${MAX_OUTPUT_BYTES} 字节上限，请缩短内容后重试`,
          });
          return;
        }
        stdoutChunks.push(chunk);
      });
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        if (stderrChunks.length < 8) stderrChunks.push(chunk);
      });
    }
    if (child.stdin && typeof child.stdin.on === 'function') {
      child.stdin.on('error', () => { /* child exited before reading stdin */ });
    }
    child.on('error', (err) => {
      if (timedOut) return;
      finish(_processFailureResult(action, target, err));
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      finish({
        ok: true,
        exitCode: typeof code === 'number' ? code : -1,
        signal: signal || null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8').slice(0, 300),
      });
    });

    if (child.stdin && typeof child.stdin.write === 'function') {
      try {
        if (options.input !== undefined) child.stdin.write(String(options.input), 'utf8');
        child.stdin.end();
      } catch { /* child already gone; close/error settles */ }
    }
  });
}

function createClipboardAsyncIo(options = {}) {
  const platform = options.platform || process.platform;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const powershellBins = Array.isArray(options.powershellBins) && options.powershellBins.length > 0
    ? options.powershellBins.map(String)
    : POWERSHELL_BINS;

  let queue = Promise.resolve();
  let preferredWindowsBin = null;

  function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async function windowsRead() {
    const bins = preferredWindowsBin
      ? [preferredWindowsBin, ...powershellBins.filter((bin) => bin !== preferredWindowsBin)]
      : [...powershellBins];
    let last = null;
    for (const bin of bins) {
      const r = await _runProcess(spawnImpl, bin, WIN_READ_ARGS, {
        timeoutMs, action: '读取', target: '系统剪贴板',
      });
      if (!r.ok) {
        last = r;
        if (r.code === 'CLIPBOARD_IO_TIMEOUT' || r.code === 'CLIPBOARD_IO_TOO_LARGE') break;
        continue;
      }
      if (r.exitCode === 2) {
        preferredWindowsBin = bin;
        return { ok: true, text: '', empty: false, nonText: true };
      }
      if (r.exitCode !== 0) {
        last = {
          ok: false,
          code: 'CLIPBOARD_IO_ERROR',
          message: `读取系统剪贴板失败（${bin} 退出码 ${r.exitCode}）：请检查桌面会话与系统剪贴板服务后重试`,
        };
        continue;
      }
      preferredWindowsBin = bin;
      return { ok: true, text: r.stdout, empty: r.stdout.length === 0, nonText: false };
    }
    return last || {
      ok: false,
      code: 'CLIPBOARD_IO_UNAVAILABLE',
      message: '读取系统剪贴板失败：未找到 PowerShell，请安装 PowerShell 后重试',
    };
  }

  async function windowsWrite(text) {
    const bins = preferredWindowsBin
      ? [preferredWindowsBin, ...powershellBins.filter((bin) => bin !== preferredWindowsBin)]
      : [...powershellBins];
    let last = null;
    for (const bin of bins) {
      const r = await _runProcess(spawnImpl, bin, WIN_WRITE_ARGS, {
        input: text, timeoutMs, action: '写入', target: '系统剪贴板',
      });
      if (!r.ok) {
        last = r;
        if (r.code === 'CLIPBOARD_IO_TIMEOUT' || r.code === 'CLIPBOARD_IO_TOO_LARGE') break;
        continue;
      }
      if (r.exitCode !== 0) {
        last = {
          ok: false,
          code: 'CLIPBOARD_IO_ERROR',
          message: `写入系统剪贴板失败（${bin} 退出码 ${r.exitCode}）：请检查桌面会话与系统剪贴板服务后重试`,
        };
        continue;
      }
      preferredWindowsBin = bin;
      return { ok: true };
    }
    return last || {
      ok: false,
      code: 'CLIPBOARD_IO_UNAVAILABLE',
      message: '写入系统剪贴板失败：未找到 PowerShell，请安装 PowerShell 后重试',
    };
  }

  async function darwinRead() {
    const r = await _runProcess(spawnImpl, 'pbpaste', [], {
      timeoutMs, action: '读取', target: '系统剪贴板',
    });
    if (!r.ok) return r;
    if (r.exitCode !== 0) {
      return {
        ok: false,
        code: 'CLIPBOARD_IO_ERROR',
        message: `读取系统剪贴板失败（pbpaste 退出码 ${r.exitCode}）：请检查桌面会话后重试`,
      };
    }
    return { ok: true, text: r.stdout, empty: r.stdout.length === 0, nonText: false };
  }

  async function darwinWrite(text) {
    const r = await _runProcess(spawnImpl, 'pbcopy', [], {
      input: text, timeoutMs, action: '写入', target: '系统剪贴板',
    });
    if (!r.ok) return r;
    if (r.exitCode !== 0) {
      return {
        ok: false,
        code: 'CLIPBOARD_IO_ERROR',
        message: `写入系统剪贴板失败（pbcopy 退出码 ${r.exitCode}）：请检查桌面会话后重试`,
      };
    }
    return { ok: true };
  }

  async function linuxRead() {
    let last = null;
    for (const candidate of LINUX_READ) {
      const r = await _runProcess(spawnImpl, candidate.bin, candidate.args, {
        timeoutMs, action: '读取', target: '系统剪贴板',
      });
      if (!r.ok) {
        last = r;
        if (r.code === 'CLIPBOARD_IO_TIMEOUT' || r.code === 'CLIPBOARD_IO_TOO_LARGE') break;
        continue;
      }
      if (r.exitCode !== 0) {
        last = {
          ok: false,
          code: 'CLIPBOARD_IO_ERROR',
          message: `读取系统剪贴板失败（${candidate.bin} 退出码 ${r.exitCode}）：请检查显示器会话与剪贴板工具后重试`,
        };
        continue;
      }
      return { ok: true, text: r.stdout, empty: r.stdout.length === 0, nonText: false };
    }
    return last || {
      ok: false,
      code: 'CLIPBOARD_IO_UNAVAILABLE',
      message: '读取系统剪贴板失败：未找到 wl-paste/xclip/xsel，请安装剪贴板工具后重试',
    };
  }

  async function linuxWrite(text) {
    let last = null;
    for (const candidate of LINUX_WRITE) {
      const r = await _runProcess(spawnImpl, candidate.bin, candidate.args, {
        input: text, timeoutMs, action: '写入', target: '系统剪贴板',
      });
      if (!r.ok) {
        last = r;
        if (r.code === 'CLIPBOARD_IO_TIMEOUT' || r.code === 'CLIPBOARD_IO_TOO_LARGE') break;
        continue;
      }
      if (r.exitCode !== 0) {
        last = {
          ok: false,
          code: 'CLIPBOARD_IO_ERROR',
          message: `写入系统剪贴板失败（${candidate.bin} 退出码 ${r.exitCode}）：请检查显示器会话与剪贴板工具后重试`,
        };
        continue;
      }
      return { ok: true };
    }
    return last || {
      ok: false,
      code: 'CLIPBOARD_IO_UNAVAILABLE',
      message: '写入系统剪贴板失败：未找到 wl-copy/xclip/xsel，请安装剪贴板工具后重试',
    };
  }

  async function runRead() {
    try {
      if (platform === 'win32') return await windowsRead();
      if (platform === 'darwin') return await darwinRead();
      return await linuxRead();
    } catch (err) {
      return _processFailureResult('读取', '系统剪贴板', err);
    }
  }

  async function runWrite(text) {
    const value = text === null || text === undefined ? '' : String(text);
    try {
      if (platform === 'win32') return await windowsWrite(value);
      if (platform === 'darwin') return await darwinWrite(value);
      return await linuxWrite(value);
    } catch (err) {
      return _processFailureResult('写入', '系统剪贴板', err);
    }
  }

  return {
    platform,
    timeoutMs,
    read() {
      return enqueue(runRead);
    },
    write(text) {
      return enqueue(() => runWrite(text));
    },
  };
}

let _defaultIo = null;

function getDefaultClipboardIo() {
  if (!_defaultIo) _defaultIo = createClipboardAsyncIo();
  return _defaultIo;
}

function readClipboardAsync() {
  return getDefaultClipboardIo().read();
}

function writeClipboardAsync(text) {
  return getDefaultClipboardIo().write(text);
}

function resetDefaultClipboardIoForTest() {
  _defaultIo = null;
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  WIN_READ_ARGS,
  WIN_WRITE_ARGS,
  createClipboardAsyncIo,
  getDefaultClipboardIo,
  readClipboardAsync,
  writeClipboardAsync,
  resetDefaultClipboardIoForTest,
};
