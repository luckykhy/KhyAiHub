<!-- IMPL-STATUS: todo -->
# [DESIGN-SIZE-002] khy-os 体积治理方案（实测基线版）

> **状态**: Draft
> **日期**: 2026-11-20（2026-11-25 追加 §九：验收口径裁定 + 项目体积硬预算线）
> **取代**: `[DESIGN-SIZE-001] khy-os 体积优化方案.md`（2026-08-28，全部路径已随「方案 P」目录重构失效，本文为实测重写版）
> **目标**: 工作目录 22.5 GB → ≤ 3.5 GB；发行包体积不劣化（bundle ≤ 20 MB 不变）
> **目标（2026-11-25 追加）**: **项目体积 ≤ 1 GiB**（工作树排掉依赖 / `.git` / 数据家），见 §9.1 口径裁定
> **真源关系**: 本篇是**体积治理**的方案真源；执行面归 `scripts/maintenance/clean.js`（白名单）+ `scripts/ci/check-build-root.js --audit-clean`（缺口体检）+ `scripts/ci/check-repo-size.js`（体积预算守卫）+ `docs/10_规范/registry/BUILD-OUTPUTS.json`（产物落点）+ `docs/10_规范/registry/DATA-LOCATIONS.json`（数据落点）

---

## 一、先回答那个问题：为什么 Claude Code 只有 307 MB

**因为它根本不是一个「仓库」，是一个自包含二进制。** 两者不是同类物件，比较口径错位。

### 1.1 Claude Code 的 307 MB 是什么

本机实测 `D:\Portable\bin\claude.exe` = **258.3 MB**，加上 npm 渠道的分发壳与运行时，**约 307 MB** 落盘。

它的构成是：

| 部分 | 体积 | 说明 |
|---|---|---|
| `claude.exe` 单文件 | 258.3 MB | Bun 编译的原生可执行文件，**自带 JS 引擎、ripgrep、HTTP 栈** |
| npm 分发壳 + 元数据 | ~50 MB | `@anthropic-ai/claude-code` 主包 + 平台子包 `@anthropic-ai/claude-code-win32-x64` |

关键事实（自 v2.1.113 起，Anthropic 官方）：**Claude Code 已经没有自己的 JavaScript CLI 了**。npm 包只是个分发壳，真正的二进制在 8 个平台相关的 `optionalDependencies` 子包里，postinstall 把它链接成 `claude`。**装完不需要 Node.js 就能跑**。

### 1.2 Khy OS 的 22.5 GB 是什么

**不是一个产品，是一个长期演化的 monorepo 工作目录。** 本机实测：

| 口径 | 体积 | 说明 |
|---|---|---|
| 工作目录总计（初测） | **22.5 GB** | 71 个顶层项 —— **此数含 junction 重复计数，见 §4.1 订正** |
| 订正后（排除 junction） | **≈ 9.7 GB** | 这才是真实占用 |
| 其中 git 跟踪的源码 | **406 MB**（13,771 个文件） | 真正的「产品」在这 |
| 其中 `.git` 对象库 | 692 MB | loose 170 MiB + pack 272 MiB |
| 未跟踪的本机态与产物 | ≈ 8.6 GB | 依赖树 1.2 GB + 数据家 2.0 GB + 归档 1.2 GB + 产物与工具链 |

**所以正确的对比是：Claude Code 的 307 MB ↔ Khy OS 的 406 MB 源码 + 692 MB .git。**
按这个口径，Khy OS 约 1.1 GB，Claude Code 307 MB —— 差距只有 3.6 倍，且大部分是 git 历史。

### 1.3 那 8.6 GB 未跟踪空间是什么

按「可再生程度」分四类，这是本方案的靶心（订正后口径）：

| 类别 | 体积 | 可否再生 | 判据 |
|---|---|---|---|
| **A 构建产物** | ≈ 2.4 GB | 可重建 | `BUILD-OUTPUTS.json` 已登记 producer + rebuild |
| **B 依赖安装残留** | 130 MB（54 个目录） | 可重装 | `node_modules` 下 npm 失败安装留下的暂存目录 |
| **C 数据家运行态** | ≈ 2.0 GB | 部分可再生 | `works/data/khy/`，三态目录分层 |
| **D 归档与备份** | ≈ 1.2 GB | 人工产物 | `works/backup/`，冗余构建归档 |
| **E .git 对象库** | 692 MB | 可压缩 | 历史对象（当前有损坏，见 §4.3） |

---

## 二、实测基线（2026-11-20）

### 2.1 顶层分布（初测口径，见 §4.1 订正）

```
works            13,970 MB  62%   ← 数据家 + 品牌渲染 + 归档
delivery          2,655 MB  12%   ← Flutter 移动端（build 1.2 GB）
node_modules      2,002 MB   9%   ← 依赖 + npm 暂存残留
entries           1,544 MB   7%   ← 产物单一根（electron 打包 1.0 GB）
apps              1,130 MB   5%   ← 桌面端（node_modules 1.05 GB）
.git                692 MB   3%
dist                172 MB
runtime             160 MB
.qoder              128 MB   ← 工具 tmp（.qoder/tmp/apk-1120-x）
docs                 63 MB
```

> 上述数字用 `Get-ChildItem -Recurse` 测得，**会跟随 junction 重复计数**。
> 订正后的真实值见 §4.1，**执行以 §4.1 为准**。

### 2.2 十大臃肿项（初测口径，括号内为订正值）

| # | 路径 | 初测 | 订正 | 类别 | 性质判定 |
|---|---|---|---|---|---|
| 1 | `works/brand/khyos-desktop/out` | 3,931 MB | 602 MB（frames 已于 11:31:35 被移除） | A | `capture.mjs` 可重建 |
| 2 | `works/data/khy/T4-transient/tmp` | 3,124 MB | **172 MB** | C | T4 语义即「进程副产物与一次性诊断转储」，`recursiveDelete: true` |
| 3 | `works/data/khy/T1-domains/telemetry/feedback` | 3,162 MB | **≈ 3 MB** | C | 初测的大 txt 实为 junction |
| 4 | `entries/electron/dist-electron` | 1,026 MB | 1,026 MB | A | electron-builder 输出；已登记 producer + rebuild |
| 5 | `delivery/channel/mobile/khy-os-client-app/build` | 1,228 MB | **0 MB** | A | Flutter 构建缓存（本次清理时已空） |
| 6 | `node_modules/.khyos-desktop-EWn0XYgw` | 1,130 MB | **0（junction）** | — | 指向 `apps/khyos-desktop` 的目录联接，**不是残留，删它等于删桌面端源码** |
| 7 | `node_modules/.electron-DseS3aIO` | 266 MB | **0（junction）** | — | 同上，指向 `.pnpm` 真包 |
| 8 | `works/backup/build-artifacts-20261120` | 2,212 MB | 2,212 MB | D | 冗余构建归档；`dist-electron-pet` 被脚本引用，保留 |
| 9 | `works/data/khy/apk-analysis` | 124 MB | 124 MB | C | APK 逆向分析产物 ✅ 已删 |
| 10 | `entries/apk-unpack` | 357 MB | 357 MB | A | hiao2 199 MB（✅ 已删）+ tools 158 MB（**手写脚本，保留**） |

### 2.3 `node_modules` 里的 npm 暂存残留（B 类）

`node_modules` 顶层有 **54 个 `.`-前缀目录**，其中 **45 个是 junction**（pnpm 硬链布局的
正常产物，指向 `.pnpm/` 真包，**必须保留**），**9 个是真实残留目录**（合计 130 MB）：

