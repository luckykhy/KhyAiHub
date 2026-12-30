'use strict';

/**
 * phoneCliPlan.coverage.test.js — jest coverage for the `khy phone` CLI plan
 * leaf (src/services/domain/network/phone/phoneCliPlan.js).
 *
 * The colocated `phoneCliPlan.test.js` is a `node:test` suite and is therefore
 * excluded from jest by jest.config.js. This file covers the same leaf through
 * jest: argv parsing for every sub-command plus every renderer, asserting on
 * the real Chinese user-facing strings the CLI prints.
 */

const plan = require('../../../../../src/services/domain/network/phone/phoneCliPlan');

describe('normalizeChannel', () => {
  it('defaults to http for undefined / null / empty', () => {
    expect(plan.normalizeChannel(undefined)).toEqual({ ok: true, channel: 'http' });
    expect(plan.normalizeChannel(null)).toEqual({ ok: true, channel: 'http' });
    expect(plan.normalizeChannel('')).toEqual({ ok: true, channel: 'http' });
  });

  it('accepts http and mailbox case-insensitively', () => {
    expect(plan.normalizeChannel(' HTTP ')).toEqual({ ok: true, channel: 'http' });
    expect(plan.normalizeChannel('MailBox')).toEqual({ ok: true, channel: 'mailbox' });
  });

  it('rejects an unknown channel with a listing of the valid ones', () => {
    const res = plan.normalizeChannel('carrier-pigeon');
    expect(res.ok).toBe(false);
    expect(res.code).toBe('unknown_channel');
    expect(res.error).toContain('未知通道：carrier-pigeon');
    expect(res.error).toContain('http / mailbox');
  });
});

describe('parseCallArgs', () => {
  it('rejects a missing tool name', () => {
    const res = plan.parseCallArgs([]);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('tool_missing');
    expect(res.error).toContain('khy phone call battery');
  });

  it('accepts a bare tool name with empty args', () => {
    expect(plan.parseCallArgs(['  battery  '])).toEqual({ ok: true, tool: 'battery', args: {} });
  });

  it('parses a JSON object argument', () => {
    expect(plan.parseCallArgs(['exec', '{"cmd":', '"getprop ro.model"}'])).toEqual({
      ok: true,
      tool: 'exec',
      args: { cmd: 'getprop ro.model' },
    });
  });

  it('rejects non-JSON arguments', () => {
    const res = plan.parseCallArgs(['exec', '{cmd:ls}']);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('args_not_json');
    expect(res.error).toContain('{cmd:ls}');
  });

  it('rejects JSON arrays and scalars', () => {
    const arr = plan.parseCallArgs(['ls', '[1,2]']);
    expect(arr).toMatchObject({ ok: false, code: 'args_not_object' });
    expect(arr.error).toContain('不能是数组或标量');

    const scalar = plan.parseCallArgs(['info', '42']);
    expect(scalar).toMatchObject({ ok: false, code: 'args_not_object' });
  });

  it('cleans null / undefined / blank tokens', () => {
    expect(plan.parseCallArgs([null, '  ', undefined, 'battery'])).toEqual({
      ok: true,
      tool: 'battery',
      args: {},
    });
    expect(plan.parseCallArgs('not-an-array')).toMatchObject({ ok: false, code: 'tool_missing' });
  });
});

