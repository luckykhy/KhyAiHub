/**
 * ocrPromptNotices.js — OCR 兜底「诚实轴」prompt 追加器家族（7 条正交轴）
 *
 * 2026-11-25 从 services/gateway/aiGatewayGenerateMethod.js 原样搬出
 * （P0-B 拆巨石：该文件 7,611 行，是 R2b 存量巨石）。
 *
 * **只搬移，不改逻辑**：7 个函数体与搬前逐字节等价（含全部注释与 fail-soft 语义）。
 * 原文件改为按原名 import 回来，既有调用点一个字都没改。
 *
 * 七条正交的诚实轴（前六条「条件型」，第七条「成功路径披露型」）：
 *   准确性  _appendOcrLowConfidenceCaveat  低置信字可能误识/漏识
 *   完整性  _appendOcrCoverageNotice       超单次上限/读不出文字的图不在注入文本里
 *   单图内  _appendOcrTruncationNotice     稠密图 OCR 全文超 maxChars 被截断
 *   语言    _appendOcrLanguageNotice        请求的语言包缺 traineddata 被静默窄化
 *   方向    _appendOcrOrientationNotice     文本取自被自动旋正的图像（纠正型）
 *   分辨率  _appendOcrResolutionNotice     文本取自被自动放大的低分辨率图（纠正型）
 *   披露    _appendOcrUsageDisclosure       OCR 成功路径上要求模型向用户说明用了 OCR
 *
 * 每条都是「薄壳 + 懒 require 叶子 + fail-soft」：叶子不可用 / 门关 / 无信号 →
 * 原样返回 prompt，逐字节回退历史行为，绝不抛。单一真源在各 ocr*Notice 叶子里。
 *
 * @module services/gateway/ocrPromptNotices
 */
'use strict';

// 让纯文本模型知道这些字可能误识/漏识、别当铁定事实。单一真源 gateway/ocrConfidenceCaveat
// (门 KHY_OCR_LOW_CONFIDENCE_CAVEAT default-on)。ocrDetails 为 extractImageOcrDetails 明细数组;
// 无正向低置信信号 / 门关 / 叶子不可用 → 原样返回 prompt,逐字节回退。fail-soft:绝不抛。
function _appendOcrLowConfidenceCaveat(prompt, ocrDetails) {
  try {
    const cc = require('./ocrConfidenceCaveat');
    const low = cc.countLowConfidence(ocrDetails);
    const total = Array.isArray(ocrDetails) ? ocrDetails.length : 0;
    const caveat = cc.buildLowConfidenceCaveat({ count: low, total, env: process.env });
    if (caveat) {
      return `${prompt || ''}\n\n${caveat}`;
    }
  } catch {
    /* 叶子不可用 → 保持原 prompt */
  }
  return prompt;
}

// OCR 兜底「覆盖率」诚实告诫:上述 OCR 文本可能并未覆盖全部输入图片 —— 超单次上限(maxImages)
// 被静默丢弃的图、或已尝试却读不出文字的图,都不在注入文本里。若有这种覆盖缺口,追加一句诚实
// 告诫,别让文本模型默认「已看到所有图片」。单一真源 gateway/ocrCoverageNotice(门
// KHY_OCR_COVERAGE_NOTICE default-on)。与 _appendOcrLowConfidenceCaveat(准确性)正交,本条管
// 完整性。totalImages=本次输入图片总数,ocrTextCount=成功提取到文字的图片数,maxImages=单次上限。
// 无覆盖缺口 / 门关 / 叶子不可用 → 原样返回 prompt,逐字节回退。fail-soft:绝不抛。
function _appendOcrCoverageNotice(prompt, { totalImages, ocrTextCount, maxImages } = {}) {
  try {
    const cn = require('./ocrCoverageNotice');
    const notice = cn.buildCoverageNotice({
      totalImages,
      ocrTextCount,
      maxImages,
      env: process.env,
    });
    if (notice) {
      return `${prompt || ''}\n\n${notice}`;
    }
  } catch {
    /* 叶子不可用 → 保持原 prompt */
  }
  return prompt;
}

// OCR 兜底「单图内文本完整性」诚实告诫:某张稠密图片的 OCR 全文超过 maxChars 被截断(只保留前
// 一部分、尾部丢弃)时,追加一句诚实告诫,别让文本模型把残缺文本当完整依据。单一真源
// gateway/ocrTruncationNotice(门 KHY_OCR_TRUNCATION_NOTICE default-on)。与准确性(低置信)、
// 覆盖率(跨图完整性)两条正交,本条管单图内文本完整性。ocrDetails 为 extractImageOcrDetails
// 明细数组,据其 truncated 标志计数。无截断 / 门关 / 叶子不可用 → 原样返回 prompt。fail-soft:绝不抛。
function _appendOcrTruncationNotice(prompt, ocrDetails) {
  try {
    const tn = require('./ocrTruncationNotice');
    const count = tn.countTruncated(ocrDetails);
    const total = Array.isArray(ocrDetails) ? ocrDetails.length : 0;
    const notice = tn.buildTruncationNotice({ count, total, env: process.env });
    if (notice) {
      return `${prompt || ''}\n\n${notice}`;
    }
  } catch {
    /* 叶子不可用 → 保持原 prompt */
  }
  return prompt;
}

