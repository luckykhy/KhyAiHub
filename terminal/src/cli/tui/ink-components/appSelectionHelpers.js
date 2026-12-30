'use strict';

// ── T-054 项①：模型选择通知的双标注（门控 KHY_SELECTION_NOTICE_DUAL，默认开）──────────
//
// 背景（2026-11-23 用户实测「三处三个值」）：启动通知打「已选择: step-5-preview (claude)」，
// 同一屏页脚是「opencode-zen:minimax-m3.1-flash-free」，错误信封证明请求实际走
// api→opencode-zen 免费池。病因是通知只打 picker value 的一次性快照、且只打裸 adapter key：
//   · agentModelProjection 把 claudecode 固定映射 adapter:'claude'，模型名 step-5-preview
//     又在 api 池与 claude 投影间撞名 → 「阶跃模型标了 claude 通道」的错觉；
//   · 通知与页脚各解析各的，分裂被藏到用户面前才暴露。
// 修法（本批只做通知侧；回合结束补「实际应答: Y」要动 replSession/aiChatCore，留给批26 交还）：
//   ①「已选择」后面跟**选择器里展示的那个标签**（投影行含 (来源·池) 后缀），不是裸 adapter key；
//   ② 值与页脚解析值不一致时追加「· 当前活跃: {footer 解析值}」——footer 解析值走
//     footerModelIntent.resolveFooterModel **同一叶子**（与 FooterBar 同源），两显示位
//     从此不许静默分叉；
//   ③ 门控 KHY_SELECTION_NOTICE_DUAL 默认开；显式 0/false/off/no 关 → 逐字节回退今日单标注。
const _SELECTION_NOTICE_FALSY = new Set(['0', 'false', 'off', 'no']);
function _selectionNoticeDualEnabled(env) {
  // flagRegistry 优先(集中真源)，不可用再退本地 CANON 解析。绝不抛——门控自身出错
  // 不能把通知打没，所以最终兜底是 true(默认开)。
  try {
    return require('../../../../../core/runtime/node/backend/src/services/flagRegistry').isFlagEnabled(
      'KHY_SELECTION_NOTICE_DUAL',
      env || process.env
    );
  } catch {
    /* fall through to local */
  }
  try {
    const raw = (env || process.env).KHY_SELECTION_NOTICE_DUAL;
    const v = String(raw === undefined || raw === null ? 'true' : raw)
      .trim()
      .toLowerCase();
    return !_SELECTION_NOTICE_FALSY.has(v);
  } catch {
    return true;
  }
}
/**
 * T-054 项①：选择器显示标签的**命中部分**——在最近一次构建出的 choices 里按
 * (adapter, model) 找回原条目，取其 primary（投影行即
 * `step-5-preview(claudecode·api.stepfun.com)` 这种带来源·池消歧的形态）。
 * 与 _pickerDisplayLabel 的区别：找不到 → null（不带旧形态兜底），好让调用方
 * 继续走下一级回退。纯叶子，绝不抛。
 * @param {{adapter?:string, model?:string|null}} value
 * @param {Array<object>} [choices] ModelPicker 的 choices 快照
 * @returns {string|null}
 */
function _pickerPrimaryLabel(value, choices) {
  const adapter = String((value && value.adapter) || '')
    .trim()
    .toLowerCase();
  const model = String((value && value.model) || '').trim();
  if (!model || !Array.isArray(choices)) {
    return null;
  }
  for (const c of choices) {
    if (!c || !c.value) {
      continue;
    }
    if (
      String(c.value.adapter || '')
        .trim()
        .toLowerCase() === adapter &&
      String(c.value.model || '').trim() === model
    ) {
      const primary = String(c.primary || (c.display && c.display.primary) || '').trim();
      if (primary) {
        return primary;
      }
    }
  }
  return null;
}
/**
 * T-054 项①：选择器显示标签回填——通知用「选择器里展示的那个标签」，不是裸 adapter key。
 * 纯叶子：命中 choices → 投影行 primary；找不到（F2/自然语言直选不经过选择器，
 * recent_models.json 旧条目也不存标签）→ 保持旧的 `${model} (${adapter})` 形态：
 * 只加信息、不减信息，也保证门控关时逐字节可回退。
 * @param {{adapter?:string, model?:string|null}} value
 * @param {Array<object>} [choices] ModelPicker 的 choices 快照
 * @returns {string}
 */
