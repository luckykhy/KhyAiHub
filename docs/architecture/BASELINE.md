# 阶段 0 冒烟基线（BASELINE）

生成日期：2026-12-21

## 环境说明

- 平台：Windows 本机
- 分支：`chore/monorepo-restructure`
- 基线 tag：`pre-restructure`
- 根 `.aiignore` 与 AGENTS 读取约束提交：`ad289178e`
- 冒烟后工作树未提交项：0

## 冒烟汇总表

| 端/检查 | 命令 | 退出码 | 结果 | 输出摘要 |
|---|---|---|---|---|
| backend: version-sync | `node scripts/ci/check-version-sync.js` | 0 | pass | 三条版本轨道（1.3.3 / 1.6.5 / 0.1.0）全部通过；stderr 有 4 条 bundle stale WARNING |
| backend: test:node | `npm --prefix runtime/node/backend run test:node` | null | no-baseline | npm 进程无法启动（ENOENT） |
| ai-backend: start + /api/health 探活 | `node server.js (runtime/node/ai-backend) 后探活 http://127.0.0.1:<port>/api/health` | 0 | pass | HEALTH status=200 port=9090，/api/health 返回 status=ok |
| web: ai-frontend build | `npm --prefix delivery/channel/web/ai-frontend run build` | null | no-baseline | npm 进程无法启动（ENOENT） |
| desktop: typecheck | `npm --prefix apps/khyos-desktop run typecheck` | null | no-baseline | npm 进程无法启动（ENOENT） |
| khyquant: build | `npm --prefix delivery/channel/khyquant/frontend run build` | null | no-baseline | npm 进程无法启动（ENOENT） |
| mobile: flutter analyze | `flutter analyze delivery/channel/mobile/khy-os-client-app` | null | no-baseline | flutter 进程无法启动（ENOENT） |
| repo: check:layout | `npm run check:layout` | null | no-baseline | npm 进程无法启动（ENOENT） |
| repo: check:structure-lock | `npm run check:structure-lock` | null | no-baseline | npm 进程无法启动（ENOENT） |
| repo: check:hygiene | `npm run check:hygiene` | null | no-baseline | npm 进程无法启动（ENOENT） |

统计：pass 2 项 / fail 0 项 / no-baseline 8 项（共 10 项）。

## 各检查输出摘要

### backend: version-sync

```
Main package version: 1.3.3
AI-backend ecosystem version: 1.6.5
Browser UI shared package version: 0.1.0

runtime/substrate/platform/khy_platform/__init__.py: <dynamic from pyproject.toml>
All version sync checks passed.

--- stderr ---
[bundle] WARNING: runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs is stale: bundle 2026-12-21T03:32:38.760Z, source 2026-12-21T08:11:07.047Z; set KHY_BUNDLE_STRICT=1 to fail instead
[bundle] WARNING: works/ship/npm/bundled/runtime/khy/bundle.mjs is stale: bundle 2026-12-21T03:32:38.760Z, source 2026-12-21T08:11:07.047Z; set KHY_BUNDLE_STRICT=1 to fail instead
[bundle] WARNING: entries/executables/modules/khy/bundle.mjs is stale: bundle 2026-12-21T03:32:38.760Z, source 2026-12-21T08:11:07.047Z; set KHY_BUNDLE_STRICT=1 to fail instead
[bundle] WARNING: entries/pip/build/lib/khy_platform/bundled/runtime/khy/bundle.mjs is stale: bundle 2026-12-21T03:32:38.760Z, source 2026-12-21T08:11:07.047Z; set KHY_BUNDLE_STRICT=1 to fail instead
```

### backend: test:node

```
无法执行或超时：world.run 'npm' did not run to completion (spawn_error): spawn D:\Portable\2-tools\agent\nodejs-runtime\npm ENOENT
```

### ai-backend: start + /api/health 探活

```
SMOKE_RESULT HEALTH status=200 port=9090 body={"success":true,"data":{"status":"ok","uptime":197.6524036,"serverUptime":197434,"port":9090,"sessions":0,"version":"1.3.3"}}
--- child output tail ---
  [OK] Database connected

  ╔══════════════════════════════════════╗
  ║   KHY AI Management Backend          ║
  ║   Running on port 9090              ║
  ║   Bound to 0.0.0.0              ║
  ╚══════════════════════════════════════╝

  Health:   http://localhost:9090/api/health
  Gateway:  http://localhost:9090/api/ai-gateway/status
  LAN:      9090/tcp 放行后,其他机器可 http://<本机IP>:9090/api/auth/login

  [OK] WebSocket enabled on /ws

```

### web: ai-frontend build

```
无法执行或超时：world.run 'npm' did not run to completion (spawn_error): spawn D:\Portable\2-tools\agent\nodejs-runtime\npm ENOENT
```

### desktop: typecheck

```
无法执行或超时：world.run 'npm' did not run to completion (spawn_error): spawn D:\Portable\2-tools\agent\nodejs-runtime\npm ENOENT
```

### khyquant: build

```
无法执行或超时：world.run 'npm' did not run to completion (spawn_error): spawn D:\Portable\2-tools\agent\nodejs-runtime\npm ENOENT
```

### mobile: flutter analyze

```
无法执行或超时：world.run 'flutter' did not run to completion (spawn_error): spawn flutter ENOENT
```

### repo: check:layout

```
无法执行或超时：world.run 'npm' did not run to completion (spawn_error): spawn D:\Portable\2-tools\agent\nodejs-runtime\npm ENOENT
```

### repo: check:structure-lock

```
无法执行或超时：world.run 'npm' did not run to completion (spawn_error): spawn D:\Portable\2-tools\agent\nodejs-runtime\npm ENOENT
```

### repo: check:hygiene

```
无法执行或超时：world.run 'npm' did not run to completion (spawn_error): spawn D:\Portable\2-tools\agent\nodejs-runtime\npm ENOENT
```

## 无基线项及原因

以下 8 项未能取得冒烟基线（退出码 `null`，状态 `no-baseline`），原因均来自命令启动失败（`spawn_error`），不是检查本身判红或代码失败：

| 项 | 原因 |
|---|---|
| backend: test:node | `npm` 可执行文件找不到：`spawn D:\Portable\2-tools\agent\nodejs-runtime\npm ENOENT` |
| web: ai-frontend build | 同上（`npm` ENOENT） |
| desktop: typecheck | 同上（`npm` ENOENT） |
| khyquant: build | 同上（`npm` ENOENT） |
| mobile: flutter analyze | `flutter` 可执行文件找不到：`spawn flutter ENOENT` |
| repo: check:layout | 同上（`npm` ENOENT） |
| repo: check:structure-lock | 同上（`npm` ENOENT） |
| repo: check:hygiene | 同上（`npm` ENOENT） |

## 说明

- 以上均为只读冒烟结果，未做任何修复；表中命令与输出摘要直接引用冒烟记录，未作改写或补造。
- 取得基线（pass）的 2 项：`backend: version-sync`、`ai-backend: start + /api/health 探活`。
- 无 `fail` 项。
