'use strict';

/**
 * Real-device acceptance harness for paired-PC certificate renewal.
 * Secrets stay in memory or in the OS temp credential store; evidence is sanitized.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '../../..');
const phoneDir = path.join(repoRoot, 'core/runtime/node/backend/src/services/domain/network/phone');
const { createPhoneBridgeCredential, certSerial } = require(path.join(phoneDir, 'phoneBridgeCredential'));
const { extractPairCode } = require(path.join(phoneDir, 'phonePairCodeReader'));
const { redactSecrets } = require(path.join(phoneDir, 'phoneBridgePolicy'));

const ADB = process.env.KHY_PHONE_BRIDGE_ADB
  || (process.env.ANDROID_HOME ? path.join(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe') : 'adb');
const SERIAL = process.env.KHY_PHONE_BRIDGE_SERIAL || '192.168.2.56:33865';
const DEFAULT_PORT = 8896;
const BASE_URL = process.env.KHY_PHONE_BRIDGE_BASE_URL || `http://127.0.0.1:${DEFAULT_PORT}`;
const PACKAGE = 'com.khyos.khy_os_client';
const STORE = process.env.KHY_PHONE_CREDENTIAL_STORE || path.join(os.tmpdir(), 'khy-pc-cert-acceptance', 'credential.json');
const EVIDENCE = process.env.KHY_CERT_RENEW_EVIDENCE || path.join(repoRoot, 'core/works/evidence/pc-cert-renew-20261201');

function adb(args, allowFailure = false) {
  try {
    return { ok: true, stdout: execFileSync(ADB, ['-s', SERIAL, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }) };
  } catch (error) {
    if (allowFailure) {
      return { ok: false, stdout: String(error.stdout || ''), stderr: String(error.stderr || error.message || '') };
    }
    throw new Error(redactSecrets(String(error.stderr || error.message || 'adb failed')));
  }
}

function request(opts) {
  return new Promise((resolve, reject) => {
    const url = new URL(opts.url);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: opts.method || 'POST',
      headers: opts.headers || {},
    }, (res) => {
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

function sanitizeCert(cert) {
  if (!cert || typeof cert !== 'object') return null;
  let fingerprint = '';
  try {
    fingerprint = crypto.createHash('sha256').update(Buffer.from(cert.pc_key || '', 'base64')).digest('hex');
  } catch { /* ignore */ }
  return {
    ok: cert.ok,
    v: cert.v,
    device_id: cert.device_id,
    cert_serial: cert.cert_serial || certSerial(cert),
    not_before: cert.not_before || cert.issued_at,
    not_after: cert.not_after || cert.expires_at,
    pc_key_fingerprint: fingerprint,
    sig_present: Boolean(cert.sig),
    replayed: cert.replayed,
  };
}

function sanitizeDescribe(desc) {
  if (!desc) return desc;
  return {
    paired: desc.paired,
    usable: desc.usable,
    deviceId: desc.deviceId,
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

function saveEvidence(scenario, name, value) {
  const dir = path.join(EVIDENCE, scenario);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...value }, null, 2));
  return file;
}

function ensureForward() {
  adb(['forward', 'tcp:8896', 'tcp:8896']);
}

function readPairCode() {
  const dump = adb(['shell', 'dumpsys', 'notification', '--noredact']).stdout;
  const parsed = extractPairCode(dump, PACKAGE);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.code;
}

function makeCredential() {
  fs.mkdirSync(path.dirname(STORE), { recursive: true });
  return createPhoneBridgeCredential({
    storePath: STORE,
    request,
    baseUrl: BASE_URL,
    env: { KHY_PHONE_CREDENTIAL_STORE: STORE },
    promptCode: readPairCode,
    now: () => Date.now(),
  });
}

async function signedPost(credential, pathname, payload) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const signed = credential.signedHeaders({ method: 'POST', path: pathname, body });
  if (!signed.ok) throw new Error(signed.error);
  return request({ method: 'POST', url: `${BASE_URL}${pathname}`, headers: signed.headers, body, timeoutMs: 10000 });
}

function directSignedPost(cert, privateKeyPem, pathname, payload, badSig = false) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const ts = Date.now();
  const canonical = `POST|${pathname}|${ts}|${crypto.createHash('sha256').update(body, 'utf8').digest('hex')}`;
  const sig = badSig ? Buffer.from('bad-signature').toString('base64') : crypto
    .sign('sha256', Buffer.from(canonical, 'utf8'), { key: crypto.createPrivateKey(privateKeyPem), dsaEncoding: 'der' })
    .toString('base64');
  return request({
    method: 'POST',
    url: `${BASE_URL}${pathname}`,
    headers: {
      Authorization: `Bearer ${Buffer.from(JSON.stringify(cert), 'utf8').toString('base64')}`,
      'X-Khy-Ts': String(ts),
      'X-Khy-Sig': sig,
      'Content-Type': 'application/json',
    },
    body,
    timeoutMs: 10000,
  });
}

