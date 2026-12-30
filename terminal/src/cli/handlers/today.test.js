'use strict';

// today.test.js — `khy today` 命令 smoke（entry-buffer 同目录测试要求）。
// 覆盖：manifest 导出形状、handler 分派、list 渲染路径（不落真实数据家）。

const test = require('node:test');
const assert = require('assert');

const handler = require('./today');

test('manifest 导出完整', () => {
  const manifest = handler.__khyCommandManifest;
  assert.ok(manifest, 'manifest 导出键存在');
  assert.strictEqual(manifest.name, 'today');
  assert.ok(manifest.aliases.includes('今日'));
  assert.ok(manifest.subCommands.includes('list'));
  assert.strictEqual(manifest.category, 'workflow');
});

test('list 子命令返回且渲染路径可达', async () => {
  // CalendarList/TodoListexecute 在无数据家文件时返回空集（_read fail-soft）
  const result = await handler.handleToday({ subCommand: 'list', args: [], options: {} });
  assert.ok(result === undefined || result === true, 'list 正常返回');
});

test('未知子命令走 help 分支不抛', async () => {
  await handler.handleToday({ subCommand: 'bogus', args: [], options: {} });
  assert.ok(true, '未知子命令走 help 分支未抛');
});
