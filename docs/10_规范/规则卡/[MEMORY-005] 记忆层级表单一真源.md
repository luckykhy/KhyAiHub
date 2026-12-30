---
name: 记忆层级表单一真源
id: MEMORY-005
domain: MEMORY
nature: 约束为主
scope: 记忆物理层级（L0 索引 / L1 四类本体 / L2 短期会话 / L3 冷卸载 / L4 归档 / L5 派生 / L6 每项目 / N 非层禁地）
priority: P1
trigger: "新增、改名或迁移任何记忆物理位置时"
constraint: "记忆层级表以 MEMORY-RECORD-SCHEMA.json 的 memoryLayers 为单一真源，设计文档与运营 README 与其同源；四条形态断言为 error 级（where 不得出现 .khy/ 前缀、markdown 记忆根只允许一个、同一 where 不得被两行认领、L1 行 carrier 必须登记进 designatedEntries），where 的存在性断言为 WARN（jest 临时数据家 / pip 形态 / KHY_OS_ROOT 外置三种形态未测，不把本机形态导出成 CI 判据）。"
grants: "见约束边界：授权在同一棵树内调整目录名与归类，只要 memoryLayers 同步更新且四条断言仍绿。"
benefit: "「层级混乱」不再复发：人只有一个地方查记忆在哪，守卫能断言没有第二个记忆根、没有 .khy 影子树。"
exception: "N 非层禁地行登记的是「不许再当层用」的位置，不计入 markdown 记忆根计数。"
version: "1.0.0 (2026-11-27)"
status: active
ssot: "docs/10_规范/DESIGN-MEM/[DESIGN-MEM-006] 记忆与维护元数据生命周期规范.md §7"
formerly: 无
owner: backend-team
enforcement: "docs/10_规范/registry/MEMORY-RECORD-SCHEMA.json memoryLayers / core/scripts/ci/check-memory-schema.js"
---

# [MEMORY-005] 记忆层级表单一真源

<!-- RULES-REGISTRY: MEMORY-005 -->

> **规则卡** · 格式依据 [MGMT-STD-008] §1（frontmatter 14 字段 + 六小节）。
>
> **字段真源**是 `docs/10_规范/registry/RULES-REGISTRY.json`（GOV-TOOL-006 校验），
> 本文件由 `node core/scripts/docs/gen-rules-cards.js` 生成，**禁止手改**（同 [MGMT-STD-007] R6 对 .html 孪生件的约束）。
> 正文原文在 `ssot` 指向的位置：docs/10_规范/DESIGN-MEM/[DESIGN-MEM-006] 记忆与维护元数据生命周期规范.md §7。

## 约束

记忆层级表以 MEMORY-RECORD-SCHEMA.json 的 memoryLayers 为单一真源，设计文档与运营 README 与其同源；四条形态断言为 error 级（where 不得出现 .khy/ 前缀、markdown 记忆根只允许一个、同一 where 不得被两行认领、L1 行 carrier 必须登记进 designatedEntries），where 的存在性断言为 WARN（jest 临时数据家 / pip 形态 / KHY_OS_ROOT 外置三种形态未测，不把本机形态导出成 CI 判据）。

## 授予权力

见约束边界：授权在同一棵树内调整目录名与归类，只要 memoryLayers 同步更新且四条断言仍绿。

## 提供福利

「层级混乱」不再复发：人只有一个地方查记忆在哪，守卫能断言没有第二个记忆根、没有 .khy 影子树。

## 反例

见 `ssot` 指向的真源原文；本卡不复制反例，以免与真源漂移。

## 校验方式

人工评审（该规则暂无机械守卫）

## 例外

N 非层禁地行登记的是「不许再当层用」的位置，不计入 markdown 记忆根计数。

## 版本记录

- 1.0.0 (2026-11-27) 初版 / 迁移自 无
