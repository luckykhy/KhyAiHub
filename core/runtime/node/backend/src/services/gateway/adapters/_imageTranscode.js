'use strict';

/**
 * _imageTranscode.js — model-safe image transcoding fallback (ffmpeg-based).
 *
 * Vision APIs commonly reject HEIC/HEIF/TIFF/BMP/SVG and oversized images.
 * This converts such images to JPEG (downsizing oversized ones) using the
 * ffmpeg already required for video analysis — zero new npm dependency.
 *
 * Contract (best-effort, never throws):
 *   - Operates on the normalized image shape from _imageCompat:
 *       { base64, mimeType, dataUrl, url? }
 *   - When ffmpeg is absent, or a conversion fails, the ORIGINAL image is
 *     returned unchanged (transparent degradation — current behavior preserved).
 *   - url-only images (no base64 bytes) are left untouched (nothing to transcode).
 *   - Non-pixel fields the caller attached (e.g. _filePath) are preserved.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');

const _execFileAsync = promisify(execFile);

// Common, first-class photo formats that the major vision APIs (Anthropic /
// OpenAI) nonetheless do NOT accept as raw bytes — BMP and TIFF among them.
// These are legitimate photos; we transcode them to JPEG purely so the model
// endpoint will accept them, NOT because the format is exotic. Natively
// accepted formats (png / jpeg / webp / gif) are never touched here.
const _TRANSCODE_TO_JPEG_MIMES = new Set([
  'image/heic',
  'image/heif',
  'image/tiff',
  'image/x-tiff',
  'image/bmp',
  'image/x-ms-bmp', // BMP is a common photo format, just not API-accepted raw
  'image/svg+xml',
]);

// Re-encode (and downscale) any base64 image whose decoded size exceeds this,
// even for otherwise-accepted formats (png/jpeg/webp).
const _MAX_BYTES = 5 * 1024 * 1024; // 5 MB
const _MAX_DIM = 2048; // longest side after downscale (px)
const _FFMPEG_TIMEOUT_MS = 20_000;

const _EXT_BY_MIME = {
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/tiff': '.tiff',
  'image/x-tiff': '.tiff',
  'image/bmp': '.bmp',
  'image/x-ms-bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

let _ffmpeg; // cache: string path | null | undefined(uncached)

function _resolveFfmpeg() {
  if (_ffmpeg !== undefined) {
    return _ffmpeg;
  }
  try {
    const { searchExecutable } = require('../../../tools/platformUtils');
    _ffmpeg = searchExecutable('ffmpeg') || null;
  } catch {
    _ffmpeg = null;
  }
  return _ffmpeg;
}

// Test seam: reset the ffmpeg-detection cache between cases.
function _resetFfmpegCache() {
  _ffmpeg = undefined;
}

function _approxBytes(base64 = '') {
  // base64 decodes to ~3/4 of its character length.
  return Math.floor((String(base64).length * 3) / 4);
}

/**
 * 解析当前生效的字节上限。mediaBudget 门关 / 不可用 → 回退本模块的 5MB 字面量
 * （= 搬迁前的行为，逐字节兼容）。门开且配置没改 → 默认值就是同一个 5MB。
 * @param {object|null} budget mediaBudget.resolve() 的返回值
 * @returns {number} bytes
 */
function _resolveMaxBytes(budget) {
  if (budget && budget.enabled === true && Number.isFinite(budget.maxDecodedBytes)) {
    return budget.maxDecodedBytes;
  }
  return _MAX_BYTES;
}

/** 同上，解析最长边像素上限（mediaBudget 的 maxWidth/maxHeight）。 */
function _resolveMaxDim(budget) {
  if (budget && budget.enabled === true && Number.isFinite(budget.maxWidth)) {
    return Math.min(budget.maxWidth, Number.isFinite(budget.maxHeight) ? budget.maxHeight : budget.maxWidth);
  }
  return _MAX_DIM;
}

