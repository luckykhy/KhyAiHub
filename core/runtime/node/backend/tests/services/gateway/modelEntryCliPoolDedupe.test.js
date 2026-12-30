'use strict';

/**
 * modelEntryCliPoolDedupe.test.js — 同源清单只留一个入口。
 *
 * commandcode（本地 cmdc CLI，起子进程、过委派审批）与 commandcode-free（HTTP 池，
 * 同一端点）会把同一份模型清单摆成两组名字几乎一样的行；用户选中 CLI 那组就被要求
 * 批准「外部智能体」（2026-12-14 连中两次）。池在时 CLI 组必须整组让位——这是
 * 「选模型就是调 API」的唯一保证。
 */

const test = require('node:test');
const assert = require('node:assert');

const { collectModelEntries } = require('../../../src/services/gateway/modelEntryCollection.js');

function stubGateway(statuses, modelsByType) {
  return {
    isInitialized: () => true,
    getStatus: () => statuses,
    listModels: async (type) => modelsByType[type] || [],
    testAdapter: async () => ({
      connectivity: { success: true, latencyMs: 1 },
      generation: { success: true },
    }),
  };
}

const OK = (type, name) => ({ type, name, enabled: true, available: true, detail: 'stub' });

test('池在同端点时，本地 CLI 组整组让位并给出说明', async () => {
  const notices = [];
  const out = await collectModelEntries({
    gateway: stubGateway([OK('commandcode', 'CommandCode'), OK('api', 'API')], {
      commandcode: [{ id: 'reflection/beam:free', name: 'reflection/beam:free' }],
      api: [
        {
          // 池条目的 model 是 `api:<poolKey>:<model>`（与终端钉选同一对值）
          id: 'api:commandcode-free:reflection/beam:free',
          name: 'Command Code (Free) / reflection/beam:free',
          provider: 'api',
          upstreamProvider: 'Command Code (Free)',
        },
      ],
    }),
    onNotice: (m) => notices.push(String(m)),
    onError() {},
  });

  const cliRows = out.entries.filter((e) => e.value.adapter === 'commandcode');
  assert.equal(cliRows.length, 0, '本地 CLI 行不得与池同列（选了就弹委派审批）');

  const poolRow = out.entries.find((e) => e.value.adapter === 'api');
  assert.ok(poolRow, 'HTTP 池那行必须还在');
  assert.equal(poolRow.agent, undefined, '池行不是本地智能体');
  assert.deepEqual(
    poolRow.aliases,
    ['commandcode/reflection/beam:free'],
    '池行要记住它替代的旧 CLI 行 id，桌面据此把旧持久化选中迁到直连行'
  );

  assert.ok(
    notices.some((n) => n.includes('已合并 commandcode')),
    '去重必须留一句可解释的说明，不能静默少一组'
  );
});

test('没有覆盖它的池时，本地 CLI 组照常列出', async () => {
  const out = await collectModelEntries({
    gateway: stubGateway([OK('commandcode', 'CommandCode')], {
      commandcode: [{ id: 'reflection/beam:free', name: 'reflection/beam:free' }],
    }),
    onNotice() {},
    onError() {},
  });
  const rows = out.entries.filter((e) => e.value.adapter === 'commandcode');
  assert.equal(rows.length, 1, '无池可替代时必须保留 CLI 入口');
  assert.equal(rows[0].agent, true, 'CLI 行仍然要带本地智能体标');
});
