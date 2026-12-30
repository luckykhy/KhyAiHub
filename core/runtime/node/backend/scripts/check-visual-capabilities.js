#!/usr/bin/env node
'use strict';

/**
 * check-visual-capabilities.js — 视觉能力漂移检查（T-V14，S1 观察者）。
 *
 * 只管三件**声明面 vs 机制面**的对账（不测真实屏幕）：
 *   1. 六条视觉工具在注册表里（DesktopControl / ComputerUse / WebBrowser /
 *      AndroidUi / PhoneGuiAgent / PhoneBridge）+ 只读面 VisualControl；
 *   2. VisualControlTool 的动作面只有 catalog/status（出现 verify/run 即漂移——
 *      T-V2 评审 high 项的原形）；
 *   3. 视觉/任务门在 flagRegistry 登记表里（browser/visual/task-struct 三族）。
 *
 * 观察者档：finding 只打印，exit code 恒 0（PROCESS-008 S1，升档需人拍板）。
 * 注意：本脚本刻意放在 backend/core/scripts/ 而非 core/scripts/ci/ ——它不是 CI 门成员，
 * 不进 check:wiring 的检查器名册（T-V14 验收：check-wiring 仍 3 error 不新增）。
 */

const EXPECTED_TOOLS = [
  'DesktopControl',
  'ComputerUse',
  'WebBrowser',
  'AndroidUi',
  'PhoneGuiAgent',
  'PhoneBridge',
  'VisualControl',
];
const VISUAL_ACTIONS = ['catalog', 'status'];
const EXPECTED_FLAGS = [
  'KHY_BROWSER_CONTROL',
  'KHY_VISUAL_ACCEPTANCE',
  'KHY_VISUAL_CATALOG',
  'KHY_TASK_STRUCT_BOARD',
  'KHY_AUTO_DECOMPOSE',
  'KHY_LLM_DECOMPOSE',
];

async function collect() {
  const findings = [];
  const registry = require('../src/tools');
  await registry.loadTools();
  const all = registry.getAll();

  for (const name of EXPECTED_TOOLS) {
    if (!all.has(name)) {
      findings.push({ rule: 'tool-missing', detail: `注册表缺视觉工具 ${name}` });
    }
  }

  const visual = all.get('VisualControl');
  if (visual) {
    const rawSchema = typeof visual.inputSchema === 'function' ? visual.inputSchema.call(visual) : visual.inputSchema;
    const schema = rawSchema || {};
    const actions = schema.action && Array.isArray(schema.action.enum)
      ? schema.action.enum
      : (schema.properties && schema.properties.action && Array.isArray(schema.properties.action.enum)
        ? schema.properties.action.enum
        : []);
    const extra = actions.filter((a) => !VISUAL_ACTIONS.includes(a));
    const missing = VISUAL_ACTIONS.filter((a) => !actions.includes(a));
    if (extra.length) {
      findings.push({ rule: 'visual-tool-surface', detail: `VisualControl 暴露了非只读动作: ${extra.join(',')}` });
    }
    if (missing.length) {
      findings.push({ rule: 'visual-tool-surface', detail: `VisualControl 缺动作: ${missing.join(',')}` });
    }
  }

  let flags = [];
  try {
    const fr = require('../src/utils/flagRegistry');
    flags = typeof fr.listFlags === 'function' ? fr.listFlags().map((f) => f.name) : [];
  } catch {
    findings.push({ rule: 'flag-registry-unreadable', detail: 'flagRegistry 不可读' });
  }
  const flagSet = new Set(flags);
  for (const name of EXPECTED_FLAGS) {
    if (!flagSet.has(name)) {
      findings.push({ rule: 'flag-unregistered', detail: `${name} 未在 flagRegistry 登记` });
    }
  }

  return findings;
}

collect()
  .then((findings) => {
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify({ status: findings.length ? 'drift' : 'ok', findings }, null, 2));
      return;
    }
    if (!findings.length) {
      console.log('visual capability drift: none');
      return;
    }
    for (const f of findings) {
      console.log(`[DRIFT] ${f.rule} ${f.detail}`);
    }
    console.log(`\nvisual capability drift: ${findings.length} finding(s)（S1 观察者，不阻断）`);
  })
  .catch((err) => {
    console.log(`[DRIFT] checker-error ${(err && err.message) || err}`);
    console.log('\nvisual capability drift: 1 finding(s)（S1 观察者，不阻断）');
  });
