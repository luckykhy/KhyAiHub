'use strict';

/**
 * eol.js — 行尾归一化：「生成产物是否漂移」的唯一口径
 *
 * 为什么需要这一份：本仓 .gitattributes 用 `* text=auto` 归一化，入库一律 LF；
 * 但 Windows 上 core.autocrlf=true 的 checkout 会把工作树里的文本文件落成 CRLF。
 * 于是「生成器产出（LF）」与「磁盘上落盘的（CRLF）」逐字节一比就判「产物过期」
 * —— 实测 core/scripts/docs/gen-rules-cards.js --check 在 Windows 上报 19 份假过期，
 * 而 check-rules-registry 把它当 error 抛出来，治理门禁整个变红，且改法是
 * 「重跑生成器」——重跑只会把 LF 写回磁盘，再被下一次 checkout 变回 CRLF，
 * 于是这盏红灯永远修不掉（每次都要人肉重跑一遍）。
 *
 * 这里要防的是「有人手改了内容」，不是「行尾风格」。所以比对前先归一化行尾，
 * 字节差异之外的一切内容差异照旧能被抓出来 —— 归一化只吃掉 CRLF↔LF 这一种差异。
 *
 * 口径：只把 CRLF 折成 LF，不动裸 CR（裸 CR 是老 Mac 行尾，属内容异常，
 * 不该被悄悄吃掉）。
 */

/** 行尾归一化：CRLF → LF。非字符串原样返回（让调用方的类型错误自己冒出来）。 */
function normalizeEol(text) {
  return typeof text === 'string' ? text.replace(/\r\n/g, '\n') : text;
}

/**
 * 两段文本在归一化行尾后是否相同 —— 生成产物漂移判定的唯一口径。
 * 内容差异一字不放过，行尾风格差异不算漂移。
 */
function sameContent(a, b) {
  return normalizeEol(a) === normalizeEol(b);
}

module.exports = { normalizeEol, sameContent };
