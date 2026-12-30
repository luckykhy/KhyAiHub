# [DESIGN-GIT-005] Git 分支与远端治理规范

<!-- RULES-REGISTRY: PROCESS-015 -->

> 版本: 1.0.0 · 状态: 生效 · 负责人: governance-team · 创建日期: 2026-12-05
> 规则 ID: `PROCESS-015`（治理总纲展示编号 `GOV-GIT-001`）
> 关联: [DESIGN-GIT-001] Git 工作流规范 · [DESIGN-GIT-003] Git 自动化治理规范 ·
> [DESIGN-GIT-004] 提交时机规范 · [OPS-MAN-009] github-分支保护基线
> 守卫: `core/scripts/ci/check-git-hygiene.js`（S1 观察者，只告警恒 exit 0）

---

## 1. 约束

1. **分支命名**：只允许 `main` 主干 + `feat/<slug>`、`fix/<slug>`、`chore/<slug>`、`refactor/<slug>`、`docs/<slug>`、`wip/<slug>-<yyyymmdd>`；禁止 `backup/*` 长期分支，禁止同一提交挂多个同义名字。
2. **生命周期**：已并入 `main`（`git rev-list --count main..<br>` = 0）的分支 7 天内用 `git branch -d` 删除；未合并且 30 天无提交的分支先做 `archive/<name>` annotated tag + bundle，再 `-D`；同时存活的工作分支不超过 12 个。
3. **备份不是分支**：备份 = `refs/tags/archive/<name>` + `bundle` + SHA-256，并复制一份到仓库所在磁盘之外；禁止用长期分支当备份。
4. **远端最小集**：只保留 `origin`（KhyAiHub 权威仓）与 `gitee-private`（Gitee 私有镜像）；禁止重建同 URL 的重复远端（如 `khyaihub-ssh`）；退役远端（`private`、`khy-mirror`）不得复加；禁止 `git fetch --all --prune`，逐远端执行。
5. **main 卫生**：本地 `main` 是 source 集成线，`origin/main` 是分发线；两者可能无共同祖先，**禁止 `pull`/`merge`/`rebase` 交叉**；禁止 force-push。
6. **工作树与 stash**：只保留主工作树；agent 工作树统一放 `.claude/worktrees/` 或显式 `D:/Temp/...`，任务结束必须 `git worktree remove` 或 `git worktree prune`；stash 最多 3 条、存活不超过 14 天，drop 前必须导出 patch 并建 `refs/patches/stash-N` 锚点，孤儿 stash 永不 drop。
7. **推送**：`push`、`force-push`、删除远端分支、改写已推送历史属不可逆操作，**必须用户明确点头**（`CLAUDE.md` R1 / `PROCESS-001`）；远端凭据不得落盘或进提交（R2）。
8. **提交粒度**：一条 workstream 一个提交；只 `git add -- <显式路径>`，禁止 `git add -A` / `git commit -a`。

## 2. 授予权力

见约束边界：

- 授权 AI 在**非主干分支**、门禁 0 error、显式路径清单三条件下自行 `commit`；
- 授权按 `[OPS-MAN-009]` 的分支保护基线配置 `main` / `master`；
- 授权在满足第 2 条保全流程后删除已归档的本地分支。

不授予 `push`、`force-push`、删除远端分支或改写已推送历史的权力。

## 3. 提供福利

把「分支怎么开、远端怎么配、什么时候能推」收敛为一条可检索规则，避免 Git 操作分散在 `[DESIGN-GIT-001]` / `[DESIGN-GIT-003]` / `[DESIGN-GIT-004]` 与 `[OPS-MAN-009]` 四处；守卫把漂移变成可见 warning，而不是等分支膨胀到几十个才发现。

## 4. 反例

- 在主干直接开发后 `git push --force`。
- 用 `backup/main-r3..r10` 之类的日期分支当备份，合并后永不回收。
- 两个 remote 指向同一 URL（`origin` 与 `khyaihub-ssh`），删除时只删一个。
- `main` 的 upstream 指向已退役的 `khy-mirror`，每次门禁基线漂移。
- 一次提交把全仓几百个未提交改动裹进来（`git add -A`）。
- 把 PAT / SSH key 写进 `.git/config` 或提交信息。

## 5. 校验方式

```powershell
node core/scripts/ci/check-git-hygiene.js          # S1 观察者，只告警，恒 exit 0
node core/scripts/ci/check-git-hygiene.js --json   # 机器可读
node core/scripts/ci/check-git-hygiene.js --list   # 列出阈值与判据
```

判据：分支数 > 12、已合并分支过期 > 7 天、prunable worktree、stash > 3 或最老 > 14 天、两个远端 URL 重复、`branch.<name>.remote` 指向不存在的远端、非 trunk 分支同 SHA 别名。

按 `[DESIGN-PROCESS-002]`，本守卫当前为 **S1 观察者**：只记录 warning、恒 exit 0；升 S3 前需按 `PROCESS-006` 积累样本，不得直接阻断。

## 6. 例外

- 紧急安全修补可在门禁未全绿时提交，但须在提交信息写明跳过项；
- 发布 / 回滚类操作按 `[DESIGN-GIT-001]` §5 处理；
- 软著 / 取证需要的旧快照分支，可保留为 `archive/*` tag + bundle，不保留为本地分支。

## 7. 版本记录

| 版本 | 日期 | 变更 |
|---|---|---|
| 1.0.0 | 2026-12-05 | 首版：分支/远端/工作树/stash 治理 + `check-git-hygiene.js`（S1）。 |
