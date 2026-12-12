# LESSONS.md — 从合并工作中学到的教训

> 对应 magpie 的 `LESSONS.md` 纪律：每次合并后把"当天做错的事"写成规则
> （规则 + 为什么 + 证据 + seen 次数）。seen ≥3 的规则毕业进
> `docs/code-standards.md`（本仓对应 AGENTS.md 工程规则 / `docs/10_规范`）。
>
> 本文件是**活文档**：新教训追加到末尾；毕业的规则从本文件移除并链到真源。

## 读取顺序

1. 改代码前先读本文件。
2. 每条教训：**规则** → **为什么** → **证据** → **seen 次数**。
3. seen ≥3 的规则必须毕业到真源（AGENTS.md / `docs/10_规范`），并在本文件移除、留链接。

## 已毕业（仅链接）

- 硬编码端点/端口/路径 → `AGENTS.md` 规则 1（`RUNTIME-001`）。
- 含糊状态描述 → `AGENTS.md` 规则 2（`RUNTIME-002`）。
- 硬超时 kill → `AGENTS.md` 规则 3（`RUNTIME-003`）。
- ANSI 滚动区 → `AGENTS.md` 规则 4（`RUNTIME-004`）。
- 修复先复现 / 新增先提问 / 删除先报部位 → `AGENTS.md` 规则 5–7。

## 进行中的教训（seen <3）

### 网关 401 真因是 env 压过持久 token，而非密钥错误
- **规则**：排查 401 时先查 `PROXY_AUTH_TOKEN` 等 env 是否覆盖持久 token，再查密钥。
- **为什么**：多数据家分叉 + env 注入导致桌面/Claude 401，上游 429 被合成为 200 空 end_turn。
- **证据**：memory `khyaihub-gateway-token-and-port-facts.md`（2026-12-08）。
- **seen**：1。

### 看护/畸形参数诊断需上下文最小值自适应
- **规则**：门控分类函数测 per-call 读 `process.env` 时，env 必须每次调用前重设；`require.cache` 重载隔离不了进程级 env。
- **证据**：memory `khyaihub-env-gate-probe-pitfall.md`（2026-11-23）。
- **seen**：1。

### file-ratchet 基准是 merge-base 非 HEAD
- **规则**：零行为重构用黄金 journal 探针 + `fc /b` 取证；全仓已超基线时只比对 finding 集合。
- **证据**：memory `khyaihub-file-ratchet-semantics.md`。
- **seen**：1。

### 黄金 journal 探针 sessionId 必须唯一化
- **规则**：`runToolUseLoop` 探针用固定 sessionId 会经 `sessions.db` 泄漏跨轮状态造成假差异。
- **证据**：memory `khyaihub-loop-probe-sessionid-leak.md`（2026-11-22）。
- **seen**：1。

### bundle mtime ≠ 构建配置时代
- **规则**：改源码必须 `esbuild-modules.js --module khy --prod` 再拷回安装位；bundle mtime 不能证明构建配置。
- **证据**：memory `khyaihub-standalone-bundle-rebuild.md`。
- **seen**：1。

### 桌面端运行中 app 不反映源码改动
- **规则**：构建前先确认用户在不在跑；运行中 app 需 `npm run build` + 重启。
- **证据**：memory `khyaihub-desktop-app-runtime-facts.md`。
- **seen**：1。

## 贡献

新增教训：追加到"进行中的教训"，格式：规则/为什么/证据/seen。毕业时移除并链到真源。
