'use strict';

function createOpenModelPicker(getContext) {
  let ctx;
  return async () => {
    if (!ctx) ctx = getContext();
    
    const push = (role, content) =>
      ctx.query.setMessages((m) => [...m, { role, content, timestamp: Date.now() }]);
    let gw;
    try {
      gw = require('../../handlers/gateway');
    } catch {
      gw = null;
    }
    if (!gw || typeof gw.buildGatewayModelChoices !== 'function') {
      push('error', ctx.tuiErrorOf(new Error('模型选择不可用'), { action: '探测模型', target: '网关' }));
      return;
    }
    let built;
    try {
      // Buffer gateway status notices so they collapse into a single block
      // instead of flooding the transcript with 5-8 individual lines.
      const gwNotices = [];
      ctx.setGatewayProgress({ kind: 'pulse', label: '准备探测' });
      built = await gw.buildGatewayModelChoices({
        onNotice: (msg) => {
          gwNotices.push(msg);
        },
        onError: (msg) => push('error', ctx.tuiErrorOf(msg, { action: '探测模型', target: '网关' })),
        onProgress: (p) => ctx.setGatewayProgress(ctx.progressFromGateway(p)),
      });
      if (gwNotices.length > 0) {
        const summary = gwNotices[0];
        const detail = gwNotices.join('\n');
        // Defer the transcript push until the picker closes: emitting static
        // output immediately before setModelPicker() is what triggered the
        // scroll desync / duplicated-PromptFrame artifact (see the ref's
        // comment). The empty/error paths below have no picker, so flush now.
        ctx.pendingGatewayNoticeRef.current = () =>
          push('notice', { content: summary, detail, gateway: true });
      }
    } catch (err) {
      // Mirror the empty branch: drain any deferred notice so it is neither
      // lost for this invocation nor leaked into the next /model open.
      const flushOnError = ctx.pendingGatewayNoticeRef.current;
      ctx.pendingGatewayNoticeRef.current = null;
      if (flushOnError) {
        flushOnError();
      }
      ctx.setGatewayProgress(null);
      push('error', ctx.tuiErrorOf(err, { action: '探测模型', target: '网关' }));
      return;
    }
    // Empty case already emitted its own explanatory notices in build().
    if (
      !built ||
      built.empty ||
      !Array.isArray(built.modelChoices) ||
      built.modelChoices.length === 0
    ) {
      const flushNow = ctx.pendingGatewayNoticeRef.current;
      ctx.pendingGatewayNoticeRef.current = null;
      if (flushNow) {
        flushNow();
      }
      ctx.setGatewayProgress(null);
      return;
    }
    ctx.setGatewayProgress(null);
    // 「最近模型」剪枝:忘掉已不在本次真实 catalog 里的历史选择。否则它们会留在 ★最近 里被 F2
    // 轮换捞回并直接应用 —— 这正是「TUI 莫名跳到不存在的模型」的日常来源之一。
    const liveRecent = ctx.pruneRecentAgainst(built.modelChoices);
    ctx.setModelPicker({
      choices: built.modelChoices,
      defaultValue: ctx._resolvePickerDefault(),
      recent: liveRecent,
    });
  
  };
}

