'use strict';

/**
 * autoModelRouting.observePath.test.js — 账本路径不得把文件名当目录建。
 *
 * 独立文件 + 进程级 KHY_DATA_HOME 的原因:dataHome 在进程内缓存首次解析结果,
 * 同文件里先跑过别的用例就改不动落点了。node --test 每个文件独立进程,这里
 * 在 require 之前钉一个临时数据家,才能真实走一遍 getDataDir()。
 *
 * 回归对象:`getDataDir(...segments)` 会对返回值 `_ensureDir` —— 把
 * `auto-route.jsonl` 作为最后一段传进去,首次运行会建出一个**同名目录**,
 * 之后 appendFileSync 永远 EISDIR(被 catch 吞掉),所有 auto 路由样本静默丢失。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-observe-path-'));
process.env.KHY_DATA_HOME = dataHome;
delete process.env.KHY_AUTO_MODEL_OBSERVE_FILE;

const amr = require('./autoModelRouting');

test('_observePath 的落点父目录存在,文件名不存在的文件(不是目录)', () => {
  const p = amr._observePath({});
  assert.ok(p && typeof p === 'string');
  assert.strictEqual(path.basename(p), 'auto-route.jsonl');
  assert.ok(fs.statSync(path.dirname(p)).isDirectory(), '父目录应由 getDataDir 建好');
  assert.strictEqual(fs.existsSync(p), false, '路径本身不该被预先创建');
  assert.ok(p.startsWith(dataHome), `应落在临时数据家内:${p}`);
});

test('KHY_AUTO_MODEL_OBSERVE_FILE 覆盖优先', () => {
  const custom = path.join(dataHome, 'custom-ledger.jsonl');
  assert.strictEqual(amr._observePath({ KHY_AUTO_MODEL_OBSERVE_FILE: custom }), custom);
});
