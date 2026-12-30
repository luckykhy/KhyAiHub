'use strict';

/**
 * wxIntentParser.js — 微信入站消息意图解析纯叶子。
 *
 * 从微信消息文本中解析出个人助理意图（提醒/日程/待办/笔记），
 * 输出结构化意图供 CLI 展示或 daemon 写入 today 数据。
 *
 * 契约：纯叶子，零 IO，绝不抛。解析失败返回 { intent: null }。
 *
 * 意图模式（中文关键词优先，符合 Khy 本土化定位）：
 *   提醒我 <时间> <内容>     → reminder
 *   <日期> <时间> <内容>     → calendar
 *   待办 <内容>              → todo
 *   记一下 <内容>            → note
 */

const INTENTS = Object.freeze({
  REMINDER: 'reminder',
  CALENDAR: 'calendar',
  TODO: 'todo',
  NOTE: 'note',
  UNKNOWN: null,
});

// 中文数字时间词 → 24h 时:分
const CN_TIME = {
  '早上': ['08', '00'], '早晨': ['08', '00'], '清晨': ['07', '00'],
  '上午': ['10', '00'], '中午': ['12', '00'],
  '下午': ['14', '00'], '午后': ['14', '00'],
  '傍晚': ['18', '00'], '晚上': ['20', '00'], '晚间': ['20', '00'],
  '夜里': ['22', '00'], '深夜': ['23', '00'],
};

