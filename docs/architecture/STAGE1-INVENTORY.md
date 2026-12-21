# 阶段 1 未跟踪目录盘点清单（STAGE1-INVENTORY）

生成日期：2026-12-21

> 本轮只列不执行：仅新增/更新本清单与 `PROGRESS.md`，不移动、不删除、不改写任何未跟踪文件，也不触碰外部并行改动文件。

## 1. 环境事实

| 项 | 值 |
|---|---|
| 分支 | `chore/monorepo-restructure`（`git branch --show-current` 实测） |
| 基线 tag | `pre-restructure`（`git tag -l` 实测） |
| 日期 | 2026-12-21 |
| cwd | `D:\Portable\1-code\Khyaihub` |
| dataHomeInfo.KHY_DATA_HOME | `null` |
| envKhyDataHome | `null` |
| dataHomeInfo.getDataHome | `D:\.khy-project` |
| dataHomeInfo.getProjectDataHome | `D:\.khy-project` |
| dataHomeInfo.getBaseHome | `D:\Portable\1-code\Khyaihub\works\data\khy\T1-domains\base` |
| worksGateOk | `false` |

### 当前工作树未提交文件（来自 gitDirtyParallel）

以下 6 个文件为**外部并行改动**，不归本工作流：本工作流不触碰、不清理、不暂存、不提交（`git status --porcelain` 实测同样只列出这 6 项）：

```text
 M runtime/node/backend/src/cli/tui/AGENTS.md
 M runtime/node/backend/src/cli/tui/app.js
 M runtime/node/backend/src/cli/tui/ink-components/App.js
 M runtime/node/backend/src/cli/tui/ink-components/useAppSessionState.js
 M runtime/node/backend/src/utils/terminal/mouseButtons.js
 M runtime/node/backend/tests/cli/tui/mouseButtons.test.js
```

## 2. 完整清单表（全部 43 项，按 bytes 降序）

- 体积换算：1 MB = 1,048,576 bytes，保留 1 位小数，全部由 `items[].bytes` 计算。
- 合计：**43 项 / 23,050.3 MB / 168,522 文件**（bytes 合计 24,169,948,604）。
- 忽略情况：`ignored=true` 33 项（tracked 均为 0）；`ignored=false` 10 项（tracked 合计 104）。

