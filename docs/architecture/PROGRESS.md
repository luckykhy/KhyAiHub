# 整理进度（PROGRESS）

## 阶段 0 状态

阶段 0：已完成，等待用户确认进入阶段 1。

## 步骤表

| 步骤 | 状态 | 说明 |
|---|---|---|
| 前置门核验 | 已完成 | 记录分支 `chore/monorepo-restructure`、tag `pre-restructure` 等环境信息 |
| `.aiignore` 与 AGENTS 约束 | 已完成 | 根 `.aiignore` 与 AGENTS.md 读取约束，提交 `ad289178e` |
| 逐端冒烟 | 已完成 | 共 10 项：2 pass / 0 fail / 8 no-baseline，详见 `docs/architecture/BASELINE.md` |
| BASELINE / PROGRESS 记录 | 已完成 | 本文档与 `docs/architecture/BASELINE.md` |
| 独立复核 | 已完成 | 阶段 0 复核通过，等待用户确认后进入阶段 1 |

## 验证结果

详见 [`docs/architecture/BASELINE.md`](BASELINE.md)：

- 汇总计数：pass 2 项 / fail 0 项 / no-baseline 8 项（共 10 项）。
- pass：`backend: version-sync`、`ai-backend: start + /api/health 探活`。
- 冒烟后工作树未提交项：0。

## 待确认

- 冒烟中 `fail` 项：0 项，无原因。
- 冒烟中 `no-baseline` 项：8 项，原因均为命令启动失败（`spawn_error`），非检查判红：
  - `npm` 可执行文件找不到（`spawn D:\Portable\2-tools\agent\nodejs-runtime\npm ENOENT`）：`backend: test:node`、`web: ai-frontend build`、`desktop: typecheck`、`khyquant: build`、`repo: check:layout`、`repo: check:structure-lock`、`repo: check:hygiene`。
  - `flutter` 可执行文件找不到（`spawn flutter ENOENT`）：`mobile: flutter analyze`。
- 冒烟后工作树未提交项：0。

## 下一阶段清单

阶段 1 待用户确认后执行：

1. 列出未跟踪大目录清单（只列不执行）。
2. 补齐 `.gitignore`。
3. 给出 3 个已跟踪二进制的处置建议。
