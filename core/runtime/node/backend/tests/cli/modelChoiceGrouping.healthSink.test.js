'use strict';

/**
 * modelChoiceGrouping.healthSink.test.js — 锁定 [DESIGN-ARCH-228] 的分序语义：
 * 门控 KHY_MODEL_PICKER_HEALTH_SINK 默认开时，实测异常（healthTier ∈ {exhausted, flappy}）
 * 的条目在**每个 verified 分区内部**沉尾；门控关 → 恒等置换，逐字节回退今日行为。
 *
 * 与 verifiedFirst 是两根不同的轴（`存在性` vs `可用性`），本文件专门钉这根新轴，
 * 以及两根轴串联时的四分区次序。
 *
 * 纯函数测试，零渲染、零 IO。
 */
const grouping = require('../../../../../../terminal/src/cli/modelChoiceGrouping');

const OFF_BOTH = {
  KHY_MODEL_PICKER_VERIFIED_FIRST: '0',
  KHY_MODEL_PICKER_HEALTH_SINK: '0',
};

/** 构造一条 choice。health 传 'exhausted' | 'flappy' | undefined（无字段）。 */
function choice(model, group, { unverified = false, health } = {}) {
  const c = {
    name: model,
    primary: model,
    secondary: health ? `⚠ ${health}` : '',
    group,
    value: { adapter: 'api', model },
    unverified: unverified === true,
    disabled: false,
  };
  if (health) {
    c.healthTier = health;
  }
  return c;
}

function idsOf(list) {
  return list.map((c) => c.value.model);
}

describe('healthTierOf 判据（结构化字段，绝不反解析展示串）', () => {
  test('无字段 / 空串 / null → null（「不知道」，不沉尾）', () => {
    expect(grouping.healthTierOf(undefined)).toBeNull();
    expect(grouping.healthTierOf(null)).toBeNull();
    expect(grouping.healthTierOf({})).toBeNull();
    expect(grouping.healthTierOf({ healthTier: '' })).toBeNull();
    expect(grouping.healthTierOf({ healthTier: null })).toBeNull();
  });

  test('exhausted / flappy → degraded；大小写与空白不敏感', () => {
    expect(grouping.healthTierOf({ healthTier: 'exhausted' })).toBe('degraded');
    expect(grouping.healthTierOf({ healthTier: 'flappy' })).toBe('degraded');
    expect(grouping.healthTierOf({ healthTier: 'EXHAUSTED' })).toBe('degraded');
    expect(grouping.healthTierOf({ healthTier: '  Flappy  ' })).toBe('degraded');
  });

  test('stable / 未知值 → ok（fail-open：判不出问题就不动次序）', () => {
    expect(grouping.healthTierOf({ healthTier: 'stable' })).toBe('ok');
    expect(grouping.healthTierOf({ healthTier: 'garbage' })).toBe('ok');
  });

  test('choice 为 null 不抛（曾因 == 优先级把三元 else 分支的求值漏过去）', () => {
    expect(() => grouping.healthTierOf(null)).not.toThrow();
    expect(() => grouping.stableGroupOrder([null, choice('a', 'G', {})])).not.toThrow();
  });

  test('展示串里写「⚠ 额度墙」但无结构化字段 → 不沉尾（反解析禁令）', () => {
    const fake = { name: 'x', primary: 'x', secondary: '⚠ 额度墙', group: 'G', value: { adapter: 'api', model: 'x' } };
    expect(grouping.healthTierOf(fake)).toBeNull();
  });
});

describe('healthSinkEnabled 门控', () => {
  test('默认开；0/false/off/no 关', () => {
    expect(grouping.healthSinkEnabled({})).toBe(true);
    expect(grouping.healthSinkEnabled({ KHY_MODEL_PICKER_HEALTH_SINK: '1' })).toBe(true);
    for (const off of ['0', 'false', 'off', 'no']) {
      expect(grouping.healthSinkEnabled({ KHY_MODEL_PICKER_HEALTH_SINK: off })).toBe(false);
    }
  });
});

