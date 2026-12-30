/**
 * PC-side Relay host bridge (F-09).
 *
 * Starts the outbound relay client for a configured deployment (`KHY_RELAY_URL` +
 * `KHY_RELAY_ROOM`), enrolls the PC host plus locally paired phones with the relay's
 * admin endpoint, and attaches the relay client to an existing device-link server so
 * devices can reach it from another network when direct WSS is unavailable.
 *
 * Fail-soft: a missing relay config returns null; registration or connection errors
 * are surfaced through callbacks and never prevent the local WSS link from running.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { createRelayClient } = require('./relayClient');

const ADMIN_REGISTER_PATH = '/relay/register';

function envFlag(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function resolveRelayConfig(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const url = String(source.KHY_RELAY_URL || '').trim();
  const room = String(source.KHY_RELAY_ROOM || '').trim();
  if (!url || !room) return null;
  return {
    url,
    room,
    adminToken: String(source.KHY_RELAY_ADMIN_TOKEN || '').trim(),
    allowInsecure: envFlag(source.KHY_RELAY_ALLOW_INSECURE),
    deviceName: String(source.KHY_RELAY_DEVICE_NAME || 'khy-pc-host').trim() || 'khy-pc-host',
    identityFile: String(source.KHY_RELAY_HOST_IDENTITY_FILE || '').trim(),
    certFingerprint: String(source.KHY_RELAY_CERT_FINGERPRINT || '').replace(/:/g, '').trim().toLowerCase(),
  };
}

function defaultIdentityFile() {
  const { getProjectDataDir } = require('../../../utils/dataHome');
  return path.join(getProjectDataDir('bridge', 'relay-host'), 'identity.json');
}

function deriveDeviceIdFromPublicKey(publicKeyB64) {
  const der = Buffer.from(String(publicKeyB64 || ''), 'base64');
  return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
}

function ensureRelayHostIdentity(opts = {}) {
  const file = opts.identityFile ? path.resolve(String(opts.identityFile)) : defaultIdentityFile();
  try {
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved && saved.publicKey && saved.privateKeyPem) {
        const deviceId = deriveDeviceIdFromPublicKey(saved.publicKey);
        if (!saved.deviceId || saved.deviceId === deviceId) {
          return {
            deviceId,
            publicKey: String(saved.publicKey),
            privateKeyPem: String(saved.privateKeyPem),
            file,
            generated: false,
          };
        }
      }
    }
  } catch {
    // Corrupt or unreadable identity is regenerated below; the old device id simply
    // becomes unregistered and has to be re-enrolled.
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyB64 = Buffer.from(der).toString('base64');
  const deviceId = crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({
    version: 1,
    deviceId,
    publicKey: publicKeyB64,
    privateKeyPem,
  }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort on non-POSIX filesystems */ }
  return { deviceId, publicKey: publicKeyB64, privateKeyPem, file, generated: true };
}

function signRelayAuthPayload(identity, payload) {
  const key = crypto.createPrivateKey(identity.privateKeyPem);
  return crypto.sign(null, Buffer.from(String(payload), 'utf8'), key).toString('base64');
}

function relayPairingExtras(env = process.env, opts = {}) {
  const config = resolveRelayConfig(env);
  if (!config) return {};
  const identity = ensureRelayHostIdentity({
    identityFile: config.identityFile || opts.identityFile,
  });
  const extras = {
    relayUrl: config.url,
    relayRoom: config.room,
    relayPeerDeviceId: identity.deviceId,
  };
  if (config.certFingerprint) extras.relayCertFingerprint = config.certFingerprint;
  return extras;
}

function postRelayRegister(config, device) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(config.url);
    } catch {
      resolve({ ok: false, code: 'invalid_relay_url' });
      return;
    }
    if (!config.adminToken) {
      resolve({ ok: false, code: 'admin_token_missing' });
      return;
    }
    const secure = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
    const transport = secure ? https : http;
    const basePath = String(parsed.pathname || '').replace(/\/+$/, '');
    const body = JSON.stringify({
      deviceId: device.deviceId,
      publicKey: device.publicKey,
      room: device.room || config.room,
      platform: device.platform || 'node',
      deviceName: device.deviceName || config.deviceName,
    });
    const req = transport.request({
      protocol: secure ? 'https:' : 'http:',
      hostname: parsed.hostname,
      port: parsed.port || (secure ? 443 : 80),
      path: `${basePath}${ADMIN_REGISTER_PATH}`,
      method: 'POST',
      timeout: 5000,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'x-khy-admin-token': config.adminToken,
      },
      ...(secure && config.allowInsecure
        ? { agent: new https.Agent({ rejectUnauthorized: false }) }
        : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = null; }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: json });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, code: 'timeout' });
    });
    req.on('error', (err) => resolve({ ok: false, code: 'request_error', message: err && err.message }));
    req.end(body);
  });
}