describe('parsePhoneArgv — action resolution', () => {
  it('falls back to status for an empty argv', () => {
    expect(plan.parsePhoneArgv([])).toEqual({ ok: true, action: 'status', confirm: false, channel: 'http' });
  });

  it('lowercases the action', () => {
    expect(plan.parsePhoneArgv(['STATUS']).action).toBe('status');
  });

  it('rejects an unknown action and lists the valid ones', () => {
    const res = plan.parsePhoneArgv(['statuss']);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('unknown_action');
    expect(res.error).toContain('未知子命令：statuss');
    expect(res.error).toContain('help / status');
  });

  it('treats a non-array token list and non-object options as empty', () => {
    expect(plan.parsePhoneArgv(undefined, 'nope')).toMatchObject({ ok: true, action: 'status' });
  });

  it('propagates confirm and a valid channel', () => {
    expect(plan.parsePhoneArgv(['ping'], { confirm: true, channel: 'mailbox' })).toEqual({
      ok: true,
      action: 'ping',
      confirm: true,
      channel: 'mailbox',
    });
  });

  it('only treats a literal true confirm as confirmed', () => {
    expect(plan.parsePhoneArgv(['ping'], { confirm: 'yes' }).confirm).toBe(false);
  });

  it('rejects an unknown channel before the action body runs', () => {
    const res = plan.parsePhoneArgv(['pull', '/sdcard/x'], { channel: 'carrier' });
    expect(res).toMatchObject({ ok: false, code: 'unknown_channel' });
  });
});

