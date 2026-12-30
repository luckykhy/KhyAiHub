# CLAUDE.md — Khy OS 项目章程

<!-- RULES-REGISTRY: LAYOUT-002, PROCESS-001, PROCESS-002, PROCESS-003, PROCESS-007, PROCESS-010, SECURITY-001 -->
<!-- 根级 .md 自 2026-09-28 裁决起不再生成 .html 孪生 -->


> 本文件是 opencode / Claude Code / Codex / ZCode 等 AI 编码助手的**项目章程真源**。
> 第一章红线 R1–R4 与第二章行为准则 B1–B5 的**强制真源就在本文件**——`[OPS-MAN-169]` 只
> 是索引与导读，规则语义以本文件为准（元规则 `[MGMT-STD-008]` §0 定义）。
> 第二章 **B6 是唯一例外：它是指针**，语义真源为 `[DESIGN-IP-001]`（规则 `PROCESS-010`）。
> 开始工作前，**必须**读完第一章与第二章。

---

## 一、红线 R1–R4（破了就停，不许绕）

**任一破线 = 立即停手，须用户明确点头方可继续。** 四条均登记于
`docs/10_规范/registry/RULES-REGISTRY.json`（PROCESS-001 / PROCESS-002 / SECURITY-001 / LAYOUT-002）。

| ID | 红线 | 一句话 | 强制真源 / 守卫 |
| --- | --- | --- | --- |
| **R1**<br>`PROCESS-001` | **分支纪律** | 禁止直接在主干开发。AI 可在分支上、门禁全绿时自行 `commit`；**`push` 必须用户明确点头** | 本文件 §一 R1；分支保护基线见 `[OPS-MAN-009]`；提交信息禁 AI 署名由 `core/scripts/ci/check-commit-message.js` 硬拦 |
| **R2**<br>`SECURITY-001` | **密钥防泄露** | 真 key/token **永不以明文进 bundle / 源码 / 提交**（出厂内置密钥仅允许 XOR 混淆形态随包分发，明文形态严禁出现），只经 env 变量瞬时注入、绝不落盘；发包前 `wheel` 对已知泄露 key **0 命中**；占位 key 必须一眼假 | 本文件 §一 R2；密钥注入真源 `core/runtime/node/backend/src/services/customProviderRegistrar.js`；密钥家族见 `[OPS-MAN-169]` §4.6 与 `[OPS-MAN-058]`「密钥/凭证」；出厂件明文形态由 `core/scripts/ci/check-change-safety.js`（`builtin-key-plaintext`，判据委托 `core/scripts/check_builtin_keys.py`）执行 |
| **R3**<br>`PROCESS-002` | **多轨道版本同步** | 三条版本轨道各内部完全一致，组间刻意不同（详见下方版本轨道表） | 本文件 §一 R3；守卫 `core/scripts/ci/check-version-sync.js` |
| **R4**<br>`LAYOUT-002` | **上帝文件门** | 任何文件不得**新增**超过 2500 行（`KHY_ARCH_GOD_FILE_LOC` 可调）；拆解走 god-file governance（同名 re-export + DI 保字节等价） | 本文件 §一 R4；阈值真源 `core/runtime/node/backend/src/services/domain/project/projectHygiene/thresholds.js` 的 `godFileLoc()`（回退 env `KHY_ARCH_GOD_FILE_LOC`，默认 2500）；扫描 `core/runtime/node/backend/scripts/archDebtScan.js` 的 R2 |

### R3 版本轨道表（真源：`check-version-sync.js` 的 `specs` 数组）

三条轨道共 **10 个真源**，**组内必须完全一致，组间刻意不同**。
（2026-11-25 由 9 校正为 10：`core/scripts/ci/check-version-sync.js:38-82` 的 `VERSION_SPECS`
实为 10 项；该脚本 :16 自己的注释 "Nine sources" 同样过期。）