function _pickerDisplayLabel(value, choices) {
  const model = String((value && value.model) || '').trim();
  if (!model) {
    return '默认模型';
  }
  return _pickerPrimaryLabel(value, choices) || `${model} (${(value && value.adapter) || ''})`;
}
/**
 * T-054 项② 收尾：recent_models.json 存档标签反查——F2/自然语言直选路径没有
 * choices 快照，就从最近模型列表里按 (adapter, model) 找回该条目**存档的展示
 * 标签**（pushRecentModel 时随条目落盘的那个）。旧文件无 label 字段 → null
 * （调用方回退旧形态，只加信息不减信息）。匹配口径与 store 的 recordKey 一致
 * （adapter/model 都小写）。纯叶子，绝不抛。
 * @param {Array<{adapter?:string, model?:string|null, label?:string}>} [recentList]
 * @param {{adapter?:string, model?:string|null}} value
 * @returns {string|null}
 */
function _storedRecentLabel(recentList, value) {
  if (!Array.isArray(recentList)) {
    return null;
  }
  const adapter = String((value && value.adapter) || '')
    .trim()
    .toLowerCase();
  const model = String((value && value.model) || '')
    .trim()
    .toLowerCase();
  if (!adapter || !model) {
    return null;
  }
  for (const rec of recentList) {
    if (!rec) {
      continue;
    }
    if (
      String(rec.adapter || '')
        .trim()
        .toLowerCase() === adapter &&
      String(rec.model || '')
        .trim()
        .toLowerCase() === model
    ) {
      const label = String(rec.label || '').trim();
      if (label) {
        return label;
      }
    }
  }
  return null;
}
/**
 * T-054 项② 收尾：选择通知的展示标签三级回退（纯叶子，供单测）——
 *   ① 选择器 choices 里的投影行标签（最新 catalog，(来源·池) 后缀）；
 *   ② recent_models.json 里该条目存档的展示标签（F2/自然语言直选的同源反查）；
 *   ③ 旧形态 `${model} (${adapter})`（model 为空 → '默认模型'）。
 * 前两级都拿不到才落第三级：只加信息、不减信息；门控关时调用方整体不走这里，
 * 逐字节回退今日单标注。
 * @param {{adapter?:string, model?:string|null}} value
 * @param {Array<object>} [choices]
 * @param {Array<object>} [recentList]
 * @returns {string}
 */
function _selectionNoticeLabel(value, choices, recentList) {
  const model = String((value && value.model) || '').trim();
  if (!model) {
    return '默认模型';
  }
  return (
    _pickerPrimaryLabel(value, choices) ||
    _storedRecentLabel(recentList, value) ||
    `${model} (${(value && value.adapter) || ''})`
  );
}
/**
 * T-054 项①：模型选择通知文案（纯叶子，供单测；footerModel 由调用方经
 * footerModelIntent.resolveFooterModel 同一叶子算出，与 FooterBar 同源）。
 *   · dual=true（门控开）：`已选择: {picker 标签} · Token: {src} → {detail}`，且当页脚
 *     解析出的活跃模型与所选模型不一致时追加 ` · 当前活跃: {活跃模型}`；
 *   · dual=false（门控关）：与今日单标注逐字节一致。
 * 'auto' 是页脚的兜底显示而非「另一个具体值」，不算分歧，不追加。
 * @returns {string}
 */
function _selectionNoticeText({ value, tokenInfo, pickerLabel, footerModel, dual }) {
  const model = (value && value.model) || '默认模型';
  if (!dual) {
    // 门控关 → 与今日单标注逐字节一致（value.adapter 缺省时同样打 undefined，不粉饰）。
    return `已选择: ${model} (${value && value.adapter}) · Token: ${tokenInfo.source} → ${tokenInfo.detail}`;
  }
  const label = pickerLabel || `${model} (${(value && value.adapter) || ''})`;
  let text = `已选择: ${label} · Token: ${tokenInfo.source} → ${tokenInfo.detail}`;
  const active = typeof footerModel === 'string' ? footerModel.trim() : '';
  if (active && active !== 'auto' && active !== model) {
    text += ` · 当前活跃: ${active}`;
  }
  return text;
}
/**
 * T-054 项①：页脚模型名 + Auto 意图的**唯一**活解析（FooterBar 与选择通知共用一次输出）。
 *
 * 旧形态：refreshFooter 内联算 autoIntent、再调 footerModelIntent.resolveFooterModel；
 * 通知侧自己又算一遍——两处代码逐字相同（check-file-ratchet 的 dupBlock 正是抓这个），
 * 且任一处漂移都会让「通知说的模型」与「页脚显示的模型」静默分叉（T-054 的病根）。
 * 现在两边都走这一个函数：refreshFooter 传它已取到的 active，通知侧经
 * _footerModelFromLive 自取 active 后再调同一个函数。叶子仍是
 * footerModelIntent.resolveFooterModel（与 FooterBar 同源），输入仍是同一组
 * （active.activeModel / preferredModel / autoIntent）。
 *
 * @param {object|null} active gateway.getActiveAdapter() 的结果
 * @returns {{model:string, autoIntent:boolean}|null} 解析失败 → null（调用方按旧行为放弃）
 */
