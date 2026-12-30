'use strict';

// classifyFailure coverage: device-connection errors must be judged accurately,
// not lumped into the EXECUTION_ERROR fallback.

const { classifyFailure } = require('../../../src/services/domain/security/resilience/errorSignature');

describe('classifyFailure — device connection', () => {
  it('adb device-offline stderr is DEVICE_CONNECTION (not EXECUTION_ERROR)', () => {
    const r = classifyFailure({ ok: false, stderr: 'error: device offline' });
    expect(r.code).toBe('DEVICE_CONNECTION');
    expect(r.reason).toBe('device-connection');
    expect(r.retryable).toBe(true);
  });

  it('no-devices and transport-closed are DEVICE_CONNECTION', () => {
    expect(classifyFailure('error: no devices').code).toBe('DEVICE_CONNECTION');
    expect(classifyFailure({ error: 'transport closed' }).code).toBe('DEVICE_CONNECTION');
    expect(classifyFailure('device not found').code).toBe('DEVICE_CONNECTION');
  });

  it('device-unauthorized beats the permission regex (adb state, not HTTP 401)', () => {
    const r = classifyFailure('error: device unauthorized');
    expect(r.code).toBe('DEVICE_CONNECTION');
  });

  it('bare unauthorized (HTTP 401) still classifies as PERMISSION_DENIED', () => {
    const r = classifyFailure({ status: 401, message: 'unauthorized' });
    expect(r.code).toBe('HTTP_401');
  });

  it('existing classes stay intact (regression)', () => {
    expect(classifyFailure({ error: { code: 'TIMEOUT' } }).code).toBe('TIMEOUT');
    expect(classifyFailure('fetch failed').code).toBe('NETWORK_ERROR');
    expect(classifyFailure('ENOENT: no such file').code).toBe('RESOURCE_NOT_FOUND');
    expect(classifyFailure('Error: execution boom').code).toBe('EXECUTION_ERROR');
  });
});
