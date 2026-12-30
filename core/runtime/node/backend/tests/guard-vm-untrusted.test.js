'use strict';

// 守卫(用户整改要求 #2):backend/src/tools/** 与 ai-backend/src/** 禁止出现
// 新的 node:vm 直跑路径。vm 不是安全机制(Node 官方文档),模型生成的代码一律走
// services/tool/toolSandbox.js 的 sandboxedJsIsolated(分层:OS 沙箱 → 权限子进程
// → KHY_VM_FALLBACK 白名单降级)。新增白名单条目前,先在 toolSandbox 层落地。

const fs = require('fs');
const path = require('path');

const BACKEND_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(BACKEND_ROOT, '..', '..', '..');
const SCAN_ROOTS = [
  path.join(BACKEND_ROOT, 'src', 'tools'),
  path.join(REPO_ROOT, 'runtime', 'node', 'ai-backend', 'src'),
];

// 已裁定例外:tools/executeCode.js 的 CHILD_RUNNER 是**字符串形态**的子进程内
// runner —— 它在 `node --permission` 无授权子进程里执行,进程边界由 Permission
// Model 提供,不是宿主进程内的 vm 直跑。ai-backend/src 无任何例外。
const ALLOWLIST = new Set([path.join('src', 'tools', 'executeCode.js')]);

const VM_RE = /require\s*\(\s*['"](node:)?vm['"]\s*\)|from\s+['"](node:)?vm['"]/;

function scan(dir, hits) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) {
      continue;
    }
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      scan(full, hits);
    } else if (/\.(js|cjs|mjs|ts)$/.test(e.name)) {
      const src = fs.readFileSync(full, 'utf8');
      src.split('\n').forEach((line, i) => {
        if (VM_RE.test(line)) {
          hits.push({ file: full, line: i + 1, text: line.trim().slice(0, 160) });
        }
      });
    }
  }
}

describe('guard: no new direct node:vm execution path for untrusted code', () => {
  it('backend/src/tools and ai-backend/src stay vm-clean outside the allowlist', () => {
    const hits = [];
    for (const root of SCAN_ROOTS) {
      scan(root, hits);
    }
    const violations = hits.filter((h) => {
      const rel = path.relative(BACKEND_ROOT, h.file);
      return !ALLOWLIST.has(rel);
    });

    // 守卫自身不得静默空跑:白名单例外必须真实被扫到。
    const allowlistedSeen = hits.filter((h) => ALLOWLIST.has(path.relative(BACKEND_ROOT, h.file)));
    expect(allowlistedSeen.length).toBeGreaterThan(0);

    if (violations.length > 0) {
      const listing = violations
        .map((v) => `  ${path.relative(REPO_ROOT, v.file)}:${v.line}  ${v.text}`)
        .join('\n');
      throw new Error(
        '发现新的 node:vm 直跑路径(不可信代码禁止在进程内 vm 执行):\n' +
          listing +
          '\n  → 改走 services/tool/toolSandbox.js 的 sandboxedJsIsolated();' +
          '\n    确需新增白名单,先在 toolSandbox 层落地并在 ALLOWLIST 写明理由'
      );
    }
    expect(violations).toEqual([]);
  });
});
