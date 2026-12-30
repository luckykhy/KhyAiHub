'use strict';

/**
 * commandcodeChannel.test.js — Command Code 通道「写好了却挂不上」的回归闸门。
 *
 * 病灶（2026-12-09 用户实测）：桌面模型选择器里没有 Command Code，而本机
 * `~/.commandcode/config.json` 明明配着 `stealth/tinsel-alpha:free`，`cmdc` 也在 PATH。
 * 追下去是两层断点：
 *
 *   ① `aiGateway._adapters` 里没有 `commandcode` 这一行 —— 适配器文件头写着
 *      「see aiGateway _adapters」，但注册表从未加过。而 getStatus / testAdapter /
 *      generateWithAdapter 全部按 key 查表，查不到 = 整条通道不存在。
 *      优先级 6 正好空着（5=api，7=vscode），就是它的位置。
 *
 *   ② 门控只认 `KHY_COMMANDCODE` 环境变量，而 provider.js / doctorCmdc 的文案都说
 *      「khy.bat 启动已注入」—— 实际 khy.bat / khy.sh 里没有这行，Electron 宿主也不注入。
 *      于是门控在真实环境恒关，装了 cmdc 的用户永远看不见。
 *
 * 本套件钉住：注册不丢、位置不乱、装了并配过（installed=true）即视为 opt-in。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env = process.env || {};

test('适配器已注册进 _adapters，且占住优先级 6', () => {
  const gateway = require('../../src/services/gateway/aiGateway');
  const list = gateway._adapters || [];
  const entry = list.find((a) => a.key === 'commandcode');
  assert.ok(entry, 'commandcode 必须在 _adapters 里 —— 否则 getStatus/testAdapter 按 key 查表全落空');
  assert.equal(entry.enabled, true, '注册时就要启用，可用性交给 detect() 判');
  assert.equal(entry.priority, 6, 'api(5) 与 vscode(7) 之间就是它的位置，改优先级要同步说明');
  const priorities = list.map((a) => a.priority);
  assert.equal(new Set(priorities).size, priorities.length, '优先级不许撞号');
});

test('本机已安装并配置过 -> 未设 KHY_COMMANDCODE 也算 opt-in', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdc-home-'));
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ installed: true, provider: 'command-code', model: 'stealth/tinsel-alpha:free' })
  );
  const saved = { home: process.env.COMMAND_CODE_HOME, gate: process.env.KHY_COMMANDCODE };
  delete process.env.KHY_COMMANDCODE;
  process.env.COMMAND_CODE_HOME = dir;
  try {
    const adapter = require('../../src/services/gateway/adapters/commandCodeAdapter');
    return adapter.listModels().then((models) => {
      assert.ok(Array.isArray(models), 'listModels 永远返回数组');
      assert.deepEqual(
        models.map((m) => m.id),
        ['stealth/tinsel-alpha:free'],
        '装了并配过模型就该列出来，不该因为缺一个环境变量而空手'
      );
    });
  } finally {
    if (saved.home === undefined) delete process.env.COMMAND_CODE_HOME;
    else process.env.COMMAND_CODE_HOME = saved.home;
    if (saved.gate !== undefined) process.env.KHY_COMMANDCODE = saved.gate;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('既没门控也没安装记录 -> 仍按历史行为不可用', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdc-empty-'));
  const saved = { home: process.env.COMMAND_CODE_HOME, gate: process.env.KHY_COMMANDCODE };
  delete process.env.KHY_COMMANDCODE;
  process.env.COMMAND_CODE_HOME = dir;
  try {
    const adapter = require('../../src/services/gateway/adapters/commandCodeAdapter');
    return adapter.listModels().then((models) => {
      assert.deepEqual(models, [], '没装的应用不许凭空出现条目');
    });
  } finally {
    if (saved.home === undefined) delete process.env.COMMAND_CODE_HOME;
    else process.env.COMMAND_CODE_HOME = saved.home;
    if (saved.gate !== undefined) process.env.KHY_COMMANDCODE = saved.gate;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