| 轨道 | 成员（组内必须一致） | 当前版本 |
| --- | --- | --- |
| **G1 主 khy-os 包**（4 源） | `pyproject.toml`（pip）、`core/works/ship/npm/package.json`（npm 渠道清单）、`core/runtime/node/backend/package.json`（`khy --version`）、`core/works/ship/modules/modules.json`（模块化打包清单） | 1.3.2 |
| **G2 ai-backend 生态**（3 源） | `core/runtime/node/ai-backend/package.json`、`core/runtime/substrate/platform/packages/shared/package.json`（`@khy/shared`）、`core/runtime/substrate/platform/packages/plugin-sdk/package.json`（`@khy/plugin-sdk`） | 1.6.5 |
| **G3 浏览器 UI 包**（3 源） | `core/runtime/substrate/platform/packages/ui-shared/package.json`、`web/ai-frontend/package.json`（其 `@khy/ui-shared` 依赖声明）、`core/delivery/channel/khyquant/frontend/package.json`（其 `@khy/ui-shared` 依赖声明） | 0.1.0 |

- `core/runtime/substrate/platform/khy_platform/__init__.py` 的 `__version__` **运行时动态解析**（从 `pyproject.toml` /
  已安装元数据），**不得硬编码字面量**——`check-version-sync.js` 会故意让硬编码回归失败。
- `core/scripts/release/publish-dual.sh` 在发布时从单一 `--version` 输入同步 **G1 的前三处**
  （`pyproject.toml` / `core/works/ship/npm/package.json` / `core/runtime/node/backend/package.json`）；
  `core/works/ship/modules/modules.json` 由构建流程或人工维护，最终由
  `check-version-sync.js` 统一校验 G1 全 4 源一致。
- G2 与 G1 的版本**刻意不同**：ai-backend 与 `@khy/shared` 作为捆绑单元随 pip wheel 一起
  发布、共同开发，因此共享一条独立版本轨道。
- G3 是**依赖声明对齐**而非版本号对齐：两个前端应用的 `@khy/ui-shared` 依赖必须精确等于
  `core/runtime/substrate/platform/packages/ui-shared/package.json` 的版本。

**R3 只管「一致」，不管「时机」。** 何时该 bump、命名与递增怎么定、何时推 GitHub/Gitee、
哪些操作由什么条件自动触发（避免依赖人工判断发布时机）—— 见
**`PROCESS-005`** 的真源 [`[DESIGN-SEMVER-002] 版本管理与发布触发规范`](docs/10_规范/其它规范/[DESIGN-SEMVER-002]%20版本管理与发布触发规范.md)。
其边界：**只自动化「推 tag 之后」的长链路，不放宽本文件 R1（`PROCESS-001`）的推送红线**。

---

## 二、行为准则 B1–B6

- **B1 先想再写**：动手前讲清改什么、为什么、影响面（开工前先答 `docs/08_MGMT_项目管理/MGMT-PLAN/[MGMT-PLAN-014] 开发前自检清单模板.md` 的四问；答不清不改代码）。
- **B2 目标驱动执行**：给定**可验证的成功标准** → **自循环到验证通过** → 才回报；多步任务
  **先列 plan、每步带 verify**；**没跑过验证不许说「修好了」**。
  单任务自循环轮数上限 6。
- **B3 外科手术式改动**：只动该动的；不顺手重构；god-file 抽取保函数体字节不变。

### B4 引导式搜索（禁止无目标全量读取）

**本仓规模让「全量读」字面不可行**：`docs/` 有 265 份设计文档与 234 份规范（2026-11-25 实测），
`AGENTS.md` 1,352 行，`core/runtime/node/backend/src/services/tool/toolUseLoopCore.js` 10,799 行（单文件即占约 1/4 可用上下文）。

处理多文件任务时**必须**按此序，禁止跳步直接 Read：

1. **Grep 关键符号定位**——按**符号名**而非文件名（本仓同名文件多，按名找会改错；
   设计文档先查 `docs/03_DESIGN_设计/00_INDEX_设计-分类索引.md`）
2. **Glob 列出目标目录结构**，把握组织逻辑
3. **仅 Read 最相关的 2–3 个文件**
4. **大输出任务**（守卫全量扫描、日志分析、多源调研）先按 `PROCESS-001` 委派判据评估是否交子智能体