async function scenarioPair() {
  ensureForward();
  const credential = makeCredential();
  const paired = await credential.ensure({ force: true });
  if (!paired.ok) throw new Error(JSON.stringify(paired));
  const ping = await signedPost(credential, '/ping');
  const cert = credential._read().cert;
  if (!paired.ok || !ping.ok || ping.status !== 200 || cert.v !== 2 || !cert.cert_serial) {
    throw new Error('pairing baseline did not produce a usable v2 certificate and HTTP 200 ping');
  }
  const result = {
    paired: sanitizeDescribe(credential.describe()),
    cert: sanitizeCert(cert),
    ping: { status: ping.status, ok: ping.ok, body: ping.body },
  };
  const file = saveEvidence('01-pair', 'result', result);
  console.log(JSON.stringify({ scenario: '01-pair', ...result, evidence: file }, null, 2));
}

async function scenarioStatus() {
  ensureForward();
  const credential = makeCredential();
  const res = await signedPost(credential, '/status');
  const parsed = JSON.parse(res.body || '{}');
  if (res.status !== 200 || parsed.ok !== true || parsed.identity?.ok !== true) {
    throw new Error('authenticated /status baseline failed');
  }
  const identity = parsed.identity || {};
  const result = {
    status: res.status,
    ok: parsed.ok,
    identity: {
      ok: identity.ok,
      device_id: identity.device_id,
      cert_ttl_ms: identity.cert_ttl_ms,
      last_renew_at: identity.last_renew_at,
      last_renew_pc: identity.last_renew_pc,
      renew_count: identity.renew_count,
      last_renew_error: identity.last_renew_error,
      overlap_until: identity.overlap_until,
      registry_available: identity.registry_available,
    },
  };
  const file = saveEvidence('status', 'result', result);
  console.log(JSON.stringify({ scenario: 'status', ...result, evidence: file }, null, 2));
}

async function deviceIdentity(credential) {
  const res = await signedPost(credential, '/status');
  const parsed = JSON.parse(res.body || '{}');
  return parsed.identity || {};
}

async function scenarioAutoRenew() {
  ensureForward();
  const credential = makeCredential();
  const before = credential.describe();
  const shortened = await credential.renew({ notAfterInMs: 600000 });
  if (!shortened.ok) throw new Error(JSON.stringify(shortened));
  const shortDesc = credential.describe();
  const identityBeforeAuto = await deviceIdentity(credential);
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
  const identityAfterAuto = await deviceIdentity(credential);
  const result = {
    before: sanitizeDescribe(before),
    shortened: sanitizeDescribe(shortDesc),
    after: sanitizeDescribe(after),
    renew_count_before_auto: identityBeforeAuto.renew_count,
    renew_count_after_auto: identityAfterAuto.renew_count,
    renewed: after.serial !== shortDesc.serial,
  };
  const file = saveEvidence('02-auto-renew', 'result', result);
  console.log(JSON.stringify({ scenario: '02-auto-renew', ...result, evidence: file }, null, 2));
  if (!result.renewed) process.exitCode = 2;
}

async function scenarioBadSig() {
  ensureForward();
  const credential = makeCredential();
  const entry = credential._read();
  const before = (await signedPost(credential, '/status')).body;
  const beforeIdentity = JSON.parse(before).identity || {};
  const res = await directSignedPost(entry.cert, entry.privateKeyPem, '/pair/renew', {
    pc_key: entry.pcKey,
    cert_serial: certSerial(entry.cert),
  }, true);
  const afterIdentity = JSON.parse((await signedPost(credential, '/status')).body).identity || {};
  const result = {
    http_status: res.status,
    response_code: JSON.parse(res.body || '{}').code,
    renew_count_before: beforeIdentity.renew_count,
    renew_count_after: afterIdentity.renew_count,
  };
  const file = saveEvidence('03-bad-sig', 'result', result);
  console.log(JSON.stringify({ scenario: '03-bad-sig', ...result, evidence: file }, null, 2));
  if (res.status !== 401 || result.response_code !== 'pop_invalid' || result.renew_count_after !== result.renew_count_before) process.exitCode = 3;
}

