# 阶段 0 冒烟基线（BASELINE）

生成日期：2026-12-21

## 环境说明

- 平台：Windows 本机
- 分支：`chore/monorepo-restructure`
- 基线 tag：`pre-restructure`
- 根 `.aiignore` 与 AGENTS 读取约束提交：`ad289178e`
- 冒烟补跑日期：2026-12-21（修正 npm 调用后重跑，见「说明」）
- 最终统计：pass 7 项 / fail 1 项 / no-baseline 2 项（共 10 项）

## 冒烟汇总表

| 端/检查 | 命令 | 退出码 | 结果 | 输出摘要 |
|---|---|---|---|---|
| backend: version-sync | `node core/scripts/ci/check-version-sync.js` | 0 | pass | 三条版本轨道（1.3.3 / 1.6.5 / 0.1.0）全部通过；stderr 有 4 条 bundle stale WARNING |
| backend: test:node | `npm --prefix core/runtime/node/backend run test:node` | null | no-baseline | node 执行超时（1800000ms） |
| ai-backend: start + /api/health 探活 | `node server.js (core/runtime/node/ai-backend) 后探活 http://127.0.0.1:<port>/api/health` | 0 | pass | HEALTH status=200 port=9090，/api/health 返回 status=ok |
| web: ai-frontend build | `npm --prefix web/ai-frontend run build` | 0 | pass | built in 24.17s；stderr 有 2 条 Rollup `#__PURE__` 注释提示 |
| desktop: typecheck | `npm --prefix desktop run typecheck` | 0 | pass | 类型检查：既有 4 条 / 实际 4 条，无新增错误 |
| khyquant: build | `npm --prefix core/delivery/channel/khyquant/frontend run build` | 0 | pass | 构建输出尾部为 `9.js`；stderr 有 2 条 Rollup 注释提示与 chunks > 600 kB 警告 |
| mobile: flutter analyze | `flutter analyze apk/khy-os-client-app` | null | no-baseline | flutter 进程无法启动（ENOENT） |
| repo: check:layout | `npm run check:layout` | 1 | fail | entry-buffer 超出基线（基线 2463，实测 2480） |
| repo: check:structure-lock | `npm run check:structure-lock` | 0 | pass | DRIFT 2 处（.pytest_cache、.aiignore），S1 观察者档 |
| repo: check:hygiene | `npm run check:hygiene` | 0 | pass | S1，findings count 3（shadow-dir-subtree、2 个 tmp-name） |

统计：pass 7 项 / fail 1 项 / no-baseline 2 项（共 10 项）。

## 各检查输出摘要

> 注：summary 中的 `\u001b[...]` 为原 JSON 转义文本（ANSI 控制序列的转义写法），按原样保留；换行按原 summary 展开。

### backend: version-sync

```
Main package version: 1.3.3
AI-backend ecosystem version: 1.6.5
Browser UI shared package version: 0.1.0

core/runtime/substrate/platform/khy_platform/__init__.py: <dynamic from pyproject.toml>
All version sync checks passed.

--- stderr ---
[bundle] WARNING: core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs is stale: bundle 2026-12-21T03:32:38.760Z, source 2026-12-21T08:11:07.047Z; set KHY_BUNDLE_STRICT=1 to fail instead
[bundle] WARNING: core/works/ship/npm/bundled/runtime/khy/bundle.mjs is stale: bundle 2026-12-21T03:32:38.760Z, source 2026-12-21T08:11:07.047Z; set KHY_BUNDLE_STRICT=1 to fail instead
[bundle] WARNING: core/entries/executables/modules/khy/bundle.mjs is stale: bundle 2026-12-21T03:32:38.760Z, source 2026-12-21T08:11:07.047Z; set KHY_BUNDLE_STRICT=1 to fail instead
[bundle] WARNING: core/entries/pip/build/lib/khy_platform/bundled/runtime/khy/bundle.mjs is stale: bundle 2026-12-21T03:32:38.760Z, source 2026-12-21T08:11:07.047Z; set KHY_BUNDLE_STRICT=1 to fail instead
```

### backend: test:node

