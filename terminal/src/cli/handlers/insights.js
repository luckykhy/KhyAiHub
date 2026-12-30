'use strict';

/**
 * Insights Command Handler — `khy insights …`(对齐 Claude Code 的 /insights)。
 *
 * 会话洞见:回顾一段会话——轮次、最常用工具、话题关键词、耗时。统计/排版在纯叶子
 * sessionInsights(单一真源);transcript 读盘在 sessionPersistence。本 handler 只做 IO/打印。
 *
 *   insights [<sessionId>]   — 生成洞见报告(省略则取当前/最近一条会话)
 *   insights list            — 列出可分析的已持久化会话
 *   insights on | off        — 开/关会话洞见能力(持久化 KHY_INSIGHTS)
 *   insights gateway         — 网关事件流(routing/masking/quota)只读查看,经 admin 路由
 *
 * @module handlers/insights
 */

const { printInfo, printError, printTable, printSuccess } = require('../formatters');
const { MANIFEST_EXPORT_KEY } = require('../commandManifest');

function _leaf() {
  return require('../../../../core/runtime/node/backend/src/services/sessionInsights');
}

function _persistence() {
  return require('../../../../core/runtime/node/backend/src/services/sessionPersistence');
}

function _persist(value, deps) {
  const writeEnvPatch =
    deps && typeof deps.writeEnvPatch === 'function'
      ? deps.writeEnvPatch
      : require('./config')._writeEnvPatch;
  return writeEnvPatch({ KHY_INSIGHTS: value });
}

function _emit(text) {
  // 报告是多行 markdown,直接整段输出以保留排版(handler 是 IO 层)。
  console.log(text);
}

function _resolveSessionId(explicit) {
  if (explicit) {
    return String(explicit);
  }
  try {
    const recent = _persistence().listPersistedSessions({ limit: 1 });
    if (recent && recent.length) {
      return recent[0].sessionId;
    }
  } catch {
    /* fail-soft */
  }
  return '';
}

function _handleReport(sessionId) {
  const leaf = _leaf();
  if (!leaf.isEnabled()) {
    printInfo('会话洞见能力已关闭（KHY_INSIGHTS=off）。开启:khy insights on');
    return 0;
  }
  const id = _resolveSessionId(sessionId);
  if (!id) {
    printInfo('暂无已持久化的会话可分析。');
    return 0;
  }
  let session;
  try {
    session = _persistence().restoreSession(id);
  } catch (e) {
    printError(`读取会话失败:${(e && e.message) || e}`);
    return 1;
  }
  if (!session) {
    printError(`找不到会话:${id}`);
    return 1;
  }
  _emit(leaf.buildInsightsReport(leaf.computeInsights(session)));
  return 0;
}

function _handleList() {
  let sessions;
  try {
    sessions = _persistence().listPersistedSessions({ limit: 50 });
  } catch (e) {
    printError(`列出会话失败:${(e && e.message) || e}`);
    return 1;
  }
  if (!sessions || !sessions.length) {
    printInfo('还没有已持久化的会话。');
    return 0;
  }
  const rows = sessions.map((s) => [
    s.sessionId || '-',
    (s.title || '(无标题)').length > 40 ? `${s.title.slice(0, 37)}...` : s.title || '(无标题)',
    String(s.messageCount || 0),
    s.model || '-',
  ]);
  printTable(['会话 ID', '标题', '消息数', '模型'], rows);
  printInfo('查看洞见:khy insights <会话 ID>');
  return 0;
}

function _handleToggle(turnOn, deps) {
  const value = turnOn ? 'true' : 'off';
  try {
    const p = _persist(value, deps);
    printSuccess(
      `会话洞见能力${turnOn ? '已开启' : '已关闭'}（KHY_INSIGHTS=${value}）。已即时生效并持久化。`
    );
    printInfo(`已写入:${p}`);
    return 0;
  } catch (e) {
    printError(`无法持久化:${(e && e.message) || e}`);
    return 1;
  }
}

/**
 * 网关事件流子命令:`khy insights gateway [--json] [--type routing|masking|quota]`。
 * 事件在网关服务进程内存,CLI 是独立进程,故经只读 admin 路由 HTTP 读取;
 * 未配置 KHY_GATEWAY_BASE_URL 时 fetchInsights 返回 { ok:false } 提示而非抛错。
 * 异步:返回 Promise,manifest 的 async handler 会 adopt,不影响其它分支的同步返回码契约。
 */
async function _handleGateway(args = [], options = {}) {
  const cli = require('../insightsCli');
  const list = Array.isArray(args) ? args : [];
  const asJson =
    (options && (options.json === true || options.json === 'true')) ||
    list.includes('--json');
  let type = options && options.type ? String(options.type) : undefined;
  if (!type) {
    const i = list.indexOf('--type');
    if (i >= 0 && list[i + 1]) type = String(list[i + 1]);
  }
  const r = await cli.fetchInsights({ query: type ? { type } : {} });
  if (!r.ok) {
    printError(r.error);
    return 1;
  }
  if (asJson) console.log(JSON.stringify(r.snapshot, null, 2));
  else console.log(cli.formatSnapshot(r.snapshot));
  return 0;
}

/**
 * @param {string} subCommand
 * @param {string[]} args
 * @param {object} options
 * @param {object} [deps] - { writeEnvPatch } 可注入便于测试
 * @returns {number|Promise<number>}
 */
function handleInsights(subCommand, args = [], options = {}, deps = {}) {
  const sub = String(subCommand || '').toLowerCase();
  if (sub === 'help' || options.help) {
    printInfo('用法: insights [<会话 ID>] | insights list | insights on | insights off | insights gateway [--json] [--type routing|masking|quota]');
    return 0;
  }
  if (sub === 'list' || sub === 'ls') {
    return _handleList();
  }
  if (sub === 'on') {
    return _handleToggle(true, deps);
  }
  if (sub === 'off') {
    return _handleToggle(false, deps);
  }
  // 网关事件流是独立于「会话洞见」的能力,必须在「未知 sub 当 sessionId」回退之前拦截,
  // 否则 `insights gateway` 会被当成读取一个 id="gateway" 的会话。
  if (sub === 'gateway' || sub === 'gw') {
    return _handleGateway(args, options);
  }
  if (!sub || sub === 'show' || sub === 'report') {
    // `khy insights` 或 `khy insights show [id]`
    return _handleReport(Array.isArray(args) ? args[0] : undefined);
  }
  // 其它:把第一个 token 当作 sessionId(khy insights <id>)
  return _handleReport(subCommand);
}

module.exports = {
  handleInsights,
  [MANIFEST_EXPORT_KEY]: {
    name: 'insights',
    aliases: ['session-insights', '会话洞见'],
    description: '会话洞见：回顾会话轮次/工具/话题/耗时（对齐 Claude Code /insights）；gateway 子命令查看网关事件流',
    usage: 'insights [<sessionId>|list|on|off|gateway]',
    subCommands: ['list', 'on', 'off', 'gateway'],
    category: 'dev',
    handler: async (parsed) => handleInsights(parsed.subCommand, parsed.args, parsed.options),
  },
};
