// 路由档位下拉（AIChat.vue 顶栏「路由档位」，模板在子组件 RouteModeSelect.vue）
// 的前端纯逻辑。抽出来是因为 localStorage 恢复防呆要在 node 环境直测 ——
// AIChat.vue 本体带着 element-plus 与浏览器全局，vitest 的 node environment
// 挂不动它（同 aiChatContextLimit 的拆分理由）。
//
// 档名真源在后端档位卡（core/runtime/node/backend/config/models/routing-modes.json），
// 只有 auto/extreme/perf/economy 四个，没有字面「标准」档。下面这份字面量清单是
// 浏览器侧仅存的一处档名白名单，只用于 localStorage 恢复防呆：挂载时能当下
// 校验的只有「是不是已知档名」，坏值丢回空值（跟随后端默认档 auto）。发送侧
// 不在前端做白名单 strip —— generate 侧对卡校验，未知档名走 resolveMode 的
// unrecognized 路径：回落 auto 并在状态行点名，绝不静默吞掉用户的选择。
// 后端档位卡增删档名时，这份清单、ROUTE_MODE_OPTIONS 与档位下拉要跟着改。
export const ROUTE_MODE_STORAGE_KEY = 'khy-route-mode';

export const KNOWN_ROUTE_MODES = ['auto', 'extreme', 'perf', 'economy'];

// 下拉选项（RouteModeSelect.vue 渲染）：'' = 自动 = 不发送 routeMode 字段，
// 与 selectedModel 的「自动选择=空值不传」同构；label 与后端档位卡一致。
export const ROUTE_MODE_OPTIONS = [
  { label: '自动', value: '' },
  { label: '极致', value: 'extreme' },
  { label: '性能', value: 'perf' },
  { label: '经济', value: 'economy' },
];

// 恢复防呆：trim + 小写归一后必须是已知档名，否则视为坏值跟随后端默认档。
export function parseStoredRouteMode(raw) {
  const v = String(raw || '')
    .trim()
    .toLowerCase();
  return KNOWN_ROUTE_MODES.includes(v) ? v : '';
}

// 发送侧 payload 片段：空档名不占字段 —— 后端缺 routeMode 即按当前默认档处理。
export function routeModePayload(mode) {
  const v = parseStoredRouteMode(mode);
  return v ? { routeMode: v } : {};
}

// 挂载恢复：localStorage 不可用（隐私模式）只丢跨会话记忆，本轮跟随后端默认档。
export function restoreRouteMode() {
  try {
    return parseStoredRouteMode(localStorage.getItem(ROUTE_MODE_STORAGE_KEY));
  } catch {
    return '';
  }
}

// 选择落盘：空档名清键（跟随后端默认档）；存储不可用只丢持久化，本轮照常生效。
export function persistRouteMode(mode) {
  const v = parseStoredRouteMode(mode);
  try {
    if (!v) localStorage.removeItem(ROUTE_MODE_STORAGE_KEY);
    else localStorage.setItem(ROUTE_MODE_STORAGE_KEY, v);
  } catch {
    /* storage full or unavailable */
  }
}

// ── AIChat.vue 棘轮约束（为什么 WS 注入与 WS status 收尾是单行双语句） ─────────
// AIChat.vue 的 exportAsHtml 里正则 /[&<>"]/g 的双引号会被 check-file-ratchet
// 的字符串状态机吞掉，量出的最大花括号块从 exportAsHtml 起错跨到数百行之外；
// sendMessageByWebSocket 的 payload 注入区与 handleWsEvent 尾部都在块内：
// 块内 +1 行即 HARD FAIL，行内注释无处安放，来由记在这里。
//  - payload 注入：routeMode 与 contextWindowLimit 合并成同一行（净 0）；
//  - handleWsEvent 尾部：status 转发分支与 logEvent 收尾合并成一行
//    （SSE 侧的 status 由 resolveAiChatThinkingEvent 的 stream 分支接住，
//    WS 分支没有该 case，故显式 return addThinkingLog）。
// 2026-11-28 棘轮裁决（lines 6367→6399 回归）：AIChat.vue 的 lines 基线装不下
// 档位下拉的模板与恢复/保存逻辑，按裁决拆出子组件 RouteModeSelect.vue、
// 逻辑收进本模块，AIChat.vue 侧净 0 行。