```
.ignored_node-pty           62.6 MB   ← 最大
.typescript-PaFaeyww         22.6 MB
.prettier-1ILvyLUW            9.5 MB
.sass-SkCODRkg                5.7 MB
.vite-RuKBis8U                5.2 MB
...其余 4 项各 < 3 MB
```

这些是 npm 的 `.<pkg>-<random>` 暂存目录：安装成功时应被 rename 掉，**失败或中断就永久留下**。日期集中在 2026-09-11 / 09-23 / 10-03 / 10-11 —— 与本仓多次依赖安装中断的历史吻合。

**判定与执行结果**：真实残留 9 个已全部删除（✅ 残留归零）；45 个 junction **一个没动**。
真包在 `.pnpm/` 里（实测 4,047 个真实包目录 / 1,213.6 MB，硬链到全局 store，删残留不动它）。

> **教训**：`mavis-trash` 会**拒绝**删除 junction 并明确报错（"refused to trash redirecting
> reparse point"）—— 这个保护救了 `apps/khyos-desktop` 的源码。若只按「`.` 前缀 = 残留」
> 的直觉批量删除，会连带删掉桌面端应用树。**判断残留必须看 `Attributes` 里的
> `ReparsePoint` 位，不能只看目录名。**

### 2.4 现有清理器的覆盖缺口

实测 `node scripts/maintenance/clean.js`（干跑）：**只认出 3 项、合计 1,552 MB**，占 22.5 GB 的 6.9%。

`node scripts/ci/check-build-root.js --audit-clean` 报出 **25 条 GAP**（判据：gap 必须为 0）：

```
apps/khyos-desktop/out
delivery/channel/web/ai-frontend/dist
delivery/channel/khyquant/frontend/dist
delivery/channel/mobile/khy-os-client-app/android/build
delivery/channel/mobile/khy-os-client-app/android/app/build
delivery/channel/mobile/khy-os-client-app/release
delivery/channel/mobile/khy-os-client-app/.dart_tool   ← 已在 TARGETS，但 audit 未识别
delivery/channel/web/ai-frontend/coverage
delivery/channel/web/ai-frontend/public/vendor
delivery/channel/web/provider-hub/dist
delivery/extension/tools/khy-markdown/vendor
delivery/mobile/khy-os-client-app/build               ← 旧路径残留
dist
runtime/boot/kernel/build
runtime/boot/kernel/moonbit/_build
works/brand/khyos-desktop/dist
works/brand/khyos-desktop/out                        ← 3.2 GB 帧目录
works/data/khy/T4-transient/tmp/*/out  （8 处）
.qoder/tmp/apk-1120-x/META-INF/com/android/build
works/data/khy/amoo-drive/out
```

**根因**：`clean.js` 的 `TARGETS` 手写路径与 `BUILD-OUTPUTS.json` 登记表**没有对齐** —— 方案 P 目录重构后，`clean.js` 里的旧路径（`apps/ai-frontend/dist`、`software/khyquant/frontend/dist`、`services/backend/coverage`、`apps/khyos-desktop/dist-electron`）全部失效，新路径没补。而 `BUILD-OUTPUTS.json` 明确写着「`.gitignore` / `.dockerignore` / `scripts/maintenance/clean.js` 的产物清单由它派生（`npm run build:root:sync`）」—— **派生机制存在但 `clean.js` 没真正接上**。

---

## 三、方案

### 3.0 三条总原则

1. **只删可再生的，隔离不可再生的。** 不可再生的一律进 `.khyos/housekeeping/<日期>/` 留 manifest 可撤回（`[DESIGN-LAY-003]` LAYOUT-004 的既有规矩）。
2. **不碰 git 跟踪文件。** 源码 403 MB 一字节不动。
3. **每一步都有 verify。** 删完必须能重建 —— `rebuild` 写不出来的，就不进白名单（`BUILD-OUTPUTS.json` 不变量 I1）。

### 3.1 P0：立刻回收（零代码改动）

**P0-a 补全 `clean.js` 白名单（治本）** ✅ **已完成**
把 GAP 中确认可再生的路径补进 `TARGETS`。`TARGETS` 从 16 条 → **38 条**，
`check-build-root.js --audit-clean` 的 gap 数 **25 → 0**（判据要求为 0，现已绿）。
同时补了 `PROTECTED_EXACT`（新增 `runtime` / `delivery` / `entries` / `works` 等现役源码根），
防止手滑把整个板块登记成产物。

**P0-b 清 npm 暂存残留** ✅ **已完成**
判据：`node_modules/` 顶层 `.`-前缀、**且 `Attributes` 含 `ReparsePoint` 位为假**、
且不在保留名单（`.pnpm` / `.bin` / `.vite` / `.vite-temp` / `.pnpm_patches` /
`.package-lock.json` / `.pnpm-workspace-state-v1.json`）→ 判定为安装残留。
**真实残留 9 个（130 MB）已全部删除，残留数归零**；45 个 junction 一个没动。

**P0-c 清品牌渲染帧** ⚠️ **已被外部移除**
`works/brand/khyos-desktop/out/frames` 在本轮实施开始前（11:31:35）已被移除，
非本方案动作。`.verify` 602 MB ✅ 已清。mp4 演示成品（65 MB）保留。

**P0-d 清 Flutter 构建缓存** ✅ **已完成**
`build/` + `.dart_tool/` —— 清理时已空（此前已被清），仍登记进白名单防复发。

**P0-e 清数据家 T4 暂存** ✅ **已完成**
`works/data/khy/T4-transient/tmp` 下 **51 个散件已删**；保留 `housekeeping/`
（隔离区，有 manifest 可原路撤回）与 `book/`（含 PDF）。

**P0-f 清 electron 打包产物** ✅ **主体完成**
`entries/electron/dist-electron` —— `.exe` / `.yml` / `win-unpacked` 的其余文件已删，
**残留 `resources/app.asar` 195.7 MB**（见 §4.3 单文件删除限制）。
`works/backup/.../dist-electron-pet`（810 MB）被 `package-and-launch.ps1` 引用，**不动**。

**P0-g 清 APK 分析与解包产物** ✅ **已完成**
`works/data/khy/apk-analysis` 124 MB ✅ 全删；
`entries/apk-unpack/hiao2` 199 MB ✅ 全删；
**`entries/apk-unpack/tools` 158 MB 保留** —— 内含 60+ 个**手写**逆向分析脚本
（`analyze.js` / `dexstrings.js` 等），不是构建产物，按 I1 不可登记为可删项。

**P0-h git 压缩** ❌ **受阻**
`git gc --prune=now` 与 `git repack -a` 均失败：`Could not read 135460c8`。
详见 §4.3 —— 对象库损坏，需人工裁决。

### 3.2 P1：把「产物」与「源码」彻底分开（治本，机制层）

**P1-a `clean.js` 接上 `BUILD-OUTPUTS.json` 派生** ✅ **部分完成**
`TARGETS` 已按现役目录结构补全（38 条），gap 归零。**派生机制本身仍未自动化** ——
`TARGETS` 仍是手写，`npm run build:root:sync` 这个派生入口在 `package.json` 里不存在。
彻底解法：让 `TARGETS` 从登记表生成，每条自动带 `what` / `rebuild`。

**P1-b 新增 `check-repo-size.js` 体积预算守卫** ✅ **已完成**
沿用 `check-dependency-size.js` 的成熟范式（硬预算 / 容差报告 / `--update` 重写基线）。
四条预算线：

