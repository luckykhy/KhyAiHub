'use strict';

// Mid-turn interjection wiring across desktop and TUI surfaces. Source-level
// assertions match this repo's no-jsdom desktop test pattern; the backend loop
// itself is covered by toolUseLoopInterjection.test.js and timelineStore.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const desktopSrc = join(__dirname, '..', 'src');
const backendSrc = join(__dirname, '..', '..', '..', 'runtime', 'node', 'backend', 'src');

function read(...parts) {
  return readFileSync(join(...parts), 'utf-8').replace(/^﻿/, '');
}

test('desktop IPC carries ai:interject to the active host turn without a second ai.send', () => {
  const preload = read(desktopSrc, 'preload', 'index.ts');
  const main = read(desktopSrc, 'main', 'index.ts');
  const lifecycle = read(desktopSrc, 'main', 'aiRequestLifecycle.ts');
  assert.match(preload, /aiInterject: \(payload: \{ text: string \}\) => ipcRenderer\.invoke\('ai:interject', payload\)/);
  assert.match(main, /ipcHandleOnce\('ai:interject'/);
  assert.match(main, /aiRequests\.activeIdForWindow\(senderWin\)/);
  assert.match(main, /hostProcess\.send\(\{ type: 'ai\.interject', id: activeId, text \}\)/);
  assert.match(lifecycle, /activeIdForWindow\(window: TWindow\): string \| null/);
});

test('desktop host forwards interjections into the loop steer callbacks and timeline', () => {
  const host = read(desktopSrc, 'host', 'index.ts');
  assert.match(host, /const activeInterjections = new Map<string, ActiveInterjection>\(\)/);
  assert.match(host, /msg\.type === 'ai\.interject'/);
  assert.match(host, /entry\.queue\.push\(text\)/);
  assert.match(host, /feedTimeline\(\{ type: 'interjection', text, at: Date\.now\(\) \}\)/);
  assert.match(host, /getSteerMessages: \(\) => interjection\.queue\.splice\(0\)/);
  assert.match(host, /peekSteerMessages: \(\) => interjection\.queue\.slice\(\)/);
  assert.match(host, /preemptModelCall: \(\) => \{/);
  assert.match(host, /consumeUrgentSteer: \(\) => \{/);
  assert.match(host, /preemptActiveModelCall\('User interjection/);
});

test('desktop composer submits mid-turn text as an interjection with queue fallback', () => {
  const composer = read(desktopSrc, 'renderer', 'components', 'composer', 'Composer.tsx');
  assert.match(composer, /interjectApi\?\.aiInterject && attachments\.length === 0 && text/);
  assert.match(composer, /interjectApi\.aiInterject\(\{ text \}\)/);
  assert.match(composer, /已插话：当前回合会立即消费/);
  assert.match(composer, /当前回合已结束，已加入队列等待发送/);
  assert.match(composer, /attachments\.length > 0 \? '加入队列' : '插话'/);
});

test('desktop TimelineView renders interjection items in order', () => {
  const view = read(desktopSrc, 'renderer', 'components', 'message', 'TimelineView.tsx');
  const transcript = read(desktopSrc, 'shared', 'desktopTranscript.ts');
  assert.match(transcript, /'round_meta' \| 'interjection'/);
  assert.match(view, /item\.kind === 'interjection'/);
  assert.match(view, /data-testid="timeline-interjection"/);
  assert.match(view, /你中途插话/);
});

test('TUI busy steer preempts streaming promptness while keeping tool-boundary fallback', () => {
  const bridge = read(backendSrc, 'cli', 'tui', 'hooks', 'useQueryBridge.js');
  assert.match(bridge, /const preemptForSteer = useCallback\(\(\) => \{\s*return _backendCancel\(/);
  assert.match(bridge, /peekSteerMessages: \(\) => steerQueueRef\.current\.slice\(\)/);
  assert.match(bridge, /preemptModelCall: \(\) => preemptForSteer\(\)/);
  const steerStart = bridge.indexOf("if (route.action === 'steer')");
  const interruptStart = bridge.indexOf("if (route.action === 'interrupt')", steerStart);
  const steerBlock = bridge.slice(steerStart, interruptStart);
  assert.match(steerBlock, /const preempted = preemptForSteer\(\)/);
  assert.match(steerBlock, /if \(preempted\) urgentSteerRef\.current = true/);
  assert.match(steerBlock, /已接管方向修正并抢占当前模型请求/);
  assert.match(steerBlock, /当前步骤结束后立即生效/);
});
