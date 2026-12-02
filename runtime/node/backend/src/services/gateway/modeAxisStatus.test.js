'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  emitSoftFail,
  emitUnrecognized,
  emitObserve,
  observeText,
  explicitlyExpressed,
} = require('./modeAxisStatus');

function recorder() {
  const seen = [];
  const emitStatus = (t) => seen.push(t);
  return { seen, emitStatus };
}

// 与仓内档位卡 economy/extreme 卡同构的最小 mode 形状（_card.modes 决定「可用档名」列表）。
function fakeMode(over = {}) {
  return {
    requested: 'econemy',
    used: 'auto',
    unrecognized: true,
    floor: 'T3',
    ceiling: 'T0',
    label: 'Auto',
    _card: { modes: { auto: {}, extreme: {}, perf: {}, economy: {} } },
    ...over,
  };
}

test('emitSoftFail：文案逐字节，falsy 不发', () => {
  const r = recorder();
  emitSoftFail(r.emitStatus, null);
  assert.deepStrictEqual(r.seen, []);
  emitSoftFail(r.emitStatus, '档位卡解析失败(请求档=auto)，落 perf');
  assert.deepStrictEqual(r.seen, ['路由降级: 档位卡解析失败(请求档=auto)，落 perf｜本档仅按中间档定带，不静默改道']);
});

test('emitUnrecognized：点名请求档与可用档名；非 unrecognized 不发', () => {
  const r = recorder();
  emitUnrecognized(r.emitStatus, fakeMode());
  assert.deepStrictEqual(r.seen, [
    '路由档名未识别: "econemy"｜不降档，按默认档 auto 跑（可用档名: auto/extreme/perf/economy）',
  ]);
  const quiet = recorder();
  emitUnrecognized(quiet.emitStatus, fakeMode({ unrecognized: false }));
  assert.deepStrictEqual(quiet.seen, []);
  const noCard = recorder();
  emitUnrecognized(noCard.emitStatus, fakeMode({ _card: null }));
  assert.deepStrictEqual(noCard.seen, [
    '路由档名未识别: "econemy"｜不降档，按默认档 auto 跑（可用档名: 卡不可读）',
  ]);
});

test('emitObserve：档名/定带/winner/成本项未参与 文案逐字节；缺 winner 不发', () => {
  const mode = fakeMode({ unrecognized: false, used: 'economy', label: '经济', floor: 'T2', ceiling: 'T1' });
  const vRanked = {
    winner: { adapter: 'textonly', model: 'text-only-model', tier: 'T2' },
    cost: { participated: false, coverage: { usable: 0, total: 1 } },
  };
  assert.equal(
    observeText(mode, vRanked),
    '路由(按档名 经济 定带 T2–T1，本阶段只观测未改道): textonly/text-only-model (T2)｜成本项未参与(价表可用 0/1)'
  );
  const r = recorder();
  emitObserve(r.emitStatus, mode, vRanked);
  assert.deepStrictEqual(r.seen, [observeText(mode, vRanked)]);
  const quiet = recorder();
  emitObserve(quiet.emitStatus, mode, { ...vRanked, winner: null });
  assert.deepStrictEqual(quiet.seen, []);
});

test('emitObserve：成本项参与时的 λ 文案', () => {
  const mode = fakeMode({ unrecognized: false, used: 'perf', label: '性能', floor: 'T1', ceiling: 'T0' });
  const text = observeText(mode, {
    winner: { adapter: 'a', model: 'm', tier: 'T0' },
    cost: { participated: true, lambda: 0.25 },
  });
  assert.equal(text, '路由(按档名 性能 定带 T1–T0，本阶段只观测未改道): a/m (T0)｜成本项 λ=0.25');
});

test('三条 emit 对抛错的 emitStatus 静默受护，绝不外抛', () => {
  const bomb = () => {
    throw new Error('emit failed');
  };
  assert.doesNotThrow(() => emitSoftFail(bomb, 'x'));
  assert.doesNotThrow(() => emitUnrecognized(bomb, fakeMode()));
  assert.doesNotThrow(() =>
    emitObserve(bomb, fakeMode({ unrecognized: false }), {
      winner: { adapter: 'a', model: 'm', tier: 'T2' },
      cost: null,
    })
  );
});

test('explicitlyExpressed：三者之一为真，全缺为假；env/options 坏入参不抛', () => {
  assert.equal(explicitlyExpressed({ GATEWAY_ROUTING_MODE: 'auto' }, {}), true);
  assert.equal(explicitlyExpressed({ KHY_ROUTE_DEMAND: '1' }, {}), true);
  assert.equal(explicitlyExpressed({ KHY_ROUTE_DEMAND: '0' }, {}), true, '显式关也是表态');
  assert.equal(explicitlyExpressed({}, { routeMode: ' EXTREME ' }), true);
  assert.equal(explicitlyExpressed({}, {}), false);
  assert.equal(explicitlyExpressed({ GATEWAY_ROUTING_MODE: '   ' }, { routeMode: '' }), false);
  assert.equal(explicitlyExpressed(null, null), false);
});
