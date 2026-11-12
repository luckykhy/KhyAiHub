# [DESIGN-ARCH-207] 版本单真源与构建期拷贝规范

> 状态：**待评审**（只提案，未实施；本文件不修改任何版本号、不改守卫代码）。
> 范围：仓库内所有「会被用户或 CI 读到的版本号」——包清单、wheel/sdist 元数据、
> npm tarball、可执行产物、桌面端与移动端安装包、内核镜像。
> 上位规范：`AGENTS.md` §版本同步（= 红线 R3 / `PROCESS-002`）与
> `[DESIGN-SEMVER-002]`（= `PROCESS-005`，何时 bump / 推哪 / 自动触发）。
> 本文**不覆盖**它们，只回答一个它们没回答的问题：**每个轨道里谁是唯一的那个文件，
> 其余是不是拷贝，拷贝发生在哪一步。**

## 1. 现状事实（2026-11-12 实测）

### 1.1 被守卫的三条轨道，共 10 处声明

`scripts/ci/check-version-sync.js:38-82`（`VERSION_SPECS`）与 `:91-120`
（`VERSION_GROUPS`）把版本分成三组，组内必须逐字相等：

| 组 | 轨道 | 声明文件 | 当前值 |
|---|---|---|---|
| `main-khy-os` | G1 主包 | `pyproject.toml`、`works/ship/npm/package.json`、`runtime/node/backend/package.json`、`works/ship/modules/modules.json` | 1.2.2 |
| `ai-backend` | G2 AI 后端生态 | `runtime/node/ai-backend/package.json`、`runtime/substrate/platform/packages/shared/package.json`、`runtime/substrate/platform/packages/plugin-sdk/package.json` | 与 G1 刻意不同 |
| `browser-ui` | G3 浏览器 UI 共享包 | `runtime/substrate/platform/packages/ui-shared/package.json` 的 `version`，以及 `delivery/web/ai-frontend/package.json`、`delivery/channel/khyquant/frontend/package.json` 两处 `@khy/ui-shared` 依赖声明 | 依赖声明必须精确等于 ui-shared 的 version（不许 `^`/`~`） |

守卫做的是**组内相等**，不是「谁是源、谁是拷贝」。于是 G1 的四处声明在语义上
是四个平级真源，任何一次手改只改三处，守卫会红——但它红的时候已经落盘了。

### 1.2 构建期真正发生拷贝的位置

| 拷贝 | 来源 | 落点 | 机制 |
|---|---|---|---|
| wheel / sdist 元数据 | `pyproject.toml` 的 `[project] version` | `*.dist-info/METADATA`、sdist 的 `PKG-INFO` | `python -m build`，版本由构建后端从 pyproject 读，**不需要人再填** |
| npm 包版本 | `works/ship/npm/package.json` | tarball 内 `package/package.json` | `npm pack` 原样打包，无派生 |
| 模块清单版本 | `works/ship/modules/modules.json` | 构建期被 `esbuild-modules.js` 读取（产物 `entries/executables/modules/<id>/`） | 读取，不注入 |
| CLI 显示版本 | `runtime/node/backend/package.json` | `khy --version` / banner（`src/cli/formatters.js:119`、`src/cli/handlers/about.js:55`、`src/cli/bannerDataService.js:55` 各自 `require` 同一个文件） | 运行时读取，无构建期副本 |
| 桌面端 | `apps/khyos-desktop/package.json` | electron-builder 安装包 | **完全独立，不在任何组内** |

也就是说：G1 的「单一真源」实际是 `pyproject.toml`——只有它的值会被构建工具
自动带进产物；另外三处是**手写副本**，只是被守卫逼着保持一致。G3 的依赖声明同理：
两处声明是手写副本，`ui-shared` 自己是源。

### 1.3 守卫之外的版本声明（6 处，全部可交付）

`grep` 全仓 `package.json` / `pubspec.yaml` / 内核 README 得到的、**不属于任何轨道**的版本：

