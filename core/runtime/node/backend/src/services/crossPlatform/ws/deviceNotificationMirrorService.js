'use strict';

/**
 * deviceNotificationMirrorService.js — F-06 通知镜像（PC 侧内存引擎）。
 *
 * 手机端 KhyNotificationListener 只负责把新通知写入 pending 并在后台引擎可用时
 * 通过出向链路推送 `notification:list` 批次；PC 侧只维护内存环形队列（默认 200
 * 条，重启丢失是已接受的边界），不做持久化、不做远程回复。
 *
 * 帧契约（@khy/core/contracts 冻结的三个 notification:* 类型）：
 *   Phone → PC `notification:list`：{ items: [...], state?, seq?, msg_id? }；也接受
 *     state-only 帧（仅更新状态）。批次上限 15 条（NOTIFICATION_BATCH_MAX），
 *     超出/非数组回统一 error；单条脏数据跳过并计入 skipped，不拖垮整批。
 *   PC → Phone ack：同类型 `notification:list` + `ack:true` / `ack_for` /
 *     `ack_seq`（契约没有单独 ack 类型，ack 作为字段承载；手机按 reply_to 或
 *     ack_seq 清队列）。
 *   PC → Phone 清除控制：`notification:dismiss` + `control:'cancel'` + keys；
 *     手机调用 cancelNotification 后回 `notification:list` / `notification:ack` /
 *     `control:ack` 之一并带 `reply_to`，这里按 pending 控制记录匹配。
 *   Phone → PC `notification:read` / `notification:dismiss`：本端状态联动，
 *     或带 reply_to/control 的即为 control ack。
 *
 * 状态语义务必区分「未授权」与「空」：authorized=false 显式给 unauthorized，
 * authorized=true 且队列为空给 empty；未收到手机 state 前是 unknown，绝不把
 * 没上报说成「没有通知」。
 *
 * 隐私边界：通知正文只入内存队列（经 loopback admin GET /notifications 给本机
 * 桌面面板），绝不写日志、note 事件或 /state 摘要（摘要只含计数与状态机字段）。
 */

const crypto = require('crypto');
const {
  FRAME_TYPES, DIRECTIONS, DEVICE_LINK_PROTOCOL_VERSION, ERROR_CODES,
} = require('@khy/core/contracts');
const featureRouter = require('./deviceLinkFeatureRouter');
const defaults = require('../../../constants/serviceDefaults');

const MAX_ITEMS = Number(defaults.NOTIFICATION_MAX_ITEMS) > 0
  ? Number(defaults.NOTIFICATION_MAX_ITEMS) : 200;
const MAX_TEXT = Number(defaults.NOTIFICATION_TEXT) > 0
  ? Number(defaults.NOTIFICATION_TEXT) : 2000;
const MAX_BATCH = Number(defaults.NOTIFICATION_BATCH_MAX) > 0
  ? Number(defaults.NOTIFICATION_BATCH_MAX) : 15;

// 控制帧的 pending 账本：只用来把 cancelNotification 的结果对回是哪次清除。
const CONTROL_TTL_MS = 2 * 60 * 1000;
const CONTROL_CAPACITY = 64;

function _nowMs(now) {
  return typeof now === 'function' ? Number(now()) || Date.now() : Date.now();
}

function _deviceIdOf(context) {
  return context && context.deviceId ? String(context.deviceId) : '';
}

function _send(context, frame) {
  if (!context || typeof context.send !== 'function') return false;
  try {
    return context.send(frame) !== false;
  } catch {
    return false;
  }
}

function _pickString(...values) {
  for (const value of values) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function _asBool(value) {
  if (value === true || value === false) return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === '1') return true;
    if (v === 'false' || v === '0') return false;
  }
  if (value === 1) return true;
  if (value === 0) return false;
  return null;
}

