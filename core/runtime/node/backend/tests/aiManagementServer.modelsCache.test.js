'use strict';

/**
 * aiManagementServer.modelsCache.test.js — T-053：GET /api/models（无 probe）读穿透
 * 缓存的失效条件。
 *
 * 锁两件事：
 *   ① cachedGatewayPayload 的 shouldCache 谓词语义（新增第 4 参，缺省行为逐字节
 *      兼容旧调用方）：谓词返回 false → 不写缓存但结果照常返回；命中仍短路；
 *   ② handleListModels 的 no-probe 分支确实把「空结果不缓存」谓词挂上去
 *      （源码契约 + 注释锚点），probe=1 旁路缓存的行为不变。
 *
 * 为什么值得一条缓存规则：host 进程刚起来、网关还没 init 完时，
 * listAllAdapterModels 合法地返回 []。旧行为把这个空数组写进 60s TTL 缓存 →
 * 「可用模型」卡片在整整一分钟内显示空列表，而桌面端渲染层还有自己的模块缓存，
 * 两层叠加就是用户看到的「模型列表不全/为空且不恢复」。空结果不进缓存后，下一
 * 个请求自发重算（disabled 适配器零成本），自愈上限从 60s 变成一个请求。
 */

jest.mock('../src/services/cacheService', () => ({
  get: jest.fn(async () => null),
  set: jest.fn(async () => {}),
  del: jest.fn(async () => {}),
  clearByPrefix: jest.fn(async () => {}),
  getStats: jest.fn(() => ({ hits: 0, misses: 0 })),
}));

const cacheService = require('../src/services/cacheService');
const { __test__ } = require('../src/services/aiManagementServer');
const fs = require('fs');
const path = require('path');

const { cachedGatewayPayload } = __test__;

const CACHE_ENV = ['KHY_GATEWAY_CACHE', 'KHY_GATEWAY_CACHE_TTL'];
const savedEnv = {};

beforeAll(() => {
  for (const key of CACHE_ENV) {
    if (process.env[key] !== undefined) savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterAll(() => {
  for (const key of CACHE_ENV) {
    if (savedEnv[key] !== undefined) process.env[key] = savedEnv[key];
    else delete process.env[key];
  }
});

beforeEach(() => {
  cacheService.get.mockClear().mockResolvedValue(null);
  cacheService.set.mockClear().mockResolvedValue(undefined);
  cacheService.clearByPrefix.mockClear().mockResolvedValue(undefined);
  for (const key of CACHE_ENV) delete process.env[key];
});

describe('cachedGatewayPayload — shouldCache 谓词（T-053）', () => {
  test('缺省谓词 → 行为与旧版一致（非 null 即写缓存）', async () => {
    const producer = jest.fn(async () => ({ adapters: [1] }));
    const out = await cachedGatewayPayload('aigw:x', producer);
    expect(out).toEqual({ adapters: [1] });
    expect(cacheService.set).toHaveBeenCalledWith('aigw:x', { adapters: [1] }, 60);
  });

  test('谓词放行 → 写缓存', async () => {
    const producer = jest.fn(async () => [{ adapter: 'api' }]);
    const out = await cachedGatewayPayload(
      'aigw:x',
      producer,
      undefined,
      (v) => Array.isArray(v) && v.length > 0
    );
    expect(out).toHaveLength(1);
    expect(cacheService.set).toHaveBeenCalledTimes(1);
  });

  test('谓词拒绝（空数组）→ 不写缓存，但结果照常返回（不破坏请求）', async () => {
    const producer = jest.fn(async () => []);
    const out = await cachedGatewayPayload(
      'aigw:models:all',
      producer,
      undefined,
      (v) => Array.isArray(v) && v.length > 0
    );
    expect(out).toEqual([]);
    expect(producer).toHaveBeenCalledTimes(1);
    expect(cacheService.set).not.toHaveBeenCalled();
  });

  test('谓词拒绝不挡命中：缓存里已有的旧值仍优先返回', async () => {
    cacheService.get.mockResolvedValueOnce([{ adapter: 'stale-but-cached' }]);
    const producer = jest.fn(async () => []);
    const out = await cachedGatewayPayload(
      'aigw:models:all',
      producer,
      undefined,
      (v) => Array.isArray(v) && v.length > 0
    );
    expect(out).toEqual([{ adapter: 'stale-but-cached' }]);
    expect(producer).not.toHaveBeenCalled();
  });

  test('谓词与 null 值规则叠加：null 仍永不缓存（掩盖未命中的老规矩不变）', async () => {
    const producer = jest.fn(async () => null);
    const out = await cachedGatewayPayload('aigw:x', producer, undefined, () => true);
    expect(out).toBeNull();
    expect(cacheService.set).not.toHaveBeenCalled();
  });
});

describe('handleListModels — no-probe 分支的失效条件（源码契约）', () => {
  const src = fs.readFileSync(
    path.resolve(__dirname, '..', 'src', 'services', 'aiManagementServer.js'),
    'utf8'
  );

  test('no-probe 分支挂「空结果不缓存」谓词', () => {
    expect(src).toMatch(/cachedGatewayPayload\(\s*`\$\{_GATEWAY_CACHE_PREFIX\}models:all`/);
    expect(src).toMatch(/Array\.isArray\(v\) && v\.length > 0/);
  });

  test('probe=1 仍完全旁路缓存（live health 语义不变）', () => {
    // if (!wantProbe) { …cachedGatewayPayload… } —— probe 分支在它之后，直连 live。
    expect(src).toMatch(/if \(!wantProbe\) \{[\s\S]*?cachedGatewayPayload\([\s\S]*?return;\s*\}/);
    expect(src).toMatch(/const data = await listAllAdapterModels\(gw, wantProbe\);/);
  });
});
