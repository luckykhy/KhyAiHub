'use strict';

/**
 * today.js — `khy today`：个人助理命令（Today 借鉴批 P0-1）。
 *
 * 子命令：
 *   today list                          — 今日日历 + 待办
 *   today brief [--evening]             — 生成早报/晚报卡片
 *   today add "标题" [--date --time]     — 创建日历事件
 *   today todo "内容" [--due]           — 创建待办
 *   today note "内容"                   — 追加日记
 *   today reminder "标题" --at "ISO"    — 创建提醒
 *   today done <id>                     — 标记待办完成
 *   today followup "内容"               — 添加跟进记录
 *   today followup list [--all]         — 列出跟进记录
 *   today followup close <id>          — 关闭跟进
 *   today help                          — 用法
 *
 * 数据落数据家 T1-domains/today/，经 khy-today 拓展的 execute 直调，
 * 不经网关（CLI 直调是 CH-2 服务层直调通道，模型调用才走网关）。
 */

const { MANIFEST_EXPORT_KEY } = require('../commandManifest');
const { printSuccess, printError, printInfo, printTable } = require('../formatters');

function _extTools() {
  return require('../../../../core/delivery/extension/tools/khy-today/index.js').tools;
}

function _findTool(name) {
  return _extTools().find((t) => t.name === name);
}

function _todayDataDir() {
  return require('path').join(
    require('../../../../core/runtime/node/backend/src/utils/dataHome').getDataHome(),
    'T1-domains', 'today',
  );
}

async function handleToday(parsed) {
  const subCommand = parsed && parsed.subCommand;
  const args = (parsed && parsed.args) || [];
  const options = (parsed && parsed.options) || {};

  switch (subCommand) {
    case 'list':
    case undefined:
    case '':
      return handleTodayList();
    case 'add':
      return handleTodayAdd(args, options);
    case 'todo':
      return handleTodayTodo(args, options);
    case 'note':
      return handleTodayNote(args);
    case 'reminder':
      return handleTodayReminder(args, options);
    case 'brief':
      return handleTodayBrief(args, options);
    case 'done':
      return handleTodayDone(args[0]);
    case 'followup':
      return handleTodayFollowup(args, options);
    case 'help':
      return _printHelp();
    default: {
      const token = String(subCommand || (args[0]) || '').trim();
      if (!token || token === 'help') return _printHelp();
      printError(`未知子命令: today ${token}（'today help' 查看用法）`);
      return _printHelp();
    }
  }
}

async function handleTodayList() {
  const calTool = _findTool('CalendarList');
  const todoTool = _findTool('TodoList');
  const cal = await calTool.execute({});
  const todos = await todoTool.execute({ status: 'pending' });

  printInfo(`今日日历（${cal.data.length} 项）：`);
  if (cal.data.length === 0) {
    printInfo('  （无）');
  } else {
    printTable(
      ['日期', '时间', '事件', '地点'],
      cal.data.map((e) => [e.date, e.startTime, e.title, e.location || '']),
    );
  }
  printInfo(`待办（${todos.data.length} 项未完成）：`);
  if (todos.data.length === 0) {
    printInfo('  （无）');
  } else {
    printTable(
      ['截止', '内容'],
      todos.data.map((t) => [t.due || '—', t.text]),
    );
  }
}

async function handleTodayAdd(args, options) {
  const title = args.join(' ');
  if (!title) {
    printError('用法: today add "标题" [--date YYYY-MM-DD] [--time HH:mm]');
    return;
  }
  const tool = _findTool('CalendarCreate');
  const result = await tool.execute({
    title,
    date: options.date || undefined,
    startTime: options.time || undefined,
    endTime: options.end || undefined,
    location: options.location || undefined,
  });
  if (result.error) {
    printError(result.error);
  } else {
    printSuccess(`已创建日历事件: ${result.event.date} ${result.event.startTime} ${result.event.title}`);
  }
}

async function handleTodayTodo(args, options) {
  const text = args.join(' ');
  if (!text) {
    printError('用法: today todo "内容" [--due YYYY-MM-DD]');
    return;
  }
  const tool = _findTool('TodoCreate');
  const result = await tool.execute({ text, due: options.due || undefined });
  if (result.error) {
    printError(result.error);
  } else {
    printSuccess(`已添加待办: ${result.todo.text}`);
  }
}