| 路径 | kind | 体积(MB) | 文件数 | git 是否忽略(rule) | tracked（含 git 跟踪文件数） | 处置建议 |
|---|---|---:|---:|---|---:|---|
| `delivery/channel/mobile/khy-os-client-app/build` | dir | 16205.3 | 11112 | 是 · `delivery/channel/mobile/khy-os-client-app/.gitignore:33:/build/ → delivery/channel/mobile/khy-os-client-app/build` | 0 | 可隔离（批次 A） |
| `works/data` | dir | 2134.6 | 69997 | 是 · `.gitignore:382:works/data/ → works/data` | 0 | 跳过（works/data；按规则不动） |
| `delivery/channel/mobile/khy-os-client-app/android/app/.cxx` | dir | 1289.4 | 1828 | 是 · `delivery/channel/mobile/khy-os-client-app/android/.gitignore:8:.cxx/ → delivery/channel/mobile/khy-os-client-app/android/app/.cxx` | 0 | 可隔离（批次 A） |
| `delivery/channel/mobile/khy-os-client-app/.dart_tool` | dir | 982.3 | 404 | 是 · `delivery/channel/mobile/khy-os-client-app/.gitignore:29:.dart_tool/ → delivery/channel/mobile/khy-os-client-app/.dart_tool` | 0 | 可隔离（批次 A） |
| `node_modules` | dir | 614.1 | 62576 | 是 · `.gitignore:2:node_modules/ → node_modules` | 0 | 可隔离（批次 E；建议最后并单独确认） |
| `apps/khyos-desktop/node_modules` | dir | 573.6 | 18302 | 是 · `apps/khyos-desktop/.gitignore:2:node_modules/ → apps/khyos-desktop/node_modules` | 0 | 可隔离（批次 E；建议最后并单独确认） |
| `dist` | dir | 434.8 | 8 | 是 · `.gitignore:9:dist/ → dist` | 0 | 可隔离（批次 C） |
| `entries/electron` | dir | 418.5 | 96 | 是 · `.gitignore:310:entries/* → entries/electron` | 0 | 可隔离（批次 B） |
| `delivery/channel/web/ai-frontend/node_modules` | dir | 79.3 | 1145 | 是 · `delivery/channel/web/ai-frontend/.gitignore:10:node_modules → delivery/channel/web/ai-frontend/node_modules` | 0 | 可隔离（批次 E；建议最后并单独确认） |
| `entries/pip` | dir | 69.7 | 27 | 是 · `.gitignore:310:entries/* → entries/pip` | 0 | 可隔离（批次 B） |
| `apps/khyos-desktop/out` | dir | 45.0 | 167 | 是 · `apps/khyos-desktop/.gitignore:5:out/ → apps/khyos-desktop/out` | 0 | 可隔离（批次 D） |
| `delivery/channel/mobile/khy-os-client-app/android/.gradle` | dir | 44.6 | 22 | 是 · `delivery/channel/mobile/khy-os-client-app/android/.gitignore:2:/.gradle → delivery/channel/mobile/khy-os-client-app/android/.gradle` | 0 | 可隔离（批次 A） |
| `.cache` | dir | 39.9 | 180 | 是 · `.gitignore:147:.cache/ → .cache` | 0 | 可隔离（批次 C） |
| `delivery/channel/web/provider-hub/node_modules` | dir | 26.4 | 283 | 是 · `.gitignore:2:node_modules/ → delivery/channel/web/provider-hub/node_modules` | 0 | 可隔离（批次 E；建议最后并单独确认） |
| `entries/executables` | dir | 23.7 | 2 | 是 · `.gitignore:310:entries/* → entries/executables` | 0 | 可隔离（批次 B） |
| `delivery/channel/web/ai-frontend/dist` | dir | 16.8 | 197 | 是 · `delivery/channel/web/ai-frontend/.gitignore:11:dist → delivery/channel/web/ai-frontend/dist` | 0 | 可隔离（未列入 A–E，待确认） |
| `.workbuddy` | dir | 11.2 | 54 | 是 · `.gitignore:368:.workbuddy/ → .workbuddy` | 0 | 可隔离（批次 D） |
| `runtime/boot/kernel/build` | dir | 10.4 | 57 | 是 · `.gitignore:10:build/ → runtime/boot/kernel/build` | 0 | 可隔离（批次 D） |
| `runtime/node/Tools/opencode/config/node_modules` | dir | 9.5 | 1078 | 是 · `runtime/node/Tools/opencode/config/.gitignore:1:node_modules → runtime/node/Tools/opencode/config/node_modules` | 0 | 可隔离（批次 E；建议最后并单独确认） |
| `apps/khyos-desktop/zcode-analysis/unpacked/out` | dir | 6.4 | 7 | 否 · — | 7 | 不可移动（tracked>0） |
| `entries/apk-unpack` | dir | 4.4 | 63 | 否 · — | 63 | 不可移动（tracked>0） |
| `delivery/channel/khyquant/frontend/dist` | dir | 3.3 | 81 | 是 · `.gitignore:9:dist/ → delivery/channel/khyquant/frontend/dist` | 0 | 可隔离（未列入 A–E，待确认） |
| `delivery/channel/khyquant/frontend/node_modules` | dir | 2.7 | 478 | 是 · `.gitignore:2:node_modules/ → delivery/channel/khyquant/frontend/node_modules` | 0 | 可隔离（批次 E；建议最后并单独确认） |
| `.zcode` | dir | 2.4 | 113 | 是 · `.gitignore:495:!.zcode/ → .zcode` | 0 | 可隔离（批次 D；建议流程结束或最后再动） |
| `entries/workflow-out` | dir | 1.3 | 7 | 是 · `.gitignore:310:entries/* → entries/workflow-out` | 0 | 可隔离（批次 B） |
| `entries/tools` | dir | 0.2 | 72 | 是 · `.gitignore:310:entries/* → entries/tools` | 0 | 可隔离（批次 B） |
| `entries/research` | dir | 0.2 | 16 | 否 · — | 16 | 不可移动（tracked>0） |
| `delivery/channel/mobile/khy-os-client-app/android/build` | dir | 0.1 | 1 | 是 · `.gitignore:10:build/ → delivery/channel/mobile/khy-os-client-app/android/build` | 0 | 可隔离（批次 A） |
| `runtime/node/backend/src/services/domain/build` | dir | 0.1 | 11 | 否 · — | 11 | 不可移动（tracked>0） |
| `runtime/node/backend/node_modules` | dir | 0.1 | 105 | 是 · `runtime/node/backend/.gitignore:11:node_modules/ → runtime/node/backend/node_modules` | 0 | 可隔离（批次 E；建议最后并单独确认） |
| `.stepcode` | dir | 0.0 | 2 | 否 · — | 2 | 不可移动（tracked>0） |
| `entries/README.html` | file | 0.0 | 1 | 否 · — | 1 | 不可移动（tracked>0） |
| `entries/entries.json` | file | 0.0 | 1 | 否 · — | 1 | 不可移动（tracked>0） |
| `apps/khyos-desktop/scripts/build` | dir | 0.0 | 1 | 否 · — | 1 | 不可移动（tracked>0） |
| `entries/README.md` | file | 0.0 | 1 | 否 · — | 1 | 不可移动（tracked>0） |
| `entries/launch.js` | file | 0.0 | 1 | 否 · — | 1 | 不可移动（tracked>0） |
| `entries/orphan-heal-recheck.log` | file | 0.0 | 1 | 是 · `.gitignore:310:entries/* → entries/orphan-heal-recheck.log` | 0 | 可隔离（批次 B） |
| `runtime/node/ai-backend/node_modules` | dir | 0.0 | 14 | 是 · `runtime/node/ai-backend/.gitignore:1:node_modules/ → runtime/node/ai-backend/node_modules` | 0 | 可隔离（批次 E；建议最后并单独确认） |
| `entries/ruleguard` | dir | 0.0 | 0 | 是 · `.gitignore:310:entries/* → entries/ruleguard` | 0 | 可隔离（批次 B） |
| `entries/tmp` | dir | 0.0 | 0 | 是 · `.gitignore:310:entries/* → entries/tmp` | 0 | 可隔离（批次 B） |
| `runtime/node/backend/out` | dir | 0.0 | 0 | 是 · `.gitignore:276:out/ → runtime/node/backend/out` | 0 | 可隔离（未列入 A–E，待确认） |
| `runtime/substrate/platform/packages/core/node_modules` | dir | 0.0 | 1 | 是 · `.gitignore:2:node_modules/ → runtime/substrate/platform/packages/core/node_modules` | 0 | 可隔离（批次 E；建议最后并单独确认） |
| `runtime/substrate/platform/packages/shared/node_modules` | dir | 0.0 | 10 | 是 · `.gitignore:2:node_modules/ → runtime/substrate/platform/packages/shared/node_modules` | 0 | 可隔离（批次 E；建议最后并单独确认） |

