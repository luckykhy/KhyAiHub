'use strict';

/**
 * CollaborationPrompt — canonical collaboration overlay for Ink.
 * Legacy requests are delegated byte-for-byte to the existing prompts; canonical
 * requests add action scopes, batch decisions and typed confirmation without
 * changing the old components.
 */

const React = require('react');
const inkRuntime = require('../inkRuntime');
const cardLayout = require('../cardLayout');
const model = require('../collaborationControlModel');
const QuestionPrompt = require('./QuestionPrompt');
const PermissionsPrompt = require('./PermissionsPrompt');

function isQuestion(request) {
  const tool = String((request && (request.tool_name || request.tool)) || '').toLowerCase().replace(/[\s_-]/g, '');
  return tool === 'askuserquestion';
}

function clip(value, cols) {
  const text = String(value || '');
  const width = Math.max(20, (Number(cols) || 80) - 6);
  return cardLayout.visWidth(text) > width ? cardLayout.clipRow(text, width) : text;
}

function resourceLabel(resource) {
  if (resource && typeof resource === 'object') {
    return resource.path || resource.command || resource.url || resource.target || resource.kind || 'current task';
  }
  return String(resource || 'current task');
}

// Typed clarification keeps stable question/option IDs and custom text in the
// response; it never converts answers back into question-text keyed legacy data.
function TypedClarificationPrompt({ canonical, onResolve, cols, rows }) {
  const { Box, Text, useInput } = inkRuntime.get();
  const h = React.createElement;
  const questions = canonical.questions;
  const [card, setCard] = React.useState(0);
  const [cursors, setCursors] = React.useState(() => questions.map((question) => {
    const recommended = question.options.findIndex((option) => option.id === question.recommendedOptionId);
    return recommended >= 0 ? recommended : 0;
  }));
  const [checked, setChecked] = React.useState(() => questions.map(() => new Set()));
  const [custom, setCustom] = React.useState(() => questions.map(() => ''));
  const [typing, setTyping] = React.useState(false);
  const [discuss, setDiscuss] = React.useState(() => questions.map(() => false));
  const [error, setError] = React.useState('');
  const q = questions[card];
  const options = q.options;
  const rowCount = options.length + (q.allowCustom ? 1 : 0) + 1;
  const cursor = Math.min(cursors[card] || 0, rowCount - 1);
  const multi = q.multiSelect;
  const answerAction = (canonical.actions || []).find((action) => action.decision === 'answer') ||
    canonical.actions[0];

  const move = (delta) => setCursors((prev) => prev.map((value, index) =>
    index === card ? (value + delta + rowCount) % rowCount : value));
  const toggle = (index) => setChecked((prev) => prev.map((values, i) => {
    if (i !== card) return values;
    const next = new Set(values);
    if (next.has(index)) next.delete(index); else next.add(index);
    return next;
  }));
  const updateCustom = (value) => setCustom((prev) => prev.map((entry, i) => i === card ? value : entry));

  const submit = () => {
    const wantsDiscussion = questions.some((question, i) => {
      const at = Math.min(cursors[i] || 0, question.options.length + (question.allowCustom ? 1 : 0));
      return discuss[i] || at === question.options.length + (question.allowCustom ? 1 : 0);
    });
    if (wantsDiscussion) {
      const discussAction = (canonical.actions || []).find((action) => action.decision === 'discuss');
      onResolve(model.submitDiscuss(canonical, '用户请求讨论', discussAction));
      return;
    }
    const answers = {};
    for (let i = 0; i < questions.length; i++) {
      const question = questions[i];
      const at = Math.min(cursors[i] || 0, question.options.length + (question.allowCustom ? 1 : 0));
      if (question.multiSelect) {
        const selected = [...checked[i]].sort((a, b) => a - b)
          .map((index) => question.options[index].id);
        if (custom[i].trim()) selected.push(custom[i].trim());
        if (!selected.length && !discuss[i]) {
          setCard(i); setError('请至少选择一项，或选择“可讨论”'); return;
        }
        answers[question.questionId] = selected.length ? selected : ['可讨论'];
      } else {
        if (at === question.options.length && question.allowCustom) {
          if (!custom[i].trim()) { setCard(i); setError('请输入自定义答案'); return; }
          answers[question.questionId] = custom[i].trim();
        } else if (at === question.options.length + (question.allowCustom ? 1 : 0)) {
          answers[question.questionId] = '可讨论';
        } else {
          answers[question.questionId] = question.options[at].id;
        }
      }
    }
    onResolve(model.submitClarification(canonical, answers, answerAction));
  };

  useInput((ch, key) => {
    if (typing) {
      if (key.escape) { setTyping(false); return; }
      if (key.return) {
        if (!custom[card].trim()) { setError('请输入自定义答案'); return; }
        setTyping(false); setError(''); return;
      }
      if (key.backspace || key.delete) updateCustom(custom[card].slice(0, -1));
      else if (ch && !key.ctrl && !key.meta) updateCustom(custom[card] + ch);
      return;
    }
    if (key.escape) { onResolve(model.submitDeny(canonical, answerAction)); return; }
    if (key.leftArrow) { setCard((value) => (value - 1 + questions.length) % questions.length); return; }
    if (key.rightArrow) { setCard((value) => (value + 1) % questions.length); return; }
    if (key.upArrow) { move(-1); return; }
    if (key.downArrow || key.tab) { move(1); return; }
    if (ch === ' ') {
      if (cursor >= options.length) {
        if (q.allowCustom && cursor === options.length) setTyping(true);
        else setDiscuss((prev) => prev.map((value, i) => i === card ? !value : value));
      } else if (multi) toggle(cursor);
      return;
    }
    if (key.return) {
      if (cursor >= options.length) {
        if (q.allowCustom && cursor === options.length) setTyping(true);
        else setDiscuss((prev) => prev.map((value, i) => i === card ? true : value));
      }
      submit();
    }
  });

  const children = [
    h(Text, { key: 'title', bold: true, color: 'yellow' }, clip(canonical.presentation.title, cols)),
  ];
  if (questions.length > 1) children.push(h(Text, { key: 'tabs', dimColor: true }, `${card + 1}/${questions.length} · ←/→ 切换问题`));
  children.push(h(Text, { key: 'question', bold: true }, clip(`${q.header}: ${q.question}`, cols)));
  options.forEach((option, index) => {
    const selected = multi ? checked[card].has(index) : cursor === index;
    children.push(h(Text, {
      key: option.id,
      color: cursor === index ? 'cyan' : undefined,
      bold: cursor === index,
    }, clip(`${cursor === index ? '❯' : ' '} ${selected ? (multi ? '[x]' : '[✓]') : (multi ? '[ ]' : '[ ]')} ${option.label}${option.description ? ` — ${option.description}` : ''}`, cols)));
  });
  if (q.allowCustom) children.push(h(Text, { key: 'custom', color: cursor === options.length ? 'cyan' : undefined }, clip(`${cursor === options.length ? '❯' : ' '} [ ] 自定义: ${custom[card] || '__________'}`, cols)));
  children.push(h(Text, { key: 'discuss', color: 'magenta' }, `${cursor === rowCount - 1 ? '❯' : ' '} [ ] 可讨论`));
  if (typing) children.push(h(Text, { key: 'typing', color: 'cyan' }, `自定义答案: ${custom[card]}█`));
  if (error) children.push(h(Text, { key: 'error', color: 'red' }, error));
  children.push(h(Text, { key: 'footer', dimColor: true }, '↑/↓ 导航 · Space 多选 · ←/→ 问题 · Enter 提交 · Esc 取消'));
  return h(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: 'yellow', paddingX: 1 }, children);
}

