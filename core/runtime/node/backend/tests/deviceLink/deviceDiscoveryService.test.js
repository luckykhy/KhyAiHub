'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');

const defaults = require('../../src/constants/serviceDefaults');
const { DISCOVERY_ANNOUNCEMENT_FIELDS } = require('@khy/core/contracts');
const discovery = require('../../src/services/crossPlatform/ws/deviceDiscoveryService');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await sleep(20);
  }
  return null;
}

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', reject);
    sock.bind(0, '127.0.0.1', () => {
      const { port } = sock.address();
      sock.close(() => resolve(port));
    });
  });
}

function startListener() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const messages = [];
    sock.on('message', (buf, rinfo) => {
      const text = buf.toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch { /* keep raw */ }
      messages.push({ text, json, rinfo });
    });
    sock.once('error', reject);
    sock.bind(0, '127.0.0.1', () => {
      resolve({
        sock,
        messages,
        port: sock.address().port,
        sendRaw(payload, port, address = '127.0.0.1') {
          const buf = Buffer.isBuffer(payload)
            ? payload
            : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
          sock.send(buf, 0, buf.length, port, address);
        },
        close() {
          return new Promise((resolveClose) => {
            try { sock.close(() => resolveClose()); } catch { resolveClose(); }
          });
        },
      });
    });
  });
}

test('发现常量：8794 / 1s / 6000ms / protocol 1 固定，env 不能覆盖', () => {
  assert.equal(defaults.DISCOVERY_PORT, 8794);
  assert.equal(defaults.DISCOVERY_INTERVAL_MS, 1000);
  assert.equal(defaults.DISCOVERY_TTL_MS, 6000);
  assert.equal(defaults.DISCOVERY_PROTOCOL, 1);
  const cfg = discovery.resolveDiscoveryConfig({ KHY_DISCOVERY_PORT: '9999', KHY_DEVICE_LINK_DISCOVERY_PORT: '9998' });
  assert.deepEqual({ ...cfg }, { port: 8794, intervalMs: 1000, ttlMs: 6000, protocol: 1 });
});

test('接口过滤：只选私网 IPv4，跳过虚拟网卡/回环/公网/IPv6；广播地址按掩码计算', () => {
  const selected = discovery.selectDiscoveryInterfaces({
    '以太网': [{ family: 'IPv4', address: '192.168.50.10', netmask: '255.255.255.0', internal: false }],
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.22.0.1', netmask: '255.255.240.0', internal: false }],
    docker0: [{ family: 'IPv4', address: '172.17.0.1', netmask: '255.255.0.0', internal: false }],
    'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
    'Loopback Pseudo-Interface 2': [{ family: 'IPv4', address: '127.0.0.2', netmask: '255.0.0.0', internal: false }],
    '边缘接口': [{ family: 'IPv4', address: '8.8.8.8', netmask: '255.255.255.0', internal: false }],
    'IPv6': [{ family: 'IPv6', address: 'fe80::1', internal: false }],
  });
  assert.equal(selected.length, 1, JSON.stringify(selected));
  assert.equal(selected[0].name, '以太网');
  assert.equal(selected[0].address, '192.168.50.10');
  assert.equal(selected[0].broadcast, '192.168.50.255');
  assert.equal(discovery.broadcastAddressFor('172.16.5.7', '255.255.0.0'), '172.16.255.255');
  assert.equal(discovery.broadcastAddressFor('10.1.2.3', '255.255.255.240'), '10.1.2.15');
  assert.equal(discovery.isPrivateLanIPv4('192.168.1.2'), true);
  assert.equal(discovery.isPrivateLanIPv4('8.8.8.8'), false);
});

test('公告字段与契约白名单一致：含地址/端点/指纹/公钥/协议/TTL，绝无 token/ticket', () => {
  const packet = discovery.buildAnnouncement({
    ip: '192.168.50.10',
    apiPort: 3000,
    wssPort: 8792,
    fingerprint: 'AA:BB:' + 'c'.repeat(60),
    publicKeyB64: 'PUBKEY-B64',
    hostName: 'TEST-PC',
    ttlMs: defaults.DISCOVERY_TTL_MS,
    now: 1766500000000,
  });
  assert.deepEqual(Object.keys(packet).sort(), [...DISCOVERY_ANNOUNCEMENT_FIELDS].sort());
  assert.equal(packet.type, 'khy:discovery');
  assert.equal(packet.protocol, 1);
  assert.equal(packet.deviceLinkProtocol, 2);
  assert.equal(packet.apiBaseUrl, 'http://192.168.50.10:3000');
  assert.equal(packet.wssEndpoint, 'wss://192.168.50.10:8792');
  assert.equal(packet.deviceLinkUrl, 'wss://192.168.50.10:8792');
  assert.equal(packet.wssPort, 8792);
  assert.equal(packet.certFingerprint, ('aabb' + 'c'.repeat(60)).toLowerCase());
  assert.equal(packet.publicKey, 'PUBKEY-B64');
  assert.equal(packet.publicKeyB64, 'PUBKEY-B64');
  assert.equal(packet.ttlMs, 6000);
  assert.equal(/token|ticket/i.test(JSON.stringify(packet)), false, '公告不得含任何 token/ticket 字段或值');
});