## 3. 分批隔离提案

### 隔离位置与方式

- 隔离位置：`KHY_QUARANTINE_DIR = ../KhyAiHub-quarantine/`（仓库根上一级），保持原相对路径，例如 `../KhyAiHub-quarantine/entries/pip`。
- **只移动，不删除**：每个路径整体移动到隔离区对应相对路径，仓库内原位置消失。
- 移动前：确认隔离区目标路径不存在同名冲突；记录该批每条路径的原路径、字节数、文件数（可写入隔离区清单）；确认 `git status --porcelain` 仍只有 6 个外部并行改动文件。
- 移动后：重跑阶段 0 可用冒烟，并把结果写入 `PROGRESS.md`。
- 回滚：把隔离区下对应路径**移回原位**（保持相对路径不变），例如 `../KhyAiHub-quarantine/entries/pip` → `entries/pip`；因为只移动不删除，回滚不丢数据。

### 每批移动后验证命令（共同部分）

阶段 0 可用冒烟（按任务要求重跑）：

```text
node scripts/ci/check-version-sync.js
npm run check:structure-lock
npm run check:hygiene
```

> 注：阶段 0 在 Windows 执行器中 `npm` 需经 `node -e` 调 `node_modules/npm/bin/npm-cli.js` 才能运行（见 `docs/architecture/BASELINE.md`）；上述命令名按阶段 0 口径记录，实际执行时沿用该调用方式。
> 本轮只盘点，未执行上述冒烟复查；阶段 0 基线仍以 `docs/architecture/BASELINE.md` 为准（pass 7 / fail 1 / no-baseline 2）。

