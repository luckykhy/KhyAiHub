# core — 运行时底座与工程基础设施

`core/` 是 Khy OS 的**可组合底座**。它提供运行时（Python 启动器 + Node.js 业务内核 + 手写 OS 内核）与工程基础设施（CI 守卫、脚本、配置模板），本身不包含任何产品面 UI。

## 作用

- `core/runtime/`：运行时底座
  - `boot/kernel/`：手写 OS 内核（调度、分页、COW fork、ELF+PE 加载）
  - `substrate/platform/`：Python 启动器 + 共享包（`@khy/shared`、`@khy/plugin-sdk`）
  - `node/`：全部业务逻辑（CLI、AI 网关、服务、路由、TUI、工具循环）
- `core/scripts/`：构建 / CI / 运维 / 发布脚本与守卫入口
- `core/config/`：配置模板（`defaults.example.json`）

## 可组合性

`core/` 可与任意一个或多个产品面目录组合成独立可运行项目：

| 组合 | 说明 |
|---|---|
| `core/` + `terminal/` | 纯终端（CLI/TUI）产品 |
| `core/` + `web/` | Web 管理前端 + 后端 |
| `core/` + `apk/` | 手机 App + 后端 |
| `core/` + `desktop/` | 桌面端 + 后端 |
| `core/` + 多个产品面 | 全功能平台 |

组合时只需保证 `core/` 与所选产品面目录位于同一仓库根，且路径引用保持相对关系（产品面通过 `core/runtime/node/backend` 提供服务）。`core/` 内部不依赖任何产品面目录，因此可独立构建与测试。
"
## Smoke 验证记录

- core + terminal：node terminal/bin/khy.js --version → 1.3.3 ✅
- core + desktop：electron-vite build → ✓ built in 29.06s ✅
- core + web：vite 启动并 transform 12 个模块；因 workspace 包 @khy/ui-shared 未链接失败（环境问题）⚠️
- core + apk：本机无 JDK（winget 安装失败，错误 0x80070020），gradle 无法运行 ⚠️

## 文件关联管理

运行 `khy file-assoc`（别名 `khy assoc`）可将 KhyOS Desktop 注册为 .json/.yaml/.yml/.toml 的默认打开程序，并设置项目图标。便携安装后运行一次即可。
