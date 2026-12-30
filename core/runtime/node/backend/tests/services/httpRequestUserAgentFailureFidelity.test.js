'use strict';

/**
 * httpRequest 的 User-Agent 缺位 + 失败诊断字段被 funnel 抹平（2026-11-30 实测）。
 *
 * 背景：桌面端一次「GitHub 上自动选模型的智能体有哪些」会话里，模型两次调
 * httpRequest 打 api.github.com/search/repositories，都拿到
 * `HTTP 403 Forbidden`。真因写在 403 响应体里：
 *   "Request forbidden by administrative rules. Please make sure your request
 *    has a User-Agent header"
 * —— node 的 http.request 不会自己补这个头，而 WebFetchTool 一直带 UA
 * （'khy-OS/1.0 (WebFetchTool)'）。同一 URL 带上 UA 立刻 200。
 *
 * 但用户看到的是「AI 请求失败 / 请重试」：toolCalling 把工具自带的
 * status/body/code/errorClass 全抹了，只剩一句通用 EXECUTION_ERROR + 通用
 * hint；遥测里 error 字段退化成 "[object Object]"（resultSize 183）。
 *
 * 本测试钉三件事：
 *   1. httpRequest 默认带 User-Agent（调用方显式给的优先，大小写不敏感）；
 *   2. funnel 的 ToolError 包装**不丢** HTTP 状态码 / 响应体 / 语义分类；
 *   3. 不带这些字段的工具，序列化形状不变（零假阳性底线）。
 */

const https = require('https');
const { EventEmitter } = require('events');

const reg = require('../../src/tools');
const tc = require('../../src/services/toolCalling');

const SAVED = {};
const ENV_KEYS = ['KHY_SYSCALL_GATEWAY', 'KHY_PERMISSION_STORE', 'KHY_AUTO_APPROVE_READONLY'];

/** 造一个最小的假 https.request：捕获请求头并按给定状态码回一具响应体。 */
function stubHttps({ status = 200, body = '{"ok":true}' }) {
  const real = https.request;
  const captured = { headers: null, url: null, options: null };
  https.request = function fakeRequest(url, options, cb) {
    captured.url = url;
    captured.options = options;
    captured.headers = options && options.headers;
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      setImmediate(() => {
        const res = new EventEmitter();
        res.statusCode = status;
        res.statusMessage = status === 200 ? 'OK' : 'Forbidden';
        res.headers = { 'content-type': 'application/json' };
        cb(res);
        setImmediate(() => {
          res.emit('data', Buffer.from(body));
          res.emit('end');
        });
      });
    };
    return req;
  };
  return { captured, restore: () => { https.request = real; } };
}

beforeEach(() => {
  for (const k of ENV_KEYS) SAVED[k] = process.env[k];
  // 隔离权限闸与系统调用网关，让探针工具直接放行。
  process.env.KHY_SYSCALL_GATEWAY = 'off';
  process.env.KHY_PERMISSION_STORE = 'false';
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
  https.request = https.request.__real || https.request;
});

describe('httpRequest — User-Agent 缺位（GitHub API 必 403）', () => {
  test('默认带 User-Agent', async () => {
    const httpRequestTool = require('../../src/tools/httpRequest');
    const stub = stubHttps({ status: 200, body: '{"total_count":1}' });
    try {
      const r = await httpRequestTool.execute(
        { url: 'https://api.github.com/search/repositories?q=x', timeout: 5000 },
        {}
      );
      expect(r.success).toBe(true);
      expect(stub.captured.headers['User-Agent']).toMatch(/^khy-OS\//);
    } finally {
      stub.restore();
    }
  });

  test('调用方显式 UA 不被默认值覆盖（大小写不敏感）', async () => {
    const httpRequestTool = require('../../src/tools/httpRequest');
    const stub = stubHttps({ status: 200, body: '{}' });
    try {
      await httpRequestTool.execute(
        { url: 'https://api.github.com/zen', timeout: 5000, headers: { 'user-agent': 'mine/9.9' } },
        {}
      );
      expect(stub.captured.headers['user-agent']).toBe('mine/9.9');
      expect(stub.captured.headers['User-Agent']).toBeUndefined();
    } finally {
      stub.restore();
    }
  });
});

describe('funnel — 工具失败的结构化诊断字段不得被抹平', () => {
  const PROBE = '__t_httpfail_probe';

  beforeAll(() => {
    // 复刻 httpRequest 在 403 分支的真实返回形状（toolErrorCodes.enrich 之后）。
    reg.register({
      name: PROBE,
      description: 'failure-fidelity probe',
      risk: 'low',
      category: 'data',
      isReadOnly: () => true,
      isDestructive: () => false,
      parameters: { type: 'object', properties: {} },
      execute: async () => ({
        success: false,
        code: 'UPSTREAM_ERROR',
        error: 'HTTP 403 Forbidden',
        content: 'Request forbidden by administrative rules. Please make sure your request has a User-Agent header',
        status: 403,
        headers: { 'content-type': 'text/plain' },
        body: 'Request forbidden by administrative rules. Please make sure your request has a User-Agent header',
        meta: { url: 'https://api.github.com/x', method: 'GET' },
        errorClass: 'UNKNOWN',
        retryable: false,
      }),
    });
  });

  test('status / body / content / code / errorClass / retryable 全部活着', async () => {
    const r = await tc.executeTool(PROBE, {}, {});
    expect(r.success).toBe(false);
    // 上层仍给出结构化 ToolError（向后兼容的形状不动）。
    expect(r.error && r.error.code).toBe('EXECUTION_ERROR');
    expect(r.error.message).toBe('HTTP 403 Forbidden');
    // 但工具自己拿到的诊断信息必须原样带过来。
    expect(r.status).toBe(403);
    expect(r.code).toBe('UPSTREAM_ERROR');
    expect(r.errorClass).toBe('UNKNOWN');
    expect(r.retryable).toBe(false);
    expect(r.body).toMatch(/User-Agent header/);
    expect(r.content).toMatch(/User-Agent header/);
    expect(r.meta && r.meta.url).toBe('https://api.github.com/x');
  });

  test('不带这些字段的工具：形状零新增键', async () => {
    const PLAIN = '__t_plainfail_probe';
    reg.register({
      name: PLAIN,
      description: 'plain failure probe',
      risk: 'low',
      category: 'data',
      isReadOnly: () => true,
      isDestructive: () => false,
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ success: false, error: 'boom' }),
    });
    const r = await tc.executeTool(PLAIN, {}, {});
    expect(r.success).toBe(false);
    // 本次修复新增搬运的键，在工具压根没给时一个都不出现（零假阳性底线）。
    for (const k of ['code', 'status', 'body', 'meta', 'depId', 'errorClass', 'retryable']) {
      expect(Object.prototype.hasOwnProperty.call(r, k)).toBe(false);
    }
  });
});
