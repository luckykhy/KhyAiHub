<h1 align="center">Khy-OS</h1>

<p align="center">
  <b>你的 AI 主机 —— 一个终端，吃遍你所有的 AI 订阅。</b><br>
  自动省钱、自动容错；微信和手机上，随时使唤它。<br>
  安装后运行 <code>khy about</code> 可随时查看完整定位。
</p>

<p align="center">
  <a href="https://pypi.org/project/khy-os/"><img alt="PyPI" src="https://img.shields.io/pypi/v/khy-os?logo=pypi&logoColor=white&label=pip%20khy-os"></a>
  <a href="https://www.npmjs.com/package/@khy-os/khy-os"><img alt="npm" src="https://img.shields.io/npm/v/@khy-os/khy-os?logo=npm&label=npm%20%40khy-os%2Fkhy-os"></a>
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Windows-lightgrey">
  <img alt="License" src="https://img.shields.io/badge/license-Source--Available-lightgrey">
</p>

---

## 为什么是 Khy-OS

### 你遇到的问题

手里有 2~5 家 AI 订阅（Claude / Codex / Cursor / Kiro / Trae / 国内模型…），每月为一堆工具花几百块，却只能在各自的入口里分别使用——切来切去，额度浪费、用量算不清、哪家挂了只能干等。

### Khy-OS 怎么解决

把它们收进**一个终端**，一个 CLI 接入多家订阅，熔断与故障转移自动兜底，用量按人民币计价：

| 你的场景 | Khy-OS 怎么做 |
|---|---|
| 手里订阅太多，切来切去浪费额度 | 一个 CLI 接入多家订阅，熔断与故障转移自动兜底，用量按人民币计价 |
| 出门在外，想让 agent 干活 | 微信、手机上随时使唤你的 agent，活干完回来汇报 |
| 中文环境，英文命令记不住 | 中文与拼音命令、中文错误消息、国内模型与镜像优先 |
| 数据不想上云 | 数据全在本地，便携版随身带，源码可见 |

### 它不是什么

Khy-OS **不是**传统发行版意义上的操作系统：`core/runtime/boot/kernel/` 下的手写 C 内核是实验与教学资产（定位裁决见 [INIT-PRD-003]），不在安装/运行链路上。它是一个**AI 平台操作系统**——模型调用被当作系统调用统一收口，内核、应用与拓展都是挂在运行时上的可增删单元。

## 快速开始（一页通）

> **当前版本：1.3.3**（三版本轨道同步校验通过）

### 1. 装好（一条命令）

```powershell
python -m pip install -U khy-os    # 直连 PyPI；国内可用清华镜像 -i https://pypi.tuna.tsinghua.edu.cn/simple
# 或 npm 渠道：npm install -g @khy-os/khy-os（内容一致）
```

环境要求只有两条：**Python ≥ 3.8**（管安装）、**Node.js ≥ 20**（管运行，缺失时启动器自动下载便携版 22.12.0）。首启需联网拉依赖，装好后日常可离线。

### 2. 体检（装完第一件事永远是体检，不是直接开聊）

```powershell
khy preflight     # 体检 Node/依赖/PATH，每个卡点给一条可粘贴的修复命令（不启动后端，最快）
khy where         # 看装到哪了、依赖是否就绪
khy doctor        # 尝试自动修复（会启动后端做更深的检查）
```

### 3. 配一个 AI（让 khy 能替你干活）

```powershell
khy               # 进入终端
gateway config    # 交互式配一个 AI 服务商（填你自己的 key）
```

### 4. 开始用

```powershell
khy                        # 启动智能体终端，自然语言下指令
khy ai "总结这个仓库"       # 一次性 AI 调用，不进 REPL
khy gateway status         # 查看各 AI 后端的可用状态
khy guanli                 # 打开 Web 管理页（图形化管理密钥/用量/账号）
khy about                  # 产品定位一览：为谁做、凭什么、OS 何来
```

