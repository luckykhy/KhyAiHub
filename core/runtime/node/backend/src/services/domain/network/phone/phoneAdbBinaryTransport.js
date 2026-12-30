'use strict';

const { spawn } = require('child_process');

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

function createAdbBinaryTransport(options = {}) {
  const adbExecutable = options.adbExecutable || 'adb';
  const spawnImpl = options.spawn || spawn;
  const defaultTimeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const defaultMaxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;

  function runBinary(args, runOptions = {}) {
    const argv = Array.isArray(args) ? args.map(String) : [];
    const timeoutMs = Number(runOptions.timeoutMs) > 0 ? Number(runOptions.timeoutMs) : defaultTimeoutMs;
    const maxBytes = Number(runOptions.maxBytes) > 0 ? Number(runOptions.maxBytes) : defaultMaxBytes;

    return new Promise((resolve) => {
      let child;
      let settled = false;
      let truncated = false;
      let aborted = false;
      let timedOut = false;
      const stdout = [];
      const stderr = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const controller = new AbortController();
      const externalSignal = runOptions.signal;
      const onAbort = () => {
        aborted = true;
        controller.abort();
      };
      if (externalSignal) {
        if (externalSignal.aborted) {
          onAbort();
        } else {
          externalSignal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
        resolve({ stderr: Buffer.concat(stderr).toString('utf8'), ...result });
      };
      const stop = (reason) => {
        if (reason === 'timeout') timedOut = true;
        if (reason === 'abort') aborted = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // The close/error event still settles the run.
        }
      };
      const timer = setTimeout(() => stop('timeout'), timeoutMs);

      try {
        child = spawnImpl(adbExecutable, argv, {
          windowsHide: true,
          signal: controller.signal,
          shell: false,
        });
      } catch (err) {
        finish({
          ok: false,
          code: null,
          stdout: Buffer.alloc(0),
          error: String((err && err.message) || err),
          truncated,
          aborted,
          timedOut,
        });
        return;
      }

      child.stdout.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = maxBytes - stdoutBytes;
        if (buf.length > remaining) {
          stdout.push(buf.subarray(0, Math.max(0, remaining)));
          stdoutBytes += Math.max(0, remaining);
          truncated = true;
          stop('limit');
          return;
        }
        stdout.push(buf);
        stdoutBytes += buf.length;
      });
      child.stderr.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        if (buf.length > remaining) {
          stderr.push(buf.subarray(0, Math.max(0, remaining)));
          stderrBytes += Math.max(0, remaining);
          truncated = true;
          return;
        }
        stderr.push(buf);
        stderrBytes += buf.length;
      });
      child.on('error', (err) => {
        finish({
          ok: false,
          code: null,
          stdout: Buffer.concat(stdout),
          error: String((err && err.message) || err),
          truncated,
          aborted,
          timedOut,
        });
      });
      child.on('close', (code) => {
        finish({
          ok: code === 0 && !truncated && !aborted && !timedOut,
          code,
          stdout: Buffer.concat(stdout),
          error: code === 0 ? '' : `adb exited with code ${code}`,
          truncated,
          aborted,
          timedOut,
        });
      });
    });
  }

  return { adbExecutable, runBinary };
}

module.exports = { createAdbBinaryTransport, DEFAULT_MAX_BYTES };
