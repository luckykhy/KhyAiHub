# [RESEARCH-030] khyaihub 是否适合 rust-anything 重写

> 日期：2026-12-06　状态：已裁决——**不进行 Rust 重写**；替代方案已落地（见 §0 与 §3.1）
> 对象：本仓 `core/runtime/node/backend/`、`core/scripts/`、`desktop/`、`core/delivery/`
> 工具：[rust-anything](https://github.com/erkamyaman/rust-anything)（按行为录制、逐函数迁移、每步对比）
> 方法：只读测量 + 既有实测报告对账 + 工具能力/约束核对；不改任何运行时代码
> 定位：技术选型评估，不替代任何设计真源；结论供后续立卡/排期裁决

---

## 0. 决策记录（ADR 摘要，2026-12-06）

| 项 | 内容 |
|---|---|
| **决策** | **不做 khyaihub 的 Rust 重写**，包括整仓迁移与 rust-anything 式逐函数迁移；只保留「仓级纯函数工具 / CPU-bound 且可批量」为未来候选，必须先 `bench` 证明 >1.5–2x 再谈 |
| **状态** | 已裁决（用户 2026-12-06 授权「由你帮我裁决」）；替代方案已落地并推送：`cdb933793..c542011d1` |
| **影响面** | 无运行时代码被 Rust 替换；六个门禁在 JS 内提速并保持 findings 等价；B8 直启入口改为钉 `KHY_DATA_HOME` |

### 0.1 理由（每条都有本机测量或工具约束支撑）

1. **主链路在等网络，不在执行 JS**：一轮真实对话 260.7s，工具耗时中位数 2.32%、P75 6.81%，两次 gateway idle timeout 各 60s，最终模型只跑 1.284s。换语言对这条链路≈0 收益。
2. **TUI 首帧慢在模块解析与同步 IO**：首帧 6.2s，阻塞窗口 CPU 74.6% 是 Node 模块解析/编译 + 同步文件 IO，空闲仅 3.7%。这是启动/打包架构问题，不是 JS 执行速度问题。
3. **DB 慢在同步阻塞，不是 JS 慢**：28MB `sessions.db` 的 `PRAGMA quick_check` 单次 450–550ms，better-sqlite3 是同步 C 扩展；正解是 worker thread/子进程。
4. **门禁慢在进程 spawn，不是 regex/CPU**：`check-agent-rules` 60.3s 中约 46s 是 726 次 git spawn；`check-node-syntax` 42s 是 828 次 `node --check` spawn。JS 内修掉 spawn 后分别 **2.4s / 0.54s**，剩余收益 <2s。
5. **Rust 没有数量级优势**：同工作量纯扫描（4838 文件 / 1.34M 行）Node 508ms vs Rust release 387ms，仅 **1.3x**，瓶颈在 I/O 与 Windows 文件系统。
6. **rust-anything 的前提与本仓不符**：它假设存在可重复、CPU 密集、接口窄、可录制的函数；本仓主链路含 SSE/取消/超时/重试/降级/守卫，`record` 要真跑模型（花钱、不确定、有副作用），Windows 无 fork 使 record/diff 还要 WSL，跨 bridge 逐次调用还可能比 JIT 更慢。

### 0.2 被否决的选项

- 整仓 Rust 重写；用 rust-anything 迁移 `toolUseLoopCore` / `replSession` / gateway adapters；
- 用 Rust 重写 Ink TUI 或 Electron 桌面；
- 用 Rust 替换 SQLite 层来「解决」同步阻塞；
- 为上下文压缩、token 估算、SSE 代理做 Rust；
- 立即做 Rust `app front-door`（先评估 daemon：常驻 Node + 薄客户端通常更简单、更一致）。

### 0.3 重新评估的触发条件

- 完成 esbuild 单文件 bundle、BootScreen 静态首帧、同步 IO 后台化、daemon 之后，TUI 首帧仍 >2s **且** profile 显示热点在 JS 执行而非解析/IO；
- 出现真正 CPU-bound、可批量、接口窄的工具，且 JS 侧优化后仍有 >2x 的实测余量；
- SSE/网关变成多租户高并发服务端，且实测上游不再是瓶颈；
- rust-anything 补齐 Windows 的 record/diff，或提供可复现的 bridge 基准证明逐调用不劣化。

> 详情与复现命令见 §2（实测账本）、§3.1（门禁修复与 parity）、§4（不适合组件）、§7（明确不做）。

---

## 1. 结论摘要

**整仓重写不值得；只适合「仓库级纯函数工具链」这一小块。**

rust-anything 的模型是「按行为录制 → 逐函数迁移 → 每步和原实现对比」，它假设存在**可重复、CPU 密集、接口窄**的热点。khyaihub 的时间账本恰好相反：

1. **主链路在等网络**：一轮真实对话总 260.7s，工具耗时中位数仅 2.32%，两次 gateway idle_timeout 各 60s，最终模型只跑 1.284s。换语言对这条链路≈0 收益。
2. **TUI 慢在模块加载与同步 IO**：首帧 6.2s，挂载期停顿 3.9s；阻塞窗口 CPU **74.6% = Node 模块解析/编译 + 同步文件 IO**，空闲仅 3.7%。这是打包/启动架构问题，不是 JS 执行速度问题。
3. **DB 慢在同步阻塞**：28MB `sessions.db` 的 `PRAGMA quick_check` 单次 450–550ms，better-sqlite3 是同步调用；换 Rust 不解决，移 worker thread 才解决。
4. **唯一数量级收益在仓级扫描**——但根因不是「JS 正则慢」：`check-agent-rules` 扫 3 个主源码目录 4819 文件需 **60.3s**，实测是**每目录 spawn 一次 git**（726 次 × ~63ms）；修掉 spawn 后 **2.4s**。108 个 `check-*` 同构，先查 spawn，再谈 Rust。详见 §3.1。

对照（仓内既有基准报告）：Claude Code（TypeScript/Bun）快路径 ~40ms，DeepSeek-TUI（Rust）冷启动 <2s，KHY 热启动 830ms、TUI 首帧 6.2s。**启动快慢的决定项是启动架构，不是语言。**

---

## 2. 实测账本

> 运行时数字来自本仓既有实测报告（2026-09/10/11/12，点测，非持续监控）；门禁数字为 2026-12-06 本机复测（Windows 11，Node v22.18，工作树脏），绝对值随文件缓存/Defender 波动，比较时看数量级。

| 场景 | 实测 | 归因 | Rust 收益 |
|---|---|---|---|
| 一轮真实对话 | 总 **260.692s**；工具耗时中位数 **2.32%**、P75 6.81%；两次 gateway idle_timeout 各 60.092s/60.096s；最终模型仅 1.284s | 模型/网关等待 | **≈0** |
| `khy status` 热启动 | ~830ms；3 条同步 git spawn ~318ms、chcp 56ms、node 基线 67ms；require 图 420+ 模块无单点 | 进程启动 + 同步 IO | 少量；打包/daemon 更划算 |
| TUI 首帧 | 6.2s；挂载期一次停顿 3.9s；阻塞窗口 CPU **74.6% = Node 模块解析/编译 + 同步文件 IO** | 打包/启动架构 | 语言无关 |
| DB 健康检查 | 28MB `sessions.db` 的 `PRAGMA quick_check` 单次 450–550ms，同步阻塞事件循环 | better-sqlite3 同步调用 | 不解决；要 worker thread |
| `check-agent-rules`（3 个主源码目录） | **4819 文件 / 60.3s** | 每目录 spawn git，非正则 | 修 spawn 后 **2.4s**（§3.1） |
| `check-repo-layout` | 4.19s | 多轮文件树遍历 + git 短命进程 | 先消重复遍历/spawn，见 §3.1 |
| `check-style-refs`（全量） | 1.38s | 绝对值已低 | 不值得 |
| `archDebtScan` | 3.51s | 逐文件解析/规则 | 先查 spawn 与重复读 |
| `repoScale` | 1.19s | 文件树统计 | 不值得 |

仓规模（`repoScale` 实测）：

- `backend/src`：**3874 个 .js / 1,109,392 行**
- `core/scripts/ci`：130 个 .js，其中 **108 个 `check-*`**
- TUI：**228 个 .js**；`App.js` 9,167 行；`useQueryBridge.js` 4,740 行
- 巨石（>2500 行）：**31 个**
- `toolUseLoopCore.js` 10,731 行；`replSession.js` 14,615 行
- 文档：设计文档 299 份、规范 239 份、md 总计 1108 份

---

## 3. 适合 rust-anything 的部分（按 ROI 排序）

| 目标 | 为什么适合 | 期望收益 | 必须注意 |
|---|---|---|---|
| **1. 仓级静态门禁**：`check-agent-rules`、`archDebtScan`、`check-repo-layout`、`check-duplication`、`check-doc-*`、`check-repo-size` | 输入=文件树，输出=findings/exit code；纯函数化后可用 `app record`（exit/stdout/stderr/files written）；Rust `regex` 线性时间 + `rayon` 并行 + 单二进制 | 60s → 数秒；整套门禁从分钟级到秒级，直接改善 AI 开发循环 | 先重构为 `scanText(path,text)->findings` 纯函数；会写 baseline 的 gate 不要直接 record；录制需 pin 环境/git 状态 |
| **2. 仓库索引 / repomap / 符号抽取**：`projectMetadataService._collectContext`、`repoMapRenderer` | 纯扫描+排序+渲染，已有 fingerprint 缓存；Rust + tree-sitter 可并行 | 大仓扫描快一个量级 | 输出必须与现有 fingerprint/cache 语义字节等价 |
| **3. Markdown 渲染/高亮/显示宽度**：`cli/markdownRenderer.js`（1816 行）、`_charDisplayWidth`、`streamMdCache` | 纯字符串函数；现有 20+ 个 markdown/width 测试可 `--from-tests` | 整段渲染可能 2–5x | **必须批量**（整段/整批行）；逐行过 napi 桥会被桥开销吃掉；主题色需 pin env |
| **4. 文件系统扫描/哈希工具**：`repo-size`、`size-audit`、`diskAnalyze`、`diskCleanup` | 8.8GB / 4.5 万文件；`blake3 + rayon` 比 Node 同步 stat 快一个量级 | 运维体检从分钟到秒 | 属运维工具，不是产品瓶颈 |
| 5. grep 纯 JS 兜底：`tools/grep.js` | 纯函数 | 有 rg 时无意义 | 直接依赖 ripgrep 更简单，不建议为兜底写 Rust |

**共同点：纯、窄、可批量、有测试/可录制、无副作用。**

### 3.1 2026-12-06 实测后修订（第一刀已落地）

阶段 0 的测量直接推翻了本表第 1 行的前提：**门禁慢的原因不是 regex/CPU，而是进程 spawn。**

| 门禁 | 修复前 | 根因 | 修复 | 修复后 |
|---|---|---|---|---|
| `check-agent-rules` | 60.3s（4819 文件） | `isSubmoduleGitlink()` 对**每个目录** spawn 一次 `git ls-files -s`：726 目录 × ~63ms ≈ 46s | 启动时一次 `git ls-files -s` 建 mode-160000 集合，按「等于或位于该路径之下」查表 | **2.4s**（25x） |
| `check-node-syntax` | 42s（默认 828 文件；8106 文件按 51ms/文件外推约 7 分钟） | 每个文件 spawn 一次 `node --check` | `vm.compileFunction`（CJS，允许顶层 `return`）+ `vm.SourceTextModule`（ESM，缺失时自动带 `--experimental-vm-modules` 重执行）+ 无 flag 时仅对模块文件回落 spawn | **0.54s**（828 文件，78x）/ 1.44s（backend/src 3874 文件）/ 3.37s（8106 文件） |

- 行为等价：`check-agent-rules` 既有测试 **39/39**；修复前后同输入同为 2 error + 5 warning / 4819 files。`check-node-syntax` 新增 `core/scripts/tests/check-node-syntax.test.js` **9/9**（顶层 return、CJS/ESM 错误、detect-module、显式 package type、无 flag 回落、默认 targets 必须命中真实源码）。
- **覆盖缺陷（2026-12-06 已修）**：默认 targets 已从迁移前的 `services/backend`、`services/ai-backend` 换成 `core/runtime/node/backend`、`core/runtime/node/ai-backend`，默认扫描 **829 → 8107 文件**；扩范围暴露的 3 个已提交语法错误已处置：`envFileImmutability.test.js` 的块注释 `**/` 提前闭合已改写（并修掉其子 runner 继承 `NODE_TEST_CONTEXT` 导致的零 TAP 假绿），两个带 `__PART3__` / `__CHUNK3__` 的截断测试文件经单修订历史与全仓生成器检索确认无法恢复、从未执行，已删除。
- **结论修订**：这两个 gate 在修复后已分别降到 2.4s / 0.54s，**不再值得 Rust 重写**；剩余成本主要是读文件与逐行判定，绝对收益 <2s，低于本方案「热点占 wall <5–10% 就不做」的判据。Rust 继续留给真正 CPU 密集、可批量、可行为录制的候选（当前首选仍是 markdown/显示宽度，需先 `bench` 证明 >1.5–2x）。
- 工具链已就绪（便携 GNU，D 盘）：`RUSTUP_HOME=D:\Portable\2-tools\rust\rustup`、`CARGO_HOME=D:\Portable\2-tools\rust\cargo`、MinGW `D:\Portable\2-tools\mingw64\mingw64\bin`；`D:\Portable\2-tools\rust\env.ps1` / `env.cmd` 一键注入。已用 `cargo new && cargo build && cargo run` 验证。
- **同工作量的纯扫描基准**（4838 文件 / 1.34M 行，读文件 + 4 个字面量计数）：Node **508ms**，Rust release **387ms**（1.3x）。I/O 主导，Rust 没有数量级优势；这也解释了为什么修复后继续 port 规则引擎的绝对收益很小。

#### 3.1.1 同批落地的其余门禁（同一根因：重复遍历 / 重复 spawn / 读全量树）

| 门禁 | 修复前 | 修复 | 修复后 | 行为等价证据 |
|---|---|---|---|---|
| `check-protocol-naming` | 11s，扫 37,933 文件，108 error | 跳过 `works/data`（运行时数据不是源码）；`scanFile` 只读一次并复用文本做豁免判定；再登记两个真实标准 A2A 名、豁免生成物 `FLAG-SURFACE.json` | **1.71s**，扫 11,444，**0 error / 11 exempt**（先降到 32，再清零） | 过滤 `works/data` 后旧/新唯一 finding **30 = 30，lost 0，added 0**；消失的 76 条全部位于 `works/data`；剩余 32 条中 25+6 为真实 A2A env、1 条是生成盘点的幽灵名 |
| `check-ssot-data` | 3.4s | 缓存 `git ls-files` / untracked；6 轮指纹 grep 合并为 1 次 `git grep -e ...` | **1.70s** | 统计逐项相同（134 语料 / 358 指纹 / 13 事实 / 8 镜像 / 2 影子副本），findings **2 = 2** |
| `check-litter` | 3.2s | 符号链接扫描与临时名扫描合并为一次遍历；只对目录/junction 调 `readlinkSync` | **1.44s** | 输出与旧实现一致（对照时仅剩的 finding 是 `core/runtime/node/backend/.khy` 影子目录） |
| `check-no-emoji` | 4s | 纯 ASCII 行快速返回；无 `\u` 转义的行跳过转义判定 | **2.74s** | **1190 = 1190**，lost 0 / added 0，`byCriterion` 完全一致（1184/5/1） |
| `check-no-amoomitm-dependency` | 1.18s | 同样跳过 `works/data`（避免对同一陈旧引用重复计数） | **1.25s**（噪声内） | 结论同为 OK |
| `check-f2e-wiring` | 0.26s | 两轮规则复用同一份已读文本缓存 | **0.27s** | 3 条方向判定输出不变 |

**被实测推翻的判断**（保留在此，避免方案继续沿用错误前提）：

1. 「仓级扫描慢在 JS 正则 / 单线程 CPU，Rust `regex`+`rayon` 可望 10–30x」——不成立。`check-agent-rules` 的 60.3s 里约 46s 是 726 次 git spawn；`check-node-syntax` 的 42s 是 828 次 `node --check` spawn。修掉 spawn 后两者分别 2.4s / 0.54s，继续 Rust 化的剩余绝对收益 <2s。
2. 「同工作量 Rust 扫描会显著更快」——不成立。4838 文件 / 1.34M 行的读文件+计数字面量，Node 508ms vs Rust 387ms（1.3x）；瓶颈在 I/O 与 Windows 文件系统，不在指令。
3. 「先做 `record` 再迁移规则引擎是最短路径」——顺序应反过来：先做**同一进程内的纯函数化 + 去 spawn + 去重复遍历**，再测量剩余成本是否值得 Rust。本轮六个门禁全部按此顺序在 JS 内完成，无需 Rust。

**四项遗留裁决（2026-12-06）**：① 语法门先修 3 个文件再把默认范围扩到真实 5 根（8107 文件 0 error）；② B8 直启入口钉 dataHome（migrations/seed/reset 等直连入口列为后续）；③ protocol-naming 登记真实 A2A 名 + 豁免生成物，32→0 error；④ 按 B7 做 PATCH 1.3.1→1.3.2，CHANGELOG 如实覆盖本批 4 个提交。落地提交：`51a063e21`（门禁与测试）、`4879d5c49`（B8）、`43ab62c19`（bump）、`4ddfddebf`（CLAUDE 版本表）；均未 push。

> 顺带发现与处置（B8）：现场不是「`server.js` 按 cwd 解析」——`@khy/shared/config/database` 在无 data-home env 时按 `__dirname` 上溯得到 `backendRoot`，再兜底到 `<backendRoot>/.khy/khyquant/data/khy-quant.db`；正常 `khy` CLI 已由 `src/bootstrap/init.js` 在 spawn 前钉住 `KHY_DATA_HOME`，真正复现路径是 **绕过 CLI 直启**（`cd core/runtime/node/backend && node server.js`，以及 migrations/seed 等直连数据库的脚本）。本轮已停掉端口 3000 上持有影子库的孤儿 `node server.js`，并将影子目录归档到 `works/data/khy/T4-transient/tmp/housekeeping/20261206-shadow-runtime-node-backend/`（归档库 720,896 字节、50 张表，不是空壳，删除前需核对唯一行）。代码侧新增 `src/bootstrap/pinDataHome.js` 并接到 `backend/server.js` 与 `ai-backend/server.js`：显式 `SQLITE_DB_PATH` / `DB_PATH` / `KHY_APP_HOME` / `KHY_DATA_HOME` / `KHYQUANT_DATA_HOME` 优先，既有 legacy 库只告警不静默切换；隔离探针（`KHY_PROJECT_DATA_HOME=temp`）验证 SQLite 落在临时数据家且不再生成 `backend/.khy`。migrations / seed / reset-database / test-db-connection 等直连入口仍未钉选，作为后续单独事项（`reset-database --force` 若统一钉选需先加备份/拒绝保护）。

---

## 4. 明确不适合的部分

| 组件 | 为什么劝退 |
|---|---|
| **Agent 主循环**：`toolUseLoopCore.js`(10.7k 行)、`replSession.js`(14.6k 行)、`toolCalling.js`、`aiGatewayGenerateMethod.js`(8k 行)、100+ provider adapter | 97% 在等网络；行为含 SSE/取消/超时/重试/降级/守卫；`record` 要真跑模型（花钱、不确定、有副作用）；迁移面巨大、收益≈0 |
| **Ink TUI**（228 文件，`App.js` 9.1k 行）与 **Electron 桌面** | 不是「函数」，是 UI 状态机；rust-anything 不覆盖 UI；首帧瓶颈是模块解析+同步 IO，正解是 esbuild 单文件 bundle、BootScreen 静态首帧、同步 IO 清出挂载路径、daemon（PERF-001/003 已写明）。且 TUI 目前是 preview 态，重写 ROI 更低 |
| **SQLite / DB 健康检查** | 已是 C 扩展；问题是同步阻塞，不是 JS 执行慢 → worker thread / 子进程 |
| **上下文压缩** | 主要成本是一次 LLM 往返；本地只有 `len/4` 估算（微秒级） |
| **网关/SSE 代理** | I/O bound，单用户本地足够；当前瓶颈是上游 idle timeout，不是本地吞吐 |
| **任何 spawn/时钟/随机/写盘路径** | 录制会真执行；Windows 下 fork 类录制还要 WSL，工程成本高 |

---

## 5. 工具本身的硬约束

1. **语言/平台**：JS/TS 支持 `go`；Node 22.6+（本机 22.18 ✅）；Windows 有 Scoop/MSVC 原生 CI；C 录制需 Linux/macOS/WSL。
2. **桥开销**：README 明说「Rust is not automatically faster」「小函数逐次过桥可能比 JIT 慢」；必须热点或批量。
3. **录制限制**：`record --from-tests` 会漏掉含函数/RegExp/循环引用的参数；markdown/gate 的入参基本是字符串，问题不大；带回调的扫描器不行。
4. **生成物位置**：`<repo>/rust/`；`enable` 会在原文件插可移除块。需要同时设计：
   - R4 上帝文件门（2500 行）；
   - `check:*` 门禁与 `check:khyos-pins` 工具链钉选；
   - B6 软著材料：第三方/生成物（`vendor/`、`*_gen.*`、`dist/`）不进登记材料。
5. **分发成本**：pip wheel + npm bundle + Electron 安装包 + Android；新增 native 二进制要处理 x64/arm64、签名、杀软（Smart App Control）。仓内已有 better-sqlite3/node-pty 先例，但每加一个二进制都是打包债。
6. **仓内 Rust 先例**：`core/delivery/extension/scripts/khy-desktop-rd/openflux`（Tauri 桌面**调研回收**，仅保留片段，未采用）——团队此前已评估并搁置过 Rust 桌面重写。

---

## 6. 落地方案（若人裁决要做）

### 阶段 0：先测量，不写代码（0.5–1 天）

- 用 `rust-anything analyze` + `profile` 跑两个真实 workload：
  - A. 门禁全量（或至少 3 个最慢的 `check-*`）；
  - B. markdown 流式渲染（用现有测试/样本，pin 主题和 TTY 参数）。
- 用 `bench` 做**含桥** A/B。
- **判据：热点函数占 wall <5–10% 就不做。**

### 阶段 1：门禁 Rust 化（最优先，风险最低）

1. 选 3–5 个最慢的：`check-agent-rules` 全量、`archDebtScan`、`check-repo-layout`、`check-duplication`、docs 漂移/数值扫描。
2. 先把扫描器重构成纯函数 `scanText(path, text) -> findings`（同时清理架构债）。
3. 两条路线二选一：
   - **A. rust-anything**：`app record` 录 CLI（exit/stdout/stderr/写文件）→ `bridge` → `record` → `gate` → `enable`；适合逐条迁移、需要强行为等价证明。
   - **B. 直接写 `khy-gate` Rust 二进制**：一个进程并发跑全部检查，输出 JSON；JS 侧只做 orchestrator。更简单，也省掉 108 个 Node 进程的启动/require 开销（每个约 67ms）。
4. 目标：整套门禁从分钟级降到秒级；先只接 commit 门，稳定后再接 CI/release。
5. 验收：与旧实现同输入同 findings（抽样 + 全量差分）；exit code 一致；不写 baseline（或写 baseline 的行为单独录制）。

### 阶段 2：Markdown / 宽度（可选，必须 bench）

1. 用 `bridge` 暴露**批量** API：`renderDocument(text, theme, cols)` 或 `renderLines(lines[])`，不要逐行调用。
2. `record --from-tests` 用现有 markdown/width 测试；再补 fuzz（随机 markdown 片段、CJK/emoji/ANSI）。
3. 只有 `bench` 证明 **>1.5–2x** 才 `enable`；否则回退。
4. 注意 pin：主题、`FORCE_COLOR`、`process.stdout.columns/rows`、宽字符宽度表版本。

### 阶段 3：仓库索引/扫描工具（按需）

- `repo-size` / `size-audit` / `diskAnalyze` / `diskCleanup` 可先用 Rust 独立二进制（blake3+rayon），不必走 rust-anything 的等价门。
- repomap/符号抽取如果要做，必须保留 fingerprint 与缓存语义；建议先只做「扫描+哈希」，渲染仍留在 JS。

### 阶段 4：运行时效率（不用 Rust，先做这些）

按仓内既有方案执行，收益更大、风险更低：

1. esbuild 单文件 bundle（PERF-001 卡点 A）；
2. BootScreen 静态首帧（纯 ANSI write，不经 Ink，PERF-006 W1-1）；
3. 挂载期同步 IO 清单化并逐项后台化/预缓存（PERF-003 P3/P4）；
4. `khy status` 三条 git 探针并行 + 异步（PERF-006 W2-1），chcp 去重（W2-3）；
5. DB `quick_check` 移 worker thread / 子进程；
6. daemon（PERF-006 W4）作为单命令/TUI 冷启动的结构性方案。

预期：TUI 首帧 6.2s → ~2s；单命令 830ms → ~300ms；这些都不需要 Rust。

### 阶段 5：如果仍要 Rust 入口

- 可用 `app front-door` 做一个只负责 `khy status` / `--version` / `doctor` 快路径的 Rust 入口，未迁移的继续回落 Node。
- 但先评估 daemon：一个常驻 Node 进程 + 薄客户端通常比「Rust 入口 + 仍然加载 Node 全图」更简单、更一致。

---

## 7. 明确不做

- 不重写 `toolUseLoopCore` / `replSession` / gateway adapters；
- 不重写 Ink TUI 或 Electron 桌面；
- 不把 SQLite 换成 Rust 来「解决」同步阻塞；
- 不为上下文压缩、token 估算做 Rust；
- 不为 SSE 代理做 Rust（除非将来多租户高并发服务端成为真实瓶颈，且实测上游不再是瓶颈）。

---

## 8. 复现命令

```powershell
# 仓规模
Set-Location D:\Portable\1-code\Khyaihub
& D:\Portable\2-tools\agent\nodejs-runtime\node.exe scripts\lib\repoScale.js

# 门禁耗时（2026-12-06 本机）
& ...\node.exe scripts\ci\check-repo-layout.js          # 4.19s, exit 1（既存影子目录）
& ...\node.exe scripts\ci\check-style-refs.js           # 1.38s, exit 0
& ...\node.exe scripts\ci\check-agent-rules.js core/runtime/node/backend/src scripts desktop/src
# ↑ 4819 files / 60.3s, exit 1（2 error + 5 warning，属既存）
Set-Location runtime\node\backend
& ...\node.exe scripts\archDebtScan.js                  # 3.51s, exit 0（31 巨石/5 循环簇）
```

> 运行时延迟数字来自既有报告与 journal 聚合，不是本次复测；门禁数字为工作树脏状态下的点测。

---

## 9. 待验证项（动手前）

- [ ] 全仓（不只 3 个目录）`check-agent-rules` 的耗时与文件数；
- [ ] `rust-anything profile` 对门禁 / markdown 的热点排序；
- [ ] 桥接后单次调用成本（决定是否需要批量 API）；
- [ ] 108 个 `check-*` 中真正耗时 Top 10 的清单；
- [ ] 门禁中会写 baseline/缓存的比例（决定 record 的可行性）；
- [ ] Rust 二进制进入 pip/npm/Electron 分发链的签名与体积影响。

---

## 10. 参考

- rust-anything：<https://github.com/erkamyaman/rust-anything>
- 仓内既有性能结论：[DESIGN-PERF-001/003/006]、[IMPL-RPT-052]
- 仓内既有延迟诊断：`khyaihub-latency-reliability-20261201`（会话 `fd4dff93…` 的 260.7s 分解）