装完运行 `khy`，你会直接进入流式对话终端（TUI），用自然语言下指令即可；
`khy about` 随时查看完整产品定位。**首跑 10 分钟承诺**——卡住就提 Issue。

> 首跑会自动补装内置后端的 Node 依赖（`khy` 首次启动时进行，preflight 会明确提示进度与修复命令）。

### 5. 按需深入（只读你需要的）

| 你想干什么 | 读这篇 |
|---|---|
| 按成长阶梯一步步进阶（体检→配 AI→日常→进阶→高手） | `[OPS-MAN-043] 从 0 到高手` |
| 想知道装完到底能干什么（功能逐项清单） | `[OPS-MAN-023] 完整功能清单` |
| 按「我想要某种体验」反查该配什么 | `[OPS-MAN-024] 按需配置体验` |
| 确认运行/构建环境门槛 | `[OPS-MAN-028] 环境要求` |
| 还原源码树 / 构建自研内核 ISO 全功能 | `[OPS-MAN-037] 完整还原与全功能` |
| 完整用户指南（CLI + 管理页 + 网关运维） | `[OPS-MAN-015] 用户指南` |
| 只想看 CLI 精简版 | `[OPS-MAN-014] 用户指南-仅cli` |

## 使用示例

```powershell
khy                        # 启动智能体终端
khy preflight              # 首次运行前诊断 PATH / Node / 依赖
khy about                  # 产品定位一览：为谁做、凭什么、OS 何来
khy ai "总结这个仓库"       # 一次性 AI 调用，不进 REPL
khy gateway status         # 查看各 AI 后端的可用状态
khy doctor                 # 系统健康检查
```

## 安装

### 包管理器安装（二选一，两渠道内容一致）

```powershell
# pip 渠道
python -m pip install -U khy-os

# npm 渠道
npm install -g @khy-os/khy-os
```

### Docker Compose 一键部署

```bash
cp .env.example .env            # 可选：改端口、填 AI Key
docker compose up -d --build    # 一键启动（默认只启动 backend 一个服务）
docker compose ps               # 等 backend 变成 healthy
curl -fsS http://127.0.0.1:13000/health   # 宿主端口可用 KHY_HTTP_PORT 覆盖（真源 .env.example）
```

构建时须钉住 pip 包版本（Dockerfile 要求 `--build-arg KHY_OS_VERSION=<版本>`）：

```bash
docker compose build --build-arg KHY_OS_VERSION=1.3.3
```

端口对照（容器内固定，宿主侧可配）：

| 服务 | 容器内端口 | 宿主默认 | 环境变量 |
|---|---|---|---|
| backend API | 3000 | 13000 | `KHY_HTTP_PORT` |
| ai-backend | 9090 | 19090 | `KHY_AI_PORT` |
| web 前端 | 80 | 8080 | `KHY_WEB_PORT` |

前端与 AI 后端属按需扩展，用 profile 显式启用（`--profile web` / `--profile ai`），
端口全部变量见 [`.env.example`](.env.example)；生产部署**务必**覆盖 `JWT_SECRET`。
服务契约、健康检查、镜像构建纪律、故障排查见
[`[DESIGN-DEPLOY-001] 部署规范`](docs/10_规范/其它规范/[DESIGN-DEPLOY-001]%20部署规范.md) §3.3；
依赖来源纪律见 [`[DESIGN-DEP-001] 依赖管理规范`](docs/10_规范/其它规范/[DESIGN-DEP-001]%20依赖管理规范.md) §10。

## 配置与数据

### 配置文件位置

| 文件 | 位置 |
|------|------|
| API key / 自定义提供商 | `<数据家>/api_keys.json`、`<数据家>/custom_providers.json`（旧版 `~/.khyquant/config.json` 仅作兼容读取） |
| Token 用量 | `~/.khyquant/token_usage.json` |
| 对话记录 | `<数据家>/T1-domains/sessions/conversations/` |
| 训练数据 | `<数据家>/T1-domains/ai/training/` |
| 模型 | `<数据家>/models/`（也认 `~/.khyquant/models/` 等旧位置） |
| 命令历史 | `<数据家>/.khyquant_history`（旧位置 `~/.khyquant_history`） |

