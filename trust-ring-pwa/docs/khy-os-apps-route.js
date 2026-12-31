'use strict';

// GET /api/apps  -> host app catalog for the Trust Ring
// POST /api/apps -> Trust Ring pushes its device app catalog (bidirectional sync)
// Copy to runtime/node/backend/src/routes/apps.js and mount as shown in docs/khyaihub-connection.md §2.6.

const crypto = require('node:crypto');

const MAX_APPS = 200;
const MAX_DEVICES = 64;
const MAX_BODY_BYTES = 32 * 1024;
const pushedCatalogs = new Map();

function normalizeApp(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 64) : '';
  const packageName = typeof raw.packageName === 'string' ? raw.packageName.trim().slice(0, 128) : '';
  const rawLink = typeof raw.link === 'string' ? raw.link.trim() : '';
  const link = /^https?:\/\//i.test(rawLink) ? rawLink.slice(0, 1024) : '';
  if (!name && !packageName) return null;
  return link ? { name: name || packageName, packageName, link } : { name: name || packageName, packageName };
}

function normalizeApps(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const apps = [];
  for (const raw of input) {
    const app = normalizeApp(raw);
    if (!app) continue;
    const key = (app.packageName || app.name).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    apps.push(app);
    if (apps.length >= MAX_APPS) break;
  }
  return apps;
}

// Host apps: replace with Khy-OS own plugin/tool registry when ready, or set KHY_HOST_APPS in .env.
function listHostApps() {
  const configured = (process.env.KHY_HOST_APPS || '').trim();
  if (!configured) return [];
  try {
    return normalizeApps(JSON.parse(configured));
  } catch {
    return [];
  }
}

function safeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAuthorized(req) {
  const expected = (process.env.KHY_A2A_API_KEY || '').trim();
  if (!expected) return true;
  const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return safeEqual(token, expected);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, limit = MAX_BODY_BYTES) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    let size = 0;
    let failed = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        reject(Object.assign(new Error('payload_too_large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('invalid_json'), { statusCode: 400 }));
      }
    });
    req.on('error', (error) => {
      if (!failed) reject(error);
    });
  });
}

/**
 * Handle /api/apps for Express and native http.createServer.
 * Returns true when the request was handled.
 */
async function handleAppsRequest(req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname !== '/api/apps' && pathname !== '/apps') return false;
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }
  if (!isAuthorized(req)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return true;
  }
  if (req.method === 'GET') {
    sendJson(res, 200, { apps: listHostApps() });
    return true;
  }
  if (req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0, 64) : '';
      if (!deviceId) {
        sendJson(res, 400, { error: 'deviceId required' });
        return true;
      }
      if (!pushedCatalogs.has(deviceId) && pushedCatalogs.size >= MAX_DEVICES) {
        const oldest = [...pushedCatalogs.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
        if (oldest) pushedCatalogs.delete(oldest[0]);
      }
      const apps = normalizeApps(body.apps);
      pushedCatalogs.set(deviceId, {
        deviceId,
        deviceName: typeof body.deviceName === 'string' ? body.deviceName.trim().slice(0, 64) : '',
        apps,
        updatedAt: Date.now(),
      });
      sendJson(res, 200, { ok: true, count: apps.length });
    } catch (error) {
      const status = error && error.statusCode ? error.statusCode : 400;
      sendJson(res, status, { error: error && error.message ? error.message : 'bad_request' });
    }
    return true;
  }
  res.setHeader('Allow', 'GET, POST, OPTIONS');
  sendJson(res, 405, { error: 'method_not_allowed' });
  return true;
}

function getPushedAppCatalogs() {
  return [...pushedCatalogs.values()].map((item) => ({ ...item, apps: [...item.apps] }));
}

module.exports = { handleAppsRequest, getPushedAppCatalogs, listHostApps, normalizeApps };
