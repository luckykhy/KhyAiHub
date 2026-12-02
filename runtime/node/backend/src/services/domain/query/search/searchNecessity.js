'use strict';

/**
 * searchNecessity.js — 「该不该联网搜索」的单一真源(goal 2026-06-26
 * 「有的任务模型知识库就可以回答的,不一定要搜索,可以不搜」)。
 *
 * 现状:是否联网搜索完全交给模型自行决定,系统侧只有反方向的「搜够了该收口」
 * (searchConvergence)。两个真实痛点:
 *   - 弱模型对「什么是 X / 写段代码 / 算个数 / 翻译」这类知识库本就能答的任务也贸然联网,
 *     既慢,又容易被劣质抓取结果带偏;
 *   - 反过来对「最新 / 今天 / 股价 / 天气」这类时效问题又偷懒凭记忆回答,给出陈旧答案。
 *
 * 本叶子先判定来源 local-read | local-research | web-research | model-knowledge | unknown,
 * 再给出确定性的三档联网必要性 need ∈ required | optional | skip,并据此生成一段系统指令
 * (注入系统提示词而非用户消息,不发起任何工具调用):
 *   - required:时效 / 实时 / 显式联网 / 外部文档 → 命令模型「先搜再答,不得凭记忆」。
 *     **零漏判是底线**:任何时效信号(复用 searchFreshness 的时间意图判定)都不会被判成 skip。
 *   - skip:已知本地文件 → 先用 Read;本地项目调研 → 用 Glob / Grep / Read 取本地证据;
 *     稳定知识、写代码、数学计算、翻译、创作、纯推理 → 先用知识库直接作答。
 *   - optional:其余 / 拿不准 → 不注入(系统提示词字节不变),完全交给模型。
 *
 * 这是「是否搜索」第一次有程序化、确定性的判据,与 searchConvergence(搜索循环收口)、
 * searchFreshness(搜什么时间窗)、searchSourceDiscovery(从哪些站点搜)正交互补。
 *
 * 纯叶子:零 IO、确定性、绝不抛、可单测。env 门控 KHY_SEARCH_NECESSITY(默认开,
 * 仅显式 0/false/off 关闭;关闭后 routeSearchNecessity 返回空指令,系统提示词字节不变)。
 */

// searchFreshness 是时间意图的单一真源,这里只读取它的 detectFreshness 判定。
let _freshness = null;
try {
  _freshness = require('./searchFreshness');
} catch {
  /* optional — 退化为本模块自身信号 */
}

// ── env 门控 ─────────────────────────────────────────────────────────
// 收敛到 utils/envOnByName 单一真源(逐字节委托,调用点不变)
const _envOn = require('../../../../utils/envOnByName');
function isEnabled(env) {
  return _envOn(env, 'KHY_SEARCH_NECESSITY');
}

// ── 信号词(保守:宁可判 optional 也不误杀;required 的判据从严但对时效零漏判)──

// 显式联网请求:用户直接点名要搜 / 查。命中即 required(尊重用户明确意图)。
const EXPLICIT_SEARCH_RE =
  /(搜索|搜一下|搜下|搜搜|查一下|查查|查询|检索|联网|上网|百度一下|谷歌一下|search\s+(for|the\s+web|online|it)|look\s+(it|this)\s+up|web\s+search|google\s+(it|for))/i;

// 实时状态:即便没有「最新」字样,这类问题几乎一定需要实时数据。
const REALTIME_RE =
  /(股价|股票|汇率|利率|油价|金价|币价|行情|报价|市值|涨跌|实时|天气|气温|路况|航班|班次|赛果|比分|彩票|开奖|stock\s+price|exchange\s+rate|weather|live\s+score)/i;