> 与 `[DESIGN-ARCH-052]`（任务驱动读取与搜索范围规划）同一意图：精准而非全知。
> 规则登记 `PROCESS-007`；真源 `[DESIGN-ARCH-121]` §K-06。

### B5 压缩保留清单

上下文压缩（`contextCompressor.js`）时**必须保留**以下四类，不得被摘要吞掉：

1. **所有已修改文件的完整路径列表**
2. **失败的测试用例及其错误堆栈**
3. **当前任务尚未完成的剩余步骤**
4. 【khyos 专属】**本次已跑过的守卫及其结论**——三守卫绿灯不得被压缩掉，避免重复跑

> **机制现状（2026-09-18 实测）**：`contextCompressor.js` 已有 **任务锚点保护**
> （`:745`，首条 user 消息以 `<original_task>` 原文注入，上限 1500 字符）
> 与 **`PreCompact` hook 通路**（`:624`，支持 `additionalContext` 注入）。
> 故本清单**不只是文档约定**——可由 `core/works/data/khy/hooks.json` 的 `PreCompact` 钩子
> 把清单注入压缩提示，见 `[DESIGN-PROCESS-002]` S1→S3 落地阶梯。

### B6 软件著作权就绪（指针）

**AI 是工具，人的意愿是导向。** 登记审查拒绝的是「**没有人的意愿**」，不是「**用了 AI**」——
AI 生成原型、**自行决定架构与算法**、按人的提示词反复修改完善，都是允许的工程方式。
本仓**不限制 AI 使用比例，也不限制 AI 的决策权**，只要求**人的意愿可追溯、产出结果可解释**。

四条硬线（语义真源 `[DESIGN-IP-001]`，规则 `PROCESS-010`）：

1. **人的意愿必须作为导向**——每次改动答得上「谁要的、要什么」；架构、算法、数据模型
   **可由 AI 提出并决定**，但决策依据要落进 `docs/03_DESIGN_设计/`；
2. **提交信息不带 AI 作者署名**——禁止 `Co-Authored-By: <AI>`、`Generated with <AI>`；
   已在 `core/scripts/ci/check-commit-message.js` 做成 **`commit-msg` 钩子硬拦截**（不依赖 S1 观察者守卫）。
   根治靠 AI 工具开关：Claude Code 需 `~/.claude.json` 设 `"includeCoAuthoredBy": false`
   （**默认 `true`，不显式关闭就持续注入**，届时每次提交都要手工删尾注）。
3. **结果要人能接住**——进登记材料候选的代码，人必须能解释（判据是可解释性，不是生成方式）；
4. **第三方代码不进登记材料**——`vendor/`、`*_gen.*`、`*_blob.h`、`dist/`、`out/` 等；
   借鉴边界另见 `[DESIGN-SOURCING-001]`。

> 完整判据（含正反例、AI 执行清单、评审清单、一页决策树）见
> `[DESIGN-IP-001] 软件著作权就绪规范`。
> 与 `B1`（先想再写）的关系：`B1` 管「动手前讲清」，`B6` 管「动手后仍要解释得清」。

**B6 的日常落点（申报进行中，别把材料做退步）**：

| 什么 | 在哪 |
|---|---|
| 三字段机器可读真源（守卫读这份） | `docs/10_规范/registry/COPYRIGHT.json` |
| 定名依据 / 被淘汰候选 / 版本号论证 | `[MGMT-OTHER-006]` |
| 人拍板的逐字原话 | `evidence/01_人类贡献/决策记录.md` **D-名2** |
| 递交件与逐件状态 | `evidence/06_申报材料/递交核对表.md` |