function createResolveModelPicker(getContext) {
  let ctx;
  return async (value, choicesSnapshot) => {
    if (!ctx) ctx = getContext();
    
      ctx.setModelPicker(null);
      ctx.setGatewayProgress(null);
      // Flush the gateway probe notice deferred by openModelPicker now that the
      // picker is gone and the live region has shrunk back to a safe height.
      const flushDeferredNotice = ctx.pendingGatewayNoticeRef.current;
      ctx.pendingGatewayNoticeRef.current = null;
      if (flushDeferredNotice) {
        flushDeferredNotice();
      }
      if (!value) {
        ctx.query.setMessages((m) => [
          ...m,
          { role: 'notice', content: '已取消模型选择', timestamp: Date.now() },
        ]);
        return;
      }
      let gw;
      try {
        gw = require('../../handlers/gateway');
      } catch {
        gw = null;
      }
      if (!gw || typeof gw.applyGatewayModelSelection !== 'function') {
        ctx.query.setMessages((m) => [
          ...m,
          { role: 'error', content: '应用模型选择不可用', timestamp: Date.now() },
        ]);
        return;
      }
      // 选择入口对账(机制闸):本回调同时服务 ModelPicker、F2「最近模型」轮换与自然语言直选。
      // 后两条**不经过列表构建**,历史残留 / 静态目录猜测的 (adapter, model) 会被直接写进偏好,
      // 用户看到的正是「TUI 莫名跳到不存在的模型,下一次生成才报 model_not_found」。快照存在且
      // 不含该条 → 不应用、不落盘,提示改用 /model 重新选择(无快照时放行,绝不阻断正常路径)。
      try {
        if (typeof gw.isSelectableNow === 'function' && !gw.isSelectableNow(value)) {
          ctx.query.setMessages((m) => [
            ...m,
            {
              role: 'error',
              content: `已拒绝切换到「${value.model}」(${value.adapter})：它不在当前可用模型列表中（多为历史残留或静态目录里的猜测条目）。请用 /model 重新选择。`,
              timestamp: Date.now(),
            },
          ]);
          ctx.refreshFooter();
          return;
        }
      } catch {
        /* fail-open: 对账层故障不阻断用户选择 */
      }
      // T-054 项② 收尾：标签真源的 choices 快照。选择器开着（ModelPicker onResolve）→
      // 闭包里本次构建的 choices；自然语言直选（openModelPickerForVendor 的 directPick）
      // 不挂选择器、modelPicker 为 null → 调用方把刚构建的 catalog 透传为第二参
      // （choicesSnapshot）。都没有 → null，由 _selectionNoticeLabel 的回退链兜底。
      const choices = (ctx.modelPicker && ctx.modelPicker.choices) || choicesSnapshot || null;
      // Record selection to recent models store
      try {
        const store = require('../../../../../core/runtime/node/backend/src/services/gateway/recentModelsStore');
        // T-054 项② 收尾：把「选择器里展示的那个标签」随条目落进 recent_models.json
        // （choices 命中才算数；没命中则继承该条目已存档的标签——F2 重复应用同一条时
        // 不能把标签冲掉；两者都没有才不存，通知回退链会用旧形态——只加信息不减信息）。
        // 之后 F2/自然语言直选路径的通知据此反查到同源标签，与经过选择器时同形态。
        const label =
          ctx._pickerPrimaryLabel(value, choices) || ctx._storedRecentLabel(ctx.recentModels, value);
        store.pushRecentModel({ adapter: value.adapter, model: value.model, label });
        ctx.setRecentModels(store.readRecentModels());
      } catch {
        /* store unavailable */
      }
      try {
        // [T-054 收尾] 把 leaf 留的 onNotice 路由位接进通知区：picker 覆写 .env 的告知
        // （gatewayModelChoices._announceEnvOverwrite）在 Ink TUI 下（KHY_INK_TUI_ACTIVE=1）
        // 不传 onNotice 时闭嘴防污染，须由 TUI 调用方路由。落点是 role:'notice' 消息，
        // 与下方 T-054 项① 双标注同一通道同一形态；picker 已在回调开头 setModelPicker(null)
        // 关闭，此刻推 notice 不触发 openModelPicker 注释里的滚动抖动。
        const { tokenInfo } = await gw.applyGatewayModelSelection(value, {
          onNotice: (msg) => {
            ctx.query.setMessages((m) => [
              ...m,
              { role: 'notice', content: String(msg), timestamp: Date.now() },
            ]);
          },
        });
        // T-054 项①：通知双标注。标签用「选择器里展示的那个标签」（投影行含 (来源·池)
        // 后缀，治 (claude) 错觉）；页脚解析值与 FooterBar 同源（resolveFooterModel
        // 同一叶子），值不一致时追加「当前活跃」。门控关 → 逐字节回退今日单标注
        // （连活解析都不跑，回退路径零副作用）。
        // modelPicker 进过 resolveModelPicker 的 deps：选择器开着时闭包里就是本次构建的
        // choices，标签查得到；F2/自然语言直选不经过选择器 → 经 choicesSnapshot /
        // recent_models.json 存档标签反查（T-054 项② 收尾），仍查不到才回退旧形态
        // （只加信息不减信息）。
        const noticeDual = ctx._selectionNoticeDualEnabled(process.env);
        const noticeText = ctx._selectionNoticeText({
          value,
          tokenInfo,
          pickerLabel: ctx._selectionNoticeLabel(value, choices, ctx.recentModels),
          footerModel: noticeDual ? ctx._footerModelFromLive() : null,
          dual: noticeDual,
        });
        ctx.query.setMessages((m) => [
          ...m,
          {
            role: 'notice',
            content: noticeText,
            timestamp: Date.now(),
          },
        ]);
        // Recompute from live sources so the new model's REAL context window and
        // effort are shown (not just the model/adapter labels).
        ctx.setFooter((f) => ({ ...f, model: value.model || 'auto', adapter: value.adapter }));
        ctx.refreshFooter();
      } catch (err) {
        ctx.query.setMessages((m) => [
          ...m,
          {
            role: 'error',
            content: '应用模型选择失败：' + (err.message || err),
            timestamp: Date.now(),
          },
        ]);
      }
    
  };
}