### 批次 A：Flutter 构建缓存（约 18521.7 MB）

| 包含路径 | 体积(MB) | 文件数 |
|---|---:|---:|
| `delivery/channel/mobile/khy-os-client-app/build` | 16205.3 | 11112 |
| `delivery/channel/mobile/khy-os-client-app/android/app/.cxx` | 1289.4 | 1828 |
| `delivery/channel/mobile/khy-os-client-app/.dart_tool` | 982.3 | 404 |
| `delivery/channel/mobile/khy-os-client-app/android/.gradle` | 44.6 | 22 |
| `delivery/channel/mobile/khy-os-client-app/android/build` | 0.1 | 1 |
| **合计** | **18521.7** | **13367** |

- 原因：Flutter / Android Gradle 构建缓存与产物，全部 `ignored=true` 且 `tracked=0`，可再生（flutter 可用时重建）。
- 验证命令：共同部分 3 条冒烟；受影响端为 mobile，阶段 0 已知 `flutter analyze` 为 `no-baseline`（`spawn flutter ENOENT`，flutter 不可用），本批隔离后暂无法用 flutter analyze 复验，记录该状态即可；同时确认 `git status --porcelain` 无新增未跟踪项。
- 回滚方式：把隔离区下 5 个相对路径移回原位（例如 `../KhyAiHub-quarantine/delivery/channel/mobile/khy-os-client-app/build` → `delivery/channel/mobile/khy-os-client-app/build`）。

### 批次 B：entries 非白名单产物（约 513.5 MB）

| 包含路径 | 体积(MB) | 文件数 |
|---|---:|---:|
| `entries/electron` | 418.5 | 96 |
| `entries/pip` | 69.7 | 27 |
| `entries/executables` | 23.7 | 2 |
| `entries/workflow-out` | 1.3 | 7 |
| `entries/tools` | 0.2 | 72 |
| `entries/orphan-heal-recheck.log` | 0.0 | 1 |
| `entries/ruleguard` | 0.0 | 0 |
| `entries/tmp` | 0.0 | 0 |
| **合计** | **513.5** | **205** |

- 原因：`entries/` 下的构建/产物目录与日志，非白名单，均被 `.gitignore:310:entries/*` 忽略且 `tracked=0`，可再生。
- 不碰：`entries/apk-unpack`、`entries/research`、`entries/entries.json`、`entries/launch.js`、`entries/README.*`（已跟踪 / 白名单，列入「不可整体移动」）。
- 验证命令：共同部分 3 条冒烟；额外注意 `node scripts/ci/check-version-sync.js` 在阶段 0 有 4 条 bundle stale WARNING，其中 2 条提到 `entries/executables/...` 与 `entries/pip/...`，移动后以「退出码 0、WARNING 条数变化」如实记录，不视为失败；`entries` 产物如需恢复用相应构建脚本重建。
- 回滚方式：把隔离区下 8 个相对路径移回原位（例如 `../KhyAiHub-quarantine/entries/pip` → `entries/pip`）。

