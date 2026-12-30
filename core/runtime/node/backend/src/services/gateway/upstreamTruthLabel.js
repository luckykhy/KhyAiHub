'use strict';

/**
 * upstreamTruthLabel.js — 纯叶子：把「上游自己写明的真因」提炼成一行可读标签。
 *
 * 背景（用户实测）：429/5xx 的上游故障体被 classifyAdapterError 归成 network
 * （TRANSIENT_STATUS_CODES 先命中，见 adapters/_errorClassifiers.js:21 与 :159 的
 * isTransientError），失败墙于是把上游明明写清楚的
 * `server_error: Upstream request failed: Endpoint is unavailable.` 显示成 `[network]`，
 * 把用户带去查网络/代理——排障方向整个跑偏。同一族还有：`Model … is not supported`
 * 的 401 被归成 auth，用户以为是自己 key 坏了。
 *
 * 这个**内部类别不能改**：network 在熔断排除集里（aiGatewayCooldownMethods.js:347），
 * 正是「歇一会自动恢复」能生效的原因；改成 server_error 反而会被熔断到 30s~300s。
 * 所以本叶子只在**展示层**补真因，一个字都不动重试语义。
 *
 * 零 IO / 确定性 / 绝不抛。门控 KHY_UPSTREAM_TRUTH_LABEL（默认开；取 0/false/off/no 关闭
 * → 全部返回 null，调用方逐字节回退到今日文案）。
 */

const _OFF = new Set(['0', 'false', 'off', 'no']);

/** 门控是否启用。env 不存在时按默认开（与仓内其它默认开门一致）。 */
function isEnabled(env) {
  const v = String((env && env.KHY_UPSTREAM_TRUTH_LABEL) || '')
    .trim()
    .toLowerCase();
  return !_OFF.has(v);
}

// 类别本身掩盖了上游真因的两个集合。其余类别（timeout/rate_limit/process…）已自证真因，
// 再补只会更吵。
//   generic：命中已知语义 → 用语义标签；认不出但上游给了结构化 error.type → 端类型名上来，
//            总比裸 [network] 具体。
//   ruleOnly：这类类别默认是准确的（auth/bad_request），**只有**命中已知语义时才改写——
//            否则上游真在报「key 无效」时会被无意义地覆盖。
const _GENERIC_TYPES = new Set(['', 'network', 'unknown', 'server_error']);
const _RULE_ONLY_TYPES = new Set(['auth', 'bad_request']);

/**
 * 「上游免费额度用尽」词族——**单一真源**，别处在判定同一语义时 require 它，
 * 不要在原处再打一遍正则（两处「几乎一样」的字面量正是漂移的开始）。
 *
 * 已知消费者：
 *   · 本文件 _RULES 的展示规则（:QUOTA_RULE）
 *   · services/zenModelStability.js 的 'exhausted' 判级（抖动账本要把
 *     「18/18 全失败的配额墙」与「30% 失败率的真抖动」分开）
 */
const QUOTA_EXHAUSTED_RE =
  /freeusage limite?rror|free usage limit|quota exceeded|insufficient_?quota|usage limit reached/i;

/**
 * 一段上游文本是否宣告「免费额度用尽」。纯函数、零 IO、绝不抛。
 * @param {*} text 上游错误文本（任意形态，非字符串安全）
 * @returns {boolean}
 */
function isQuotaExhaustedMessage(text) {
  try {
    if (text == null) {
      return false;
    }
    if (typeof text === 'object') {
      // 上游错误体常是 { type, message, code }：type 与 message 都要看。
      // 只匹配 message 会在上游只给 type（FreeUsageLimitError）时漏判。
      return QUOTA_EXHAUSTED_RE.test(String(text.type || '')) ||
        QUOTA_EXHAUSTED_RE.test(String(text.message || '')) ||
        QUOTA_EXHAUSTED_RE.test(JSON.stringify(text));
    }
    return QUOTA_EXHAUSTED_RE.test(String(text));
  } catch {
    return false;
  }
}

// 已知上游语义 → 中文标签 + 一句可操作建议。顺序敏感：更具体的在前。
//
// ⚠ [DESIGN-ARCH-198] §2.3（W4）：补「上游免费额度用尽」「缺少 API Key」两类。
// 断桥(2026-11-01 实测)：这两类**认不出** →
//   ① FreeUsageLimitError 落到 generic 分支 → 拿得到标签、advice 为空
//      → aiChatCore 的 _honestContinueHint 拿不到建议 → 回落通用「输入「继续」」
//      （而额度用尽**重试无用**，等配额恢复/换通道才是出路）；
//   ② AuthError/Missing API key 因 auth 属 ruleOnly（只有命中已知语义才改写）
//      → **完全认不出**（实测返 null）→ 用户只看到裸 [auth]。
// 只改**展示标签与建议**，**不改** errorType 分类（分类是熔断语义，动它会改重试行为）。
// 门控 KHY_UPSTREAM_QUOTA_TRUTH（默认开；关 → 这两条规则不参与匹配 → 逐字节回退今日行为）。
const _RULES = [
  {
    re: /endpoint is unavailable|upstream request failed/i,
    label: '上游端点不可用',
    transient: true,
    advice: '属瞬态，稍后重试可自愈；也可 /model 换一个更稳的通道',
  },
  {
    // 上游免费额度用尽（按出口 IP 计，2026-10-24 实测）→ 非瞬态，重试无用。
    re: QUOTA_EXHAUSTED_RE,
    label: '上游免费额度用尽',
    transient: false,
    advice: '额度按出口 IP 计，重试无用；请等配额恢复，或 /model 换用付费/其它通道',
    gate: 'KHY_UPSTREAM_QUOTA_TRUTH',
  },
  {
    re: /missing api[ _-]?key|no api[ _-]?key|apikey not (?:found|provided)|api key not configured/i,
    label: '缺少 API Key',
    transient: false,
    advice: '请运行 ai config 配置该通道的 API Key，配好即可继续',
    gate: 'KHY_UPSTREAM_QUOTA_TRUTH',
  },
  {
    re: /free tier can only be used|freetiererror/i,
    label: '免费层客户端校验未通过',
    transient: false,
    advice: '该免费层要求 OpenCode 客户端指纹，需改用其它通道',
  },
  {
    re: /not supported|unsupported model|modelerror/i,
    label: '该模型不被上游支持',
    transient: false,
    advice: '该模型已在上游下线，请 /model 换一个模型',
  },
];