四条动作：**改界面标题/产品名/版本串** → 跑 `check-copyright-readiness.js` 看五处一致有没有退化、
受影响截图重拍；**新增可展示功能** → 其命令输出可作证据时补进 `evidence/03_图片/`
（真实数据、不摆拍、**不裁剪不修图**）；**增删模块** → 复核 60 页选材与说明书主要功能是否仍对得上
（**名称里每个词都得在页内有代码**，选材的仓库侧镜像 = `registry/COPYRIGHT-MATERIALS.json`，两份一起改）；**代码进登记候选前** → `[DESIGN-IP-001]` 附录 A 九问逐条答得上。
版本口径：**登记版本与工程版本是两件事，不互相绑定**（人 2026-10-10 明示）。登记版本见
`docs/10_规范/registry/COPYRIGHT.json`，**取得软著证书前固定不变**；工程版本 `1.3.x` 是开发线，
独立演进。005 §九 要求「申请表与鉴别材料页眉」这两份**申报材料之间**一致，不是要跟工程版本对上。

---

### B7 版本递增位由人定（MINOR / MAJOR 必须问）

**AI 不得自行决定工程版本的 MINOR 或 MAJOR 递增。** 需要往前推小版本或大版本时，
**必须主动询问**：给出判据（命中 T1 功能新增还是 T2 行为/破坏性变更）、影响面
（哪些对外契约 / CLI 用法 / 数据格式受影响）、建议递增到几，然后等人明示。

| 档 | 谁决定 | 为什么 |
|---|---|---|
| **PATCH**（开发态批次 bump） | AI 可自行 | T4 已预授权；语义中立，猜错代价只是号跳快一格 |
| **MINOR / MAJOR** | **必须人点头** | 二者携带对外语义——MINOR 宣称"有新功能"，MAJOR 宣称"有破坏性变更"。猜错的代价不是号难看，而是**版本号对用户说谎**：把内部重构宣成功能新增，或把破坏性变更藏进 MINOR |

这不是"尊重一下流程"：版本号是用户判断要不要升级的**唯一依据**，而 T1/T2 的判据
（CHANGELOG 段位）是机械的，机械判据答不出"这算不算用户可见的新功能"。

**执行面（硬闸，不是约定）**：`node core/scripts/release/version-mode.js bump --minor|--major
--approved-by <批准人>`。缺 `--approved-by` 脚本直接拒绝执行并一个字节都不写。
判据真源 `[DESIGN-SEMVER-002]` §2.2 R-2a。

> 与 R1 同一思路：R1 说「AI 可自行 commit，但 push 必须用户明确点头」，这条说「禁止 AI 自动决定版本语义」。
> 都是**对外可见的判断归人，机械执行归 AI**。commit 落在本机、可 `reset` 回退，属机械执行；
> push 会发布到远端、不可撤回，属对外可见，故仍归人。

### B8 数据家只有一个，临时文件不进仓库根

**状态目录一律经 `utils/dataHome` 解析器取址，临时脚本/探针一律放
`core/works/data/khy/T4-transient/tmp/`。禁止在仓库根（或任何子目录）造
`.khy` / `.khyos` / `.khy-runtime`。**

为什么单独立一条：这不是卫生问题，是**复发了六次没修掉根因**的问题。

| 时间 | 发生了什么 |
|---|---|
| 2026-10-02 | W9′ 把项目数据家迁进 `core/works/data/khy`，`getProjectDataHome()` 默认值随之改掉 |
| 2026-10-05 ~ 10-11 | 先后六次清理仓库根的两棵影子树，每次归档进 `.khyos/housekeeping/<日期>*` |
| 2026-10-12 | 第七次。**但这次修的是根因**：10 处 `path.join(process.cwd(), '.khy')` / `'.khyos'` 字面路径 |

根因是那 10 处 cwd 相对的写者（`healAuditService` / `healEscalationService` /
`dbHealthService`×3 / `sessionTraceSummary` / `a2aAgentLifecycle` / `a2aConfig` /
`DiscoverSkillsTool` / `credentials` 扫描）。它们形如
`path.join(process.cwd(), '.khy')` / `'.khyos'`，任何 cwd=仓库根 的进程都会另造一棵树，
于是「在仓库根敲 `khy`」和「在别处敲 `khy`」看到的是两套会话、两套缓存、两份
heal 审计——`khy doctor` 的结论也随你从哪个目录敲而变。前六次只清文件没改代码，
所以每次都复发。

