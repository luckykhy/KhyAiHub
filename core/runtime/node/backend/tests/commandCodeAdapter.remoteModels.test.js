'use strict';

/**
 * commandCodeAdapter.remoteModels.test.js — 「CommandCode 只有 1 个模型」的回归闸门。
 *
 * 病灶（2026-12-14 用户实测）：模型选择器里 CommandCode 一家只列 1 条
 * `stealth/tinsel-alpha:free`，而官方目录同一把 key 有 136 条。原因是适配器的
 * `_listModels` 只读 `~/.commandcode/{config,providers}.json` —— config.json 记的
 * 是「用户上次选中的那一个模型」，providers.json 为空时清单恒为 1 条。上游
 * `/models` 从来没被问过，也没人发现，因为失败/缺席都不出声。
 *
 * 本套件钉住四件事：
 *   1. 远端目录（`?view=client`）的全部条目进入清单，与本地钉选按 id 去重；
 *   2. 裸 id（claude-sonnet-5-5）与 provider/model（deepseek/deepseek-v4-pro）都在，
 *      且 id 原样保留（它就是 `--model` 的值）；
 *   3. 有 key 但上游 5xx → 留一行 disabled 说明（不静默退回 1 条）；
 *   4. 没有 auth.json → 不发请求、不留红字，本地钉选照常列出。
 *
 * 端点用本地 http 桩（KHY_COMMANDCODE_BASE_URL），不联网、不碰真实账号。
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLIENT_VIEW = {
  object: 'list',
  data: [
    {
      id: 'claude-sonnet-5-5',
      name: 'Claude Sonnet 5.5',
      context_length: 1000000,
      minimumPlan: 'individual-goat',
      display: { group: 'Anthropic', label: 'Claude Sonnet 5.5' },
    },
    {
      id: 'deepseek/deepseek-v4-pro',
      name: 'DeepSeek V4 Pro',
      context_length: 512000,
      minimumPlan: 'individual-pro',
      display: { group: 'Open Source' },
    },
    {
      id: 'stealth/tinsel-alpha:free',
      name: 'Tinsel Alpha',
      context_length: 1000000,
      display: { group: 'Stealth' },
    },
  ],
};

function startStubServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

/** 临时 COMMAND_CODE_HOME + 注入的 baseUrl，跑完一律还原（含 require 缓存）。 */
async function withCmdcHome({ authKey, baseUrl }, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khyos-cmdc-remote-'));
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ installed: true, model: 'stealth/tinsel-alpha:free' })
  );
  if (authKey) {
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ apiKey: authKey }));
  }
  const saved = {
    home: process.env.COMMAND_CODE_HOME,
    base: process.env.KHY_COMMANDCODE_BASE_URL,
  };
  process.env.COMMAND_CODE_HOME = dir;
  process.env.KHY_COMMANDCODE_BASE_URL = baseUrl;
  const adapterPath = require.resolve('../src/services/gateway/adapters/commandCodeAdapter');
  delete require.cache[adapterPath];
  const adapter = require(adapterPath);
  const restore = () => {
    if (saved.home === undefined) delete process.env.COMMAND_CODE_HOME;
    else process.env.COMMAND_CODE_HOME = saved.home;
    if (saved.base === undefined) delete process.env.KHY_COMMANDCODE_BASE_URL;
    else process.env.KHY_COMMANDCODE_BASE_URL = saved.base;
    delete require.cache[adapterPath];
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    return await fn(adapter, dir);
  } finally {
    restore();
  }
}

test('远端目录全量进入清单，且本地钉选按 id 去重', async () => {
  const seen = [];
  const { server, baseUrl } = await startStubServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(CLIENT_VIEW));
  });
  try {
    await withCmdcHome({ authKey: 'user_TESTKEY', baseUrl }, async (adapter) => {
      const models = await adapter.listModels();
      // tinsel 在远端与 config.json 各出现一次 → 只留一行。
      assert.deepEqual(
        models.map((m) => m.id),
        ['stealth/tinsel-alpha:free', 'claude-sonnet-5-5', 'deepseek/deepseek-v4-pro'],
        '本地钉选在前，其后是远端目录，重复 id 去重'
      );
      assert.equal(models[0].isDefault, true, 'config.json 里那个仍是默认');
      assert.equal(models[1].isDefault, false);
      // client 视图独有的字段要落到行上（列表用它显示分组/上下文）。
      assert.equal(models[1].contextWindow, 1000000);
      assert.match(models[1].description, /Anthropic/, '分组写进 description');
      assert.match(models[1].description, /individual-goat/, '套餐门槛写进 description');
      // 关键：必须问 client 视图，默认视图少 21 条且没有 display.group。
      assert.equal(seen.length, 1);
      assert.match(seen[0], /\/models\?view=client$/);
    });
  } finally {
    server.close();
  }
});

test('有 key 但上游 500 → 留 disabled 占位说明，不静默退回 1 条', async () => {
  const { server, baseUrl } = await startStubServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"error":"boom"}');
  });
  try {
    await withCmdcHome({ authKey: 'user_TESTKEY', baseUrl }, async (adapter) => {
      const models = await adapter.listModels();
      const placeholder = models.find((m) => m.id === 'commandcode:__models_unavailable__');
      assert.ok(placeholder, '失败要留一行，用户才知道「列表不全」是拉取失败');
      assert.equal(placeholder.disabled, true, '占位行必须不可选');
      assert.match(placeholder.description, /HTTP 500/, '说清是哪一种失败');
      assert.ok(
        models.some((m) => m.id === 'stealth/tinsel-alpha:free' && !m.disabled),
        '本地钉选的模型不受影响'
      );
    });
  } finally {
    server.close();
  }
});

test('没有 auth.json → 不发请求、不留占位行', async () => {
  let hits = 0;
  const { server, baseUrl } = await startStubServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(CLIENT_VIEW));
  });
  try {
    await withCmdcHome({ authKey: '', baseUrl }, async (adapter) => {
      const models = await adapter.listModels();
      assert.equal(hits, 0, '没凭据就不许发请求');
      assert.deepEqual(models.map((m) => m.id), ['stealth/tinsel-alpha:free']);
      assert.equal(models.some((m) => m.disabled), false, '「没去拉」不是失败，不该标灰');
    });
  } finally {
    server.close();
  }
});