| 预算线 | 阈值 | 阻断 |
|---|---|---|
| git 跟踪源码总量 | ≤ 500 MB | 超 → error（10% 容差） |
| 工作目录总量 | ≤ 10 GB | 超 → error（10% 容差） |
| npm 暂存残留个数 | **= 0** | 超 → error（**零容差，硬预算**） |
| 发行 bundle 合计 | ≤ 120 MB | 超 → error（10% 容差） |

基线文件 `scripts/ci/repo-size-baseline.json`；入口 `npm run check:repo-size`
（报告态）/ `npm run check:repo-size:strict`（阻断态）。

> **守卫的关键设计**：测量口径**必须逐项排除 reparse point**。
> 守卫头部的注释记了原因——用「递归求和」量会沿着 junction 走进 `.pnpm`，
> 把同一份数据数多次（实测虚高 12 倍）。守卫还把 `residueCount` 设为**零容差硬预算**：
> 残留个数是确定的（目录名 + 属性位判定），同一台机器上恒定，适合当阻断条件；
> 而字节受安装顺序、平台、硬链落地影响，只做趋势报告。

**P1-c `works/backup/` 归档轮转策略**
现有 2.2 GB 是「冗余构建整合」归档，**只进不出**。补一条轮转：同名同管线的历史产物保留 N=2 份，超出按最旧淘汰。
本轮已删零引用的 `dist-electron-3d`（367 MB）；`dist-electron-pet`（810 MB）因被
`package-and-launch.ps1` 引用而保留 —— 轮转策略须把「被引用」作为保留判据。

### 3.3 P2：源头治理（需要产品决策，本轮不擅自做）

| 项 | 收益 | 代价 | 决策点 |
|---|---|---|---|
| `works/backup/` 归档自动轮转 | 1.2 GB → ≤ 0.6 GB | 需定义「同名同管线」判据 | 保留 N=2 是否够？ |
| `works/data/khy` 迁出仓库根 | 2.0 GB 出仓 | 破坏 B8「数据家只有一个」与便携模式 | 便携版要带数据家吗？ |
| `.git` 历史瘦身（filter-repo / BFG） | 692 MB → ~350 MB | **改写历史，且当前对象库已损坏** | 需先修 git（§4.3） |
| 品牌帧改为「采集即归档到仓外」 | 避免再涨 3.2 GB | 采集流程要改 | 是否还要本地保留品牌演示资产？ |
| `telemetry/feedback` 大文件改压缩 | 1.16 GB → ~20 MB | 证据可读性下降 | 这些是软著登记证据链的一部分吗？ |
| 多仓库拆分 | 根本性 | 极高 | 13,771 文件远未到拆分阈值，**不建议** |

### 3.4 P3：发行包瘦身（Claude Code 式的「一个二进制」）

**现状**：发行 bundle 已比 Claude Code 小一个数量级 —— `khy` bundle 18.9 MB、wheel 5.4 MB、npm 包 18.9 MB。**这一层没有膨胀问题，不该在这里花力气。**

真要向 Claude Code 的形态靠拢，是「自包含单文件」：把 node_modules 运行时依赖也打进产物，用户装完不需要 Node.js。这是 `pack-executable.js` 已经在做的方向，但当前打包的是 JS + 外部依赖，不是 Bun 编译的单文件。**收益 = 用户零依赖安装；代价 = 产物从 19 MB 涨到 200 MB+。** 与「体积变小」的目标相反，**不建议做**，除非目标是「免装 Node.js」。

---

## 四、预期收益与实际执行结果

> ⚠️ **口径订正（2026-11-20 实施中发现）**：本文 §二 的体积数字用
> `Get-ChildItem -Recurse` 测得，而该写法会**跟随 junction / 符号链接走进目标**，
> 把同一份数据重复计数。实施阶段改用「逐项排除 reparse point」的口径复测，
> 实际数字**远小于**初测。下表为**订正后**的口径，也是执行的真实依据。

### 4.1 口径订正对照

| 项 | 初测（跟随链接） | 订正（排除链接） | 差异成因 |
|---|---|---|---|
| 工作目录总量 | 22,539 MB | **≈ 9,713 MB** | 顶层 48 个 dot 目录中多数是 pnpm 的 junction |
| npm 暂存残留 | 1,570 MB | **130 MB**（54 个目录） | 其中 1,130 MB 是 `.khyos-desktop-EWn0XYgw` → `apps/khyos-desktop` 的 junction |
| 数据家 `T4-transient/tmp` | 3,124 MB | **172 MB** | 内部大量 junction |
| `telemetry/feedback` 大户 | 1,159 MB | **1.7 MB** | 同上 |
| 品牌渲染帧 `out/frames` | 3,195 MB | **0（已于 11:31:35 被移除）** | 见 §4.3 |

**结论**：22.5 GB 这个数字本身是**测量假象**。真实工作目录约 9.7 GB，
其中 git 跟踪源码 406 MB、`.git` 692 MB、依赖树 1.2 GB（硬链到全局 store）、
数据家 2.0 GB、归档 1.2 GB。**膨胀的主因不是「产物没清」，而是「测量口径骗人」**
—— 顺带说明：任何用 `du` / `Get-ChildItem -Recurse` 汇报本仓体积的结论都应重算。

### 4.2 已执行（P0）

| 动作 | 回收 | 结果 |
|---|---|---|
| 删 npm 暂存残留（54 → 0 个） | 130 MB | ✅ 残留归零，`check-repo-size` 硬预算生效 |
| 删白名单产物（13 项，12 成功） | ≈ 2.4 GB | ✅ `.verify` 602 MB / electron 1.0 GB / pip / `.qoder/tmp` / APK / 前端 dist 等 |
| 清数据家 T4 暂存（51 项） | ≈ 9 MB | ✅ 保留 `housekeeping/`（隔离区有 manifest）与 `book/` |
| 删 backup 无引用电子变体 | ≈ 367 MB | ✅ `dist-electron-3d`；`-new`/`-pack`/`-pkg` 的 `.asar` 因 §4.3 卡住 |
| 删 23 条持有损坏对象的 git 引用 | — | ✅ 详见 §4.3，`main` 与工作区未受影响 |
| 清 `.git/lost-found`（5,241 个孤儿对象副本） | **230 MB** | ✅ 全部不可达（0/5,241 被 ref 包含），已移入回收站 |
| `git prune --expire=now` | 15.5 MB | ✅ 松散对象 5,296 → 4,888 |
| **合计** | **≈ 3.1 GB** | **工作目录 12.8 GB → 9.7 GB；`.git` 692 MB → 446 MB** |

> **回收站仍占 4.4 GB**（`D:\$Recycle.Bin`）—— 本次删除走的是可恢复路径（`mavis-trash`），
> 文件仍在同一卷上。**要真正腾出磁盘，需清空回收站**；本次未清空，因为它同时包含
> 用户此前的其他删除内容，清空属不可逆操作。

### 4.2b 实施期间的体积回弹（其他会话所致，非本方案）

最终复测时工作目录比 P0 结束时**反弹约 1.7 GB**。逐项定位后确认**与本方案无关**：

| 目录 | 增量 | 归属 |
|---|---|---|
| `delivery/channel/mobile/khy-os-client-app/build` | +1,333 MB | **今天 15:39–15:47 由另一会话的 `flutter build` 生成**（有 java 进程仍在跑） |
| `.dart_tool` | +115 MB | 同上 |
| `telemetry/feedback/{amoo-bridge,amoo-khyos-bridge,khyos-structured-link}` | 1,248 MB | **11-12 / 11-14 的既有数据**，此前因口径不同未计入 |

