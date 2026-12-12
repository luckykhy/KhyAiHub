#!/usr/bin/env node
'use strict';

/**
 * count-auto-decompose.js — 自动拆解机制的样本量器（T-E1）。
 *
 * 契约（check-rollout-stage.js 的 probeSource 解析要求）：
 *   stdout = **单个 JSON 对象**，形如 {"count":N}；count 是标量数字；
 *   台账文件不存在或为空 → {"count":0}。任何异常 → count 0（fail-soft），
 *   绝不输出日志前缀或多余文本。
 *
 * 样本来源：works/data/khy/T1-domains/agents/tasks/auto-decompose-ledger.jsonl
 * （append-only，由 agenticHarnessService 的 onEvent(auto_decompose) 落盘——
 * 只记事件计数与门态，不复制任务字段值，规避 LAYOUT-008 影子副本）。
 */

const fs = require('fs');
const path = require('path');

function ledgerFile() {
  try {
    const { getDataDir } = require('../../runtime/node/backend/src/utils/dataHome');
    return path.join(getDataDir('tasks'), 'auto-decompose-ledger.jsonl');
  } catch {
    return '';
  }
}

function count() {
  const file = ledgerFile();
  if (!file) {
    return 0;
  }
  let n = 0;
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) {
        n += 1;
      }
    }
  } catch {
    return 0;
  }
  return n;
}

if (require.main === module) {
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ count: count() }));
    return;
  }
  console.log(`auto-decompose ledger events: ${count()}`);
}

module.exports = { count, ledgerFile };