describe('parsePhoneArgv — per-action argument rules', () => {
  it('help takes no arguments but accepts the base shape', () => {
    expect(plan.parsePhoneArgv(['help'])).toEqual({ ok: true, action: 'help', confirm: false, channel: 'http' });
  });

  it('pair rejects arguments and reports force', () => {
    expect(plan.parsePhoneArgv(['pair', 'extra'])).toMatchObject({
      ok: false,
      code: 'unexpected_args',
    });
    expect(plan.parsePhoneArgv(['pair']).force).toBe(false);
    expect(plan.parsePhoneArgv(['pair'], { force: true }).force).toBe(true);
  });

  it('pull requires a device path and allows one optional host path', () => {
    expect(plan.parsePhoneArgv(['pull'])).toMatchObject({ ok: false, code: 'missing_args' });
    expect(plan.parsePhoneArgv(['pull', 'a', 'b', 'c'])).toMatchObject({
      ok: false,
      code: 'unexpected_args',
    });
    expect(plan.parsePhoneArgv(['pull', '/sdcard/a.jpg'])).toMatchObject({
      ok: true,
      remotePath: '/sdcard/a.jpg',
      localPath: '',
    });
    expect(plan.parsePhoneArgv(['pull', '/sdcard/a.jpg', 'out/a.jpg'])).toMatchObject({
      ok: true,
      remotePath: '/sdcard/a.jpg',
      localPath: 'out/a.jpg',
    });
  });

  it('collect requires a directory, caps at four args and lowercases types', () => {
    expect(plan.parsePhoneArgv(['collect'])).toMatchObject({ ok: false, code: 'missing_args' });
    expect(plan.parsePhoneArgv(['collect', 'a', 'b', 'c', 'd', 'e'])).toMatchObject({
      ok: false,
      code: 'unexpected_args',
    });
    expect(plan.parsePhoneArgv(['collect', '/sdcard/DCIM', 'out', ' IMAGE , Video ', '7d'])).toMatchObject({
      ok: true,
      remoteDir: '/sdcard/DCIM',
      localDir: 'out',
      types: ['image', 'video'],
      since: '7d',
    });
    expect(plan.parsePhoneArgv(['collect', '/sdcard/DCIM'])).toMatchObject({
      types: [],
      since: '',
    });
  });

  it('collect-media validates the time window', () => {
    expect(plan.parsePhoneArgv(['collect-media', 'a', 'b', 'c'])).toMatchObject({
      ok: false,
      code: 'unexpected_args',
    });
    expect(plan.parsePhoneArgv(['collect-media', 'out', '7D'])).toMatchObject({
      ok: true,
      localDir: 'out',
      since: '7d',
    });
    expect(plan.parsePhoneArgv(['collect-media', 'out', '7x'])).toMatchObject({
      ok: false,
      code: 'invalid_args',
    });
    expect(plan.parsePhoneArgv(['collect-media'])).toMatchObject({ ok: true, localDir: '', since: '' });
  });

  it('capture validates mode and the wait window', () => {
    expect(plan.parsePhoneArgv(['capture'])).toMatchObject({ mode: 'photo', localDir: '', seconds: '30' });
    expect(plan.parsePhoneArgv(['capture', 'VIDEO', 'out', '12'])).toMatchObject({
      mode: 'video',
      localDir: 'out',
      seconds: '12',
    });
    expect(plan.parsePhoneArgv(['capture', 'audio'])).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(plan.parsePhoneArgv(['capture', 'photo', 'out', '2'])).toMatchObject({
      ok: false,
      code: 'invalid_args',
    });
    expect(plan.parsePhoneArgv(['capture', 'photo', 'out', '301'])).toMatchObject({
      ok: false,
      code: 'invalid_args',
    });
    expect(plan.parsePhoneArgv(['capture', 'photo', 'out', '3']).seconds).toBe('3');
    expect(plan.parsePhoneArgv(['capture', 'photo', 'out', '300']).seconds).toBe('300');
  });

  it('scan requires a directory and caps at three args', () => {
    expect(plan.parsePhoneArgv(['scan'])).toMatchObject({ ok: false, code: 'missing_args' });
    expect(plan.parsePhoneArgv(['scan', 'a', 'b', 'c', 'd'])).toMatchObject({
      ok: false,
      code: 'unexpected_args',
    });
    expect(plan.parsePhoneArgv(['scan', '/sdcard/DCIM', ' IMAGE ', '2w'])).toMatchObject({
      ok: true,
      remoteDir: '/sdcard/DCIM',
      types: ['image'],
      since: '2w',
    });
  });

  it('push requires both a host file and a device path', () => {
    expect(plan.parsePhoneArgv(['push'])).toMatchObject({ ok: false, code: 'missing_args' });
    expect(plan.parsePhoneArgv(['push', 'a'])).toMatchObject({ ok: false, code: 'missing_args' });
    expect(plan.parsePhoneArgv(['push', 'a', 'b', 'c'])).toMatchObject({
      ok: false,
      code: 'unexpected_args',
    });
    expect(plan.parsePhoneArgv(['push', 'out/app.apk', '/sdcard/Download/app.apk'])).toMatchObject({
      ok: true,
      localPath: 'out/app.apk',
      remotePath: '/sdcard/Download/app.apk',
    });
  });

  it('record defaults to 10 seconds and validates the count', () => {
    expect(plan.parsePhoneArgv(['record'])).toMatchObject({ seconds: '10', localDir: '' });
    expect(plan.parsePhoneArgv(['record', '5', 'out'])).toMatchObject({ seconds: '5', localDir: 'out' });
    expect(plan.parsePhoneArgv(['record', 'a', 'b', 'c'])).toMatchObject({
      ok: false,
      code: 'unexpected_args',
    });
    expect(plan.parsePhoneArgv(['record', '5x'])).toMatchObject({ ok: false, code: 'invalid_args' });
  });

  it('rejects stray arguments on a no-argument sub-command', () => {
    const res = plan.parsePhoneArgv(['devices', 'extra']);
    expect(res).toMatchObject({ ok: false, code: 'unexpected_args' });
    expect(res.error).toContain('子命令 devices 不接受参数：extra');
  });

  it('routes the remaining actions through parseCallArgs', () => {
    expect(plan.parsePhoneArgv(['call', 'battery'])).toMatchObject({
      ok: true,
      action: 'call',
      tool: 'battery',
      args: {},
    });
    expect(plan.parsePhoneArgv(['call'])).toMatchObject({ ok: false, code: 'tool_missing' });
    expect(plan.parsePhoneArgv(['call', 'exec', 'nope'])).toMatchObject({
      ok: false,
      code: 'args_not_json',
    });
  });
});

