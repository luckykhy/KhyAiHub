# [IMPL-DOC-007] StepX 本地操作工作站实现记录

> 状态：代码已实现；工作站自动化测试、环境检查、OAuth/社区本地 HTTP 测试与工作站控制台浏览器检查通过。OAuth 授权页脚本缺陷已修复，并通过本地回归与 3000 live 页面脚本核验（2026-12-02）。
> 范围：`D:\stepxstudio` 的本地项目操作控制台、CLI、项目清单、提示词提取与测试入口。
> 上位契约：[OPS-MAN-210](../07_OPS_运维/OPS-MAN/%5BOPS-MAN-210%5D%20StepX独立Web-App接入指南.md)、[IMPL-DOC-005](%5BIMPL-DOC-005%5D%20社区资源%20API%20实施记录.md)、[IMPL-DOC-006](%5BIMPL-DOC-006%5D%20OAuth2%20授权服务器最小实现记录.md)。

## 1. 实现入口

| 能力 | 入口 |
| --- | --- |
| 统一 CLI | `D:\stepxstudio\scripts\stepx-workstation.mjs` |
| 本地控制台服务 | `D:\stepxstudio\scripts\workstation-server.mjs` |
| 控制台前端 | `D:\stepxstudio\web\index.html` |
| 项目状态真源 | `D:\stepxstudio\config\projects.json` |
| 工作站配置 | `D:\stepxstudio\config\workstation.json` |
| 提示词真源 | `D:\stepxstudio\stepx-project-prompts.md` |
| 共享路径 | `D:\stepxstudio\scripts\lib\paths.mjs` |
| 环境检查 | `D:\stepxstudio\scripts\lib\doctor.mjs` |
| 测试运行器 | `D:\stepxstudio\scripts\lib\test-runner.mjs` |

## 2. 已实现能力

1. 登记 10 个 StepX App、游戏平台/一生之城与 Khyaihub 包装壳，共 12 个项目。
2. 项目状态、预览 URL、发布 URL 和备注可在本地控制台编辑并原子写回 JSON。
3. 从美化提示词文件按编号标题提取 12 个项目提示词，支持 CLI 输出和剪贴板复制。
4. `doctor` 检查 Node、配置、Khyaihub 路径、提示词映射、env 键、SSO 文件和发布策略；只报告键名，不输出秘密值。
5. `test` 串行运行 OAuth 与社区本地测试，日志写入 `D:\stepxstudio\logs`。
6. `health` 仅向用户指定域名的 `/api/health` 发送一次 GET，不携带 token。
7. 本地控制台只绑定回环地址，校验 Host/Origin，不提供自动发布或 SSO 配置写入按钮。
8. 现有 OAuth/community/SSO 脚本改为共享路径解析，可通过 `STEPX_KHYAIHUB_ROOT` 覆盖根目录。

## 3. 安全边界

- 最终发布、提交、推送、外发、删除、安装和系统配置变更仍须用户明确批准。
- 不记录手机号、验证码、token、私钥或 `.env` 值。
- 测试只使用 `D:\stepxstudio\test-data` 下的本地 SQLite。
- `configure-khy-sso.mjs` 会生成私钥并修改 `.env`，未由本次流程执行。
- 控制台的状态保存不等于发布审批；发布 URL 只在获批发布后填写。

## 4. 验证结果

| 检查 | 结果 |
| --- | --- |
| 所有新增/修改 `.mjs` 与前端 JS 语法检查 | 通过 |
| `npm test` | 8 项通过，0 失败 |
| `npm run doctor` | 20 项通过，0 注意，0 失败；12 条项目提示词全部映射 |
| `npm run test:all` | OAuth 通过（约 53 秒）；社区权限通过（约 4 秒） |
| OAuth 授权页脚本回归 | `vm.Script` 语法检查通过；非法请求返回静态错误页 |
| 3000 OAuth 授权页 live | 200，脚本可解析，无 `&quot;` 转义残留 |
| 浏览器打开 `http://127.0.0.1:4173/` | 12 个项目正常渲染 |
| 浏览器点击“环境检查” | 弹窗显示 20 项通过 |
| 本机 `3000/api/health` | 200，`status=ok` |
| 本机 OAuth 元数据 | 200，返回授权码/PKCE S256 能力 |
| 本机社区公开资源列表 | 200，`success=true` |
| `docs:lint` | 通过，0 error / 0 warning |
| `docs:build` | 通过，生成 1665 个页面 |
| `docs:verify` | 通过，HTML 与本地链接完整 |
| `check:layout` | 文档索引检查通过；整体失败于既存影子目录 `core/runtime/node/backend/.khy` |
| 发布策略 | 自动发布禁用 |

测试日志：

- `D:\stepxstudio\logs\2026-12-02T09-15-40-281Z-oauth.log`
- `D:\stepxstudio\logs\2026-12-02T09-16-33-369Z-community.log`

## 5. 未完成与后续

- 12 个项目的真实预览/发布状态仍为“待核实”，需逐项浏览确认；已建立 `docs/ACCEPTANCE.md` 通用与专项验收清单。
- 游戏平台/一生之城已补齐独立美化提示词，玩法与剧情仍需按提示词改造。
- Khyaihub OAuth、社区、SSO 的公网 live smoke、生产迁移、完整负例、并发重放和四端联调仍未完成。
- `GET /api/oauth/authorize` 已改用 script-safe JSON 序列化，修复 `&quot;` 导致的脚本 `SyntaxError`；本地回归与 3000 live 页面脚本核验均通过。浏览器完整授权闭环仍需后续联调。
- 本工作站不替代 StepX Studio 的最终发布审批，也不替代 Khyaihub docs 的生态契约真源。

## 6. 版本历史

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| 1.0.0 | 2026-12-02 | 初始版本：本地控制台、CLI、项目清单、提示词提取、doctor、测试运行器与文档手册 |
| 1.1.0 | 2026-12-02 | 补齐 12 条提示词与验收清单；修复 OAuth 授权页脚本转义并补回归测试 |
