'use strict';

// messageProcessState.test.cjs — MessageProcess narration collapse contract.
// Source-level assertions match this repo's no-jsdom UI test pattern.

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const sourcePath = join(__dirname, '..', 'src', 'renderer', 'components', 'message', 'MessageProcess.tsx');
const source = readFileSync(sourcePath, 'utf-8')
  .replace(/^﻿/, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');

function narrationDetails() {
  const match = source.match(/<details\b[^>]*data-testid="chat-message-process-narration"[\s\S]*?<\/details>/);
  assert.ok(match, 'narration must be rendered as a details block with a stable test id');
  return match[0];
}

test('narration is a native collapsible details block', () => {
  const details = narrationDetails();
  assert.match(details, /<summary\b[\s\S]*?<\/summary>/);
  assert.match(details, /关键步骤/);
  assert.match(details, /projection\.narration\.length/);
  assert.match(details, /projection\.narration\[projection\.narration\.length - 1\]\.text/);
});

test('narration defaults collapsed', () => {
  const openTag = narrationDetails().match(/^<details\b[^>]*>/)[0];
  assert.doesNotMatch(openTag, /\bopen\b/);
});

test('narration content remains scrollable and renders every entry', () => {
  const details = narrationDetails();
  assert.match(details, /max-h-64/);
  assert.match(details, /overflow-auto/);
  assert.match(details, /projection\.narration\.map/);
  assert.match(details, /\{entry\.text\}/);
});

test('empty narration remains hidden, and timeline path opts out of the aggregate card', () => {
  assert.match(source, /\{showNarration && projection\.narration\.length > 0 \? \(/);
  const conditionalAt = source.indexOf('{showNarration && projection.narration.length > 0 ? (');
  const detailsAt = source.indexOf('data-testid="chat-message-process-narration"');
  assert.ok(conditionalAt > -1 && detailsAt > conditionalAt, 'narration details must stay behind the showNarration guard');
  const bubbleSource = readFileSync(
    join(__dirname, '..', 'src', 'renderer', 'components', 'message', 'MessageBubble.tsx'),
    'utf-8'
  );
  assert.match(bubbleSource, /<MessageProcess transcript=\{message\.transcript\} showNarration=\{!timelineItems\} \/>/);
  assert.match(bubbleSource, /!timelineItems && message\.role === 'assistant' && message\.reasoning/);
});

test('TimelineView renders arrival-ordered thinking / narration / tool / answer styles', () => {
  const viewSource = readFileSync(
    join(__dirname, '..', 'src', 'renderer', 'components', 'message', 'TimelineView.tsx'),
    'utf-8'
  );
  const appSource = readFileSync(join(__dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf-8');
  assert.match(viewSource, /border-l-blue-500/, 'live thinking has a blue vertical bar');
  assert.match(viewSource, /展开全部（\$\{lines\.length\} 行）/, 'more than 3 lines folds behind an expand-all control');
  assert.match(viewSource, /该模型无过程输出/, 'no fake thinking summary; honest note for no-reasoning tiers');
  assert.match(viewSource, /◌/, 'evaluation narration is highlighted');
  assert.match(viewSource, /\[Enter\/点击 展开\]/, 'tool row carries the expand affordance');
  assert.match(viewSource, /timeline-sources/, 'sources block lists tool result URLs');
  assert.match(viewSource, /summaryToolArgs|summarizeToolArgs/);
  assert.match(viewSource, /timeline-answer/, 'answer segments are separate items');
  assert.match(viewSource, /writefile: 'write'/, 'write tool row label');
  assert.match(viewSource, /editfile: 'edit'/, 'edit tool row label');
  assert.match(viewSource, /deletefile: 'delete'/, 'delete tool row label');
  assert.match(viewSource, /toolKind/, 'shell mutations render via classified tool kind');
  assert.match(viewSource, /timeline-tool-json/, 'expanded tool body uses structured JSON sections');
  assert.match(viewSource, /prettyJsonPretty/, 'tool input/result are pretty-printed as structured JSON');
  assert.match(viewSource, /输入（结构化 JSON）/, 'expanded tool input section label');
  assert.match(viewSource, /结果（结构化 JSON）/, 'expanded tool result section label');
  assert.match(viewSource, /maybeJsonMarkdown/, 'JSON answer/narration text is fenced into structured JSON');
  assert.match(viewSource, /timeline-tool-artifacts/, 'tool card renders artifact list');
  assert.match(viewSource, /timeline-tool-result/, 'tool card renders result preview/rich list');
  assert.match(viewSource, /timeline-tool-diff/, 'tool card renders diff rows when expanded');
  assert.match(viewSource, /产物:/, 'artifact row label');
  assert.match(viewSource, /useTicker\(item\.status === 'running', 100\)/, 'running tool duration ticks live');
  assert.match(appSource, /timeline_sync/, 'renderer handles host timeline sync frames');
});

test('each tool call is rendered as its own standalone tool card message row', () => {
  const bubbleSource = readFileSync(
    join(__dirname, '..', 'src', 'renderer', 'components', 'message', 'MessageBubble.tsx'),
    'utf-8'
  );
  const cardSource = readFileSync(
    join(__dirname, '..', 'src', 'renderer', 'components', 'message', 'ToolCardMessage.tsx'),
    'utf-8'
  );
  assert.match(bubbleSource, /import \{ ToolCardMessage \} from '\.\/ToolCardMessage'/);
  assert.match(bubbleSource, /flatMap\(\(msg\)/);
  assert.match(bubbleSource, /item && item\.kind === 'tool'/);
  assert.match(bubbleSource, /<ToolCardMessage/);
  assert.match(bubbleSource, /segmentContinuation=\{!firstSegment\}/);
  assert.match(bubbleSource, /timeline: items/);
  assert.match(cardSource, /data-testid="desktop-tool-card-message"/);
  assert.match(cardSource, /<TimelineToolCard item=\{item\} \/>/);
});