describe('renderPhoneHelp', () => {
  it('documents every advertised sub-command', () => {
    const text = plan.renderPhoneHelp();
    for (const action of ['status', 'ping', 'probe', 'tools', 'call', 'pull', 'push', 'collect', 'capture', 'collect-media', 'scan', 'record', 'doctor', 'pair', 'devices', 'connect', 'setup', 'revive']) {
      expect(text).toContain(`khy phone ${action}`);
    }
    expect(text).toContain('khy phone                     读桥状态（默认子命令）');
    expect(text).toContain('--confirm');
  });
});

describe('renderStatusText', () => {
  it('renders an unresolved config without inventing values', () => {
    const text = plan.renderStatusText({});
    expect(text).toContain('设备：未解析');
    expect(text).toContain('HTTP 通道：未解析');
    expect(text).toContain('信箱目录：未解析（仅兜底）');
    expect(text).toContain('凭据：不可用（未配对）——先 khy phone pair');
    expect(text).toContain('桥：在线，模式 未知，工具 未知 个');
    expect(text).toContain('信箱：未上报');
    expect(text).toContain('进程内计数：调用 0 次，最近通道 无');
    expect(text).toContain('出向链路登记：reg_state=unregistered（未确认）');
  });

  it('labels the auto and default serial sources', () => {
    expect(plan.renderStatusText({ config: { serial: 'a', serialSource: 'auto' } })).toContain(
      '设备：a（自动探测）'
    );
    expect(plan.renderStatusText({ config: { serial: 'b', serialSource: 'default' } })).toContain(
      '设备：b（默认值，未探测到设备）'
    );
    expect(plan.renderStatusText({ config: { serial: 'c', serialSource: 'env' } })).toContain('设备：c');
  });

  it('reports a ready credential without echoing a token', () => {
    const text = plan.renderStatusText({ tokenReady: true });
    expect(text).toContain('凭据：设备签发的证书可用（私钥只在本机，不回显）');
  });

  it('reports the token error reason when present', () => {
    expect(plan.renderStatusText({ tokenError: '证书过期' })).toContain('凭据：不可用（证书过期）');
  });

  it('renders the mailbox block with all six fields', () => {
    const text = plan.renderStatusText({
      status: {
        tools: 7,
        mode: 'v2',
        mailbox: { pending: 1, processing: 0, results: 2, tmp: 0, oldest_result_age_ms: 500, dropped: 3 },
      },
      state: { totalCalls: 4, lastChannel: 'http' },
    });
    expect(text).toContain('桥：在线，模式 v2，工具 7 个');
    expect(text).toContain('信箱：pending 1，processing 0，results 2，tmp 0；oldest_result_age_ms=500，dropped=3');
    expect(text).toContain('进程内计数：调用 4 次，最近通道 http');
  });

  it('writes 未上报 for missing mailbox fields and -1 for a negative age', () => {
    const text = plan.renderStatusText({
      status: { mailbox: { pending: 'x', oldest_result_age_ms: -1 } },
    });
    expect(text).toContain('pending ?');
    expect(text).toContain('oldest_result_age_ms=-1（无回执）');
    expect(text).toContain('dropped=未上报');
  });

  it('renders the registration line with source and last_reg_ms', () => {
    const text = plan.renderStatusText({
      state: { registration: { reg_state: 'registered', registration_source: 'manual', last_reg_ms: 1700000000000 } },
    });
    expect(text).toContain('出向链路登记：reg_state=registered · registration_source=manual · last_reg_ms=1700000000000');
  });

  it('falls back to unregistered when reg_state is empty and omits unknown fields', () => {
    const text = plan.renderStatusText({ state: { registration: {} } });
    expect(text).toContain('出向链路登记：reg_state=unregistered');
    expect(text).not.toContain('registration_source');
  });
});

