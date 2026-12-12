'use strict';

// chunkLoadError.test.cjs — 懒加载分片失败判定（isChunkLoadError）
//
// 已发生的坑（2026-12-10）：应用运行期间重新构建 out/renderer，vite 把旧哈希
// 分片清掉，页面手里的 React.lazy URL 变成死链，界面报
//   Failed to fetch dynamically imported module: file:///…/ToolExecutionPanel-CkYRaSRu.js
// 当时错误卡只给「重试此区域」——重试拿同一个死 URL 再取一次，点多少次都回到
// 同一张卡。判定必须把这类失败认出来，才能改跳「重新加载界面」。
//
// 直接 import 真实模块（判定逻辑没有 JSX，可被 strip-types 剥离），而不是扫源码。
// Run: node --experimental-strip-types --test tests/chunkLoadError.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const { isChunkLoadError } = require('../src/renderer/components/ui/chunkLoadError.ts');

test('认出 Electron/Vite 下的分片失败文案（含截图里那句原文）', () => {
  const real =
    'Failed to fetch dynamically imported module: ' +
    'file:///D:/Portable/1-code/Khyaihub/apps/khyos-desktop/out/renderer/assets/ToolExecutionPanel-CkYRaSRu.js';
  assert.equal(isChunkLoadError(real), true, '截图里的原文必须被判为分片失败');
  assert.equal(
    isChunkLoadError('Failed to fetch dynamically imported module: file:///x/assets/a-123.js'),
    true
  );
});

test('顺带认下 Safari / webpack 两套同义文案', () => {
  assert.equal(isChunkLoadError('Importing a module script failed.'), true);
  assert.equal(isChunkLoadError('error loading dynamically imported module'), true);
  assert.equal(isChunkLoadError('ChunkLoadError: Loading chunk 42 failed.'), true);
});

test('普通渲染错误不能误判（否则会白白重载、丢掉用户输入）', () => {
  for (const msg of [
    "Cannot read properties of undefined (reading 'map')",
    'Minified React error #418',
    '模型列表读取超时：请查看导出日志排查 host 状态',
    '',
    'undefined',
  ]) {
    assert.equal(isChunkLoadError(msg), false, `误判：${JSON.stringify(msg)}`);
  }
});
