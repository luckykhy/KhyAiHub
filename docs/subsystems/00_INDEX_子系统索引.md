# 子系统设计参考（Subsystem design references）

> 对应 magpie 的 `docs/subsystems/README.md`：每个子系统一份设计参考，
> 描述职责、运行时路径、状态与契约。改动某子系统时先读其参考，再核对源码。

## 维护约定

- 改动某子系统时，**同一 PR** 更新其 owning reference。
- 事实只放一处，其他文档**链接**而非复制实现细节。
- 新增参考至少包含：职责与边界、真源、主运行时路径、状态流转、约束、验证命令、失败/兼容行为。

## 子系统索引

| 子系统 | 参考（现有真源） |
|---|---|
| AI 网关 | `docs/03_DESIGN_设计/` 中网关相关设计；源码 `runtime/node/backend/src/services/gateway/aiGateway.js` |
| CLI 路由/别名 | `runtime/node/backend/src/cli/router.js`、`aliases.js` |
| 桌面端 | `apps/khyos-desktop/`；`delivery/channel/web/ai-frontend/` |
| 数据落点 | `docs/10_规范/registry/DATA-LOCATIONS.json`（`LAYOUT-007`） |
| 版本同步 | `AGENTS.md` §版本同步；`scripts/ci/check-version-sync.js` |
| 规则遵守保障 | `docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-111] 规则遵守保障机制.md` |
| 软著就绪 | `docs/10_规范/registry/COPYRIGHT.json`；`[DESIGN-IP-001]` |
| 可交付性基线 | `docs/10_规范/registry/`；`[DESIGN-DELIV-001/002]` |

## PR 语义变更描述

对每个受影响子系统，说明可观测变更（触发条件 + before/after 行为），含接口/状态/兼容/失败行为变更，链接参考、实现与验证证据。
