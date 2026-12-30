'use strict';

/**
 * routeModeOf — 请求级 routeMode 的归一叶子 + daemon 三站透传字段的收敛叶子。
 *
 * routeModeOf(raw)：只做 trim + lowercase。**刻意不做白名单 strip**——档名清单的唯一
 * 真源是档位卡的 modes 键（routingMode.resolveMode 对卡校验），这里再留一份白名单就是
 * 第二份档名清单：改卡加档时它不会跟着长，合法值被静默剥掉、退化成默认档且无状态行。
 * 未知值原样放行到 generate 侧，未命中走既有 unrecognized → auto + 状态行点名路径
 * （aiGatewayGenerateMethod 的 emitUnrecognized 先例），绝不静默。
 *
 * modelPickOf(src)：daemon 三站（aiManagementChatHttp 的 handleChatHttp / handleChatStreamHttp、
 * aiManagementServer 的 handleWsChat）透传字段的统一收敛。与 HEAD 相比它是**行为新增**而
 * 不是纯收敛：HEAD 的三站 chat 调用只有 preferredAdapter/preferredModel 两行
 * （aiManagementChatHttp.js:171-172/:418-419、aiManagementServer.js:3052-3053），
 * contextWindowLimit 在 daemon 边界被静默丢弃——本收敛把它补上（对齐 aiChatContextLimit
 * 前端契约，消费点 aiRequestAnalysis.js:220 经 aiChatCore 生效），与在飞批次的工作树事实对齐：
 *   - preferredModel 回退链 preferredModel || model；
 *   - contextWindowLimit 照 normalizeClientContextWindowLimit 原样（有限正数取整，否则 undefined）；
 *   - routeMode 经 routeModeOf 归一，缺席时不产键（不带 Phantom undefined 下行）。
 *
 * 契约：纯函数、零 IO、绝不抛（constants/modelContextWindows 本身是纯叶子）。
 */

const { normalizeClientContextWindowLimit } = require('../../constants/modelContextWindows');

function routeModeOf(raw) {
  try {
    const s = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
    return s || undefined;
  } catch {
    return undefined;
  }
}

function modelPickOf(src) {
  const o = src && typeof src === 'object' ? src : {};
  const out = {
    preferredAdapter: o.preferredAdapter || undefined,
    preferredModel: o.preferredModel || o.model || undefined,
    contextWindowLimit: normalizeClientContextWindowLimit(o.contextWindowLimit),
  };
  const routeMode = routeModeOf(o.routeMode);
  if (routeMode !== undefined) {
    out.routeMode = routeMode;
  }
  return out;
}

module.exports = { routeModeOf, modelPickOf };