async function scenarioRateLimit() {
  ensureForward();
  const credential = makeCredential();
  const attempts = [];
  for (let i = 1; i <= 6; i += 1) {
    const res = await credential.renew({ respectBackoff: false });
    attempts.push({
      attempt: i,
      ok: res.ok,
      renewed: res.renewed,
      code: res.code || (res.renewal && res.renewal.code),
      http_status: res.http_status || (res.renewal && res.renewal.http_status),
      error: res.error || (res.renewal && res.renewal.error),
      retry_after_ms: res.retry_after_ms || (res.renewal && res.renewal.retry_after_ms),
      retry_at: res.retry_at || (res.renewal && res.renewal.retry_at),
      serial: credential.describe().serial,
    });
  }
  const result = { attempts };
  const file = saveEvidence('04-rate-limit', 'result', result);
  console.log(JSON.stringify({ scenario: '04-rate-limit', ...result, evidence: file }, null, 2));
  if (attempts.slice(0, 5).some((attempt) => attempt.renewed !== true)
      || attempts[5].code !== 'renewal_rate_limited'
      || attempts[5].http_status !== 429
      || !attempts[5].retry_after_ms
      || !attempts[5].retry_at) process.exitCode = 4;
}

async function scenarioOverlap() {
  ensureForward();
  const credential = makeCredential();
  const oldEntry = credential._read();
  const oldCert = oldEntry.cert;
  const renewed = await credential.renew();
  if (!renewed.ok) throw new Error(JSON.stringify(renewed));
  const newEntry = credential._read();
  const statuses = await Promise.all(Array.from({ length: 20 }, (_, i) => (
    directSignedPost(i % 2 ? oldCert : newEntry.cert, oldEntry.privateKeyPem, '/ping')
  )));
  const replay = await directSignedPost(oldCert, oldEntry.privateKeyPem, '/pair/renew', {
    pc_key: oldEntry.pcKey,
    cert_serial: certSerial(oldCert),
  });
  const replayBody = JSON.parse(replay.body || '{}');
  const result = {
    old_serial: certSerial(oldCert),
    new_serial: certSerial(newEntry.cert),
    concurrent_statuses: statuses.map((s) => s.status),
    all_ok: statuses.every((s) => s.ok),
    replay: { status: replay.status, replayed: replayBody.replayed, serial: replayBody.cert_serial },
  };
  const file = saveEvidence('05-overlap', 'result', result);
  console.log(JSON.stringify({ scenario: '05-overlap', ...result, evidence: file }, null, 2));
  if (!result.all_ok || !replayBody.replayed || replayBody.cert_serial !== result.new_serial) process.exitCode = 5;
}

async function scenarioLeakScan() {
  const credential = makeCredential();
  const entry = credential._read();
  const cert = entry.cert;
  const privateKeyText = adb(['shell', 'run-as', PACKAGE, 'cat', 'files/amoo_key.pem']).stdout.trim();
  const needles = [
    certSerial(cert),
    cert.sig,
    privateKeyText.slice(0, 48),
  ].filter(Boolean);
  const logcat = adb(['logcat', '-d', '-v', 'brief']).stdout;
  const logHits = needles.filter((needle) => logcat.includes(needle));
  const shellNeedles = needles.map((needle) => `-e ${JSON.stringify(needle)}`).join(' ');
  const sdcard = adb(['shell', `grep -R -l -F ${shellNeedles} /sdcard 2>/dev/null || true`], true).stdout.trim();
  const result = {
    patterns: ['cert_serial', 'cert_sig', 'private_key_prefix'],
    logcat_hits: logHits.length,
    sdcard_hits: sdcard ? sdcard.split(/\r?\n/).filter(Boolean).length : 0,
    sdcard_files: sdcard ? sdcard.split(/\r?\n/).filter(Boolean) : [],
  };
  const file = saveEvidence('06-leak-scan', 'result', result);
  console.log(JSON.stringify({ scenario: '06-leak-scan', ...result, evidence: file }, null, 2));
  if (result.logcat_hits || result.sdcard_hits) process.exitCode = 6;
}

const scenarios = {
  pair: scenarioPair,
  status: scenarioStatus,
  'auto-renew': scenarioAutoRenew,
  'bad-sig': scenarioBadSig,
  'rate-limit': scenarioRateLimit,
  overlap: scenarioOverlap,
  'leak-scan': scenarioLeakScan,
};

const name = process.argv[2];
if (!scenarios[name]) {
  console.error(`usage: node pc-cert-renew-acceptance.cjs <${Object.keys(scenarios).join('|')}>`);
  process.exit(2);
}
scenarios[name]().catch((error) => {
  console.error(redactSecrets(error && error.stack ? error.stack : String(error)));
  process.exit(1);
});
