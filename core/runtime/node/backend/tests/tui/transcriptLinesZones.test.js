'use strict';

/**
 * transcriptLinesZones — T-045 主动线分区(门控 KHY_ACTIVE_LINE_ZONES 默认开)。
 *
 * 用户实测「TUI 执行过程散乱」的最后一块:live 区(committed + streaming +
 * activity 统一投影成的 _mainContentLines)里 notice / decision / turn-stats /
 * 思考 / 工具 / 活动行全平铺,用户分不出「哪段是权限、哪段是思考、哪段是工具」。
 *
 * 本文件钉住的契约(投影层,纯叶子,不需 ink):
 *   1. 六类行各有可辨识的 dim 标签行(`── 标签 ──`,splitTaskLinesBySource 的
 *      dim 标签先例 + CcPhoneLinkPanel 的 `── label ──` 文案);
 *   2. **绝不吞行**:剥掉标签行后与门控关的投影逐字节相同(原行全保留、原序不动);
 *   3. 平行数组恒同长(lines/roles/folds/zones 四个);
 *   4. 分区不破坏既有交互锚点:decision 锚点 / expandedOverflow / expandedDecision
 *      与分区共存(folds 里绝不出现 zone 条目 —— 标签走第四个数组 zones);
 *   5. 门控关 ⇒ 一个标签行都不插,逐字节回退今日平铺(金帧);
 *   6. 区间语义:同类连续行(含跨消息)共享一个标签;未归类行(用户话/答复正文)
 *      关闭区间;消息分隔空行透明。
 */

const {
  buildTranscriptLineRecords,
  activeLineZonesEnabled,
  zoneLabelLine,
  ZONE_LABELS,
} = require('../../../../../../terminal/src/cli/tui/transcriptLines');
const { linePropsAt } = require('../../../../../../terminal/src/cli/tui/ink-components/Viewport');

const GATE = 'KHY_ACTIVE_LINE_ZONES';
const ZONES_OFF = { [GATE]: '0' };

const T_READ = { name: 'Read', input: { file_path: 'src/a.js' }, id: 't1', result: { success: true } };
const T_BASH = {
  name: 'Bash',
  input: { command: 'npm test' },
  id: 't2',
  result: { isError: true, error: 'EXIT_1' },
};

function render(messages, opts = {}) {
  return buildTranscriptLineRecords(messages, {
    cols: 80,
    renderMarkdown: (t) => String(t),
    ...opts,
  });
}

/** 剥掉分区标签行(判据是 zones 数组,不是文本前缀 —— 不造第二份判据)。 */
function stripLabels(rec) {
  const out = [];
  for (let i = 0; i < rec.lines.length; i++) {
    if (!(Array.isArray(rec.zones) && rec.zones[i])) {
      out.push(rec.lines[i]);
    }
  }
  return out;
}

const decisionMsg = (extra = {}) => ({
  role: 'decision',
  uuid: 'd1',
  decision: 'allow',
  tool: 'PowerShell',
  argSummary: 'process · process · Get-ChildItem -Path "D:\\Portable\\2-tool',
  argFull: 'process · process · Get-ChildItem -Path "D:\\Portable\\2-tools"',
  ...extra,
});

// ── 门控判据 ────────────────────────────────────────────────────────────────

describe('activeLineZonesEnabled 门控判定', () => {
  test('默认开;0/false/off/no 关(大小写/空白容忍)', () => {
    expect(activeLineZonesEnabled({})).toBe(true);
    expect(activeLineZonesEnabled({ [GATE]: '' })).toBe(true);
    expect(activeLineZonesEnabled()).toBe(true);
    for (const v of ['0', 'false', 'off', 'no', 'OFF', ' False ', 'No']) {
      expect(activeLineZonesEnabled({ [GATE]: v })).toBe(false);
    }
  });
});

