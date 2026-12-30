# 真机验证

日期：2026-12-03  
设备：StepX PZ261A / Android 16  
APK：`app-debug-chat-history-id-fix-v1-signed.apk`

## 1. 已有坏记录直接恢复

通过设备私有 JSONL 定位到用户反馈的会话 `conv_1796264330534`。只读取元数据，不输出正文：

```text
user      id=conv_1796264330534_1796264330534_user
          contentLength=10
          ts=2026-12-03T10:18:50.534462
assistant id=conv_1796264330534_1796264330534_assistant
          contentLength=615
          ts=2026-12-03T10:18:50.534642
```

两条消息的毫秒时间戳相同（`1796264330534`），微秒不同，正好复现旧加载器 ID 碰撞条件。assistant 正文确实已保存，长度为 615。

使用显式任务打开 intent：

```text
am start -n com.khyos.khy_os_client/.MainActivity \
  --es khy_task_id chat-1796264330534462
```

结果：页面显示**一条**「做个HTML小游戏。」用户气泡和**一条** assistant 气泡，不再出现两条重复用户气泡。assistant 内容是该历史轮次原有的电脑桥连接错误，不是本次测试生成；本次只验证它能被正确恢复显示。

判定：**pass**。旧记录无需迁移或重写，加载侧回退 ID 直接修复显示。

证据截图：`device-taskopen.png`。

## 2. 新发送后从任务记录重开

在 Amoo `openclaw/default` 下发送 `CHAT_HISTORY_ID_FIX_OK`，30 秒内收到 assistant 回复：

```text
收到，我来做个 HTML 小游戏交给你。
```

读取当前任务状态确认 `phase=done`，随后用显式任务 intent 重开：

```text
am start -n com.khyos.khy_os_client/.MainActivity \
  --es khy_task_id chat-1796269766152521 \
  --es khy_run_id chat-1796269766152521-1796269766153-0
```

重开后仍显示一条 `CHAT_HISTORY_ID_FIX_OK` 用户气泡和一条完整 assistant 回复，输入框清空，未出现重复 user。

判定：**pass**。

证据截图：`device-sent.png`、`device-reopened.png`。

本次重开验证时设备已安装后续共享工作树构建的 APK（220800640 bytes，SHA-256 `f65a7d4c3ba5ac5f86ed69a3ece35e89d5229c0776d86cf11af0212a76561311`，产物名未由会话确认）；本任务早期独立产物 `c456ee...` 的旧记录恢复验证见第 1 节。

## 3. 安全与数据

- 未删除、重写或重放任何历史消息。
- 未修改 Amoo 路由、保活、MITM 或发送门控。
- 真机操作期间未输出 token、prompt/body 到日志；证据只保存消息角色、ID、长度与截图。
