'use strict';

/** Real-device acceptance for Amoo-token → PC-certificate exchange. */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '../../..');
const phoneDir = path.join(repoRoot, 'core/runtime/node/backend/src/services/domain/network/phone');
const { createPhoneBridgeCredential, certSerial } = require(path.join(phoneDir, 'phoneBridgeCredential'));
const { redactSecrets } = require(path.join(phoneDir, 'phoneBridgePolicy'));

const ADB = process.env.KHY_PHONE_BRIDGE_ADB
  || (process.env.ANDROID_HOME ? path.join(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe') : 'adb');
const SERIAL = process.env.KHY_PHONE_BRIDGE_SERIAL || '192.168.2.56:33865';
const DEFAULT_PORT = 8896;
const BASE_URL = process.env.KHY_PHONE_BRIDGE_BASE_URL || `http://127.0.0.1:${DEFAULT_PORT}`;
const PACKAGE = 'com.khyos.khy_os_client';
const TOKEN = process.env.KHY_AMOO_API_TOKEN || 'sk-real-token';
const STORE = process.env.KHY_PHONE_CREDENTIAL_STORE || path.join(os.tmpdir(), 'khy-amoo-token-acceptance', 'credential.json');
const EVIDENCE = process.env.KHY_AMOO_TOKEN_EVIDENCE || path.join(repoRoot, 'core/works/evidence/amoo-token-pairing-20261201');

function adb(args, allowFailure = false) {
  try {
    return { ok: true, stdout: execFileSync(ADB, ['-s', SERIAL, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }) };
  } catch (error) {
    if (allowFailure) return { ok: false, stdout: String(error.stdout || ''), stderr: String(error.stderr || error.message || '') };
    throw new Error(redactSecrets(String(error.stderr || error.message || 'adb failed')));
  }
}

function request(opts) {
  return new Promise((resolve, reject) => {
    const url = new URL(opts.url);
    const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method: opts.method || 'POST', headers: opts.headers || {} }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, body }));
    });
    req.on('error', reject);
    if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => req.destroy(new Error('timeout')));
    req.end(opts.body || '');
  });
}

function saveEvidence(scenario, name, value) {
  const dir = path.join(EVIDENCE, scenario);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...value }, null, 2));
  return file;
}

function sanitizeCert(cert) {
  if (!cert) return null;
  return {
    ok: cert.ok,
    v: cert.v,
    device_id: cert.device_id,
    cert_serial: cert.cert_serial || certSerial(cert),
    not_before: cert.not_before || cert.issued_at,
    not_after: cert.not_after || cert.expires_at,
    sig_present: Boolean(cert.sig),
  };
}

function sanitizeDescribe(desc) {
  if (!desc) return desc;
  return {
    paired: desc.paired,
    usable: desc.usable,
    deviceId: desc.deviceId,
    authMode: desc.authMode,
    tokenFingerprint: desc.tokenFingerprint,
    serial: desc.serial,
    issuedAt: desc.issuedAt,
    expiresAt: desc.expiresAt,
    ttlMs: desc.ttlMs,
    expiresInMs: desc.expiresInMs,
    renewalDue: desc.renewalDue,
    lastRenewAt: desc.lastRenewAt,
    lastRenewError: desc.lastRenewError,
    renewCount: desc.renewCount,
  };
}

function makeCredential(token, calls) {
  fs.mkdirSync(path.dirname(STORE), { recursive: true });
  return createPhoneBridgeCredential({
    storePath: STORE,
    baseUrl: BASE_URL,
    env: { KHY_PHONE_CREDENTIAL_STORE: STORE },
    now: () => Date.now(),
    promptCode: () => { throw new Error('token 配对不应读取配对码'); },
    request: (opts) => {
      calls.push(opts.url);
      return request(opts);
    },
  });
}

async function scenarioValid() {
  adb(['forward', 'tcp:8896', 'tcp:8896']);
  adb(['reverse', 'tcp:8899', 'tcp:8899']);
  const calls = [];
  const credential = makeCredential(TOKEN, calls);
  const paired = await credential.ensure({ token: TOKEN });
  if (!paired.ok) throw new Error(JSON.stringify(paired));
  const body = '';
  const signed = credential.signedHeaders({ method: 'POST', path: '/ping', body });
  const ping = await request({ method: 'POST', url: `${BASE_URL}/ping`, headers: signed.headers, body, timeoutMs: 10000 });
  const result = {
    token_source: 'acceptance-fixture',
    paired: sanitizeDescribe(credential.describe()),
    cert: sanitizeCert(credential._read().cert),
    calls,
    ping: { status: ping.status, ok: ping.ok, body: ping.body },
  };
  const file = saveEvidence('01-valid-token', 'result', result);
  console.log(JSON.stringify({ scenario: '01-valid-token', ...result, evidence: file }, null, 2));
  if (ping.status !== 200 || calls.some((url) => url.endsWith('/pair/code'))) process.exitCode = 1;
}

