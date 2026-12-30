#!/usr/bin/env node
/**
 * verify-archived-android.js — 仓外归档的 Android 签名产物校验入口。
 *
 *   node core/scripts/release/verify-archived-android.js                          # 用 KHY_ANDROID_ARCHIVE_HOME
 *   node core/scripts/release/verify-archived-android.js --archive <dir>          # 显式指定归档目录
 *   node core/scripts/release/verify-archived-android.js --signature             # 连带跑 apksigner 验签
 *
 * ## 为什么需要这个入口
 *
 * `dist/android` 里的签名 APK/AAB 是全仓唯一「删了不可重建」的产物：
 * 重建链（build-android.ps1）需要 flutter + gradle + 签名密钥，而签名密钥
 * 全仓仅一份且无外部备份 —— 本机重建链不可达。
 *
 * 于是它不能进白名单（clean.js 删了就永久没了），也不该留在仓里占体积。
 * 处置是**仓外归档**：产物移出仓库，仓内留本脚本作为校验入口 ——
 * 任何时候都能回答「那份 APK 还在吗、字节有没有被改过、签名还对不对」。
 *
 * ## 判据
 *
 * 逐文件比对归档清单（ARCHIVE-MANIFEST.json）里登记的 sha256：
 *   全部匹配 → exit 0；任一不匹配或缺失 → exit 1；
 *   归档目录未指定或不存在 → exit 2（不是「校验失败」，是「没找到可校验的东西」）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const argv = process.argv.slice(2);

function argValue(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
}

const archiveDir = argValue('--archive') || process.env.KHY_ANDROID_ARCHIVE_HOME || null;
const wantSignature = argv.includes('--signature');

if (!archiveDir) {
  console.error(
    '未指定归档目录：用 --archive <dir> 或设置 KHY_ANDROID_ARCHIVE_HOME。\n'
      + '  归档根：D:/Portable/2-tools/data/khyaihub-archive/dist-android/<日期>/',
  );
  process.exit(2);
}

const manifestPath = path.join(archiveDir, 'ARCHIVE-MANIFEST.json');
if (!fs.existsSync(manifestPath)) {
  console.error(`归档清单不存在：${manifestPath}（目录：${archiveDir}）`);
  process.exit(2);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const rows = [];
let failed = 0;

for (const f of manifest.files || []) {
  const p = path.join(archiveDir, f.name);
  if (!fs.existsSync(p)) {
    rows.push(`  ✗ ${f.name} — 文件缺失`);
    failed += 1;
    continue;
  }
  const digest = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  if (digest !== f.sha256) {
    rows.push(`  ✗ ${f.name} — sha256 不符（登记 ${f.sha256.slice(0, 16)}… 实测 ${digest.slice(0, 16)}…）`);
    failed += 1;
  } else {
    rows.push(`  ✓ ${f.name} — ${(f.bytes / 1048576).toFixed(1)} MB，sha256 一致`);
  }
}

let signatureNote = '（未跑验签：加 --signature，需要 apksigner + JDK）';
if (wantSignature) {
  const apk = path.join(archiveDir, 'app-release.apk');
  const r = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'core/scripts/release/verify-android-signature.js'), '--apk', apk],
    { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  signatureNote = `验签：${r.status === 0 ? '✅ 通过' : '❌ 失败（exit ' + r.status + '）'}\n${out.split('\n').slice(-6).join('\n')}`;
  if (r.status !== 0) failed += 1;
}

console.log(
  `归档校验：${archiveDir}\n`
    + `  原始落点：${manifest.originalPath}　归档于：${manifest.archivedAt}\n`
    + `  产物：${(manifest.files || []).length} 个\n`
    + rows.join('\n')
    + `\n${signatureNote}`,
);
console.log(failed === 0 ? '✅ 归档校验通过' : `❌ 归档校验失败：${failed} 项异常`);
process.exit(failed === 0 ? 0 : 1);