describe('renderToolListText', () => {
  it('lists the callable tools with their risk badge', () => {
    const text = plan.renderToolListText({
      tools: [
        { bridgeName: 'battery', description: '电量' },
        { bridgeName: 'rm', risk: 'critical' },
      ],
    });
    expect(text).toContain('可调用工具 2 个：');
    expect(text).toContain('  battery — 电量');
    expect(text).toContain('  rm [critical] — ');
  });

  it('renders the withheld UI group with its reason', () => {
    const text = plan.renderToolListText({
      tools: [],
      unavailableUiTools: ['ui_tap', 'ui_type'],
      unavailableUiReason: '无障碍未开启',
    });
    expect(text).toContain('不可用 2 个：ui_tap / ui_type');
    expect(text).toContain('原因：无障碍未开启');
  });

  it('renders the withheld assistant group separately', () => {
    const text = plan.renderToolListText({
      tools: [],
      unavailableAssistantTools: ['amoo_clipboard'],
      unavailableAssistantReason: 'Amoo 未安装',
    });
    expect(text).toContain('不可用 1 个：amoo_clipboard');
    expect(text).toContain('原因：Amoo 未安装');
  });

  it('omits both withheld sections when nothing was withheld', () => {
    const text = plan.renderToolListText({ tools: [{ bridgeName: 'battery' }] });
    expect(text).not.toContain('不可用');
    expect(text).toContain('  battery — ');
  });

  it('tolerates non-array inputs', () => {
    expect(plan.renderToolListText({})).toBe('可调用工具 0 个：');
  });
});

describe('renderChainText', () => {
  it('always renders the PC→phone leg', () => {
    expect(plan.renderChainText({})).toContain('  · PC → 手机   8896 · khy phone call / probe');
  });

  it('reports a missing amoon install without calling it a fault', () => {
    const text = plan.renderChainText({ amoon: {} });
    expect(text).toContain('未安装（状态目录不存在）');
    expect(text).not.toContain('故障');
  });

  it('reports an installed but stopped amoon with the start command', () => {
    const text = plan.renderChainText({ amoon: { installed: true, running: false } });
    expect(text).toContain('未运行（没有 runtime.json 或 /health 不通）');
    expect(text).toContain('node core/delivery/extension/bridges/khy-amoon-bridge/bin/cli.js start');
  });

  it('reports a running amoon with an unverified capability', () => {
    const text = plan.renderChainText({ amoon: { installed: true, running: true, port: 18765 } });
    expect(text).toContain('  · KhyOS ↔ amoon 18765 · 运行中');
    expect(text).toContain('amoon→PC 能力：unverified（未经 Phase 0 探测，不宣称可用）');
  });

  it('reports a verified capability without the caveat', () => {
    const text = plan.renderChainText({
      amoon: { installed: true, running: true, port: '18765', capability: 'clipboard' },
    });
    expect(text).toContain('amoon→PC 能力：clipboard');
    expect(text).not.toContain('未经 Phase 0 探测');
  });

  it('prints ? for a non-numeric port', () => {
    expect(
      plan.renderChainText({ amoon: { installed: true, running: true, port: 'nope' } })
    ).toContain('KhyOS ↔ amoon ?');
  });
});

describe('renderSetupText', () => {
  it('warns that the default serial is a stale placeholder', () => {
    const text = plan.renderSetupText({ serialSource: 'default', serial: '1.2.3.4:5555', grants: [] });
    expect(text).toContain('未探测到设备：下面的 1.2.3.4:5555 是历史占位地址，需替换为手机实际地址。');
    expect(text).toContain('adb mdns services');
    expect(text).toContain('装机后需要授权的各项（命令需在 PC 上执行，khy 不代跑）：');
  });

  it('renders each grant with command, verify command and rationale', () => {
    const text = plan.renderSetupText({
      serial: 'SN123',
      grants: [
        {
          required: true,
          label: '通知使用权',
          argv: ['cmd', 'notification', 'allow_listener'],
          verifyArgv: ['dumpsys', 'notification'],
          expectIncludes: 'khy-os',
          why: '配对码在那里',
          applicableToLiteBuild: false,
        },
      ],
    });
    expect(text).toContain('[必填] 通知使用权（lite 构建不适用）');
    expect(text).toContain('  命令：adb -s SN123 shell cmd notification allow_listener');
    expect(text).toContain('  校验：adb -s SN123 shell dumpsys notification');
    expect(text).toContain('  期望输出包含：khy-os');
    expect(text).toContain('  为什么：配对码在那里');
  });

  it('marks optional grants and uses a placeholder serial by default', () => {
    const text = plan.renderSetupText({ grants: [{ required: false, label: 'X', argv: [], verifyArgv: [] }] });
    expect(text).toContain('[可选] X');
    expect(text).toContain('adb -s <序列号> shell ');
  });
});