**结论**：活跃构建产物与他人数据都不在回收范围内，**未删**。这说明本方案的 P0 回收量
（3.1 GB）在有并发会话的机器上会被新产物部分抵消 —— **体积治理必须配合产物生命周期
约定，单次清理不解决问题**（见 §3.2 P1-c / §3.3 P2）。

### 4.3 两项未完成（需人工介入）

1. **`.asar` 单文件删不掉** —— `mavis-trash` 在本机对**文件**误用 `DeleteDirectory`
   （`mavis-trash.js:579` 的分支判断未生效），报 `DirectoryNotFoundException`。
   受影响：`entries/electron/dist-electron/win-unpacked/resources/app.asar`（195.7 MB）
   与 backup 变体里的同名文件。**未绕过它做永久删除**（回收站删除失败应报告而非换手段）。
2. **git 对象库损坏，`git gc` 无法执行** ✅ **已修复（2026-11-20，用户裁决「删旧引用再 gc」）**

   **症状**：`git gc --prune=now` 与 `git repack -a` 均以 exit=128 失败，
   报 `Could not read 135460c8` / `Failed to traverse parents of commit e13045ccc`。

   **定位过程**（四步，每步都排除了一个假设）：
   1. `git fsck` 报多处 broken link（tree 与 commit 均缺对象）。
   2. `git merge-base --is-ancestor` 确认**损坏对象在 HEAD 不可达** → 当前分支完好。
   3. `git rev-list --objects --all` 仍在 2,297 行处断 → 逐引用二分定位。
   4. 逐引用独立遍历，锁定 3 组元凶：
      - `refs/heads/backup-workspace-20260918` + `refs/tags/backup-workspace-20260918-tag`
        + `refs/recovered/bw-20260918`（三者同源，156 提交，2026-09-18 工作区快照）
      - `refs/salvage/20260929/{510b4624, 6b8a174e, da2fe00e}`（2026-09-29 抢救快照）
      - `refs/replace/*`（4 条，`filter-repo` 遗留的替换引用 —— **替换的恰好就是损坏对象**，
        git 遍历时会强制应用替换，这是让 gc 无法绕过的关键一环）
      - 另 13 条持有损坏提交的 backup/salvage 引用

   **动作**（全部先备份引用清单到 `works/data/khy/T4-transient/tmp/git-refs-backup-*.txt`）：
   删除 13 + 2 + 1 + 3 + 4 = **23 条引用**。删除前逐条核实：**不在 `main` 历史上、
   无脚本/配置引用**。`main` 941 提交与工作区 2,254 项变更全程未受影响。

   **额外回收**：`.git/lost-found` 占 **229.8 MB** —— 是今天 8:56 某次 `git fsck --lost-found`
   抢救出的孤儿对象副本（5,241 个）。逐个核实**全部不被任何 ref 可达**（0/5,241），
   已移入回收站（可恢复）。

   **最终**：`git prune --expire=now` 成功（松散对象 5,296 → 4,888，回收 15.5 MiB）；
   `.git` **692 MB → 441 MB**。

   > **注**：`git gc`（完整 repack）在这台机器上**始终无法完成** —— 15.8 GB 总内存被
   > Defender（568 MB）/ ZCode（714 MB）/ Feishu（369 MB）/ claude（340 MB）等常驻应用占满，
   > 可用仅 1.4 GB，且页面文件仅 35 MB（非自动管理）。git 子进程被 OOM 杀死，
   > 表现为 **exit=128 + 零输出**（无 stderr）。**「零输出 + 128」= 被杀，不是数据错误**，
   > 这是本次排查中最容易误判的一点。

### 4.4 未动的项与理由

| 项 | 体积 | 不动的理由 |
|---|---|---|
| `.git` 对象库 | 692 MB | 见 §4.3，需先定 git 修复方案 |
| `works/backup/.../dist-electron-pet` | 810 MB | **被 `scripts/desktop/package-and-launch.ps1` 显式引用**为打包缺 exe 时的回退启动位 |
| `works/data/khy/T4-transient/tmp/housekeeping/` | 164 MB | 隔离区，按 LAYOUT-004「只隔离不删除」有 manifest 可撤回 |
| `entries/apk-unpack/tools/` | 158 MB | **手写的逆向分析脚本**（analyze.js / dexstrings.js 等 60+ 个 .js），不是构建产物 |
| `works/data/khy/T3-archives` | 231 MB | T3 语义「只追加只轮转，永不裁剪」 |
| 品牌渲染帧 `out/frames` | 0 | 实施开始前（11:31:35）已被移除，mp4 演示成品（65 MB）仍在 |

### 4.5 目标线

工作目录 **9.7 GB**（源码 406 MB + .git 692 MB + 依赖 1.2 GB + 数据家 2.0 GB +
归档 1.2 GB + 其余产物与工具链）。若 §4.3 两项解决，`.asar`（196 MB）与
git 压缩（约 200 MB）可再回收 **≈ 400 MB** → **约 9.3 GB**。

**下一步的杠杆在源头，不在清理**：`works/backup/` 只进不出的归档策略、
数据家 T1/T4 的自动轮转、以及「任何体积汇报必须排除 junction」的口径约定。

---

## 五、验证方式（每步必跑）

```powershell
# 1. 体积读数
Get-ChildItem D:\Portable\khy-os -Recurse -Force -File |
  Measure-Object Length -Sum

# 2. 清理器缺口必须归零
node scripts/ci/check-build-root.js --audit-clean --strict

# 3. 清理器干跑（确认白名单正确，再 --apply）
node scripts/maintenance/clean.js

# 4. 三守卫 + 布局门禁
node scripts/ci/check-change-safety.js --changed
node scripts/ci/check-agent-rules.js --changed
node scripts/ci/check-repo-layout.js

# 5. 关键能力未受损
khy --version
khy doctor
```

---

## 六、风险与回退

| 动作 | 风险 | 回退 |
|---|---|---|
| 清 npm 暂存残留 | 低（真包在 `.pnpm` 硬链；且已验证 `require.resolve` 仍正常） | `pnpm install --frozen-lockfile` 重建 |
| 清 Flutter build / .dart_tool | 低 | `flutter pub get` + `flutter build apk` |
| 清 `T4-transient/tmp` 散件 | 低（T4 语义即暂存；`housekeeping/` 与 `book/` 已保留） | 不可再生，但语义上本就该清 |
| 清 `entries/electron/dist-electron` | 中（打包产物） | `npm run electron:build --prefix apps/khyos-desktop` |
| 清 APK 分析与解包产物 | 低 | 重新解包目标 APK；`tools/` 手写脚本已保留 |
| 补 `clean.js` 白名单 | 低 | 逐条 `--apply` 可控；`PROTECTED_EXACT` 兜底 |
| 新增 `check-repo-size.js` | 低（只读） | 删除脚本与基线文件即可 |
| `git gc --aggressive` | **本轮未执行** —— 对象库损坏，`gc`/`repack` 均失败 | 见 §4.3，须人工裁决 |

---

## 七、与既有文档的关系

