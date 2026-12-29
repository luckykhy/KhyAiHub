'use strict';

/**
 * teachByDemo/skillDraft.js — 把教学录屏时间轴转成可保存/可试跑的技能草稿。
 *
 * 输入：WorkflowRecorder 产出的 timeline（action/frame/narration/annotation）或旧版
 *       workflow graph（仅有 DesktopControl 节点时自动回退）。
 * 输出：{ name, manifest, prompt, counts, workflow } —— 直接写入用户技能目录
 *       `manifest.json` + `prompt.md`（khy skills/index.js 的目录技能格式）。
 */

const fs = require('fs');
const path = require('path');

function slugify(raw) {
  const s = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || 'teach-by-demo';
}

function _eventsFromGraph(graph) {
  const nodes = Array.isArray(graph && graph.nodes) ? graph.nodes : [];
  return nodes
    .filter((n) => n && n.type === 'toolCall' && n.data && n.data.tool === 'DesktopControl')
    .map((n, i) => {
      const args = n.data.args && typeof n.data.args === 'object' ? { ...n.data.args } : {};
      const { action, ...params } = args;
      return { seq: i, t: i, type: 'action', action: String(action || ''), params, result: {} };
    });
}

function _extractEvents(source) {
  if (Array.isArray(source)) {
    return source.slice();
  }
  const timeline = Array.isArray(source && source.timeline) ? source.timeline : [];
  if (timeline.length) {
    return timeline.slice().sort((a, b) => (a.t || 0) - (b.t || 0) || (a.seq || 0) - (b.seq || 0));
  }
  return _eventsFromGraph(source);
}

function _short(value, max = 80) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

/** 把一条记录动作转成人类可读的一步。 */
function describeAction(evt) {
  const p = (evt && evt.params) || {};
  const r = (evt && evt.result) || {};
  const action = String((evt && evt.action) || p.action || '').trim();
  switch (action) {
    case 'clickElement': {
      const target =
        p.target || (r.target && (r.target.name || r.target.id)) || (r.target && r.target.name) || '';
      const how = r.background === false || r.method === 'foreground' ? '（前台坐标点击）' : '（后台元素激活）';
      return `点击元素「${_short(target || '目标', 40)}」${how}`;
    }
    case 'hoverElement':
      return `把鼠标移到元素「${_short(p.target || (r.target && r.target.name) || '', 40)}」上`;
    case 'selectText':
      return `选中「${_short(p.target || r.selected || '', 40)}」`;
    case 'click':
      return `点击屏幕坐标 (${p.x}, ${p.y})`;
    case 'doubleClick':
      return `双击屏幕坐标 (${p.x}, ${p.y})`;
    case 'rightClick':
      return `右键点击屏幕坐标 (${p.x}, ${p.y})`;
    case 'move':
      return `移动鼠标到 (${p.x}, ${p.y})`;
    case 'drag':
      return `拖拽 (${p.x}, ${p.y}) → (${p.x2}, ${p.y2})`;
    case 'scroll':
      return `滚动 (${p.dx || 0}, ${p.dy || 0})`;
    case 'type':
    case 'typeKeystrokes':
      return `输入文本「${_short(p.text || r.text || '', 60)}」`;
    case 'key':
      return `按 ${p.key || ''} 键`;
    case 'hotkey':
      return `按组合键 ${Array.isArray(p.keys) ? p.keys.join('+') : String(p.keys || '')}`;
    case 'fillForm':
      return `填写表单（${Array.isArray(p.fields) ? p.fields.length : 0} 个字段）`;
    case 'setElementValue':
      return `写入元素「${_short(p.target || (r.target && r.target.name) || '', 40)}」的值`;
    case 'activate':
      return `切换到窗口「${_short(p.name || p.app || '', 40)}」`;
    case 'closeWindow':
      return `关闭窗口「${_short(p.name || p.app || '', 40)}」`;
    case 'minimizeWindow':
      return `最小化窗口「${_short(p.name || p.app || '', 40)}」`;
    case 'listWindows':
      return '列出当前窗口';
    case 'observe':
    case 'see':
    case 'screenshot':
    case 'inspect':
    case 'desktopIcons':
      return `${action} 观察当前界面`;
    default:
      return `${action || '动作'}${Object.keys(p).length ? ` (${_short(JSON.stringify(p), 60)})` : ''}`;
  }
}

function _describeNote(evt) {
  if (evt.type === 'narration') {
    return `口述：${_short(evt.text, 200)}`;
  }
  if (evt.type === 'annotation') {
    const bits = [];
    if (evt.kind === 'circle') bits.push('圈注');
    else if (evt.kind === 'arrow') bits.push('箭头');
    else if (evt.kind === 'text') bits.push('文字标注');
    else bits.push('画笔标注');
    if (evt.text) bits.push(_short(evt.text, 80));
    if (Array.isArray(evt.points) && evt.points.length) {
      const first = evt.points[0];
      const last = evt.points[evt.points.length - 1];
      bits.push(`轨迹 ${evt.points.length} 点 (${first.x},${first.y})→(${last.x},${last.y})`);
    } else if (Number.isFinite(evt.x) && Number.isFinite(evt.y)) {
      bits.push(`位置 (${evt.x},${evt.y})`);
    }
    return `标注：${bits.join(' · ')}`;
  }
  if (evt.type === 'frame') {
    return `关键帧：${_short(evt.path, 120)}${evt.note ? `（${_short(evt.note, 60)}）` : ''}`;
  }
  return '';
}