/** 只解析 OpenAI 风格 JSON 错误体；非 JSON / 解析失败 → null。绝不抛。 */
function _parseBody(raw) {
  const s = String(raw || '').trim();
  if (!s || s[0] !== '{') {
    return null;
  }
  try {
    const o = JSON.parse(s);
    return o && typeof o === 'object' ? o : null;
  } catch {
    return null;
  }
}

/**
 * 规则级门控（[DESIGN-ARCH-198] W4）。flagRegistry 优先（集中真源），失败 → 本地 CANON。
 * 绝不抛。
 */
function _ruleGateEnabled(name, env = process.env) {
  const e = env || {};
  try {
    const reg = require('../flagRegistry');
    if (
      reg &&
      typeof reg.isRegistryEnabled === 'function' &&
      reg.isRegistryEnabled(e) &&
      typeof reg.isFlagEnabled === 'function'
    ) {
      return reg.isFlagEnabled(name, e);
    }
  } catch {
    /* 注册表不可用 → 本地 CANON */
  }
  const raw = e[name];
  const v = String(raw === undefined || raw === null ? 'true' : raw)
    .trim()
    .toLowerCase();
  return !_OFF.has(v);
}

/** 取 body.error（OpenAI / OpenCode Zen 两种信封都落在 error 字段）。 */
function _errField(body) {
  if (!body || typeof body !== 'object') {
    return null;
  }
  const e = body.error;
  return e && typeof e === 'object' ? e : null;
}

/**
 * 从上一条原始错误串提炼上游真因。
 *
 * @param {*} raw 原始错误串（多为上游 JSON body）
 * @param {object} [opts]
 * @param {string} [opts.errorType] 已归类的 errorType
 * @param {object} [opts.env] 注入 env（可测）
 * @returns {{label:string, message:string, advice:string, transient:boolean}|null}
 *          无法提炼（门关 / 类别已自证 / 认不出）→ null
 */
function describeUpstream(raw, opts = {}) {
  try {
    const env = opts.env || (typeof process !== 'undefined' ? process.env : {});
    if (!isEnabled(env)) {
      return null;
    }
    const type = String(opts.errorType || '')
      .trim()
      .toLowerCase();
    if (!_GENERIC_TYPES.has(type) && !_RULE_ONLY_TYPES.has(type)) {
      return null;
    }
    const text = String(raw == null ? '' : raw);
    if (!text.trim()) {
      return null;
    }

    const body = _parseBody(text);
    const errf = _errField(body);
    const upstreamType = errf ? String(errf.type || '').trim() : '';
    const upstreamMsg = errf ? String(errf.message || '').trim() : '';
    const hay = `${upstreamType} ${upstreamMsg} ${text}`;

    for (const r of _RULES) {
      // 规则级门（[DESIGN-ARCH-198] W4）：关掉 → 该规则不参与匹配 → 逐字节回退今日行为。
      if (r.gate && !_ruleGateEnabled(r.gate, env)) {
        continue;
      }
      if (r.re.test(hay)) {
        return { label: r.label, message: upstreamMsg, advice: r.advice, transient: r.transient };
      }
    }

    // 认不出语义：只在 generic 类别上退回「上游 <type>」。ruleOnly 类别保持原样，
    // 免得把一次真实的 [auth] 覆盖成没人看得懂的 `上游 invalid_request_error`。
    if (upstreamType && _GENERIC_TYPES.has(type)) {
      return { label: `上游 ${upstreamType}`, message: upstreamMsg, advice: '', transient: false };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 从 gateway 的 attempts[] 里找出第一条能提炼出真因的失败项。
 * 展示层与失败文案都用它，避免各处重复扫描。
 *
 * @param {Array<object>} attempts
 * @param {object} [opts] { env }
 * @returns {{label:string, message:string, advice:string, transient:boolean}|null}
 */
function describeFromAttempts(attempts, opts = {}) {
  try {
    if (!Array.isArray(attempts)) {
      return null;
    }
    for (const a of attempts) {
      if (!a || a.success !== false) {
        continue;
      }
      const d = describeUpstream(a.error || a.message, {
        errorType: a.errorType,
        env: opts.env,
      });
      if (d) {
        return d;
      }
    }
    return null;
  } catch {
    return null;
  }
}

module.exports = {
  isEnabled,
  describeUpstream,
  describeFromAttempts,
  QUOTA_EXHAUSTED_RE,
  isQuotaExhaustedMessage,
};