// 稳定知识:定义 / 概念 / 原理 / 比较等,知识库通常能答。
const STABLE_KNOWLEDGE_RE =
  /(什么是|是什么|啥是|解释(一下)?|说明一下|含义|定义|原理|为什么|怎么理解|介绍一下|概念|区别|对比一下|优缺点|利弊|what\s+(is|are|does)\b|why\s+(is|are|does|do)\b|how\s+(does|do|to)\b|explain\b|definition\s+of|difference\s+between)/i;

// 编程 / 技术生成:写 / 改 / 调代码、报错排查 —— 模型直接能做。
// 「写函数」族:写 + 可选量词(一/一段/一个/个) + 函数/代码/脚本,覆盖
// 写函数 / 写个函数 / 写一个函数 / 写一段代码 等全部形态(此前写死
// 「写(一?段|一?个)?代码」漏掉「写一个函数」这类量词直连名词形态)。
const CODE_TASK_RE =
  /(写(一?[段个])?[函代脚]|实现(一个|个|这个|一下)?|帮我写|改(一下|个)?代码|重构|调试|报错|报个错|堆栈|stack\s*trace|正则表达式|正则|算法|写个?函数|代码|脚本|编译|debug|refactor|implement\s+(a|an|the)?|write\s+(a\s+)?(function|code|script|program|class)|fix\s+(this|the|my)\s+(code|bug|error))/i;

// 数学 / 翻译 / 创作 / 头脑风暴:自足任务,不需要联网。
// 创作类:写(诗/文章/故事/...);允许「写」与文体名之间夹少量限定词(如「写一首关于秋天的诗」)。
const SELF_CONTAINED_RE =
  /(翻译|译成|译为|帮我算|计算一下|算一下|等于多少|求解|解方程|写(一?首|一?篇|一?个)?[^,，。!?！？\n]{0,12}?(诗|文章|故事|作文|文案|邮件|信|周报|日报|总结|提纲|大纲|脚本)|起个?名字?|取个?名字?|润色|改写(?!代码)|续写|出个?主意|头脑风暴|想几个|translate|calculate|compute|solve\s+(for|the)|write\s+(a\s+)?(poem|essay|story|email|letter|article)|brainstorm|come\s+up\s+with)/i;

// 明确指向网页/外部来源的信号;裸「搜索/查一下」不在此列,避免盖过本地读取意图。
const EXPLICIT_WEB_RE =
  /(联网|上网|网上|互联网|网站|网页|官网|官方文档|外部资料|外部信息|web\s*search|web\s*fetch|search\s+(the\s+)?web|online|google\s+(it|for)|bing\s+(it|for))/i;
const WEB_DOCS_RE =
  /(文档|接口|参数|说明|readme|manual|documentation|api|reference|error\s*code)/i;

const LOCAL_FILE_RE =
  /(?:[\w@.-]+\.(?:md|markdown|js|jsx|ts|tsx|py|json|jsonc|ya?ml|toml|ini|cfg|conf|env|txt|log|csv|sql|html|css|scss|vue|svelte|go|rs|java|kt|c|h|cpp|hpp|sh|ps1|bat|cmd))\b/i;
const LOCAL_READ_RE =
  /(读取|阅读|通读|逐行读|读一下|读一读|读懂|查看|看一眼|打开).{0,32}(文件|代码|源码|仓库|项目|本地|目录|配置|日志|报错|堆栈|异常|readme|文档)/i;
const LOCAL_RESEARCH_RE =
  /(调研|研究|探索|排查|定位|分析|梳理|解释|说明|总结|搜索|查找|查询|检索|查一下|查查|查下).{0,32}(本地|项目|仓库|代码|源码|文件|配置|日志|报错|堆栈|异常|模块|函数)/i;
const LOCAL_DEBUG_RE = /(这个|该|本地|项目|仓库|代码|源码).{0,16}(报错|堆栈|异常|日志|配置)/i;
const LOCAL_DOC_REF_RE =
  /(本地|项目|仓库|代码|源码).{0,16}(文档|readme|api|接口|参数|配置)/i;