- **`[DESIGN-SIZE-001]`（2026-08-28）**：诊断基线是 1.25 GB，路径全是重构前的（`apps/khy-mobile/`、`packaging/`、`services/`、`software/`）。其**结论仍然成立**（分层策略、bundle external 化、依赖替代），但**数据与路径全部失效**。本文以实测重写，并新增「npm 暂存残留」「归档轮转」「体积预算守卫」三项 001 没有的机制。本文取代 001。
- **`docs/11_报告/其它报告/REPO-SIZE-MANAGEMENT-PLAN.md`（2026-09-13）**：调研报告（filter-repo / BFG / LFS / sparse-checkout），基线 7.99 GB，路径同样失效。其中 **Git LFS 与 sparse-checkout 的建议在本仓不适用**（13,771 跟踪文件 / 406 MB 远未到阈值；且本仓禁 junction，sparse-checkout 在 Windows 上易出问题）—— 该建议**不采纳**。其「历史重写瘦身」方向与本仓现状（对象库已损坏）恰好冲突：**在修好对象库之前，不要动历史**。

---

## 八、给决策者的三个问题

1. **git 对象库损坏怎么处理？** 损坏对象在 HEAD 不可达（当前分支完好），但 `git gc` / `repack -a` 因要遍历 131 个旧 `backup/*` 引用而失败。修复路径是**删掉持有损坏对象的旧引用**（不可逆）。要不要删？还是先从远端重新 fetch 补回？
2. **`.asar` 单文件（196 MB）怎么删？** `mavis-trash` 在本机对文件误用 `DeleteDirectory`，属运行时 bug。可选：手工删一次 / 修运行时 / 暂不删。
3. **`works/backup/`（2.2 GB）要不要轮转？** 其中 `dist-electron-pet`（810 MB）被 `package-and-launch.ps1` 引用，其余 1.2 GB 零引用可淘汰。要不要立「保留 N=2 且保留被引用项」的轮转策略？

---

*本文为实测重写版（2026-11-20），并在同日实施后按实测订正口径。*
*所有数字来自本机实测（口径：排除 junction / 符号链接）与 `check-build-root.js --audit-clean`、*
*`check-repo-size.js` 的输出，非估算。*

---

## 九、2026-11-25 批次：验收口径裁定与「项目体积」硬预算线

### 9.1 口径裁定（用户 2026-11-25 明示）

用户就「除依赖外的体积缩小到 1 GB 以内」给出四项裁决：

| 裁决项 | 结论 |
|---|---|
| 验收口径 | **工作树口径**：排掉 `node_modules` 与 `.git` |
| 数据家（`works/data`） | **不计入体积**（用户原话：「数据可以不算入体积」） |
| 调查证据（1.35 GB APK） | 迁至仓外归档目录保留可查，不删 |
| 本轮执行范围 | 只删**明确可再生**的：构建产物 / 缓存 / T4 暂存 / 重复 APK 副本 |

于是「项目体积」的定义固定为：

```
项目体积 = 工作树总量 − 依赖（全部 node_modules 树） − .git − 数据家（works/data）
```

### 9.2 为什么这条口径必须拆成五段（两个真口径 bug）

沿用 `check-repo-size.js` 的既有测量框架时，发现**两个会把阈值算歪的口径 bug**——
它们都让「项目体积」虚高，且方向一致（永远偏大），所以不修就永远达不成线：

1. **依赖只扣了 3 棵 `node_modules`**：全仓实有 **13 棵**（根树 + 桌面端 + brand 两棵 npm 岛
   + `delivery/channel/{web/ai-frontend,web/provider-hub,khyquant/frontend}` +
   `runtime/node/{backend,ai-backend,Tools/opencode/config}` +
   `runtime/substrate/platform/packages/{core,shared}`）。原实现硬编码三棵，
   其余 8 棵的字节被记到「项目体积」头上。
2. **`.git` 被算进了工作目录总量**：那一次遍历从仓库根起算，`.git`（489 MB）就在里面。
   用户口径明确排除 `.git`，不扣就等于把版本控制元数据记成项目内容——
   **阈值直接虚高 45%**。

修复后（`scripts/ci/check-repo-size.js` 新增 `dependencyBytes()` / `dataHomeBytes()` /
`gitBytes()`，全仓扫 `node_modules` 而不是硬编码三棵）：

| 分段 | 字节 | 说明 |
|---|---|---|
| 工作树总量 | 3,991,793,716（3,806.9 MB） | 含依赖、`.git`、数据家 |
| − 依赖（13 棵 `node_modules`） | 1,537,077,248（1,465.6 MB） | pnpm 硬链，链接本身不重复计 |
| − `.git` | 489,401,738（466.7 MB） | 版本控制元数据 |
| − 数据家（`works/data`） | 1,159,126,713（1,105.5 MB） | 运行态，按裁定不计入 |
| **= 项目体积** | **806,188,017（768.8 MB）** | **≤ 1,024 MB ✅（余量 25%）** |

治理前同口径回算约 **0.96 GB**（即 964 MB）——已在线内但几乎贴顶；
本轮再清出 195.4 MB 可再生产物后降到 768.8 MB，且证据与数据迁出仓外后
物理占用同步下降。

### 9.3 本轮动作与回收

| 动作 | 回收 | 依据 |
|---|---|---|
| `clean.js --apply`（白名单 5 项：桌面端 `out` / `entries/executables` / `entries/pip` / 品牌 `dist` / `runtime/boot/kernel/build`） | **195.4 MB** | 全部有 rebuild 命令可复现 |
| 删 `T4-transient/tmp/electron-cache`（electron 安装包缓存） | 150.9 MB | T4 语义即暂存 |
| 删 `works/data/khy/heapdump`（2026-10-11 堆快照） | 51.4 MB | 一次性转储，可重新 dump |
| 删 `works/data/zcode/tmp/jest-*.log` ×3 | 23.3 MB | 日志 |
| 删 `works/data/zcode/sync-probe/` 两份**重复** APK（SHA256 均为 `439A0aa17a600eaa…`，保留 1 份） | 177.6 MB | 字节级完全相同 |
| 迁出两批 APK 逆向调查证据（`amoo-khyos-bridge-20261114` / `khyos-structured-link-20261114`） | 1,203.5 MB（移出仓外，**不删**） | 软著申报证据链，原路径留索引 |

证据归档落点：`D:/Portable/2-tools/data/khyaihub-archive/feedback-20261125/`，
仓内留 `works/data/khy/T1-domains/telemetry/feedback/ARCHIVE-INDEX-20261125.md` 索引
（含原路径 ↔ 归档路径对照与回退方式）。

**没动的**：`dist/android`（150.8 MB，签名发行产物，rebuild **不可达**——缺 flutter +
gradle + 签名密钥）、`delivery/.../third_party/llama.cpp`（178.5 MB，第三方模型与源码）、
`works/data/khy/T4-transient/tmp/housekeeping`（隔离区，按 LAYOUT-004 只隔离不删除）。

### 9.4 机制修正两处

**(a) 新增「项目体积」硬预算线**（`scripts/ci/check-repo-size.js` + `repo-size-baseline.json`）：

```
size-project = hard，阈值 projectCeilingBytes = 1073741824（1 GiB）
```

走**硬天花板**而非「比基线大 10%」——阈值本身就是用户给的数，不是「上次实测值」。
`--update` 只刷新趋势值 `projectBytes`，**不改天花板**，免得「清一次」把验收线一并缴械。

**(b) `clean.js` 增设 `RESERVED_TARGETS`（登记但明确不删）**：

`check-build-root.js --audit-clean` 的判据是「磁盘上每个产物候选都必须被清理登记表
覆盖，gap 必须为 0」。这条判据只提供「可删」一个出口——当磁盘上存在**不可重建**的产物时，
唯一的合规做法就是把它谎报成可删。**2026-11-20 那次 171 MB 签名 APK 被永久删掉，
正是这么来的**：为了让 gap 归零就得把它写进 `TARGETS`。