```
无法执行或超时：world.run 'node' timed out after 1800000ms. Raise opts.timeoutMs or narrow the work.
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
\u001b[1m\u001b[2m240.57 kB\u001b[22m\u001b[1m\u001b[22m\u001b[2m │ gzip:  78.96 kB\u001b[22m
\u001b[2mdist/\u001b[22m\u001b[36massets/KhyOsTerminal-GKzp0N3G.js               \u001b[39m\u001b[1m\u001b[2m297.75 kB\u001b[22m\u001b[1m\u001b[22m\u001b[2m │ gzip:  75.83 kB\u001b[22m
\u001b[2mdist/\u001b[22m\u001b[36massets/element-plus-CfkHF1f5.js                \u001b[39m\u001b[1m\u001b[2m905.67 kB\u001b[22m\u001b[1m\u001b[22m\u001b[2m │ gzip: 294.05 kB\u001b[22m
\u001b[32m✓ built in 24.17s\u001b[39m

--- stderr ---
../../../../node_modules/.pnpm/@vueuse+core@14.3.0_vue@3.5.41_typescript@6.0.3_/node_modules/@vueuse/core/dist/index.js (3362:0): A comment

"/* #__PURE__ */"

in "../../../../node_modules/.pnpm/@vueuse+core@14.3.0_vue@3.5.41_typescript@6.0.3_/node_modules/@vueuse/core/dist/index.js" contains an annotation that Rollup cannot interpret due to the position of the comment. The comment will be removed to avoid issues.
../../../../node_modules/.pnpm/@vueuse+core@14.3.0_vue@3.5.41_typescript@6.0.3_/node_modules/@vueuse/core/dist/index.js (5780:22): A comment

"/* #__PURE__ */"

in "../../../../node_modules/.pnpm/@vueuse+core@14.3.0_vue@3.5.41_typescript@6.0.3_/node_modules/@vueuse/core/dist/index.js" contains an annotation that Rollup cannot interpret due to the position of the comment. The comment will be removed to avoid issues.
```

### desktop: typecheck

```

> khyos-desktop@0.1.1 typecheck
> node core/scripts/check/typecheck-baseline.cjs

类型检查：既有 4 条 / 实际 4 条
无新增错误。
```

### khyquant: build

```
9.js

--- stderr ---
../../../../node_modules/.pnpm/@vueuse+core@14.3.0_vue@3.5.41_typescript@6.0.3_/node_modules/@vueuse/core/dist/index.js (3362:0): A comment

"/* #__PURE__ */"

in "../../../../node_modules/.pnpm/@vueuse+core@14.3.0_vue@3.5.41_typescript@6.0.3_/node_modules/@vueuse/core/dist/index.js" contains an annotation that Rollup cannot interpret due to the position of the comment. The comment will be removed to avoid issues.
../../../../node_modules/.pnpm/@vueuse+core@14.3.0_vue@3.5.41_typescript@6.0.3_/node_modules/@vueuse/core/dist/index.js (5780:22): A comment

"/* #__PURE__ */"

in "../../../../node_modules/.pnpm/@vueuse+core@14.3.0_vue@3.5.41_typescript@6.0.3_/node_modules/@vueuse/core/dist/index.js" contains an annotation that Rollup cannot interpret due to the position of the comment. The comment will be removed to avoid issues.
\u001b[33m
(!) Some chunks are larger than 600 kB after minification. Consider:
- Using dynamic import() to code-split the application
- Use build.rollupOptions.output.manualChunks to improve chunking: https://rollupjs.org/configuration-options/#output-manualchunks
- Adjust chunk size limit for this warning via build.chunkSizeWarningLimit.\u001b[39m
```

### mobile: flutter analyze

```
无法执行或超时：world.run 'flutter' did not run to completion (spawn_error): spawn flutter ENOENT
```

### repo: check:layout

```
index.test.js（5-3-1 §3 功能单元含测试 / [RESEARCH-018] §2.3「*.test.js 与源同目录」） | core/runtime/node/backend/src/services/domain/backup/diskCleanup/junkCatalog.js 缺 junkCatalog.test.js（5-3-1 §3 功能单元含测试 / [RESEARCH-018] §2.3「*.test.js 与源同目录」）
 - [error] (promoted from warning) 2480 处入口缓冲缺件（manifest-missing 265 处，promotion-incomplete 2215 处；判据 [RESEARCH-018] §4 C-5，范围取 DOMAIN-DEPS.json 的 _entry_buffer.coreDomains）。 (id: entry-buffer)
   核心域实测 3261 个源文件，其中 2996 个已有可用记录。降法只有两种：给单元补一份 khy.module.json（覆盖其下所有文件，一次降多处），或让 staged 单元补齐晋级判据。首例：core/runtime/boot/kernel/bridge/index.js 无生命周期记录：从所在目录到 core/runtime/boot/kernel 边界内找不到 khy.module.json（5-3-1 §4「新代码禁直写核心域」/ [RESEARCH-018] §4 C-5「核心域内新文件必须带 lifecycle: staged→stable 记录」） | core/runtime/boot/kernel/bridge/khy-agent-run.js 无生命周期记录：从所在目录到 core/runtime/boot/kernel 边界内找不到 khy.module.json（5-3-1 §4「新代码禁直写核心域」/ [RESEARCH-018] §4 C-5「核心域内新文件必须带 lifecycle: staged→stable 记录」） | core/runtime/boot/kernel/bridge/khy-agent.js 无生命周期记录：从所在目录到 core/runtime/boot/kernel 边界内找不到 khy.module.json（5-3-1 §4「新代码禁直写核心域」/ [RESEARCH-018] §4 C-5「核心域内新文件必须带 lifecycle: staged→stable 记录」）

--- stderr ---
check-repo-layout: entry-buffer 超出基线（基线 2463，实测 2480）—— 只允许下降。
  修掉新增违规，或在确有正当理由时用 --update-baseline 显式下调/记录。
```

