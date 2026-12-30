'use strict';

/**
 * cardRegistryPolicy.js — 把**注册表登记的合并策略**接进三个 `groupTimeline` 调用点的
 * 「取策略」叶子。
 *
 * 谁要（三个调用点，2026-11-23 逐个 grep 确认；本轮之前它们全部只传 1 参）：
 *   ① `cli/tui/transcriptLines.js` 的 `_timelineLines`（内联投影，门控
 *      `KHY_TUI_INLINE_TOOL_GROUPS` 默认开）
 *   ② `cli/tui/ink-components/Transcript.js` 的 `MessageBlock` assistant 分支
 *      （`<Static>` committed 区）
 *   ③ `cli/tui/ink-components/Transcript.js` 的 `MessageBlock` expansion 分支
 *      （Ctrl+O 全量展开浮层）
 * 三处都写 `groupTimeline(timeline, cardTimelinePolicy())` —— **取策略的逻辑只有这一份**，
 * 不抄三遍（改一处即三处生效，也只有一个地方需要被测试覆盖）。
 *
 * ── 零破坏的机制（如实边界，不许宣称比这更强）─────────────────────────────
 * `ProcessGroup.groupTimeline(timeline, mergePolicy)` 的第二参是**可选**的：不传（或传
 * null / 任何假值）时，该函数根本不 consult `cardMerge`，走它自己那份未改动的内联实现。
 * 于是：
 *   - 注册表缺失 / JSON 损坏 / 校验不过 / `merge` 段没登记 `timelinePolicy` /
 *     `merge.implemented` 不为 true ⇒ 本叶子返回 **null** ⇒ 三处都不传策略 ⇒
 *     **逐字节回到今日行为**。
 *   - **不得**把降级实现成「退回 defaults 简化子集」——那是仓内成文禁令
 *     （`cardRegistry.validateCardRegistry` 的 `FAILSOFT_FORBIDDEN_RE` 就守这个）：
 *     注册表坏了却仍按一套硬编码策略改渲染，比不改更糟，因为它让「注册表是 SSOT」
 *     这句话变成假话。
 *
 * ⚠ 反过来说：注册表**就绪**时策略会被真的传下去，渲染**会变**。这不是回退失效，而是
 * [DESIGN-ARCH-224] 的既定语义 —— `familySplit` 把同一相里的 `Read` + `Edit` 从
 * 「1 个 tools 组」拆成「2 个组」（`cli/cardMerge.test.js` 的
 * 「the only expected divergence with a policy is family subdivision of runs」
 * 已把这个差异钉住）。受影响路径：上述三处，以及由它们投影出的 TranscriptView、
 * `<Static>` committed 区与 Ctrl+O 浮层。**这是用户可见的默认路径变化**，且没有 env
 * 逃生门（本轮硬约束：零新增 `KHY_*` 门控）。想回到今日形态只能让注册表取不到策略。
 *
 * ── 为什么懒加载 + 模块级记忆化（而不是每次现算）────────────────────────
 * 三个调用点全在**渲染路径**上（`tui/AGENTS.md` §0.2：禁渲染路径 IO、禁 render 中建新
 * 对象/数组）。所以：
 *   ① 「读一次注册表」的结果必须常驻 —— 现读现算等于每帧一次 `readFileSync`；
 *   ② **失败也要常驻** —— 注册表缺失时若每次重试，最坏的稳态恰恰是每帧一次失败 IO；
 *   ③ 返回的对象是冻结单例，三处拿到的永远是同一个引用（对象身份稳定，不破坏下游 memo）。
 * 先例：`ink-components/Transcript.js` 的 `renderMarkdown` 对 `markdownRenderer` 的懒
 * require + 记忆化，同款形态、同一条理由。
 * 代价（如实记账）：首次渲染前会同步读一次约 11KB 的 JSON，一次性、亚毫秒级，不占
 * §0.3 的 16ms 单帧预算；但它确实发生在首帧之内，冷启动预算要认这一笔。
 *
 * 契约：
 *   - 准叶子：IO 只有一次读文件，且它发生在 `cardRegistry.loadCardRegistry` 里 ——
 *     本文件不自己开文件句柄、**不自己拼路径**（appRoot 一律交给 cardRegistry 的
 *     `resolveAppRoot`，缺省按它自己的 `__dirname` 推仓库根；先例
 *     `src/services/entrypoints/registry.js:34` 的「按 path 读 JSON、不 require」）。
 *     因此本文件**不在文件头自声明纯叶子**：`core/scripts/lib/leafContractGuard.js` 的
 *     leaf-io 规则只约束自声明者，据实申报的读取不会被误判。
 *   - 绝不抛：任何异常都退化成 null，调用方据此不传策略。
 *   - 确定性：同一份注册表 ⇒ 同一个策略对象（记忆化保证引用稳定）。
 */

