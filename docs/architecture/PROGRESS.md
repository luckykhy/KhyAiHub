# 整理进度（PROGRESS）

## 阶段 0 状态

阶段 0：已完成，等待用户确认进入阶段 1。

## 阶段 1 状态

阶段 1：已完成隔离：A B C D+3 小项已移入 ../KhyAiHub-quarantine/；E 未执行；works/data 跳过；.zcode 暂留。

## 步骤表

| 步骤 | 状态 | 说明 |
|---|---|---|
| 前置门核验 | 已完成 | 记录分支 `chore/monorepo-restructure`、tag `pre-restructure` 等环境信息 |
| `.aiignore` 与 AGENTS 约束 | 已完成 | 根 `.aiignore` 与 AGENTS.md 读取约束，提交 `ad289178e` |
| 逐端冒烟 | 已完成 | 2026-12-21 修正 npm 调用（`node -e` 调 `node_modules/npm/bin/npm-cli.js`）后补跑 7 项 npm 依赖检查；flutter 仍不可用。最终 10 项：pass 7 / fail 1 / no-baseline 2，详见 `docs/architecture/BASELINE.md` |
| BASELINE / PROGRESS 记录 | 已完成 | 本文档与 `docs/architecture/BASELINE.md`（含最终结果更新） |
| 独立复核 | 已完成 | 阶段 0 复核通过，等待用户确认后进入阶段 1 |
| 阶段 1 盘点 | 已完成 | 只列不执行，产出 `docs/architecture/STAGE1-INVENTORY.md`：43 项 / 23,050.3 MB / 168,522 文件；可隔离 5 批（A 18521.7 MB、B 513.5 MB、C 474.7 MB、D 69.0 MB、E 1305.7 MB）；跳过 `works/data`（2134.6 MB）；不可整体移动 10 项；`.gitignore` 缺口 0；3 个已跟踪二进制建议保留；等待用户确认分批隔离 |
| 阶段 1 隔离执行 | 已完成 | 按用户确认「全部不含 E」移动批次 A/B/C（含 3 小项）/D，共 20 条路径、20,109,467,515 bytes（19,177.9 MB）至 `../KhyAiHub-quarantine/`；E 未执行、`works/data` 跳过、`.zcode` 暂留；批次 B `entries/electron` 失败（EPERM）；各批冒烟 15 条全部 pass；详见 `docs/architecture/STAGE1-INVENTORY.md` §6 |

## 验证结果

详见 [`docs/architecture/BASELINE.md`](BASELINE.md)：

- 最终计数：pass 7 项 / fail 1 项 / no-baseline 2 项（共 10 项）。
- pass（7 项）：`backend: version-sync`、`ai-backend: start + /api/health 探活`、`web: ai-frontend build`、`desktop: typecheck`、`khyquant: build`、`repo: check:structure-lock`、`repo: check:hygiene`。
- fail（1 项）：`repo: check:layout`。
- no-baseline（2 项）：`backend: test:node`、`mobile: flutter analyze`。
- 阶段 1 盘点统计（只列不执行，2026-12-21）：清单 43 项，合计 23,050.3 MB / 168,522 文件；`ignored=true` 33 项（tracked 均为 0）、`ignored=false` 10 项（tracked 合计 104）；`ignored=false` 且 `tracked=0` 的 `.gitignore` 缺口 = 0；跳过 `works/data`（2134.6 MB / 69,997 文件）；可隔离提案 A–E 共 29 项，合计 20,884.4 MB / 98,143 文件（另有 3 个可隔离项未列入批次，待确认）。本轮未移动/删除任何文件，未重跑冒烟，冒烟结果仍以阶段 0 `BASELINE.md` 为准。
- 阶段 1 隔离批次冒烟汇总（2026-12-21，ISO `batchSmokes`）：共 15 条，**pass 15 / fail 0 / no-baseline 0**（全部退出码 0）。分批次：A 3/3 pass；B 3/3 pass；C 5/5 pass（含 `web: ai-frontend build`、`khyquant: build`）；D 4/4 pass（含 `desktop: typecheck`）。structure-lock S1 观察者 drift 计数 2→3（`.cache` 消失）→4（`.workbuddy` 消失）；check:hygiene findings 3→1（`.workbuddy` 两条 tmp-name 消失）；详见 `docs/architecture/STAGE1-INVENTORY.md` §6。

## 待确认

- 冒烟中 `fail` 项：1 项
  - `repo: check:layout`（退出码 1）：`entry-buffer 超出基线（基线 2463，实测 2480）—— 只允许下降`（2480 处入口缓冲缺件：manifest-missing 265 处、promotion-incomplete 2215 处）。
- 冒烟中 `no-baseline` 项：2 项
  - `mobile: flutter analyze`（保留）：`spawn flutter ENOENT`，flutter 仍不可用。
  - `backend: test:node`：2026-12-21 补跑中 npm 调用已修正（改为 `node -e` 调 `node_modules/npm/bin/npm-cli.js`），可启动但 `node` 执行超时 1800000ms（`world.run 'node' timed out after 1800000ms`），记 no-baseline，原因不再是 npm ENOENT。
- 阶段 1 隔离异常 / 待确认：
  - 批次 B 失败 1 条：`entries/electron`（EPERM: operation not permitted, rename 'D:\Portable\1-code\Khyaihub\entries\electron' -> 'D:\Portable\1-code\KhyAiHub-quarantine\entries\electron'），未移动；见 `docs/architecture/STAGE1-INVENTORY.md` §6.1。
  - `distRecheck`：`webDist=true`、`khyquantDist=true`（web/khyquant 构建已重新生成各自 `dist`）、`kernelBuild=false`、`zcodeStillThere=true`、`worksDataStillThere=true`。
  - 暂留 / 未执行 / 跳过：`.zcode` 暂留（含本工作流草稿 `.zcode/workflow-drafts/`）；批次 E 未执行（用户选择不含 E）；`works/data` 跳过。
  - `repo: check:structure-lock` drift 计数升至 4（`.cache`、`.workbuddy` 已登记条目消失；S1 观察者恒 exit 0），如需更新结构锁快照待用户确认。
- 冒烟补跑日期：2026-12-21；原 npm ENOENT 的 7 项已在修正 `npm` 调用后重跑（其中 6 项 pass、1 项 fail），另 `backend: test:node` 转为超时 no-baseline。
- 本工作流引入的未提交项：0（执行当时工作树干净）；当前另有 6 个外部并行进程改动的未提交文件（`runtime/node/backend/src/cli/tui/AGENTS.md`、`runtime/node/backend/src/cli/tui/app.js`、`runtime/node/backend/src/cli/tui/ink-components/App.js`、`runtime/node/backend/src/cli/tui/ink-components/useAppSessionState.js`、`runtime/node/backend/src/utils/terminal/mouseButtons.js`、`runtime/node/backend/tests/cli/tui/mouseButtons.test.js`），不归本工作流；本工作流未触碰、不清理，由并行改动方自行提交或处理；隔离执行后 `postIsoDirty` 仍为这 6 项。

## 下一阶段清单

阶段 1 隔离已完成，等待用户确认进入阶段 2：

1. 阶段 2：只写 `docs/architecture/PLAN.md`（目标树、旧→新映射、依赖顺序、每步验证与回滚、apps 边界约束），待用户确认。
