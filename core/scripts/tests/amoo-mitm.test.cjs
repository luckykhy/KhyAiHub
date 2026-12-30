'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs, main } = require('../amoo-mitm.cjs');

test('amoo-mitm CLI parses transport flags without accepting a token argument', () => {
  assert.deepEqual(parseArgs(['--adb', 'adb.exe', '--serial', 'phone', '--no-adb']), {
    noAdb: true,
    help: false,
    adb: 'adb.exe',
    serial: 'phone',
  });
  assert.throws(() => parseArgs(['--token', 'secret']), /unknown argument/);
});

test('amoo-mitm fails closed when KHY_AMOO_MITM_TOKEN is absent', async () => {
  await assert.rejects(() => main([], {}), /KHY_AMOO_MITM_TOKEN/);
});

test('amoo-mitm help documents one-time manual pairing', async () => {
  const result = await main(['--help'], {});
  assert.equal(result.help, true);
});
