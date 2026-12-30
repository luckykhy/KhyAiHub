#!/usr/bin/env node
'use strict';

/**
 * visual-calibrate.js — 阈值标定的样本采集与回填入口（T-V12）。
 *
 * 输入：dataHome/visualControl/calibration/samples.jsonl（每行 {"score":…, "label":0|1}，
 * 由已审批执行线在验收时追加；也可 --samples <file> 覆盖）。
 * 行为：
 *   - 样本 <200：拒绝回填，打印 {ok:false} 并 exit 0（未跑够不算失败，但必须诚实）；
 *   - 样本够：输出 ROC/PR 读数 + 推荐阈值，写 dataHome/visualControl/calibration/calibration.json。
 *
 * 不自动改 thresholds.js —— 回填是人的决定（与 PROCESS-008 毕业同一纪律）。
 */

const fs = require('fs');
const path = require('path');
const { getDataDir } = require('../src/utils/dataHome');
const { calibrate, MIN_SAMPLES } = require('../src/services/domain/visualControl/calibration');

function argValue(args, name) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const args = process.argv.slice(2);
const dir = getDataDir('visualControl', 'calibration');
const samplesFile = argValue(args, 'samples') || path.join(dir, 'samples.jsonl');

const samples = [];
try {
  const text = fs.readFileSync(samplesFile, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      samples.push(JSON.parse(s));
    } catch {
      /* 坏行跳过，留计数 */
    }
  }
} catch {
  /* 文件不存在 = 0 样本 */
}

const result = calibrate(samples);
const out = { samplesFile, ...result };
if (result.ok) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'calibration.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
  out.calibrationFile = path.join(dir, 'calibration.json');
} else {
  out.minSamples = MIN_SAMPLES;
}
console.log(JSON.stringify(out, null, 2));
