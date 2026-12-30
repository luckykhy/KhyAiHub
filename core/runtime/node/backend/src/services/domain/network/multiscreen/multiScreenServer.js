'use strict';

/**
 * multiScreenServer.js — 多屏协同电脑端 HTTP 服务。
 *
 * 手机 APK（MultiScreenHandoffActivity）碰一碰读卡后 HTTP GET /tap 通知本机
 * 拉起 scrcpy 镜像窗口。本服务替代独立的 tap-server.js，合并进 khy 后端。
 *
 * 路由（与原 tap-server.js 一致）：
 *   GET  /                  控制面板 HTML
 *   GET  /ping              -> pong
 *   GET  /status            -> { phone, serial, windows: [{title,pid,topmost}] }
 *   GET  /tap               -> 聚焦已有窗口或拉起新 scrcpy
 *   GET  /new[?app=&top=]   -> 新虚拟显示器窗口
 *   GET  /pin?title=&state= -> 置顶/取消置顶
 *   GET  /close[?title=]    -> 关闭指定或全部窗口
 *   GET  /type?text=        -> 输入文字（ASCII 直接 input text，中文走剪贴板粘贴）
 *   GET  /key?name=&count=  -> 发送按键
 *   GET  /files             -> 列手机 Download + 已装 App
 *   GET  /pull?path=        -> 拉文件到本机 received/
 *   GET  /pullapk?pkg=      -> 导出 APK
 *   POST /push?name=        -> 发文件到手机 Download
 *
 * 零硬编码（RUNTIME-001）：端口、scrcpy 路径、adb 路径、stepx-win 路径全部
 * 来自 serviceDefaults + env 覆盖（KHY_MULTI_SCREEN_*）。
 */

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const {
  MULTI_SCREEN_DEFAULT_PORT,
  MULTI_SCREEN_SCRCPY_DIR,
  MULTI_SCREEN_STEPX_WIN,
  MULTI_SCREEN_STEPX_PIN,
  MULTI_SCREEN_RECEIVED_DIR,
} = require('../../../../constants/serviceDefaults');

// ── 配置解析 ──────────────────────────────────────────────────────────────

function resolveConfig(env = process.env) {
  const port = parseInt(env.KHY_MULTI_SCREEN_PORT || String(MULTI_SCREEN_DEFAULT_PORT), 10);
  // scrcpy 目录：env 显式 > serviceDefaults > 无（让 spawn 报 ENOENT，如实告知）
  const scrcpyDir = env.KHY_MULTI_SCREEN_SCRCPY_DIR || MULTI_SCREEN_SCRCPY_DIR || '';
  // stepx-win.exe / stepx-pin.exe：env 显式 > serviceDefaults > scrcpy 目录上一级 > 无
  const stepxWin = env.KHY_MULTI_SCREEN_STEPX_WIN
    || MULTI_SCREEN_STEPX_WIN
    || (scrcpyDir ? path.join(scrcpyDir, '..', 'stepx-win.exe') : '');
  const stepxPin = env.KHY_MULTI_SCREEN_STEPX_PIN
    || MULTI_SCREEN_STEPX_PIN
    || (scrcpyDir ? path.join(scrcpyDir, '..', 'stepx-pin.exe') : '');
  // adb：复用 phoneBridgeConfig 的解析（env 显式 > PATH > SDK 标准位 > 裸名）
  const { resolveAdbExecutable } = require('../phone/phoneBridgeConfig');
  const adb = resolveAdbExecutable(env);
  // received 目录：env 显式 > serviceDefaults > 数据家下 received/
  let receivedDir = env.KHY_MULTI_SCREEN_RECEIVED_DIR || MULTI_SCREEN_RECEIVED_DIR;
  if (!receivedDir) {
    try {
      const { getDataHome } = require('../../../../utils/dataHome');
      receivedDir = path.join(getDataHome(), 'multiscreen', 'received');
    } catch {
      receivedDir = path.join(os.tmpdir(), 'khy-multiscreen-received');
    }
  }
  return { port, scrcpyDir, stepxWin, stepxPin, adb, receivedDir };
}

