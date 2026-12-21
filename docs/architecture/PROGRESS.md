# 整理进度（PROGRESS）

## 阶段 0 状态

阶段 0：已完成，等待用户确认进入阶段 1。

## 步骤表

| 步骤 | 状态 | 说明 |
|---|---|---|
| 前置门核验 | 已完成 | 记录分支 `chore/monorepo-restructure`、tag `pre-restructure` 等环境信息 |
| `.aiignore` 与 AGENTS 约束 | 已完成 | 根 `.aiignore` 与 AGENTS.md 读取约束，提交 `ad289178e` |
| 逐端冒烟 | 已完成 | 2026-12-21 修正 npm 调用（`node -e` 调 `node_modules/npm/bin/npm-cli.js`）后补跑 7 项 npm 依赖检查；flutter 仍不可用。最终 10 项：pass 7 / fail 1 / no-baseline 2，详见 `docs/architecture/BASELINE.md` |
| BASELINE / PROGRESS 记录 | 已完成 | 本文档与 `docs/architecture/BASELINE.md`（含最终结果更新） |
| 独立复核 | 已完成 | 阶段 0 复核通过，等待用户确认后进入阶段 1 |

## 验证结果

详见 [`docs/architecture/BASELINE.md`](BASELINE.md)：

- 最终计数：pass 7 项 / fail 1 项 / no-baseline 2 项（共 10 项）。
- pass（7 项）：`backend: version-sync`、`ai-backend: start + /api/health 探活`、`web: ai-frontend build`、`desktop: typecheck`、`khyquant: build`、`repo: check:structure-lock`、`repo: check:hygiene`。
- fail（1 项）：`repo: check:layout`。
- no-baseline（2 项）：`backend: test:node`、`mobile: flutter analyze`。

## 待确认

- 冒烟中 `fail` 项：1 项
  - `repo: check:layout`（退出码 1）：`entry-buffer 超出基线（基线 2463，实测 2480）—— 只允许下降`（2480 处入口缓冲缺件：manifest-missing 265 处、promotion-incomplete 2215 处）。
- 冒烟中 `no-baseline` 项：2 项
  - `mobile: flutter analyze`（保留）：`spawn flutter ENOENT`，flutter 仍不可用。
  - `backend: test:node`：2026-12-21 补跑中 npm 调用已修正（改为 `node -e` 调 `node_modules/npm/bin/npm-cli.js`），可启动但 `node` 执行超时 1800000ms（`world.run 'node' timed out after 1800000ms`），记 no-baseline，原因不再是 npm ENOENT。
- 冒烟补跑日期：2026-12-21；原 npm ENOENT 的 7 项已在修正 `npm` 调用后重跑（其中 6 项 pass、1 项 fail），另 `backend: test:node` 转为超时 no-baseline。
- 本工作流引入的未提交项：0（执行当时工作树干净）；当前另有 6 个外部并行进程改动的未提交文件（`runtime/node/backend/src/cli/tui/AGENTS.md`、`runtime/node/backend/src/cli/tui/app.js`、`runtime/node/backend/src/cli/tui/ink-components/App.js`、`runtime/node/backend/src/cli/tui/ink-components/useAppSessionState.js`、`runtime/node/backend/src/utils/terminal/mouseButtons.js`、`runtime/node/backend/tests/cli/tui/mouseButtons.test.js`），不归本工作流；本工作流未触碰、不清理，由并行改动方自行提交或处理。

## 下一阶段清单

阶段 1 待用户确认后执行：

1. 列出未跟踪大目录清单（只列不执行）。
2. 补齐 `.gitignore`。
3. 给出 3 个已跟踪二进制的处置建议。
