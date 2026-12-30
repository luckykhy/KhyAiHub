'use strict';

/**
 * multiscreen.js — `khy multiscreen` 命令薄壳：多屏协同电脑端。
 *
 * 背后逻辑在 services/domain/network/multiscreen/multiScreenServer.js：
 * HTTP 服务（serve）+ adb/scrcpy IO。本文件只做门控、解析、委托、打印。
 *
 * 用法（完整列表见 `khy multiscreen help`）：
 *   khy multiscreen serve            启动 HTTP 服务（手机 APK 通讯对象）
 *   khy multiscreen status          查手机连接 + scrcpy 窗口
 *   khy multiscreen windows         列出当前 scrcpy 窗口
 *   khy multiscreen tap             聚焦/拉起镜像窗口（= 碰一碰的电脑端动作）
 *   khy multiscreen new [app]       新虚拟显示器窗口
 *   khy multiscreen close [title]   关闭窗口（无 title 关全部）
 *   khy multiscreen pin <title>      置顶/取消置顶
 *   khy multiscreen type <text>      向手机输入文字（中文走剪贴板粘贴）
 *   khy multiscreen files           列手机 Download + 已装 App
 *   khy multiscreen pull <path>      拉手机文件到本机 received/
 *   khy multiscreen push <file>      发本机文件到手机 Download
 *   khy multiscreen help            帮助
 *
 * 门控 KHY_MULTI_SCREEN（父，默认开）。关 → 命令仍接管并说明原因。
 * 端口/路径全部来自 multiScreenServer.resolveConfig（env 可覆盖，
 * KHY_MULTI_SCREEN_*），绝不在这里写 host/port 字面量。
 */

const { MANIFEST_EXPORT_KEY } = require('../commandManifest');
const { printError, printInfo, printSuccess, printWarn } = require('../formatters');

const server = require('../../../../core/runtime/node/backend/src/services/domain/network/multiscreen/multiScreenServer');

function _gateEnabled(env = process.env) {
  try {
    return require('../../../../core/runtime/node/backend/src/services/flagRegistry')
      .isFlagEnabled('KHY_MULTI_SCREEN', env);
  } catch {
    const raw = env && env.KHY_MULTI_SCREEN;
    if (raw === undefined || raw === null) return true;
    return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
  }
}

/** 惰性取 IO 层函数，避免模块加载时 spawn 任何东西。 */
function _io() {
  return server;
}

async function _serve() {
  const cfg = server.resolveConfig();
  if (!cfg.scrcpyDir) {
    printWarn('未配置 scrcpy 目录。设置 KHY_MULTI_SCREEN_SCRCPY_DIR 指向 scrcpy-win64 目录（含 scrcpy.exe），或 KHY_MULTI_SCREEN_SCRCPY_DIR 为空时只提供控制面板与文件通道。');
  }
  printInfo(`启动多屏协同服务 :${cfg.port} …`);
  const { server: httpServer } = await server.startMultiScreenServer();
  printSuccess(`控制面板：http://127.0.0.1:${cfg.port}/`);
  printInfo(`手机 App 地址：http://<电脑局域网 IP>:${cfg.port}`);
  printInfo('Ctrl+C 停止。');
  // 保持进程存活
  await new Promise(() => {});
}

async function _status() {
  const cfg = server.resolveConfig();
  printInfo(`查询手机连接 + scrcpy 窗口 …`);
  const { getStatus } = _loadInternals();
  const s = await getStatus(true);
  printSuccess(s.phone ? `手机已连接（${s.serial || '?'}）` : '手机未连接：请确认手机已开无线调试且和电脑在同一 Wi-Fi');
  const wins = s.windows || [];
  if (!wins.length) {
    printInfo('没有打开的 scrcpy 窗口');
    return;
  }
  for (const w of wins) {
    const tag = w.topmost ? ' [置顶]' : '';
    printInfo(`窗口：${w.title}${tag}（pid ${w.pid}）`);
  }
}

async function _windows() {
  return _status();
}

async function _tap(parsed) {
  const top = parsed.options.top === true || parsed.args.includes('--top');
  const { launchTap } = _loadInternals();
  const ok = launchTap(top);
  printSuccess(ok ? '已拉起 / 聚焦镜像窗口' : '启动失败：检查 KHY_MULTI_SCREEN_SCRCPY_DIR 是否指向含 scrcpy.exe 的目录');
}

async function _new(parsed) {
  const app = parsed.args[0] || '';
  const top = parsed.options.top === true || parsed.args.includes('--top');
  const { launchNewWindow } = _loadInternals();
  const ok = launchNewWindow(app, top);
  printSuccess(ok ? `新窗口已拉起${app ? `（应用 ${app}）` : ''}` : '启动失败：检查 KHY_MULTI_SCREEN_SCRCPY_DIR');
}

async function _close(parsed) {
  const title = parsed.args[0] || '';
  const { closeWindows } = _loadInternals();
  const closed = await closeWindows(title || undefined);
  printSuccess(closed.length ? `已关闭：${closed.join(', ')}` : '没有可关闭的窗口');
}

