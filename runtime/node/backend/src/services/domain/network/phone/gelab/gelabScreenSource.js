'use strict';

const crypto = require('crypto');
const { createAdbBinaryTransport } = require('../phoneAdbBinaryTransport');
const { resolveAdbExecutableProbed, resolvePhoneBridgeConfig } = require('../phoneBridgeConfig');
const { buildAdbArgv } = require('../phoneBridgePolicy');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parsePngGeometry(png) {
  if (!Buffer.isBuffer(png) || png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  if (png.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (!width || !height || width > 8192 || height > 8192) return null;
  return { width, height };
}

function createGelabScreenSource(options = {}) {
  const env = options.env || process.env;
  const serial = String(options.serial || env.KHY_PHONE_BRIDGE_SERIAL || '').trim();
  if (!serial) {
    throw new Error('device_serial_required: 请显式传入 serial 或设置 KHY_PHONE_BRIDGE_SERIAL；不会猜测设备。');
  }
  const config = resolvePhoneBridgeConfig({ ...env, KHY_PHONE_BRIDGE_SERIAL: serial });
  const transport = options.transport || createAdbBinaryTransport({
    adbExecutable: resolveAdbExecutableProbed(env),
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    spawn: options.spawn,
  });
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 16 * 1024 * 1024;
  const minBytes = Number(options.minBytes) > 0 ? Number(options.minBytes) : 2048;
  const retries = Number.isInteger(options.retries) ? Math.max(0, options.retries) : 2;
  const settleDelayMs = Number(options.settleDelayMs) >= 0 ? Number(options.settleDelayMs) : 0;
  const sleep = options.sleep || ((ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.code = 'aborted';
      reject(err);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('aborted');
      err.code = 'aborted';
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  }));

  async function run(args, runOptions = {}) {
    const result = await transport.runBinary(buildAdbArgv(config, args), {
      timeoutMs: options.timeoutMs,
      maxBytes,
      signal: runOptions.signal,
    });
    if (!result.ok) {
      const err = new Error(result.error || result.stderr || 'ADB 命令失败');
      err.code = result.timedOut ? 'adb_timeout' : result.aborted ? 'aborted' : 'adb_failed';
      err.result = result;
      throw err;
    }
    return result.stdout;
  }

  async function capture(runOptions = {}) {
    if (settleDelayMs > 0) await sleep(settleDelayMs, runOptions.signal);
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const png = await run(['exec-out', 'screencap', '-p'], runOptions);
        const geometry = parsePngGeometry(png);
        if (png.length < minBytes || !geometry) {
          throw new Error(`screencap 返回无效 PNG（${png.length} bytes）`);
        }
        return {
          frameId: crypto.createHash('sha256').update(png).digest('hex'),
          capturedAt: Date.now(),
          mimeType: 'image/png',
          png,
          ...geometry,
        };
      } catch (err) {
        lastError = err;
        if (err.code === 'aborted' || runOptions.signal?.aborted) throw err;
      }
    }
    lastError.code = lastError.code === 'adb_timeout' ? 'screencap_timeout' : 'screencap_failed';
    throw lastError;
  }

  async function listApps(runOptions = {}) {
    const output = (await run(['shell', 'pm', 'list', 'packages'], runOptions)).toString('utf8');
    return output
      .split(/\r?\n/)
      .map((line) => line.trim().match(/^package:([^\s]+)$/)?.[1])
      .filter(Boolean)
      .sort()
      .map((packageName) => ({ package: packageName, label: packageName }));
  }

  return { serial, capture, listApps };
}

module.exports = { createGelabScreenSource, parsePngGeometry, PNG_SIGNATURE };
