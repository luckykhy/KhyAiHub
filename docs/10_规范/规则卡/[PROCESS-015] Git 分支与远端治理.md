---
name: Git 分支与远端治理
id: PROCESS-015
domain: PROCESS
nature: 约束为主，兼权力与福利
scope: "全部分支创建、远端配置、push / fetch / force-push、分支保护基线与远端同步操作"
priority: P1
trigger: "创建分支、添加或修改远端、push、配置分支保护、同步 GitHub/Gitee 时"
constraint: "分支命名按 [DESIGN-GIT-001] §1；禁止在主干直接开发；AI 可在非主干、门禁 0 error、显式路径清单三条件下自行 commit，push 必须用户明确点头；force-push / 删除远端分支 / 改写已推送历史属不可逆操作，必须先问人；远端凭据不得落盘或进提交。"
grants: "见约束边界：授权 AI 在满足三条件时自行 commit；授权按分支保护基线配置 main/master；不授予 push、force-push、删除远端分支或改写历史的权力。"
benefit: "把「分支怎么开、远端怎么配、什么时候能推」收敛为一条可检索规则，避免 Git 操作分散在 DESIGN-GIT-001/003/004 与 OPS-MAN-009 四处。"
exception: "紧急安全修补可在未全绿时提交，但须在提交信息写明跳过项；发布/回滚类操作按 [DESIGN-GIT-001] §5 处理。"
version: "1.0.0 (2026-12-05)"
status: active
ssot: "docs/10_规范/DESIGN-GIT/[DESIGN-GIT-005] Git 分支与远端治理规范.md"
formerly: GOV-GIT-001
owner: governance-team
---

# [PROCESS-015] Git 分支与远端治理

<!-- RULES-REGISTRY: PROCESS-015 -->

> **规则卡** · 格式依据 [MGMT-STD-008] §1（frontmatter 14 字段 + 六小节）。
>
> **字段真源**是 `docs/10_规范/registry/RULES-REGISTRY.json`（GOV-TOOL-006 校验），
> 本文件由 `node core/scripts/docs/gen-rules-cards.js` 生成，**禁止手改**（同 [MGMT-STD-007] R6 对 .html 孪生件的约束）。
> 正文原文在 `ssot` 指向的位置：docs/10_规范/DESIGN-GIT/[DESIGN-GIT-005] Git 分支与远端治理规范.md。

## 约束

分支命名按 [DESIGN-GIT-001] §1；禁止在主干直接开发；AI 可在非主干、门禁 0 error、显式路径清单三条件下自行 commit，push 必须用户明确点头；force-push / 删除远端分支 / 改写已推送历史属不可逆操作，必须先问人；远端凭据不得落盘或进提交。

## 授予权力

见约束边界：授权 AI 在满足三条件时自行 commit；授权按分支保护基线配置 main/master；不授予 push、force-push、删除远端分支或改写历史的权力。

## 提供福利

把「分支怎么开、远端怎么配、什么时候能推」收敛为一条可检索规则，避免 Git 操作分散在 DESIGN-GIT-001/003/004 与 OPS-MAN-009 四处。

## 反例

见 `ssot` 指向的真源原文；本卡不复制反例，以免与真源漂移。

## 校验方式

人工评审（该规则暂无机械守卫）

## 例外

紧急安全修补可在未全绿时提交，但须在提交信息写明跳过项；发布/回滚类操作按 [DESIGN-GIT-001] §5 处理。

## 版本记录

- 1.0.0 (2026-12-05) 初版 / 迁移自 GOV-GIT-001