const LOCAL_CODE_RE =
  /(调试|修复|重构|修改|debug|refactor|fix\s+(this|the|my)\s+(code|bug|error))/i;
const EN_LOCAL_READ_RE =
  /(read|open|inspect|review).{0,48}(file|code|source|repo|repository|project|local|config|log|error|stack\s*trace|readme)/i;
const EN_LOCAL_RESEARCH_RE =
  /(research|investigate|explore|search|find|locate|analy[sz]e|trace|summari[sz]e|explain).{0,48}(local|project|repo|repository|code|source|file|config|log|error|stack\s*trace|module|function)/i;
const EN_LOCAL_DEBUG_RE =
  /(this|the|local|project|repo|repository|code|source).{0,24}(error|exception|stack\s*trace|log|config)/i;

/**
 * 判定答案应从哪类来源取得。与 env 门控无关,供自动搜索、SOP 与提示词共用。
 * @param {string} query
 * @returns {{ source:'local-read'|'local-research'|'web-research'|'model-knowledge'|'unknown', reason:string, freshness?:string }}
 */
function assessInformationSource(query) {
  const q = String(query || '');
  if (!q.trim()) {
    return { source: 'unknown', reason: 'empty' };
  }

  let freshWindow = null;
  try {
    if (_freshness && typeof _freshness.detectFreshness === 'function') {
      freshWindow = _freshness.detectFreshness(q);
    }
  } catch {
    /* ignore */
  }

  if (EXPLICIT_WEB_RE.test(q) || freshWindow || REALTIME_RE.test(q)) {
    return {
      source: 'web-research',
      reason: EXPLICIT_WEB_RE.test(q)
        ? 'explicit-web'
        : freshWindow
          ? 'time-sensitive'
          : 'realtime-state',
      freshness: freshWindow || (REALTIME_RE.test(q) ? 'auto' : undefined),
    };
  }

  if (
    LOCAL_FILE_RE.test(q) ||
    LOCAL_READ_RE.test(q) ||
    LOCAL_DOC_REF_RE.test(q) ||
    EN_LOCAL_READ_RE.test(q)
  ) {
    return { source: 'local-read', reason: 'local-file' };
  }

  if (
    LOCAL_RESEARCH_RE.test(q) ||
    LOCAL_DEBUG_RE.test(q) ||
    LOCAL_CODE_RE.test(q) ||
    EN_LOCAL_RESEARCH_RE.test(q) ||
    EN_LOCAL_DEBUG_RE.test(q)
  ) {
    return { source: 'local-research', reason: 'local-investigation' };
  }

  if (STABLE_KNOWLEDGE_RE.test(q) || CODE_TASK_RE.test(q) || SELF_CONTAINED_RE.test(q)) {
    return { source: 'model-knowledge', reason: 'self-contained' };
  }

  if (WEB_DOCS_RE.test(q)) {
    return { source: 'web-research', reason: 'documentation' };
  }

  if (EXPLICIT_SEARCH_RE.test(q)) {
    return { source: 'web-research', reason: 'explicit-search' };
  }

  return { source: 'unknown', reason: 'undecided' };
}

/**
 * 判定一次查询是否需要联网搜索。
 * @param {string} query
 * @param {object} [opts]
 * @param {object} [opts.env]
 * @returns {{ need:'required'|'optional'|'skip', source:'local-read'|'local-research'|'web-research'|'model-knowledge'|'unknown', reason:string, freshness?:string, directiveKind:('required'|'skip'|null) }}
 */
