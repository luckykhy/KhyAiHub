'use strict';

/**
 * lastRouteFactStore.js — 「上一回合的路由事实」会话级小仓库。
 *
 * 为什么需要它（2026-11-25 用户实测）：页脚显示 `step-5-preview(claude 桥)`，
 * 请求却实际打在 `mimo-v2.6-flash-free` 上，四小时无人看得出为什么。
 *
 * 页脚的模型名**只从偏好链投影**（App.js 的 refreshFooter → getActiveAdapter() →
 * GATEWAY_PREFERRED_ADAPTER/_MODEL），从来不用回合结果回写——所以级联把钉选模型
 * 换成池默认模型这件事，页脚永远不知道。routeFact 模块头记的 2026-09-17
 * 「页脚 agnes / 报错 windsurf」事故，修法原话是「所有展示点只读它，禁止自行推导」，
 * 而页脚恰好在自行推导。
 *
 * 为什么是模块级单例而不是 React state：写入点在 useQueryBridge 的**最大函数块内**，
 * L1 文件棘轮的 HARD 指标（最长块）不允许在那里新增行。故由模块级的
 * `_withCascadeNotice` 顺手写（它本来就拿着 result.routeFact，调用点一行不动），
 * 页脚在 refreshFooter 里读。与 noticeInbox / processLedger 同族做法。
 *
 * 契约：纯内存、零 IO、绝不抛；生命周期 = 一次 TUI 会话（重启清零，本就只是
 * 「上一回合」的语义，不需要持久化）。get() 恒定返回对象，消费方不必写多级兜底。
 */

/** @type {{fact:object|null, at:number}} */
let _last = { fact: null, at: 0 };

/**
 * 记下一回合的路由事实。传入非对象（无 routeFact 的回合）→ 清空，
 * 让页脚回到「无 mismatch」而不是永远挂着上一轮的结论。
 * 数组不算（`typeof [] === 'object'`，但数组不是路由事实）——收下它会让消费方
 * 把 `[]` 当 fact 读，产出无意义段。
 * @param {object|null} fact routeFact.buildRouteFact 的产物
 */
function set(fact) {
  try {
    const ok = !!fact && typeof fact === 'object' && !Array.isArray(fact);
    _last = ok ? { fact, at: Date.now() } : { fact: null, at: 0 };
  } catch {
    /* 记不住只是少一段页脚提示，绝不影响回合 */
  }
}

/** 读上一回合的路由事实；没有 → { fact:null, at:0 }。 */
function get() {
  return _last;
}

/** 清空（测试与人工复位用）。 */
function reset() {
  _last = { fact: null, at: 0 };
}

module.exports = { set, get, reset };
