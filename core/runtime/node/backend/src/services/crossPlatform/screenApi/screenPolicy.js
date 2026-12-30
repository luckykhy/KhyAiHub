'use strict';

/**
 * Pure sensitive-screen policy shared by the screen_api planner, runner and
 * tests. Mirrors the Kotlin guard (ScreenActionPolicy.kt) so the two layers
 * cannot drift into "planner permits, executor blocks" confusion.
 */

const SENSITIVE_PACKAGE_TOKENS = Object.freeze([
  'bank', 'banking', 'pay', 'payment', 'wallet', 'alipay', 'unionpay',
  'psbc', 'cmb', 'icbc', 'ccb', 'abchina', 'boc', 'citic', 'spdb',
  'cib', 'pingan', 'securities', 'broker', 'futures', 'stock',
  'trading', 'eastmoney', 'guosen', 'htsc', 'citics', 'swhysc', '10jqka',
]);

const CREDENTIAL_RE = /(password|passwd|pwd|passcode|otp|one[- ]?time|verification code|verify code|authenticator|credit card|cvv|密码|验证码|校验码|动态码|口令|支付密码|交易密码)/i;

function isSensitivePackage(pkg) {
  const lower = String(pkg || '').trim().toLowerCase();
  if (!lower) return false;
  return SENSITIVE_PACKAGE_TOKENS.some((token) => lower.includes(token));
}

function isCredentialText(...values) {
  return values.some((value) => typeof value === 'string' && value.trim() && CREDENTIAL_RE.test(value));
}

function isCredentialNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.password === true) return true;
  const looksEditable = node.editable === true || /EditText/i.test(String(node.className || ''));
  if (!looksEditable) return false;
  return isCredentialText(node.text, node.contentDescription, node.viewIdResourceName, node.ref);
}

module.exports = {
  SENSITIVE_PACKAGE_TOKENS,
  CREDENTIAL_RE,
  isSensitivePackage,
  isCredentialText,
  isCredentialNode,
};