### 批次 C：顶层产物 / 缓存（约 474.7 MB）

| 包含路径 | 体积(MB) | 文件数 |
|---|---:|---:|
| `dist` | 434.8 | 8 |
| `.cache` | 39.9 | 180 |
| **合计** | **474.7** | **188** |

- 原因：仓库顶层构建产物与缓存，`ignored=true` 且 `tracked=0`，可再生。
- 验证命令：共同部分 3 条冒烟；受影响端构建可复跑 `npm --prefix delivery/channel/web/ai-frontend run build`、`npm --prefix delivery/channel/khyquant/frontend run build`（各自输出到自己的 `dist`，与顶层 `dist/` 无关）；若需重建顶层 `dist/`，按项目既有构建脚本重建。
- 回滚方式：把隔离区下 `../KhyAiHub-quarantine/dist`、`../KhyAiHub-quarantine/.cache` 分别移回 `dist`、`.cache`。

### 批次 D：其它构建 / 工具态（约 69 MB）

| 包含路径 | 体积(MB) | 文件数 |
|---|---:|---:|
| `apps/khyos-desktop/out` | 45.0 | 167 |
| `runtime/boot/kernel/build` | 10.4 | 57 |
| `.workbuddy` | 11.2 | 54 |
| `.zcode` | 2.4 | 113 |
| **合计** | **69.0** | **391** |

- 原因：桌面端输出、kernel 构建产物、本地工具态目录，全部 `ignored=true` 且 `tracked=0`。
- 特别注意：`.zcode/workflow-drafts/` 含**本工作流草稿脚本**，`.zcode` 建议等本流程结束或放到最后再动；本批移动前先确认工作流不再需要该目录。
- 验证命令：共同部分 3 条冒烟；受影响端可复跑 `npm --prefix apps/khyos-desktop run typecheck`；注意阶段 0 `check:hygiene` 有 2 条 tmp-name finding 位于 `.workbuddy`（`tmp_dangling_names.json`、`tmp_dangling_refs.json`），移动后 findings 数量应如实记录变化。
- 回滚方式：把隔离区下 4 个相对路径移回原位（例如 `../KhyAiHub-quarantine/.zcode` → `.zcode`）。

### 批次 E：node_modules 类（约 1305.7 MB）

| 包含路径 | 体积(MB) | 文件数 |
|---|---:|---:|
| `node_modules` | 614.1 | 62576 |
| `apps/khyos-desktop/node_modules` | 573.6 | 18302 |
| `delivery/channel/web/ai-frontend/node_modules` | 79.3 | 1145 |
| `delivery/channel/web/provider-hub/node_modules` | 26.4 | 283 |
| `delivery/channel/khyquant/frontend/node_modules` | 2.7 | 478 |
| `runtime/node/Tools/opencode/config/node_modules` | 9.5 | 1078 |
| `runtime/node/backend/node_modules` | 0.1 | 105 |
| `runtime/node/ai-backend/node_modules` | 0.0 | 14 |
| `runtime/substrate/platform/packages/core/node_modules` | 0.0 | 1 |
| `runtime/substrate/platform/packages/shared/node_modules` | 0.0 | 10 |
| **合计** | **1305.7** | **83992** |