function _resolveFooterFromActive(active) {
  try {
    let autoIntent = false;
    try {
      const autoSelect = require('../../../../../core/runtime/node/backend/src/services/gateway/autoModelSelect');
      autoIntent =
        autoSelect.isEnabled() &&
        autoSelect.isAutoSelection({
          adapter: process.env.GATEWAY_PREFERRED_ADAPTER,
          model: process.env.GATEWAY_PREFERRED_MODEL,
        });
    } catch {
      /* fail-soft: 叶子不可用 → 保持旧口径 */
    }
    const model = require('../../footerModelIntent').resolveFooterModel({
      activeModel: active && active.activeModel,
      preferredModel: process.env.GATEWAY_PREFERRED_MODEL,
      autoIntent,
    });
    try {
      const fact = require('../lastRouteFactStore').get().fact;
      const served = require('../../footerModelIntent').resolveServedModel({
        fact,
        preferredAdapter:
          String(process.env.GATEWAY_PREFERRED_ADAPTER || '').trim() || (active && active.key) || '',
        preferredModel: process.env.GATEWAY_PREFERRED_MODEL,
        autoIntent,
      });
      if (served) {
        return { model: served, autoIntent };
      }
    } catch {
      /* fail-soft: 真实模型解析不可用 → 沿用偏好链 */
    }
    return { model, autoIntent };
  } catch {
    return null;
  }
}
/**
 * 上一回合的路由 mismatch（供页脚渲染「本轮实际打 X，非 Y」）。
 * 判据全在纯叶子 footerRouteMismatch 里；这里只负责取事实 + 喂当前显示值。
 * 绝抛不了：任一层缺失 → null（页脚不渲该段）。
 * @param {string} displayedModel 页脚当前显示的模型名
 * @returns {object|null}
 */
function _footerRouteMismatch(displayedModel) {
  try {
    const store = require('../lastRouteFactStore');
    return require('../footerRouteMismatch').buildRouteMismatch(store.get().fact, {
      displayedModel,
    });
  } catch {
    return null;
  }
}

/**
 * T-054 项①：通知侧取页脚同源解析值。与 refreshFooter 的差别只是**时机**——这里在
 * applyGatewayModelSelection 落定之后自取 active 再走 _resolveFooterFromActive，拿到
 * 「这一下选择之后」的真实活跃模型；FooterBar 每次 refreshFooter 重算。绝抛不了：
 * 任一环缺失 → null（调用方据此不追加「当前活跃」，而不是编一个值）。
 * @returns {string|null}
 */
function _footerModelFromLive() {
  try {
    const gateway = require('../../../../../core/runtime/node/backend/src/services/gateway/aiGateway');
    const active = gateway.getActiveAdapter ? gateway.getActiveAdapter() : null;
    const live = _resolveFooterFromActive(active);
    return live ? live.model : null;
  } catch {
    return null;
  }
}
/**
 * T-054 项②：F2「最近模型」key 的拆分——只按**第一道**斜杠拆。recent key 形如
 * `adapter/model`，而 opencode 投影的 model 本身就是 `provider/model`
 * （agentModelProjection 的 callableModel），整串 split('/') 会把模型名截成半截，
 * apply 出去的就是一个被改写的 (adapter, model)。返回 [adapter, model]；无斜杠 → model 为 ''。
 * 纯叶子、绝不抛。
 * @param {string} key
 * @returns {[string, string]}
 */
