'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const formattersPath = require.resolve('../../../../../terminal/src/cli/formatters');
require.cache[formattersPath] = {
  id: formattersPath,
  filename: formattersPath,
  loaded: true,
  exports: {
    printInfo: () => {},
    printError: () => {},
    printSuccess: () => {},
    printTable: () => {},
  },
};

const { handleFamily } = require('../../../../../terminal/src/cli/handlers/family');

function fakeRuntime() {
  const profiles = new Map();
  return {
    profiles,
    status: () => ({ locked: false, activeProfileId: 'dad' }),
    listProfiles: () => [...profiles.values()],
    getProfile: (id) => profiles.get(id) || null,
    setActiveProfile: (id) => {
      if (!profiles.has(id)) throw new Error('unknown profile');
      return { activeProfileId: id };
    },
    saveProfile: (profile) => profiles.set(profile.profileId, profile),
    saveKey: () => {},
    lock: () => {},
    sync: async () => ({ synced: true }),
    outbox: { stats: () => [] },
  };
}

test('family list and use operate on the active device profile', async () => {
  const runtime = fakeRuntime();
  runtime.profiles.set('dad', { profileId: 'dad', displayName: 'Dad', keyBindings: [] });
  assert.equal(await handleFamily('list', [], {}, { runtime }), 0);
  assert.equal(await handleFamily('use', ['dad'], {}, { runtime }), 0);
});

test('budget is advisory and stores all three limits', async () => {
  const runtime = fakeRuntime();
  runtime.profiles.set('kid', { profileId: 'kid', displayName: 'Kid', keyBindings: [] });
  const code = await handleFamily(
    'budget',
    ['kid'],
    { usd: 1, tokens: 1000, requests: 10 },
    { runtime }
  );
  assert.equal(code, 0);
  assert.deepEqual(runtime.profiles.get('kid').budget.daily, {
    costMicroUsd: 1_000_000,
    tokens: 1000,
    requests: 10,
  });
  assert.equal(runtime.profiles.get('kid').budget.action, 'notify_allow');
});

test('unknown profile returns a failure code', async () => {
  const runtime = fakeRuntime();
  const previous = process.exitCode;
  try {
    const code = await handleFamily('use', ['missing'], {}, { runtime });
    assert.equal(code, 1);
  } finally {
    process.exitCode = previous;
  }
});