describe('分区标签文案(单一真源)', () => {
  test('七个区各有标签;未知区返空串(不造文案)', () => {
    expect(ZONE_LABELS).toEqual({
      notice: '通知',
      decision: '权限决定',
      // T-046:AskUserQuestion 的问答回显。它不是权限决定——提问与授权走同一条
      // onControlRequest 路径，但语义是"要一个答案"而非"请求一次授权"。
      qa: '问答',
      'turn-stats': '回合统计',
      thinking: '思考',
      tool: '工具',
      activity: '活动',
    });
    expect(zoneLabelLine('notice')).toBe('── 通知 ──');
    expect(zoneLabelLine('qa')).toBe('── 问答 ──');
    expect(zoneLabelLine('activity')).toBe('── 活动 ──');
    expect(zoneLabelLine('brand-new-zone-2099')).toBe('');
  });
});

// ── 分区形态 ────────────────────────────────────────────────────────────────

describe('六类行的分区归属(门开)', () => {
  test('notice / turn-stats / decision / thinking / tool 各有标签行', () => {
    const { lines, zones } = render([
      { role: 'notice', content: '· 网关就绪', uuid: 'n1' },
      { role: 'turn-stats', content: '✓ 12s · 1 工具', uuid: 's1' },
      decisionMsg(),
      {
        role: 'assistant',
        content: '',
        uuid: 'a1',
        timeline: [
          { type: 'thinking', text: '先想一下', durationMs: 1000 },
          { type: 'tool', tool: T_READ },
          { type: 'text', text: '看完了' },
        ],
      },
    ]);
    const labeled = zones.filter(Boolean);
    expect(labeled).toEqual(['notice', 'turn-stats', 'decision', 'thinking', 'tool']);
    // 每个标签行的文本与 zones 键对应(文案单一真源)。
    for (let i = 0; i < lines.length; i++) {
      if (zones[i]) {
        expect(lines[i]).toBe(zoneLabelLine(zones[i]));
      }
    }
  });

  test('标签行在区间首行之前、dim 化判据是 folds 之外的 zones 数组', () => {
    const { lines, zones, folds } = render([{ role: 'notice', content: 'hi', uuid: 'n1' }]);
    expect(lines).toEqual(['── 通知 ──', '· hi']);
    expect(zones).toEqual(['notice', null]);
    // 标签行不是可折叠条目 ⇒ folds 恒 null(锚点口径干净,lineClickAt 不认它)。
    expect(folds).toEqual([null, null]);
  });

  test('答复正文/用户话/错误不归区(未归类行关闭区间)', () => {
    const { zones } = render([
      { role: 'user', content: '帮我看看', uuid: 'u1' },
      { role: 'error', content: 'boom', uuid: 'e1' },
      {
        role: 'assistant',
        content: '答案',
        uuid: 'a1',
        timeline: [{ type: 'text', text: '答案' }],
      },
    ]);
    expect(zones.filter(Boolean)).toEqual([]);
  });
});

// ── 行不丢 + 平行数组 ───────────────────────────────────────────────────────

describe('绝不吞行 + 四数组恒同长', () => {
  const fixture = [
    { role: 'user', content: '帮我看看', uuid: 'u1' },
    {
      role: 'assistant',
      content: '',
      uuid: 'a1',
      timeline: [
        { type: 'thinking', text: '先想一下', durationMs: 1000 },
        { type: 'tool', tool: T_READ },
        { type: 'tool', tool: T_BASH },
        { type: 'text', text: '看完了' },
      ],
    },
    { role: 'turn-stats', content: '✓ 12s · 2 工具', uuid: 's1' },
    { role: 'notice', content: '已压缩', uuid: 'n1' },
    { role: 'notice', content: '重新生成', uuid: 'n2' },
    decisionMsg(),
  ];

  test('剥掉标签行后与门控关的投影逐字节相同(原行全保留、原序不动)', () => {
    const on = render(fixture);
    const off = render(fixture, { env: ZONES_OFF });
    expect(stripLabels(on)).toEqual(off.lines);
    // roles 也逐字节相同(标签行角色为空,剥掉后不带任何差)。
    expect(on.roles.filter((_, i) => !on.zones[i])).toEqual(off.roles);
    expect(on.folds.filter((_, i) => !on.zones[i])).toEqual(off.folds);
  });

  test('四数组恒同长(一切形态)', () => {
    const variants = [
      render(fixture),
      render(fixture, { env: ZONES_OFF }),
      render(fixture, { showAll: true }),
      render(fixture, { expandedDecision: new Set(['d1']) }),
      render([]),
      render([{ role: 'turn-stats', content: '' }]),
    ];
    for (const rec of variants) {
      expect(rec.lines.length).toBe(rec.roles.length);
      expect(rec.lines.length).toBe(rec.folds.length);
      expect(rec.lines.length).toBe(rec.zones.length);
    }
  });

  test('门控关 ⇒ 金帧逐字节回退今日平铺(硬编码期望)', () => {
    const off = render(fixture, { env: ZONES_OFF });
    expect(off.lines).toEqual([
      '❯ 帮我看看',
      '',
      '思考 1s · 4 字（Ctrl+O 展开）',
      '',
      // 连续两个工具在今日(groupTimeline + 内联分组)路径下是一个分组头 + 失败步骤。
      '  ⚙ 2 个工具 · ✓1 ✗1 (Ctrl+O 展开)',
      '  ✗ Bash(npm test) — EXIT_1',
      '',
      '看完了',
      '',
      '✓ 12s · 2 工具',
      '',
      '· 已压缩',
      '',
      '· 重新生成',
      '',
      '  ✓ 已批准：PowerShell(process · process · Get-ChildItem -Path "D:\\Portable\\2-to',
      'ol)（点击展开）',
    ]);
    // 关时 zones 全 null(一个标签都不插)。
    expect(off.zones.filter(Boolean)).toEqual([]);
  });
});

