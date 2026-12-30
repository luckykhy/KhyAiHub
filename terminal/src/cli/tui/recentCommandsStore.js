'use strict';

/**
 * recentCommandsStore — 记下用户最近用过的斜杠命令，供命令面板的「最近使用」段落用。
 *
 * 为什么不是 localStorage：本仓的 TUI 是 Node 终端程序，没有浏览器存储。
 * 同类持久化在本仓已有先例 —— `services/gateway/recentModelsStore.js`（最近模型）
 * 与 `lastVerifiedModelStore.js` 都落在 `<dataHome>/xxx.json`，同一套动态解析 +
 * 原子 temp→rename 纪律。**照搬那份先例**而不是另发明一套存储协议。
 *
 * 落盘：<dataHome>/recent_commands.json。位置随数据家走（`KHY_DATA_HOME` 可改
 * 数据家），**不另设文件级 env 开关** —— 门控 token 是稀缺资源（棘轮只降不升，
 * 见 core/scripts/ci/check-tui-gates.js），而数据家已经是全局覆盖点，再加一个
 * 文件级开关只是重复。测试要隔离时走函数入参（`file`），不占门控额度。
 * 零硬编码路径（[RUNTIME-001]）。
 *
 * 契约：fail-soft —— 读/写失败一律降级成「没有记忆」，绝不影响命令面板本身。
 */

const fs = require('fs');
const path = require('path');

const { getDataHome } = require('../../../../core/runtime/node/backend/src/utils/dataHome');

// 存 5 条（面板只显示前 3 条 —— 多存一点是为了面板切到「最近使用」时仍有回溯余量）。
const RECENT_LIMIT = 5;

function _defaultFile() {
  return path.join(getDataHome(), 'recent_commands.json');
}

function _storeFile(file) {
  const override = file == null ? '' : String(file).trim();
  return override || _defaultFile();
}

// 缓存按**文件**分桶：测试用临时文件时不会与默认文件串味。
let _cache = new Map();

function _cached(file) {
  return _cache.get(file) || null;
}

/**
 * 读最近用过的命令（新的在前）。
 * @param {string} [file] 可选的落盘路径（测试隔离用）；缺省 = 数据家默认路径
 * @returns {Array<string>} 命令名（带前导 /）
 */
function readRecentCommands(file) {
  const target = _storeFile(file);
  if (_cache.has(target)) return _cache.get(target) || [];
  let list = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf-8'));
    list = Array.isArray(parsed)
      ? parsed.map((c) => String(c || '').trim()).filter((c) => c.startsWith('/')).slice(0, RECENT_LIMIT)
      : [];
  } catch {
    list = [];
  }
  _cache.set(target, list);
  return list;
}

/**
 * 把一条命令记到「最近使用」队首（同一条已在队首 → 不写盘）。
 * @param {string} cmd 命令名（带前导 /）
 * @param {string} [file] 可选的落盘路径（测试隔离用）
 * @returns {boolean} 是否真的改了
 */
function pushRecentCommand(cmd, file) {
  const name = String(cmd == null ? '' : cmd).trim();
  if (!name.startsWith('/')) return false;
  const target = _storeFile(file);
  const list = readRecentCommands(target);
  if (list[0] === name) return false;
  const merged = [name, ...list.filter((c) => c !== name)].slice(0, RECENT_LIMIT);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf-8');
    fs.renameSync(tmp, target);
    _cache.set(target, merged);
    return true;
  } catch {
    return false;
  }
}

/** 测试用：清掉进程内缓存，下次读盘。 */
function _resetCache() {
  _cache = new Map();
}

module.exports = { readRecentCommands, pushRecentCommand, RECENT_LIMIT, _storeFile, _resetCache };