**已落地**（2026-10-12）：上述 10 处全部改为经 `utils/dataHome` 解析；`check-repo-layout.js`
新增仓库根影子目录检查（`root-shadow-dir`），出现即亮红。

**执行面（硬闸，不是约定）**：`node core/scripts/ci/check-repo-layout.js` 报
`root-shadow-dir` 即未完成。

> 与 B7 同一思路：B7 说「对外可见的判断归人」，这条说「路径解析归解析器，不归 cwd」。
> cwd 是调用方的偶然状态，拿它当数据家的锚点，等于让同一份代码在不同目录下写成不同结果。

收工清理义务（落位、收工三问、定期清理）见 `AGENTS.md` §智能体卫生契约；操作规程真源 `[DESIGN-LAY-011]`。

### B9 人机协作（指针）

工具审批、澄清、计划审批与跨端展示的唯一语义真源是
`docs/10_规范/其它规范/[DESIGN-AGENT-003] 人在环交互与工具审批统一契约.md`（规则 `AGENT-003`）。
本节只做指针：preflight 不能执行，最终裁决归 `executeTool` / `requestPermission`；红线不可记住，Unknown 按 R2 fail-closed。

---

## 三、验收门禁

会亮红灯的命令 = 「做完的定义」，任一红即未完成（完整清单见 `[OPS-MAN-169]` §一）：

```
node --check <改动文件>                                  # 语法
<相关 jest / node:test 全绿>                             # node:test 文件须 node --test
node core/scripts/ci/check-change-safety.js --changed          # 三守卫之一
node core/scripts/ci/check-agent-rules.js --changed            # 三守卫之二
node core/scripts/ci/check-repo-layout.js                      # 三守卫之三：层级/根目录/索引/任务入口
node core/scripts/ci/check-gov-rules.js                        # 治理总纲十板块 + 规则登记表
node core/scripts/ci/check-copyright-readiness.js              # 软著就绪（改动触及界面标题/产品名/版本串/模块增删时必跑，0 error）
npm run arch:god --workspace core/runtime/node/backend             # 改动文件不得新增超限
node core/scripts/ci/check-style-refs.js                        # 五端样式引用：桌面三层同登记/类名可生成/var() 有定义（**全量跑，勿按 --changed**）
khy doctor                                                # 系统健康总检
```

> 三守卫须在**仓库根**跑；untracked 新叶子须**显式**传路径扫描。
> `arch:god` 只定义在 `core/runtime/node/backend/package.json`，须带 `--workspace core/runtime/node/backend`
> 或先 `cd core/runtime/node/backend`。
> `check-style-refs.js` **只能全量跑**（仓根约 2.3s）。它不读 `GIT_BASE_REF`，且 `--changed`
> 模式下改动集里没有 `desktop/src/renderer` 下的 `.ts/.tsx` 时，G-B 会验 0 个类名
> 却仍 exit 0 —— 正是该守卫要消灭的「把没检查报成通过」形态，故不接入 `--changed` 链路。
> 它的 G-A/G-B/G-C 三条判据是 `check-aesthetics.js`（只读 6 个主题文件、只做单向校验、
> 不断言类名可生成、`CONTRAST_ENDS` 仅含 web/khyquant）的结构性补强，两者并存不互相替代。

---

## 四、项目概述

**Khy OS** 是一个通过 PyPI（`pip install khy-os`）和 npm（`@khy-os/khy-os`）分发的 AI 平台
操作系统。它启动一个可扩展的应用运行时。产品定位的代码真源是 `core/runtime/node/backend/src/constants/positioning.js`（语义真源 `[INIT-PRD-004]`）：启动横幅、`khy about` 与品牌文案都从它取词。**khyquant（量化交易终端）是独立项目**，连接 Khy OS
使用，**不是** Khy OS 的内置部分（`core/delivery/channel/khyquant/` 只是随平台分发/接入的载体）。完整架构速查与关键入口点见 `AGENTS.md`。

---

## 五、代码风格与语言策略

- **语言**：用户用中文则回复中文，用英文则回复英文；代码、标识符、注释用英文；面向用户的
  字符串用中文。