async function handleTodayNote(args) {
  const text = args.join(' ');
  if (!text) {
    printError('用法: today note "内容"');
    return;
  }
  const tool = _findTool('NoteAppend');
  const result = await tool.execute({ text });
  if (result.error) {
    printError(result.error);
  } else {
    printSuccess(`已记入日记: ${result.note.text.slice(0, 40)}${result.note.text.length > 40 ? '…' : ''}`);
  }
}

async function handleTodayReminder(args, options) {
  const title = args.join(' ');
  if (!title) {
    printError('用法: today reminder "标题" --at "ISO时间"');
    return;
  }
  if (!options.at) {
    printError('缺少 --at 参数（ISO 时间，如 2026-12-30T09:00:00+08:00）');
    return;
  }
  const tool = _findTool('ReminderCreate');
  const result = await tool.execute({ title, triggerAt: options.at });
  if (result.error) {
    printError(result.error);
  } else {
    printSuccess(`已创建提醒: ${result.reminder.title} @ ${result.reminder.triggerAt}`);
  }
}

async function handleTodayDone(id) {
  if (!id) {
    printError('用法: today done <待办ID>');
    return;
  }
  const fs = require('fs');
  const dataDir = _todayDataDir();
  const file = require('path').join(dataDir, 'todos.json');
  let todos;
  try {
    todos = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    printError('待办文件不存在');
    return;
  }
  const todo = todos.find((t) => t.id === id);
  if (!todo) {
    printError(`待办不存在: ${id}`);
    return;
  }
  todo.done = true;
  fs.writeFileSync(file, JSON.stringify(todos, null, 2), 'utf-8');
  printSuccess(`已完成: ${todo.text}`);
}

async function handleTodayBrief(args, options) {
  const tool = _findTool('BriefGenerate');
  const result = await tool.execute({ period: options.evening ? 'evening' : 'morning' });
  if (result.error) {
    printError(result.error);
    return;
  }
  console.log(result.text);
}

async function handleTodayFollowup(args, options) {
  // followup 被 _alignSubCommand 提取为 subCommand，args 是剩余参数
  // 支持: followup list / followup close <id> / followup "内容"
  if (args[0] === 'list') {
    const tool = _findTool('FollowupList');
    const result = await tool.execute({ status: options.all ? 'all' : 'open' });
    if (result.error) { printError(result.error); return; }
    printInfo(`跟进（${result.status}，${result.data.length} 项）：`);
    if (result.data.length === 0) {
      printInfo('  （无）');
    } else {
      printTable(
        ['ID', '内容', '状态', '创建时间'],
        result.data.map((f) => [f.id, f.text, f.status, f.created.slice(0, 10)]),
      );
    }
    return;
  }
  if (args[0] === 'close') {
    const id = args[1];
    if (!id) { printError('用法: today followup close <ID>'); return; }
    const tool = _findTool('FollowupClose');
    const result = await tool.execute({ id });
    if (result.error) { printError(result.error); return; }
    printSuccess(`已关闭跟进: ${result.followup.text}`);
    return;
  }
  const text = args.join(' ');
  if (!text) { printError('用法: today followup "内容"'); return; }
  const tool = _findTool('FollowupAdd');
  const result = await tool.execute({ text });
  if (result.error) { printError(result.error); return; }
  printSuccess(`已添加跟进: ${result.followup.text}`);
}

function _printHelp() {
  printInfo([
    'khy today — 个人助理（日历/待办/笔记/提醒/早报/跟进）',
    '',
    '用法:',
    '  today list                          今日日历 + 待办',
    '  today brief [--evening]             生成早报/晚报卡片',
    '  today add "标题" [--date --time]     创建日历事件',
    '  today todo "内容" [--due]           创建待办',
    '  today note "内容"                   追加日记',
    '  today reminder "标题" --at "ISO"    创建提醒',
    '  today done <id>                     标记待办完成',
    '  today followup "内容"               添加跟进记录',
    '  today followup list [--all]         列出跟进记录',
    '  today followup close <id>          关闭跟进',
  ].join('\n'));
}

module.exports = {
  handleToday,
  [MANIFEST_EXPORT_KEY]: {
    name: 'today',
    aliases: ['今日', 'jieri'],
    description: '个人助理：日历/待办/笔记/提醒（数据全本地）',
    usage: 'today <list|add|todo|note|reminder|done>',
    subCommands: ['list', 'add', 'todo', 'note', 'reminder', 'done', 'brief', 'followup'],
    category: 'workflow',
    handler: handleToday,
  },
};
