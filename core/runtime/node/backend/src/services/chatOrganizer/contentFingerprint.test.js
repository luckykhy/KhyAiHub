'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  fingerprintMessages,
  hammingDistanceHex,
  jaccard,
  normalizeText,
} = require('./contentFingerprint');

test('用户侧文本相同 → 指纹相同；助手回复不同 → 全文指纹不同', () => {
  const a = fingerprintMessages([
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好！' },
  ]);
  const b = fingerprintMessages([
    { role: 'user', content: ' 你好 ' },
    { role: 'assistant', content: '嗯' },
  ]);
  assert.equal(a.userDigest, b.userDigest);
  assert.notEqual(a.fullDigest, b.fullDigest);
});

test('SimHash 距离与 Jaccard 对相似文本给出近邻', () => {
  const a = fingerprintMessages([{ role: 'user', content: '测试一下模型是否正常' }]);
  const b = fingerprintMessages([{ role: 'user', content: '测试模型是否正常' }]);
  assert.ok(hammingDistanceHex(a.simhash, b.simhash) <= 12);
  assert.ok(jaccard(new Set(a.shingleSet), new Set(b.shingleSet)) > 0.4);
});

test('normalizeText 折叠空白、去零宽字符', () => {
  assert.equal(normalizeText('  A​  B  '), 'a b');
});