const cardRegistry = require('./cardRegistry');

// 模块级记忆化。`undefined` = 还没解析过；`null` = 解析过但取不到策略。
// 两者都必须常驻（理由见头部 ①②）。
let _memo;

/**
 * 从注册表对象里取 `timelinePolicy`，并归一成 cardMerge 认识的**最小形状**。
 *
 * 为什么归一而不是把注册表里的对象直接传下去：
 *   ① 注册表是人修的 JSON，键可能多、可能拼错；归一保证只有四个键进 cardMerge；
 *   ② `kinds` 逐项校验成非空字符串，空列表 ⇒ null（空启用集等于「什么都不渲染」，
 *      那不是回退而是另一种行为变化，必须显式拒绝而不是静默接受）；
 *   ③ 三个布尔位一律 `=== true`，不猜、不默认成 true。
 *
 * @param {object|null} reg 已通过 `validateCardRegistry` 的注册表对象
 * @returns {object|null} 冻结的 `{kinds, familySplit, countFailed, annotate}`；取不到为 null
 */
function _timelinePolicyOf(reg) {
  const root = reg && typeof reg === 'object' && !Array.isArray(reg) ? reg : null;
  const merge =
    root && typeof root.merge === 'object' && root.merge !== null && !Array.isArray(root.merge)
      ? root.merge
      : null;
  if (!merge) return null;
  // 注册表自己声明「这套合并策略还没接线」时不接线：SSOT 说了算。这是 fail-safe 方向
  // （回到今日内联实现），不是 fail-dangerous。
  if (merge.implemented !== true) return null;
  const raw = merge.timelinePolicy;
  const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!p) return null;
  const kinds = Array.isArray(p.kinds)
    ? p.kinds.filter((k) => typeof k === 'string' && k.trim().length > 0)
    : [];
  if (!kinds.length) return null;
  return Object.freeze({
    kinds: Object.freeze(kinds),
    familySplit: p.familySplit === true,
    countFailed: p.countFailed === true,
    annotate: p.annotate === true,
  });
}

/**
 * 读一次注册表并取出策略。任何一步失败都返回 **null**（绝不抛）。
 * @param {string} [appRoot] 仅供测试/诊断注入；缺省由 cardRegistry 自己推仓库根
 * @returns {object|null}
 */
function _buildPolicy(appRoot) {
  try {
    // appRoot 三态，不许猜：
    //   没给（undefined / null）⇒ 用 cardRegistry 自己按 __dirname 推的仓库根；
    //   非空字符串             ⇒ 用它；
    //   给了但不是路径         ⇒ 返回 null（垃圾进 ⇒ 不出策略），绝不静默拼一条错路径、
    //                            也绝不静默回落到另一个根。
    let root;
    if (appRoot === undefined || appRoot === null) {
      root = undefined;
    } else if (typeof appRoot === 'string' && appRoot.trim()) {
      root = appRoot;
    } else {
      return null;
    }
    const reg = cardRegistry.loadCardRegistry(root ? { appRoot: root } : undefined);
    return _timelinePolicyOf(reg);
  } catch {
    return null; // 取不到策略 ⇒ 调用方不传 ⇒ 逐字节今日行为
  }
}

/**
 * cardTimelinePolicy — 渲染路径要的那个策略对象（或 null）。
 *
 * **没有 appRoot 的调用才走记忆化**：`cardTimelinePolicy()` 是三个调用点的唯一合法用法；
 * 带了 `appRoot` 的调用是测试/诊断旁路，不写缓存也不读缓存（否则一次临时根的读取会把
 * 生产记忆化污染掉）。`{}` 与不带参等价。
 *
 * @param {{appRoot?:string}} [opts]
 * @returns {object|null} null = 不要传策略（调用方据此走 ProcessGroup 的既有内联实现）
 */
function cardTimelinePolicy(opts) {
  const o = opts != null && typeof opts === 'object' ? opts : null;
  if (!o || o.appRoot == null) {
    if (_memo !== undefined) return _memo;
    const first = _buildPolicy(undefined);
    _memo = first;
    return first;
  }
  return _buildPolicy(o.appRoot);
}

/**
 * 测试专用：清掉模块级记忆化（成功的与失败的都清）。
 * 生产代码不调用它 —— 生产只需要「读一次，永久有效」。
 */
function resetCardTimelinePolicyCache() {
  _memo = undefined;
}

module.exports = { cardTimelinePolicy, resetCardTimelinePolicyCache };