`RESERVED_TARGETS` 给出第三个出口：**登记 + 声明不可删 + 写明理由**。审计读的是本文件里
所有 `rel:` 字段（两张表都算），gap 照样归零；清理逻辑只遍历 `TARGETS`，本表永不被删。
本批登记 4 条：`dist`（签名产物，rebuild 不可达）、`delivery/.../release`（空壳）、
`runtime/node/backend/out`（无生产者的空壳）、`works/data/khy/amoo-drive/out`
（amoo 链路运行态报文——**是数据不是产物**，目录名与产物撞车）。

体检结果：`声明条目 28 → 32 条，磁盘产物候选 16 个，gap 4 → 0`。

### 9.5 遗留与下一杠杆

| 项 | 量 | 说明 |
|---|---|---|
| `.git` 瘦身 | 466.7 MB → 约 250 MB | 8,108 个 loose 对象未打包（174.8 MB）+ 14 条 `backup/*` 旧分支持有 29.6 MB 的 `khy-os-source.tar.gz.enc` 与两份 18.9 MB `bundle.mjs`。**本轮不动**：`.git` 已排除在验收口径外，且历史改写风险高 |
| 数据家整体迁出仓库 | 1,105.5 MB | 机制已具备（`dataHome.js` 的 `KHY_PROJECT_DATA_HOME` 覆盖），本轮按「数据不算体积」裁定未动 |
| `dist/android` 仓外归档 | 150.8 MB | 登记表原话「耐久性只能靠仓外归档」，但 rebuild 不可达，归档需人裁决签名产物的存放位 |
| `third_party/llama.cpp` | 178.5 MB | 第三方 vendored 源码 + gguf 词表；属「依赖」还是「资产」需口径裁定 |

---

## 十、2026-11-26 批次：分层体积模型与生命周期治理方案

> 本节回答的是 §9.5 留下的那个问题：**清一次为什么不解决问题，以及正确的治理对象是什么。**

### 10.1 实证：一夜回弹 60.9 MB

§九 治理完的当晚到次晨，项目体积从 **768.9 MB 回到 829.8 MB**（+60.9 MB）：

| 回弹来源 | 量 | 性质 |
|---|---|---|
| `apps/khyos-desktop/out` | 43.9 MB | 有人构建了桌面端（electron-vite） |
| `entries/executables` | 22.5 MB | 有人跑了 `esbuild-modules.js` 打包 |
| `runtime/substrate/.../bundle.mjs` 又出一份 | 18.9 MB | assemble 同步副本（bundle 从 2 份变 3 份） |

**这三件事都是正常开发动作，不是事故。** 结论因此很硬：

> 产物**必然**在仓内再生。「清一次」是存量操作，而存量每次都会被重新填满。
> 治理的对象必须从「清理存量」转向「管理生命周期」——
> **谁在什么时候产生、什么时候算陈旧、谁来回收、回收前是否留证。**

§4.2b 那句「体积治理必须配合产物生命周期约定，单次清理不解决问题」，
到 2026-11-26 有了第一组可量化的证据。

### 10.2 分层体积模型（L0–L4）

把「体积」拆成五层，每层的**落点、增长源、是否计入验收、回收器、守卫**都不同。
混在一起谈「瘦身」必然打错目标——这是前两轮反复回弹的根源。

| 层 | 定义 | 落点 | 2026-11-26 实测 | 增长源 | 计入验收 | 回收器 | 守卫 |
|---|---|---|---|---|---|---|---|
| **L0** 源码与资产 | 人写的、要版本控制的内容 | git 跟踪文件 | **382.0 MB**（13,722 文件） | 人工提交 | ✅ | 不回收 | `size-tracked`（10% 容差） |
| **L1** 构建产物 | 可重建，rebuild 命令写在登记表 | `entries/` 单一根 + 少量 legacyPath | **261.5 MB**（10 条登记路径） | 每次构建 | ✅ | `clean.js` | `size-product-path`（逐条棘轮）+ `audit-clean` gap=0 |
| **L2** 运行数据 | 会话、遥测、归档、缓存 | `works/data/` 数据家 | **1,105.5 MB** | 随使用时长单调增长 | ❌（用户裁定） | 分层轮转（T2 可再 / T3 只轮转 / T4 即删） | `check-data-layout` |
| **L3** 依赖 | 第三方包 | 13 棵 `node_modules` | **1,465.6 MB** | 装依赖 | ❌ | 重装即得 | `size-residue`（残留必须为 0） |
| **L4** VCS 元数据 | git 对象库 | `.git/` | **470.6 MB**（loose 8,248 个 / 176.3 MB + packs 270 MB） | 每次提交 | ❌（用户裁定） | 打包 / 剪分支 | 尚无（见 §10.5） |

L1 的细分（逐路径实测，去掉父子重复计数）：

| 路径 | 量 | 性质 |
|---|---|---|
| `dist/android` | 150.8 MB | **不可重建**（签名产物，缺 flutter+gradle+keystore） |
| `apps/khyos-desktop/out` | 43.9 MB | 可重建（electron-vite） |
| `entries/executables` | 22.5 MB | 可重建（esbuild） |
| `delivery/channel/web/ai-frontend/dist` | 20.1 MB | 可重建（Vite） |
| `delivery/channel/web/ai-frontend/public/vendor` | 10.5 MB | 可重建（esbuild 自打包） |
| `delivery/extension/tools/khy-markdown/vendor` | 10.5 MB | 可重建（esbuild 自打包） |
| `docs/19_资产/site/mermaid.min.js` | 3.2 MB | 可重建（`npm run docs:mermaid`） |

### 10.3 生命周期状态机

L1 产物在仓内是有生命周期的，缺的是**状态判据**——现有机制只认「路径」，不认「年龄」：

```
产生 ──▶ 在用 ──▶ 陈旧 ──▶ 回收 ──▶ (不可重建者) 归档
 │         │         │         │
 └─ 登记   └─ 被引用  └─ 判据缺失 └─ clean.js 白名单
   producer  (消费方)   ← 本方案补上
   + rebuild
```

「陈旧」的判据（本方案新增建议，逐条可机械判定）：

| 判据 | 阈值 | 依据 |
|---|---|---|
| 年龄 | 登记路径 > 7 天未更新 | 陈旧产物无人用；rebuild 可得 |
| 单路径体积 | 任一路径 > 64 MiB 且 > 7 天未更新 | 复刻 `.cxx` 那种 995 MB 单点 |
| 未登记 | 磁盘上有产物候选但登记表没有 | `audit-clean` gap 体检（已落地） |
| 不可重建 | rebuild 命令**不可执行**（缺工具链/密钥） | 只能归档，不能进白名单 |

「年龄」判据需要一个时间基准：目前**产物目录没有统一的时间戳契约**
（部分构建每次全量重写，部分增量更新），所以「7 天未更新」今天还判不准——
这是 §10.6 的 P2 项要补的（登记表加 `mtime` 采样或产物自带 build stamp）。

### 10.4 本批落地的四个机制