function CollaborationPrompt({ request, onResolve, cols, rows }) {
  const { Box, Text, useInput } = inkRuntime.get();
  const h = React.createElement;
  const canonical = model.isCanonical(request) ? model.canonicalOf(request) : null;

  if (!canonical) {
    return isQuestion(request)
      ? h(QuestionPrompt, { request, onResolve, cols, rows })
      : h(PermissionsPrompt, { request, onResolve, cols });
  }
  if (canonical.version === 2 && canonical.kind === 'clarification') {
    return h(TypedClarificationPrompt, { canonical, onResolve, cols, rows });
  }
  if (canonical.kind === 'clarification') {
    return h(QuestionPrompt, { request: model.toQuestionRequest(canonical), onResolve, cols, rows });
  }
  if (canonical.kind === 'plan_approval') {
    return h(PermissionsPrompt, {
      request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { reason: canonical.presentation.summary, options: ['discuss'] } },
      onResolve,
      cols,
    });
  }

  const isBatch = canonical.kind === 'batch';
  const binding = canonical.version === 2 ? canonical.binding : canonical.subject;
  const requireTyped = canonical.version === 2
    ? !!(canonical.typedConfirmation && canonical.typedConfirmation.required)
    : canonical.requireTyped;
  const typedPhrase = canonical.version === 2
    ? (canonical.typedConfirmation && canonical.typedConfirmation.phrase) || 'YES'
    : canonical.typedConfirmation || 'YES';
  const actions = canonical.actions && canonical.actions.length
    ? canonical.actions
    : [
        { id: 'allow-once', label: '允许本次', decision: 'allow', scope: 'once', recommended: true },
        { id: 'deny', label: '拒绝', decision: 'deny', scope: 'once' },
      ];
  const [cursor, setCursor] = React.useState(0);
  const [typed, setTyped] = React.useState('');
  const [error, setError] = React.useState('');
  const [itemStates, setItemStates] = React.useState(() => model.initialItemStates(canonical.items));
  const window = model.visibleWindow(canonical.items, rows);
  const accent = requireTyped || (binding && binding.irreversible) ? 'red' : 'yellow';

  const submit = () => {
    if (isBatch) {
      onResolve(model.submitBatch(canonical, itemStates));
      return;
    }
    const action = actions[cursor] || actions[0];
    if (requireTyped && action.decision === 'allow') {
      const expected = typedPhrase;
      if (typed !== expected) {
        setError(`请输入 ${expected} 后确认`);
        return;
      }
    }
    onResolve(model.submitApproval(canonical, action, typed || undefined));
  };

  useInput((ch, key) => {
    if (key.escape) {
      onResolve(canonical.version === 1
        ? (isBatch
          ? model.submitBatch(canonical, model.setAllItems(itemStates, canonical.items, 'deny'))
          : model.submitApproval(canonical, { id: undefined, decision: 'deny', scope: 'once' }, undefined))
        : model.buildResponse(canonical, { decision: 'deny', actionId: actions.find((action) => action.decision === 'deny')?.id, scope: 'once' }));
      return;
    }
    if (isBatch) {
      if (key.upArrow) setCursor((value) => Math.max(0, value - 1));
      else if (key.downArrow) setCursor((value) => Math.min(window.items.length - 1, value + 1));
      else if (ch === ' ') {
        const item = window.items[cursor];
        if (item) setItemStates((states) => model.toggleItem(states, item.itemId));
      } else if (ch === 'a' || ch === 'A') setItemStates((states) => model.setAllItems(states, canonical.items, 'allow'));
      else if (ch === 'd' || ch === 'D') setItemStates((states) => model.setAllItems(states, canonical.items, 'deny'));
      else if (key.return) submit();
      return;
    }
    if (key.upArrow) setCursor((value) => Math.max(0, value - 1));
    else if (key.downArrow) setCursor((value) => Math.min(actions.length - 1, value + 1));
    else if (key.return) submit();
    else if (key.backspace || key.delete) setTyped((value) => value.slice(0, -1));
    else if (requireTyped && ch && !key.ctrl && !key.meta) setTyped((value) => value + ch);
  });

  const children = [
    h(Text, { key: 'title', color: accent, bold: true }, clip(`${canonical.stage && canonical.stage !== 'enforce' ? '[协作预览] ' : ''}${canonical.presentation.title}`, cols)),
    h(Text, { key: 'summary', dimColor: true }, clip(canonical.presentation.summary, cols)),
  ];
  if (isBatch) {
    window.items.forEach((item, index) => {
      const state = itemStates.get(item.itemId) || 'pending';
      const mark = state === 'allow' ? '✓' : state === 'deny' ? '✗' : '·';
      children.push(h(Text, {
        key: item.itemId,
        color: index === cursor ? 'cyan' : state === 'deny' ? 'red' : undefined,
        bold: index === cursor,
      }, clip(`${index === cursor ? '❯' : ' '} ${mark} ${item.toolName} · ${resourceLabel(item.resource)}`, cols)));
    });
    if (window.hidden) children.push(h(Text, { key: 'hidden', dimColor: true }, `另有 ${window.hidden} 项未显示`));
    children.push(h(Text, { key: 'footer', dimColor: true }, '↑/↓ 选择 · Space 切换 · A 全允许 · D 全拒绝 · Enter 提交 · Esc 取消'));
  } else {
    actions.forEach((action, index) => children.push(h(Text, {
      key: action.id,
      color: index === cursor ? 'cyan' : action.decision === 'deny' ? 'red' : undefined,
      bold: index === cursor,
    }, clip(`${index === cursor ? '❯' : ' '} ${action.label}${action.description ? ` — ${action.description}` : ''}`, cols))));
    if (requireTyped) {
      children.push(h(Text, { key: 'typed', color: error ? 'red' : undefined }, `确认串: ${typed || '__________'}${error ? `  ${error}` : ''}`));
    }
    children.push(h(Text, { key: 'footer', dimColor: true }, '↑/↓ 选择 · Enter 确认 · Esc 取消'));
  }

  return h(
    Box,
    { flexDirection: 'column', borderStyle: 'round', borderColor: accent, paddingLeft: 1, paddingRight: 1 },
    children
  );
}

CollaborationPrompt.frameRowCount = (arg) => {
  if (!arg || !model.isCanonical(arg.request)) return PermissionsPrompt.frameRowCount(arg);
  return model.frameRowCount(arg);
};

module.exports = CollaborationPrompt;
