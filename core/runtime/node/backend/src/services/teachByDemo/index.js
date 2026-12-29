'use strict';

/**
 * teachByDemo/index.js — 教学录屏门面（会话、技能草稿、试跑）。
 */

const skillDraft = require('./skillDraft');
const demoSession = require('./demoSession');

module.exports = {
  ...demoSession,
  ...skillDraft,
  skillDraft,
  demoSession,
};
