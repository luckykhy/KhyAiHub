/**
 * 回答点评的接线契约。
 *
 * 这个功能横跨四处（按钮 / 弹窗 / 抽屉 / composable / API 模块），任何一处被
 * 「顺手重构」删掉，界面都会安静地少一个入口而不是报错。所以用源码级断言把
 * 关键接线钉住（本仓没有 @vue/test-utils，沿用 chatAttachments.wiring.test.js 的做法）：
 *   1. 气泡操作行里确实渲染了点赞/踩组件，并把 busy / 已选态接上。
 *   2. 会话切换会重新拉取回显（漏了这个 watch，切回旧对话点评就全丢）。
 *   3. 提交走 /api/ai/messages/feedback，撤销用 rating:'none'。
 *   4. 弹窗关闭仍会结算（点 X 不能把这次「踩」吞掉）。
 *
 * Run: node_modules/.bin/vitest run src/views/messageFeedback.wiring.test.js
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, '..');

const chatSrc = readFileSync(join(srcRoot, 'views/AIChat.vue'), 'utf8');
const dialogSrc = readFileSync(join(srcRoot, 'views/components/MessageFeedbackDialog.vue'), 'utf8');
const actionsSrc = readFileSync(join(srcRoot, 'views/components/MessageFeedbackActions.vue'), 'utf8');
const apiSrc = readFileSync(join(srcRoot, 'api/messageFeedback.js'), 'utf8');
const composableSrc = readFileSync(join(srcRoot, 'composables/useMessageFeedback.js'), 'utf8');

describe('回答点评接线', () => {
  it('气泡操作行渲染点赞/踩，并接上忙碌态与已选态', () => {
    expect(chatSrc).toMatch(/<MessageFeedbackActions/);
    expect(chatSrc).toMatch(/:busy="feedbackState\.isBusy\(msg\.id\)"/);
    expect(chatSrc).toMatch(/:rating="feedbackState\.feedbackFor\(msg\.id\)\?\.rating/);
    expect(chatSrc).toMatch(/@up="onFeedbackUp\(msg\)"/);
    expect(chatSrc).toMatch(/@down="onFeedbackDown\(msg\)"/);
    expect(chatSrc).toMatch(/@clear="onFeedbackClear\(msg\)"/);
  });

  it('切换会话会重新拉取回显', () => {
    expect(chatSrc).toMatch(/watch\(\s*activeId/);
    expect(chatSrc).toMatch(/loadFeedbackForConversation\(id\)/);
  });

  it('点赞/踩/撤销分别走三条分支', () => {
    expect(chatSrc).toMatch(/submitMessageRating\(msg, 'up'\)/);
    expect(chatSrc).toMatch(/submitMessageRating\(msg, 'none'\)/);
    expect(chatSrc).toMatch(/submitMessageRating\(msg, 'down', payload\)/);
  });

  it('提交端点与撤销语义正确', () => {
    expect(apiSrc).toMatch(/BASE = '\/api\/ai'/);
    expect(apiSrc).toMatch(/\$\{BASE\}\/messages\/feedback/);
    expect(composableSrc).toMatch(/rating: rating === 'none' \? 'none' : nextRating/);
  });

  it('乐观更新失败会回滚到点击前的判断', () => {
    expect(composableSrc).toMatch(/_set\(messageId, before\)/);
  });

  it('弹窗关闭仍会结算这次踩（点 X 不吞反馈）', () => {
    expect(dialogSrc).toMatch(/@closed="onClosed"/);
    expect(dialogSrc).toMatch(/function onClosed\(\)[\s\S]{0,200}_settle\(\)/);
  });

  it('点赞按钮有可访问名，不是纯图形', () => {
    expect(actionsSrc).toMatch(/aria-pressed/);
    expect(actionsSrc).toMatch(/有用/);
    expect(actionsSrc).toMatch(/没用/);
  });
});