> 归属说明：`<数据家>` 由 `core/runtime/node/backend/src/utils/dataHome.js` 解析——`KHY_DATA_HOME` 显式指定优先；
> 便携部署（应用根带 `.portable` 标记）落在应用根下的 `core/works/data/khy/`；普通安装依次看固定指针
> `~/.khy/.location.json` → 已有数据的 `~/.khy` → 剩余空间最大的非系统盘 → `~/.khy`。
> 已有数据的旧 `~/.khyquant/` 原地沿用（这个名字属历史沿袭，与量化应用无关）。
> 目录内的落点查同文件的 `DATA_PATHS`（T0–T4 分层），登记真源是
> `docs/10_规范/registry/DATA-LOCATIONS.json`。以上数据目录均已 gitignore，Token 用量数据仅存于本地。

### 本地开发服务与端口

后端与前端各占一个终端窗口；端口全部可用环境变量覆盖，**真源是
`core/runtime/node/backend/src/constants/serviceDefaults.js`**：

| 服务 | 端口环境变量 |
|------|------|
| AI 管理前端（Vue 3 管理 UI） | `AI_FRONTEND_PORT` |
| 后端 API / WebSocket | `PORT`（被占用时自动探测下一个端口） |
| AI 管理后端 daemon | `AI_MGMT_PORT` |

只想用 CLI 而不开 Web 界面时，不需要起前端——直接 `.\khy.bat`（或在
`runtime\node\backend` 下 `npm run cli`）即可。

### 管理页登录

后端启动时**自动初始化**默认管理员（幂等，绝不覆盖现有密码）：密码由机器指纹 + 随机熵生成，
保存于数据家下的 `T1-domains/secrets/credentials/default-admin.json`。生产环境**务必修改默认密码**（或设置
`KHY_ADMIN_PASSWORD`）。入口、免登录桥接、重置与故障排查见
[`[OPS-MAN-003] ai-管理-访问与登录`](docs/07_OPS_运维/OPS-MAN/[OPS-MAN-003]%20ai-管理-访问与登录.md)。

## 面向开发者

### 源码运行

要求 Python ≥ 3.8、Node.js ≥ 20.18.1（阈值真源分别是根 `pyproject.toml` 与
`core/runtime/node/backend/package.json` 的 `engines`）。这是一份 monorepo（npm workspaces + pnpm workspace）：

```powershell
npm run install:core        # 只装运行时最小闭包（backend + ai-backend + @khy/shared）
npm run install:all         # 全量安装（corepack pnpm install --frozen-lockfile）

.\khy.bat                   # 仓库根目录进入 CLI（Windows；Linux/macOS 用 ./khy.sh）
```

各 workspace 可单独起服务：`core/runtime/node/backend` 下 `npm start` / `npm run dev` / `npm run cli`；
`web/ai-frontend` 下 `npm run dev` / `npm run build`。便携化开发启动器见
[PORTABLE.md](docs/06_DEPLOY_部署/DEPLOY/[DEPLOY-0101] PORTABLE.md)。

> 根 `package.json` 只登记 curated 任务入口（`check:` / `docs:` / `rules:` / `gate:` /
> `portable:` 等，见 [DESIGN-LAY-005] 第四节），**没有** `dev` / `build` 顶层脚本——
> 构建与开发命令一律落到具体 workspace。
>
> 仓库**不跟踪可再生的构建产物**：muya WYSIWYG 引擎、离线文档站的 mermaid.min.js 均由
> 同级源码按需重建（`ensure-vendor.mjs` / `npm run docs:mermaid`），开发路径 fail-soft；
> 构建产物落点与登记规则见下方「仓库结构」一节的守卫指针。