// ── 工具函数 ──────────────────────────────────────────────────────────────

function lanIps() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.family === 'IPv4' && !a.internal) {
        if (a.address.startsWith('198.18.') || a.address.startsWith('198.19.')) continue;
        out.push(a.address);
      }
    }
  }
  return out;
}

function run(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeout || 3000, windowsHide: true }, (err, stdout) => {
      resolve(err ? '' : String(stdout || ''));
    });
  });
}

function runEx(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeout || 30000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? String(err.message || err) : '',
      });
    });
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Single-quote for the phone's sh.
function shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

function adbShellCmd(cmd, timeout) {
  const cfg = resolveConfig();
  return runEx(cfg.adb, ['shell', cmd], timeout || 10000);
}

function safeBaseName(name) {
  const base = path.basename(String(name || '')).replace(/[\\/:*?"<>|]/g, '_').trim();
  return base && base !== '.' && base !== '..' ? base : 'file';
}

function uniqueDest(dir, name) {
  let dest = path.join(dir, name);
  if (!fs.existsSync(dest)) return dest;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    dest = path.join(dir, stem + ' (' + i + ')' + ext);
    if (!fs.existsSync(dest)) return dest;
  }
  return path.join(dir, Date.now() + '-' + name);
}

// ── scrcpy 窗口管理 ───────────────────────────────────────────────────────

const TITLE_RE = /^StepX-Neo(-\d+)?$/;

async function listWindows() {
  const cfg = resolveConfig();
  if (!cfg.stepxWin || !fs.existsSync(cfg.stepxWin)) return [];
  const out = await run(cfg.stepxWin, ['list'], 3000);
  try {
    const arr = JSON.parse(out || '[]');
    if (Array.isArray(arr)) {
      arr.sort((a, b) => a.title.localeCompare(b.title));
      return arr.filter((w) => TITLE_RE.test(w.title));
    }
  } catch (e) {
    // stepx-win.exe not available or parse error — return empty
  }
  return [];
}

async function phoneState() {
  const cfg = resolveConfig();
  const out = await run(cfg.adb, ['devices'], 2500);
  for (const line of out.split(/\r?\n/).slice(1)) {
    const m = /^(\S+)\s+device\b/.exec(line.trim());
    if (m) return { phone: true, serial: m[1] };
  }
  return { phone: false, serial: '' };
}

let statusCache = null;
let statusAt = 0;
async function getStatus(force) {
  const now = Date.now();
  if (!force && statusCache && now - statusAt < 800) return statusCache;
  const [wins, ph] = await Promise.all([listWindows(), phoneState()]);
  statusCache = { phone: ph.phone, serial: ph.serial, windows: wins };
  statusAt = now;
  return statusCache;
}

async function pinWindow(title, state) {
  const cfg = resolveConfig();
  if (!cfg.stepxWin || !fs.existsSync(cfg.stepxWin)) return { ok: false, error: 'stepx-win.exe not found' };
  const out = await run(cfg.stepxWin, ['top', title, state || 'toggle'], 3000);
  try {
    return JSON.parse(out);
  } catch (e) {
    return { ok: false, error: 'pin failed' };
  }
}

async function closeWindows(title) {
  const wins = await listWindows();
  const targets = title ? wins.filter((w) => w.title === title) : wins;
  for (const w of targets) {
    if (Number.isFinite(w.pid)) {
      await run('taskkill', ['/PID', String(w.pid), '/F'], 3000);
    }
  }
  statusCache = null;
  return targets.map((w) => w.title);
}

// ── scrcpy 启动 ───────────────────────────────────────────────────────────

let lastLaunch = 0;

function launchScrcpy(args) {
  const cfg = resolveConfig();
  if (!cfg.scrcpyDir || !fs.existsSync(cfg.scrcpyDir)) return false;
  const scrcpyExe = path.join(cfg.scrcpyDir, 'scrcpy.exe');
  if (!fs.existsSync(scrcpyExe)) return false;
  // Use the VBS wrapper to avoid console window flash
  const vbs = path.join(cfg.scrcpyDir, 'scrcpy-noconsole.vbs');
  const child = spawn('wscript.exe', ['//nologo', vbs].concat(args), {
    cwd: cfg.scrcpyDir,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  return true;
}

function launchTap(top) {
  const now = Date.now();
  if (now - lastLaunch < 1500) return false;
  lastLaunch = now;
  const serial = _lastSerial || '';
  const title = _nextTitle();
  const args = ['-s', serial, `--window-title=${title}`, '--max-size=720', '--video-bit-rate=8M'];
  if (top) args.push('--always-on-top');
  const ok = launchScrcpy(args);
  if (ok) _titles.add(title);
  return ok;
}

let _lastSerial = '';
let _titles = new Set();
let _nextN = 1;

function _nextTitle() {
  while (_titles.has(`StepX-Neo-${_nextN}`)) _nextN++;
  const t = `StepX-Neo-${_nextN}`;
  _titles.add(t);
  return t;
}

function launchNewWindow(app, top) {
  const serial = _lastSerial || '';
  const title = _nextTitle();
  const args = ['-s', serial, `--window-title=${title}`, '--max-size=720', '--video-bit-rate=8M', '--new-display'];
  if (app) args.push(`--start-app=${app}`);
  if (top) args.push('--always-on-top');
  const ok = launchScrcpy(args);
  if (ok) _titles.add(title);
  return ok;
}

// ── 文字输入 ──────────────────────────────────────────────────────────────

const KEYS = {
  backspace: 67, delete: 112, enter: 66, tab: 61, escape: 111,
  home: 122, end: 123, up: 19, down: 20, left: 21, right: 22,
};

function isAsciiPrintable(s) {
  return /^[\x20-\x7e]+$/.test(s);
}

async function typeText(text) {
  if (!text) return { ok: false, error: 'empty' };
  if (isAsciiPrintable(text)) {
    const enc = text.replace(/ /g, '%s');
    const r = await adbShellCmd('input text ' + shq(enc), 8000);
    return { ok: r.ok, mode: 'text', error: r.ok ? undefined : (r.stderr || r.error) };
  }
  // Unicode (Chinese etc.): our app puts the text on the phone clipboard, then paste.
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  const pkg = 'com.khyos.khy_os_client';
  await adbShellCmd(
    `am broadcast -p ${pkg} -a ${pkg}.SET_CLIP --es b64 ${b64} -f 0x01000000`, 6000
  );
  await sleep(400);
  const r = await adbShellCmd('input keyevent 279', 6000);
  return { ok: r.ok, mode: 'paste', error: r.ok ? undefined : (r.stderr || r.error) };
}

async function sendKey(name, count) {
  if (name === 'clear') {
    await adbShellCmd('input keycombination 113 29', 5000);
    await sleep(150);
    const r = await adbShellCmd('input keyevent 67', 5000);
    return { ok: r.ok, name };
  }
  const code = KEYS[name];
  if (!code) return { ok: false, error: 'unknown key' };
  const n = Math.max(1, Math.min(200, parseInt(count || '1', 10) || 1));
  const codes = new Array(n).fill(String(code)).join(' ');
  const r = await adbShellCmd('input keyevent ' + codes, 5000 + n * 60);
  return { ok: r.ok, name, count: n };
}

// ── 文件操作 ──────────────────────────────────────────────────────────────

const DL_DIR = '/sdcard/Download';

async function listDownload() {
  const r = await adbShellCmd("stat -c '%n|%s|%Y|%F' " + DL_DIR + '/*', 10000);
  const out = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const parts = line.trim().split('|');
    if (parts.length < 4) continue;
    const full = parts[0];
    if (!full.startsWith(DL_DIR + '/')) continue;
    const name = full.slice(DL_DIR.length + 1);
    if (!name || name.includes('/')) continue;
    if (parts[3].indexOf('regular') < 0) continue;
    const size = parseInt(parts[1], 10) || 0;
    const mtime = parseInt(parts[2], 10) || 0;
    out.push({ name, path: full, size, mtime });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, 120);
}

async function listApps() {
  const r = await adbShellCmd('pm list packages -f -3', 15000);
  const seen = new Set();
  const apps = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^package:(.+)=([A-Za-z0-9_.]+)\s*$/.exec(line.trim());
    if (!m) continue;
    const pkg = m[2];
    if (seen.has(pkg)) continue;
    seen.add(pkg);
    apps.push({ pkg, path: m[1] });
  }
  apps.sort((a, b) => a.pkg.localeCompare(b.pkg));
  return apps;
}

async function pullFile(remotePath) {
  if (!remotePath || !remotePath.startsWith(DL_DIR + '/') || remotePath.includes('..')) {
    return { ok: false, error: 'bad path' };
  }
  const cfg = resolveConfig();
  const name = safeBaseName(remotePath.slice(DL_DIR.length + 1));
  fs.mkdirSync(cfg.receivedDir, { recursive: true });
  const dest = uniqueDest(cfg.receivedDir, name);
  const r = await runEx(cfg.adb, ['pull', remotePath, dest], 600000);
  if (!r.ok || !fs.existsSync(dest)) return { ok: false, error: (r.stderr || r.error || 'pull failed').trim() };
  return { ok: true, local: dest, name: path.basename(dest), size: fs.statSync(dest).size };
}

async function pullApk(pkg) {
  if (!/^[A-Za-z0-9_.]+$/.test(pkg || '')) return { ok: false, error: 'bad package' };
  const r = await adbShellCmd('pm path ' + pkg, 8000);
  let apkPath = '';
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^package:(.+)$/.exec(line.trim());
    if (m) { apkPath = m[1]; break; }
  }
  if (!apkPath) return { ok: false, error: 'package not found' };
  const cfg = resolveConfig();
  fs.mkdirSync(cfg.receivedDir, { recursive: true });
  const dest = uniqueDest(cfg.receivedDir, safeBaseName(pkg + '.apk'));
  const p = await runEx(cfg.adb, ['pull', apkPath, dest], 600000);
  if (!p.ok || !fs.existsSync(dest)) return { ok: false, error: (p.stderr || p.error || 'pull failed').trim() };
  return { ok: true, local: dest, name: path.basename(dest), size: fs.statSync(dest).size, pkg };
}

