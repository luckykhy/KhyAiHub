'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const app = path.join(root, 'delivery/channel/mobile/khy-os-client-app');
const overlay = fs.readFileSync(
  path.join(app, 'android/app/src/main/java/com/khyos/khy_os_client/bridge/TaskStatusOverlayService.java'),
  'utf8',
);
const bridge = fs.readFileSync(
  path.join(app, 'android/app/src/main/java/com/khyos/khy_os_client/bridge/BridgeOverlayService.java'),
  'utf8',
);
const promptInput = fs.readFileSync(
  path.join(app, 'android/app/src/main/java/com/khyos/khy_os_client/bridge/PromptInputActivity.java'),
  'utf8',
);
const watcher = fs.readFileSync(
  path.join(app, 'lib/core/floating/floating_status_controller.dart'),
  'utf8',
);
const hub = fs.readFileSync(
  path.join(app, 'lib/core/floating/floating_task_hub.dart'),
  'utf8',
);

test('本地悬浮窗有真实发送动作，且不再另启 PromptInputActivity', () => {
  assert.match(overlay, /inputBox\.setOnEditorActionListener/);
  assert.match(overlay, /actionButton\("发送"[\s\S]*appendText\(\)/);
  assert.match(overlay, /line\.put\("route", "local_agent"\)/);
  assert.doesNotMatch(overlay, /new Intent\([^\n]*PromptInputActivity/);
});

test('空闲态保留新任务入口，运行态仍受 stale 门控', () => {
  assert.match(overlay, /IDLE_STALE_MS/);
  assert.match(overlay, /show = floating && \(idle \? !closedIdle && idleFresh : !stale\)/);
  assert.match(overlay, /capsuleSummary\.setText\("新任务"\)/);
  assert.match(overlay, /closedIdle = false/);
});

test('Amoo 的独立输入页路由保持不变', () => {
  assert.match(bridge, /new Intent\(this, PromptInputActivity\.class\)/);
  assert.match(bridge, /actionButton\("Amoo 输入"/);
  assert.match(promptInput, /AmooLoop\.submitPrompt/);
});

test('Dart 信箱校验本地路由并按 eventId 去重', () => {
  assert.match(watcher, /eventId/);
  assert.match(watcher, /route != 'local_agent'/);
  assert.match(watcher, /targetTaskId/);
});

test('悬浮运行时遵循保存的开关，但关闭胶囊不停任务运行时', () => {
  assert.match(hub, /final config = await AppConfig\.load\(\)/);
  assert.match(hub, /controller\.setFloatingEnabled\(config\.floatingOverlayEnabled\)/);
  assert.match(hub, /Timer\.periodic\(const Duration\(seconds: 5\)/);
  assert.match(hub, /_controller\?\.heartbeat\(\)/);
  assert.match(hub, /_stopHeartbeat\(\)/);
  assert.match(hub, /c\.idle\(\)/);
  const toggle = hub.match(/Future<void> setFloatingEnabled[\s\S]*?Future<void> dispose/);
  assert.ok(toggle);
  assert.doesNotMatch(toggle[0], /_teardown\(/);
});
