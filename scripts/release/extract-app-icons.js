#!/usr/bin/env node
'use strict';

/**
 * extract-app-icons.js — 从桌面端唯一的 .ico 真源提取打包所需的 PNG。
 *
 * 为什么需要：electron-builder 的 mac/linux 图标要 PNG（或 icns），而仓库里只有
 * `apps/khyos-desktop/resources/icon/icon.ico`。多份图标各自手绘必然漂移，所以
 * 统一从 .ico 里取最大的 PNG 帧，产物入库、脚本保留以便随时重生成。
 *
 * 用法：
 *   node scripts/release/extract-app-icons.js [--check] [--out <file>]
 *   --check  只校验已入库的 PNG 与从 .ico 提取的结果一致（CI 用），不写文件。
 *
 * ICO 格式（PNG 帧）：6 字节头（reserved=0, type=1, count），随后每条 16 字节目录项
 * （width, height, colors, reserved, planes, bitCount, bytesInRes, imageOffset）。
 * 256x256 及以上的帧通常直接内嵌 PNG 数据，按目录项偏移整段取出即可，无需解码 BMP。
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const icoPath = path.join(repoRoot, 'apps', 'khyos-desktop', 'resources', 'icon', 'icon.ico');
const defaultOut = path.join(repoRoot, 'apps', 'khyos-desktop', 'resources', 'icon', 'icon.png');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function largestPngFrame(buf) {
  if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) {
    throw new Error(`不是合法的 ICO 文件：${icoPath}`);
  }
  const count = buf.readUInt16LE(4);
  let best = null;
  for (let i = 0; i < count; i += 1) {
    const off = 6 + i * 16;
    if (off + 16 > buf.length) break;
    const width = buf.readUInt8(off) || 256;
    const height = buf.readUInt8(off + 1) || 256;
    const bytes = buf.readUInt32LE(off + 8);
    const imageOffset = buf.readUInt32LE(off + 12);
    if (!bytes || imageOffset + bytes > buf.length) continue;
    const payload = buf.subarray(imageOffset, imageOffset + bytes);
    if (!payload.subarray(0, 8).equals(PNG_SIGNATURE)) continue;
    const area = width * height;
    if (!best || area > best.area) best = { area, width, height, payload };
  }
  return best;
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const outIdx = args.indexOf('--out');
  const out = outIdx >= 0 && args[outIdx + 1] ? path.resolve(args[outIdx + 1]) : defaultOut;

  const frame = largestPngFrame(fs.readFileSync(icoPath));
  if (!frame) {
    throw new Error(`ICO 中没有内嵌 PNG 帧，无法提取：${icoPath}`);
  }

  if (check) {
    if (!fs.existsSync(out)) throw new Error(`缺少已入库的图标：${path.relative(repoRoot, out)}`);
    if (!fs.readFileSync(out).equals(frame.payload)) {
      throw new Error(`已入库的图标与 .ico 真源不一致，请重新运行本脚本：${path.relative(repoRoot, out)}`);
    }
    console.log(`[app-icons] ✓ ${path.relative(repoRoot, out)} 与 .ico 真源一致（${frame.width}x${frame.height}）`);
    return;
  }

  fs.writeFileSync(out, frame.payload);
  console.log(`[app-icons] 已写出 ${path.relative(repoRoot, out)}（${frame.width}x${frame.height}, ${frame.payload.length} 字节）`);
}

try {
  main();
} catch (err) {
  console.error(`[app-icons] ✗ ${String((err && err.message) || err)}`);
  process.exit(1);
}
