<!-- khy-metadata:auto khy-metadata/4 fingerprint=004c2c6a6ab186c3 -->
<!-- 本文件由 khy 机械生成，可被 `khy metadata refresh` 安全覆盖。删除上面这行标记即视为人工接管，刷新将不再覆盖本文件。 -->
# MAP — Khyaihub 骨架与导航

> 由 khy 自动生成的可维护性种子文档（无需 AI 即可据此维护）。配套 `core/works/record/ai/CONTEXT.yaml`（契约/符号）`core/works/record/ai/GUARDS.md`（红线/无AI维护指南）。
> 人工语义层：`core/works/record/ai/READING-GUIDE.md`（分层图 / 三条链路 / 阅读路线 / 任务反查表）。本文件回答「有什么」，它回答「为什么、读哪个」。
> 本文为确定性扫描产物：目录职责按约定推断，入口/构建命令来自 manifest，符号清单来自轻量正则。带 `TODO(人工)` 处需维护者补全意图。
> 扫描窗口：12177 个文件（上限 20000）。

## 技术栈
`node` · `monorepo` · `python` · `docker` · `docker-compose`

## 核心入口点
- `runtime/substrate/platform/packages/shared/src/index.js` (node-main, workspace:@khy/shared#main)
- `runtime/substrate/platform/packages/core/src/contracts/index.js` (node-main, workspace:@khy/core#main)
- `runtime/substrate/platform/packages/ui-shared/src/index.js` (node-main, workspace:@khy/ui-shared#main)
- `runtime/substrate/platform/packages/plugin-sdk/index.js` (node-main, workspace:@khy/plugin-sdk#main)
- `runtime/node/backend/server.js` (node-main, workspace:khy-os-backend#main)
- `runtime/node/backend/bin/khy.js` (cli-bin, workspace:khy-os-backend bin:khyquant)
- `runtime/node/backend/bin/khy.js` (cli-bin, workspace:khy-os-backend bin:khy-os)
- `runtime/node/backend/bin/khy.js` (cli-bin, workspace:khy-os-backend bin:khy)
- `runtime/node/ai-backend/server.js` (node-main, workspace:khy-ai-backend#main)
- `delivery/channel/web/provider-hub/dist/main/index.js` (node-main, workspace:khy-provider-hub#main)
- `delivery/extension/tools/khy-markdown/khyos-md-bridge.js` (node-main, workspace:khyos-markdown#main)
- `delivery/extension/tools/khy-markdown/khyos-md-bridge.js` (cli-bin, workspace:khyos-markdown bin:khyos-markdown)

## 分层视图（L0–L6）

```mermaid
flowchart LR
  N0["L0 内核<br/>runtime/boot/kernel"]
  N1["L1 Python 启动层<br/>runtime/substrate/platform"]
  N2["L2 Node 运行时<br/>runtime/node"]
  N3["L3 平台应用<br/>apps"]
  N4["L4 垂直应用<br/>delivery/channel"]
  N5["L5 扩展<br/>delivery/extension"]
  N6["L6 扩展工具<br/>delivery/extension/tools"]
  N1 --> N2
  N2 --> N3
  N2 --> N4
  N2 --> N5
  N5 --> N6
```
> 依赖方向自上而下；L0 内核独立于应用依赖链。名册真源 `scripts/ci/check-repo-layout.js` 的 `LAYERS`。

## 目录结构与职责
- `apps/` — 多应用（617 文件 / 19.9 MB）
  - `apps/khyos-desktop/`
- `delivery/` — 交付层（L4–L6：垂直应用 / 扩展 / 扩展工具）（1368 文件 / 230.6 MB）
  - `delivery/channel/` — 垂直应用载体（L4）
  - `delivery/extension/` — 扩展与交付工具（L5）
- `docs/` — 文档（2312 文件 / 64.4 MB）
  - `docs/01_INIT_立项/`
  - `docs/02_CONCEPTS_概念入门/`
  - `docs/03_DESIGN_设计/`
  - `docs/04_IMPL_实现/`
  - `docs/05_TEST_测试/`
  - `docs/06_DEPLOY_部署/`
  - `docs/07_OPS_运维/`
  - `docs/08_MGMT_项目管理/`
  - `docs/09_STORY_修仙学AI/`
  - `docs/10_规范/`
  - `docs/11_报告/`
  - `docs/12_模板/`
- `entries/` — 构建产物单一根（LAYOUT-005）（206 文件 / 494.3 MB）
  - `entries/apk-unpack/`
  - `entries/electron/`
  - `entries/executables/`
  - `entries/pip/`
  - `entries/research/`
  - `entries/ruleguard/`
  - `entries/tools/` — 工具
  - `entries/workflow-out/`
- `runtime/` — 运行时层（L0–L2：内核 / Python 启动 / Node 业务）（6537 文件 / 57.5 MB）
  - `runtime/boot/` — 引导层（L0）
  - `runtime/node/` — Node 运行时（L2）
  - `runtime/substrate/` — Python 启动层（L1）
- `scripts/` — 脚本（构建/CI/运维）（581 文件 / 6.2 MB）
  - `scripts/acceptance/`
  - `scripts/admin/`
  - `scripts/backend/` — 后端
  - `scripts/brand/`
  - `scripts/ci/`
  - `scripts/copyright/`
  - `scripts/data/`
  - `scripts/demo/`
  - `scripts/desktop/` — 桌面端
  - `scripts/docs/` — 文档
  - `scripts/evidence/`
  - `scripts/frontend/` — 前端
- `core/vibe_images/` — TODO(人工): 补全顶层目录职责（9 文件 / 16.8 MB）
- `works/` — 工作区（数据 / 记录 / 打包 / 门禁）（516 文件 / 182.1 MB）
  - `core/works/backup/`
  - `core/works/brand/`
  - `core/works/deploy/` — 部署
  - `core/works/design/`
  - `core/works/evidence/`
  - `core/works/market/`
  - `core/works/patches/`
  - `core/works/ship/` — 发布物与打包清单
- 根文件: `.clinerules`, `.dockerignore`, `.editorconfig`, `.env.example`, `.gitattributes`, `.gitignore`, `.npmrc`, `.portable`, `AGENTS.md`, `CHANGELOG.md`, `CLAUDE.md`, `Dockerfile`, `LESSONS.md`, `MANIFEST.in`, `README.md`, `docker-compose.yml`, `fly.staging.toml`, `install-khy.ps1`, `khy-cli.bat`, `khy-env.bat`

## 构建 / 运行 / 测试
- **安装**: `npm install` ; `pip install -e .`
- **测试**: `npm test --workspaces --if-present` ; `pytest`

## 关键文件符号速览
> 导航 teaser（按详略档位裁剪，`KHY_META_DETAIL=brief|standard|full`）。完整逐文件逐符号清单见 `CONTEXT.yaml`。
- `khy.sh` (shell): _无导出符号_
- `portable-setup.sh` (shell): _无导出符号_
- `entries/launch.js` (javascript): fail, printUsage, translate, main
- `scripts/amoo-agentbus-openai.cjs` (javascript): randomHex, encodeFrame, AgentBusClient, connectAgentBus, messageText, buildAmooPrompt, chatWithAmoo, readJsonBody, sendJson, createAmooOpenAiServer, …(+1)
- `scripts/amoo-mitm.cjs` (javascript): parseArgs, runAdbReverse, main, shutdown
- `scripts/check_builtin_keys.py` (python): array_bytes, decode_arrays, iter_source_files, changed_paths, find_apks, scan_blob, main
- `scripts/configure-zcode-amoo-provider.cjs` (javascript): _无导出符号_
- `scripts/findIgnored.js` (javascript): findStandaloneTestFiles
- `scripts/gen_keys.py` (python): keys_file, load_keys, encode, decode, dart_arrays, load_endpoints, camel, _emit, render, check
- `scripts/install-hooks.sh` (shell): _无导出符号_
- `scripts/openclaw-token-proxy.cjs` (javascript): resolveToken, createProxyServer
- `scripts/test-replace.js` (javascript): _无导出符号_
- `scripts/upstream-watchdog.cjs` (javascript): resolveRepoRoot, resolveStateDir, writeJsonAtomic, readJson, probeHttp, isPidAlive, killTree, createWatchdog, snapshot, persist, …(+10)
- `scripts/xiaoyue-openai-proxy.cjs` (javascript): parseAdbDevices, selectAdbSerial, resolveAdbPath, runAdb, finish, ensureGatewayForward, removeGatewayForward, runtimePaths, writeJsonAtomic, readRuntime, …(+20)
- `apps/khyos-desktop/.build_run.cjs` (javascript): _无导出符号_
- `apps/khyos-desktop/.launch_verify.cjs` (javascript): _无导出符号_
- `apps/khyos-desktop/electron.vite.config.ts` (typescript): _无导出符号_
- `apps/khyos-desktop/vite.config.js` (javascript): _无导出符号_
- `apps/khyos-desktop/vite.host.config.ts` (typescript): _无导出符号_
- `apps/khyos-desktop/vite.scheduler.config.ts` (typescript): _无导出符号_
- `entries/research/archer-geo.js` (javascript): creased, v3, hull, cbox, superPts, f, cyl, cylZ, cylX, ring, …(+20)
- `entries/research/engine.js` (javascript): fsMat, Engine, blur
- `entries/research/glsl.js` (javascript): _无导出符号_
- `entries/research/lev-anim.js` (javascript): of, vecCurve, layCurve, get, f, atDist, mid, f, layBody, brP, …(+12)
- `entries/research/lev-body.js` (javascript): ss, gauss, curve, section, scuteH, sculpt, bellyOf, loftBody, place, addV, …(+20)
- `entries/research/lev-mat.js` (javascript): VS, hideMaterial, Geo, addTube, th
- `entries/research/lev-spine.js` (javascript): spineGLSL, Spine, baseQuat, ArcPath
- `entries/research/main.js` (javascript): dept, num3, stateFor, renderState
- `entries/research/materials.js` (javascript): base, mat, celMaterial, overlayMaterial
- `entries/research/passes-env.js` (javascript): _无导出符号_
- `entries/research/render.mjs` (javascript): stamp, log, logOnly, fmtT, pad5, sourceHash, walk, reapOrphan, noteErrors, n, …(+16)
- `entries/research/util.js` (javascript): mulberry32, Rng, clamp, lerp, invLerp, smooth, smoother, easeIn, easeOut, easeInOut, …(+8)
- `scripts/acceptance/amoo-token-pairing.cjs` (javascript): adb, request, saveEvidence, sanitizeCert, sanitizeDescribe, makeCredential, scenarioValid, scenarioInvalid, scenarioUnavailable, scenarioAutoRenew, …(+1)
- `scripts/acceptance/mock-openclaw-upstream.cjs` (javascript): readBody
- `scripts/acceptance/pc-cert-renew-acceptance.cjs` (javascript): adb, request, sanitizeCert, sanitizeDescribe, saveEvidence, ensureForward, readPairCode, makeCredential, signedPost, directSignedPost, …(+9)
- `scripts/admin/_check-credentials.js` (javascript): _无导出符号_
- `scripts/admin/_create-admin.js` (javascript): main
- `scripts/admin/_del-creds.js` (javascript): _无导出符号_
- `core/works/brand/khy-brand-geometry.js` (javascript): f, polar, a, orient, toPath, ringBladePaths, kSlotPaths, corePath, markParts
- `core/works/brand/khy-brand-wordmark.js` (javascript): _无导出符号_
- `apps/khyos-desktop/dist-ts/electron.vite.config.d.ts` (typescript): _无导出符号_
- `apps/khyos-desktop/dist-ts/electron.vite.config.js` (javascript): _无导出符号_
- `apps/khyos-desktop/docs/extract_asar.py` (python): extract_dir
- `apps/khyos-desktop/docs/parse_asar.py` (python): _无导出符号_
- `apps/khyos-desktop/docs/search_all_js.py` (python): _无导出符号_
- `apps/khyos-desktop/docs/search_complete.py` (python): _无导出符号_
- `apps/khyos-desktop/docs/search_context.cjs` (javascript): _无导出符号_
- `apps/khyos-desktop/docs/search_css.py` (python): _无导出符号_
- …其余 72 个文件的符号见 `CONTEXT.yaml`（完整逐文件清单）。