function _splitRecentKey(key) {
  const k = String(key == null ? '' : key);
  const i = k.indexOf('/');
  if (i === -1) {
    return [k, ''];
  }
  return [k.slice(0, i), k.slice(i + 1)];
}
/**
 * T-054 项②：F2「最近模型」轮换的下一项 + 对账闸判定（纯叶子，供单测）。
 *
 * 为什么在 F2 站点上再过一道闸：recent_models.json 记的是「用户曾选过什么」，不是
 * 「什么现在还存在」。F2 不经过列表构建，会把陈旧投影/撞名/池不可见的 (adapter, model)
 * 直接 apply 并覆写偏好——用户看到「TUI 莫名跳到不存在的模型，下一次生成才报
 * model_not_found」。这里只读调用 isSelectableNow（gatewayModelChoices.js:109-128 的
 * 快照对账；那文件正被批26 修改，本批只读不写）：
 *   · 不在快照 → { ok:false, reason:'stale' }，调用方播说明、不应用、不落盘；
 *   · 无快照/无闸函数/闸抛 → 放行（fail-open，与 resolveModelPicker 内同一道闸同口径）。
 * key 拆分只按第一道斜杠（opencode 投影的 model 自带 `provider/model`），整串 split('/')
 * 会把模型名截成半截、apply 出一个被改写的 (adapter, model)。
 *
 * @param {{recentModels?:Array<{adapter:string,model:string|null}>, footer?:{adapter?:string,model?:string}, isSelectableNow?:(selected:{adapter:string,model:string})=>boolean}} input
 * @returns {{ok:true, adapter:string, model:string} | {ok:false, reason:'too-few'|'stale', adapter?:string, model?:string}}
 */
function _f2NextSelection({ recentModels, footer, isSelectableNow } = {}) {
  const list = Array.isArray(recentModels) ? recentModels : [];
  if (list.length < 2) {
    return { ok: false, reason: 'too-few' };
  }
  const fa = String((footer && footer.adapter) || '').toLowerCase();
  const fm = String((footer && footer.model) || '').toLowerCase();
  const keys = list.map((m) => `${m.adapter}/${m.model}`);
  let currentIdx = -1;
  for (let i = 0; i < keys.length; i++) {
    const kv = _splitRecentKey(keys[i]);
    if (kv[0].toLowerCase() === fa && (kv[1] || '').toLowerCase() === fm) {
      currentIdx = i;
      break;
    }
  }
  const nextIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % keys.length;
  const pair = _splitRecentKey(keys[nextIdx]);
  const adapter = pair[0];
  const model = pair[1];
  let selectable = true;
  if (typeof isSelectableNow === 'function') {
    try {
      selectable = isSelectableNow({ adapter, model }) !== false;
    } catch {
      selectable = true; // fail-open: 对账层故障不阻断轮换
    }
  }
  if (!selectable) {
    return { ok: false, reason: 'stale', adapter, model };
  }
  return { ok: true, adapter, model };
}
/**
 * T-054 遗留①（批38 收官）：F2 闸判定陈旧后的清理动作。
 *
 * 批30 只做「拒绝应用并播说明」——陈旧条目仍躺在 recent_models.json 里，用户连按
 * F2 会反复看到同一条说明（它永远排在下一站）。这里经 recentModelsStore 的**正规
 * 写口** removeRecentModel 把该条清出去（绝不直写文件），并给出播报文案：
 *   · 清理成功 → {removed:true, list:剪枝后的列表, notice:'已移除失效的最近模型…'}，
 *     调用方据此更新 React 状态（同轮生效：F2 列表立即不含它）并落一条耐久通知
 *     （清用户数据不许静默）；
 *   · store 不可用 / 无此条 / 写盘失败 → {removed:false, list:null, notice:'已跳过…'}，
 *     调用方照旧只播说明，与批30 行为逐字节一致。
 * 绝不抛。
 *
 * @param {string} adapter
 * @param {string|null} model
 * @returns {{removed:boolean, list:Array|null, notice:string}}
 */
function _f2StaleCleanup(adapter, model) {
  const label = `「${model}」(${adapter})`;
  const skipNotice = `已跳过${label}：它不在当前可用模型列表中（陈旧投影或池已不可见）。请用 /model 重新选择。`;
  let store = null;
  try {
    store = require('../../../../../core/runtime/node/backend/src/services/gateway/recentModelsStore');
  } catch {
    store = null;
  }
  if (!store || typeof store.removeRecentModel !== 'function') {
    return { removed: false, list: null, notice: skipNotice };
  }
  let res = null;
  try {
    res = store.removeRecentModel({ adapter, model });
  } catch {
    res = null;
  }
  if (res && res.removed > 0) {
    return {
      removed: true,
      list: Array.isArray(res.list) ? res.list : null,
      notice: `已移除失效的最近模型${label}：它已不在当前可用模型列表中，F2 不再轮换到它。请用 /model 重新选择。`,
    };
  }
  return { removed: false, list: null, notice: skipNotice };
}

module.exports = {
  _selectionNoticeDualEnabled,
  _pickerPrimaryLabel,
  _pickerDisplayLabel,
  _storedRecentLabel,
  _selectionNoticeLabel,
  _selectionNoticeText,
  _resolveFooterFromActive,
  _footerRouteMismatch,
  _footerModelFromLive,
  _splitRecentKey,
  _f2NextSelection,
  _f2StaleCleanup,
};