- **JS**：2 空格缩进、单引号、分号；命名 camelCase。
- **Python**：4 空格缩进；命名 snake_case。
- **安全**：不提交 `.env`、凭据、`node_modules/`；API key 存于数据家的 `api_keys.json`（旧版 `~/.khyquant/config.json` 仅作兼容读取）
 （已 gitignore）。模型导出不再有密码门，请改为在部署/网络层控制访问。

---

## 六、当前工作焦点：CC 模式 TUI（长期子系统，2026-09-09 起）

> 本节是**工作焦点指针**，不是章程；第一章与第二章红线不受本节影响。
>
> **2026-09-17 更正**：本节原定性为「限期任务，完成后应删除本节」，与事实不符——CC TUI 已
> 演进为 `core/runtime/node/backend/src/cli/tui/` 下 163 个 `*.js` 文件的**长期子系统**，拥有专属约束
> 真源（同目录 `AGENTS.md`）、专属门禁（`npm run check:tui-gates`），并在
> `[DESIGN-NAM-001]` §194 登记为项目级环境变量（`KHY_CC_TUI`）。自此按长期模块维护，
> 不再按限期任务处置。

CC 模式 TUI 是 Khy 品牌化的 Claude Code 风格终端界面，以 `KHY_CC_TUI=1` 门控，
Legacy 模式默认不变。

> **当前状态：预览态（2026-11-22 实测）** —— `core/runtime/node/backend/src/cli/tui/utils/ccMode.js:35-37`
> 的 `isCcPreview()` 恒返回 `true`：`CcApp` 的 AI 回应是 `收到: <文本>` 回声桩（未连接 AI 网关），
> slash 命令只回显「预览模式：未执行」。真正接线的只有 `/copy`、Ctrl+E、Ctrl+R、鼠标选择/复制，
> 以及手机联动命令桥（`ink-components/CcApp.js:898-928`）。
> 因此本节所有条目都只能按「预览态」理解，不得据此宣称 CC 已是可用会话。

### 必读文件（按优先级）

1. **`core/runtime/node/backend/src/cli/tui/AGENTS.md`** — CC TUI 工程约束（红线、门控、渲染、性能）
2. **`docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-081] Claude Code TUI 1复刻实施计划.md`** — 完整设计规范
3. **`docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-079] TUI界面设计规范.md`** — 界面设计规范

