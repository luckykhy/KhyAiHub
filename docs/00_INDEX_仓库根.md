<!-- 文档分类: INDEX | 阶段: 常驻 | 上位: [MGMT-STD-001] 第 1.3 条 / [DESIGN-LAY-005] -->
# 00_INDEX — 仓库根楼层索引

> 核对日期：2026-12-29。根目录共 **45 项**（13 目录 + 32 文件，不含 `.git/`），按消费方分为六族。
> 本索引描述**当前物理树**，不把历史迁移方案写成现状。根条目变更须同步结构锁与 `[DESIGN-LAY-005]`；工具按根路径读取的条目属于契约面，不得只改文档。

## ① 架构目录 — 7 项

| 条目 | 当前职责 | 已跟踪文件数 |
| --- | --- | ---: |
| `core/runtime/` | L0–L2：内核、Python 启动/共享包、Node 运行时 | 8544 |
| `core/delivery/` | L4–L6：用户渠道、独立项目接入载体与扩展 | 1811 |
| `apps/` | L3：平台桌面宿主 | 519 |
| `docs/` | 长期文档单一真源；含文档站生成目录 `html/` | 2212 |
| `core/scripts/` | CI、构建、发布、维护与脚本测试 | 586 |
| `works/` | 数据、记录、材料与生产准备物，职责见 `works/README.md` | 572 |
| `core/entries/` | 入口真源索引与可再生产物单一根 | 83 |

## ② 工具与生成目录 — 5 项

| 条目 | 性质 |
| --- | --- |
| `.github/` | GitHub 工作流与协作配置（31 个已跟踪文件） |
| `.git/` | 版本库元数据，不参与层级与文档统计 |
| `.zcode/` | 工具私有本机目录，不作为项目结构真源 |
| `node_modules/` | 依赖安装产物，不入库 |
| `dist/` | 构建产物，不入库；可再生产物按登记表归位 |

## ③ 机器契约文件 — 16 项

- **包管理与 Python 打包（7）**：`package.json`、`package-lock.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`.npmrc`、`pyproject.toml`、`MANIFEST.in`
- **git 与编辑器（3）**：`.gitignore`、`.gitattributes`、`.editorconfig`
- **容器与部署（4）**：`Dockerfile`、`docker-compose.yml`、`fly.staging.toml`、`.dockerignore`
- **便携标记与环境模板（2）**：`.portable`、`.env.example`

`package.json` 的 `workspaces` 与 `packageManager` 是工作区和包管理器入口；仓库约定 pnpm 为唯一安装入口，独立构建子项目按各自清单执行。

## ④ 启动入口文件 — 9 个文件

`khy.bat`、`khy.sh`、`khy-cli.bat`、`khy-standalone.cmd`、`khy-env.bat`、`start-web.cmd`、`install-khy.ps1`、`portable-setup.bat`、`portable-setup.sh`

这些入口被安装器、便携脚本和文档按根路径引用；位置属于兼容契约，迁移必须同批更新消费方。

## ⑤ 人读文档与规则入口 — 4 项

`README.md`、`AGENTS.md`、`CLAUDE.md`、`CHANGELOG.md`

`docs/` 承载长期文档；根文档只承担 GitHub、AI 工具和用户约定识别的入口职责。

## ⑥ 工具规则与品牌资产 — 1 个文件 + 1 个目录

- `.clinerules`：Cline 生态指令入口。
- `core/vibe_images/`：品牌/吉祥物/壁纸资产，按路径引用，迁移须先清引用面。

## 当前边界

- `business/` 尚未物理化；业务上下文仍在 `core/runtime/node/backend/src/services/domain/`。
- 文档迁移不等于业务目录迁移。旧数据目录与历史方案条目不得仅因本索引更新而被搬动或删除。
- 根普通文件为 30 个；结构锁快照中的 `Portable.lnk` 当前未出现在物理树中，本索引不将其计为现存入口。新增根条目前先查结构锁和层级规范，不把本索引当成新增授权。