function createOpenModelPickerForVendor(getContext) {
  let ctx;
  return async (vendor, modelHint) => {
    if (!ctx) ctx = getContext();
    
      const push = (role, content) =>
        ctx.query.setMessages((m) => [...m, { role, content, timestamp: Date.now() }]);
      let gw;
      try {
        gw = require('../../handlers/gateway');
      } catch {
        gw = null;
      }
      if (!gw || typeof gw.buildVendorModelChoices !== 'function') {
        push('error', ctx.tuiErrorOf(new Error('模型切换不可用'), { action: '切换模型', target: '网关' }));
        return;
      }
      // Buffer vendor probe notices so they collapse into a single block, same as
      // openModelPicker. Pushing static output right before setModelPicker() is
      // what triggered the scroll desync / duplicated-PromptFrame artifact (see
      // pendingGatewayNoticeRef's comment), so the push is deferred whenever a
      // picker (or resolveModelPicker via directPick) will follow.
      const gwNotices = [];
      const flushNotices = () => {
        if (gwNotices.length === 0) {
          return;
        }
        push('notice', { content: gwNotices[0], detail: gwNotices.join('\n'), gateway: true });
      };
      let built;
      try {
        ctx.setGatewayProgress({ kind: 'pulse', label: '准备切换模型' });
        built = await gw.buildVendorModelChoices({
          vendor,
          modelHint,
          onNotice: (msg) => {
            gwNotices.push(msg);
          },
          onError: (msg) => push('error', ctx.tuiErrorOf(msg, { action: '探测模型', target: '网关' })),
          onProgress: (p) => ctx.setGatewayProgress(ctx.progressFromGateway(p)),
        });
      } catch (err) {
        // No picker mounts on this path, so flushing immediately is safe.
        flushNotices();
        ctx.setGatewayProgress(null);
        push('error', ctx.tuiErrorOf(err, { action: '探测模型', target: '网关' }));
        return;
      }
      // Empty case already emitted its own explanatory notice in build(); no
      // picker mounts here either, so flush now (mirrors openModelPicker).
      if (
        !built ||
        built.empty ||
        !Array.isArray(built.modelChoices) ||
        built.modelChoices.length === 0
      ) {
        flushNotices();
        ctx.setGatewayProgress(null);
        return;
      }
      // Defer the probe notice: resolveModelPicker drains pendingGatewayNoticeRef
      // after the picker unmounts, which also covers the directPick branch below
      // (it calls resolveModelPicker directly, so nothing is lost).
      if (gwNotices.length > 0) {
        ctx.pendingGatewayNoticeRef.current = flushNotices;
      }
      // Uniquely-named model → apply directly (reuse resolveModelPicker: persist +
      // sync + refresh + footer + notice, with a null-safe cancel path).
      // T-054 项② 收尾：第二参透传本次构建的 catalog —— 直选路径不挂 ModelPicker，
      // 没有它通知标签就反查不到「选择器里展示的那个标签」，只能回退旧形态。
      if (built.directPick) {
        await ctx.resolveModelPicker(built.directPick, built.modelChoices);
        return;
      }
      ctx.setGatewayProgress(null);
      // 同一套「最近模型」对账剪枝(与 openModelPicker 共用单一实现)。
      const liveVendorRecent = ctx.pruneRecentAgainst(built.modelChoices);
      ctx.setModelPicker({
        choices: built.modelChoices,
        defaultValue: ctx._resolvePickerDefault(),
        recent: liveVendorRecent,
      });
    
  };
}

module.exports = {
    createOpenModelPicker,
    createResolveModelPicker,
    createOpenModelPickerForVendor,
};
