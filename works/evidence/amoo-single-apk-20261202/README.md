# Amoo 单 APK 整合真机证据

日期：2026-12-02  
设计：[DESIGN-ARCH-237](../../../docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-237]%20Amoo%20MITM%20单%20APK%20双后端与%20Apex%20内迁.md)  
实施：[IMPL-DOC-004](../../../docs/04_IMPL_实现/其它实现/[IMPL-DOC-004]%20Amoo%20MITM%20单%20APK%20实施记录.md)

本目录只保存真机命令、原始输出与判定，不保存令牌、CA 私钥、prompt/body 或签名 URL。

## 验收项

- [ ] 默认关闭，无 VPN/CA 自启
- [ ] Amoo-only VPN scope
- [ ] PC relay 模式
- [ ] On-device 模式
- [ ] Amoo CA 信任结果
- [ ] 内置 Amoo 提供商聊天/SSE/工具调用
- [ ] Apex target-36 隐藏 API 与回退
- [ ] 旧 APK 移除后的功能对照
- [ ] 普通聊天、保活、文件落盘回归

## 记录格式

每项使用四段式：

1. 命令原文
2. 原始输出（敏感值脱敏）
3. 判据数值
4. pass / fail / 未测

未执行项保持未勾选，不用推测补空。
