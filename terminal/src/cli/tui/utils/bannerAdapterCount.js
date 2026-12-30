'use strict';

/**
 * bannerAdapterCount.js — 启动横幅「网关：N 个适配器就绪」的真实计数（纯叶子）。
 *
 * ## 为什么需要这个文件
 *
 * `ink-components/App.js` 的 bannerProps 把这一项写成**字面量 9**：
 *   props.gatewayAdapters = 9;
 * 全仓没有任何调用方覆写它（overrides 只支持 pkg / updateLine / bridge 等）。
 * 实测真值：18 个适配器已注册、其中 6 个当前可用。也就是说无论用户机器上装了什么，
 * 横幅恒定说「9 个适配器就绪」——一个对排障有直接误导作用的常数。
 *
 * ## 为什么不直接在渲染路径里 require aiGateway
 *
 * `tui/AGENTS.md` §0.2 明令「禁止在渲染路径中执行 IO 操作」。aiGateway 是个重模块，
 * 首次 require 要走磁盘。所以本叶子把「取数」与「读数」拆开：
 *
 *   - `readyAdapterCount()` —— **同步、纯内存读**。渲染路径只调它。缓存没被填充过
 *     就返回 9（= 今日字面量），所以门关 / 从未 warm 过都逐字节回到今天。
 *   - `warmBannerAdapterCount()` —— 异步、由调用方在 effect 里调（离开渲染 tick）。
 *     它内部才 require aiGateway，取 `statuses.filter(s => s && s.available).length`。
 *
 * ## 计数口径
 *
 * 数的是 `available === true` 的适配器——即 `khy gateway status` 里打 ✓ 的那一批。
 * 不数 registered： registered 含一堆"装了才相关"的 IDE 通道，把它们算进"就绪"
 * 正是原字面量误导人的方式。
 *
 * ## 纪律
 *
 * 绝不抛（坏形状 / 模块不可用 → 保留上一次的好值；从未取到过 → 9）；
 * 永不返回 0（0 会被读成"一个通道都没有"，而事实更可能是"还没探到"）；
 * 不碰 Date.now()/Math.random()。
 *
 * @module cli/tui/utils/bannerAdapterCount
 */

/** 今日字面量。缓存未填充 / 门关时的回退值——改这个数就等于改历史行为。 */
const FALLBACK = 9;

const _OFF = new Set(['0', 'false', 'off', 'no']);

/** 门控 KHY_BANNER_ADAPTER_COUNT（默认开）。本地 CANON 判定，绝不抛。 */
function _enabled(env = process.env) {
  try {
    const raw = String((env && env.KHY_BANNER_ADAPTER_COUNT) ?? '')
      .trim()
      .toLowerCase();
    return !_OFF.has(raw);
  } catch {
    return true;
  }
}

/** 上一次探到的可用适配器数；null = 从未探到。 */
let _cached = null;

/**
 * 渲染路径专用：取可用适配器数。纯内存读，零 IO。
 * @param {object} [env]
 * @returns {number} 永不返回 0；未探到过时返回今日字面量 9
 */
function readyAdapterCount(env = process.env) {
  if (!_enabled(env)) {
    return FALLBACK;
  }
  const n = Number(_cached);
  if (Number.isFinite(n) && n > 0) {
    return n;
  }
  return FALLBACK;
}

/**
 * 异步预热：探一次真实计数并写进缓存。**不要**在渲染路径里调。
 *
 * 只在前值更大时不回退——探活的瞬时抖动（某适配器恰好不可达）不该把横幅上的数字
 * 越刷越小。真要变小，等下次冷启。
 *
 * @returns {Promise<number>} 本次探到的计数（失败返回当前缓存值或 9）
 */
async function warmBannerAdapterCount() {
  if (!_enabled(process.env)) {
    return readyAdapterCount();
  }
  try {
    const gw = require('../../../../../core/runtime/node/backend/src/services/gateway/aiGateway');
    const statuses = gw && typeof gw.getStatus === 'function' ? gw.getStatus() : null;
    if (!Array.isArray(statuses)) {
      return readyAdapterCount();
    }
    const n = statuses.filter((s) => s && s.available === true).length;
    if (n > 0 && (_cached === null || n > _cached)) {
      _cached = n;
    }
  } catch {
    /* 模块不可用 → 保留上一次的好值；从未探到过 → 回落 9 */
  }
  return readyAdapterCount();
}

/** 测试用：清缓存。 */
function _resetCache() {
  _cached = null;
}

module.exports = { readyAdapterCount, warmBannerAdapterCount, FALLBACK, _resetCache };
