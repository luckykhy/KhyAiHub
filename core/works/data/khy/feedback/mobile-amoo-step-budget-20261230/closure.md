# 收尾核对（2026-12-30）

## 交付

- Release：`apk/khy-os-client-app/build/app/outputs/flutter-apk/app-release.apk`
- SHA256：`724e82a610ddca4c446125a0b28d4730eef19bf54ccb46c0792068841ab8fe2d`
- 构建目录与手机已安装 base.apk 哈希一致。
- BUG-039 已 closed；设计文档与 HTML 孪生已同步。

## 验证

- 定向 Flutter 回归：80/80；动态 total 渲染兼容 25/25。
- 脚本任务：130 次工具调用后正常完成，确认无固定步数上限。
- 简单任务：首次无工具调用即结束。
- 同参失败两轮、连续失败三轮、无进展四轮、上下文 90% 分别早停。
- 悬浮窗与微信进度只显示「第 N 步」，不显示 `/总数`。
- `check-agent-rules.js`：14 个改动文件，0 violation。
- `flutter analyze`：0 error / 0 warning；仅 6 条既有 info。
- `verify_docs_site.js`：1793 MD / 1794 HTML / 24096 条本地链接，全部通过。
- HQ：39 条 Bug schema 通过；8 条历史任务完成态不可复算错误仍为既有问题。

## 真机

- Amoo：`ui=true`、`state=HEALTHY`、`backend_healthy=true`、`agentbus_probe_ok=true`、`agentbus_forward_error=""`。
- khy-os 与 Amoo 无障碍服务均在系统启用列表中。

## 边界

- 执行层不设固定步数上限，持续到模型终态或运行健康停止。
- 未知上下文窗口按 16384 保守规划并结合实际 token usage；`totalSteps=0` 是动态总量 wire 哨兵。
- 原生无障碍 AmooLoop 30 轮未改。
- 审批、完成证据、取消、活动式超时、Amoo 歧义不重放保持不变。
- 修复期间发现并发写入把 `_AutoPairResult` 嵌进 `DeviceControl` 导致编译失败，已移到顶层；另一次构建被并发 nullable 参数状态阻断，当前源码分析已无 error，重建通过。
- 临时复现脚本与 APK 副本已清理；原始证据保留在本目录。

未 commit、未 push。
