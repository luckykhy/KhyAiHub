'use strict';

/**
 * modelEntryAgentFlag.test.js — 「本地智能体」标必须打在**整条通道**的每一行上。
 *
 * 案发现场（2026-12-14）：标原先只挂在 `kind: 'model'` 那一支，于是同一个列表里
 * commandcode 的模型行有标，而 claude/opencode 的占位行、opencode 的投影行没有——
 * 用户看到的是「同名但没标」的行，选中后才发现要过委派审批。
 *
 * 判据只有委派门那张表（EXTERNAL_DELEGATION_ADAPTER_KEYS）：这里锁的是「表里的
 * 通道每一种行都带标、表外的一行都不带」，不是再抄一份名单。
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

const OPERATIONAL = (type, name) => ({
  type,
  name,
  enabled: true,
  available: true,
  detail: 'stub',
});

test('本地智能体通道的模型行与占位行都带 agent 标', async () => {
  const out = await collectModelEntries({
    gateway: stubGateway(
      [OPERATIONAL('claude', 'Claude Code'), OPERATIONAL('opencode', 'OpenCode')],
      {
        claude: [{ id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5' }],
        // opencode 读不到清单 → 那一行是 default-model 占位
        opencode: [],
      }
    ),
    onNotice() {},
    onError() {},
  });

  const claudeModel = out.entries.find((e) => e.kind === 'model' && e.value.adapter === 'claude');
  assert.ok(claudeModel, 'claude 的模型行应当存在');
  assert.equal(claudeModel.agent, true, 'claude 模型行必须带 agent 标');

  const opencodeRow = out.entries.find((e) => e.value.adapter === 'opencode');
  assert.ok(opencodeRow, 'opencode 的占位行应当存在');
  assert.equal(opencodeRow.kind, 'default-model');
  assert.equal(opencodeRow.agent, true, '占位行同样属于委派通道，必须带标');
});

test('API 池与剪贴板中继不被打标：它们不过委派审批', async () => {
  const out = await collectModelEntries({
    gateway: stubGateway(
      [OPERATIONAL('api', 'API'), OPERATIONAL('clipboard', '剪贴板中继')],
      { api: [{ id: 'api:dummy:real-model', name: 'Dummy / real-model', upstreamProvider: 'Dummy' }] }
    ),
    onNotice() {},
    onError() {},
  });

  const apiRow = out.entries.find((e) => e.value.adapter === 'api');
  assert.ok(apiRow);
  assert.equal(apiRow.agent, undefined, 'API 池行不是本地智能体，不得带标');

  const clipboardRow = out.entries.find((e) => e.value.adapter === 'clipboard');
  assert.ok(clipboardRow);
  assert.equal(clipboardRow.agent, undefined, '剪贴板中继不是本地智能体，不得带标');
});

test('通道自述为纯 api 的模型行不带标（claude ::direct）', async () => {
  const claudeStub = {
    declaresDelegation: (model) => !String(model).endsWith('::direct'),
  };
  const out = await collectModelEntries({
    gateway: {
      ...stubGateway(
        [OPERATIONAL('claude', 'Claude Code')],
        {
          claude: [
            { id: 'claude-sonnet-5-5::direct', name: 'claude-sonnet-5-5' },
            { id: 'claude-sonnet-5-5::bridge', name: 'claude-sonnet-5-5' },
          ],
        }
      ),
      getAdapter: (key) => (key === 'claude' ? claudeStub : null),
    },
    onNotice() {},
    onError() {},
  });

  const rows = out.entries.filter((e) => e.kind === 'model' && e.value.adapter === 'claude');
  const direct = rows.find((e) => e.value.model.endsWith('::direct'));
  const bridge = rows.find((e) => e.value.model.endsWith('::bridge'));
  assert.equal(direct.agent, undefined, '::direct 走 HTTP，不过闸就不该带标');
  assert.equal(bridge.agent, true, '::bridge 会 spawn 本地 CLI，必须带标');
});
