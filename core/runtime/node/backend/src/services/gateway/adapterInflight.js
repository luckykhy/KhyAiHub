'use strict';

/**
 * adapterInflight — 进程内每通道「正在跑的上游请求数」计数(纯内存,零 IO,绝不抛)。
 *
 * 背景(为什么存在):软排序要把「健康但正忙」的通道排后(借鉴 openrouter 的
 * composite score:weight + health + latency + load)。本仓已有 routeLatencyStore
 * 记延迟,但没有一个通用的「并发中」读数 —— `_adapterQueue.getPending()` 只覆盖
 * 串行化通道(claude/codex/ollama…),并行通道恒 0。这里补一个与通道无关的计数。
 *
 * 契约:
 *   - 只做增减,不碰 fs/网络/时钟;同输入下确定性由调用方顺序决定。
 *   - 释放函数幂等:同一 token 重复 release 只减一次(防 finally 双调用把计数减成负数)。
 *   - 计数不可能低于 0;未知 key 返回 0。
 *
 * 计数正确性依赖调用方在**每一次真实上游调用**的 finally 里 release ——
 * 当前唯一挂钩点是 `_generateWithAdapterIsolation` 的 `run()`(级联两条分支共用)。
 */

const _counts = new Map();

function _key(adapterKey) {
  return (
    String(adapterKey == null ? '' : adapterKey)
      .trim()
      .toLowerCase() || 'unknown'
  );
}

/**
 * 开始一次在途调用。返回幂等 release。
 * @param {string} adapterKey
 * @returns {() => void}
 */
function begin(adapterKey) {
  try {
    const k = _key(adapterKey);
    _counts.set(k, (_counts.get(k) || 0) + 1);
    let released = false;
    return function release() {
      if (released) {
        return;
      }
      released = true;
      try {
        const left = (_counts.get(k) || 1) - 1;
        if (left > 0) {
          _counts.set(k, left);
        } else {
          _counts.delete(k);
        }
      } catch {
        /* 释放失败绝不抛 */
      }
    };
  } catch {
    return function noop() {};
  }
}

/**
 * 读某通道当前在途数。无记录 → 0。绝不抛。
 * @param {string} adapterKey
 * @returns {number}
 */
function get(adapterKey) {
  try {
    return _counts.get(_key(adapterKey)) || 0;
  } catch {
    return 0;
  }
}

/** 测试/重置钩子。 */
function reset() {
  try {
    _counts.clear();
  } catch {
    /* ignore */
  }
}

/** 自描述(给工具 / CLI / 文档用)。 */
function describeAdapterInflight() {
  return {
    summary:
      '进程内每通道在途上游请求计数:软排序用它把「正忙」的通道轻微后置;' +
      'release 幂等、计数不为负、零 IO、绝不抛。',
  };
}

module.exports = {
  begin,
  get,
  reset,
  describeAdapterInflight,
};