describe('stableGroupOrder health-sink（门控默认开）', () => {
  const mixed = [
    choice('wall-a', 'Zen', { health: 'exhausted' }),
    choice('ok-b', 'Zen', {}),
    choice('flaky-c', 'Step', { health: 'flappy' }),
    choice('ok-d', 'Step', {}),
    choice('ok-e', 'Claude', {}),
  ];

  test('异常条目沉到该分区之末，健康条目保持组聚拢与相对顺序', () => {
    // 三个组首现序：Zen、Step、Claude。健康分区 = [ok-b(Zen), ok-d(Step), ok-e(Claude)]；
    // 异常分区 = [wall-a(Zen), flaky-c(Step)]，各自重新聚拢后接在后面。
    expect(idsOf(grouping.stableGroupOrder(mixed))).toEqual([
      'ok-b',
      'ok-d',
      'ok-e',
      'wall-a',
      'flaky-c',
    ]);
  });

  test('纯置换：不丢不重', () => {
    const ordered = grouping.stableGroupOrder(mixed);
    expect(ordered.slice().sort((a, b) => a.name.localeCompare(b.name))).toEqual(
      mixed.slice().sort((a, b) => a.name.localeCompare(b.name))
    );
  });

  test('没有任何异常条目 → 与今日行为同序（不引入额外重排）', () => {
    const allOk = [choice('b', 'G2'), choice('a', 'G1'), choice('c', 'G1')];
    expect(idsOf(grouping.stableGroupOrder(allOk))).toEqual(['b', 'a', 'c']);
  });

  test('沉尾在聚拢**之前**切分区：组不会被打散', () => {
    // 若先聚拢再沉尾，Zen 组的 wall-a 会被从组里抽走，标题与其内容就对不上。
    const ordered = grouping.stableGroupOrder(mixed);
    const groups = ordered.map((c) => c.group);
    // 每个组在自己的分区内连续出现
    expect(groups).toEqual(['Zen', 'Step', 'Claude', 'Zen', 'Step']);
  });
});

describe('两根轴串联（verified-first × health-sink）', () => {
  const mixed = [
    choice('ghost-ok', 'Claude Code', { unverified: true }),
    choice('wall', 'Zen', { health: 'exhausted' }),
    choice('real-ok', 'Zen', {}),
    choice('ghost-wall', 'Claude Code', { unverified: true, health: 'exhausted' }),
  ];

  test('四分区次序：[实测·健康] [实测·异常] [未证实·健康] [未证实·异常]', () => {
    expect(idsOf(grouping.stableGroupOrder(mixed))).toEqual([
      'real-ok',
      'wall',
      'ghost-ok',
      'ghost-wall',
    ]);
  });

  test('只关 health-sink → 仅 verified-first 生效（逐字节回退该轴）', () => {
    // verified 分区 = [wall(Zen), real-ok(Zen)]，未证实分区 = [ghost-ok, ghost-wall](Claude Code)。
    // health-sink 关 ⇒ 分区内只做组聚拢、保持原相对顺序，wall 仍排在 real-ok 之前。
    const onlyVerified = grouping.stableGroupOrder(mixed, { KHY_MODEL_PICKER_HEALTH_SINK: '0' });
    expect(idsOf(onlyVerified)).toEqual(['wall', 'real-ok', 'ghost-ok', 'ghost-wall']);
  });

  test('只关 verified-first → health-sink 仍生效', () => {
    // 单分区 [ghost-ok(CC), wall(Zen), real-ok(Zen), ghost-wall(CC)] 按健康度切：
    // 健康 = [ghost-ok, real-ok]（组首现序 CC、Zen），异常 = [wall(Zen), ghost-wall(CC)]。
    const onlyHealth = grouping.stableGroupOrder(mixed, { KHY_MODEL_PICKER_VERIFIED_FIRST: '0' });
    expect(idsOf(onlyHealth)).toEqual(['ghost-ok', 'real-ok', 'wall', 'ghost-wall']);
  });
});

describe('stableGroupOrder 门全关（逐字节回退）', () => {
  test('两根轴都不生效 → 只按首现组序聚拢，与改前同序', () => {
    const mixed = [
      choice('wall-a', 'Zen', { health: 'exhausted' }),
      choice('ok-b', 'Zen', {}),
      choice('flaky-c', 'Step', { health: 'flappy' }),
      choice('ok-d', 'Step', {}),
    ];
    expect(idsOf(grouping.stableGroupOrder(mixed, OFF_BOTH))).toEqual([
      'wall-a',
      'ok-b',
      'flaky-c',
      'ok-d',
    ]);
  });

  test('旧数据形状（无 unverified 也无 healthTier）→ 行为不变', () => {
    const legacy = [
      { name: 'x', group: 'G1', value: { adapter: 'api', model: 'x' } },
      { name: 'y', group: 'G2', value: { adapter: 'api', model: 'y' } },
      { name: 'z', group: 'G1', value: { adapter: 'api', model: 'z' } },
    ];
    expect(idsOf(grouping.stableGroupOrder(legacy))).toEqual(['x', 'z', 'y']);
    expect(idsOf(grouping.stableGroupOrder(legacy, OFF_BOTH))).toEqual(['x', 'z', 'y']);
  });
});