| 载体 | 文件 | 值 | 是否随平台发布 |
|---|---|---|---|
| Electron 桌面端 | `apps/khyos-desktop/package.json` | 0.1.1 | 是（独立安装包） |
| Electron 品牌壳 | `delivery/brand/khyos-desktop/` | 无独立版本，跟随上层 | 是 |
| Flutter 移动端 | `delivery/mobile/khy-os-client-app/pubspec.yaml` | `1.1.17+2` | 是（APK） |
| Web 前端 | `delivery/web/ai-frontend/package.json` | 1.6.5 | 是（随 `--profile web`） |
| Provider Hub | `delivery/web/provider-hub/package.json` | 0.1.0 | 是（可选渠道） |
| Markdown 扩展 | `delivery/extension/tools/khy-markdown/package.json` | 1.0.0 | 是（vendor 载荷） |
| 裸机内核 | `runtime/boot/kernel/README.md` | v0.1.0 "Genesis" | 是（ISO，独立） |

这 6 处**没有守卫、也没有真源声明**：`AGENTS.md` 写「10 个真源」时它们不在册。
其中 4 处（桌面端、移动端、内核、Web 前端）是用户直接看到版本号的地方。

## 2. 问题

1. **「真源」与「副本」没有区分**。守卫只能证明「四个值相等」，不能证明
   「改一处、其余自动跟着变」。实际流程是 `version-mode.js bump` 一次写 G1 四个文件
   （`scripts/release/version-mode.js`），这是一条代码路径；一旦绕开它手改，
   守卫是唯一防线，而它只在提交时报警，不阻止产生不一致的构建产物。
2. **未纳管轨道会静默漂移**。Electron 0.1.1、Flutter 1.1.17+2、内核 v0.1.0
   都没有任何检查；它们与平台版本的关系（谁该跟着谁）只写在工作习惯里。
3. **文档口径容易读成「10 个版本一致」**。实际是「3 组内部一致、组间不同、
   另有 6 处不在册」。这个差距目前只体现在 `AGENTS.md` 的表格里，没有在
   发布检查中被陈述。

## 3. 决策

### D1 每条轨道指定唯一真源文件，其余全是派生副本

| 轨道 | 唯一真源 | 派生方式 | 派生时机 |
|---|---|---|---|
| G1 主包 | `pyproject.toml` | 其余三处由 `version-mode.js bump` 写入 | bump 时（已实现）；提交门 `check-version-sync.js` 兜底 |
| G2 AI 后端 | `runtime/node/ai-backend/package.json` | `shared` 与 `plugin-sdk` 跟随写入 | bump 时（与 G1 同一条命令，**不改变两者数值不同的现状**） |
| G3 浏览器 UI | `runtime/substrate/platform/packages/ui-shared/package.json` | 两个前端的 `@khy/ui-shared` 依赖声明精确跟随 | bump 时 |
| 桌面端 | `apps/khyos-desktop/package.json` | 无（独立节奏） | — |
| 移动端 | `delivery/mobile/khy-os-client-app/pubspec.yaml` | 无（独立节奏） | — |
| 内核 | `runtime/boot/kernel/README.md` + 构建脚本内常量 | 需先收敛到一处（见待裁 1） | — |

「派生」的判据不是「有脚本写过它」，而是：**允许不需要人做判断的自动写入；
凡是需要人判断的（比如 MINOR/MAJOR，`AGENTS.md` R-2a）只在真源上做一次。**

### D2 每个真源在登记表里显式标注，禁止第二份手写副本新增

`docs/10_规范/registry/` 下新增（或并入现有版本登记）一张表，字段：
`track` / `source` / `derived[]` / `guard` / `bump command` / `owner`。
新增任何「用户能看到的版本号」必须先在这里登记；未登记的新版本串视为违规，
由 `check-doc-numbers.js` 之外的一条独立只读检查（可选）扫描 `package.json` /
`pubspec.yaml` / 内核版本常量，发现未登记项时报 warning（S1 观察者起步，
按 `[DESIGN-PROCESS-002]` 四阶段升阶）。

### D3 未纳管的 4 个可交付版本，先「声明关系」再决定是否「并入轨道」

不建议直接把 Electron / Flutter / 内核塞进 G1（它们与平台版本**本来就不是**同一个数，
强行对齐等于让版本号说谎）。建议在登记表里声明三种关系之一：

