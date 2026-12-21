'use strict';

/**
 * testPhrases.js — 本地「测试用语」识别词典（纯函数，零网络、零 AI）。
 *
 * 任务书 §三.1 的硬约束：
 *   · 支持中英文 / 大小写 / 空格 / 常见标点变体；
 *   · **不能只按关键词包含判断** —— `你好，帮我改一下登录页` 是真实工作。
 *
 * 因此分两级：
 *   · strong：归一化后**整句命中**词典或整句模式（「你好」「只回复两个字：收到」
 *     「API 是否正常」）。只有这一级给满分权重。
 *   · weak：短句里出现测试词（≤24 字），只给低权重，必须与其他特征叠加才会
 *     进入建议队列。真实工作句通常带多轮/代码/附件，负权重会把分数压下去。
 *
 * 词典是可维护数据：新增短语只改本文件，不需要动分类逻辑。
 */

// 归一化后整句相等即命中（宁可漏判，不误判）。
const STRONG_PHRASES = new Set([
  '你好',
  '您好',
  '在吗',
  '在不在',
  'hi',
  'hey',
  'hello',
  'hellohello',
  'ping',
  'pong',
  'test',
  'testing',
  'testtest',
  '测试',
  '测试一下',
  '测试下',
  '测试一下api',
  '测试api',
  'api测试',
  'api是否正常',
  'api正常吗',
  'api是否可用',
  'api能用吗',
  'api恢复了吗',
  '模型测试',
  '测试模型',
  '测试模型是否正常',
  '模型是否正常',
  '模型是否可用',
  '模型能用吗',
  '请用一句话介绍你自己',
  '你好请用一句话介绍你自己',
  '您好请用一句话介绍你自己',
  '用一句话介绍你自己',
  '介绍你自己',
  '你是什么模型',
  '你是谁',
  'where',
  '收到',
  '回复收到',
  '只回复收到',
  '只回复一个字',
  '只回复两个字',
  '只回复两个字收到',
  '请回复一个字',
  '请回复两个字',
]);

// 整句模式（输入已归一化：无空格、无标点、小写）。锚定首尾，绝不包含匹配。
const STRONG_PATTERNS = [
  // 只回复「收到 / ok / 一个字」类
  /^(请|麻烦)?(只)?回复?(我)?(一|两|1|2)个字(收到|好的|ok|可用|可以|正常|成功)?$/,
  /^(请|麻烦)?(只)?回复?(我)?(收到|好的|ok|okay)$/,
  // 测试 + 目标 + 连通性
  /^(测试|test|检查|验证|确认)(一下|下)?(api|模型|接口|服务|网关|连接|网络)?(是否|能否|能不能|能|可以|还)?(正常|可用|恢复|响应|工作|在线|连通|活着)?$/,
  /^(api|模型|接口|服务|网关|连接|网络)(是否|能否|能不能|能|可以|还)?(正常|可用|恢复|响应|工作|在线|连通|活着)(吗|么|了)?$/,
  // 自我介绍类
  /^(请|帮我|麻烦)?(用一句话)?(介绍|说说)(一下)?你自己$/,
  /^(where|whereareyou|whoami)$/,
];

// 短句弱命中词：只有归一化长度 ≤ 24 才生效，且低权重。
const WEAK_MARKERS = [
  '测试',
  'test',
  'hello',
  '你好',
  '您好',
  '收到',
  'ping',
  'api是否',
  '模型是否',
  '接口是否',
  '是否正常',
  '是否可用',
];

const WEAK_MAX_LEN = 24;
const STRONG_MAX_LEN = 80;

/**
 * 归一化：去首尾空白、全角/半角标点、空白，转小写。
 * 仅用于**整句比较**与模式匹配，不做包含匹配。
 * @param {unknown} value
 * @returns {string}
 */
function normalizePhrase(value) {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value);
  return s
    .toLowerCase()
    // CLI 参数（`--model api/xxx`）是调用方式，不是提问内容：去掉后再整句比较，
    // 否则「只回复两个字：收到 --model …」永远匹配不上词典。
    .replace(/--[a-z][a-z0-9-]*(\s+\S+)?/g, '')
    .replace(/[\s　]+/g, '')
    .replace(/[，。、,.!！?？：:；;…·\-—_"'“”‘’()（）[\]【】<>《》/\\|~`@#$%^&*+=]/g, '');
}

/**
 * 识别一句用户文本里的测试用语。
 *
 * @param {unknown} text
 * @returns {{hit: boolean, level: 'none'|'weak'|'strong', phrase: string}}
 */
function detectTestPhrase(text) {
  const norm = normalizePhrase(text);
  if (!norm) {
    return { hit: false, level: 'none', phrase: '' };
  }
  if (norm.length > STRONG_MAX_LEN) {
    return { hit: false, level: 'none', phrase: '' };
  }
  if (STRONG_PHRASES.has(norm)) {
    return { hit: true, level: 'strong', phrase: norm };
  }
  for (const re of STRONG_PATTERNS) {
    if (re.test(norm)) {
      return { hit: true, level: 'strong', phrase: norm };
    }
  }
  if (norm.length <= WEAK_MAX_LEN) {
    const marker = WEAK_MARKERS.find((m) => norm.includes(m));
    if (marker) {
      return { hit: true, level: 'weak', phrase: marker };
    }
  }
  return { hit: false, level: 'none', phrase: '' };
}

/**
 * 在一组用户消息里找最强命中（先看首条，再扫全部）。
 * @param {string[]} userTexts
 * @returns {{hit: boolean, level: 'none'|'weak'|'strong', phrase: string, source: string}}
 */
function detectInUserTexts(userTexts) {
  const list = Array.isArray(userTexts) ? userTexts : [];
  let weak = null;
  for (let i = 0; i < list.length; i++) {
    const verdict = detectTestPhrase(list[i]);
    if (!verdict.hit) continue;
    if (verdict.level === 'strong') {
      return { ...verdict, source: i === 0 ? 'first' : 'later' };
    }
    if (!weak) weak = { ...verdict, source: i === 0 ? 'first' : 'later' };
  }
  return weak || { hit: false, level: 'none', phrase: '', source: '' };
}

module.exports = {
  detectTestPhrase,
  detectInUserTexts,
  normalizePhrase,
  STRONG_PHRASES,
  STRONG_PATTERNS,
  WEAK_MARKERS,
  WEAK_MAX_LEN,
  STRONG_MAX_LEN,
};