// OCR 兜底「语言包可用性」诚实告诫:khy 请求的 OCR 语言(如 chi_sim+eng)在本机缺 traineddata 时被
// 静默窄化成子集,被丢弃语言的文字根本无法识别。若检测到有语言被丢弃(requestedLang 含、effective
// lang 不含),追加一句诚实告诫,别让文本模型把英文模型对中文图的乱码转写当权威。单一真源
// gateway/ocrLanguageNotice(门 KHY_OCR_LANGUAGE_NOTICE default-on)。与准确性、覆盖率、单图截断三条
// 正交,本条管语言包可用性——直击「没有识图模型下准确识别图片」。无丢弃 / 门关 / 叶子不可用 →
// 原样返回 prompt,逐字节回退。fail-soft:绝不抛。
function _appendOcrLanguageNotice(prompt, ocrDetails) {
  try {
    const ln = require('./ocrLanguageNotice');
    const dropped = ln.computeDroppedLangs(ocrDetails);
    const notice = ln.buildLanguageNotice({ dropped, env: process.env });
    if (notice) {
      return `${prompt || ''}\n\n${notice}`;
    }
  } catch {
    /* 叶子不可用 → 保持原 prompt */
  }
  return prompt;
}

// OCR 兜底「图片方向自动校正」诚实告诫 —— 唯一的「纠正型」轴(与前四条「披露型」正交)。
// docHelper 侧:正向读取很弱(侧拍照片读出置信度不低的乱码)时暴力试 90/180/270 取最优,把文字
// 真正复原并盖 orientationCorrected=角度。本函数把「文本取自被自动旋正的图像」这一事实告知模型,
// 保持透明。单一真源 gateway/ocrOrientationNotice(门 KHY_OCR_AUTO_ORIENT default-on,同门同时控
// docHelper 纠正与本告诫)。门关 → docHelper 不旋转 → 无 orientationCorrected>0 数据 → 返回 null,
// 逐字节回退。fail-soft:绝不抛。直击「没有识图模型下准确识别图片」——尤其是被旋转的图。
function _appendOcrOrientationNotice(prompt, ocrDetails) {
  try {
    const on = require('./ocrOrientationNotice');
    const corrected = on.computeCorrectedOrientations(ocrDetails);
    const notice = on.buildOrientationNotice({ corrected, env: process.env });
    if (notice) {
      return `${prompt || ''}\n\n${notice}`;
    }
  } catch {
    /* 叶子不可用 → 保持原 prompt */
  }
  return prompt;
}

// OCR 兜底第六条正交诚实轴(第二条「纠正型」)——低分辨率图片自动放大。docHelper 在纯文本模型 OCR
// 路径上,若图片过小/低分辨率导致原尺寸读取失败或低置信,会暴力尝试 2×/3×/4× 放大、取置信度最高的
// 可读结果真正复原文字并盖 upscaledFactor=倍数。本函数把「文本取自被自动放大的低分辨率图像」告知
// 模型,保持透明。单一真源 gateway/ocrResolutionNotice(门 KHY_OCR_UPSCALE default-on,同门同时控
// docHelper 放大与本告诫)。门关 → docHelper 不放大 → 无 upscaledFactor>1 数据 → 返回 null,逐字节
// 回退。fail-soft:绝不抛。直击「没有识图模型下准确识别图片」——尤其是分辨率过低的小图。
function _appendOcrResolutionNotice(prompt, ocrDetails) {
  try {
    const rn = require('./ocrResolutionNotice');
    const upscaled = rn.computeUpscaledFactors(ocrDetails);
    const notice = rn.buildResolutionNotice({ upscaled, env: process.env });
    if (notice) {
      return `${prompt || ''}\n\n${notice}`;
    }
  } catch {
    /* 叶子不可用 → 保持原 prompt */
  }
  return prompt;
}

// OCR 兜底「使用 OCR 透明告知」—— OCR **成功路径**上的用户可见披露(与上面六条**条件型**诚实轴正交)。
// 上面六条只在 OCR 结果有缺陷(低置信/超上限/截断/语言窄化/旋正/放大)时才触发;OCR **干净成功**时
// 一条都不触发,注入 prompt 的只剩一个面向**模型**的「以下为图片 OCR 识别文本,请据此作答」头——它让
// 模型据 OCR 文本作答,却从不要求模型**告诉用户**这段内容经 OCR 读取而非原生看图 → 模型像亲眼看图般
// 作答,用户全程不知用了 OCR。本函数在 OCR 成功注入文本后**无条件**追加一句面向模型的指令,要求它用
// 一句自然、简短的话向用户明确说明「本次图片内容是通过 OCR 文字识别读取的」——无感但明显。单一真源
// gateway/ocrUsageNotice(门 KHY_OCR_USAGE_DISCLOSURE default-on)。门关/叶子不可用 → 原样返回 prompt,
// 逐字节回退历史「据 OCR 作答但不向用户披露」行为。fail-soft:绝不抛。count = 成功提取 OCR 文本的图片数。
function _appendOcrUsageDisclosure(prompt, { count } = {}) {
  try {
    const un = require('./ocrUsageNotice');
    const notice = un.buildUsageDisclosure({ count, env: process.env });
    if (notice) {
      return `${prompt || ''}\n\n${notice}`;
    }
  } catch {
    /* 叶子不可用 → 保持原 prompt */
  }
  return prompt;
}

module.exports = {
  _appendOcrLowConfidenceCaveat,
  _appendOcrCoverageNotice,
  _appendOcrTruncationNotice,
  _appendOcrLanguageNotice,
  _appendOcrOrientationNotice,
  _appendOcrResolutionNotice,
  _appendOcrUsageDisclosure,
};