- `independent`：与平台版本无约束（Provider Hub、Markdown 扩展）；
- `pinned-to-platform`：必须跟随平台 MINOR（桌面端、移动端可选）；
- `product-version`：内核这类独立产品版本（v0.1.0），与平台互不约束。

本轮**只登记关系，不加数值约束**。

### D4 构建期拷贝必须可复现、失败即红

- wheel/sdist 元数据只从 `pyproject.toml` 来——任何在 `setup.py` / `MANIFEST.in`
  里手写版本的做法禁止（`MANIFEST.in` 已是生成物，`render_manifest.py`）。
- npm tarball 的 `package.json` 不做二次改写（当前即如此），保证「打包后版本 ==
  `works/ship/npm/package.json`」。
- 若将来需要在产物里嵌入版本（例如 bundle 内 `KHY_VERSION` 常量），
  必须在构建脚本里从真源读取并注入，且由产物自检脚本回读校验——
  禁止在源码里手写第二份字面量。

## 4. 备选方案与取舍

| 方案 | 优点 | 代价 | 结论 |
|---|---|---|---|
| A. 保持现状（10 处手写 + 守卫） | 零改动 | 「真源」语义仍是假的；未纳管 6 处继续漂移 | 不采纳为主方案 |
| B. 单一 `version.json` 全仓派生 | 结构最干净 | 要改 10 个文件的本体，`python -m build` 仍需 pyproject；破坏 `PROCESS-002` 的既有判据 | 不采纳（改动面超过收益） |
| C. **每轨道一真源 + 派生 + 登记表**（本提案） | 与现有守卫/发布脚本兼容；可增量落地 | 需要一张登记表与一次「关系声明」人工裁决 | 采纳 |

## 5. 落地步骤（提案，按顺序）

1. 新增版本登记表（`docs/10_规范/registry/VERSION-TRACKS.json` 或并入现有登记），
   填入本文 §3 D1 的 6 行。
2. `version-mode.js bump` 增加 `--track` 语义说明（当前只处理 G1；G2/G3 是否同批
   bump 需人裁决）——**不改行为，只补文档与错误提示**。
3. 把本文 §1.3 的 4 个可交付版本按 D3 标关系（`independent` 即可先落地）。
4. 可选：新增只读检查 `check-version-registry.js`，S1 观察者档，扫未登记版本串。

## 6. 验证与测试（实施后应满足）

- `node scripts/ci/check-version-sync.js` 仍 exit 0，且输出中能读到三组各自的唯一值。
- 构造一次「只改 `pyproject.toml`」的假变更：守卫必须报出其余三处不一致
  （现有行为，回归用例已有；新增登记表后仍须通过）。
- 登记表自检：每个 `derived[]` 都能在仓库里找到该文件；每个 `source` 只出现在
  一行 `source` 字段里（无重复真源）。
- 未登记版本扫描（若落地）：拿掉 Electron 的登记行后，检查应报出一条 warning。

## 7. 风险与非目标

**风险**

- 把 Electron / Flutter 标成 `pinned-to-platform` 会引入新的 bump 负担；
  如果 CI 不覆盖它们的构建，约束会变成「文档承诺、实际无人执行」——
  这正是 `[DESIGN-ARCH-111]` 批判的模式。故本轮只标 `independent`。
- G2/G3 是否与 G1 同批 bump 涉及发布节奏，属人的决定，不在本文替人拍板。

**非目标**

- 不统一 G1/G2/G3 的数值（`AGENTS.md` 明确要求组间刻意不同）。
- 不修改 `CHANGELOG` 驱动的 MINOR/MAJOR 判据，不修改 T4 开发态 PATCH+1。
- 不新增 tag、不推送、不改发布 workflow（Phase 5 已把发布附件落点记在 PROGRESS §8.4）。

## 8. 待裁项

1. **内核版本的唯一位置**：README 写 v0.1.0，构建脚本里可能另有常量——
   需要人在「README 作真源」与「构建脚本常量作真源」之间选一个（本轮未改代码，
   未展开核实两者是否已分叉）。
2. **桌面端与移动端是否跟随平台 MINOR**：影响两个独立安装包的发布节奏。
3. **G2/G3 是否与 G1 同批 bump**：`version-mode.js` 目前只覆盖 G1，需要人的口径。