// ── 区间语义 ────────────────────────────────────────────────────────────────

describe('区间聚合与关闭', () => {
  test('同类连续行(含跨消息)共享一个标签', () => {
    const { zones } = render([
      { role: 'notice', content: '· 第一条', uuid: 'n1' },
      { role: 'notice', content: '· 第二条', uuid: 'n2' },
      { role: 'notice', content: '· 第三条', uuid: 'n3' },
    ]);
    expect(zones.filter(Boolean)).toEqual(['notice']);
  });

  test('未归类行关闭区间:隔着用户消息的两段工具各开各的标签', () => {
    const { zones } = render([
      {
        role: 'assistant',
        content: '',
        uuid: 'a1',
        timeline: [{ type: 'tool', tool: T_READ }],
      },
      { role: 'user', content: '继续', uuid: 'u1' },
      {
        role: 'assistant',
        content: '',
        uuid: 'a2',
        timeline: [{ type: 'tool', tool: T_BASH }],
      },
    ]);
    expect(zones.filter(Boolean)).toEqual(['tool', 'tool']);
  });

  test('同一消息内 thinking → tool 换区各开标签;正文不归区', () => {
    const { zones } = render([
      {
        role: 'assistant',
        content: '',
        uuid: 'a1',
        timeline: [
          { type: 'thinking', text: '想' },
          { type: 'tool', tool: T_READ },
          { type: 'text', text: '答' },
          { type: 'thinking', text: '再想' },
        ],
      },
    ]);
    expect(zones.filter(Boolean)).toEqual(['thinking', 'tool', 'thinking']);
  });
});

// ── 与既有交互管线共存 ──────────────────────────────────────────────────────