- 原因：各端依赖安装目录，全部 `ignored=true` 且 `tracked=0`；可重装恢复。
- 风险与前置说明：**隔离后 npm 冒烟/构建会因缺依赖失败**（需重新 `npm install` 恢复，或本机无基线/超时项本来就无法复验）；建议把本批放到**最后**并**单独确认**后执行。本机空闲内存有限，重装依赖需另行评估。
- 验证命令：共同部分 3 条冒烟在移走后预计因缺依赖失败，须如实记录；若用户要求恢复，重装依赖后再跑 `backend: version-sync`、`web: ai-frontend build`、`desktop: typecheck`、`khyquant: build` 等阶段 0 项复验。
- 回滚方式：把隔离区下 10 个相对路径移回原位（例如 `../KhyAiHub-quarantine/node_modules` → `node_modules`）；因为只移动不删除，硬链接关系原样保留。

### 跳过批次：`works/data`

- `works/data`：**2134.6 MB / 69,997 文件**，`ignored=true`，`tracked=0`。
- 跳过理由：`KHY_DATA_HOME=""`（环境读取为 `null`）→ 未指向仓库外 ⇒ 按规则跳过；且 `getBaseHome = D:\Portable\1-code\Khyaihub\works\data\khy\T1-domains\base` 仍指向仓库内 `works/data/khy/T1-domains/base`。
- 本轮提案**不移动** `works/data`，留待数据家迁移方案单独裁决。

### 不可整体移动（invNotMovable）

以下 10 项含已跟踪文件或未被忽略（`ignored=false` 且 `tracked>0`，tracked 合计 104）：

| 路径 | 体积(MB) | 文件数 | ignored | tracked | 不动原因 |
|---|---:|---:|---|---:|---|
| `apps/khyos-desktop/zcode-analysis/unpacked/out` | 6.4 | 7 | false | 7 | 含已跟踪文件 |
| `entries/apk-unpack` | 4.4 | 63 | false | 63 | 含已跟踪文件（白名单） |
| `entries/research` | 0.2 | 16 | false | 16 | 含已跟踪文件（白名单） |
| `runtime/node/backend/src/services/domain/build` | 0.1 | 11 | false | 11 | 含已跟踪源码（目录名 build，非产物） |
| `.stepcode` | 0.0 | 2 | false | 2 | 含已跟踪文件 |
| `entries/README.html` | 0.0 | 1 | false | 1 | 已跟踪（白名单） |
| `entries/entries.json` | 0.0 | 1 | false | 1 | 已跟踪（白名单） |
| `apps/khyos-desktop/scripts/build` | 0.0 | 1 | false | 1 | 含已跟踪源码（目录名 build，非产物） |
| `entries/README.md` | 0.0 | 1 | false | 1 | 已跟踪（白名单） |
| `entries/launch.js` | 0.0 | 1 | false | 1 | 已跟踪（白名单） |
| **合计** | **11.2** | **104** | — | **104** | — |

### 未列入 A–E 的其它可隔离项（待用户确认）

以下 3 项 `ignored=true` 且 `tracked=0`，可隔离，但不在本轮 A–E 路径清单内，未擅自纳入：

| 路径 | 体积(MB) | 文件数 | 建议 |
|---|---:|---:|---|
| `delivery/channel/web/ai-frontend/dist` | 16.8 | 197 | 可隔离（待确认，可并入后续构建产物小批） |
| `delivery/channel/khyquant/frontend/dist` | 3.3 | 81 | 可隔离（待确认，可并入后续构建产物小批） |
| `runtime/node/backend/out` | 0.0 | 0 | 可隔离（待确认，空目录） |

## 4. .gitignore 补齐提案

- 本轮 `ignored=false` 且 `tracked=0` 的缺口数 = **0**。
- 结论：**无需补齐，现有 .gitignore 与子目录 .gitignore 已覆盖全部未跟踪候选**（10 个 `ignored=false` 项均 `tracked>0`，共 104 个已跟踪文件；33 个 `ignored=true` 项均 `tracked=0`）。
- 因此不新增 .gitignore 规则。

## 5. 3 个已跟踪二进制处置建议（只建议，不移动）