async function registerRelayDevices({ config, identity, registry }) {
  const results = [];
  const seen = new Set();
  const host = {
    deviceId: identity.deviceId,
    publicKey: identity.publicKey,
    room: config.room,
    platform: 'windows',
    deviceName: config.deviceName,
  };
  seen.add(host.deviceId);
  results.push({ role: 'host', deviceId: host.deviceId, ...(await postRelayRegister(config, host)) });
  let rows = [];
  try {
    if (registry && typeof registry.list === 'function') rows = registry.list();
  } catch {
    rows = [];
  }
  for (const row of Array.isArray(rows) ? rows : []) {
    const deviceId = String((row && row.deviceId) || '').trim();
    const publicKey = String((row && row.publicKey) || '').trim();
    if (!deviceId || !publicKey || seen.has(deviceId)) continue;
    seen.add(deviceId);
    const device = {
      deviceId,
      publicKey,
      room: config.room,
      platform: row.platform || 'android',
      deviceName: row.deviceName || '',
    };
    results.push({ role: 'device', deviceId, ...(await postRelayRegister(config, device)) });
  }
  return results;
}

function startRelayHost(opts = {}) {
  const env = opts.env || process.env;
  const config = resolveRelayConfig(env);
  if (!config) return null;
  const note = typeof opts.note === 'function' ? opts.note : () => {};
  let identity;
  try {
    identity = ensureRelayHostIdentity({
      identityFile: opts.identityFile || config.identityFile,
    });
  } catch (err) {
    note('relay-error', { message: `Relay 主机身份初始化失败：${(err && err.message) || err}` });
    return null;
  }

  let client = null;
  let detach = null;
  let registration = null;
  let closed = false;

  const ready = (async () => {
    registration = await registerRelayDevices({
      config,
      identity,
      registry: opts.registry,
    });
    const failed = registration.filter((r) => !r.ok);
    if (failed.length) {
      note('relay-register-failed', {
        count: failed.length,
        codes: failed.map((r) => r.code || r.status || 'unknown').join(','),
      });
    }
    if (closed) return { ok: false, code: 'closed', registration };

    client = createRelayClient({
      url: config.url,
      deviceId: identity.deviceId,
      publicKey: identity.publicKey,
      room: config.room,
      platform: 'windows',
      deviceName: config.deviceName,
      sign: (payload) => signRelayAuthPayload(identity, payload),
      allowInsecure: config.allowInsecure,
      wsOptions: config.allowInsecure ? { rejectUnauthorized: false } : {},
      autoConnect: false,
      onState: (st) => {
        if (st && st.state === 'rejected') {
          note('relay-rejected', { code: st.authCode || st.lastError && st.lastError.code || '' });
        }
      },
      onError: (err) => {
        note('relay-error', { code: (err && err.code) || '', message: (err && err.message) || '' });
      },
    });
    if (typeof opts.handle.attachRelayClient === 'function') {
      detach = opts.handle.attachRelayClient(client);
    }
    client.start();
    try {
      await client.waitReady(Number(opts.readyTimeoutMs) > 0 ? Number(opts.readyTimeoutMs) : 10000);
    } catch (err) {
      note('relay-not-ready', {
        code: (err && err.code) || '',
        message: (err && err.message) || String(err),
      });
    }
    return { ok: client.state === 'ready', state: client.state, registration };
  })();

  return {
    config,
    identity,
    ready,
    get client() { return client; },
    get registration() { return registration; },
    get attached() { return typeof detach === 'function'; },
    getState() {
      return {
        configured: true,
        url: config.url,
        room: config.room,
        deviceId: identity.deviceId,
        attached: typeof detach === 'function',
        client: client ? client.getState() : null,
        registration: registration ? registration.map((r) => ({
          role: r.role,
          deviceId: r.deviceId,
          ok: r.ok === true,
          status: r.status || null,
          code: r.code || null,
        })) : null,
      };
    },
    async stop() {
      if (closed) return;
      closed = true;
      if (detach) {
        try { detach(); } catch { /* noop */ }
        detach = null;
      }
      if (client) {
        try { await client.close(); } catch { /* noop */ }
        client = null;
      }
    },
  };
}

module.exports = {
  resolveRelayConfig,
  ensureRelayHostIdentity,
  signRelayAuthPayload,
  relayPairingExtras,
  registerRelayDevices,
  postRelayRegister,
  startRelayHost,
};
