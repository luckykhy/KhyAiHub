'use strict';

/**
 * notificationDisplay — pure presentation order for the sidebar notification list.
 * Current turn first, previous turns collapsed to one "上一轮 …" line, other
 * notifications after. Never throws.
 */

const {
  taskStatusLabel,
  previousTurnLabel,
} = require('./taskStatus');

function arrangeNotifications(list) {
  try {
    const arr = Array.isArray(list) ? list.filter((n) => n && typeof n === 'object') : [];
    const turns = [];
    const others = [];
    for (const n of arr) {
      if (String(n.type || '') === 'turn_complete') turns.push(n);
      else others.push(n);
    }
    const out = [];
    if (turns.length > 0) {
      const cur = turns[turns.length - 1];
      const curTitle =
        (cur.taskStatus && taskStatusLabel(cur.taskStatus, cur.errorCode)) || cur.title || '本轮完成';
      out.push({ ...cur, title: curTitle });
      if (turns.length > 1) {
        const prev = turns[turns.length - 2];
        const prevLabel =
          previousTurnLabel(prev.taskStatus) ||
          (/✓/.test(String(prev.title || '')) ? '上一轮 ✓ 完成' : '上一轮 ✗ 失败');
        out.push({
          ...prev,
          title: prevLabel,
          detail: '',
          collapsedPrevious: true,
        });
      }
    }
    for (const n of others) out.push(n);
    return out;
  } catch {
    return Array.isArray(list) ? list.slice() : [];
  }
}

module.exports = { arrangeNotifications };