| 路径 | 大小 | 用途与依据 | 建议 |
|---|---:|---|---|
| `delivery/extension/tools/khy-markdown/KhyosMarkdown.exe` | 4,608 B | Windows Markdown 打开方式启动器，源码 `KhyosMarkdown.cs` 同目录，被设置页与文件关联逻辑引用 | **保留**（体积极小；去二进制化需改注册逻辑，另案处理） |
| `runtime/node/ai-backend/test/fixtures/coze/sample-linear.zip` | 3,073 B | 被 `runtime/node/ai-backend/test/workflow.cozeGallery.test.js` 读取的测试夹具 | **保留** |
| `delivery/channel/khyquant/frontend/public/wasm/khy-math-demo.wasm` | 41 B | 被 `delivery/channel/khyquant/frontend/src/views/Debug.vue` 以 `/wasm/khy-math-demo.wasm` 引用、被 `scripts/tests/pipSdistAllowlist.test.js` 断言 | **保留**（运行/测试资产） |

> 以上只处置建议，本轮不移动、不改写、不提交任何二进制相关改动。

## 6. 隔离执行记录（2026-12-21）

按用户确认「全部不含 E」执行移动：批次 A、B、C（含 3 小项）、D 已移入隔离区；E 未执行；`works/data` 跳过；`.zcode` 暂留。

- 隔离位置：`../KhyAiHub-quarantine/`（保持原相对路径，例如 `../KhyAiHub-quarantine/entries/pip`）；**只移不删**；回滚 = 把隔离区下对应路径移回原位。
- `movedTotal`（ISO JSON）：移动路径总数 **20** 条，总字节 **20,109,467,515**，合 **19,177.9 MB**（1 MB = 1,048,576 bytes）。
- 未执行 / 暂留 / 跳过（ISO `heldBack`）：
  - 批次 E：**未执行**（用户选择不含 E）。
  - `.zcode`：**暂留**（含本工作流草稿 `.zcode/workflow-drafts/`，暂留至流程结束）。
  - `works/data`：**跳过**（门控跳过：`KHY_DATA_HOME` 未设置）。

### 6.1 各批移动结果（ISO `outcomes[]`）

| 批次 | 移出的路径（`outcomes[].moved`） | 失败项（`failed`） | `verified` | `verifyBad` |
|---|---|---|---|---:|
| A | `delivery/channel/mobile/khy-os-client-app/build`<br>`delivery/channel/mobile/khy-os-client-app/android/app/.cxx`<br>`delivery/channel/mobile/khy-os-client-app/.dart_tool`<br>`delivery/channel/mobile/khy-os-client-app/android/.gradle`<br>`delivery/channel/mobile/khy-os-client-app/android/build` | 0 | true | `[]` |
| B | `entries/pip`<br>`entries/executables`<br>`entries/workflow-out`<br>`entries/tools`<br>`entries/orphan-heal-recheck.log`<br>`entries/ruleguard`<br>`entries/tmp` | 1 条：`entries/electron (EPERM: operation not permitted, rename 'D:\Portable\1-code\Khyaihub\entries\electron' -> 'D:\Portable\1-code\KhyAiHub-quarantine\entries\electron')` | true | `[]` |
| C | `dist`<br>`.cache`<br>`delivery/channel/web/ai-frontend/dist`<br>`delivery/channel/khyquant/frontend/dist`<br>`runtime/node/backend/out` | 0 | true | `[]` |
| D | `apps/khyos-desktop/out`<br>`runtime/boot/kernel/build`<br>`.workbuddy` | 0 | true | `[]` |

- 批次 C 含 3 个小项：`delivery/channel/web/ai-frontend/dist`、`delivery/channel/khyquant/frontend/dist`、`runtime/node/backend/out`（均已移出）。
- 批次 B 失败项 `entries/electron` 未移动，保留原位（EPERM）。

### 6.2 每批移动后重跑冒烟结果（ISO `batchSmokes`）

