# 双 toolCalling 风险表与权限语义差异清单（T-010）

> 台账：`D:\智能体学习中\问题跟踪台账.md` T-010。止血日期：2026-11-22。
> 真源关系见两份文件的头部「边界声明」：
> - 主 backend：`core/runtime/node/backend/src/services/tool/toolCalling.js`（唯一工具执行漏斗，fail-closed 链）
> - ai-backend：`core/runtime/node/ai-backend/src/services/toolCalling.js`（局部简化投影，仅 appLaunchInterceptor 消费）

## 一、结论（一句话）

两份 toolCalling 是复制后各自演化的孪生，**不是同一实现的两份部署**：工具集、风险表、
权限判定链、权限文件全部不同。2026-11-22 起权限文件按实现隔离，永不共用。

## 二、止血动作（本次）

| # | 动作 | 位置 |
|---|------|------|
| 1 | ai-backend 权限文件改用 `tool_permissions.ai-backend.json`；旧共享文件存在且新文件不存在时迁移一次，旧文件原地保留（backend 仍在用）并落 `tool_permissions.json.bak` 快照 | ai-backend `toolCalling.js` `_migrateLegacySharedPermissions()` |
| 2 | 两份文件头部互相写明边界声明（谁服务谁、语义真源在哪、文件不共用） | 两份 `toolCalling.js` 头部 |
| 3 | 差异清单落 docs（本文件） | 本文件 |

## 三、工具集与风险档差异

### ai-backend `BUILTIN_TOOLS`（20 个）

| 工具 | ai-backend 风险档 | backend 侧现状 |
|------|------------------|----------------|
| quote / backtest / data_fetch / search / strategy_list / web_search | safe | 无（已迁 tools/ 注册表或不提供） |
| execute_code | high（经 backend toolSandbox fail-closed） | 无（tools/ 注册表） |
| shell_command | **critical** | 无（tools/ 注册表 shellCommandEngine） |
| read_file / write_file | low / high | 无（tools/ 注册表 FileReadTool 等，自带 truncated 标注） |
| git_status / git_diff / git_log | safe | 无（tools/ 注册表） |
| git_add / git_branch | low | 无 |
| git_commit / git_checkout | medium | 无 |
| git_push | high | 无 |
| optimize_config | medium | medium（toolCallingBuiltins.js） |
| propose_code_change | high | high（toolCallingBuiltins.js） |

### backend `BUILTIN_TOOLS`（7 个，toolCallingBuiltins.js）

| 工具 | backend 风险档 | ai-backend 侧现状 |
|------|---------------|------------------|
| open_app | medium | 无 BUILTIN（appLaunchInterceptor 直调 executeTool('open_app') 会命中 `Unknown tool`，走的是 fail-soft 返回） |
| import_model / download_model / export_ollama_model | medium | 无 |
| list_models | low | 无 |
| optimize_config | medium | medium（同名不同实现） |
| propose_code_change | high | high（同名不同实现） |

> 同名工具（optimize_config / propose_code_change）在两侧实现不同，风险档恰好相同，
> 但**批准语义不同**（见下节）——这正是不能共用权限文件的原因。

### backend registry 源工具（tools/ 注册表）

backend 的 shell_command / read_file / write_file / git_* 等已迁 `src/tools/` 注册表，
风险值由各工具自述 + `constants/riskOrder.js` 五档单一真源管；ai-backend 的同名工具
是另一套手写实现，风险档由 ai-backend 自己的 `RISK_LEVELS` 表硬编码。两侧数值**无
任何机制保证一致**（例如 backend 的 shellCommandEngine 与 ai-backend 的 shell_command
不是同一个实现，判级逻辑也不同源）。

## 四、权限判定链差异（核心）

| 维度 | backend | ai-backend |
|------|---------|-----------|
| 判定形态 | 有序 fail-closed 链：PreToolUse 硬底（hookRunner action:'block，bypass 也绕不过）→ 能力矩阵 → 校验 → 用户确认 | 线性软链：safe 自动放行 → dangerous mode → 预批准表 → readline 询问 |
| 硬底 | 有（PreToolUse hookRunner，本进程内） | **无**（守卫全为 best-effort 注释级，2026-11-22 已如实标注） |
| 权限态隔离 | per-session 方向演进（toolCallingPermissions） | 进程级全局（`_dangerousMode` / `_permissions`） |
| 权限文件 | `tool_permissions.json`（toolCallingBuiltins.js） | `tool_permissions.ai-backend.json`（本次隔离） |
| 非交互降级 | 漏斗内处理 | 本次补：stdin 非 TTY / KHY_HEADLESS → 非 safe 自动 deny 并注明（T-011） |

## 五、长期方向（不在本次范围）

工具注册表 / 权限模型抽 `@khy/shared` 单一真源，两侧变成同一注册表的消费者。
在那之前：改任一侧权限语义必须对照另一侧并同步本清单。