async function scenarioInvalid() {
  adb(['forward', 'tcp:8896', 'tcp:8896']);
  adb(['reverse', 'tcp:8899', 'tcp:8899']);
  const calls = [];
  const credential = makeCredential('sk-wrong', calls);
  const res = await credential.ensure({ token: 'sk-wrong' });
  const result = {
    ok: res.ok,
    code: res.code,
    error: res.error,
    credential_exists: fs.existsSync(STORE),
    calls,
  };
  const file = saveEvidence('02-invalid-token', 'result', result);
  console.log(JSON.stringify({ scenario: '02-invalid-token', ...result, evidence: file }, null, 2));
  if (res.ok || res.code !== 'amoo_token_invalid' || result.credential_exists) process.exitCode = 2;
}

async function scenarioUnavailable() {
  adb(['forward', 'tcp:8896', 'tcp:8896']);
  const calls = [];
  const credential = makeCredential(TOKEN, calls);
  const res = await credential.ensure({ token: TOKEN });
  const result = {
    ok: res.ok,
    code: res.code,
    error: res.error,
    credential_exists: fs.existsSync(STORE),
    calls,
  };
  const file = saveEvidence('03-proxy-unavailable', 'result', result);
  console.log(JSON.stringify({ scenario: '03-proxy-unavailable', ...result, evidence: file }, null, 2));
  if (res.ok || res.code !== 'amoo_token_validation_unavailable' || result.credential_exists) process.exitCode = 3;
}

async function scenarioAutoRenew() {
  adb(['forward', 'tcp:8896', 'tcp:8896']);
  const credential = makeCredential(TOKEN, []);
  const before = credential.describe();
  const shortened = await credential.renew({ notAfterInMs: 600000 });
  if (!shortened.ok) throw new Error(JSON.stringify(shortened));
  const shortDesc = credential.describe();
  process.env.KHY_PHONE_BRIDGE = '1';
  process.env.KHY_PHONE_BRIDGE_ADB = ADB;
  process.env.KHY_PHONE_BRIDGE_SERIAL = SERIAL;
  process.env.KHY_PHONE_CREDENTIAL_STORE = STORE;
  process.env.KHY_PHONE_CERT_RENEW_INTERVAL_MS = '1000';
  const phone = require(path.join(phoneDir, 'index'));
  phone.startPhoneBridgeCredentialRenewal(process.env);
  const client = phone.getPhoneBridgeClient(process.env);
  const deadline = Date.now() + 20000;
  let after = client.credentialInfo();
  while (Date.now() < deadline && after.serial === shortDesc.serial) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    after = client.credentialInfo();
  }
  phone.resetPhoneBridgeForTests();
  const result = {
    before: sanitizeDescribe(before),
    shortened: sanitizeDescribe(shortDesc),
    after: sanitizeDescribe(after),
    renewed: after.serial !== shortDesc.serial,
  };
  const file = saveEvidence('04-auto-renew-regression', 'result', result);
  console.log(JSON.stringify({ scenario: '04-auto-renew-regression', ...result, evidence: file }, null, 2));
  if (!result.renewed) process.exitCode = 4;
}

async function scenarioLeakScan() {
  const credential = makeCredential(TOKEN, []);
  const entry = credential._read();
  const privateKeyText = adb(['shell', 'run-as', PACKAGE, 'cat', 'files/amoo_key.pem']).stdout.trim();
  const needles = [TOKEN, certSerial(entry.cert), entry.cert.sig, privateKeyText.slice(0, 48)].filter(Boolean);
  const logcat = adb(['logcat', '-d', '-v', 'brief']).stdout;
  const logHits = needles.filter((needle) => logcat.includes(needle));
  const shellNeedles = needles.map((needle) => `-e ${JSON.stringify(needle)}`).join(' ');
  const sdcard = adb(['shell', `grep -R -l -F ${shellNeedles} /sdcard 2>/dev/null || true`], true).stdout.trim();
  const result = {
    patterns: ['amoo_token', 'cert_serial', 'cert_sig', 'private_key_prefix'],
    logcat_hits: logHits.length,
    sdcard_hits: sdcard ? sdcard.split(/\r?\n/).filter(Boolean).length : 0,
    sdcard_files: sdcard ? sdcard.split(/\r?\n/).filter(Boolean) : [],
  };
  const file = saveEvidence('05-leak-scan', 'result', result);
  console.log(JSON.stringify({ scenario: '05-leak-scan', ...result, evidence: file }, null, 2));
  if (result.logcat_hits || result.sdcard_hits) process.exitCode = 5;
}

const scenarios = {
  valid: scenarioValid,
  invalid: scenarioInvalid,
  unavailable: scenarioUnavailable,
  'auto-renew': scenarioAutoRenew,
  'leak-scan': scenarioLeakScan,
};
const name = process.argv[2];
if (!scenarios[name]) {
  console.error(`usage: node amoo-token-pairing.cjs <${Object.keys(scenarios).join('|')}>`);
  process.exit(2);
}
scenarios[name]().catch((error) => {
  console.error(redactSecrets(error && error.stack ? error.stack : String(error)));
  process.exit(1);
});
