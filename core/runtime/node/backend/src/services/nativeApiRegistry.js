'use strict';

/**
 * nativeApiRegistry — 「万物皆 API」的【原生 API 优先路由表】（[DESIGN-ARCH-249] §5）。
 *
 * 用户原则（2026-12-29）：跨应用的项目本来就有 API，就直接使用原生 API；
 * 屏幕 API 只是其中一种，只在没有原生 API 之上面才用。
 *
 * 本表是单一真源：给定「目标域」（web page / code intelligence / 第三方 app …），
 * 回答「走哪条原生 API、入口在哪、屏幕 API 是不是兜底选项」。
 *
 * 纯数据 + 纯函数：零 IO，随进程加载，可单测。
 */

// 每个域一条：nativeFirst 说明首选原生 API；screenFallback 说明屏幕 API 是否/为何兜底。
const DOMAINS = [
  {
    domain: 'web-page',
    summary: '网页内容/DOM/网络：走浏览器原生协议（CDP/Playwright），不截图不识图',
    nativeApi: {
      name: 'Chrome DevTools Protocol / Playwright',
      via: 'WebBrowserTool（services/domain/desktop/browser/session.js，经 KHY_PLAYWRIGHT_CDP_ENDPOINT 连既有浏览器）',
      actions: ['navigate', 'tabs', 'ariaSnapshot', 'locator fill/click/text', 'evaluate'],
      evidence: 'ariaSnapshot 返回带 ref 的无障碍树——结构化、零截图',
    },
    screenFallback: null,
    priority: 1,
  },
  {
    domain: 'code-intelligence',
    summary: '代码诊断/定义/补全：走 LSP 原生协议',
    nativeApi: {
      name: 'Language Server Protocol',
      via: 'LSPTool（services/lspClient.js，detectLanguageServers 按项目标记探测）',
      actions: ['diagnostics', 'definition', 'references', 'hover', 'signatureHelp'],
      evidence: 'LSP over stdio/JSON-RPC——语言服务器原生接口',
    },
    screenFallback: null,
    priority: 2,
  },
  {
    domain: 'third-party-app',
    summary: '第三方应用暴露的 API（MCP 服务器/REST/CLI）：直接走其原生接口',
    nativeApi: {
      name: 'Model Context Protocol / 应用自有 API',
      via: 'MCPTool（services/domain/messaging/mcp/*）、WebFetchTool、CLI 工具',
      actions: ['list tools', 'call tool', 'read resource'],
      evidence: 'MCPTool 列出并调用服务器暴露的工具——应用即 API',
    },
    screenFallback: null,
    priority: 3,
  },
  {
    domain: 'filesystem',
    summary: '文件读写/搜索：走 FilesAPI 原生文件接口',
    nativeApi: {
      name: 'Files API（read/write/edit/glob/grep）',
      via: 'FilesAPITool / FileReadTool / FileWriteTool / GlobTool / GrepTool',
      actions: ['read', 'write', 'edit', 'glob', 'grep'],
      evidence: '结构化文件操作——比截图找文件可靠得多',
    },
    screenFallback: null,
    priority: 1,
  },
  {
    domain: 'version-control',
    summary: 'git 操作：走 git 原生 plumbing',
    nativeApi: {
      name: 'git（ plumbing 直调）',
      via: 'gitStatus/gitLog/gitDiff/gitBlame/gitBranch/gitSwitch/gitCommit/gitPush 工具族',
      actions: ['status', 'log', 'diff', 'blame', 'branch', 'commit', 'push'],
      evidence: 'git 原生命令——零视觉依赖',
    },
    screenFallback: null,
    priority: 1,
  },
  {
    domain: 'database',
    summary: '数据查询：走数据库原生查询接口',
    nativeApi: {
      name: 'databaseQuery（参数化 SQL）',
      via: 'databaseQuery.js 工具',
      evidence: '结构化查询——结果即数据',
    },
    screenFallback: null,
    priority: 1,
  },
  {
    domain: 'os-desktop-ui',
    summary: '宿主机桌面 UI（窗口/按钮/表单）：先 UIA/AT-SPI/AX 无障碍树（结构化），屏幕 API 仅兜底',
    nativeApi: {
      name: '平台无障碍 API（UIA / AT-SPI / AX）',
      via: 'DesktopControlTool inspect / clickElement / setElementValue（backgroundActuator 后台元素动作）',
      actions: ['inspect', 'clickElement', 'setElementValue', 'listWindows', 'desktopIcons'],
      evidence: 'inspect 返回带 id/role/bounds 的元素清单——结构化、零截图',
    },
    screenFallback: {
      api: 'DesktopControlTool screenshot/observe（识图通道）',
      when: '无障碍树不可用（无后端/自绘界面）且必须看像素时',
    },
    priority: 4,
  },
  {
    domain: 'phone-ui',
    summary: '手机 UI：无障碍树结构化优先，屏幕 API 兜底',
    nativeApi: {
      name: 'Android 无障碍 + 手机 Bridge',
      via: 'ScreenApiTool（layout/observe/act）',
      actions: ['layout', 'observe', 'act'],
      evidence: 'layout 返回 regions——不依赖识图/OCR',
    },
    screenFallback: {
      api: 'ScreenApiTool observe 截图（识图通道）',
      when: '无障碍树为空且必须看像素时',
    },
    priority: 5,
  },
];

/**
 * 按域查原生 API 路由。
 * @param {string} domain 域名（子串匹配，大小写不敏感）
 * @returns {object|null} 命中的域条目；未命中返回 null（诚实不猜）
 */
function resolveNativeApi(domain) {
  const key = String(domain || '').trim().toLowerCase();
  if (!key) return null;
  return DOMAINS.find((d) => d.domain === key || d.summary.toLowerCase().includes(key)) || null;
}

/**
 * 全表（按 priority 排序）。供发现路由 GET /api/native-apis。
 * @returns {object[]}
 */
function listNativeApis() {
  return DOMAINS
    .slice()
    .sort((a, b) => a.priority - b.priority)
    .map((d) => ({ ...d }));
}

module.exports = {
  DOMAINS,
  resolveNativeApi,
  listNativeApis,
};