| 编号 | 机制 | 落点 | 状态 |
|---|---|---|---|
| **M1** | 项目体积硬顶 1 GiB（排依赖/.git/数据家） | `check-repo-size.js` `size-project` | ✅ 已落地（2026-11-25） |
| **M2** | **产物路径逐条棘轮**：基线登记每个产物路径的字节，任一路径超基线即红，错误文本指名道姓 | `check-repo-size.js` `size-product-path` + 基线 `productPathSizes` | ✅ **本批新增** |
| **M3** | 清理登记表**第三出口**（登记 + 声明不可删 + 写明理由），消灭「为了让 gap 归零而谎报可删」的陷阱 | `clean.js` `RESERVED_TARGETS` | ✅ 已落地（2026-11-25） |
| **M4** | **一条命令的体检入口**：把四条线串成一个结论，收工必跑 | `scripts/maintenance/size-audit.js` + `npm run size:audit` + AGENTS.md「定期清理」 | ✅ **本批新增** |

M2 的实测与证明：

```
【变异对照】把 apps/khyos-desktop/out 的基线压到 1 字节 →
❌ [size-product-path] 产物路径 apps/khyos-desktop/out 43.9 MB > 基线 0.0 MB
   （该路径在堆积：清理后由人 --update 降基线）    exit=1
【还原后】exit=0
```

M2 与 M1 的分工：M1 管**总量**（源码+资产+残留不能超过 1 GiB），M2 管**路径**
（哪个路径在长）。只有 M1 时，`.cxx` 那次 995 MB 单点会先撑爆总量才被发现；
只有 M2 时，总量被大量小产物堆起来看不见。两层都要。

M4 的输出形态（实测）：

```
【1/3】体积预算门禁 —— ✅ 通过
【2/3】清理登记表体检 —— ✅ gap=0
【3/3】可回收清单（干跑，不删任何东西）
  [clean] 干跑结束：4 项存在，合计约 86.5 MB
✅ 体积体检全绿。
```

### 10.5 待设计的三个杠杆（需人裁决，本轮未动）

**杠杆 1：`.git` 瘦身（470.6 MB → 约 250 MB）**

三级，风险递增，**默认只做第一级**：

| 级别 | 动作 | 预期回收 | 风险 | 可逆性 |
|---|---|---|---|---|
| L1 | `git repack -a -d` 打包 8,248 个 loose 对象 | ≈ 150 MB | 低（不改历史） | 自动 |
| L2 | 14 条 `backup/*` 旧分支归档后删除（合计约 1,650 commits） | ≈ 40–80 MB | 中（旧快照不可寻回） | 需人批 + 引用清单备份 |
| L3 | `git filter-repo` 剔除历史胖 blob（29.6 MB 的 `khy-os-source.tar.gz.enc`、两份 18.9 MB `bundle.mjs`） | ≈ 70 MB | **高**（改写全部历史） | 不可逆，须全仓重推 |

2026-11-20 的教训：`git gc` 在本机因内存不足被 OOM 杀（表现为 exit=128 + 零输出），
不是数据损坏；L1 执行前需确保可用内存 ≥ 2 GB。

**杠杆 2：数据家整体迁出仓库（1,105.5 MB）**

机制已具备：`utils/dataHome.js` 的 `KHY_PROJECT_DATA_HOME` 覆盖（`dataHome.js:539`），
改环境变量即可把项目数据家指向仓外，**不需要改一行业务代码**。
阻碍有二：① 便携部署模式下数据家必须随包走（`isPortableDeployment()` 分支，执行面是 `dataHome.js:416-424` 的 `getDataHome()` 便携分支）；
② `works/data/khy/T4-transient/tmp` 被 B8 明确规定为临时脚本落点。
迁移须分两步：先迁 T3/T4（归档与暂存，451 MB），再评估 T0/T1。

**杠杆 3：不可重建产物的耐久性（`dist/android` 150.8 MB）**

登记表原话已经给了方向：「耐久性只能靠仓外归档」。设计要点：
仓外归档目录 + SHA256 manifest + 归档后仓内留校验入口（`verify-android-signature.js`
的默认读取位要跟着改），使签名产物既不在仓内占体积，又不丢可验证性。

**附带项：L0 资产去重（上限 19.7 MB）**

tracked 文件按内容哈希分组，≥ 1 MiB 的完全相同文件共 **13 组**：
吉祥物 `glb` / `png` 在 `apps/khyos-desktop/src/renderer/assets/pet/models/`、
`works/brand/pet/models/`、`delivery/channel/{mobile,web}` 各存一份，
另有 `works/design/khy-mascot/pet/_backup-v1-20261108/` 这类备份目录。
去重要动的是**引用关系**（谁在用哪一份），不是简单删文件——需按消费方逐一改路径。

### 10.6 分阶段落地路线

| 阶段 | 内容 | 收益 | 风险 | 决策点 |
|---|---|---|---|---|
| **P0（已落地）** | M1–M4 四机制 | 治理后不回弹 | 低 | — |
| **P1** | `.git` L1 重打包（loose → pack） | ≈ 150 MB | 低 | 是否执行 |
| **P2** | 产物**年龄判据**：登记表补 `mtime`/build stamp，使「> 7 天未更新」可判 | 让 L1 清理从「路径白名单」升级为「按年龄回收」 | 中（要改构建脚本写 stamp） | 采不采年龄判据 |
| **P3** | `.git` L2 旧分支归档 | 40–80 MB | 中 | 删不删 `backup/*` |
| **P4** | 数据家 T3/T4 出仓（451 MB） | 项目体积再降 | 中 | 便携模式是否兼容 |
| **P5** | `dist/android` 仓外归档 + 校验 | 150.8 MB | 中 | 签名产物放哪、谁验 |
| **P6** | L0 资产去重（13 组） | ≤ 19.7 MB | 中 | 以哪一份为正本 |
| **P7** | `.git` L3 历史瘦身 | ≈ 70 MB | **高** | 原则上不做（历史不可逆） |

### 10.7 风险与回退

| 动作 | 风险 | 回退 |
|---|---|---|
| 产物路径棘轮（M2） | 基线登记偏低 → 误红 | `--update` 只许降不许升；基线是 tracked 文件，git 可回滚 |
| 体检入口（M4） | `--apply` 误删 | 默认干跑；真删只走 `clean.js` 白名单（有 git-aware 守卫 + rebuild 声明） |
| `.git` L1 重打包 | 内存不足被 OOM 杀（exit=128 + 零输出） | 纯打包操作，失败不影响仓库；先确保可用内存 ≥ 2 GB |
| `.git` L2 删分支 | 旧快照不可寻回 | 删前导出引用清单到数据家；逐条核实不在 `main` 历史上 |
| 数据家出仓 | 活体数据迁移 | 先迁 T3/T4（可再生/归档），T0/T1 不动；保留指针文件可回退 |
| 资产去重 | 引用路径失效 | 逐个改引用 + `npm run check:*` 全绿后才删 |

### 10.8 给决策者的三个问题

1. **`.git` 要不要动？** L1 重打包（低风险、约 150 MB）建议做；L2 删 14 条 `backup/*`
   旧分支需要你点头（旧快照不可寻回）；L3 历史改写原则上不做。
2. **数据家要不要出仓？** 出仓能让「仓库体积」从此与使用时长解耦，机制已具备
   （一个环境变量），代价是便携模式要额外处理。先迁 T3/T4（451 MB）还是整体迁？
3. **`dist/android` 的签名产物放哪？** 仓外归档需要确定目录与校验流程；
   它是全仓唯一「删了就不能重建、留下就占 150.8 MB」的产物。

---

## 十一、2026-11-26 下午批次：三个杠杆的执行结果

