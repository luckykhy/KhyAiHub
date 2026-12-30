'use strict';

/**
 * buildDecisionRecord — pure helper that turns a settled control request into a
 * committed-history record so the user's approve/deny decision and the
 * AskUserQuestion question+choice stay visible in scrollback after the overlay
 * clears. No ink/React needed, so this runs under the default jest runtime.
 */

const { buildDecisionRecord, summarizeControlInput, formatCompactionResult } = require('../../../../../../terminal/src/cli/tui/hooks/useQueryBridge');
// T-048: 全文透传的探针挂在真源模块上（useQueryBridge 的再导出面保持原样，
// 不为本批新增再导出行）。
const { fullControlInput } = require('../../../../../../terminal/src/cli/tui/hooks/queryBridgeTimeline');

const NOW = 1700000000000;

describe('buildDecisionRecord', () => {
  test('returns null when there is no request', () => {
    expect(buildDecisionRecord(null, true, NOW)).toBeNull();
    expect(buildDecisionRecord(undefined, false, NOW)).toBeNull();
  });

  describe('permission decisions', () => {
    test('records an approval with tool + arg summary', () => {
      const req = { request: { tool_name: 'writeFile', input: { file_path: 'note.md' } } };
      expect(buildDecisionRecord(req, true, NOW)).toEqual({
        role: 'decision',
        decision: 'allow',
        tool: 'writeFile',
        argSummary: 'note.md',
        // T-048: 完整 input 与摘要并存（未被裁时两者同值；截断时 argSummary 是 60 字帽）。
        argFull: 'note.md',
        timestamp: NOW,
      });
    });

    test('records a denial', () => {
      const req = { request: { tool: 'bash', input: { command: 'rm -rf /' } } };
      const rec = buildDecisionRecord(req, false, NOW);
      expect(rec.role).toBe('decision');
      expect(rec.decision).toBe('deny');
      expect(rec.tool).toBe('bash');
      expect(rec.argSummary).toBe('rm -rf /');
    });

    test("records an 'always allow' decision and parses a stringified input", () => {
      const req = { tool: 'edit', input: '{"path":"src/x.js"}' };
      const rec = buildDecisionRecord(req, 'always', NOW);
      expect(rec.decision).toBe('always');
      expect(rec.tool).toBe('edit');
      expect(rec.argSummary).toBe('src/x.js');
    });

    test('falls back to "tool" when no tool name is present', () => {
      const rec = buildDecisionRecord({ request: { input: {} } }, true, NOW);
      expect(rec.tool).toBe('tool');
    });

    test("records a 'discuss' decision (dependency-install heal) faithfully", () => {
      const req = { request: { tool_name: 'install-dependency:cheerio', input: { kind: 'dependency-install', depId: 'cheerio' } } };
      const rec = buildDecisionRecord(req, { behavior: 'discuss' }, NOW);
      expect(rec.role).toBe('decision');
      expect(rec.decision).toBe('discuss');
      expect(rec.tool).toBe('install-dependency:cheerio');
    });
  });

  describe('AskUserQuestion records', () => {
    const qReq = { request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion' } };

    test('records each question and the chosen option', () => {
      const answer = {
        behavior: 'allow',
        updatedInput: { answers: { 'Pick one': 'Option A', 'Pick many': ['x', 'y'] } },
      };
      const rec = buildDecisionRecord(qReq, answer, NOW);
      expect(rec.role).toBe('qa');
      expect(rec.cancelled).toBeUndefined();
      expect(rec.qa).toEqual([
        { question: 'Pick one', choice: 'Option A' },
        { question: 'Pick many', choice: 'x, y' },
      ]);
    });

    test('marks a declined question as cancelled', () => {
      const rec = buildDecisionRecord(qReq, { behavior: 'deny', message: 'no' }, NOW);
      expect(rec).toEqual({ role: 'qa', cancelled: true, timestamp: NOW });
    });

    test('normalizes the tool name (spaces/underscores/case)', () => {
      const req = { request: { subtype: 'CAN_USE_TOOL', tool: 'ask_user_question' } };
      const rec = buildDecisionRecord(req, { behavior: 'deny' }, NOW);
      expect(rec.role).toBe('qa');
    });
  });
});

describe('summarizeControlInput', () => {
  const GATE = 'KHY_TUI_PERMISSION_COMPACT';

  test('prefers descriptive keys', () => {
    expect(summarizeControlInput({ command: 'ls -la', other: 1 })).toBe('ls -la');
    expect(summarizeControlInput({ file_path: '/a/b.js' })).toBe('/a/b.js');
  });

  test('handles strings, JSON strings, and empty input', () => {
    expect(summarizeControlInput('  hello  world ')).toBe('hello world');
    expect(summarizeControlInput('{"query":"weather"}')).toBe('weather');
    expect(summarizeControlInput(null)).toBe('');
    expect(summarizeControlInput({})).toBe('');
  });

  test('truncates to 60 chars', () => {
    const long = 'x'.repeat(200);
    expect(summarizeControlInput({ command: long }).length).toBe(60);
  });

  // T-045: gateway control input (syscall contract keys tool/level/action/scope/
  // resource/explanation) hits none of the descriptive keys — the legacy fallback
  // printed the FIELD-NAME list. Now it renders the semantic action·scope·resource.
  test('gateway control input → 语义提取 "action · scope · resource"', () => {
    expect(
      summarizeControlInput({
        tool: 'shellCommand',
        level: 'L1',
        action: 'process',
        scope: 'process',
        resource: 'Get-MpComputerStatus',
        explanation: { text: '…' },
      })
    ).toBe('process · process · Get-MpComputerStatus');
    expect(summarizeControlInput({ level: 'L1', action: 'write', scope: 'project' })).toBe(
      'write · project'
    );
  });

  test('gateway input 超 60 字符截断带省略号', () => {
    const rec = summarizeControlInput({ level: 'L1', action: 'write', scope: 'project', resource: 'x'.repeat(120) });
    expect(rec.length).toBe(60);
    expect(rec.endsWith('…')).toBe(true);
  });

  test('网关形态但门关 → 逐字节回退字段名串(keys.join 兜底)', () => {
    const prev = process.env[GATE];
    process.env[GATE] = '0';
    try {
      expect(
        summarizeControlInput({ tool: 'shellCommand', level: 'L1', action: 'process', scope: 'process' })
      ).toBe('tool, level, action, scope');
    } finally {
      if (prev === undefined) delete process.env[GATE];
      else process.env[GATE] = prev;
    }
  });

  test('classic 未知键兜底不受网关分支影响', () => {
    expect(summarizeControlInput({ foo: 1, bar: 2 })).toBe('foo, bar');
    // action+scope 都在但全为空 → 走 keys.join,语义分支不给空段
    expect(summarizeControlInput({ action: '', scope: '' })).toBe('action, scope');
  });

  test('buildDecisionRecord 的 argSummary 随之语义化', () => {
    const req = {
      request: {
        tool_name: 'shellCommand',
        input: { tool: 'shellCommand', level: 'L1', action: 'process', scope: 'process', resource: 'Get-MpComputerStatus' },
      },
    };
    expect(buildDecisionRecord(req, 'always', NOW).argSummary).toBe(
      'process · process · Get-MpComputerStatus'
    );
  });
});

// T-048 项1（全文透传）：argFull 与 argSummary 并存，完整 input 沿行对象下行。
// 三条契约：
//   ① 被裁时 argSummary 是 60 字帽（带 …），argFull 是未截断原文；
//   ② 无完整 input（input 为 null/undefined）⇒ 不加 argFull 字段（旧记录形状不变）；
//   ③ summarizeControlInput 的 60 字帽是**唯一**截断判据 —— cap 参数化后两种口径
//      同源，渲染层不再二次截断（见 transcriptLines 的 decision 分支）。
describe('T-048 argFull 全文透传', () => {
  // 网关 control input 的语义拼接是 action · scope · resource（三段全带 ' · '），
  // 所以完整全文 = 两段前缀 + resource 原文。
  const RESOURCE = 'Get-ChildItem -Path "D:\\Portable\\2-tools" -Directory | Select-Object -First 5';
  const LONG = `process · process · ${RESOURCE}`;

  const reqWith = (input) => ({ request: { tool_name: 'PowerShell', input } });

  test('被裁的网关 control input：argSummary 60 字帽 + argFull 未截断原文', () => {
    const rec = buildDecisionRecord(
      reqWith({ tool: 'shellCommand', level: 'L1', action: 'process', scope: 'process', resource: RESOURCE }),
      'always',
      NOW
    );
    expect(rec.argSummary.length).toBe(60);
    expect(rec.argSummary.endsWith('…')).toBe(true);
    expect(rec.argFull).toBe(LONG);
    expect(rec.argFull.length).toBeGreaterThan(60);
  });

  test('描述性键同样透传全文（command 形态，与用户截图同一家族）', () => {
    const cmd = 'git commit -m "' + '很长的提交信息'.repeat(20) + '"';
    const rec = buildDecisionRecord(reqWith({ command: cmd }), true, NOW);
    expect(rec.argSummary).toBe(cmd.slice(0, 60)); // 硬截，无省略号（历史口径不变）
    expect(rec.argFull).toBe(cmd);
  });

  test('未被裁时 argFull === argSummary（同值并存，展开态无额外信息）', () => {
    const rec = buildDecisionRecord(reqWith({ command: 'ls -la' }), true, NOW);
    expect(rec.argSummary).toBe('ls -la');
    expect(rec.argFull).toBe('ls -la');
  });

  test('无完整 input ⇒ 不加 argFull 字段（形状逐字节不变）', () => {
    for (const input of [null, undefined, {}]) {
      const rec = buildDecisionRecord(reqWith(input), true, NOW);
      expect('argFull' in rec).toBe(false);
    }
  });

  test('qa / cancelled 记录不受影响（argFull 只属于 decision）', () => {
    const qReq = { request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion' } };
    const rec = buildDecisionRecord(qReq, { behavior: 'deny' }, NOW);
    expect('argFull' in rec).toBe(false);
  });

  test('fullControlInput 与 summarizeControlInput 同源：只有 cap 不同', () => {
    const input = { action: 'write', scope: 'project', resource: 'x'.repeat(120) };
    expect(summarizeControlInput(input).length).toBe(60);
    expect(summarizeControlInput(input).endsWith('…')).toBe(true);
    expect(fullControlInput(input)).toBe('write · project · ' + 'x'.repeat(120));
    // 空输入两个口径都返 ''（不加字段的依据）
    expect(fullControlInput(null)).toBe('');
    expect(fullControlInput(undefined)).toBe('');
  });

  test('summarizeControlInput 的 cap 参数不影响历史默认口径（逐字节回退）', () => {
    const long = 'x'.repeat(200);
    expect(summarizeControlInput({ command: long }).length).toBe(60);
    expect(summarizeControlInput({ command: long })).not.toContain('…'); // 描述性键是硬截
    expect(summarizeControlInput('  hello   world ')).toBe('hello world');
    expect(summarizeControlInput({ foo: 1, bar: 2 })).toBe('foo, bar');
    expect(summarizeControlInput(null)).toBe('');
  });
});

describe('formatCompactionResult', () => {
  // CC backend-logic parity: the committed compaction-result line routes its
  // token counts through the ccFormatTokens SSOT (same as the live progress bar),
  // so round thousands strip the trailing ".0" (CC formatTokens: "120k", not "120.0k").
  // The duration side likewise routes through the ccFormatDuration SSOT (same as the
  // progress bar's formatElapsed), which drops sub-second below 60s (CC formatDuration:
  // 1500ms → "1s", not "1.5s") — matching the sibling bar for the same compaction event.
  test('shows the real before → after reduction with saved + duration (CC token + duration format)', () => {
    const line = formatCompactionResult({ tokensBefore: 120000, tokensAfter: 48000, durationMs: 1500 });
    expect(line).toContain('120k');
    expect(line).toContain('48k');
    expect(line).toContain('节省 72k');
    expect(line).toContain('1s');
    expect(line).not.toContain('1.5s'); // CC drops sub-second < 60s
  });

  // The real win of routing duration through ccFormatDuration is the long case:
  // a 65s compaction reads "1m 5s" (CC h/m/s progression) instead of "65.0s".
  test('long durations use CC h/m/s progression, not raw seconds', () => {
    const line = formatCompactionResult({ tokensBefore: 120000, tokensAfter: 48000, durationMs: 65000 });
    expect(line).toContain('1m 5s');
    expect(line).not.toContain('65.0s');
  });

  test('gate off (KHY_COMPACTION_CC_FORMAT=0) → legacy toFixed(1) duration byte-fallback', () => {
    const prev = process.env.KHY_COMPACTION_CC_FORMAT;
    process.env.KHY_COMPACTION_CC_FORMAT = '0';
    try {
      const line = formatCompactionResult({ tokensBefore: 120000, tokensAfter: 48000, durationMs: 65000 });
      expect(line).toContain('65.0s');
      expect(line).not.toContain('1m 5s');
    } finally {
      if (prev === undefined) delete process.env.KHY_COMPACTION_CC_FORMAT;
      else process.env.KHY_COMPACTION_CC_FORMAT = prev;
    }
  });

  test('omits duration when not reported', () => {
    const line = formatCompactionResult({ tokensBefore: 9000, tokensAfter: 3000 });
    expect(line).toContain('9k → 3k');
    expect(line).not.toContain('s）');
  });

  test('returns empty when numbers are missing or did not drop', () => {
    expect(formatCompactionResult({})).toBe('');
    expect(formatCompactionResult(null)).toBe('');
    expect(formatCompactionResult({ tokensBefore: 100, tokensAfter: 200 })).toBe('');
    expect(formatCompactionResult({ tokensBefore: 100, tokensAfter: 100 })).toBe('');
  });

  test('gate off (KHY_COMPACTION_CC_TOKENS=0) → legacy .0 byte-fallback', () => {
    const prev = process.env.KHY_COMPACTION_CC_TOKENS;
    process.env.KHY_COMPACTION_CC_TOKENS = '0';
    try {
      const line = formatCompactionResult({ tokensBefore: 120000, tokensAfter: 48000, durationMs: 1500 });
      expect(line).toContain('120.0k');
      expect(line).toContain('48.0k');
      expect(line).toContain('节省 72.0k');
    } finally {
      if (prev === undefined) delete process.env.KHY_COMPACTION_CC_TOKENS;
      else process.env.KHY_COMPACTION_CC_TOKENS = prev;
    }
  });
});
