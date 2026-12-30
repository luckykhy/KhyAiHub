'use strict';

/** Pre-dispatch family budget gate for AIGateway#generate. */

const mockRuntime = {
  assessBudget: jest.fn(),
  resolveCredentials: jest.fn(),
};

jest.mock('../../../src/services/familyVaultRuntime', () => ({
  getDefaultRuntime: () => mockRuntime,
}));

const {
  AIGatewayGenerateMethod,
} = require('../../../src/services/gateway/aiGatewayGenerateMethod');

const generate = AIGatewayGenerateMethod.generate;

function makeCredentialResolver() {
  return jest.fn(async () => ({
    profile: {
      profileId: 'p1',
      provider: 'openai',
      endpoint: 'https://example.invalid/v1',
      defaultModel: 'test-model',
    },
    key: {
      keyId: 'key-1',
      provider: 'openai',
      apiEndpoint: 'https://example.invalid/v1',
      secret: 'test-secret-not-real',
    },
  }));
}

function makeOptions(overrides = {}) {
  return {
    profileId: 'p1',
    familyId: 'fam-1',
    model: 'test-model',
    _familyCredentialResolver: makeCredentialResolver(),
    _familyUsageRecorder: jest.fn(),
    ...overrides,
  };
}

function makeHost() {
  return {
    _generateWithRequestContext: jest.fn(async () => ({
      success: true,
      content: 'generated',
      provider: 'openai',
      adapter: 'api',
      model: 'test-model',
    })),
  };
}

describe('aiGatewayGenerateMethod family budget gate', () => {
  beforeEach(() => {
    mockRuntime.assessBudget.mockReset();
    mockRuntime.resolveCredentials.mockReset();
    mockRuntime.resolveCredentials.mockResolvedValue(makeCredentialResolver()());
  });

  test('exceeded daily budget rejects before any upstream generation', async () => {
    mockRuntime.assessBudget.mockResolvedValue({
      state: 'exceeded',
      action: 'notify_allow',
      dimensions: { requests: { state: 'exceeded', used: 10, limit: 10 } },
    });
    const host = makeHost();
    const options = makeOptions();

    const result = await generate.call(host, 'hello', options);

    expect(result).toMatchObject({
      success: false,
      errorType: 'family_budget_exceeded',
      status: 429,
      profileId: 'p1',
      familyId: 'fam-1',
    });
    expect(mockRuntime.assessBudget).toHaveBeenCalledWith('p1');
    expect(options._familyCredentialResolver).toHaveBeenCalledTimes(1);
    expect(host._generateWithRequestContext).not.toHaveBeenCalled();
    expect(options._familyUsageRecorder).not.toHaveBeenCalled();
  });

  test('an exceeded monthly assessment is also a hard stop', async () => {
    mockRuntime.assessBudget.mockResolvedValue({
      state: 'ok',
      monthly: { state: 'exceeded' },
      dimensions: {},
    });
    const host = makeHost();

    const result = await generate.call(host, 'hello', makeOptions());

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('family_budget_exceeded');
    expect(host._generateWithRequestContext).not.toHaveBeenCalled();
  });

  test('a non-exhausted assessment preserves the normal generation path', async () => {
    mockRuntime.assessBudget.mockResolvedValue({
      state: 'warn',
      action: 'notify_allow',
      dimensions: { tokens: { state: 'warn', used: 800, limit: 1000 } },
    });
    const host = makeHost();
    const options = makeOptions();

    const result = await generate.call(host, 'hello', options);

    expect(result).toMatchObject({ success: true, content: 'generated' });
    expect(mockRuntime.assessBudget).toHaveBeenCalledWith('p1');
    expect(host._generateWithRequestContext).toHaveBeenCalledTimes(1);
    expect(options._familyUsageRecorder).toHaveBeenCalledTimes(1);
  });

  test('budget assessment failure fails closed without an upstream call', async () => {
    mockRuntime.assessBudget.mockRejectedValue(new Error('usage store unavailable'));
    const host = makeHost();
    const options = makeOptions();

    const result = await generate.call(host, 'hello', options);

    expect(result).toMatchObject({
      success: false,
      errorType: 'family_budget_unavailable',
      status: 503,
    });
    expect(host._generateWithRequestContext).not.toHaveBeenCalled();
    expect(options._familyUsageRecorder).not.toHaveBeenCalled();
  });

  test('an invalid empty assessment fails closed', async () => {
    mockRuntime.assessBudget.mockResolvedValue(null);
    const host = makeHost();

    const result = await generate.call(host, 'hello', makeOptions());

    expect(result.errorType).toBe('family_budget_unavailable');
    expect(host._generateWithRequestContext).not.toHaveBeenCalled();
  });

  test('the default runtime object resolves credentials before assessing budget', async () => {
    mockRuntime.assessBudget.mockResolvedValue({ state: 'ok', dimensions: {} });
    const host = makeHost();
    const options = makeOptions();
    delete options._familyCredentialResolver;

    const result = await generate.call(host, 'hello', options);

    expect(result.success).toBe(true);
    expect(mockRuntime.resolveCredentials).toHaveBeenCalledWith('p1');
    expect(mockRuntime.assessBudget).toHaveBeenCalledWith('p1');
    expect(host._generateWithRequestContext).toHaveBeenCalledTimes(1);
  });

  test('legacy non-profile requests do not invoke the family budget gate', async () => {
    const host = makeHost();

    const result = await generate.call(host, 'hello', { model: 'test-model' });

    expect(result.success).toBe(true);
    expect(mockRuntime.assessBudget).not.toHaveBeenCalled();
    expect(host._generateWithRequestContext).toHaveBeenCalledTimes(1);
  });
});