### repo: check:structure-lock

```

> check:structure-lock
> node core/scripts/ci/check-structure-lock.js

[structure-lock] S1 观察者档（恒 exit 0，不阻断）· 基线 docs/10_规范/registry/STRUCTURE-LOCK.json（version=4 lockedAt=2026-11-22T00:00:00.000Z）
[structure-lock] 判据 = 清单快照 diff（kind: structure-drift）· 豁免：.git / 生成物目录 / 机器本地工具家
[structure-lock] DRIFT：2 处未授权结构变更
  [structure-drift] 新增未登记 .pytest_cache — 根目录出现快照外条目：.pytest_cache（未授权的结构变更）
  [structure-drift] 新增未登记 .aiignore — 根目录出现快照外条目：.aiignore（未授权的结构变更）
[structure-lock] 未授权的结构变更。确认后请更新 docs/10_规范/registry/STRUCTURE-LOCK.json（version+1）并在提交信息加 structure-lock-approved-by: <批准人>
[structure-lock] structure-lock-drift-count=2
```

### repo: check:hygiene

```

> check:hygiene
> node core/scripts/ci/check-litter.js

{
  "stage": "S1",
  "root": "Khyaihub",
  "count": 3,
  "findings": [
    {
      "kind": "shadow-dir-subtree",
      "path": "core/runtime/substrate/platform/.khy",
      "hint": "B8 影子数据家（子目录面），写入方应走 utils/dataHome 解析器"
    },
    {
      "kind": "tmp-name",
      "path": ".workbuddy/tmp_dangling_names.json",
      "hint": "临时名文件应落 T4-transient/tmp/"
    },
    {
      "kind": "tmp-name",
      "path": ".workbuddy/tmp_dangling_refs.json",
      "hint": "临时名文件应落 T4-transient/tmp/"
    }
  ]
}
```

## 无基线项及原因

以下 2 项未取得冒烟基线（退出码 `null`，状态 `no-baseline`）：

| 项 | 原因 |
|---|---|
| mobile: flutter analyze | `flutter` 可执行文件找不到：`spawn flutter ENOENT`（flutter 仍不可用） |
| backend: test:node | 补跑时 `node` 执行超时：`world.run 'node' timed out after 1800000ms. Raise opts.timeoutMs or narrow the work.`（npm 调用已修正，不再是 ENOENT） |

## 失败项及原因

| 项 | 原因 |
|---|---|
| repo: check:layout | 退出码 1：`entry-buffer 超出基线（基线 2463，实测 2480）—— 只允许下降`（2480 处入口缓冲缺件：manifest-missing 265 处、promotion-incomplete 2215 处） |

## 说明

- 以上均为只读冒烟结果，未做任何修复；表中命令与输出摘要直接引用最终 SMOKES 记录，未作改写或补造。
- **npm 调用修正**：首轮在 Windows 上直接 `spawn 'npm'` 得到 ENOENT（本机 npm 以 `npm.cmd` / `npm-cli.js` 形式存在，无扩展名的 `npm` 是不可执行 shell 脚本）；补跑改为 `node -e` 调 `node_modules/npm/bin/npm-cli.js` 执行 7 项 npm 依赖检查。
- **补跑日期**：2026-12-21。补跑后最终计数为 pass 7 项 / fail 1 项 / no-baseline 2 项。
- `flutter analyze` 仍不可用（`spawn flutter ENOENT`），保持 no-baseline。
- `backend: test:node` 在 npm 调用修正后可启动，但补跑中超时（1800000ms），仍记 no-baseline。
