# Amoo 统一提供商入口真机证据

日期：2026-12-03  
设计：[DESIGN-ARCH-241](../../../docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-241]%20统一%20Amoo%20提供商入口与原生自动化边界.md)  
实施：[IMPL-DOC-008](../../../docs/04_IMPL_实现/其它实现/[IMPL-DOC-008]%20Amoo%20统一提供商入口实施记录.md)

本目录只保存命令、原始输出与判定，不保存令牌、prompt/body、签名 URL 或 CA 私钥。

## 验收项

- [x] AI 页只有一个输入框，无 `问 amoo` 卡片
- [x] 模型选择器只有一个 Amoo 组，driver 组无 Amoo
- [x] Amoo 普通聊天走 8899，SSE 回复正常
- [ ] Amoo 与普通 provider/driver 切换的完整真机矩阵（本次验证 Amoo 组与标签，普通 provider 切换未逐项执行）
- [x] `amoo_ask` 高级工具族保留（JVM 总开关覆盖；真机高级自动化未单独复测）
- [x] 总开关关闭时 Amoo 组、8899、高级工具、保活停止；MITM 不变
- [x] 旧 Amoo 配置显示迁移提示；关闭时明确阻塞，不静默 fallback
- [x] 日志无 token/prompt/body
- [x] 手机重启后桥自动启动，AgentBus 恢复后 HEALTHY

## 文件

- `01-automated.md`：Dart/Flutter、Android JVM、仓库守卫与 WDAC blocked。
- `02-device.md`：单入口、Amoo 聊天、总开关、高级自动化边界与重启验收。
- `03-apk.md`：构建、签名、安装与产物指纹。
- `04-handoff.md`：任务文件清单、验证结论、既存阻断与后续构建约束。
- `05-local-agentbus.md`：本地 AgentBus 通道分析（为什么 Khy APK 能直接用 Amoo；代码判据与安全含义）。

## 记录格式

每项使用四段式：命令原文、原始输出（脱敏）、判据数值、pass/fail/未测/blocked。未执行项保持未勾选。