/**
 * 取本次调用的媒体预算。每次调用都解析（改配置不用重启）；门关 / 解析失败 → null
 * （调用方用本模块字面量，逐字节回退今日行为）。绝不抛。
 * @param {object} [opts] - { env, budget } ；budget 由调用方直接喂（测试/已解析过）
 */
function _resolveBudget(opts) {
  const o = opts || {};
  if (o.budget) {
    return o.budget;
  }
  try {
    const mb = require('../mediaBudget');
    return mb.resolve({ env: o.env || process.env });
  } catch {
    return null; // 叶子不可用 → 字面量
  }
}

function _needsTranscode(img, budget) {
  if (!img || !img.base64) {
    return false;
  } // url-only or empty → nothing to do
  const mime = String(img.mimeType || '').toLowerCase();
  if (_TRANSCODE_TO_JPEG_MIMES.has(mime)) {
    return true;
  }
  return _approxBytes(img.base64) > _resolveMaxBytes(budget);
}

async function _transcodeOne(img, ffmpegPath, budget) {
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-img-xcode-'));
    const inExt = _EXT_BY_MIME[String(img.mimeType || '').toLowerCase()] || '.img';
    const inPath = path.join(dir, `in${inExt}`);
    const outPath = path.join(dir, 'out.jpg');
    fs.writeFileSync(inPath, Buffer.from(img.base64, 'base64'));

    // Downscale-only (never upscale) to fit within maxDim × maxDim while
    // preserving aspect ratio, take a single frame, re-encode as JPEG.
    const maxDim = _resolveMaxDim(budget);
    const vf = `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`;
    await _execFileAsync(
      ffmpegPath,
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        inPath,
        '-frames:v',
        '1',
        '-vf',
        vf,
        '-f',
        'image2',
        outPath,
      ],
      { timeout: _FFMPEG_TIMEOUT_MS }
    );

    const buf = fs.readFileSync(outPath);
    if (!buf || buf.length === 0) {
      return null;
    }
    const base64 = buf.toString('base64');
    return {
      base64,
      mimeType: 'image/jpeg',
      dataUrl: `data:image/jpeg;base64,${base64}`,
    };
  } catch {
    return null; // fail-safe: caller keeps the original image
  } finally {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Transcode model-unfriendly / oversized images to JPEG when ffmpeg is present.
 *
 * 字节/像素上限改由 `mediaBudget` 解析（2026-11-26）：默认值与下面两个模块常量逐值
 * 相等，所以「门开但不改配置」与搬迁前逐字节一致；运营改配置即生效，不用重启。
 * 门关 / 叶子不可用 → 回落常量，逐字节回退今日行为。
 *
 * @param {Array<object>} images - normalized images ({ base64, mimeType, ... })
 * @param {object} [opts] - { env, budget }；budget 可直接喂已解析的预算（避免重复解析）
 * @returns {Promise<Array<object>>} same array shape; converted entries replaced,
 *          everything else (and the whole array on no-op) returned unchanged.
 */
async function transcodeImagesIfNeeded(images, opts = {}) {
  if (!Array.isArray(images) || images.length === 0) {
    return images;
  }
  const budget = _resolveBudget(opts);
  if (!images.some((img) => _needsTranscode(img, budget))) {
    return images;
  } // fast path

  const ffmpegPath = _resolveFfmpeg();
  if (!ffmpegPath) {
    return images;
  } // no ffmpeg → transparent degradation

  const out = [];
  for (const img of images) {
    if (!_needsTranscode(img, budget)) {
      out.push(img);
      continue;
    }
    const conv = await _transcodeOne(img, ffmpegPath, budget); // eslint-disable-line no-await-in-loop
    out.push(conv ? { ...img, ...conv } : img);
  }
  return out;
}

module.exports = {
  transcodeImagesIfNeeded,
  // test seams
  _needsTranscode,
  _resolveFfmpeg,
  _resetFfmpegCache,
  _transcodeOne,
  _resolveBudget,
  _resolveMaxBytes,
  _resolveMaxDim,
  _TRANSCODE_TO_JPEG_MIMES,
  _MAX_BYTES,
  _MAX_DIM,
};