> 外部视觉素材（5 个参考文件，`INDEX.md` / `README.md` / `color-style-spec.md` /
> `interaction-spec.md` / `visual-mockup.md`）位于仓库**外**的
> `D:\Portable\Docs\design\claude-code-tui\`，属**可选参考**，不在版本控制内；
> 规范以仓库内 079/081 为准。

### 核心约束（速览）

| 约束 | 要求 |
|------|------|
| **零破坏** | 所有 CC 模式代码通过 `KHY_CC_TUI=1` 门控，默认行为不变 |
| **渲染安全** | 禁止 DECSTBM 滚动区、`\x1B[2J`；使用 ED0 + 绝对定位（呼应 `AGENTS.md` 工程规则 4） |
| **性能底线** | 冷启动 < 100ms、渲染 < 16ms、内存 < 50MB |
| **品牌合规** | 使用 "Khy" 品牌，禁止 "Claude Code" 文本 |
| **调整大小** | Resize 无残影（防抖 50ms + 增量更新） |

### 文件组织

```
core/runtime/node/backend/src/cli/tui/
├── AGENTS.md              ← 工程约束真源
├── app.js                 ← 入口
├── ink-components/        ← Ink 组件（Cc 前缀 = CC 模式专用）
├── utils/                 ← 工具函数（cc 前缀 = CC 模式专用）
├── hooks/                 ← React Hooks
└── theme/                 ← 主题
```

### 门控模式

```javascript
// ✓ 正确
if (process.env.KHY_CC_TUI === '1') {
  return <CcComponent />;
}
return <LegacyComponent />;

// ✗ 错误
const color = isCcMode ? '#00D4D4' : '#00BCD4'; // 禁止在组件内判断
```

### 验收标准

- `KHY_CC_TUI=1 khy` 启动后显示 CC 风格 UI —— 预览态下这是**回声界面**（AI 回应为 `收到: <文本>` 回声桩、slash 命令回显「预览模式：未执行」），**不是**可用会话；判定预览态看 `ccMode.js:35-37` 的 `isCcPreview()`
- Legacy 模式（无门控）行为与修改前逐字节相同
- 冷启动 < 100ms
- Resize 无残影
- 所有设计素材中的视觉规范对齐
- `npm run check:tui-gates` 通过

---

## 关联规则索引

- `AGENTS.md` —— AI + 人的维护指南（工程规则 1–12 = RUNTIME-001~004 / 007~010 与 PROCESS-008 / 010 / 013 / 014 的语义真源）
- `docs/10_规范/registry/RULES-REGISTRY.json` —— 规则单一真源登记表（本文件红线与 B4/B5/B6 均已登记）
- `[OPS-MAN-169]` —— 规则索引层与导读（不是真源）
- `[MGMT-STD-008]` —— 规则编写与管理规范（元规则）
- `[DESIGN-ARCH-121]` §K-06 —— B4/B5 的借鉴来源与实测依据
- `[DESIGN-IP-001]` —— **B6 的语义真源**（规则 `PROCESS-010`，软件著作权就绪）

---

*最后更新：2026-12-12（v2.2.2：向当前代码对齐——工程版本开发线 `1.2.x`→`1.3.x`；AI 署名硬拦截所在钩子由 `pre-commit` 更正为 `commit-msg`；API key 位置由 `~/.khyquant/config.json` 更正为数据家 `api_keys.json`；关联规则索引里 AGENTS.md 的工程规则范围由 1–4 更正为 1–12；§四 补定位真源指针）。v2.2.1 / 2026-09-18：文档归夹链接维修——[DESIGN-ARCH-079/081/071/111/113/118] 与
[IMPL-RPT-015] 移入 DESIGN-ARCH/ 与 IMPL-RPT/ 子目录后，修正本文件与 AGENTS.md 共 7 处入站路径；
孪生 HTML 经 npm run docs:build 重生成。v2.2.0：§二 新增 **B4 引导式搜索** 与 **B5 压缩保留清单**——
本仓 265 份设计文档 / 1,352 行 AGENTS.md / 10,799 行 toolUseLoopCore.js 使「全量读」字面不可行；
B5 实测已具备机制通路（`contextCompressor.js:745` 任务锚点 + `:624` `PreCompact` hook 支持
`additionalContext`），故非纯文档约定。v2.1.0 / 2026-09-17：§六 由「限期任务（完成后删除）」
更正为「长期工作焦点」——CC TUI 已成长为 163 文件的子系统，补登 079 界面规范、
`check:tui-gates` 门禁，外部素材路径降为可选参考。v2.0.0 / 2026-09-15 章程重建：恢复
§一 R1–R4 与 §二 B1–B3 为可解析真源；R3 由「双渠道」更正为三轨道 9 源；R4 阈值真源路径
更正为 `domain/project/`）*

<!-- khy-metadata:pointer START — managed by `khy metadata link`; edits inside this block are overwritten -->
## Maintainability metadata — read `core/works/record/ai/` first

Before changing this project, read the machine-generated seed docs in `core/works/record/ai/`
(this repo is designed to stay maintainable even without AI):

1. **`core/works/record/ai/MAP.md`** — skeleton & navigation: tech stack, entry points, build/run/test commands, directory tree, key symbols.
2. **`core/works/record/ai/CONTEXT.yaml`** — machine-readable contracts: stack, entry_points, build, deps, per-file symbols.
3. **`core/works/record/ai/GUARDS.md`** — red lines & how to maintain this project *without* AI.

If `core/works/record/ai/SKELETON.auto.md` is present, the three files above are human-authored and
authoritative; `SKELETON.auto.md` is the machine-derived structural layer. All are kept
current deterministically by `khy metadata refresh` plus a git pre-commit hook.
<!-- khy-metadata:pointer END -->
