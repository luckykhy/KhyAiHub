'use strict';

/**
 * router.parseInput 的边界形状测试。
 *
 * parseInput 是 CLI 唯一的输入入口:引号、`--key=value`、`--` 终止符、短旗标、
 * 中文别名拆分、斜杠命令都在这一处收敛。任何一条退化都不会让进程报错,
 * 只会让参数**静默跑到别的位置** —— 所以这里钉的是返回值形状,不是「没抛异常」。
 *
 * 跑法:node --test src/cli/router.parseInput.boundaries.test.js
 */

const test = require('node:test');
const assert = require('node:assert');

const { parseInput } = require('./router');

// 三个门默认开;显式钉住,避免开发机上的 env 覆盖把测试变成假绿。
const GATES = {
  KHY_QUOTED_INPUT_ARGS: 'true',
  KHY_INLINE_OPTION_PARSE: 'true',
  KHY_SHORT_OPTION_PARSE: 'true',
};
const saved = {};

test.before(() => {
  for (const k of Object.keys(GATES)) {
    saved[k] = process.env[k];
    process.env[k] = GATES[k];
  }
});

test.after(() => {
  for (const k of Object.keys(GATES)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test('空输入与纯空白返回 null;裸 khy 不剥成空命令', () => {
  assert.strictEqual(parseInput(''), null);
  assert.strictEqual(parseInput('   '), null);
  assert.strictEqual(parseInput('khy').command, 'khy');
  assert.deepStrictEqual(parseInput('khy').args, []);
});

test('双引号保留带空格的参数;未闭合引号不吞掉剩余输入', () => {
  const quoted = parseInput('doc view "my file.md"');
  assert.strictEqual(quoted.command, 'doc');
  assert.deepStrictEqual(quoted.args, ['view', 'my file.md']);
  assert.deepStrictEqual(quoted.options, {});

  const unterminated = parseInput('doc view "unterminated');
  assert.deepStrictEqual(unterminated.args, ['view', 'unterminated']);

  const single = parseInput("doc view 'a b'");
  assert.deepStrictEqual(single.args, ['view', 'a b']);
});

test('argv 数组与字符串走同一条解析路径', () => {
  const fromArray = parseInput(['khy', 'doc', 'view', 'my file.md']);
  const fromLine = parseInput('khy doc view "my file.md"');
  assert.strictEqual(fromArray.command, 'doc');
  assert.deepStrictEqual(fromArray.args, fromLine.args);
  assert.deepStrictEqual(fromArray.args, ['view', 'my file.md']);
});

test('--key=value 与 --key value 等价;-- 之后一律按位置参数', () => {
  const inline = parseInput('doc view --limit=5');
  assert.strictEqual(inline.options.limit, '5');
  assert.deepStrictEqual(inline.args, ['view']);

  const spaced = parseInput('doc view --limit 5');
  assert.strictEqual(spaced.options.limit, '5');
  assert.deepStrictEqual(spaced.args, ['view']);

  const terminated = parseInput('doc view -- --limit=5');
  assert.deepStrictEqual(terminated.args, ['view', '--limit=5']);
  assert.deepStrictEqual(terminated.options, {});
});

test('短旗标:已声明取值的吃掉下一项,未声明的按布尔', () => {
  const value = parseInput('gateway list -n 5');
  assert.strictEqual(value.options.n, '5');
  assert.ok(!value.args.includes('5'), `取值旗标把值留在 args:${value.args}`);

  const bool = parseInput('backup restore -n');
  assert.strictEqual(bool.options.n, true);
  assert.ok(!bool.args.includes('-n'), `布尔旗标落进了 args:${bool.args}`);
});

test('负数字面量不按短旗标解析,保留为位置参数', () => {
  const parsed = parseInput('doc view -5');
  assert.deepStrictEqual(parsed.args, ['view', '-5']);
  assert.deepStrictEqual(parsed.options, {});
});

test('中文别名拆分:回测 sh600519 → backtest + 位置参数', () => {
  const parsed = parseInput('回测 sh600519');
  assert.strictEqual(parsed.command, 'backtest');
  assert.strictEqual(parsed.rawCommandToken, '回测');
  assert.deepStrictEqual(parsed.args, ['sh600519']);
});

test('斜杠命令展开为规范命令;带状态旗标的命令暴露 flag', () => {
  const help = parseInput('/help');
  assert.strictEqual(help.command, 'help');

  const thinking = parseInput('/thinking');
  assert.strictEqual(thinking.command, 'thinking');
  assert.strictEqual(thinking.flag, 'thinking');

  // 只有一个斜杠的输入没有命令可展开。
  assert.strictEqual(parseInput('/'), null);
});
