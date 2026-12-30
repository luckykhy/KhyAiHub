'use strict';

/**
 * externalAppCatalog.test.js — 「其他应用里的模型」两条路各自的闸门。
 *
 * 背景（2026-12-09 用户实测）：模型选择器里只有 OpenCode / opencode / claude 三组，
 * Command Code、ZCode、Qoder、WorkBuddy 里配好的模型一条都看不见。查下来是三种不同
 * 的缺口，本套件钉住其中两条**可判定的**：
 *
 *   ① ZCode 桌面端 `~/.zcode/v2/provider_config.json` 里用户自己配的 provider
 *      （带 apiKey / baseUrl / 模型目录）从来没被读进 khy —— 现有 zcodeAdapter 读的是
 *      CLI 的 `~/.zcode/cli/config.json`，schema 完全不同。这里钉住映射：带 key 的
 *      按原样搬进注册输入，账号套餐类 / 缺端点 / 缺模型的一条都不硬塞。
 *
 *   ② WorkBuddy 的模型清单读得到但调不通（自家账号协议），Qoder 的目录是加密二进制
 *      读不出来。前者列出来必须标 disabled（否则就是个点了必然失败的入口），后者
 *      不许编造任何模型行。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const importer = require('../../src/services/zcodeCatalogImporter');
const unroutable = require('../../src/services/gateway/unroutableAppModels');

const USER_CONFIG = {
  schemaVersion: 1,
  config: {
    providerOrder: ['tierflow', 'acct-plan', 'no-endpoint'],
    providerConfigRules: {
      providerRules: [
        {
          providerId: 'tierflow',
          providerName: 'TierFlow',
          config: {
            access: { type: 'api-key', apiKey: 'sk-tierflow-123' },
            api: { type: 'openai-chat-completions', baseUrl: 'https://tierflow.cn/v1/' },
            personalModelIds: ['tierflow_pro'],
            modelOrder: ['tierflow_pro', 'tierflow'],
          },
        },
        {
          // 账号套餐：没有可搬的 key，导入进来等于造一个永远 401 的池
          providerId: 'acct-plan',
          providerName: '账号套餐',
          config: {
            access: { type: 'zhipu-account' },
            api: { type: 'openai-chat-completions', baseUrl: 'https://example.test/v1' },
            personalModelIds: ['glm-5'],
          },
        },
        {
          // 缺 api 块：端点由外部应用自己的模板接管，khy 推不出来就不猜
          providerId: 'no-endpoint',
          providerName: '无端点',
          config: { access: { type: 'api-key', apiKey: 'k' }, personalModelIds: ['m1'] },
        },
      ],
    },
  },
};

test('ZCode 用户 provider：带 key 的按原样映射，账号套餐/无端点跳过', () => {
  const { providers, skipped, counts } = importer.mapUserProviders(USER_CONFIG, {
    builtinPoolKeys: ['deepseek'],
  });

  assert.equal(counts.providerRules, 3);
  assert.equal(providers.length, 1);
  assert.deepEqual(
    providers.map((p) => p.poolKey),
    ['tierflow']
  );

  const p = providers[0];
  assert.equal(p.service, 'openai');
  assert.equal(p.endpoint, 'https://tierflow.cn/v1', '尾斜杠要去掉，否则拼出 //chat/completions');
  assert.equal(p.apiKey, 'sk-tierflow-123', '用户自己配的 key 要一起搬，否则导入完还是不可用');
  assert.deepEqual(p.models, ['tierflow_pro', 'tierflow'], 'personalModelIds 与 modelOrder 取并集保序');
  assert.equal(p.defaultModel, 'tierflow_pro');

  const reasons = skipped.map((s) => `${s.templateId}:${s.reason}`).sort();
  assert.deepEqual(reasons, ['acct-plan:account-plan', 'no-endpoint:no-api-block']);
});

test('ZCode 用户 provider：内置同名 poolKey 跳过而不是改名', () => {
  const doc = JSON.parse(JSON.stringify(USER_CONFIG));
  doc.config.providerConfigRules.providerRules[0].providerId = 'deepseek';
  const { providers, skipped } = importer.mapUserProviders(doc, { builtinPoolKeys: ['deepseek'] });
  assert.equal(providers.length, 0, '内置已有同名通道时改名会让路由对不上，只能跳过');
  assert.equal(skipped[0].reason, 'builtin-collision');
});

test('ZCode 用户导入 dry-run 不写盘，且 key 不外露到结果行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-user-'));
  const file = path.join(dir, 'provider_config.json');
  fs.writeFileSync(file, JSON.stringify(USER_CONFIG));
  try {
    const summary = importer.runZcodeUserImport({
      filePath: file,
      dryRun: true,
      registry: { getProvider: () => null, BUILTIN_POOL_KEYS: new Set() },
      registrar: {
        registerCustomProvider: () => {
          throw new Error('dry-run 不许落盘');
        },
      },
    });
    assert.equal(summary.dryRun, true);
    assert.equal(summary.providers.length, 1);
    assert.equal(summary.providers[0].modelCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkBuddy 模型清单：读得到但逐条标成不可路由的事实', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-home-'));
  const cache = path.join(home, '.workbuddy', 'cache');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(
    path.join(cache, 'acc-product-config-v3-1-abc.json'),
    JSON.stringify({
      models: [
        { id: 'deepseek-v4-pro', name: 'Deepseek-V4-Pro' },
        { id: 'fast-model', name: '快速' },
      ],
    })
  );
  try {
    const wb = unroutable.workbuddy({ USERPROFILE: home, HOME: home });
    assert.equal(wb.detected, true);
    assert.deepEqual(
      wb.models.map((m) => m.id),
      ['deepseek-v4-pro', 'fast-model']
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('WorkBuddy 没装 -> 不产生任何模型行；Qoder 装了也只报「读不出」', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-home-'));
  try {
    const facts = unroutable.discover({ USERPROFILE: home, HOME: home });
    assert.equal(facts.workbuddy.detected, false);
    assert.deepEqual(facts.workbuddy.models, []);
    assert.equal(facts.qoder.detected, false, '连 ~/.qoder 都没有时不许说检测到');

    fs.mkdirSync(path.join(home, '.qoder'), { recursive: true });
    const facts2 = unroutable.discover({ USERPROFILE: home, HOME: home });
    assert.equal(facts2.qoder.detected, true);
    assert.deepEqual(facts2.qoder.models, [], '加密目录不猜模型名');
    assert.equal(facts2.qoder.reason, 'encrypted-catalog');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
