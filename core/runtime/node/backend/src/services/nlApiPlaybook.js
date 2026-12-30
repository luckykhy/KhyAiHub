'use strict';

/**
 * nlApiPlaybook — 「自然语言 → API 调用」翻译手册（[DESIGN-ARCH-249] §13）。
 *
 * 用户要求（2026-12-29）：让直接在手机上允许的智能体知道怎么将用户的自然语言
 * 翻译为要调用的 api。本手册是**确定性、机器可读**的意图→API 映射：手机智能体
 * 拉取本手册后，按意图关键词匹配出该调哪个端点、带什么参数、期望什么响应、失败
 * 怎么办——不需要再问模型「这个意图该调什么 API」。
 *
 * 手册本身也是 API（万物皆 API）：GET /api/playbook/nl-to-api 拉全表，
 * GET /api/playbook/nl-to-api/:intent 拉单条。
 *
 * 纯数据 + 纯函数：零 IO，可穷尽单测。
 */

// 意图 → API 调用规格。keywords 命中任一即路由（子串/分词，大小写不敏感）。
const ENTRIES = [
  {
    intent: 'screen-read',
    summary: '看屏幕上有什么 / 当前页面内容（按钮、文本、页面分布）',
    keywords: ['屏幕上有什么', '看看页面', '当前页面', '显示什么', 'what is on screen', 'whats on screen', '看屏幕', '页面内容'],
    calls: [
      {
        api: 'GET /api/desktop-screen/layout',
        params: '{ clickableOnly?, app?, maxRegions? }',
        gives: 'regions[]（label/role/bounds/clickable）——不依赖识图/OCR',
      },
      {
        api: 'GET /api/desktop-screen/inspect',
        params: '{ clickableOnly?, app? }',
        gives: 'elements[]（id/role/name/bounds/clickable）+ marks',
      },
      {
        api: 'GET /api/desktop-screen/icons',
        params: '{}',
        gives: '桌面图标清单（Windows SysListView32，无识图依赖）',
      },
      {
        api: 'GET /api/desktop-screen/windows',
        params: '{}',
        gives: '顶层窗口枚举（stdout 文本）',
      },
      {
        api: 'screen_api.observe',
        params: '{ newSession?, displayId? }',
        gives: '手机快照（treeNodes + regions），手机屏幕即 API',
      },
    ],
  },
  {
    intent: 'screen-act',
    summary: '操作屏幕：点击、输入、滚动、激活窗口、填表',
    keywords: ['点一下', '点击', '输入', '打字', '滚动', '激活', '打开应用', '填表', 'click', 'type', 'scroll', 'activate', 'fill form'],
    calls: [
      {
        api: 'POST /api/desktop-screen/act',
        params: '{ op: click|doubleClick|rightClick|drag|scroll|move|type|typeKeystrokes|key|hotkey|clickElement|setElementValue|fillForm|activate|closeWindow|minimizeWindow, x?, y?, text?, target?, app? }',
        gives: '单步执行结果（过 safetyGate；门未开 → GATE_DENIED+指引）',
      },
      {
        api: 'POST /api/desktop-screen/batch',
        params: '{ steps: [{op,...}], stopOnError?, maxSteps?（≤50） }',
        gives: '顺序多步结果（每步各自过闸门）',
      },
      {
        api: 'screen_api.act',
        params: '{ action: tap|type|scroll|back|home, target?, text? }',
        gives: '手机单步动作',
      },
    ],
  },
  {
    intent: 'file-read',
    summary: '读文档/文件内容、结构（标题、字数）',
    keywords: ['读文件', '读文档', '打开文档', '文档内容', '看看这个文件', 'read file', 'show document', '文件内容', '读一下'],
    calls: [
      {
        api: 'GET /api/information/document',
        params: '{ path（绝对路径）, content?（true 取正文）, maxRegions? }',
        gives: '标题/标题层级/字数/字节/mtime；≤2MB，超限 TOO_LARGE',
      },
    ],
  },
  {
    intent: 'file-write',
    summary: '创建/更新/删除文档（增删改查）',
    keywords: ['写文件', '保存文档', '保存到', '创建文件', '更新文档', '删除文件', 'write file', 'save document', 'create file', 'delete file'],
    calls: [
      { api: 'POST /api/information/document', params: '{ path, content }', gives: '创建/覆盖（原子写）' },
      { api: 'PUT /api/information/document', params: '{ path, content }', gives: '更新既有（不存在 → NOT_FOUND）' },
      { api: 'DELETE /api/information/document', params: '?path=&confirm=true', gives: '删除（confirm 门：不带 confirm=true → INVALID_ARG）' },
    ],
  },
  {
    intent: 'memory',
    summary: '读/写/删长期记忆（偏好、项目上下文）',
    keywords: ['记住', '记忆', '我之前说过', 'recall memory', 'remember', 'save memory', '忘记', '删掉记忆'],
    calls: [
      { api: 'GET /api/information/memory', params: '{ query?, type?, limit?（≤50） }', gives: '索引或关键词检索' },
      { api: 'POST /api/information/memory', params: '{ type, name, content, append? }', gives: '写入' },
      { api: 'PUT /api/information/memory', params: '{ type, name, content }', gives: '覆写更新' },
      { api: 'DELETE /api/information/memory', params: '?type=&name=', gives: '删除' },
    ],
  },
  {
    intent: 'time',
    summary: '当前时间、时区',
    keywords: ['现在几点', '当前时间', '时区', 'what time', 'current time', 'timezone'],
    calls: [
      { api: 'GET /api/information/time', params: '{}', gives: 'ISO/epochMs/时区/locale/uptime' },
    ],
  },
  {
    intent: 'cross-app',
    summary: '跨应用多步任务（一次请求跨文件/记忆/桌面）',
    keywords: ['跨应用', '多步任务', '先读后写', '一边查一边改', 'cross app', 'multi step'],
    calls: [
      {
        api: 'POST /api/cross-app/batch',
        params: '{ steps: [{domain, action, params}], stopOnError? }',
        gives: 'filesystem/memory/os-desktop-ui 已接线；未接线域诚实回报「执行器未接线」',
      },
    ],
  },
  {
    intent: 'native-api-route',
    summary: '这个意图该走哪条原生 API（网页→CDP、代码→LSP、第三方→MCP…）',
    keywords: ['该用什么 api', '走哪个接口', '原生 api', 'which api', 'native api', '怎么调用'],
    calls: [
      { api: 'GET /api/native-apis', params: '{}', gives: '八域原生 API 路由表（屏幕 API 仅兜底）' },
      { api: 'GET /api/native-apis/:domain', params: ':domain（子串匹配）', gives: '单域路由；未命中 NOT_FOUND+已知域清单' },
    ],
  },
];

/**
 * 按自然语言意图匹配手册条目。
 * @param {string} text 用户自然语言（可含多意图）
 * @returns {object[]} 命中的条目（按命中数排序，去重）
 */
function resolvePlaybook(text) {
  const key = String(text || '').toLowerCase();
  if (!key.trim()) return [];
  const hits = [];
  for (const entry of ENTRIES) {
    let score = 0;
    for (const kw of entry.keywords) {
      if (key.includes(kw.toLowerCase())) score += 1;
    }
    if (score > 0) hits.push({ entry, score });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.map((h) => h.entry);
}

/** 全表（供发现路由）。 */
function listPlaybook() {
  return ENTRIES.map((e) => ({ ...e, calls: e.calls.map((c) => ({ ...c })) }));
}

module.exports = {
  ENTRIES,
  resolvePlaybook,
  listPlaybook,
};