test('UDP 往返：周期广播 → 手机收包；probe 单播秒回（含 nonce/reply_to）；close 停止广播', { timeout: 15000 }, async (t) => {
  const listener = await startListener();
  t.after(() => listener.close());
  const port = await freeUdpPort();
  const interfaces = {
    eth0: [{ family: 'IPv4', address: '192.168.50.10', netmask: '255.255.255.0', internal: false }],
  };
  const service = discovery.startDeviceDiscovery({
    port,
    bindAddress: '127.0.0.1',
    intervalMs: 60,
    interfaces,
    broadcastTargets: [{ address: '127.0.0.1', port: listener.port, ip: '192.168.50.10' }],
    wssPort: 8792,
    apiPort: 3000,
    fingerprint: 'f'.repeat(64),
    publicKeyB64: 'PUBKEY-B64',
    hostName: 'TEST-PC',
    note: () => {},
  });
  t.after(() => service.close());
  const ready = await service.ready;
  assert.equal(ready.ok, true, JSON.stringify(ready));

  const announce = await waitFor(() => listener.messages.find((m) => m.json && m.json.type === 'khy:discovery' && !m.json.nonce));
  assert.ok(announce, JSON.stringify(listener.messages));
  assert.equal(announce.json.apiBaseUrl, 'http://192.168.50.10:3000');
  assert.equal(announce.json.wssEndpoint, 'wss://192.168.50.10:8792');
  assert.equal(announce.json.deviceLinkUrl, 'wss://192.168.50.10:8792');
  assert.equal(announce.json.wssPort, 8792);
  assert.equal(announce.json.certFingerprint, 'f'.repeat(64));
  assert.equal(announce.json.publicKey, 'PUBKEY-B64');
  assert.equal(announce.json.publicKeyB64, 'PUBKEY-B64');
  assert.equal(announce.json.protocol, 1);
  assert.equal(announce.json.deviceLinkProtocol, 2);
  assert.equal(announce.json.ttlMs, defaults.DISCOVERY_TTL_MS);
  assert.equal(/token|ticket/i.test(announce.text), false);

  // probe：手机发 JSON probe，PC 单播秒回（nonce/reply_to 对应）
  listener.sendRaw({ type: 'khy:discovery:probe', protocol: 1, nonce: 'n-1', msg_id: 'probe-1' }, port);
  const probeReply = await waitFor(() => listener.messages.find((m) => m.json && m.json.nonce === 'n-1'));
  assert.ok(probeReply, JSON.stringify(listener.messages.slice(-5)));
  assert.equal(probeReply.json.type, 'khy:discovery');
  assert.equal(probeReply.json.reply_to, 'probe-1');
  assert.equal(probeReply.json.ttlMs, defaults.DISCOVERY_TTL_MS);
  assert.equal(service.getSummary().probesAnswered, 1);

  // 纯文本 probe 别名也应答（unknown/malformed 静默忽略）
  listener.sendRaw('khy:probe', port);
  listener.sendRaw('not-json', port);
  listener.sendRaw({ type: 'khy:not-a-probe' }, port);
  const second = await waitFor(() => service.getSummary().probesAnswered >= 2);
  assert.ok(second);

  const summary = service.getSummary();
  assert.equal(summary.enabled, true);
  assert.equal(summary.running, true);
  assert.equal(summary.port, port);
  assert.equal(summary.protocol, 1);
  assert.equal(summary.ttlMs, 6000);
  assert.ok(summary.announcements >= 1);
  assert.equal(summary.lastError, null);
  assert.equal(/token|ticket/i.test(JSON.stringify(summary)), false);

  service.close();
  service.close();
  assert.equal(service.getSummary().running, false);
  await sleep(80);
  const settledCount = listener.messages.length;
  await sleep(200);
  assert.equal(listener.messages.length, settledCount, 'close 后不得继续广播');
});

test('fail-soft：socket 绑定错误/非法端口不抛，摘要记录原因，close 安全', async () => {
  const fake = new EventEmitter();
  fake.bind = () => {
    process.nextTick(() => {
      const err = new Error('bind EADDRINUSE 8794');
      err.code = 'EADDRINUSE';
      fake.emit('error', err);
    });
  };
  fake.close = () => {};
  fake.send = () => {};
  const broken = discovery.startDeviceDiscovery({
    createSocket: () => fake,
    wssPort: 8792,
    apiPort: 3000,
    fingerprint: 'a'.repeat(64),
    publicKeyB64: 'PUBKEY',
    port: defaults.DISCOVERY_PORT,
    note: () => {},
  });
  const result = await broken.ready;
  assert.equal(result.ok, false);
  assert.match(String(result.error), /EADDRINUSE/);
  const summary = broken.getSummary();
  assert.equal(summary.enabled, false);
  assert.equal(summary.running, false);
  assert.match(String(summary.lastError), /EADDRINUSE/);
  broken.close();
  broken.close();

  const badPort = discovery.startDeviceDiscovery({
    port: 70000,
    wssPort: 8792,
    apiPort: 3000,
    fingerprint: 'a'.repeat(64),
    publicKeyB64: 'PUBKEY',
  });
  const badResult = await badPort.ready;
  assert.equal(badResult.ok, false);
  assert.match(String(badResult.error), /端口/);
  assert.equal(badPort.getSummary().running, false);
  badPort.close();

  const missingPorts = discovery.startDeviceDiscovery({
    fingerprint: 'a'.repeat(64),
    publicKeyB64: 'PUBKEY',
  });
  const missingResult = await missingPorts.ready;
  assert.equal(missingResult.ok, false);
  assert.match(String(missingResult.error), /wssPort|apiPort/);
  missingPorts.close();
});
