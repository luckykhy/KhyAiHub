'use strict';

/** Persistence contract for customer/token family-profile bindings. */

const fs = require('fs');
const os = require('os');
const path = require('path');

describe('customerRegistry family profile bindings', () => {
  const originalEnv = { ...process.env };
  let tempHome;
  let homedirSpy;
  let registry;
  let enforcer;

  beforeEach(() => {
    jest.resetModules();
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-customer-profile-bindings-'));
    homedirSpy = jest.spyOn(os, 'homedir').mockReturnValue(tempHome);
    process.env.HOME = tempHome;
    process.env.KHY_DATA_HOME = path.join(tempHome, '.khy');
    delete process.env.PROXY_AUTH_TOKEN;
    delete process.env.PROXY_AUTH_TOKENS;
    registry = require('../../src/services/gateway/customerRegistry');
    enforcer = require('../../src/services/gateway/customerQuotaEnforcer');
  });

  afterEach(() => {
    if (homedirSpy) {
      homedirSpy.mockRestore();
      homedirSpy = null;
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      process.env[key] = value;
    }
    if (tempHome && fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });

  test('create/update customer and issueToken persist explicit bindings', () => {
    const created = registry.createCustomer({
      id: 'cus_bind',
      name: 'Binding customer',
      profileIds: ['p1'],
      familyIds: ['fam-1'],
    });
    expect(created.profileIds).toEqual(['p1']);
    expect(created.familyIds).toEqual(['fam-1']);

    const updated = registry.updateCustomer('cus_bind', { profileIds: ['p2'] });
    expect(updated.profileIds).toEqual(['p2']);
    expect(updated.familyIds).toEqual(['fam-1']);

    const token = registry.issueToken('cus_bind', {
      label: 'scoped token',
      profileIds: ['p3'],
      familyIds: ['fam-2'],
    });
    expect(token.profileIds).toEqual(['p3']);
    expect(token.familyIds).toEqual(['fam-2']);

    const auth = JSON.parse(
      fs.readFileSync(path.join(process.env.KHY_DATA_HOME, 'proxy_server_auth.json'), 'utf8')
    );
    expect(auth.managedTokens[0].profileIds).toEqual(['p3']);
    expect(auth.managedTokens[0].familyIds).toEqual(['fam-2']);

    const resolved = enforcer.resolveCustomerByToken(token.token);
    expect(resolved.profileIds).toEqual(['p3']);
    expect(resolved.familyIds).toEqual(['fam-2']);
  });
});
