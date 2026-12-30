'use strict';

/**
 * protocolMatrix.e2e — 4 inbound protocols × 4 outbound wire formats.
 *
 * Each outbound format runs in its own child process: the relay adapter keeps
 * per-process endpoint / availability state, and a real deployment configures
 * one upstream per gateway anyway. The child asserts the full path for all four
 * inbound protocols plus streaming, count-token and protocol-shaped errors.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const CHILD = path.join(__dirname, 'protocolMatrixCase.js');

describe('4 inbound × 4 outbound matrix', () => {
  for (const outbound of ['openai', 'anthropic', 'responses', 'gemini']) {
    test(`${outbound} outbound`, () => {
      const run = spawnSync(process.execPath, [CHILD, outbound], {
        encoding: 'utf8',
        timeout: 120000,
        env: process.env,
      });
      const stdout = String(run.stdout || '').trim();
      if (run.status !== 0) {
        assert.fail(
          `matrix "${outbound}" failed (status=${run.status})\n` +
            `stdout: ${stdout.slice(-2000)}\n` +
            `stderr: ${String(run.stderr || '').slice(-2000)}`
        );
      }
      const summary = JSON.parse(stdout.split('\n').filter(Boolean).pop());
      assert.equal(summary.ok, true);
      assert.equal(
        summary.results.filter((r) => r.ok).length,
        4,
        JSON.stringify(summary.results)
      );
    });
  }
});
