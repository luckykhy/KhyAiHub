# ADR 总目录

> 技术决策记录（Architecture Decision Records）唯一入口。
> 新决策先查本表与 [`ADR-TEMPLATE.md`](ADR-TEMPLATE.md)；已接受条目不改写历史，变更用新 ADR 取代。

## 决策清单

| 编号 | 决策 | 状态 | 日期 | 关联 |
| --- | --- | --- | --- | --- |
| [ADR-0001](ADR-0001-规划与决策记录落点.md) | 规划与决策记录的落点 | Accepted | 2026-12-24 | MGMT-PLAN-013 |
| [ADR-0002](ADR-0002-能力唯一实现登记表.md) | 能力唯一实现登记表作为去重判据 | Accepted | 2026-12-24 | FEATURE-OWNERSHIP |
| [ADR-0003](ADR-0003-设备链路单轨鉴权.md) | 跨端设备链路单轨鉴权与端口真源 | Accepted | 2026-12-24 | F-01..F-06 |
| [ADR-0004](ADR-0004-统一时间线单一真源.md) | 统一时间线是跨端状态的单一真源 | Accepted | 2026-12-24 | 过程式工作规范 |
| [ADR-0005](ADR-0005-仓库根封闭白名单.md) | 仓库根目录保持封闭白名单 | Accepted | 2026-12-24 | LAYOUT-005 / STRUCTURE-LOCK |
| [ADR-0006](ADR-0006-手机端项目工作区与双端连接契约.md) | 手机端项目工作区与双端连接契约（P1 本机闭环 / P2 同步方向） | Accepted | 2026-12-29 | mobile-studio-20261229 / RUNTIME-008 |
| [ADR-0007](ADR-0007-手机插件市场直连源与Agent调用契约.md) | 手机插件市场直连源、本地安装与 Agent 调用契约 | Accepted | 2026-12-30 | mobile-direct-market-20261230 / RUNTIME-008 |
| [ADR-0008](ADR-0008-Android系统桌宠与Khy状态联动.md) | Android 系统桌宠与 Khy 状态联动 | Accepted | 2026-12-30 | android-pet-20261230 / RUNTIME-008 |

## 开工前怎么查

1. 按模块名或关键词在上表找相关条目；有 Accepted 条目就按其约束做。
2. 若本次改动会违背某条 Accepted 结论：先停下，写新 ADR 取代它，再写代码。
3. 没有相关条目但涉及跨模块契约/协议/存储/端口/能力归属：先写 Proposed ADR，评审后再实施。
