'use strict';

/**
 * amooCapabilityScenarios.js — pure data: the guide §11 "场景速查表" as
 * clickable natural-language scenarios.
 *
 * Source: 《Amoo 完整能力清单与外部服务接入指南》(2026-12-29) §11. Each entry
 * keeps the exact utterance from the guide (so it can be matched by the same
 * catalog matcher) plus the capability id it must resolve to. The co-located
 * test pins those two together — a scenario whose utterance stops matching its
 * capability turns red instead of silently demonstrating the wrong thing.
 *
 * Zero IO, deterministic, read-only.
 *
 * @module services/domain/network/amoo/amooCapabilityScenarios
 */

const SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'torch',
    group: '设备',
    title: '开关手电筒 / 连蓝牙',
    text: '打开手电筒',
    capability: 'device.system.torch',
  }),
  Object.freeze({
    id: 'bluetooth',
    group: '设备',
    title: '开关手电筒 / 连蓝牙',
    text: '打开蓝牙',
    capability: 'device.system.bluetooth',
  }),
  Object.freeze({
    id: 'alarm',
    group: '设备',
    title: '定闹钟 / 建日程',
    text: '明天 7 点叫我',
    capability: 'device.time.alarm.set',
  }),
  Object.freeze({
    id: 'sms',
    group: '设备',
    title: '发短信给某人',
    text: '给张伟发短信说晚到十分钟',
    capability: 'device.comm.sms.send',
  }),
  Object.freeze({
    id: 'photo',
    group: '设备',
    title: '找某类照片',
    text: '找去年在海边的照片',
    capability: 'device.media.search',
  }),
  Object.freeze({
    id: 'weather',
    group: '设备',
    title: '看天气 / 导航',
    text: '明天要带伞吗',
    capability: 'geo.weather.current',
  }),
  Object.freeze({
    id: 'navigate',
    group: '设备',
    title: '看天气 / 导航',
    text: '导航去公司',
    capability: 'geo.navigate',
  }),
  Object.freeze({
    id: 'ride',
    group: '外部服务 A',
    title: '打车',
    text: '打车去虹桥站',
    capability: 'svc.ride.hail',
  }),
  Object.freeze({
    id: 'travel',
    group: '外部服务 A',
    title: '订酒店机票火车票',
    text: '下周五去成都，帮我看看机票和酒店',
    capability: 'svc.travel.ctrip',
  }),
  Object.freeze({
    id: 'smzdm',
    group: '外部服务 A',
    title: '比价买东西',
    text: '这两款耳机哪个划算',
    capability: 'svc.smzdm',
  }),
  Object.freeze({
    id: 'bill',
    group: '外部服务 B',
    title: '缴费 / 查医保',
    text: '查一下这个月电费',
    capability: 'svc.alipay.service',
  }),
  Object.freeze({
    id: 'coupon',
    group: '外部服务 B',
    title: '领券 / 买团购',
    text: '附近有什么好喝的奶茶券',
    capability: 'svc.alipay.deal',
  }),
  Object.freeze({
    id: 'feishu-msg',
    group: '外部服务 B',
    title: '发飞书消息 / 订会议室',
    text: '在项目群发条通知',
    capability: 'svc.feishu',
  }),
  Object.freeze({
    id: 'feishu-room',
    group: '外部服务 B',
    title: '发飞书消息 / 订会议室',
    text: '订明天下午的会议室',
    capability: 'svc.feishu',
  }),
  Object.freeze({
    id: 'stock',
    group: '外部服务 A',
    title: '查股票行情',
    text: '看一下这只票今天的资金流向',
    capability: 'svc.content.eastmoney',
  }),
  Object.freeze({
    id: 'word',
    group: '内容生产',
    title: '写报告 / 做表格 / 做 PPT',
    text: '把这份数据整理成报告，出 Word',
    capability: 'doc.docx',
  }),
  Object.freeze({
    id: 'pdf',
    group: '内容生产',
    title: '处理 PDF',
    text: '把这个 PDF 拆成两半',
    capability: 'doc.pdf',
  }),
  Object.freeze({
    id: 'vlog',
    group: '内容生产 + 外部服务 C',
    title: '做视频 / 配乐',
    text: '把上个月的旅行照片剪成 vlog',
    capability: 'gen.video',
  }),
  Object.freeze({
    id: 'daily',
    group: '自动化',
    title: '每天定时提醒',
    text: '每天 9 点给我今日要闻',
    capability: 'auto.schedule.create',
  }),
  Object.freeze({
    id: 'skill',
    group: '技能扩展',
    title: '装一个新技能',
    text: '技能市场里搜一下某某平台解析',
    capability: 'skill.market.install',
  }),
]);

/** Fresh copies so callers can never mutate the frozen source list. */
function listScenarios() {
  return SCENARIOS.map((item) => ({ ...item }));
}

function getScenario(id) {
  const key = typeof id === 'string' ? id.trim() : '';
  if (!key) return null;
  const hit = SCENARIOS.find((item) => item.id === key);
  return hit ? { ...hit } : null;
}

module.exports = {
  SCENARIOS,
  listScenarios,
  getScenario,
};