function pushToPhone(tmpFile, name) {
  return new Promise((resolve) => {
    const cfg = resolveConfig();
    fs.mkdirSync(cfg.receivedDir, { recursive: true });
    const dest = DL_DIR + '/' + safeBaseName(name);
    execFile(cfg.adb, ['push', tmpFile, dest], { timeout: 600000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      try { fs.unlinkSync(tmpFile); } catch (e) {}
      if (err) resolve({ ok: false, error: String(stderr || err.message || err).trim() });
      else resolve({ ok: true, path: dest, name: path.basename(dest) });
    });
  });
}

function openRecvFolder() {
  const cfg = resolveConfig();
  fs.mkdirSync(cfg.receivedDir, { recursive: true });
  try {
    const child = spawn('explorer.exe', [cfg.receivedDir], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    return true;
  } catch (e) {
    return false;
  }
}

// ── HTTP 响应 ─────────────────────────────────────────────────────────────

function json(res, obj) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function panelHtml(addr, port) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>多屏协同</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; max-width: 640px; margin: 0 auto; padding: 16px; }
  h1 { font-size: 20px; margin: 4px 0 12px; }
  .card { border: 1px solid #8884; border-radius: 12px; padding: 12px 14px; margin-bottom: 12px; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  button { font-size: 15px; padding: 10px 14px; border-radius: 10px; border: 1px solid #8886; background: #8881; cursor: pointer; }
  button:active { transform: scale(0.98); }
  button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  button.danger { color: #dc2626; border-color: #dc262688; }
  .dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; background: #9ca3af; }
  .dot.on { background: #16a34a; }
  .win { display: flex; justify-content: space-between; align-items: center; padding: 8px 0; border-top: 1px solid #8883; }
  .win:first-child { border-top: none; }
  .muted { color: #888; font-size: 13px; }
  input[type=text] { flex: 1; min-width: 160px; font-size: 15px; padding: 9px 10px; border-radius: 10px; border: 1px solid #8886; background: transparent; color: inherit; }
  #msg { min-height: 20px; font-size: 13px; color: #888; }
</style></head><body>
<h1>多屏协同</h1>
<div class="card">
  <div><span id="dot" class="dot"></span><span id="phoneText">检查手机连接…</span></div>
  <div class="muted" style="margin-top:6px">手机 App 里的电脑地址：http://${addr}:${port}</div>
</div>
<div class="card">
  <div class="row">
    <button class="primary" onclick="connect()">连接 / 置顶窗口</button>
    <button onclick="newPlain()">新增窗口</button>
    <button class="danger" onclick="act('/close')">关闭全部窗口</button>
  </div>
  <div class="row" style="margin-top:8px">
    <input id="pkg" type="text" placeholder="可选：新窗口直接打开的应用包名">
    <button onclick="newWithApp()">带应用新增</button>
  </div>
  <label style="display:flex;align-items:center;gap:8px;margin-top:10px;font-size:14px">
    <input id="pin" type="checkbox" onchange="savePin()"> 连接 / 新增窗口时固定在最前（置顶）
  </label>
</div>
<div class="card">
  <div style="font-weight:600;margin-bottom:4px">当前窗口</div>
  <div id="wins" class="muted">加载中…</div>
</div>
<div class="card">
  <div style="font-weight:600;margin-bottom:6px">电脑上输入 → 手机</div>
  <div class="row">
    <input id="txt" type="text" placeholder="输入文字，点发送（支持中文；先点一下手机上的输入框）" onkeydown="if(event.key==='Enter')sendText()">
    <button class="primary" onclick="sendText()">发送</button>
  </div>
  <div class="row" style="margin-top:8px">
    <button onclick="sendKey('backspace')">退格</button>
    <button onclick="sendKey('delete')">删除</button>
    <button onclick="sendKey('enter')">回车</button>
    <button onclick="sendKey('clear')">清空输入框</button>
  </div>
</div>
<div class="card">
  <div style="font-weight:600;margin-bottom:6px">手机 → 电脑 文件</div>
  <div class="row" style="margin-bottom:6px">
    <button onclick="loadFiles()">刷新手机文件</button>
    <button onclick="act('/openfolder')">打开接收文件夹</button>
  </div>
  <div id="dlFiles" class="muted">加载中…</div>
</div>
<div class="card">
  <div style="font-weight:600;margin-bottom:6px">电脑 → 手机 发文件</div>
  <div class="row">
    <input type="file" id="upfile" onchange="pushFile()">
  </div>
</div>
<div id="msg"></div>
<script>
function say(t) { document.getElementById('msg').textContent = t; }
function wantPin() { return document.getElementById('pin').checked; }
function topParam(sep) { return wantPin() ? sep + 'top=1' : ''; }
function savePin() { try { localStorage.setItem('khyMultiPin', wantPin() ? '1' : '0'); } catch (e) {} }
function loadPin() {
  try {
    const v = localStorage.getItem('khyMultiPin');
    document.getElementById('pin').checked = v === null ? true : v === '1';
  } catch (e) { document.getElementById('pin').checked = true; }
}
function connect() { act('/tap' + topParam('?')); }
function newPlain() { act('/new' + topParam('?')); }
async function act(path) {
  try {
    const r = await fetch(path, { cache: 'no-store' });
    say('已发送：' + await r.text());
  } catch (e) { say('失败：' + e); }
  setTimeout(refresh, 900);
}
function newWithApp() {
  const pkg = document.getElementById('pkg').value.trim();
  let q = '';
  if (pkg) q += 'app=' + encodeURIComponent(pkg);
  if (wantPin()) q += (q ? '&' : '') + 'top=1';
  act('/new' + (q ? '?' + q : ''));
}
async function refresh() {
  try {
    const s = await (await fetch('/status', { cache: 'no-store' })).json();
    document.getElementById('dot').className = 'dot' + (s.phone ? ' on' : '');
    document.getElementById('phoneText').textContent = s.phone ? '手机已连接（无线调试）' : '手机未连接：请确认手机已开无线调试且和电脑在同一 Wi-Fi';
    const box = document.getElementById('wins');
    if (!s.windows.length) {
      box.innerHTML = '<span class="muted">没有打开的窗口</span>';
    } else {
      box.innerHTML = s.windows.map(function (w) {
        const safe = w.title.replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; });
        const pinLabel = w.topmost ? '取消置顶' : '置顶';
        const pinStyle = w.topmost ? ' style="background:#2563eb;border-color:#2563eb;color:#fff"' : '';
        return '<div class="win"><span>' + safe + (w.topmost ? ' <small class="muted">（已置顶）</small>' : '') + '</span><span>' +
          '<button' + pinStyle + ' onclick="pinOne(\\'' + safe + '\\')">' + pinLabel + '</button> ' +
          '<button class="danger" onclick="closeOne(\\'' + safe + '\\')">关闭</button></span></div>';
      }).join('');
    }
  } catch (e) {
    document.getElementById('phoneText').textContent = '无法连接本机服务';
  }
}
function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'); }
function fmtSize(n) {
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
async function sendText() {
  const el = document.getElementById('txt');
  const text = el.value;
  if (!text) return;
  try {
    const r = await (await fetch('/type?text=' + encodeURIComponent(text), { cache: 'no-store' })).json();
    say(r.ok ? '已输入：' + text : '输入失败：' + (r.error || ''));
    if (r.ok) el.value = '';
  } catch (e) { say('输入失败：' + e); }
}
async function sendKey(name) {
  try {
    const r = await (await fetch('/key?name=' + encodeURIComponent(name), { cache: 'no-store' })).json();
    say(r.ok ? '已发送按键：' + name : '按键失败：' + (r.error || ''));
  } catch (e) { say('按键失败：' + e); }
}
let fileData = {};
async function loadFiles() {
  try {
    fileData = await (await fetch('/files', { cache: 'no-store' })).json();
    renderFiles();
  } catch (e) { say('读取手机文件失败：' + e); }
}
function renderFiles() {
  const box = document.getElementById('dlFiles');
  const list = fileData.download || [];
  if (!list.length) { box.innerHTML = '<span class="muted">Download 里没有文件</span>'; return; }
  box.innerHTML = list.map(function (f, i) {
    return '<div class="win"><span>' + esc(f.name) + ' <small class="muted">' + fmtSize(f.size) + '</small></span>' +
      '<button onclick="pullIdx(' + i + ')">拉到电脑</button></div>';
  }).join('');
}
function pullIdx(i) {
  const list = fileData.download || [];
  if (list[i]) pullFile(list[i].path, list[i].name);
}
async function pullFile(p, name) {
  say('正在拉取 ' + name + ' …');
  try {
    const r = await (await fetch('/pull?path=' + encodeURIComponent(p), { cache: 'no-store' })).json();
    say(r.ok ? '已保存到：' + r.local : '拉取失败：' + (r.error || ''));
  } catch (e) { say('拉取失败：' + e); }
}
async function pushFile() {
  const f = document.getElementById('upfile').files[0];
  if (!f) return;
  say('正在发送 ' + f.name + ' 到手机 Download …');
  try {
    const r = await (await fetch('/push?name=' + encodeURIComponent(f.name), { method: 'POST', body: f })).json();
    say(r.ok ? '已发送到手机：' + r.path : '发送失败：' + (r.error || ''));
  } catch (e) { say('发送失败：' + e); }
  document.getElementById('upfile').value = '';
}
loadPin();
refresh();
loadFiles();
setInterval(refresh, 2000);
</script>
</body></html>`;
}

// ── 服务器 ────────────────────────────────────────────────────────────────

function createMultiScreenServer(options = {}) {
  const cfg = resolveConfig(options.env || process.env);
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const addr = lanIps()[0] || '127.0.0.1';

    if (u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(panelHtml(addr, cfg.port));
      return;
    }
    if (u.pathname === '/ping') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('pong');
      return;
    }
    if (u.pathname === '/status') {
      json(res, await getStatus(false));
      return;
    }
    if (u.pathname === '/tap') {
      const mac = u.searchParams.get('mac') || '';
      const model = u.searchParams.get('model') || '';
      const uri = u.searchParams.get('uri') || '';
      const top = u.searchParams.get('top') === '1' || u.searchParams.get('top') === 'true';
      console.log(new Date().toISOString(), 'TAP mac=' + mac, 'model=' + model, 'top=' + top);
      const started = launchTap(top);
      json(res, { ok: true, started, mac, model, uri, top });
      return;
    }
    if (u.pathname === '/new') {
      const app = u.searchParams.get('app') || '';
      const top = u.searchParams.get('top') === '1' || u.searchParams.get('top') === 'true';
      const started = launchNewWindow(app, top);
      json(res, { ok: true, started, app, top });
      return;
    }
    if (u.pathname === '/pin') {
      const title = u.searchParams.get('title') || '';
      const state = u.searchParams.get('state') || 'toggle';
      if (!TITLE_RE.test(title)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'bad title' }));
        return;
      }
      const r = await pinWindow(title, state);
      statusCache = null;
      json(res, r);
      return;
    }
    if (u.pathname === '/type') {
      const text = u.searchParams.get('text') || '';
      json(res, await typeText(text));
      return;
    }
    if (u.pathname === '/key') {
      const name = u.searchParams.get('name') || '';
      const count = u.searchParams.get('count') || '1';
      json(res, await sendKey(name, count));
      return;
    }
    if (u.pathname === '/files') {
      const [download, apps] = await Promise.all([listDownload(), listApps()]);
      json(res, { download, apps });
      return;
    }
    if (u.pathname === '/pull') {
      const p = u.searchParams.get('path') || '';
      json(res, await pullFile(p));
      return;
    }
    if (u.pathname === '/pullapk') {
      const pkg = u.searchParams.get('pkg') || '';
      json(res, await pullApk(pkg));
      return;
    }
    if (u.pathname === '/push' && req.method === 'POST') {
      const name = u.searchParams.get('name') || 'file';
      fs.mkdirSync(cfg.receivedDir, { recursive: true });
      const tmp = path.join(cfg.receivedDir, 'upload-' + Date.now() + '-' + safeBaseName(name));
      const ws = fs.createWriteStream(tmp);
      req.on('data', (c) => ws.write(c));
      req.on('end', async () => {
        ws.end();
        await sleep(120);
        const r = await pushToPhone(tmp, name);
        json(res, r);
      });
      req.on('error', (e) => { try { ws.end(); } catch (x) {} json(res, { ok: false, error: e.message }); });
      return;
    }
    if (u.pathname === '/openfolder') {
      json(res, { ok: openRecvFolder() });
      return;
    }
    if (u.pathname === '/close' || u.pathname === '/closeall') {
      const title = u.searchParams.get('title') || '';
      if (title && !TITLE_RE.test(title)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'bad title' }));
        return;
      }
      const closed = await closeWindows(title);
      json(res, { ok: true, closed });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  return { server, cfg };
}

function startMultiScreenServer(env = process.env) {
  const { server, cfg } = createMultiScreenServer({ env });
  return new Promise((resolve) => {
    server.listen(cfg.port, '0.0.0.0', () => {
      console.log(`多屏协同服务监听 0.0.0.0:${cfg.port}`);
      console.log(`手机 App 地址：http://${lanIps()[0] || '<pc-ip>'}:${cfg.port}`);
      console.log(`控制面板：http://127.0.0.1:${cfg.port}/`);
      resolve({ server, cfg });
    });
  });
}

module.exports = {
  createMultiScreenServer,
  startMultiScreenServer,
  resolveConfig,
  // CLI 单次动作直接复用的内部函数（避免 HTTP 服务常驻）
  _internalsForCli: {
    getStatus,
    launchTap,
    launchNewWindow,
    closeWindows,
    pinWindow,
    typeText,
    sendKey,
    listDownload,
    listApps,
    pullFile,
    pullApk,
    pushToPhone,
  },
};