function assessSearchNeed(query, opts = {}) {
  const env = opts.env;
  if (!isEnabled(env)) {
    return { need: 'optional', source: 'unknown', reason: 'disabled', directiveKind: null };
  }

  const q = String(query || '');
  if (!q.trim()) {
    return { need: 'optional', source: 'unknown', reason: 'empty', directiveKind: null };
  }

  const info = assessInformationSource(q);
  if (info.source === 'web-research') {
    return {
      need: 'required',
      source: info.source,
      reason: info.reason,
      freshness: info.freshness,
      directiveKind: 'required',
    };
  }

  if (info.source === 'local-read' || info.source === 'local-research') {
    return {
      need: 'skip',
      source: info.source,
      reason: info.source,
      directiveKind: 'skip',
    };
  }

  if (info.source === 'model-knowledge') {
    return {
      need: 'skip',
      source: info.source,
      reason: 'stable-knowledge',
      directiveKind: 'skip',
    };
  }

  return { need: 'optional', source: 'unknown', reason: 'undecided', directiveKind: null };
}

/**
 * 据判定生成注入系统提示词的指令。optional / 关闭 → 空串(系统提示词字节不变)。
 * @param {object} assessment  assessSearchNeed 的返回
 * @param {object} [env]
 * @returns {string}
 */
function buildNecessityDirective(assessment, env) {
  if (!assessment || !isEnabled(env)) {
    return '';
  }
  if (assessment.directiveKind === 'skip') {
    if (assessment.source === 'local-read') {
      return [
        '[搜索必要性] 这个请求指向已知的本地文件或代码。',
        '请先用 Read 读取目标文件;需要定位时再用 Glob / Grep,不要自动联网搜索。',
        '只有本地资料不足、且用户明确允许外部查证时,才使用 WebSearch / WebFetch。',
      ].join('\n');
    }
    if (assessment.source === 'local-research') {
      return [
        '[搜索必要性] 这个请求需要调研本地项目,工具获取的是本地证据,不是联网数据。',
        '请用 Glob / Grep / Read 先查仓库、代码、配置、日志或报错,基于本地证据作答。',
        '不要自动联网搜索;只有本地证据不足、且用户明确允许外部查证时,才使用 WebSearch / WebFetch。',
      ].join('\n');
    }
    return [
      '[搜索必要性] 这个问题大概率你的知识库就能直接回答。',
      '请优先基于你已有的知识直接作答 —— 不要贸然联网搜索(搜索更慢,且劣质抓取结果可能把你带偏)。',
      '只有当你确实不确定、或答案可能在你的知识截止之后发生过变化时,才使用 WebSearch 核实。',
    ].join('\n');
  }
  if (assessment.directiveKind === 'required') {
    const fresh =
      assessment.freshness && assessment.freshness !== 'auto'
        ? `(时间窗口约为「${assessment.freshness}」,务必传 freshness)`
        : '(时效问题务必传 freshness)';
    return [
      '[搜索必要性] 这是时效性 / 需要实时信息的问题,你的记忆很可能已经过期。',
      `请先用 WebSearch 取回最新数据${fresh}再作答,不要仅凭记忆回答。`,
      '若搜索失败或无果,如实说明并标注「未能确证」,不要编造。',
    ].join('\n');
  }
  return '';
}

/**
 * 便捷封装(与 multimodalIntentRouter / clarificationCards 等路由签名对齐):一次性给出
 * directive + assessment。媒体输入(图 / 音 / 视 / 文档)不属于「该不该联网」的决策范畴,
 * 直接返回空指令交给其它路由。
 * @param {object} args
 * @param {string} args.text
 * @param {boolean} [args.hasMedia]
 * @param {string[]} [args.modes]   预留:意图模式(暂不参与判定,保持签名一致)
 * @param {object} [args.options]
 * @param {object} [args.env]
 * @returns {{ directive:string, assessment:(object|null) }}
 */
function routeSearchNecessity({ text, hasMedia = false, env } = {}) {
  if (!isEnabled(env)) {
    return { directive: '', assessment: null };
  }
  if (hasMedia) {
    return { directive: '', assessment: null };
  }
  const assessment = assessSearchNeed(text, { env });
  const directive = buildNecessityDirective(assessment, env);
  return { directive, assessment };
}

module.exports = {
  isEnabled,
  assessInformationSource,
  assessSearchNeed,
  buildNecessityDirective,
  routeSearchNecessity,
};