### 架构概览

**Khy-OS** 是通过 PyPI（`pip install khy-os`）和 npm（`@khy-os/khy-os`）双渠道分发的
AI 平台操作系统。模型调用被当作系统调用统一收口：**壳**（CLI/TUI）→ **漏斗**（工具唯一出口）
→ **网关**（多供应商路由，支持级联故障转移与熔断，无供应商锁定）。内核、应用与拓展都是挂在
这套运行时上的**可增删单元**——这是名字里「OS」的由来（`khy about` 有完整解释）。

```text
User → khy 命令 → Python cli.py → Node.js core/runtime/node/backend/bin/khy.js
                                          │
                         ┌────────────────┼────────────────┐
                         ▼                ▼                ▼
                   CLI Layer        Service Layer      Web API
                  (src/cli/)      (src/services/)    (src/routes/)
```

### 仓库结构（章轴 + 横切轴）

顶层按「变更原因」分轴：**平台怎么跑**进 `core/runtime/`，**东西怎么发**进 `delivery/`，
**工程面**（脚本/文档/产物）横切于所有层。同层同轴、名字即语义：

| 轴 | 目录 | 一句话定位 |
|----|------|------------|
| 章 · 运行时 | `core/runtime/` | `boot/kernel`（L0 手写 C 内核，QEMU 可引导）、`substrate/platform`（L1 Python 启动器 + `@khy/shared`/`@khy/ui-shared`/plugin-sdk + 交付编排）、`node/`（L2 全部业务：`backend` = CLI/AI 网关/各类服务/Web API，`ai-backend` 独立版本轨道） |
| 章 · 桌面壳 | `apps/` | L3 平台自带桌面端（Electron + TS） |
| 章 · 交付 | `core/delivery/` | `channel/`（L4 接入载体：khyquant 量化终端——**独立项目**、连接 Khy OS 使用非其内置组成；web 管理 UI；mobile 客户端；akshare_scripts）、`extension/`（L5 随包拓展，一个目录一个卸载；`tools/` = L6 独立开发工具） |
| 横切 | `core/entries/` | 构建产物单一根（登记于 `docs/10_规范/registry/BUILD-OUTPUTS.json`，`.gitignore`/`.dockerignore` 由该登记表派生） |
| 横切 | `core/works/` | 工程产物区：`ship/` 打包清单、`data/` 运行时数据家（T0–T4 三态）、`record/` 存证、`deploy/`/`patches/`/`design/` |
| 横切 | `core/scripts/` | CI 守卫与质量门（`npm run rules:gate` 派生自治门） |
| 横切 | `docs/` | 全套中文文档，`NN_中文/` 编号轴（01–09 生命周期阶段 / 10–19 跨阶段资产） |

**新文件放哪、怎么命名** → [`[DESIGN-LAY-011] 新增文件落位与命名规程`](docs/10_规范/DESIGN-LAY/[DESIGN-LAY-011]%20新增文件落位与命名规程.md)（四问决策树 + 命名语法总表）。
**层级名册与允许的依赖方向**真源 → [`[DESIGN-LAY-005] 仓库层级板块规范`](docs/10_规范/DESIGN-LAY/[DESIGN-LAY-005]%20仓库层级板块规范.md)，由 `npm run check:layout` 强制执行。

**结构锁**：目录结构有清单快照 `docs/10_规范/registry/STRUCTURE-LOCK.json`——新增或删除已登记条目会被
`npm run check:structure-lock` 记录（S1 观察者，不阻断）；确需变更先更新快照（version+1），
并在提交信息加 `structure-lock-approved-by: <批准人>`。

### 版本同步

版本号由 `core/scripts/ci/check-version-sync.js` 强制校验：**三条独立版本轨道、共 10 个真源**
（组内必须一致，组间刻意不同）；发布时 `core/scripts/release/publish-dual.sh` 从单一 `--version`
输入同步。不要在 `core/runtime/substrate/platform/khy_platform/__init__.py` 中硬编码 `__version__`——它从
`pyproject.toml` / 已安装元数据动态解析，硬编码会导致版本同步检查失败��

