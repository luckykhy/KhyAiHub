'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const app = path.join(root, 'delivery/channel/mobile/khy-os-client-app');
const bridgeDir = path.join(app, 'android/app/src/main/java/com/khyos/khy_os_client/bridge');
const overlay = fs.readFileSync(path.join(bridgeDir, 'TaskStatusOverlayService.java'), 'utf8');
const ui = fs.readFileSync(path.join(bridgeDir, 'OverlayUi.java'), 'utf8');
const flutterTokens = fs.readFileSync(path.join(app, 'lib/ui/theme/design_tokens.dart'), 'utf8');
const flutterColors = fs.readFileSync(path.join(app, 'lib/ui/theme/app_colors.dart'), 'utf8');

function between(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `missing start marker: ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `missing end marker: ${end}`);
  return source.slice(from, to);
}

test('terminal capsule labels are explicit and never say 在干活', () => {
  const capsule = between(overlay, 'private void refreshCapsule', '/** 最近 8 步');
  assert.match(capsule, /"done"\.equals\(phase\)[\s\S]*secondary = "已完成"/);
  assert.match(capsule, /"error"\.equals\(phase\)[\s\S]*secondary = "出错"/);
  assert.match(capsule, /status = summary\.length\(\) == 0 \? "任务已完成" : summary/);
  assert.match(capsule, /status = summary\.length\(\) == 0 \? "任务出错" : summary/);
  assert.doesNotMatch(capsule, /在干活/);
});

test('composer action policy is state-aware and exposes one primary action', () => {
  const policy = between(overlay, 'private void applyComposerState', 'private void setInputEnabled');
  assert.match(policy, /boolean inputEnabled = idle \|\| terminalCompose/);
  assert.match(policy, /if \(pending\)[\s\S]*composerAction\.setVisibility\(View\.GONE\)/);
  assert.match(policy, /if \(running\)[\s\S]*styleButton\(composerAction, "停止等待", ButtonTone\.PRIMARY\)/);
  assert.match(policy, /else if \(terminal\)[\s\S]*styleButton\(composerAction, "新任务", ButtonTone\.PRIMARY\)/);
  assert.match(policy, /taskScreenButton\.setVisibility\(terminal \? View\.VISIBLE : View\.GONE\)/);
  assert.match(policy, /if \(composingNewTask\)[\s\S]*styleButton\(composerAction, "开始任务", ButtonTone\.PRIMARY\)/);
  assert.ok(policy.indexOf('appendStop()') < policy.indexOf('else if (terminal)'));
});

test('all interactive overlay targets use the shared 48dp constant', () => {
  assert.match(ui, /TOUCH_TARGET_DP = 48/);
  const button = between(overlay, 'private Button actionButton', 'private void styleButton');
  assert.match(button, /setMinWidth\(dp\(OverlayUi\.TOUCH_TARGET_DP\)\)/);
  assert.match(button, /setMinHeight\(dp\(OverlayUi\.TOUCH_TARGET_DP\)\)/);
  assert.match(button, /dp\(OverlayUi\.TOUCH_TARGET_DP\)\)/);
  assert.match(overlay, /setSquareTouchTarget\(closeBtn\)/);
  assert.doesNotMatch(overlay, /dp\(34\)/);
});

test('native tokens match the Flutter dark palette and brand pigments', () => {
  const expected = [
    ['PAGE', '0xFF0A0E1C'],
    ['SURFACE', '0xFF121A30'],
    ['SURFACE_HIGH', '0xFF1A2342'],
    ['STROKE', '0xFF263153'],
    ['TEXT', '0xFFEBF0FF'],
    ['PRIMARY', '0xFFF0A868'],
    ['BRAND_INK', '0xFF14110E'],
    ['SUCCESS', '0xFF3DDC97'],
    ['WARNING', '0xFFFFB74A'],
    ['ERROR', '0xFFFF6B6B'],
  ];
  for (const [name, value] of expected) {
    assert.match(ui, new RegExp(`${name} = ${value}`));
    assert.ok(
      flutterTokens.includes(value) || flutterColors.includes(value),
      `Flutter palette is missing ${name}=${value}`,
    );
  }
});

test('inbox prompt, approval, stop, and openStatus command shapes are preserved', () => {
  const prompt = between(overlay, 'private void appendText()', 'private void appendStop()');
  assert.match(prompt, /line\.put\("eventId", java\.util\.UUID\.randomUUID\(\)\.toString\(\)\)/);
  assert.match(prompt, /line\.put\("kind", "prompt"\)/);
  assert.match(prompt, /line\.put\("route", "local_agent"\)/);
  assert.match(prompt, /line\.put\("text", text\)/);
  assert.match(prompt, /line\.put\("atMs", System\.currentTimeMillis\(\)\)/);

  const approval = between(overlay, 'private void appendApproval', 'private String stopLine()');
  assert.match(approval, /line\.put\("approval", allow \? "y" : "n"\)/);
  assert.match(approval, /line\.put\("id", approvalIdPending\)/);
  assert.match(approval, /line\.put\("eventId", java\.util\.UUID\.randomUUID\(\)\.toString\(\)\)/);
  assert.match(approval, /line\.put\("taskId", currentTaskId\)/);
  assert.match(approval, /line\.put\("atMs", System\.currentTimeMillis\(\)\)/);

  const stop = between(overlay, 'private String stopLine()', 'private final Object inboxLock');
  assert.match(stop, /line\.put\("cmd", "stop"\)/);
  assert.match(stop, /line\.put\("eventId", java\.util\.UUID\.randomUUID\(\)\.toString\(\)\)/);
  assert.match(stop, /line\.put\("taskId", currentTaskId\)/);
  assert.match(stop, /line\.put\("atMs", System\.currentTimeMillis\(\)\)/);

  const openStatus = between(overlay, 'private String openStatusLine()', 'private void collapsePanel()');
  assert.match(openStatus, /line\.put\("cmd", "openStatus"\)/);
  assert.match(openStatus, /line\.put\("eventId", java\.util\.UUID\.randomUUID\(\)\.toString\(\)\)/);
  assert.match(openStatus, /line\.put\("atMs", System\.currentTimeMillis\(\)\)/);
  assert.match(overlay, /synchronized \(inboxLock\)/);
});

test('details start collapsed and keep the screenshot small', () => {
  assert.match(overlay, /detailsBody\.setVisibility\(View\.GONE\)/);
  assert.match(overlay, /new LinearLayout\.LayoutParams\(dp\(72\), dp\(96\)\)/);
  assert.doesNotMatch(overlay, /dp\(108\), dp\(168\)/);
  assert.match(overlay, /detailsButton\.setText\(detailsExpanded \? "收起详情" : "详情"\)/);
});

test('capsule and panel use measured sizes and move as a clamped pair', () => {
  assert.match(overlay, /trackMeasuredSize\(root, true\)/);
  assert.match(overlay, /trackMeasuredSize\(root, false\)/);
  assert.match(overlay, /capsuleWidthPx = w/);
  assert.match(overlay, /panelHeightPx = h/);
  const capsuleDrag = between(overlay, 'private void attachDrag', '/** 面板头部');
  assert.match(capsuleDrag, /actualDx = nx - start\[0\]/);
  assert.match(capsuleDrag, /panelStart\[0\] \+ actualDx/);
  const panelDrag = between(overlay, 'private View\.OnTouchListener panelDragHandler', 'private int clampX');
  assert.match(panelDrag, /actualDx = nx - pStart\[0\]/);
  assert.match(panelDrag, /bStart\[0\] \+ actualDx/);
  assert.match(overlay, /getCurrentWindowMetrics\(\)\.getBounds\(\)/);
});

test('overlay windows stay touchable and the expanded panel accepts input focus', () => {
  assert.doesNotMatch(overlay, /FLAG_NOT_TOUCHABLE|FLAG_NOT_TOUCH_MODAL\s*\|\s*WindowManager\.LayoutParams\.FLAG_NOT_TOUCHABLE/);
  const params = between(overlay, 'private WindowManager.LayoutParams overlayParams', 'private void trackMeasuredSize');
  assert.match(params, /focusable \? 0 : WindowManager\.LayoutParams\.FLAG_NOT_FOCUSABLE/);
  assert.match(params, /FLAG_NOT_TOUCH_MODAL/);
  assert.match(overlay, /dp\(16\), dp\(120\), false\)/);
  assert.match(overlay, /return overlayParams\(width, WindowManager\.LayoutParams\.WRAP_CONTENT, x, y, true\)/);
  assert.match(overlay, /inputBox\.setFocusable\(enabled\)/);
  assert.match(overlay, /inputBox\.setFocusableInTouchMode\(enabled\)/);
  assert.match(overlay, /setOnEditorActionListener/);
});

test('service lifecycle, permission gate, poller, and stale gates remain intact', () => {
  assert.match(overlay, /Settings\.canDrawOverlays\(this\)/);
  assert.match(overlay, /return START_STICKY/);
  assert.match(overlay, /POLL_MS = 1000L/);
  assert.match(overlay, /STALE_MS = 2L \* 60 \* 60 \* 1000/);
  assert.match(overlay, /IDLE_STALE_MS = 30_000L/);
  assert.match(overlay, /show = floating && \(idle \? !closedIdle && idleFresh : !stale\)/);
  assert.match(overlay, /FLAG_NOT_FOCUSABLE/);
  assert.match(overlay, /SOFT_INPUT_ADJUST_RESIZE/);
});
