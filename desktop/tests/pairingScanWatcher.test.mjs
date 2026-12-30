import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const {
  createPairingScanWatcher,
  parseWirelessAdbSerials,
  parseForwardPort,
  isWirelessAdbSerial,
} = await import(pathToFileURL(path.resolve(here, '../src/main/pairingScanWatcher.ts')).href)

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(predicate(), 'condition not reached before timeout')
}

test('parseWirelessAdbSerials keeps only online wireless transports', () => {
  const out = [
    'List of devices attached',
    '192.168.2.81:44485\tdevice',
    'usb-serial-123\tdevice',
    '192.168.2.99:5555\toffline',
    'adb-ABC._adb-tls-connect._tcp\tdevice',
    '192.168.2.81:44485\tdevice',
  ].join('\n')
  assert.deepEqual(parseWirelessAdbSerials(out), [
    '192.168.2.81:44485',
    'adb-ABC._adb-tls-connect._tcp',
  ])
  assert.equal(isWirelessAdbSerial('emulator-5554'), false)
  assert.equal(isWirelessAdbSerial('10.0.0.5:37000'), true)
})

test('parseForwardPort reads adb forward tcp:0 output', () => {
  assert.equal(parseForwardPort('43123\r\n'), 43123)
  assert.equal(parseForwardPort(''), null)
  assert.equal(parseForwardPort('error: cannot bind'), null)
  assert.equal(parseForwardPort('70000'), null)
})

test('watcher forwards only when a wireless device exists, opens on scan page and closes after hold', async () => {
  const calls = []
  let open = false
  let opened = 0
  let closed = 0
  const runCommand = async (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'devices') {
      return {
        ok: true,
        code: 0,
        stdout: 'List of devices attached\n192.168.2.81:44485\tdevice\nusb-only\tdevice\n',
        stderr: '',
      }
    }
    if (args[2] === 'forward' && args[3] === 'tcp:0') {
      return { ok: true, code: 0, stdout: '43123\n', stderr: '' }
    }
    if (args.includes('--remove')) return { ok: true, code: 0, stdout: '', stderr: '' }
    return { ok: false, code: 1, stdout: '', stderr: 'unexpected' }
  }
  const watcher = createPairingScanWatcher({
    adbPath: 'adb',
    httpPort: 8896,
    runCommand,
    fetchState: async (port) => {
      assert.equal(port, 43123)
      return { ok: true, open }
    },
    onOpen: () => {
      opened += 1
    },
    onClose: () => {
      closed += 1
    },
    devicePollMs: 5,
    statePollMs: 5,
    closeHoldPolls: 2,
  })
  watcher.start()
  try {
    await waitFor(() => opened === 0 && calls.some((line) => line.includes('forward tcp:0 tcp:8896')))
    assert.equal(watcher.status().serial, '192.168.2.81:44485')
    assert.equal(watcher.status().forwardPort, 43123)
    assert.equal(watcher.status().scanOpen, false)

    open = true
    await waitFor(() => opened === 1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(opened, 1, 'onOpen must not fire repeatedly while page stays open')

    open = false
    await waitFor(() => closed === 1)
    assert.equal(watcher.status().scanOpen, false)
  } finally {
    watcher.stop()
  }
  assert.ok(calls.some((line) => line.includes('forward --remove tcp:43123')))
})

test('watcher rotates to the next wireless serial when the first forward fails', async () => {
  const calls = []
  let opened = 0
  const runCommand = async (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'devices') {
      return {
        ok: true,
        code: 0,
        stdout: '192.168.2.84:36977\tdevice\nadb-ZYPZ261A01M6870010L-R9QdlL._adb-tls-connect._tcp\tdevice\n',
        stderr: '',
      }
    }
    if (args[2] === 'forward' && args[3] === 'tcp:0') {
      if (args[1] === '192.168.2.84:36977') {
        return { ok: false, code: 1, stdout: '', stderr: 'stale transport' }
      }
      return { ok: true, code: 0, stdout: '53123\n', stderr: '' }
    }
    return { ok: true, code: 0, stdout: '', stderr: '' }
  }
  const watcher = createPairingScanWatcher({
    adbPath: 'adb',
    httpPort: 8896,
    runCommand,
    fetchState: async (port) => {
      assert.equal(port, 53123)
      return { ok: true, open: true }
    },
    onOpen: () => { opened += 1 },
    devicePollMs: 5,
    statePollMs: 5,
    closeHoldPolls: 2,
  })
  watcher.start()
  try {
    await waitFor(() => opened === 1)
    assert.equal(watcher.status().serial, 'adb-ZYPZ261A01M6870010L-R9QdlL._adb-tls-connect._tcp')
    assert.ok(calls.some((line) => line.includes('-s 192.168.2.84:36977 forward tcp:0 tcp:8896')))
    assert.ok(calls.some((line) => line.includes('-s adb-ZYPZ261A01M6870010L-R9QdlL._adb-tls-connect._tcp forward tcp:0 tcp:8896')))
  } finally {
    watcher.stop()
  }
})

test('watcher resets forward when phone bridge state is unreachable and recovers', async () => {
  const calls = []
  let stateCalls = 0
  let opened = 0
  const runCommand = async (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'devices') {
      return { ok: true, code: 0, stdout: '192.168.2.81:44485\tdevice\n', stderr: '' }
    }
    if (args[2] === 'forward' && args[3] === 'tcp:0') {
      return { ok: true, code: 0, stdout: '52001\n', stderr: '' }
    }
    return { ok: true, code: 0, stdout: '', stderr: '' }
  }
  const watcher = createPairingScanWatcher({
    adbPath: 'adb',
    httpPort: 8896,
    runCommand,
    fetchState: async () => {
      stateCalls += 1
      if (stateCalls === 1) return { ok: false, code: 'unreachable' }
      return { ok: true, open: true }
    },
    onOpen: () => {
      opened += 1
    },
    devicePollMs: 5,
    statePollMs: 5,
    closeHoldPolls: 2,
  })
  watcher.start()
  try {
    await waitFor(() => opened === 1)
    const forwards = calls.filter((line) => line.includes('forward tcp:0 tcp:8896'))
    const removes = calls.filter((line) => line.includes('forward --remove'))
    assert.ok(forwards.length >= 2, 'must re-forward after unreachable state')
    assert.ok(removes.length >= 1, 'must remove the dead forward before retrying')
    assert.ok(calls.filter((line) => line.startsWith('devices')).length >= 2)
  } finally {
    watcher.stop()
  }
})