| 轨道 | 成员（组内必须一致） | 当前版本 |
|---|---|---|
| **G1 主 khy-os 包**（4 源） | `pyproject.toml` / npm manifest / `backend/package.json` / `modules.json` | 1.3.3 |
| **G2 ai-backend 生态**（3 源） | `ai-backend/package.json` / `@khy/shared` / `@khy/plugin-sdk` | 1.6.5 |
| **G3 浏览器 UI 包**（3 源） | `@khy/ui-shared` / `ai-frontend` / `khyquant-frontend` 依赖声明 | 0.1.0 |

## 文档导航

- 文档总索引：[docs/00_INDEX_文档索引.md](docs/00_INDEX_文档索引.md)
- 概念入门（Agent / Tool Calling / MCP / LLM 等）：`docs/02_CONCEPTS_概念入门/`
- 设计与实现记录：`docs/03_DESIGN_设计/`、`docs/04_IMPL_实现/`；社区资源 API 见 [IMPL-DOC-005](docs/04_IMPL_实现/其它实现/%5BIMPL-DOC-005%5D%20社区资源%20API%20实施记录.md)
- 部署与运维手册：`docs/06_DEPLOY_部署/`、`docs/07_OPS_运维/`
- 规范与规则登记表：`docs/10_规范/`（`RULES-REGISTRY.json` 是规则真源）

`docs/` 顶层采用**单一编号轴**：`01`–`09` 是生命周期阶段，`10`–`19` 是跨阶段资产。
离线文档站（`docs/**/*.html`）随仓库提供，可直接用浏览器打开；首次克隆后跑一次
`npm run docs:build` 生成图表引擎，Mermaid 图表才会渲染（在此之前留白但不会报错）。

## 贡献与维护

- AI 助手与维护者指南（架构速查、工程规则、代码风格、评审清单）：[AGENTS.md](AGENTS.md)；同一份内容的人类指南见 [CONTRIBUTING.md](.github/CONTRIBUTING.md)
- 便携模式说明：[PORTABLE.md](docs/06_DEPLOY_部署/DEPLOY/[DEPLOY-0101] PORTABLE.md)
- 工程红线（零硬编码、状态透明、活动超时、终端渲染）详见 AGENTS.md 的「工程规则」章节。

提交前建议跑这几道门：

```powershell
node core\scripts\ci\check-agent-rules.js --changed   # 工程红线静态体检
npm run check:layout                                   # 顶层层级与依赖方向
npm run check:structure-lock                           # 结构锁：清单快照 drift（S1 只记录）
npm run check:hygiene                                  # 智能体卫生：临时物/junction/根级白名单外条目
npm run rules:gate                                     # 规则门（pr 档；commit 档更快）
npm run rules:apply -- <改动文件路径>                    # 查「我要改这个文件，适用哪些规则」
```

规则登记表在 `docs/10_规范/registry/RULES-REGISTRY.json`，**门的成员资格由登记表派生**；
覆盖率与红线用 `npm run rules:coverage` 查看。

> 维护者导航：仓库根条目按六族分组索引见 [docs/00_INDEX_仓库根.md](docs/00_INDEX_仓库根.md)——机器契约族位置即契约，永不动。

代码风格：JS 用 2 空格缩进、单引号、分号；命名 camelCase（JS）/ snake_case（Python）；面向用户的字符串用中文，代码注释用英文。

## 许可

**基于执行轨迹记录与链路校验技术的AI助手平台**（Khy-OS）采用 **Source-available（源码可见）** 模式：
可免费下载、运行、学习与非商业使用；复制、修改、再分发源码及商业使用需获得作者
（孔浩原 / Kong Haoyuan）的书面许可。