async function _pin(parsed) {
  const title = parsed.args[0] || '';
  if (!title) {
    printError('用法：khy multiscreen pin <窗口标题>');
    return true;
  }
  const { pinWindow } = _loadInternals();
  const r = await pinWindow(title, 'toggle');
  printSuccess(r.ok ? `窗口「${title}」置顶状态已切换` : `置顶失败：${r.error || ''}`);
}

async function _type(parsed) {
  const text = parsed.args.join(' ');
  if (!text) {
    printError('用法：khy multiscreen type <文字>');
    return true;
  }
  const { typeText } = _loadInternals();
  const r = await typeText(text);
  printSuccess(r.ok ? `已输入（${r.mode === 'paste' ? '剪贴板粘贴' : '直接输入'}）` : `输入失败：${r.error || ''}`);
}

async function _files() {
  const { listDownload, listApps } = _loadInternals();
  printInfo('查询手机 Download 与已装 App …');
  const [download, apps] = await Promise.all([listDownload(), listApps()]);
  printInfo(`Download（${download.length} 项）：`);
  for (const f of download.slice(0, 20)) {
    printInfo(`  ${f.name}（${(f.size / 1024).toFixed(1)} KB）`);
  }
  if (download.length > 20) printInfo(`  … 还有 ${download.length - 20} 项`);
  printInfo(`已装 App（${apps.length} 项）：`);
  for (const a of apps.slice(0, 20)) {
    printInfo(`  ${a.pkg}`);
  }
  if (apps.length > 20) printInfo(`  … 还有 ${apps.length - 20} 项`);
}

async function _pull(parsed) {
  const remote = parsed.args[0] || '';
  if (!remote) {
    printError('用法：khy multiscreen pull <手机路径>  （路径须在 /sdcard/Download/ 下）');
    return true;
  }
  const { pullFile } = _loadInternals();
  const r = await pullFile(remote);
  printSuccess(r.ok ? `已保存到 ${r.local}（${(r.size / 1024).toFixed(1)} KB）` : `拉取失败：${r.error || ''}`);
}

async function _push(parsed) {
  const localFile = parsed.args[0] || '';
  if (!localFile) {
    printError('用法：khy multiscreen push <本机文件路径>');
    return true;
  }
  const fs = require('fs');
  if (!fs.existsSync(localFile)) {
    printError(`文件不存在：${localFile}`);
    return true;
  }
  const cfg = server.resolveConfig();
  fs.mkdirSync(cfg.receivedDir, { recursive: true });
  const tmp = cfg.receivedDir + '\\upload-' + Date.now() + '-' + require('path').basename(localFile);
  fs.copyFileSync(localFile, tmp);
  const { pushToPhone } = _loadInternals();
  const r = await pushToPhone(tmp, require('path').basename(localFile));
  printSuccess(r.ok ? `已发送到手机：${r.path}` : `发送失败：${r.error || ''}`);
}

/**
 * 惰性取 IO 层函数。multiScreenServer 导出的 _internalsForCli 挂的是
 * 模块级函数引用（Node require 缓存保证同一实例），首次调用才解析。
 */
let _internals = null;
function _loadInternals() {
  if (!_internals) {
    const mod = require('../../../../core/runtime/node/backend/src/services/domain/network/multiscreen/multiScreenServer');
    _internals = mod._internalsForCli;
  }
  return _internals;
}

async function handleMultiScreen(subCommand, args, options) {
  if (!_gateEnabled()) {
    printError('多屏协同已被禁用（KHY_MULTI_SCREEN=0）。设回 1 或用 khy config set 开启。');
    return true;
  }
  const parsed = { args, options };
  switch (subCommand) {
    case 'serve':
    case 'start':
      return _serve();
    case 'status':
    case 'ping':
      return _status();
    case 'windows':
    case 'list':
      return _windows();
    case 'tap':
    case 'connect':
      return _tap(parsed);
    case 'new':
    case 'open':
      return _new(parsed);
    case 'close':
      return _close(parsed);
    case 'pin':
    case 'top':
      return _pin(parsed);
    case 'type':
    case 'input':
      return _type(parsed);
    case 'files':
    case 'ls':
      return _files();
    case 'pull':
      return _pull(parsed);
    case 'push':
      return _push(parsed);
    case 'help':
    case '':
      printInfo('用法：khy multiscreen <serve|status|windows|tap|new|close|pin|type|files|pull|push>');
      printInfo('serve 启动 HTTP 服务（手机 APK 碰一碰后的通讯对象），其余为单次动作。');
      return true;
    default:
      printError(`未知子命令：${subCommand}`);
      printInfo('运行 khy multiscreen help 查看用法');
      return true;
  }
}

module.exports = {
  handleMultiScreen,
  [MANIFEST_EXPORT_KEY]: {
    name: 'multiscreen',
    aliases: ['多屏协同', 'msc'],
    description: '多屏协同电脑端：serve 启动 HTTP 服务，tap/new/close/pin/type 操控 scrcpy 镜像窗口',
    usage: 'multiscreen <serve|status|windows|tap|new|close|pin|type|files|pull|push>',
    subCommands: ['serve', 'status', 'windows', 'tap', 'new', 'close', 'pin', 'type', 'files', 'pull', 'push', 'help'],
    category: 'system',
    handler: async (parsed) => handleMultiScreen(parsed.subCommand, parsed.args, parsed.options),
  },
};