describe('renderCallPlanText', () => {
  it('renders the plan without executing anything', () => {
    const text = plan.renderCallPlanText({
      plan: {
        bridgeName: 'exec',
        endpoint: 'http://127.0.0.1:8896/call',
        args: { cmd: 'ls' },
        tier: 'critical',
        access: 'actuate',
      },
      message: '将执行 exec',
      warning: 'recursive 默认 false',
    });
    expect(text).toContain('将执行 exec');
    expect(text).toContain('  工具：exec');
    expect(text).toContain('  端点：http://127.0.0.1:8896/call');
    expect(text).toContain('  参数：{"cmd":"ls"}');
    expect(text).toContain('  档位：critical（actuate）');
    expect(text).toContain('  注意：recursive 默认 false');
  });

  it('uses defaults for a missing plan and omits the warning line', () => {
    const text = plan.renderCallPlanText({});
    expect(text).toContain('这一步会改变你手机的状态，确认后加 --confirm 再执行。');
    expect(text).toContain('  工具：未知');
    expect(text).toContain('  端点：未知');
    expect(text).toContain('  参数：{}');
    expect(text).toContain('  档位：未知（未知）');
    expect(text).not.toContain('  注意：');
  });
});

describe('renderCallResultText', () => {
  it('strips the success flag and prints the body', () => {
    const text = plan.renderCallResultText({
      tool: 'battery',
      channel: 'http',
      body: { success: true, level: 87, charging: false },
    });
    expect(text).toBe('工具：battery，通道：http\n{"level":87,"charging":false}');
  });

  it('redacts a 32-hex token before it reaches the screen', () => {
    const secret = 'a'.repeat(32);
    const text = plan.renderCallResultText({ body: { out: `token=${secret}` } });
    expect(text).not.toContain(secret);
    expect(text).toContain('[redacted-token]');
  });

  it('clips an oversized body at MAX_ECHO_CHARS', () => {
    const text = plan.renderCallResultText({ body: { out: 'x'.repeat(plan.MAX_ECHO_CHARS + 500) } });
    expect(text.endsWith('…（已截断）')).toBe(true);
    expect(text.length).toBe('工具：未知，通道：未知'.length + 1 + plan.MAX_ECHO_CHARS + '…（已截断）'.length);
  });

  it('notes a bridge-side truncation and an empty body', () => {
    expect(plan.renderCallResultText({ truncated: true, body: { out: 'x' } })).toContain(
      '桥侧已按结果上限截断。'
    );
    expect(plan.renderCallResultText({ body: {} })).toContain('（无返回体）');
    expect(plan.renderCallResultText({})).toContain('（无返回体）');
  });

  it('falls back to the body tool name when none was given', () => {
    expect(plan.renderCallResultText({ body: { tool: 'exec' } })).toContain('工具：exec，通道：未知');
  });
});

describe('module surface', () => {
  it('freezes the action and channel tables', () => {
    expect(Object.isFrozen(plan.ACTIONS)).toBe(true);
    expect(Object.isFrozen(plan.CHANNELS)).toBe(true);
    expect(plan.DEFAULT_ACTION).toBe('status');
    expect(plan.DEFAULT_CHANNEL).toBe('http');
    expect(plan.ACTIONS).toContain('collect-media');
    expect(plan.MAX_ECHO_CHARS).toBe(4000);
  });
});
