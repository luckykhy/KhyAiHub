'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'family-context-'));
process.env.KHY_DATA_HOME = dataDir;
process.env.KHY_PROJECT_DATA_HOME = path.join(dataDir, 'project');
const { createRequestContext, withRequestContext, getRequestContext, getActiveFamilyProfileId } = require('../../src/services/familyRequestContext');
const { scopeKey, filterEntriesByKeyRefs } = require('../../src/services/gateway/familyCooldownScope');
const { filterAdapters, filterPoolProviders, allowsModel } = require('../../src/services/gateway/familyCandidatePolicy');
const { createRequestDedup } = require('../../src/services/gateway/requestDedup');
const keySelector = require('../../src/services/gateway/keySelector');

const identity = { familyId: 'family-a', profileId: 'profile-a', profileRevision: '3' };

test('request context is immutable, allow-listed and preserves identity', async () => {
  const input = { ...identity, requestId: 'r1', traceId: 't1', sessionId: 's1', userId: 'u1', deviceId: 'd1', executorNodeId: 'n1', apiKey: 'do-not-copy' };
  const context = createRequestContext(input);
  assert.equal(Object.isFrozen(context), true);
  assert.equal(context.apiKey, undefined);
  assert.throws(() => { context.profileId = 'other'; }, TypeError);
  await withRequestContext(input, async () => {
    await Promise.resolve();
    assert.deepEqual(getRequestContext(), context);
    const audit = require('../../src/services/traceAuditService').getContext();
    assert.equal(audit.profileId, 'profile-a');
    assert.equal(audit.keyId, null);
  });
  assert.deepEqual(getRequestContext(), {});
});

test('active profile lookup is fail-soft and returns a string', () => {
  assert.equal(typeof getActiveFamilyProfileId(), 'string');
});

test('same key in different profiles has distinct breaker/cursor namespaces; legacy is unchanged', () => {
  assert.equal(scopeKey('api'), 'api');
  assert.equal(scopeKey('api', identity), 'profile:profile-a:api');
  assert.equal(scopeKey('api', { profileId: 'profile-b' }), 'profile:profile-b:api');
  assert.notEqual(scopeKey('api', identity), scopeKey('api', { profileId: 'profile-b' }));
});

test('profile candidate filters constrain adapters, providers and models without widening empty views', () => {
  const options = { ...identity, profile: { adapters: ['api'], providers: ['agnes'], models: ['agnes-2.0-flash'], keyRefs: ['key-a'] } };
  assert.deepEqual(filterAdapters([{ key: 'api' }, { key: 'kiro' }], options), [{ key: 'api' }]);
  assert.deepEqual(filterPoolProviders(['agnes', 'glm'], options), ['agnes']);
  assert.equal(allowsModel('api:agnes:agnes-2.0-flash', options), true);
  assert.equal(allowsModel('api:agnes:other', options), false);
  assert.deepEqual(filterEntriesByKeyRefs([{ id: 'key-a' }, { id: 'key-b' }], []), []);
});

test('dedup separates family/profile/revision while legacy fingerprints stay byte-identical', () => {
  const dedup = createRequestDedup({ getRedisClient: () => null });
  try {
    const base = { userId: 'u', model: 'm', prompt: 'same prompt', sessionId: 's' };
    const expected = crypto.createHash('sha256').update(`u:m:${crypto.createHash('sha256').update('same prompt').digest('hex')}:${Math.floor(Date.now() / 30000)}:s:`).digest('hex').slice(0, 32);
    assert.equal(dedup.fingerprint(base), expected);
    assert.notEqual(dedup.fingerprint({ ...base, ...identity }), dedup.fingerprint({ ...base, profileId: 'profile-b' }));
    assert.notEqual(dedup.fingerprint({ ...base, ...identity }), dedup.fingerprint({ ...base, ...identity, profileRevision: '4' }));
    assert.equal(dedup.fingerprint({ ...base, ...identity }), dedup.fingerprint({ ...base, ...identity }));
  } finally {
    dedup.destroy();
  }
});

test('keySelector round-robin cursor is profile-local', () => {
  const candidates = ['key-a', 'key-b'].map((keyId) => ({ keyId, key: `secret-${keyId}`, priority: 1 }));
  const a1 = keySelector.selectCandidate(candidates, { provider: 'p', strategy: 'round_robin', profileId: 'cursor-a' });
  const b1 = keySelector.selectCandidate(candidates, { provider: 'p', strategy: 'round_robin', profileId: 'cursor-b' });
  assert.equal(a1.keyId, b1.keyId);
  const a2 = keySelector.selectCandidate(candidates, { provider: 'p', strategy: 'round_robin', profileId: 'cursor-a' });
  assert.notEqual(a1.keyId, a2.keyId);
});

test('same key 429 in profile A does not cool profile B or legacy', () => {
  const pool = require('../../src/services/apiKeyPool');
  pool.addKey('family-test', { key: 'not-a-real-secret', endpoint: 'https://example.invalid/v1', label: 'test' });
  const entry = pool.listAvailableKeys('family-test')[0];
  pool.markFailure(entry.keyId, 429, 'rate limited', { 'retry-after': '120' }, { profileId: 'a' });
  assert.equal(pool.pick('family-test', { profileId: 'a' }), null);
  assert.equal(pool.pick('family-test', { profileId: 'a', keyRefs: [] }), null);
  assert.equal(pool.pick('family-test', { profileId: 'b' }).keyId, entry.keyId);
  assert.equal(pool.pick('family-test').keyId, entry.keyId);
  assert.equal(pool.pick('family-test', { profileId: 'b', keyRefs: ['missing'] }), null);
});
