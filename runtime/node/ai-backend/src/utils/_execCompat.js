'use strict';

/**
 * _execCompat.js — execSync 的非阻塞等价垫片(ai-backend 版)。
 *
 * 为什么要它:同步 execSync 在子进程运行期间**冻结整个事件循环**——ai-backend 是
 * HTTP 服务,冻结即所有请求(/api/health、网关、WebSocket)停摆;单条 30s 命令就是
 * 30s 服务不可用,git clone 这类无上限命令更是无限期停摆。backend 侧
 * (`backend/src/tools/_execCompat.js`)已用异步 exec 根治同类问题:输出/退出码/抛错
 * 字段与 execSync **逐字节同形**,调用方 try/catch(`err.status===1` 等)零改动。
 * 本文件是同一方案向 ai-backend 的移植,差异仅两点:
 *   1. 不接 flagRegistry(ai-backend 无此模块),门控退化为纯 env 判定——与
 *      gateway/tlsSidecar/index.js 复刻 backend 默认语义的做法一致;
 *   2. 门控+回退收拢在 execCompat 单一入口,调用方不再逐点分支(backend 是每工具
 *      自行 `isNonBlockingExecEnabled() ? execAsync : execSync`,九个调用点重复九次)。
 *
 * 契约(execSync 同形):
 *   成功(退出码 0)→ resolve stdout(未指定 encoding 时为 Buffer,与 execSync 同;
 *   指定 encoding 如 'utf-8' 则为 string)。
 *   失败(非 0 退出 / 信号 / 超时)→ reject Error,带 execSync 同名字段:
 *   `.status`(退出码,数字或 null)、`.signal`、`.stdout`、`.stderr`、`.message`。
 *
 * 门控:KHY_EXEC_NONBLOCKING 默认 on;设 0/false/off/no → 逐字节回退旧 execSync
 * 路径(回滚逃生门,与 backend 同一开关语义)。
 */

const { exec, execSync } = require('child_process');

const OFF_VALUES = ['0', 'false', 'off', 'no'];

// 未显式传 timeout 时的兜底。本垫片存在的全部意义是「子进程永不无界」,
// 调用方漏传 timeout 时补默认上限,不允许静默放行为无限等待。
const DEFAULT_TIMEOUT_MS = 30000;

function isNonBlockingExecEnabled(env) {
  const e = env || process.env;
  const raw = e.KHY_EXEC_NONBLOCKING;
  if (raw === undefined || raw === null) {
    return true;
  }
  return !OFF_VALUES.includes(String(raw).trim().toLowerCase());
}

function normalizeOptions(options) {
  const opts = options ? { ...options } : {};
  if (opts.timeout === undefined) {
    opts.timeout = DEFAULT_TIMEOUT_MS;
  }
  // execSync 未指定 encoding 时返回 Buffer(raw bytes),而 exec 默认返回 string;
  // 补 'buffer' 让两条路径逐字节同形。
  if (opts.encoding === undefined) {
    opts.encoding = 'buffer';
  }
  return opts;
}

/**
 * execSync 的非阻塞等价物。返回值/抛错形状与 execSync 同形,只是**不阻塞事件循环**。
 */
function execAsync(command, options) {
  const opts = normalizeOptions(options);
  return new Promise((resolve, reject) => {
    // exec 的回调:err 为 null → 成功;否则 err 带 .code(退出码)/.signal/.killed。
    exec(command, opts, (err, stdout, stderr) => {
      if (!err) {
        resolve(stdout);
        return;
      }
      // 归一成 execSync 同形的 Error:退出码字段名从 exec 的 `code` 映射到 `status`,
      // 补齐 stdout/stderr,让调用方 `err.status===1` 等分支零改动复用。
      try {
        if (err.status === undefined) {
          err.status = typeof err.code === 'number' ? err.code : null;
        }
        if (err.stdout === undefined) {
          err.stdout = stdout;
        }
        if (err.stderr === undefined) {
          err.stderr = stderr;
        }
      } catch {
        /* 防呆:归一失败也照常 reject 原 err */
      }
      reject(err);
    });
  });
}

/**
 * execSync 的 drop-in:恒返回 Promise<Buffer|string>。
 * 门控开(KHY_EXEC_NONBLOCKING 默认)→ execAsync 非阻塞;
 * 关 → 同步 execSync 逐字节回退旧行为(含相同 timeout 语义)。
 */
function execCompat(command, options) {
  if (isNonBlockingExecEnabled()) {
    return execAsync(command, options);
  }
  return Promise.resolve(execSync(command, normalizeOptions(options)));
}

module.exports = { execCompat, isNonBlockingExecEnabled };
