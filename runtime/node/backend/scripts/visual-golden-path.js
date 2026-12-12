#!/usr/bin/env node
'use strict';

/**
 * visual-golden-path.js — 桌面视觉闭环的黄金路径探针（T-V6）。
 *
 * 只做**非破坏**的链路验证：capabilities → see()（截屏 + 结构化元素）→ 统一验收器
 * 核对一条 ui_element 检查点 + expected-effect(changed=false 的静置帧不适用，
 * 故只核对元素)。不点击、不输入、不接管鼠标键盘。
 *
 * 运行条件（缺一即 SKIP，exit 0，绝不假装 PASS）：
 *   - `--gate on` 显式开启（默认 off）；
 *   - KHY_DESKTOP_CONTROL=on（safetyGate 主闸）；
 *   - 有可用的显示环境（Windows/macOS 或 Linux 带 DISPLAY）。
 *
 * 结果落 dataHome/visualControl/baseline/golden-path.json（基线登记），并打印
 * 一行 JSON 供 CI/人核对。
 */

const fs = require('fs');
const path = require('path');
const { getDataDir } = require('../src/utils/dataHome');

function argValue(args, name) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function displayAvailable() {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return true;
  }
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

function writeBaseline(payload) {
  const dir = getDataDir('visualControl', 'baseline');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'golden-path.json');
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return file;
}

async function main() {
  const args = process.argv.slice(2);
  const gate = String(argValue(args, 'gate') || 'off').toLowerCase();
  const json = args.includes('--json');
  const at = new Date().toISOString();

  const skip = (reason) => ({
    status: 'SKIP',
    reason,
    gate,
    at,
  });

  if (gate !== 'on') {
    return skip('--gate 未设为 on（默认 off；黄金路径会真实截屏，需显式开启）');
  }
  if (String(process.env.KHY_DESKTOP_CONTROL || '').trim().toLowerCase() !== 'on') {
    return skip('KHY_DESKTOP_CONTROL 未开启（safetyGate 主闸 fail-closed）');
  }
  if (!displayAvailable()) {
    return skip('无显示环境（Linux 且 DISPLAY/WAYLAND_DISPLAY 均未设置）');
  }

  try {
    const { DesktopController } = require('../src/services/domain/desktop/desktopControl');
    const { verifyVisualTask } = require('../src/services/domain/visualControl/acceptance');
    const controller = new DesktopController({ sessionId: 'golden-path' });

    const caps = controller.capabilities();
    if (!caps || caps.success === false) {
      return { status: 'FAIL', reason: 'capabilities() 未成功', gate, at };
    }
    const scene = await controller.see({ elements: true, clickableOnly: true });
    if (!scene || scene.success === false) {
      return { status: 'FAIL', reason: `see() 失败: ${(scene && (scene.reason || scene.error)) || 'unknown'}`, gate, at };
    }
    const elements = Array.isArray(scene.elements) ? scene.elements : [];
    const acceptance = await verifyVisualTask({
      taskId: 'golden-path',
      mode: 'observe',
      // 黄金路径不点击、不输入；它证明的最小事实是「看得见且能结构化出元素」。
      extraChecks: [
        {
          id: 'G1',
          type: 'scene-elements',
          passed: elements.length > 0,
          evidence: `see() 返回 ${elements.length} 个元素（截图 ${scene.path ? 'ok' : 'missing'}）`,
        },
      ],
      runData: { elements, screenshots: scene.path ? [scene.path] : [] },
    });
    return {
      status: acceptance.verdict === 'pass' ? 'PASS' : 'PARTIAL',
      gate,
      at,
      elements: elements.length,
      acceptance,
      scene: { path: scene.path || '', platform: scene.platform || process.platform },
    };
  } catch (err) {
    return { status: 'FAIL', reason: (err && err.message) || String(err), gate, at };
  }
}

main().then((result) => {
  let baselineFile = '';
  try {
    baselineFile = writeBaseline(result);
  } catch {
    /* 基线登记失败不影响主结果 */
  }
  const out = { ...result, baselineFile };
  console.log(JSON.stringify(out, null, 2));
  if (result.status === 'FAIL') {
    process.exitCode = 1;
  }
});
