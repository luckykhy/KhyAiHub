# `docs/11_报告/历史/` — 历史沿革与已归档产物

> 本目录存放**历史记录**：调研报告、归档记录、以及曾被当作"历史"提交进仓库的原始产物。
> 这些是沿革证据，**不是活文档**——读者要找当前规范，请去 `docs/10_规范/`。

## 已移出仓库的产物

### `stash_patch.txt`（5.2 MB / 135,346 行原始 git diff）

2026-11-25 移出仓库。原因：它是一坨**原始 git diff**，而 diff 的内容本身就是 git 历史——
把 diff 再存一份进仓库，只会让两份漂移（且占 5.2 MB 跟踪体积）。

内容仍在 git 历史里，可按需取回：

```bash
# 该文件由提交 6b567f0c（"docs: 运维、项目管理与报告"）引入
git show 6b567f0c:docs/11_报告/历史/stash_patch.txt

# 或按 blob 直接取（HEAD 中的 blob sha）
git cat-file blob 26ab5af64a9e27f8197ff946c36e7edc8cbf6102
```

移出前已做无损校验：仓库内副本与 `git cat-file blob HEAD:` 输出**逐字节相同**
（5,404,979 bytes，EOL 归一化后 sha256 均为
`21e1cc9d2d4d902c`（前缀；全值 64 位十六进制，形态像密钥故不落盘，
用 `git hash-object` 或 `git cat-file blob` 自行复算比对））。
另在本机仓库外保留了同一份副本。

## 同批清理的近重复备份

`core/runtime/node/backend/src/services/gateway/` 下两个带日期的 `.bak-<日期>-fix` 文件
（`claudeAdapter.js.bak-20261009-fix` 120 KB、`aiGatewayGenerateMethod.js.bak-20261009-fix` 323 KB）
已于 2026-11-25 删除。删除前已 `git grep` 确认**全仓无任何 require 引用**
（唯一提及是 `.gitignore:392` 的说明注释）；原文件均在版本控制内，
`.gitignore:394` 的 `*.bak-*` 规则本就覆盖它们。备份只会让两份漂移，故删。
