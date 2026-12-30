'use strict';

/**
 * modelChoiceGrouping.verifiedFirst.test.js — 锁定 T-029 步骤 3 的分组语义：
 * 门控 KHY_MODEL_PICKER_VERIFIED_FIRST 默认开时，[未证实] 条目沉到实测条目之后
 * （两分区各自保持组聚拢）；门控关 → 与改前逐字节同序（恒等置换路径）。
 * 纯函数测试，零渲染、零 IO。
 */
const grouping = require('../../../../../../terminal/src/cli/modelChoiceGrouping');

const OFF_ENV = { KHY_MODEL_PICKER_VERIFIED_FIRST: '0' };

function choice(model, group, unverified) {
  return {
    name: model,
    primary: model,
    secondary: unverified ? '[未证实·内置]' : '',
    group,
    value: { adapter: 'claude', model },
    unverified: unverified === true,
    disabled: false,
  };
}

function idsOf(list) {
  return list.map((c) => c.value.model);
}

describe('verifiedFirstEnabled 门控', () => {
  test('默认开；0/false/off/no 关', () => {
    expect(grouping.verifiedFirstEnabled({})).toBe(true);
    expect(grouping.verifiedFirstEnabled({ KHY_MODEL_PICKER_VERIFIED_FIRST: '1' })).toBe(true);
    for (const off of ['0', 'false', 'off', 'no']) {
      expect(grouping.verifiedFirstEnabled({ KHY_MODEL_PICKER_VERIFIED_FIRST: off })).toBe(false);
    }
  });
});

describe('stableGroupOrder verified-first（门控默认开）', () => {
  const mixed = [
    choice('ghost-a', 'Claude Code', true),
    choice('real-b', 'API Pool', false),
    choice('ghost-c', 'Claude Code', true),
    choice('real-d', 'Claude Code', false),
    choice('real-e', 'API Pool', false),
    choice('ghost-f', 'Claude Code', true),
  ];

  test('未验证条目整体沉尾，实测条目保持组聚拢与相对顺序', () => {
    const ordered = grouping.stableGroupOrder(mixed);
    expect(idsOf(ordered)).toEqual(['real-b', 'real-e', 'real-d', 'ghost-a', 'ghost-c', 'ghost-f']);
  });

  test('纯置换：不丢不重', () => {
    const ordered = grouping.stableGroupOrder(mixed);
    expect(ordered.slice().sort((a, b) => a.name.localeCompare(b.name))).toEqual(
      mixed.slice().sort((a, b) => a.name.localeCompare(b.name))
    );
  });

  test('全实测 / 全未验证 → 与今日行为同序（不引入额外重排）', () => {
    const allVerified = [choice('b', 'G2', false), choice('a', 'G1', false), choice('c', 'G1', false)];
    expect(idsOf(grouping.stableGroupOrder(allVerified))).toEqual(['b', 'a', 'c']);
    const allUnverified = [choice('b', 'G2', true), choice('a', 'G1', true), choice('c', 'G1', true)];
    expect(idsOf(grouping.stableGroupOrder(allUnverified))).toEqual(['b', 'a', 'c']);
  });
});

describe('stableGroupOrder 门控关（逐字节回退）', () => {
  test('unverified 条目不沉尾，组聚拢语义与改前一致', () => {
    const mixed = [
      choice('ghost-a', 'Claude Code', true),
      choice('real-b', 'API Pool', false),
      choice('ghost-c', 'Claude Code', true),
      choice('real-d', 'Claude Code', false),
    ];
    // 改前行为：按首现组序聚拢（Claude Code 在前），unverified 与实测混排
    expect(idsOf(grouping.stableGroupOrder(mixed, OFF_ENV))).toEqual([
      'ghost-a',
      'ghost-c',
      'real-d',
      'real-b',
    ]);
  });

  test('无 choice.unverified 字段的调用方（旧数据形状）→ 行为不变', () => {
    const legacy = [
      { name: 'x', group: 'G1', value: { adapter: 'api', model: 'x' } },
      { name: 'y', group: 'G2', value: { adapter: 'api', model: 'y' } },
      { name: 'z', group: 'G1', value: { adapter: 'api', model: 'z' } },
    ];
    expect(idsOf(grouping.stableGroupOrder(legacy))).toEqual(['x', 'z', 'y']);
    expect(idsOf(grouping.stableGroupOrder(legacy, OFF_ENV))).toEqual(['x', 'z', 'y']);
  });
});

describe('buildEntries 与 verified-first 协作', () => {
  test('沉尾的未验证分区按组画出标题（≥MIN_GROUP_FOR_SECTION 时）', () => {
    const mixed = [
      choice('real-b', 'API Pool', false),
      choice('real-e', 'API Pool', false),
      choice('ghost-a', 'Claude Code', true),
      choice('ghost-c', 'Claude Code', true),
    ];
    const entries = grouping.buildEntries(grouping.stableGroupOrder(mixed), '');
    const sections = entries.filter((e) => e.kind === 'section');
    expect(sections.map((s) => s.name)).toEqual(['API Pool', 'Claude Code']);
    expect(sections.map((s) => s.count)).toEqual([2, 2]);
  });
});