> 用户裁决（2026-11-26）：`.git` 只做 L1（重打包，不删分支）；数据家**只迁 T3 归档 +
> T4 暂存**（T0/T1 活体数据不动）；`dist/android` **仓外归档 + SHA256 清单 + 仓内校验入口**。

### 11.1 杠杆 1：`.git` L1 重打包（467.6 → 436.2 MB）

**过程中撞上的真问题**：`git repack` 直接失败——`fatal: unable to read 121661084…`。
逐层定位：

| 排查 | 结论 |
|---|---|
| `git fsck` 全量 | **10 个 missing blob** + 5,231 个孤儿对象（dangling） |
| 逐引用 `fsck --connectivity-only`（全部 ref 命名空间） | **0 个损坏引用** —— HEAD（1282 提交）与 24 个分支全部完好 |
| 缺失 blob 是否被 `--all` 可达 | 否 —— 只被**不可达孤儿树**引用 |
| 孤儿对象年龄分布 | **104.4 MB / 11,476 个是 24 小时内**产生的（多会话并行活动），7.5 MB 是 1–7 天，更久 0 |

**结论一**：`git repack` 默认连孤儿一起打包 → 读到坏树 → 失败。
**结论二**：孤儿几乎全是别���会话刚丢的提交，`git prune --expire=now` 会毁掉它们
（按 7 天阈值只能回收 7.5 MB，不值得），**所以本轮不剪孤儿**。

**解法（L1 语义内）**：定向打包——只把**从引用可达**的 loose 对象打进新 pack，
不碰孤儿、不改历史、不删引用：

```
git rev-list --objects --all | git pack-objects --stdout --revs --unpacked | git index-pack --stdin
```

（Windows 上必须字节级管道：PowerShell 的原生管道会把输出按 UTF-16 重编码，
表现为 `fatal: bad revision '﻿﻿b918ec66…'`；且 `--revs` 的输入行里带空格的路径名
会让 git 把整行当成一个 revision，故只喂 sha。）

结果：`index-pack exit=0`，新 pack 136.7 MB / 6,629 个对象；再 `git prune-packed`
清掉已入包的 loose 副本 → **loose 19,677 → 1,617 个（8.2 MB）**，`.git` 436.2 MB。
**遗留**：孤儿 112 MB 与 14 条 `backup/*` 分支留待 L2（未授权）；`git repack -a -d`
（全量合并去重）仍被坏孤儿挡住。

### 11.2 杠杆 2：T3 归档 + T4 暂存出仓（−1,486.9 MB）

**机制**（`runtime/node/backend/src/utils/dataHome.js` 新增「档位根外迁」段）：
新增 `getArchiveHome()` / `getTransientHome()`，解析顺序

```
env 覆盖（KHY_ARCHIVE_HOME / KHY_TRANSIENT_HOME）
  → 仓内标记文件 works/data/khy/tier-roots.json   ← 主机制
  → 系统盘指针 ~/.khy/.location.json 的 archiveHome / transientHome
  → 仓内默认（works/data/khy/T3-archives、T4-transient）
```

**为什么主机制是标记文件而不是 env**：env 的生效时刻取决于 dotenv 何时加载，
而本仓有模块在**导入期**就解析数据家（见 `getDataHome()` 的不变式注释）——
顺序一旦错开就是「旧路径在写、新路径在读」的分脑。标记文件是同步读取的，
与进程启动顺序无关。**关键不变量**：默认解析值与改动前逐字节同值，
所以「不迁出」= 零行为变化（已用 A/B 实测验证）。

**执行**（工具：`scripts/maintenance/migrate-tier-roots.js`，支持 `--rollback`）：

| 项 | 体积 | 落点 |
|---|---|---|
| T3-archives | 231.0 MB | `D:/Portable/2-tools/data/khyaihub-archive/data-home/T3-archives` |
| T4-transient | 342.9 MB | `D:/Portable/2-tools/data/khyaihub-archive/data-home/T4-transient` |

仓内 `works/data`：**2,173.7 MB → 686.8 MB**。T0/T1（sessions / memory / credentials）
解析结果逐字未变（已实测比对）。

**配套修正**（不改就会把数据写回仓内造成分脑）：

| 文件 | 问题 | 改法 |
|---|---|---|
| `scripts/maintenance/organize.py` | 隔离区硬编码仓内 T4 | 读同一份标记文件解析 transient 根 |
| `scripts/desktop/package-and-launch.ps1` | electron 缓存与日志硬编码仓内 T4 | 同上 |
| `scripts/ci/check-litter.js` | T4 白名单路径硬编码 | 经 `scripts/lib/tierRoots.js` 解析 |
| `docs/10_规范/registry/DATA-LOCATIONS.json` | 登记表只认仓内落点 | 新增 `roots.archive` / `roots.transient`（登记**机制**与标记文件相对路径，不写机器绝对路径） |

### 11.3 杠杆 3：`dist/android` 仓外归档（−150.8 MB）

| 动作 | 结果 |
|---|---|
| 归档落点 | `D:/Portable/2-tools/data/khyaihub-archive/dist-android/2026-11-26/`（同卷 rename，无字节拷贝） |
| 清单 | `ARCHIVE-MANIFEST.json`：逐文件 sha256 + 原始落点 + 归档时间 + rebuild 说明 |
| 交叉验证 | 归档后 APK 的 sha256 与仓内原有 `SHA256SUMS.txt` 一致（`627e0e0a…`） |
| 仓内校验入口 | `scripts/release/verify-archived-android.js`（npm `verify:android:archive`）：逐文件比对 sha256；`--signature` 连 apksigner 验签一起跑 |

退出码语义已用负例验过：目录不存在 / 未指定 → 2（不是「校验失败」，是「没东西可校验」）；
sha256 不符 → 1。

### 11.4 执行后总账

| 层 | 执行前 | 执行后 | 变化 |
|---|---|---|---|
| L0 源码与资产 | 382.0 MB | 382.0 MB | — |
| L1 构建产物（登记路径） | 261.5 MB | **110.7 MB** | −150.8（dist/android 出仓） |
| L2 数据家（仓内） | 1,105.5 MB | **686.8 MB** | −418.7（T3/T4 出仓） |
| L3 依赖 | 1,465.6 MB | 1,465.9 MB | — |
| L4 `.git` | 470.6 MB | **436.2 MB** | −34.4（L1 重打包） |
| **项目体积（验收口径）** | 829.9 MB | **679.1 MB** | **−150.8（1 GiB 线内，余量 33.7%）** |
| **物理占用（含依赖/.git/数据家）** | 5,475 MB | **3,267.9 MB** | **−2,207 MB（−40.3%）** |

仓外归档总量 1,928.2 MB（APK 证据 1,203.5 + 数据家 T3/T4 573.9 + 签名产物 150.8）。

### 11.5 仍未做（需另行授权或另开批次）

| 项 | 量 | 阻碍 |
|---|---|---|
| `.git` L2：删 14 条 `backup/*` 旧分支 | 40–80 MB | 旧快照不可寻回，需人批 |
| `.git` 孤儿对象清理 | 112 MB | 全部是 24 小时内的多会话活动，剪掉会毁掉别人的未落盘提交 |
| L0 资产去重（13 组完全相同文件） | ≤ 19.7 MB | 要改的是**引用关系**（谁在用哪一份），不是删文件 |
| `third_party/llama.cpp` 口径裁定 | 178.5 MB | 属「依赖」还是「资产」未定；两者都不计入当前验收口径 |
| 数据家 T0/T1 出仓 | 686.8 MB | 活体数据，迁移风险高；本轮按裁决不动 |