function _asNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function _truncate(value, max) {
  const text = String(value === null || value === undefined ? '' : value);
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

function _hasSelfProp(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function _deriveStatus(featureEnabled, phoneState, count, unread) {
  if (!featureEnabled) {
    return {
      status: 'feature_disabled',
      notice: '电脑端未启用通知镜像：设置 KHY_DEVICE_LINK_NOTIFICATIONS=1 并重启电脑端服务后重试',
    };
  }
  if (!phoneState.reported) {
    return {
      status: 'unknown',
      notice: '尚未收到手机端通知镜像状态：请确认手机已连接并打开手机端「通知镜像」开关',
    };
  }
  if (phoneState.authorized === false) {
    return {
      status: 'unauthorized',
      notice: '未授权：手机端尚未开启通知使用权，请在手机「设置 → 通知使用权」中允许 Khy OS 读取通知后重试',
    };
  }
  if (phoneState.enabled === false) {
    return {
      status: 'disabled',
      notice: '通知镜像已关闭（enabled=false）：在手机端打开「通知镜像」开关后新通知才会镜像到电脑',
    };
  }
  if (phoneState.replaying === true) {
    return {
      status: 'replaying',
      notice: '手机端正在补发离线通知：首条立即发送，补齐延迟可能>1s，请稍候',
    };
  }
  if (phoneState.listenerConnected === false) {
    return {
      status: 'listener_disconnected',
      notice: '通知监听未连接：请重新打开手机端应用，或检查系统「通知使用权」是否仍授予 Khy OS',
    };
  }
  if (count === 0) {
    return {
      status: 'empty',
      notice: '已授权且通知镜像开启，当前没有通知',
    };
  }
  return {
    status: 'ok',
    notice: `已镜像 ${count} 条通知（未读 ${unread} 条）`,
  };
}

function createDeviceNotificationMirrorService(options = {}) {
  const featureEnabled = options.enabled !== false;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const maxItems = Number(options.maxItems) > 0 ? Math.floor(Number(options.maxItems)) : MAX_ITEMS;
  const maxText = Number(options.maxText) > 0 ? Math.floor(Number(options.maxText)) : MAX_TEXT;
  const maxBatch = Number(options.maxBatch) > 0 ? Math.floor(Number(options.maxBatch)) : MAX_BATCH;
  const note = typeof options.note === 'function' ? options.note : () => {};
  // (deviceId, frame) => boolean；由 deviceLinkWss 注入真实 WS 发送。
  const sendControl = typeof options.sendControl === 'function' ? options.sendControl : null;

  const list = []; // insertion order: 越靠后越新
  const index = new Map(); // `${deviceId}|${id}` → item
  const pendingControls = new Map(); // msg_id → { at, deviceId, keys, action }
  const phoneState = {
    reported: false,
    enabled: false,
    authorized: null,
    listenerConnected: null,
    whitelistCount: null,
    blockSensitive: null,
    blockedCount: null,
    seq: null,
    replaying: false,
    lastStateAt: 0,
  };
  const stats = {
    frames: 0,
    received: 0,
    added: 0,
    duplicates: 0,
    skipped: 0,
    truncated: 0,
    evicted: 0,
    invalidFrames: 0,
    read: 0,
    dismissed: 0,
    acks: 0,
    controls: 0,
    controlSendFailures: 0,
    controlAcks: 0,
    controlAckFailures: 0,
    controlsReceived: 0,
    stateUpdates: 0,
  };
  let itemSeq = 0;
  let msgSeq = 0;
  let lastFrameAt = 0;
  let lastAckAt = 0;
  let lastControlAt = 0;
  let lastControlAckAt = 0;
  let lastControlAck = null;
  let lastControl = null;
  let lastChangeAt = 0;
  let closed = false;

  function _safeNote(kind, detail) {
    try { note(kind, detail || {}); } catch { /* logging must not break mirror */ }
  }

  function itemKey(deviceId, id) {
    return `${String(deviceId || '')}|${String(id || '')}`;
  }

  function unreadCount() {
    let n = 0;
    for (const item of list) if (item.status === 'unread') n += 1;
    return n;
  }

  function _pruneControls(nowMs) {
    for (const [id, rec] of pendingControls) {
      if (nowMs - rec.at > CONTROL_TTL_MS) pendingControls.delete(id);
    }
    while (pendingControls.size > CONTROL_CAPACITY) {
      const oldest = pendingControls.keys().next().value;
      if (oldest === undefined) break;
      pendingControls.delete(oldest);
    }
  }

  function _extractState(msg) {
    const stateObj = msg && typeof msg.state === 'object' && !Array.isArray(msg.state) ? msg.state : null;
    const sources = stateObj ? [stateObj, msg] : [msg];
    const pick = (...keys) => {
      for (const src of sources) {
        if (!src || typeof src !== 'object') continue;
        for (const k of keys) {
          if (_hasSelfProp(src, k) && src[k] !== undefined && src[k] !== null) return src[k];
        }
      }
      return undefined;
    };
    const patch = {};
    const enabled = _asBool(pick('enabled'));
    if (enabled !== null) patch.enabled = enabled;
    const authorized = _asBool(pick('authorized'));
    if (authorized !== null) patch.authorized = authorized;
    const listener = _asBool(pick('listener_connected', 'listenerConnected'));
    if (listener !== null) patch.listenerConnected = listener;
    const whitelist = _asNumber(pick('whitelist_count', 'whitelistCount'));
    if (whitelist !== null) patch.whitelistCount = Math.max(0, Math.floor(whitelist));
    const blockSensitive = _asBool(pick('block_sensitive', 'blockSensitive'));
    if (blockSensitive !== null) patch.blockSensitive = blockSensitive;
    const blocked = _asNumber(pick('blocked_count', 'blockedCount'));
    if (blocked !== null) patch.blockedCount = Math.max(0, Math.floor(blocked));
    const seq = _asNumber(pick('seq', 'frame_seq', 'batch_seq'));
    if (seq !== null) patch.seq = Math.floor(seq);
    const replaying = _asBool(pick('replaying', 'resend', 'catchup', 'catching_up', 'catchingUp'));
    if (replaying !== null) patch.replaying = replaying;
    const hasPatch = Object.keys(patch).length > 0;
    return { patch, hasPatch, hasStateObject: Boolean(stateObj) };
  }

  function updateState(raw, meta = {}) {
    if (closed) return _summaryStateOnly();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return _summaryStateOnly();
    const nowMs = _nowMs(now);
    const extracted = _extractState(raw);
    const patch = extracted.patch;
    let changed = false;
    for (const key of ['enabled', 'authorized', 'listenerConnected', 'whitelistCount', 'blockSensitive', 'blockedCount', 'seq', 'replaying']) {
      if (_hasSelfProp(patch, key)) {
        if (phoneState[key] !== patch[key]) changed = true;
        phoneState[key] = patch[key];
      }
    }
    // replaying 是瞬态：新一轮 state 没再声明补发即视为补发结束，否则补发文案会一直挂着。
    if (extracted.hasPatch || extracted.hasStateObject) {
      if (!_hasSelfProp(patch, 'replaying') && phoneState.replaying === true) {
        phoneState.replaying = false;
        changed = true;
      }
    }
    if (extracted.hasPatch || extracted.hasStateObject) {
      phoneState.reported = true;
      phoneState.lastStateAt = nowMs;
      lastFrameAt = nowMs;
      stats.stateUpdates += 1;
      if (changed) lastChangeAt = nowMs;
      _safeNote('notification-state', {
        deviceId: meta.deviceId || _deviceIdOf(meta.context),
        status: _deriveStatus(featureEnabled, phoneState, list.length, unreadCount()).status,
        enabled: phoneState.enabled === true,
        authorized: phoneState.authorized === false ? false : (phoneState.authorized === true ? true : null),
        listenerConnected: phoneState.listenerConnected,
      });
    }
    return _summaryStateOnly();
  }

  function collectIds(m) {
    const ids = new Set();
    if (!m || typeof m !== 'object') return ids;
    const add = (v) => {
      if (typeof v === 'string' && v.trim()) ids.add(v.trim());
      else if (typeof v === 'number' && Number.isFinite(v)) ids.add(String(v));
    };
    add(m.id);
    add(m.notificationId);
    add(m.notification_id);
    for (const field of ['ids', 'notificationIds', 'notification_ids']) {
      if (Array.isArray(m[field])) for (const v of m[field]) add(v);
    }
    for (const field of ['keys', 'notificationKeys', 'notification_keys']) {
      if (Array.isArray(m[field])) for (const v of m[field]) add(v);
    }
    return ids;
  }

  function _applyAction(action, m, nowMs) {
    const ids = collectIds(m);
    const all = Boolean(m && m.all === true);
    const targets = [];
    let updated = 0;
    for (const item of list) {
      if (!all && !ids.has(item.id) && !ids.has(item.key)) continue;
      if (action === 'dismiss') {
        if (item.status !== 'dismissed') {
          item.status = 'dismissed';
          item.updatedAt = nowMs;
          updated += 1;
        }
        targets.push(item);
      } else if (item.status === 'unread') {
        item.status = 'read';
        item.updatedAt = nowMs;
        updated += 1;
      }
    }
    if (updated > 0) {
      lastChangeAt = nowMs;
      if (action === 'dismiss') stats.dismissed += updated;
      else stats.read += updated;
    }
    return { updated, targets };
  }

  function _sendDismissControls(targets, nowMs) {
    const controls = [];
    if (!sendControl || !Array.isArray(targets) || targets.length === 0) return controls;
    const byDevice = new Map();
    for (const item of targets) {
      const deviceId = String(item.deviceId || '');
      if (!deviceId) continue; // 本机生成的通知没有手机侧对应物，不向手机发 cancel
      if (!byDevice.has(deviceId)) byDevice.set(deviceId, { keys: [], ids: [] });
      const bucket = byDevice.get(deviceId);
      const key = String(item.key || item.id || '').trim();
      if (key && !bucket.keys.includes(key)) bucket.keys.push(key);
      if (item.id && !bucket.ids.includes(item.id)) bucket.ids.push(item.id);
    }
    if (byDevice.size === 0) return controls;
    _pruneControls(nowMs);
    for (const [deviceId, bucket] of byDevice) {
      if (bucket.keys.length === 0) continue;
      msgSeq += 1;
      const msgId = `notif-ctrl-${nowMs.toString(36)}-${msgSeq}-${crypto.randomBytes(3).toString('hex')}`;
      const frame = {
        type: FRAME_TYPES.NOTIFICATION_DISMISS,
        protocol: DEVICE_LINK_PROTOCOL_VERSION,
        msg_id: msgId,
        direction: DIRECTIONS.PC_TO_PHONE,
        source: 'pc',
        action: 'cancel',
        control: 'cancel',
        keys: bucket.keys,
        ids: bucket.ids,
        ts: nowMs,
        timestamp: nowMs,
      };
      pendingControls.set(msgId, {
        at: nowMs,
        deviceId,
        keys: bucket.keys.length,
        ids: bucket.ids.length,
        action: 'cancel',
      });
      let sent = false;
      try { sent = sendControl(deviceId, frame) !== false; } catch { sent = false; }
      if (sent) {
        stats.controls += 1;
        lastControlAt = nowMs;
        lastControl = { msgId, deviceId, keys: bucket.keys.length, at: nowMs, sent: true };
      } else {
        stats.controlSendFailures += 1;
        pendingControls.delete(msgId);
        lastControl = { msgId, deviceId, keys: bucket.keys.length, at: nowMs, sent: false };
        _safeNote('notification-control-send-failed', { deviceId, keys: bucket.keys.length });
      }
      controls.push({
        msgId,
        deviceId,
        keys: bucket.keys.length,
        sent,
      });
    }
    return controls;
  }

  function readNotifications(m) {
    const nowMs = _nowMs(now);
    const { updated } = _applyAction('read', m, nowMs);
    return { updated, count: list.length, unread: unreadCount() };
  }

  function dismissNotifications(m) {
    const nowMs = _nowMs(now);
    const { updated, targets } = _applyAction('dismiss', m, nowMs);
    const controls = m && m.noControl === true ? [] : _sendDismissControls(targets, nowMs);
    return {
      updated,
      count: list.length,
      unread: unreadCount(),
      control: controls.length > 0 ? controls[0] : null,
      controls,
    };
  }

  function updateNotifications(action, m) {
    return action === 'dismiss'
      ? dismissNotifications(m).updated
      : readNotifications(m).updated;
  }

  function _normalizeItem(raw, deviceId, source, nowMs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const titleRaw = _pickString(raw.title, raw.notificationTitle, raw.notification_title, raw.name);
    const bodyRaw = _pickString(
      raw.body, raw.text, raw.content, raw.message, raw.bigText, raw.big_text, raw.summary,
    );
    const packageName = _pickString(raw.packageName, raw.package_name, raw.pkg).slice(0, 256);
    const appName = _pickString(raw.appName, raw.app_name, raw.app).slice(0, 256);
    const effectiveDeviceId = deviceId || _pickString(raw.deviceId, raw.device_id);
    const effectiveSource = source || _pickString(raw.source, raw.origin);
    let id = _pickString(
      raw.id, raw.notification_id, raw.notificationId, raw.key, raw.notification_key, raw.notificationKey,
    ).trim();
    if (id.length > 256) id = id.slice(0, 256);
    // 连 id 都没有的条目才需要合成；只有 id 而正文全空的（进度/静默通知）仍是合法条目。
    if (!id && !titleRaw && !bodyRaw) return null;
    const tsNum = _asNumber(raw.timestamp !== undefined ? raw.timestamp : raw.postedAt !== undefined ? raw.postedAt : raw.posted_at !== undefined ? raw.posted_at : raw.ts !== undefined ? raw.ts : raw.time);
    const timestamp = tsNum !== null && tsNum > 0 ? Math.floor(tsNum) : nowMs;
    if (!id) {
      id = `n-${crypto.createHash('sha256')
        .update(`${effectiveDeviceId}|${packageName}|${titleRaw}|${bodyRaw}|${timestamp}`, 'utf8')
        .digest('hex')
        .slice(0, 32)}`;
    }
    const rawKey = _pickString(
      raw.key, raw.notification_key, raw.notificationKey, raw.tagKey, raw.tag_key,
      raw.notification_id, raw.notificationId, raw.id,
    ).trim();
    const key = (rawKey || id).slice(0, 256);
    const title = _truncate(titleRaw, maxText);
    const body = _truncate(bodyRaw, maxText);
    const statusRaw = _pickString(raw.status).trim().toLowerCase();
    const status = statusRaw === 'read' || statusRaw === 'dismissed' ? statusRaw : 'unread';
    return {
      id,
      key,
      deviceId: effectiveDeviceId || '',
      source: effectiveSource || 'phone',
      packageName,
      appName,
      title: title.text,
      body: body.text,
      timestamp,
      status,
      truncated: title.truncated || body.truncated,
      receivedAt: nowMs,
      updatedAt: nowMs,
    };
  }

  function _addOne(raw, deviceId, source, nowMs, counters) {
    const item = _normalizeItem(raw, deviceId, source, nowMs);
    if (!item) {
      counters.skipped += 1;
      stats.skipped += 1;
      return;
    }
    if (item.truncated) {
      counters.truncated += 1;
      stats.truncated += 1;
    }
    const key = itemKey(item.deviceId, item.id);
    const existing = index.get(key);
    if (existing) {
      counters.duplicates += 1;
      stats.duplicates += 1;
      // 同 id 重发（重连补发/系统更新同一 key）只刷新内容与时间，不让已读/已清除
      // 的状态被补发队列重新点亮。
      if (item.title || existing.title === '') existing.title = item.title;
      if (item.body || existing.body === '') existing.body = item.body;
      if (item.packageName) existing.packageName = item.packageName;
      if (item.appName) existing.appName = item.appName;
      if (item.key) existing.key = item.key;
      if (item.timestamp > 0) existing.timestamp = item.timestamp;
      existing.truncated = existing.truncated || item.truncated;
      if (existing.status === 'unread' && item.status !== 'unread') existing.status = item.status;
      existing.updatedAt = nowMs;
      lastChangeAt = nowMs;
      return;
    }
    itemSeq += 1;
    item.seq = itemSeq;
    list.push(item);
    index.set(key, item);
    counters.added += 1;
    stats.added += 1;
    lastChangeAt = nowMs;
    while (list.length > maxItems) {
      const evicted = list.shift();
      if (evicted) {
        index.delete(itemKey(evicted.deviceId, evicted.id));
        counters.evicted += 1;
        stats.evicted += 1;
      }
    }
  }

  function _ingestMany(rawItems, deviceId, source, nowMs) {
    const counters = { added: 0, duplicates: 0, skipped: 0, truncated: 0, evicted: 0 };
    const items = Array.isArray(rawItems) ? rawItems : [];
    stats.received += items.length;
    for (const raw of items) _addOne(raw, deviceId, source, nowMs, counters);
    return counters;
  }

  /** 本机生成的系统通知（传输完成等）：不经过手机批次上限。 */
  function addNotifications(items, meta = {}) {
    if (closed) return 0;
    const rawItems = Array.isArray(items) ? items : (items && typeof items === 'object' ? [items] : []);
    if (rawItems.length === 0) return 0;
    const nowMs = _nowMs(now);
    const deviceId = meta && meta.deviceId ? String(meta.deviceId) : '';
    const source = meta && meta.source ? String(meta.source) : 'local';
    const counters = _ingestMany(rawItems, deviceId, source, nowMs);
    _safeNote('notification-local-add', {
      deviceId: deviceId || null,
      added: counters.added,
      duplicates: counters.duplicates,
      skipped: counters.skipped,
      count: list.length,
    });
    return counters.added;
  }

  function _stateWireView() {
    return {
      enabled: phoneState.enabled === true,
      authorized: phoneState.authorized === true ? true : phoneState.authorized === false ? false : null,
      listener_connected: phoneState.listenerConnected,
      listenerConnected: phoneState.listenerConnected,
      whitelist_count: phoneState.whitelistCount,
      whitelistCount: phoneState.whitelistCount,
      block_sensitive: phoneState.blockSensitive,
      blockSensitive: phoneState.blockSensitive,
      blocked_count: phoneState.blockedCount,
      blockedCount: phoneState.blockedCount,
      seq: phoneState.seq,
      replaying: phoneState.replaying === true,
      reported: phoneState.reported === true,
    };
  }

  function _ackFrame(msg, result) {
    const nowMs = _nowMs(now);
    msgSeq += 1;
    const frame = {
      type: FRAME_TYPES.NOTIFICATION_LIST,
      protocol: DEVICE_LINK_PROTOCOL_VERSION,
      msg_id: `notif-ack-${nowMs.toString(36)}-${msgSeq}`,
      direction: DIRECTIONS.PC_TO_PHONE,
      source: 'pc',
      ack: true,
      accepted: result.ok !== false,
      added: Number(result.added) || 0,
      duplicates: Number(result.duplicates) || 0,
      skipped: Number(result.skipped) || 0,
      count: list.length,
      unread: unreadCount(),
      timestamp: nowMs,
    };
    const msgId = msg && msg.msg_id !== undefined && msg.msg_id !== null ? String(msg.msg_id) : '';
    if (msgId) {
      frame.reply_to = msgId;
      frame.ack_for = msgId;
    }
    const seqRaw = msg
      ? (msg.seq !== undefined ? msg.seq : (msg.frame_seq !== undefined ? msg.frame_seq : msg.batch_seq))
      : undefined;
    if (seqRaw !== undefined && seqRaw !== null) {
      frame.seq = seqRaw;
      frame.ack_seq = seqRaw;
    }
    return frame;
  }

  function _rejectBatch(context, msg, code, message, reason, nowMs, details) {
    stats.invalidFrames += 1;
    _safeNote('notification-batch-reject', {
      deviceId: _deviceIdOf(context),
      code,
      reason: reason || 'invalid',
    });
    try {
      _send(context, featureRouter.errorFrame(msg, code, message, details || { reason: reason || 'invalid' }));
    } catch { /* socket gone */ }
    lastFrameAt = nowMs;
    return { ok: false, code, reason: reason || 'invalid' };
  }

  function _handleList(context, msg) {
    const nowMs = _nowMs(now);
    stats.frames += 1;
    lastFrameAt = nowMs;
    if (!featureEnabled) {
      return _rejectBatch(
        context, msg, ERROR_CODES.FEATURE_UNSUPPORTED,
        '电脑端未启用通知镜像（KHY_DEVICE_LINK_NOTIFICATIONS=0）：请在电脑端开启该功能并重启服务后重试',
        'feature_disabled', nowMs,
      );
    }
    const deviceId = _deviceIdOf(context);
    // 状态先落，再入队；这样同一帧携带的 items 与 state 立即同屏一致。
    updateState(msg, { deviceId });

    const rawItems = msg.items !== undefined
      ? msg.items
      : (msg.notifications !== undefined ? msg.notifications : msg.entries);
    if (rawItems !== undefined && !Array.isArray(rawItems)) {
      return _rejectBatch(
        context, msg, ERROR_CODES.VALIDATION_ERROR,
        '通知批次 items 必须是数组：请在手机端按批重新发送通知列表',
        'items_not_array', nowMs,
      );
    }
    const items = rawItems === undefined ? [] : rawItems;
    if (items.length > maxBatch) {
      return _rejectBatch(
        context, msg, ERROR_CODES.VALIDATION_ERROR,
        `通知批次超过上限（${items.length} 条，上限 ${maxBatch} 条）：请在手机端减小批次后重试`,
        'batch_too_large', nowMs, { count: items.length, max: maxBatch },
      );
    }
    const counters = _ingestMany(items, deviceId, 'phone', nowMs);
    const result = {
      ok: true,
      added: counters.added,
      duplicates: counters.duplicates,
      skipped: counters.skipped,
      truncated: counters.truncated,
      count: list.length,
      unread: unreadCount(),
    };
    _send(context, _ackFrame(msg, result));
    stats.acks += 1;
    lastAckAt = nowMs;
    _safeNote('notification-batch', {
      deviceId,
      added: result.added,
      duplicates: result.duplicates,
      skipped: result.skipped,
      count: result.count,
    });
    return result;
  }

  function _handleControlAck(context, msg) {
    if (!msg || typeof msg !== 'object') return false;
    const nowMs = _nowMs(now);
    const replyTo = _pickString(
      msg.reply_to, msg.replyTo, msg.ack_for, msg.control_ack_for, msg.controlAckFor,
    ).trim();
    const pending = replyTo ? pendingControls.get(replyTo) || null : null;
    if (pending) pendingControls.delete(replyTo);
    const resultObj = msg.result && typeof msg.result === 'object' ? msg.result : null;
    const ok = msg.ok !== false
      && msg.success !== false
      && msg.applied !== false
      && !(typeof msg.error === 'string' && msg.error.length > 0)
      && !(resultObj && resultObj.ok === false);
    stats.controlAcks += 1;
    if (!ok) stats.controlAckFailures += 1;
    lastControlAckAt = nowMs;
    lastControlAck = {
      ok,
      matched: Boolean(pending),
      action: pending ? pending.action : _pickString(msg.action).slice(0, 32) || 'cancel',
      keys: pending ? pending.keys : null,
      at: nowMs,
    };
    _safeNote('notification-control-ack', {
      deviceId: pending ? pending.deviceId : _deviceIdOf(context),
      matched: Boolean(pending),
      ok,
      keys: pending ? pending.keys : 0,
    });
    return { ok: true, acked: ok, matched: Boolean(pending) };
  }

  function _handleControlRequest(context, msg) {
    const nowMs = _nowMs(now);
    stats.controlsReceived += 1;
    lastFrameAt = nowMs;
    if (!featureEnabled) {
      return _rejectBatch(
        context, msg, ERROR_CODES.FEATURE_UNSUPPORTED,
        '电脑端未启用通知镜像（KHY_DEVICE_LINK_NOTIFICATIONS=0）：请在电脑端开启该功能并重启服务后重试',
        'feature_disabled', nowMs,
      );
    }
    msgSeq += 1;
    const msgId = `notif-control-ack-${nowMs.toString(36)}-${msgSeq}`;
    const frame = {
      type: FRAME_TYPES.NOTIFICATION_LIST,
      protocol: DEVICE_LINK_PROTOCOL_VERSION,
      msg_id: msgId,
      reply_to: msg && msg.msg_id !== undefined && msg.msg_id !== null ? String(msg.msg_id) : undefined,
      ack_for: msg && msg.msg_id !== undefined && msg.msg_id !== null ? String(msg.msg_id) : '',
      direction: DIRECTIONS.PC_TO_PHONE,
      source: 'pc',
      ack: true,
      control: 'ack',
      action: _pickString(msg && msg.action, msg && msg.command).slice(0, 64) || 'state',
      ok: true,
      accepted: true,
      state: _stateWireView(),
      count: list.length,
      unread: unreadCount(),
      timestamp: nowMs,
    };
    if (frame.reply_to === undefined) delete frame.reply_to;
    _send(context, frame);
    _safeNote('notification-control-received', {
      deviceId: _deviceIdOf(context),
      action: frame.action,
    });
    return { ok: true, control: 'ack', state: _stateWireView() };
  }

  function _looksLikeControlAck(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.ack === true || msg.control === 'ack' || msg.control_ack !== undefined || msg.controlAck !== undefined) {
      return true;
    }
    const replyTo = _pickString(msg.reply_to, msg.replyTo, msg.ack_for, msg.control_ack_for).trim();
    return Boolean(replyTo && pendingControls.has(replyTo));
  }

  function _handlePhoneAction(context, action, msg) {
    const nowMs = _nowMs(now);
    lastFrameAt = nowMs;
    const applied = _applyAction(action, msg, nowMs);
    const result = { updated: applied.updated, count: list.length, unread: unreadCount() };
    const ack = _ackFrame(msg, { ok: true, added: 0, duplicates: 0, skipped: 0 });
    ack.updated = result.updated;
    ack.action = action;
    _send(context, ack);
    stats.acks += 1;
    lastAckAt = nowMs;
    _safeNote('notification-phone-action', {
      deviceId: _deviceIdOf(context),
      action,
      updated: result.updated,
    });
    return { ...result, ok: true, action };
  }

  function handleFrame(context, msg) {
    if (!msg || typeof msg !== 'object') return false;
    const type = String(msg.type || '');
    try {
      if (type === FRAME_TYPES.NOTIFICATION_LIST) {
        // control ack 与批次共用 notification:list 类型：带 ack/control 且没有
        // items 的帧是回执，不是新批次（否则会把 cancel 回执误当空批次再 ack 一次）。
        if (_looksLikeControlAck(msg) && msg.items === undefined && !Array.isArray(msg.notifications)) {
          return _handleControlAck(context, msg);
        }
        return _handleList(context, msg);
      }
      if (type === 'notification:ack' || type === 'notification:control:ack' || type === 'control:ack') {
        return _handleControlAck(context, msg);
      }
      if (type === 'notification:control' || type === 'control') {
        if (_looksLikeControlAck(msg)) return _handleControlAck(context, msg);
        return _handleControlRequest(context, msg);
      }
      if (type === FRAME_TYPES.NOTIFICATION_READ || type === FRAME_TYPES.NOTIFICATION_DISMISS) {
        if (_looksLikeControlAck(msg)) return _handleControlAck(context, msg);
        return _handlePhoneAction(context, type === FRAME_TYPES.NOTIFICATION_DISMISS ? 'dismiss' : 'read', msg);
      }
    } catch (err) {
      stats.invalidFrames += 1;
      _safeNote('notification-internal-error', {
        deviceId: _deviceIdOf(context),
        type: type.slice(0, 64),
        message: String((err && err.message) || err).slice(0, 160),
      });
      if (type.startsWith('notification:')) {
        try {
          _send(context, featureRouter.errorFrame(
            msg, ERROR_CODES.INTERNAL,
            '通知帧处理失败：请检查手机端通知镜像状态后重新发送',
          ));
        } catch { /* socket gone */ }
      }
      return { ok: false, code: ERROR_CODES.INTERNAL };
    }
    return false;
  }

  function getNotifications(query = {}) {
    const q = query && typeof query === 'object' ? query : {};
    const limitRaw = Number(q.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(Math.floor(limitRaw), maxItems)
      : maxItems;
    const onlyUnread = q.unread === true || q.unread === '1' || q.unread === 1;
    const statusFilter = typeof q.status === 'string' && q.status.trim() ? q.status.trim().toLowerCase() : '';
    const newestFirst = list.slice().reverse();
    let filtered = newestFirst;
    if (onlyUnread) filtered = filtered.filter((item) => item.status === 'unread');
    if (statusFilter) filtered = filtered.filter((item) => item.status === statusFilter);
    const notifications = filtered.slice(0, limit).map((item) => ({ ...item }));
    const summary = getSummary();
    summary.notifications = notifications;
    return summary;
  }

  function getSummary() {
    const count = list.length;
    const unread = unreadCount();
    const derived = _deriveStatus(featureEnabled, phoneState, count, unread);
    let readCount = 0;
    let dismissedCount = 0;
    for (const item of list) {
      if (item.status === 'read') readCount += 1;
      else if (item.status === 'dismissed') dismissedCount += 1;
    }
    return {
      featureEnabled,
      enabled: phoneState.enabled === true,
      authorized: phoneState.authorized === true ? true : phoneState.authorized === false ? false : null,
      listenerConnected: phoneState.listenerConnected,
      listener_connected: phoneState.listenerConnected,
      whitelistCount: phoneState.whitelistCount,
      whitelist_count: phoneState.whitelistCount,
      blockSensitive: phoneState.blockSensitive,
      block_sensitive: phoneState.blockSensitive,
      blockedCount: phoneState.blockedCount,
      blocked_count: phoneState.blockedCount,
      seq: phoneState.seq,
      reported: phoneState.reported === true,
      replaying: phoneState.replaying === true,
      replayNote: phoneState.replaying === true ? '手机端正在补发离线通知：延迟可能>1s' : '',
      status: derived.status,
      notice: derived.notice,
      count,
      unread,
      read: readCount,
      dismissed: dismissedCount,
      maxItems,
      maxText,
      maxBatch,
      stats: { ...stats },
      lastFrameAt: lastFrameAt || null,
      lastStateAt: phoneState.lastStateAt || null,
      lastAckAt: lastAckAt || null,
      lastControlAt: lastControlAt || null,
      lastControlAckAt: lastControlAckAt || null,
      control: {
        pending: pendingControls.size,
        last: lastControl ? { ...lastControl } : null,
        lastAck: lastControlAck ? { ...lastControlAck } : null,
      },
      updatedAt: lastChangeAt || null,
    };
  }

  function _summaryStateOnly() {
    const count = list.length;
    const unread = unreadCount();
    const derived = _deriveStatus(featureEnabled, phoneState, count, unread);
    return {
      status: derived.status,
      notice: derived.notice,
      enabled: phoneState.enabled === true,
      authorized: phoneState.authorized === true ? true : phoneState.authorized === false ? false : null,
      listenerConnected: phoneState.listenerConnected,
      replaying: phoneState.replaying === true,
      count,
      unread,
    };
  }

  function close() {
    closed = true;
    pendingControls.clear();
  }

  return {
    handleFrame,
    updateState,
    addNotifications,
    readNotifications,
    dismissNotifications,
    updateNotifications,
    getNotifications,
    getSummary,
    close,
    isFeatureEnabled: () => featureEnabled,
  };
}

/**
 * 把服务挂到 feature router 的 notification:* 帧上。
 * 返回注销函数（只在当前 handler 仍是自己时注销，避免误删他人的注册）。
 */
function registerNotificationHandlers(service, router = featureRouter) {
  const targetRouter = router || featureRouter;
  const handler = (context, msg) => {
    Promise.resolve(service.handleFrame(context, msg)).catch(() => { /* handled inside service */ });
  };
  const types = [
    FRAME_TYPES.NOTIFICATION_LIST,
    FRAME_TYPES.NOTIFICATION_READ,
    FRAME_TYPES.NOTIFICATION_DISMISS,
    'notification:ack',
    'notification:control',
    'notification:control:ack',
  ];
  for (const type of types) targetRouter.registerHandler(type, handler);
  return function unregister() {
    try {
      if (typeof targetRouter.getHandler !== 'function') return;
      for (const type of types) {
        if (targetRouter.getHandler(type) === handler) targetRouter.unregisterHandler(type);
      }
    } catch { /* router may already be reset */ }
  };
}

/** admin 路由用的 handlers 适配层（与 deviceLinkWss 的旧 add/update 接口兼容）。 */
function notificationAdminHandlers(service) {
  return {
    getNotifications: (query) => service.getNotifications(query),
    readNotifications: (m) => service.readNotifications(m),
    dismissNotifications: (m) => service.dismissNotifications(m),
    addNotifications: (items) => service.addNotifications(items),
    updateNotifications: (action, m) => service.updateNotifications(action, m),
  };
}

module.exports = {
  MAX_ITEMS,
  MAX_TEXT,
  MAX_BATCH,
  CONTROL_TTL_MS,
  createDeviceNotificationMirrorService,
  registerNotificationHandlers,
  notificationAdminHandlers,
};
