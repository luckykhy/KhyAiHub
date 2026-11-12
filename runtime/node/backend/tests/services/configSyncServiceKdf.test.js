'use strict';

const crypto = require('crypto');
const os = require('os');

const SVC = '../../src/services/configSyncService';

const ENV_KEYS = [
  'KHY_CONFIG_SYNC_SECRET',
  'KHY_CONFIG_SYNC_SECRET_PREVIOUS',
  'KHY_REQUIRE_CONFIG_SYNC_SECRET',
];

const mockRow = {
  settingValue: '',
  isEncrypted: true,
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  update: jest.fn(async function update(patch) {
    this.settingValue = patch.settingValue;
  }),
};

const mockModel = {
  findOne: jest.fn(async () => mockRow),
  findAll: jest.fn(async () => [mockRow]),
  findOrCreate: jest.fn(),
  destroy: jest.fn(),
};

jest.mock('../../src/config/database', () => ({
  sequelize: { define: () => mockModel },
}));

function loadSvc(env = {}) {
  jest.resetModules();
  ENV_KEYS.forEach((k) => delete process.env[k]);
  Object.assign(process.env, env);
  return require(SVC);
}

// 2026-11 之前的写入路径；历史密文必须继续读得回来，故在测试里逐字复刻。
function legacyEncrypt(plaintext, userId) {
  const salt = crypto
    .createHash('sha256')
    .update(`khy-config-sync-${userId}-${os.hostname()}`)
    .digest();
  const key = crypto.pbkdf2Sync(salt, salt, 10000, 32, 'sha256');
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let enc = cipher.update(String(plaintext), 'utf8', 'base64');
  enc += cipher.final('base64');
  return `${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${enc}`;
}

const USER = 42;
const SECRET_A = 'a'.repeat(64);
const SECRET_B = 'b'.repeat(64);

afterEach(() => {
  ENV_KEYS.forEach((k) => delete process.env[k]);
  jest.clearAllMocks();
});

describe('configSyncService 根密钥与信封', () => {
  test('encrypt 产出 v2 信封且可解回明文', () => {
    const { encrypt, decrypt } = loadSvc({ KHY_CONFIG_SYNC_SECRET: SECRET_A });
    const ct = encrypt('sk-live-value', USER);
    expect(ct.startsWith('v2:')).toBe(true);
    expect(ct).not.toContain('sk-live-value');
    expect(decrypt(ct, USER)).toBe('sk-live-value');
  });

  test('相同明文两次加密的密文不同（随机 IV）', () => {
    const { encrypt } = loadSvc({ KHY_CONFIG_SYNC_SECRET: SECRET_A });
    expect(encrypt('same', USER)).not.toBe(encrypt('same', USER));
  });

  test('根密钥不匹配时解密返回空，不抛', () => {
    const writer = loadSvc({ KHY_CONFIG_SYNC_SECRET: SECRET_A });
    const ct = writer.encrypt('value-a', USER);
    const reader = loadSvc({ KHY_CONFIG_SYNC_SECRET: SECRET_B });
    expect(reader.decrypt(ct, USER)).toBe('');
  });

  test('轮换过渡期：退役密钥仍能解开旧密文', () => {
    const writer = loadSvc({ KHY_CONFIG_SYNC_SECRET: SECRET_A });
    const ct = writer.encrypt('value-a', USER);
    const rotated = loadSvc({
      KHY_CONFIG_SYNC_SECRET: SECRET_B,
      KHY_CONFIG_SYNC_SECRET_PREVIOUS: SECRET_A,
    });
    expect(rotated.decrypt(ct, USER)).toBe('value-a');
  });

  test('历史 v1 密文仍可解密并被标记为 legacy', () => {
    const { decrypt, decryptWithMeta } = loadSvc({ KHY_CONFIG_SYNC_SECRET: SECRET_A });
    const legacy = legacyEncrypt('legacy-api-key', USER);
    expect(decrypt(legacy, USER)).toBe('legacy-api-key');
    expect(decryptWithMeta(legacy, USER)).toEqual({ value: 'legacy-api-key', legacy: true });
  });

  test('格式损坏的密文返回空', () => {
    const { decrypt, decryptWithMeta } = loadSvc({ KHY_CONFIG_SYNC_SECRET: SECRET_A });
    expect(decrypt('not-a-ciphertext', USER)).toBe('');
    expect(decryptWithMeta('v2:only:two', USER)).toEqual({ value: '', legacy: false });
  });

  test('严格模式在未配置根密钥时拒绝工作', () => {
    const { resolveSecrets } = loadSvc({ KHY_REQUIRE_CONFIG_SYNC_SECRET: '1' });
    expect(() => resolveSecrets()).toThrow(/KHY_CONFIG_SYNC_SECRET/);
  });

  test('未配置根密钥时回退到主机名派生密钥（保留旧行为）', () => {
    const { resolveSecrets } = loadSvc({});
    const resolved = resolveSecrets();
    expect(resolved.fromEnv).toBe(false);
    expect(resolved.primary).toBe(`khy-config-sync:${os.hostname()}`);
  });
});

describe('configSyncService 读取时迁移历史密文', () => {
  test('getSetting 读到 v1 行后按 v2 重写该行', async () => {
    const svc = loadSvc({ KHY_CONFIG_SYNC_SECRET: SECRET_A });
    mockRow.settingValue = legacyEncrypt('sk-old', USER);
    mockRow.update.mockClear();

    const result = await svc.getSetting(USER, 'apiKey');

    expect(result.value).toBe('sk-old');
    expect(result.fromCloud).toBe(true);
    expect(mockRow.update).toHaveBeenCalledTimes(1);
    const written = mockRow.update.mock.calls[0][0].settingValue;
    expect(written.startsWith('v2:')).toBe(true);
    expect(svc.decrypt(written, USER)).toBe('sk-old');
  });

  test('getSetting 读到已是 v2 的行不重写', async () => {
    const svc = loadSvc({ KHY_CONFIG_SYNC_SECRET: SECRET_A });
    mockRow.settingValue = svc.encrypt('sk-new', USER);
    mockRow.update.mockClear();

    const result = await svc.getSetting(USER, 'apiKey');

    expect(result.value).toBe('sk-new');
    expect(mockRow.update).not.toHaveBeenCalled();
  });

  test('本机派生密钥下 v1 行同样迁移到 v2', async () => {
    const svc = loadSvc({});
    mockRow.settingValue = legacyEncrypt('sk-fallback', USER);
    mockRow.update.mockClear();

    const result = await svc.getSetting(USER, 'apiKey');

    expect(result.value).toBe('sk-fallback');
    expect(mockRow.update).toHaveBeenCalledTimes(1);
    expect(mockRow.update.mock.calls[0][0].settingValue.startsWith('v2:')).toBe(true);
  });
});
