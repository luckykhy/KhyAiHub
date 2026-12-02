'use strict';

/**
 * mediaBudgetWiring.test.js — 媒体预算**接进网关**的契约（node:test）。
 *
 * 对应判据 C：「单请求图片数量上限生效（超出即按既定降级路径处理，不是直接失败）」。
 *
 * 叶子层（mediaBudget.js）的自测在 src/services/gateway/mediaBudget.test.js；
 * 本文件锁的是**接线**这一层：
 *   ① 封顶之后，既有的 OCR 覆盖率告诫必须说出真相（用户给了 N 张、只发了前 K 张），
 *      否则就是「静默截断 reads as covered everything」。
 *   ② `_imageTranscode` 的字节/像素上限必须经 mediaBudget 取（门关 → 字面量），
 *      否则「统一入口」只是一句注释。
 *   ③ 两处接线在源码里真实存在（源码形状锁）——这个仓已有同款范式。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SRC = path.resolve(__dirname, '../../src');

const mb = require(path.join(SRC, 'services/gateway/mediaBudget.js'));
const cov = require(path.join(SRC, 'services/gateway/ocrCoverageNotice.js'));
const xcode = require(path.join(SRC, 'services/gateway/adapters/_imageTranscode.js'));

function mkImages(n) {
  return Array.from({ length: n }, (_, i) => ({ base64: `b64-${i}`, mimeType: 'image/png' }));
}

// ── ① 封顶 → 覆盖率告诫说出真相 ────────────────────────────────────────────
test('① 封顶 25→20：告诫必须报「共 25 张、仅识别前 20、另有 5 张未识别」', () => {
  const budget = mb.resolve({ env: {}, config: { maxImages: 20 } });
  const capped = mb.capImages(mkImages(25), budget);
  assert.equal(capped.capped, true);
  assert.equal(capped.kept, 20);
  assert.equal(capped.dropped.length, 5);

  // 接线处的口径：totalImages 用**用户原始张数**，maxImages 用预算上限
  const c = cov.computeCoverage({
    totalImages: capped.total,
    ocrTextCount: capped.kept, // 假设留下的都读出了文字
    maxImages: budget.maxImages,
  });
  assert.equal(c.total, 25);
  assert.equal(c.cap, 20);
  assert.equal(c.attempted, 20);
  assert.equal(c.omitted, 5, '被封顶丢掉的 5 张必须计入 omitted');

  const notice = cov.buildCoverageNotice({
    totalImages: capped.total,
    ocrTextCount: capped.kept,
    maxImages: budget.maxImages,
  });
  assert.ok(notice, '有覆盖缺口就必须告诫');
  assert.ok(notice.includes('25'), notice);
  assert.ok(notice.includes('20'), notice);
  assert.ok(notice.includes('5 张未做识别'), notice);
});

test('① 反证：若把 totalImages 写成封顶后的张数，告诫会谎报「全覆盖」', () => {
  // 这条钉住「为什么接线处必须传 mediaCap.total」——传封顶后的数，
  // computeCoverage 会认为 omitted=0，告诫直接不注入，模型以为看到了全部。
  const budget = mb.resolve({ env: {}, config: { maxImages: 20 } });
  const capped = mb.capImages(mkImages(25), budget);
  const wrong = cov.computeCoverage({
    totalImages: capped.images.length, // ← 错的写法
    ocrTextCount: capped.kept,
    maxImages: budget.maxImages,
  });
  assert.equal(wrong.omitted, 0, '错的写法会让丢弃数消失');
  assert.equal(
    cov.buildCoverageNotice({
      totalImages: capped.images.length,
      ocrTextCount: capped.kept,
      maxImages: budget.maxImages,
    }),
    null,
    '错的写法连告诫都不注入 —— 正是要防的「静默截断 reads as covered everything」'
  );
});

test('① 未超限 → 不封顶、不告诫（逐字节回退）', () => {
  const budget = mb.resolve({ env: {}, config: { maxImages: 20 } });
  const capped = mb.capImages(mkImages(3), budget);
  assert.equal(capped.capped, false);
  const notice = cov.buildCoverageNotice({
    totalImages: capped.total,
    ocrTextCount: 3,
    maxImages: budget.maxImages,
  });
  assert.equal(notice, null, '无缺口不得误报');
});

// ── ② _imageTranscode 的上限经 mediaBudget ─────────────────────────────────
test('② 门关 → _resolveMaxBytes/_resolveMaxDim 回落模块字面量（逐字节兼容）', () => {
  assert.equal(xcode._resolveMaxBytes(null), xcode._MAX_BYTES);
  assert.equal(xcode._resolveMaxDim(null), xcode._MAX_DIM);
  assert.equal(xcode._resolveMaxBytes({ enabled: false }), xcode._MAX_BYTES);
  assert.equal(xcode._resolveMaxDim({ enabled: false }), xcode._MAX_DIM);
});

test('② 门开 + 配置值 → 用配置值', () => {
  const budget = { enabled: true, maxDecodedBytes: 1234, maxWidth: 800, maxHeight: 600 };
  assert.equal(xcode._resolveMaxBytes(budget), 1234);
  // maxDim 取宽高较小者（ffmpeg 的 min() 表达式只需要一个数）
  assert.equal(xcode._resolveMaxDim(budget), 600);
  assert.equal(xcode._resolveMaxDim({ enabled: true, maxWidth: 900, maxHeight: 1200 }), 900);
});

test('② 门开但用默认配置 → 与字面量逐值相等（打开开关不改行为）', () => {
  const budget = mb.resolve({
    env: {},
    configPath: path.join(os.tmpdir(), 'definitely-absent-media-budget.json'),
  });
  assert.equal(budget.enabled, true);
  assert.equal(xcode._resolveMaxBytes(budget), xcode._MAX_BYTES);
  assert.equal(xcode._resolveMaxDim(budget), xcode._MAX_DIM);
});

test('② no-op 快路仍返回同一数组引用（无回归）', async () => {
  const input = [{ base64: 'x', mimeType: 'image/png' }];
  const out = await xcode.transcodeImagesIfNeeded(input);
  assert.strictEqual(out, input);
});

test('② 非法的 budget 不抛、回落字面量', () => {
  assert.doesNotThrow(() => xcode._resolveMaxBytes({ enabled: true, maxDecodedBytes: 'abc' }));
  assert.equal(xcode._resolveMaxBytes({ enabled: true, maxDecodedBytes: 'abc' }), xcode._MAX_BYTES);
});

// ── ③ 源码形状锁：两处接线真实存在 ─────────────────────────────────────────
function readSrc(rel) {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

test('③ aiGatewayGenerateMethod 里有数量封顶 + mediaCap 供电覆盖率告诫', () => {
  const src = readSrc('services/gateway/aiGatewayGenerateMethod.js');
  assert.ok(/require\('\.\/mediaBudget'\)/.test(src), '必须 require mediaBudget');
  assert.ok(/mb\.capImages\(/.test(src), '必须调 capImages 做数量封顶');
  assert.ok(/mediaCap = \{/.test(src), '必须把封顶事实记进 mediaCap');
  assert.ok(
    /totalImages: mediaCap/.test(src),
    '覆盖率告诫的 totalImages 必须优先取 mediaCap.total（用户原始张数）'
  );
  assert.ok(
    /maxImages: mediaCap/.test(src),
    '覆盖率告诫的 maxImages 必须优先取 mediaCap.maxImages'
  );
});

test('③ _imageTranscode 的字节/像素上限经 mediaBudget（不是硬编码）', () => {
  const src = readSrc('services/gateway/adapters/_imageTranscode.js');
  assert.ok(/require\('\.\.\/mediaBudget'\)/.test(src), '必须 require mediaBudget');
  assert.ok(/_resolveMaxBytes\(budget\)/.test(src), '字节上限必须经 _resolveMaxBytes(budget)');
  assert.ok(/_resolveMaxDim\(budget\)/.test(src), '像素上限必须经 _resolveMaxDim(budget)');
});

test('③ 首包看门狗接到 race 臂 + onChunk，且「已输出不重试」接到重试缝', () => {
  const src = readSrc('services/gateway/aiGatewayGenerateMethod.js');
  // 首包看门狗：创建、挂臂、onChunk 标记、finally 停止
  assert.ok(/createFirstByteTimeout\(\{/.test(src), '必须创建首包看门狗');
  assert.ok(
    /firstByte \? firstByte\.timeoutPromise : null/.test(src),
    '必须把首包 promise 挂进 race 臂'
  );
  assert.ok(/firstByte\.markFirstByte\(\)/.test(src), 'onChunk 必须标记首包已到');
  assert.ok(/firstByte\.stop\(\)/.test(src), 'finally 必须停掉看门狗');
  // _buildAdapterRaceArms 接受第四个可选参数
  assert.ok(
    /function _buildAdapterRaceArms\(adapterPromise, timeoutPromise, attemptSignal, firstBytePromise\)/.test(
      src
    ),
    '_buildAdapterRaceArms 必须接受可选的 firstBytePromise'
  );
  // 已输出不重试
  assert.ok(/_shouldFailWithoutRetry\(\{/.test(src), '重试缝必须调用 shouldFailWithoutRetry');
  assert.ok(
    /!_noRetryAfterOutput\.skipRetry/.test(src),
    'skipRetry 必须真的挡住同适配器重试'
  );
  // attemptSawVisibleOutput 必须在适配器层声明（两个兄弟循环都读得到）
  const lines = src.split('\n');
  const declLine = lines.findIndex((l) => /let attemptSawVisibleOutput/.test(l));
  assert.ok(declLine > 0, 'attemptSawVisibleOutput 必须被声明');
  const firstWrite = lines.findIndex((l) => /attemptSawVisibleOutput = true/.test(l));
  assert.ok(declLine < firstWrite, '声明必须早于第一次写入（否则运行时 ReferenceError）');
});
