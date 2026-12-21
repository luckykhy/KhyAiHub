'use strict';

/**
 * cliToolAdapter 的 cmdc 表项 —— 「通道注册了、却发不出去」的回归闸门。
 *
 * 病灶（2026-12-14 实测）：`_adapters` 里有 commandcode、模型目录也拉得回来，
 * 但 `TOOLS` 表里没有 `cmdc` 一行，于是 `generate({cliTool:'commandcode'})`
 * 在目标过滤阶段就空集返回 `cli tool 'commandcode' not detected` —— 委派审批
 * 通过也一样发不出去。cliToolAdapter 是**共享桥接**（另 4 个通道共用同一张表），
 * 所以本套件同时钉「补上」与「别扰动既有条目」。
 *
 * 双条件门控的判据本体在 commandCodeAdapter._optedIn（那边决定专用 adapter 的
 * 可用性），这里只验证委派后的行为：`KHY_COMMANDCODE` 或 `installed=true` 任一
 * 满足即开，读不到配置则关（fail-closed）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = require('../../src/services/gateway/adapters/cliToolAdapter');
const entry = cli.TOOLS.find((t) => t.cmd === 'cmdc');

// 每个场景一个临时 COMMAND_CODE_HOME：门控怎么判都不能落到本机真实
// ~/.commandcode 上（否则这台机器的 installed 会把「关」的用例变成「开」）。
function cmdcHome(installed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), installed ? 'cmdc-in-' : 'cmdc-out-'));
  if (installed) {
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ installed: true, model: 'stealth/tinsel-alpha:free' })
    );
  }
  return dir;
}

test('cmdc 表项存在，排在既有工具之后（p6）', () => {
  assert.ok(entry, 'TOOLS 里必须有 cmdc —— 否则审批通过也只是 not detected');
  assert.equal(entry.name, 'CommandCode');
  assert.equal(entry.priority, 6);

  const order = cli.TOOLS.map((t) => t.cmd);
  assert.deepEqual(
    order.slice(0, 5),
    ['claude', 'codex', 'aider', 'opencode', 'openclaw'],
    '既有 5 条的顺序与身份不许被这次改动扰动（共享桥接的回退顺序）'
  );
  const priorities = cli.TOOLS.map((t) => t.priority);
  assert.equal(new Set(priorities).size, priorities.length, '优先级不许撞号');
});

test('argv 形态：prompt 走 stdin，模型走 applyModel', () => {
  assert.equal(entry.useStdin, true);
  assert.equal(entry.streaming, false);
  assert.deepEqual(entry.buildArgs(), ['--print'], 'stdin 模式不许带 __PROMPT__，也不许自带 --model');

  // 裸 id 必须能注入：目录里 Claude 一族 27/136 条就是这个形态，早先「必须带 /」
  // 的判据会让它们被选中后静默跑成配置文件里的默认模型。
  assert.deepEqual(entry.applyModel(['--print'], 'claude-sonnet-5-5'), [
    '--print',
    '--model',
    'claude-sonnet-5-5',
  ]);
  assert.deepEqual(entry.applyModel(['--print'], 'deepseek/deepseek-v4-pro'), [
    '--print',
    '--model',
    'deepseek/deepseek-v4-pro',
  ]);

  // auto 是网关哨兵、--print 是选项注入、空白会被 cmd 拆词 —— 都不许进 argv。
  assert.deepEqual(entry.applyModel(['--print'], 'auto'), ['--print']);
  assert.deepEqual(entry.applyModel(['--print'], '--print'), ['--print']);
  assert.deepEqual(entry.applyModel(['--print'], 'a b'), ['--print']);
});

test('双条件门控：两个都不满足才关', () => {
  // 关：此时 cmdc 不进探测清单，探测集合与接入前逐字节一致。
  assert.equal(entry.gate({ KHY_COMMANDCODE: '', COMMAND_CODE_HOME: cmdcHome(false) }), false);

  // 条件一：KHY_COMMANDCODE 显式值班（终端用户的老口径）。
  for (const v of ['1', 'true', 'on', 'yes']) {
    assert.equal(
      entry.gate({ KHY_COMMANDCODE: v, COMMAND_CODE_HOME: cmdcHome(false) }),
      true,
      `KHY_COMMANDCODE=${v} 应开门`
    );
  }

  // 条件二：本机装好并配过模型，这本身就是启用意图。
  assert.equal(entry.gate({ KHY_COMMANDCODE: '', COMMAND_CODE_HOME: cmdcHome(true) }), true);

  // fail-closed：目录不存在 ≠ 已安装。读不到就关，不许因为 IO 失败放行。
  assert.equal(
    entry.gate({
      KHY_COMMANDCODE: '',
      COMMAND_CODE_HOME: path.join(os.tmpdir(), 'cmdc-home-does-not-exist-xyz'),
    }),
    false
  );
  // installed 显式为 false 同样算关。
  const offHome = cmdcHome(false);
  fs.writeFileSync(path.join(offHome, 'config.json'), JSON.stringify({ installed: false }));
  assert.equal(entry.gate({ KHY_COMMANDCODE: '', COMMAND_CODE_HOME: offHome }), false);
});
