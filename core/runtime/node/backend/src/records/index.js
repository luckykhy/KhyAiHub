'use strict';

/**
 * records/index.js — 记录层公开面。
 *
 * 只暴露稳定的信封与 reader/writer；业务规则留在各 entity 模块与调用方。
 */

const envelope = require('./envelope');
const jsonl = require('./jsonl');
const memoryFact = require('./memoryFact');
const entityLog = require('./entityLog');
const sessionTurn = require('./sessionTurn');
const planStep = require('./planStep');
const taskEvents = require('./taskEvents');
const projection = require('./projection');
const workflowRun = require('./workflowRun');

module.exports = {
  envelope,
  jsonl,
  memoryFact,
  entityLog,
  sessionTurn,
  planStep,
  taskEvents,
  projection,
  workflowRun,
};