| 批次 | 检查项 | 命令 | 状态 | 退出码 |
|---|---|---|---|---:|
| A | backend: version-sync | `node scripts/ci/check-version-sync.js` | pass | 0 |
| A | repo: check:structure-lock | `npm run check:structure-lock` | pass | 0 |
| A | repo: check:hygiene | `npm run check:hygiene` | pass | 0 |
| B | backend: version-sync | `node scripts/ci/check-version-sync.js` | pass | 0 |
| B | repo: check:structure-lock | `npm run check:structure-lock` | pass | 0 |
| B | repo: check:hygiene | `npm run check:hygiene` | pass | 0 |
| C | backend: version-sync | `node scripts/ci/check-version-sync.js` | pass | 0 |
| C | repo: check:structure-lock | `npm run check:structure-lock` | pass | 0 |
| C | repo: check:hygiene | `npm run check:hygiene` | pass | 0 |
| C | web: ai-frontend build | `npm --prefix delivery/channel/web/ai-frontend run build` | pass | 0 |
| C | khyquant: build | `npm --prefix delivery/channel/khyquant/frontend run build` | pass | 0 |
| D | backend: version-sync | `node scripts/ci/check-version-sync.js` | pass | 0 |
| D | repo: check:structure-lock | `npm run check:structure-lock` | pass | 0 |
| D | repo: check:hygiene | `npm run check:hygiene` | pass | 0 |
| D | desktop: typecheck | `npm --prefix apps/khyos-desktop run typecheck` | pass | 0 |

- 批次冒烟合计：**15 条**，pass **15** / fail **0** / no-baseline **0**（全部退出码 0）。
- 分批次：A 3/3 pass；B 3/3 pass；C 5/5 pass；D 4/4 pass。
- 摘要观察（来自 `smokeSummaries`，S1 观察者档均 exit 0）：
  - `repo: check:structure-lock` drift 计数：A/B 为 2，C 为 3（新增「已登记消失 `.cache`」），D 为 4（新增「已登记消失 `.workbuddy`」）；DRIFT 均仍为未授权结构变更提示，观察者档不阻断。
  - `repo: check:hygiene` findings 计数：A/B/C 为 3，D 为 1（`.workbuddy/tmp_dangling_names.json`、`.workbuddy/tmp_dangling_refs.json` 两条 tmp-name 随移动消失，保留 `shadow-dir-subtree`）。
  - `backend: version-sync` 均 pass；bundle stale WARNING 在 A 为 4 条，B/C/D 为 2 条（`entries/executables/...` 与 `entries/pip/...` 两条随 B 移动后不再出现）。

### 6.3 distRecheck

| 字段 | 值 | 说明 |
|---|---|---|
| `webDist` | `true` | web: ai-frontend build 会重新生成 `delivery/channel/web/ai-frontend/dist`（构建后存在） |
| `khyquantDist` | `true` | khyquant: build 会重新生成 `delivery/channel/khyquant/frontend/dist`（构建后存在） |
| `kernelBuild` | `false` | `runtime/boot/kernel/build` 隔离后未重新生成 |
| `zcodeStillThere` | `true` | `.zcode` 仍在原处（暂留） |
| `worksDataStillThere` | `true` | `works/data` 仍在原处（跳过） |

### 6.4 postIsoDirty（工作树仍有 6 个外部并行改动未提交）

```text
 M runtime/node/backend/src/cli/tui/AGENTS.md
 M runtime/node/backend/src/cli/tui/app.js
 M runtime/node/backend/src/cli/tui/ink-components/App.js
 M runtime/node/backend/src/cli/tui/ink-components/useAppSessionState.js
 M runtime/node/backend/src/utils/terminal/mouseButtons.js
 M runtime/node/backend/tests/cli/tui/mouseButtons.test.js
```

以上 6 个文件为外部并行改动，不归本工作流；本工作流不触碰、不清理、不暂存、不提交。