/**
 * 生成技能草稿。
 * @param {object|object[]} source workflow(含 timeline) 或 timeline 数组
 * @param {object} [opts] { name, description, workflow, skillsDir? }
 */
function generateSkillDraft(source, opts = {}) {
  const events = _extractEvents(source);
  const sourceName = (source && !Array.isArray(source) && source.name) || '';
  const title = String(opts.name || sourceName || 'Teach by Demo').trim() || 'Teach by Demo';
  const slug = slugify(opts.slug || sourceName || title);
  const workflow =
    opts.workflow || (source && !Array.isArray(source) && Array.isArray(source.nodes) ? source : null);

  const steps = [];
  const introNotes = [];
  let lastStep = null;
  for (const evt of events) {
    if (!evt || typeof evt !== 'object') {
      continue;
    }
    if (evt.type === 'action') {
      lastStep = { action: String(evt.action || ''), text: describeAction(evt), notes: [] };
      steps.push(lastStep);
    } else if (evt.type === 'narration' || evt.type === 'annotation' || evt.type === 'frame') {
      const note = _describeNote(evt);
      if (!note) {
        continue;
      }
      if (lastStep) {
        lastStep.notes.push(note);
      } else {
        introNotes.push(note);
      }
    }
  }

  const counts = {
    actions: steps.length,
    frames: events.filter((e) => e && e.type === 'frame').length,
    narrations: events.filter((e) => e && e.type === 'narration').length,
    annotations: events.filter((e) => e && e.type === 'annotation').length,
  };

  const description =
    opts.description ||
    `由教学录屏生成：${counts.actions} 步操作` +
      (counts.narrations ? `、${counts.narrations} 段口述` : '') +
      (counts.annotations ? `、${counts.annotations} 处标注` : '') +
      '（teach-by-demo）。';

  const manifest = {
    name: slug,
    description,
    trigger: `/${slug}`,
    aliases: [],
    category: 'automation',
    tags: ['teach-by-demo', 'recorded'],
    platforms: ['khy-os'],
    user_invocable: true,
    generated_by: 'khy teach-by-demo',
  };

  const lines = [`# ${title}`, '', '## 何时使用', '用户要求重放这次演示录制的桌面操作时，按下面的步骤依次执行。', ''];
  if (introNotes.length) {
    lines.push('## 开场记录', ...introNotes.map((n) => `- ${n}`), '');
  }
  lines.push('## 演示步骤');
  if (steps.length === 0) {
    lines.push('- （未录到可执行动作）');
  } else {
    steps.forEach((s, i) => {
      lines.push(`${i + 1}. ${s.text}`);
      for (const note of s.notes) {
        lines.push(`   - ${note}`);
      }
    });
  }
  lines.push(
    '',
    '## 重放约定',
    '- 动作通过 DesktopControl 工具执行；元素引用缺失时先 observe/inspect 重新定位。',
    '- 后台元素激活失败时回退前台坐标点击（clickElement 的 backgroundAttempt 会说明原因）。',
    '- 遇到安全闸门/审批按当前 KHY_DESKTOP_CONTROL 模式提示用户，不绕过。',
    '- 输入过的密码不会保存（录制时已掩码为 ***）；重放前向用户询问。',
    ''
  );

  return {
    name: slug,
    title,
    manifest,
    prompt: lines.join('\n'),
    counts,
    workflow: workflow || null,
  };
}

/**
 * 把草稿写入技能目录（user skills 目录，默认 <数据家>/skills）。
 * @returns {{ok:boolean, dir?:string, files?:string[], error?:string}}
 */
function saveSkillDraft(draft, opts = {}) {
  try {
    if (!draft || !draft.manifest || !draft.prompt) {
      return { ok: false, error: '技能草稿不完整（缺 manifest/prompt）。' };
    }
    const name = slugify(draft.name || draft.manifest.name);
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name)) {
      return { ok: false, error: `技能名非法：${name}` };
    }
    let skillsDir = opts.skillsDir ? String(opts.skillsDir) : '';
    if (!skillsDir) {
      const { getDataHome } = require('../../utils/dataHome');
      skillsDir = path.join(getDataHome(), 'skills');
    }
    const dir = path.join(skillsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    const files = [];
    const manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, `${JSON.stringify({ ...draft.manifest, name }, null, 2)}\n`, 'utf8');
    files.push(manifestPath);
    const promptPath = path.join(dir, 'prompt.md');
    fs.writeFileSync(promptPath, draft.prompt.endsWith('\n') ? draft.prompt : `${draft.prompt}\n`, 'utf8');
    files.push(promptPath);
    if (draft.workflow) {
      const workflowPath = path.join(dir, 'workflow.json');
      fs.writeFileSync(workflowPath, `${JSON.stringify(draft.workflow, null, 2)}\n`, 'utf8');
      files.push(workflowPath);
    }
    return { ok: true, dir, files, name };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

module.exports = {
  generateSkillDraft,
  saveSkillDraft,
  describeAction,
  slugify,
  _internals: { _extractEvents, _eventsFromGraph, _describeNote },
};
