# Amoo 连接保活与安全恢复真机证据

日期：2026-12-02  
设计：[DESIGN-ARCH-240](../../../docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-240]%20Khyaihub%20APK%20Amoo%20连接保活与安全恢复.md)  
实施：[IMPL-DOC-004](../../../docs/04_IMPL_实现/其它实现/[IMPL-DOC-004]%20Amoo%20MITM%20单%20APK%20实施记录.md)

本目录只保存命令、原始输出与判定，不保存令牌、prompt/body、签名 URL 或 CA 私钥。

## 验收项

- [x] 默认开启，Amoo driver 启用时自动运行
- [x] listener 与 backend 健康分离（JVM + 真机健康态）
- [ ] 网络切换立即 probe，失败退避 + jitter（真机切网未测）
- [x] 25 秒 force-idle 下状态真实、thaw/wake-lock 正常
- [ ] 35 分钟以上锁屏观察窗
- [x] `am kill` 后 sticky/thaw 恢复
- [x] 手机 reboot 后通过无障碍开机锚点自动拉起桥，AgentBus 就绪后恢复健康
- [x] `force-stop` 不自动复活；手动启动后恢复
- [ ] AgentBus 持续故障时 listener 保持、backend degraded（系统进程自动重启，未形成稳定故障态）
- [ ] 唯一标记聊天在接受后断 ADB：history 对账真机实验
- [ ] 超过 5 分钟的低内容 SSE 与取消真机实验
- [ ] 401 单飞重载与 connection-refused 真机重试
- [x] 本次日志审计无应用侧 token/prompt/body；MITM 保持默认关闭

## 文件

- `01-automated.md`：20 项定向 JVM、全量存量失败、WDAC blocked、Dart analyze 与仓库守卫。
- `02-device.md`：默认开启、状态卡、立即重试、opt-out、进程回收、force-stop、短 Doze、安全审计与未测项。
- `03-apk.md`：构建、签名、安装、产物指纹与 v1–v4 迭代说明。

## 记录格式

每项使用四段式：

1. 命令原文。
2. 原始输出（敏感值脱敏）。
3. 判据数值。
4. pass / fail / 未测 / blocked。

未执行项保持未勾选，不用推测补空。
