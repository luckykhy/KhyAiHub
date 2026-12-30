'use strict';

/**
 * khy-today — 个人助理能力层（Today 借鉴批 P0-1）。
 *
 * 数据全部落数据家 `T1-domains/today/`（calendar.json / todos.json /
 * notes.json / reminders.json），零网络、零 spawn、零数据库权限。
 *
 * 与 Today APK 的 tool-definitions 对齐：每个工具一个 JSON Schema 声明，
 * 模型经声明表发现能力；execute 只在漏斗首次调用时惰性加载。
 */

const fs = require('fs');
const path = require('path');

function _dataDir() {
  const { getDataHome } = require('../../../../runtime/node/backend/src/utils/dataHome');
  return path.join(getDataHome(), 'T1-domains', 'today');
}

function _read(name) {
  const p = path.join(_dataDir(), name);
  try {
    if (!fs.existsSync(p)) return [];
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return [];
  }
}

function _write(name, data) {
  const dir = _dataDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2), 'utf-8');
}

function _todayStr() {
  const d = new Date();
  const off = d.getTimezoneOffset();
  const local = new Date(d.getTime() - off * 60000);
  return local.toISOString().slice(0, 10);
}

function _addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + n);
  const off = d.getTimezoneOffset();
  return new Date(d.getTime() - off * 60000).toISOString().slice(0, 10);
}

// ── Calendar ───────────────────────────────────────────────────────

async function calendarList(params) {
  const events = _read('calendar.json');
  const today = _todayStr();
  const end = params.date ? params.date : _addDays(today, params.daysAhead || 7);
  const start = params.date || today;
  const inRange = events
    .filter((e) => e.date >= start && e.date <= end)
    .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
  return { success: true, date: start, end, total: inRange.length, data: inRange };
}

async function calendarCreate(params) {
  if (!params.title) return { error: 'title is required' };
  const events = _read('calendar.json');
  const date = params.date || _todayStr();
  const entry = {
    id: 'evt_' + Date.now().toString(36),
    title: params.title,
    date,
    startTime: params.startTime || '12:00',
    endTime: params.endTime || '13:00',
    location: params.location || '',
    created: new Date().toISOString(),
  };
  events.push(entry);
  _write('calendar.json', events);
  return { success: true, event: entry };
}

// ── Todo ───────────────────────────────────────────────────────────

async function todoList(params) {
  const todos = _read('todos.json');
  const status = params.status || 'pending';
  const filtered = status === 'all' ? todos : todos.filter((t) => t.done === (status === 'done'));
  return { success: true, status, total: filtered.length, data: filtered };
}

async function todoCreate(params) {
  if (!params.text) return { error: 'text is required' };
  const todos = _read('todos.json');
  const entry = {
    id: 'todo_' + Date.now().toString(36),
    text: params.text,
    due: params.due || '',
    done: false,
    created: new Date().toISOString(),
  };
  todos.push(entry);
  _write('todos.json', todos);
  return { success: true, todo: entry };
}

// ── Note ───────────────────────────────────────────────────────────

async function noteAppend(params) {
  if (!params.text) return { error: 'text is required' };
  const notes = _read('notes.json');
  const entry = {
    id: 'note_' + Date.now().toString(36),
    text: params.text,
    date: _todayStr(),
    created: new Date().toISOString(),
  };
  notes.push(entry);
  _write('notes.json', notes);
  return { success: true, note: entry };
}

// ── Reminder ──────────────────────────────────────────────────────

async function reminderCreate(params) {
  if (!params.title) return { error: 'title is required' };
  if (!params.triggerAt) return { error: 'triggerAt is required (ISO datetime)' };
  const reminders = _read('reminders.json');
  const entry = {
    id: 'rem_' + Date.now().toString(36),
    title: params.title,
    triggerAt: params.triggerAt,
    fired: false,
    created: new Date().toISOString(),
  };
  reminders.push(entry);
  _write('reminders.json', reminders);
  return { success: true, reminder: entry };
}

// ── Brief（早报/晚报卡片）────────────────────────────────────────────

async function briefGenerate(params) {
  const period = params.period || 'morning'; // morning | evening
  const cal = await calendarList({});
  const todos = await todoList({ status: 'pending' });
  const notes = _read('notes.json').filter((n) => n.date === _todayStr());

  const lines = [];
  lines.push(`【${period === 'morning' ? '早报' : '晚报'}】${_todayStr()}`);
  lines.push('');
  lines.push(`日程（${cal.data.length} 项）：`);
  if (cal.data.length === 0) {
    lines.push('  （无）');
  } else {
    for (const e of cal.data) {
      lines.push(`  ${e.startTime} ${e.title}${e.location ? ' · ' + e.location : ''}`);
    }
  }
  lines.push('');
  lines.push(`待办（${todos.data.length} 项未完成）：`);
  if (todos.data.length === 0) {
    lines.push('  （无）');
  } else {
    for (const t of todos.data) {
      lines.push(`  ${t.due || '—'} ${t.text}`);
    }
  }
  if (notes.length > 0) {
    lines.push('');
    lines.push(`今日笔记（${notes.length} 条）：`);
    for (const n of notes) {
      lines.push(`  ${n.text.slice(0, 60)}${n.text.length > 60 ? '…' : ''}`);
    }
  }
  return { success: true, period, text: lines.join('\n') };
}

// ── Followup（跟进记录）──────────────────────────────────────────────

async function followupAdd(params) {
  if (!params.text) return { error: 'text is required' };
  const followups = _read('followups.json');
  const entry = {
    id: 'fu_' + Date.now().toString(36),
    text: params.text,
    status: 'open',
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
  };
  followups.push(entry);
  _write('followups.json', followups);
  return { success: true, followup: entry };
}

async function followupList(params) {
  const followups = _read('followups.json');
  const status = params.status || 'open';
  const filtered = status === 'all' ? followups : followups.filter((f) => f.status === status);
  return { success: true, status, total: filtered.length, data: filtered };
}

async function followupClose(params) {
  if (!params.id) return { error: 'id is required' };
  const followups = _read('followups.json');
  const fu = followups.find((f) => f.id === params.id);
  if (!fu) return { error: `跟进不存在: ${params.id}` };
  fu.status = 'closed';
  fu.updated = new Date().toISOString();
  _write('followups.json', followups);
  return { success: true, followup: fu };
}

module.exports = {
  tools: [
    { name: 'CalendarList', execute: calendarList },
    { name: 'CalendarCreate', execute: calendarCreate },
    { name: 'TodoList', execute: todoList },
    { name: 'TodoCreate', execute: todoCreate },
    { name: 'NoteAppend', execute: noteAppend },
    { name: 'ReminderCreate', execute: reminderCreate },
    { name: 'BriefGenerate', execute: briefGenerate },
    { name: 'FollowupAdd', execute: followupAdd },
    { name: 'FollowupList', execute: followupList },
    { name: 'FollowupClose', execute: followupClose },
  ],
};