function parse(text) {
  if (!text || typeof text !== 'string') return { intent: INTENTS.UNKNOWN };
  const t = text.trim();
  if (!t) return { intent: INTENTS.UNKNOWN };

  // 提醒我 <时间> <内容>
  let m = t.match(/^提醒我[，,：:]?\s*(.+)/);
  if (m) {
    const rest = m[1];
    // 提取时间：明早/明晚/今晚 + N点，或 HH:mm，或中文时间词
    let time = null;
    let dayOffset = 0;
    const pmWords = ['下午', '午后', '傍晚', '晚上', '晚间', '夜里', '深夜'];
    const dm = rest.match(/(今天|明天|后天|今晚|明早|明晚)?\s*(?:(上午|中午|下午|午后|傍晚|晚上|晚间|夜里|深夜))?\s*(\d{1,2})\s*[点时](?:\s*(\d{1,2})\s*分)?/);
    if (dm) {
      let h = Number(dm[3]);
      const min = dm[4] ? Number(dm[4]) : 0;
      // 下午/晚上 + 12 点制 → 24h；上午/中午保持
      if (dm[2] && pmWords.includes(dm[2]) && h < 12) h += 12;
      time = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
      if (dm[1]) {
        if (dm[1].startsWith('明')) dayOffset = 1;
        else if (dm[1] === '后天') dayOffset = 2;
      }
    } else {
      for (const [word, hm] of Object.entries(CN_TIME)) {
        if (rest.includes(word)) { time = `${hm[0]}:${hm[1]}`; break; }
      }
      const tm = rest.match(/(\d{1,2})[:：](\d{2})/);
      if (tm) time = `${tm[1].padStart(2, '0')}:${tm[2]}`;
    }
    const content = rest
      .replace(/(今天|明天|后天|今晚|明早|明晚)/g, '')
      .replace(/(上午|中午|下午|午后|傍晚|晚上|晚间|夜里|深夜)/g, '')
      .replace(/\d{1,2}\s*[点时](?:\s*\d{1,2}\s*分)?/g, '')
      .replace(/[，,]\s*/g, ' ')
      .trim();
    return { intent: INTENTS.REMINDER, title: content || t, triggerAt: time ? _nextOccurrence(time, dayOffset) : null, time };
  }

  // 记一下 <内容>
  m = t.match(/^(?:记一下|记个|记录|备忘)[，,：:]?\s*(.+)/);
  if (m) {
    return { intent: INTENTS.NOTE, text: m[1].trim() };
  }

  // 待办 <内容>
  m = t.match(/^(?:待办|todo)[，,：:]?\s*(.+)/i);
  if (m) {
    return { intent: INTENTS.TODO, text: m[1].trim() };
  }

  // 日程/会议 <日期?> <时间?> <内容>，或裸「明天/后天 + 时间 + 内容」
  m = t.match(/^(?:日程|安排|会议|开会)[，,：:]?\s*(.+)/);
  if (m) {
    const rest = m[1];
    let date = null;
    for (const [word, offset] of [['后天', 2], ['明天', 1], ['今天', 0]]) {
      if (rest.includes(word)) { date = _addDays(_todayStr(), offset); break; }
    }
    let time = null;
    for (const [word, hm] of Object.entries(CN_TIME)) {
      if (rest.includes(word)) { time = `${hm[0]}:${hm[1]}`; break; }
    }
    if (!time) {
      const dm = rest.match(/(\d{1,2})[:：](\d{2})/);
      if (dm) time = `${dm[1].padStart(2, '0')}:${dm[2]}`;
    }
    const content = rest
      .replace(/(今天|明天|后天)/g, '')
      .replace(/\d{1,2}[:：]\d{2}/g, '')
      .replace(/[，,]\s*/g, ' ')
      .trim();
    return { intent: INTENTS.CALENDAR, title: content || t, date, time };
  }
  // 裸日期开头：「明天上午10点和产品对需求」
  m = t.match(/^(今天|明天|后天)[，,]?\s*(.+)/);
  if (m) {
    const rest = m[2];
    const offset = m[1] === '明天' ? 1 : m[1] === '后天' ? 2 : 0;
    let time = null;
    // 数字时间优先（含下午→+12），CN_TIME 词兜底
    const dm = rest.match(/(上午|中午|下午|午后|傍晚|晚上|晚间|夜里|深夜)?\s*(\d{1,2})\s*[点时](?:\s*(\d{1,2})\s*分)?/);
    if (dm) {
      let h = Number(dm[2]);
      const min = dm[3] ? Number(dm[3]) : 0;
      if (dm[1] && dm[1] !== '上午' && dm[1] !== '中午' && h < 12) h += 12;
      time = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    } else {
      for (const [word, hm] of Object.entries(CN_TIME)) {
        if (rest.includes(word)) { time = `${hm[0]}:${hm[1]}`; break; }
      }
      const tm = rest.match(/(\d{1,2})[:：](\d{2})/);
      if (tm) time = `${tm[1].padStart(2, '0')}:${tm[2]}`;
    }
    const content = rest
      .replace(/(早上|早晨|清晨|上午|中午|下午|午后|傍晚|晚上|晚间|夜里|深夜)/g, '')
      .replace(/\d{1,2}[:：]\d{2}/g, '')
      .replace(/\d{1,2}\s*[点时](?:\s*\d{1,2}\s*分)?/g, '')
      .replace(/[，,]\s*/g, ' ')
      .trim();
    // 裸日期开头但提取不到时间 → 不判日程（「今天天气不错」不是日程）
    if (!time) return { intent: INTENTS.UNKNOWN };
    return {
      intent: INTENTS.CALENDAR,
      title: content || t,
      date: _addDays(_todayStr(), offset),
      time,
    };
  }

  return { intent: INTENTS.UNKNOWN };
}

function _todayStr() {
  const d = new Date();
  const off = d.getTimezoneOffset();
  return new Date(d.getTime() - off * 60000).toISOString().slice(0, 10);
}

function _addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + n);
  const off = d.getTimezoneOffset();
  return new Date(d.getTime() - off * 60000).toISOString().slice(0, 10);
}

function _nextOccurrence(hhmm, dayOffset = 0) {
  const [h, m] = hhmm.split(':').map(Number);
  const now = new Date();
  const candidate = new Date(now);
  candidate.setDate(candidate.getDate() + dayOffset);
  candidate.setHours(h, m, 0, 0);
  if (candidate <= now) candidate.setDate(candidate.getDate() + 1);
  // 输出真实 UTC 时刻（toISOString 自带 Z），不伪造本地墙钟
  return candidate.toISOString();
}

module.exports = { parse, INTENTS };