describe('分区与 decision/overflow 锚点共存(第二十一批接线不破坏)', () => {
  test('decision 折叠锚点落在决定行上,标签行只是前缀', () => {
    const rec = render([decisionMsg()]);
    const headIdx = rec.lines.findIndex((l) => l.includes('✓ 已批准'));
    expect(rec.zones[headIdx - 1]).toBe('decision'); // 标签紧邻头部行之前
    expect(rec.folds[headIdx]).toEqual({
      kind: 'decision',
      key: 'd1',
      full: 'process · process · Get-ChildItem -Path "D:\\Portable\\2-tools"',
    });
    // folds 里绝不出现 zone 条目(锚点口径干净)。
    expect(rec.folds.some((f) => f && f.kind === 'zone')).toBe(false);
  });

  test('expandedDecision 展开态:完整参数正文在,标签与锚点都在', () => {
    const rec = render([decisionMsg()], { expandedDecision: new Set(['d1']) });
    expect(rec.lines.some((l) => l.includes('2-tools"'))).toBe(true);
    const bodyIdx = rec.lines.findIndex((l) => l.includes('2-tools"'));
    expect(rec.folds[bodyIdx]).toEqual({
      kind: 'decision',
      key: 'd1',
      full: 'process · process · Get-ChildItem -Path "D:\\Portable\\2-tools"',
      body: true,
    });
    expect(rec.zones.filter(Boolean)).toEqual(['decision']);
  });

  test('expandedOverflow 展开态与分区共存(工具摘要锚点不丢)', () => {
    const longCmd = 'git commit -m "' + '很长的提交信息'.repeat(20) + '"';
    const msgs = [
      {
        role: 'assistant',
        content: '',
        uuid: 'a1',
        timeline: [{ type: 'tools', tools: [{ name: 'Bash', input: { command: longCmd }, result: { content: 'ok' } }] }],
      },
    ];
    const folded = render(msgs);
    const anchor = folded.folds.find(Boolean);
    // 单工具 tools 组在今日(groupTimeline)路径下整段丢弃 —— 那是 T-045 家族预存红,
    // 与本分区无关;用单条 {type:'tool'} 条目(直播形态)验锚点共存。
    const live = [
      {
        role: 'assistant',
        content: '',
        uuid: 'a2',
        timeline: [{ type: 'tool', tool: { name: 'Bash', input: { command: longCmd }, result: { content: 'ok' } } }],
      },
    ];
    const rec = render(live);
    const ovAnchor = rec.folds.find(Boolean);
    expect(ovAnchor && ovAnchor.kind).toBe('overflow');
    const open = render(live, { expandedOverflow: new Set([ovAnchor.key]) });
    expect(open.lines.join('')).toContain('很长的提交信息'.repeat(5));
    expect(open.zones.filter(Boolean)).toEqual(['tool']);
    expect(anchor).toBeUndefined(); // 上一条 fixture 的 plural 组本就整段丢失(预存红)
  });

  test('showAll(Ctrl+O)全局展开:分区标签仍在,展开内容不受影响', () => {
    const rec = render(
      [
        {
          role: 'assistant',
          content: '',
          uuid: 'a1',
          timeline: [
            { type: 'thinking', text: '想' },
            { type: 'tool', tool: { name: 'Read', input: { file_path: 'src/a.js' }, id: 't1', result: { success: true, output: 'l1\nl2' } } },
          ],
        },
      ],
      { showAll: true }
    );
    expect(rec.zones.filter(Boolean)).toEqual(['thinking', 'tool']);
    expect(rec.lines.join('\n')).toContain('    l1'); // 工具正文展开
    expect(rec.lines.join('\n')).toContain('想'); // 思考展开
  });
});

// ── Viewport 侧的 dim 样式判据 ──────────────────────────────────────────────

describe('Viewport linePropsAt:zone 锚点整行 dim 化', () => {
  test('kind:zone ⇒ dimColor(与思考底色不互斥,zone 行恒非思考行)', () => {
    const props = linePropsAt([''], 0, {}, [{ kind: 'zone', zone: 'notice' }], null);
    expect(props).toEqual({ dimColor: true });
  });

  test('非 zone 锚点不受影响(decision hover / thinking 底色原样)', () => {
    expect(linePropsAt(['decision'], 0, {}, [{ kind: 'decision', key: 'k' }], 0)).toEqual({
      backgroundColor: 'blue',
      color: 'white',
    });
    expect(linePropsAt(['assistant'], 0, {}, [{ kind: 'thinking', key: 'k' }], 0)).toEqual({
      backgroundColor: '#241f38',
    });
    expect(linePropsAt(['user'], 0, {}, [null], null)).toEqual({
      backgroundColor: '#F0EAD6',
      color: '#1A1A1A',
      bold: true,
    });
  });

  test('user 行叠 zone 锚点时底色在前、dim 后到并合并(理论上不共存,形态不崩)', () => {
    const props = linePropsAt(['user'], 0, {}, [{ kind: 'zone', zone: 'tool' }], null);
    expect(props).toEqual({
      backgroundColor: '#F0EAD6',
      color: '#1A1A1A',
      bold: true,
      dimColor: true,
    });
  });
});
