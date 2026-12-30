'use strict';

/**
 * intentGate.teachingPatch.test.js — 意图路由纠偏补丁 v1.0 (node:test).
 *
 * 补丁要求（挂载在教学分支之前）：
 *   1. 教学判定三条缺一不可——明确要教你 / 给了具体内容 / 指向长期设定；
 *   2. 身份问答（你是谁 / 什么模型 / 哪个国家 / 有什么能力）一律普通对话；
 *   3. 只有教学口吻、没有具体内容（教你点东西）→ 普通对话，不得默认进教学；
 *   4. 输出红线：对用户只输出自然语言确认，不出现内部指令 / 工具名 /
 *      命令语法 / 未激活组件（companion、use <id>、资产文件名、同伴…）。
 *   5. 教学流程未就绪时不向用户解释「没有激活的同伴 / 缺少组件」，
 *      直接按普通对话回答。
 *
 * 本套件锁住 1/2/3/4 的判定与文案；5 由 aiChatCore 的回落路径承担，
 * 这里用源码级 rot-guard 锁住「不再回吐命令语法」这条硬约束。
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  detectTeaching,
  looksLikeIdentityQuestion,
  isContentlessTeaching,
} = require('../../src/services/intentGate');
const { buildTeachAck } = require('../../src/services/teachingService');

const notTeaching = (t, reason) => {
  const d = detectTeaching(t);
  assert.equal(d.isTeaching, false, `should route to chat (not teaching): ${t}`);
  if (reason) {
    assert.equal(d.reason, reason, `${t} → reason ${d.reason} != ${reason}`);
  }
};

const isTeaching = (t, target) => {
  const d = detectTeaching(t);
  assert.equal(d.isTeaching, true, `should be teaching: ${t}`);
  if (target) {
    assert.equal(d.target, target, `${t} → target ${d.target} != ${target}`);
  }
};

describe('纠偏补丁 v1.0 — 身份问答一律走普通对话', () => {
  test('模型出身 / 国别 / 厂商类提问不是教学', () => {
    for (const t of [
      '你是那个国家的模型',
      '你是哪个国家的模型',
      '你是哪国模型',
      '你是什么模型',
      '你是那家的模型',
      '你是哪家公司的',
      '你是谁',
      '你是谁开发的',
      'which model are you',
      'who made you',
    ]) {
      notTeaching(t);
    }
  });

  test('身份提问不被记进人格资产', () => {
    const d = detectTeaching('你是那个国家的模型');
    assert.equal(d.isTeaching, false);
    assert.equal(d.reason, 'identity-question');
    assert.equal(d.target, undefined);
  });

  test('身份提问同句带长期规则时，改记那条规则而不是人格', () => {
    const d = detectTeaching('你是那个国家的模型，以后回答用中文');
    assert.equal(d.isTeaching, true);
    assert.equal(d.target, 'memory');
  });

  test('带长期锚点的问句不当成身份提问（红线不受影响）', () => {
    isTeaching('以后别问我什么是模型');
    isTeaching('绝不要问我为什么', 'principles');
  });

  test('looksLikeIdentityQuestion 直接可用', () => {
    assert.equal(looksLikeIdentityQuestion('你是那个国家的模型'), true);
    assert.equal(looksLikeIdentityQuestion('你叫小爱同学'), false);
    assert.equal(looksLikeIdentityQuestion('你是我的专属助手'), false);
    assert.equal(looksLikeIdentityQuestion('你是模型调优专家'), false);
  });
});

describe('纠偏补丁 v1.0 — 教学三条缺一不可', () => {
  test('只有教学口吻、没有具体内容 → 普通对话', () => {
    for (const t of ['教你点东西', '教一下', '教你点知识', '训练一下']) {
      notTeaching(t, 'no-content');
    }
  });

  test('isContentlessTeaching 直接可用', () => {
    assert.equal(isContentlessTeaching('教你点东西'), true);
    assert.equal(isContentlessTeaching('教它：我喜欢简洁的回答'), false);
  });

  test('有具体内容的教学仍然命中', () => {
    isTeaching('记住，以后回答都先给一个例子', 'memory');
    isTeaching('教它：我喜欢简洁的回答', 'memory');
    isTeaching('给它记账：今天学了 git rebase', 'memory');
    isTeaching('记住这个', 'memory');
    isTeaching('你叫小爱同学', 'persona');
    isTeaching('你是我的专属助手', 'persona');
    isTeaching('你是一个善于总结的人', 'persona');
    isTeaching('绝不要问我为什么', 'principles');
  });

  test('不确定 → 默认普通对话（不进教学）', () => {
    for (const t of ['', '   ', '今天天气不错', '随便聊聊']) {
      assert.equal(detectTeaching(t).isTeaching, false, `should route to chat: ${t}`);
    }
  });
});

describe('纠偏补丁 v1.0 — 输出红线：只输出自然语言确认', () => {
  test('确认文案不含内部指令 / 工具名 / 命令语法 / 组件名', () => {
    const ack = buildTeachAck('以后回答都先给一个例子');
    assert.equal(ack, '好的，已记住：以后回答都先给一个例子。');
    for (const forbidden of [
      'companion',
      'use <',
      'persona.md',
      'principles.md',
      'MEMORY.md',
      '同伴',
      '资产',
      'teachingService',
      'intentGate',
    ]) {
      assert.ok(
        !ack.includes(forbidden),
        `ack must not expose "${forbidden}": ${ack}`
      );
    }
  });

  test('空内容与超长内容都有安全文案', () => {
    assert.equal(buildTeachAck(''), '好的，已记住。');
    const long = buildTeachAck('x'.repeat(500));
    assert.ok(long.length < 200, `ack should be truncated: ${long.length}`);
    assert.ok(long.includes('…'));
  });

  test('教学分支不再回吐命令语法（源码级 rot-guard）', () => {
    const raw = fs.readFileSync(
      path.join(__dirname, '../../../../../../terminal/src/cli/aiChatCore.js'),
      'utf8'
    );
    // 只扫可执行代码：注释里可以讨论这些词，出现在用户可见文案里不行。
    const code = raw
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    assert.ok(
      !code.includes('companion use <id>'),
      'teach gate must not print `companion use <id>` to the user'
    );
    assert.ok(
      !code.includes('没有激活的同伴'),
      'teach gate must not explain a missing companion to the user'
    );
  });
});
