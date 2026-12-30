# 真机记录

日期：2026-12-02  
设备：StepX PZ261A / Android 16 / `pandora`  
ADB：`adb-ZYPZ261A01M6870010L-R9QdlL (2)._adb-tls-connect._tcp`  
最终 APK：`app-debug-amoo-keepalive-v4-signed.apk`

> 未执行项保持“未测”；短暂 Doze 不冒充 35 分钟验收；自动重启的 AgentBus 不冒充故障隔离通过。

## 0. 安装前基线

命令：

```text
adb devices -l
adb -s <StepX-id> shell dumpsys package com.khyos.khy_os_client
adb -s <StepX-id> shell dumpsys activity services com.khyos.khy_os_client
adb -s <StepX-id> shell dumpsys deviceidle
```

已观测：

- Khyaihub `versionName=1.1.54`、`versionCode=44`、`minSdk=24`、`targetSdk=36`。
- `BridgeService` 正在运行，`START_STICKY` 与前台服务 allow state 正常。
- Doze：`mState=ACTIVE`、`mLightState=ACTIVE`、`mForceIdle=false`、`mScreenOn=true`、`mCharging=false`。
- 电池优化白名单已包含 `com.khyos.khy_os_client`。
- 已安装版本尚无 `AmooKeepaliveSupervisor` / `AmooKeepaliveChannel`。

判定：基线已记录。

## 1. 安装与默认开启

命令：

```text
adb -s <StepX-id> install -r app-debug-amoo-keepalive-v4-signed.apk
adb -s <StepX-id> shell am start -n com.khyos.khy_os_client/.MainActivity
adb -s <StepX-id> shell cat /sdcard/bridge-amoobridge/status.json
```

安装结果：`Success`。

首次安全指标（只列非敏感字段）：

```json
{"enabled":true,"state":"HEALTHY","driver_enabled":true,"listener_healthy":true,"backend_healthy":true,"last_probe_at_ms":1796223890050,"last_success_at_ms":1796223890050,"consecutive_failures":0,"reconnect_count":2,"next_retry_at_ms":1796223920050,"active_requests":0,"queued_requests":0,"network_generation":1,"thaw_alarm":true,"wake_lock":true,"error_code":"","notification_enabled":true,"listener_error":"","request_error":"","agentbus_probe_ok":true,"agentbus_probe_at":1796223890050}
```

判定：**pass**。默认开启，真实 AgentBus 握手探针成功，listener/backend 均健康。

## 2. 设置页状态卡

操作：设置 → 助手 driver → Amoo 连接保活。

UIAutomator 可读文本：

```text
Amoo 连接保活
健康
HTTP listener
正常
Amoo 后端
正常
最近探测
2026-12-02 23:29:31
最近成功
2026-12-02 23:29:31
失败 / 重连
0 / 2
活跃 / 网络代际
0 / 1
解冻闹钟
是
唤醒锁
是
下次重试
2026-12-02 23:30:01
立即重试
```

判定：**pass**。状态卡与 `status.json` 一致。

## 3. 立即重试

操作：点击“立即重试”。

结果：

```json
{"enabled":true,"state":"HEALTHY","listener_healthy":true,"backend_healthy":true,"last_probe_at_ms":1796225371900,"consecutive_failures":0,"reconnect_count":2,"error_code":""}
```

判定：**pass**。`last_probe_at_ms` 更新，channel kick 到达 native supervisor。

## 4. 保活 opt-out 与恢复

操作：关闭“后台自动恢复”。

结果：

```json
{"enabled":false,"state":"DISABLED","driver_enabled":true,"listener_healthy":true,"backend_healthy":true,"error_code":""}
```

重新打开后等待探测：

```json
{"enabled":true,"state":"HEALTHY","listener_healthy":true,"backend_healthy":true,"last_probe_at_ms":1796225810175,"last_success_at_ms":1796225810175,"consecutive_failures":0,"reconnect_count":1,"error_code":""}
```

判定：**pass**。关闭只停止后台恢复，不停止桥或 listener；重新开启后恢复健康。

## 5. 进程回收恢复

命令：

```text
adb -s <StepX-id> shell am kill com.khyos.khy_os_client
adb -s <StepX-id> shell pidof com.khyos.khy_os_client
adb -s <StepX-id> shell cat /sdcard/bridge-amoobridge/status.json
```

结果：

```json
{"pid_after_kill":"21463","pid_after_wait":"21463","enabled":true,"state":"STARTING","listener_healthy":true,"backend_healthy":false,"last_probe_at_ms":1796225860266,"consecutive_failures":0,"reconnect_count":1,"error_code":""}
```

8 秒后：

```json
{"pid":"21463","enabled":true,"state":"HEALTHY","listener_healthy":true,"backend_healthy":true,"last_probe_at_ms":1796225866428,"last_success_at_ms":1796225866428,"consecutive_failures":0,"reconnect_count":2,"error_code":""}
```

判定：**pass**。sticky/thaw 恢复链重新拉起桥，backend 探测恢复健康。

## 6. force-stop 边界

命令：

```text
adb -s <StepX-id> shell am force-stop com.khyos.khy_os_client
adb -s <StepX-id> shell pidof com.khyos.khy_os_client
```

5 秒后 PID 为空。手动重新启动后最终状态：

```json
{"enabled":true,"state":"HEALTHY","listener_healthy":true,"backend_healthy":true,"last_probe_at_ms":1796226167315,"last_success_at_ms":1796226167315,"consecutive_failures":0,"reconnect_count":2,"error_code":""}
```

判定：**pass**。`force-stop` 后不自动复活，符合 Android 语义；手动启动后恢复。

## 7. 短暂 Doze

命令：

```text
adb -s <StepX-id> shell dumpsys deviceidle force-idle
adb -s <StepX-id> shell dumpsys deviceidle
adb -s <StepX-id> shell cat /sdcard/bridge-amoobridge/status.json
adb -s <StepX-id> shell dumpsys deviceidle unforce
```

25 秒后：

```json
{"deviceidle":"mForceIdle=true; mState=IDLE mLightState=OVERRIDE","enabled":true,"state":"HEALTHY","listener_healthy":true,"backend_healthy":true,"last_probe_at_ms":1796225902612,"thaw_alarm":true,"wake_lock":true,"error_code":""}
```

判定：**pass（25 秒 force-idle）**。状态真实，thaw/wake-lock 标志为真。**35 分钟以上锁屏观察未执行**，不宣称覆盖完整验收窗。

## 8. AgentBus 故障注入

命令：

```text
adb -s <StepX-id> shell am force-stop com.stepos.agentbus
adb -s <StepX-id> shell am force-stop com.stepos.stepclaw
```

两个系统进程在数秒内自动重启；随后探针仍为健康。未形成持续的 backend degraded 窗口。

判定：**未测/未通过故障隔离验收**。代码与 JVM 测试覆盖健康分离，但真机未得到稳定故障态。

## 9. 网络切换

未执行 Wi‑Fi/移动网络/飞行模式切换：当前 ADB 本身依赖 Wi‑Fi，切网会导致控制链路离线。默认网络回调与退避由 JVM 策略测试覆盖，真机切换矩阵保持未测。

## 10. 长 SSE、取消、401、歧义接受

未执行：

- 超过 5 分钟的低内容 SSE。
- 请求接受后断 ADB 的 history 对账真机实验。
- 401 token 重载与 connection-refused 真机重试。

这些路径由代码与定向 JVM/Dart 测试覆盖；Flutter 运行测试被 WDAC 阻断，真机项不冒充通过。

## 11. 安全审计

命令：

```text
adb -s <StepX-id> logcat -d -v brief
adb -s <StepX-id> shell dumpsys activity services com.khyos.khy_os_client
adb -s <StepX-id> shell dumpsys connectivity
```

结果：

- 排除 `adbd` 的输入法命令日志后，291 条 Amoo 应用日志中，`AMOO_KEEPALIVE_OK` / `Bearer` / `Authorization:` / `token=` / `prompt=` / `body=` 命中 0。
- 唯一测试口令命中来自 `adbd` 记录 `adb shell input text`，不是应用日志。
- `AmooMitmVpnService` 记录 0；`VPN:com.khyos.khy_os_client` network 记录 0。
- 未安装 CA、未 root、未写持久全局设置。

判定：**pass（本次审计范围）**。

## 12. 手机重启恢复

### 12.1 v4 首次重启：失败并定位根因

命令：

```text
adb -s <StepX-id> reboot
adb devices -l
adb -s <StepX-id> shell dumpsys activity services com.khyos.khy_os_client
adb -s <StepX-id> logcat -d -v brief
```

结果：

- 设备返回后只有 `KhyAccessibilityService`，没有 `BridgeService`。
- `status.json` 停在重启前时间。
- 日志明确记录：

```text
CommonInterception: BOOT_COMPLETED ... calledPackage = com.khyos.khy_os_client
Reason = Third-party app is not running which was blocked to receive system broadcast
```

判定：**fail**。StepOS 拦截了第三方应用的开机广播。

### 12.2 v5 无障碍开机锚点：通过

修复：`KhyAccessibilityService.onServiceConnected()` 幂等调用 `BridgeService.start()`。

重启后日志：

```text
I/KhyAccessibility: KhyAccessibilityService connected
I/ActivityManager: Background started FGS: Allowed [callingPackage: com.khyos.khy_os_client
  ... cmp=com.khyos.khy_os_client/.bridge.BridgeService]
I/BridgeService: thaw pump armed: exact(allowWhileIdle)
```

状态：

```json
{"pid":"7325","bridge_service_records":3,"enabled":true,"state":"HEALTHY","listener_healthy":true,"backend_healthy":true,"consecutive_failures":0,"reconnect_count":10,"thaw_alarm":true,"wake_lock":true,"error_code":""}
```

判定：**pass**。开机广播被拦截，但系统绑定的无障碍服务成功拉起桥。

### 12.3 v6 有界重试最终重启：通过

v6 在无障碍连接时最多尝试 5 次启动桥，失败间隔 5 秒；`BridgeService.isRunning()` 为真后停止重试。

重启后 15 秒：

```json
{"pid":"7109","bridge_service_records":3,"enabled":true,"state":"STARTING","listener_healthy":true,"backend_healthy":false,"last_probe_at_ms":1796259653278,"last_success_at_ms":0,"consecutive_failures":3,"reconnect_count":0,"thaw_alarm":true,"wake_lock":true,"error_code":""}
```

AgentBus 就绪后：

```json
{"pid":"12329","enabled":true,"state":"HEALTHY","listener_healthy":true,"backend_healthy":true,"last_probe_at_ms":1796259709862,"last_success_at_ms":1796259709862,"consecutive_failures":0,"reconnect_count":2,"next_retry_at_ms":1796259739862,"error_code":""}
```

MITM 复查：`AmooMitmVpnService=0`、VPN network=0。

判定：**pass**。手机重启后桥自动启动，listener 先就绪，AgentBus 恢复后 backend 进入健康。

## 13. 最终健康检查

最终 APK 安装后：

```json
{"enabled":true,"state":"HEALTHY","listener_healthy":true,"backend_healthy":true,"last_probe_at_ms":1796259709862,"last_success_at_ms":1796259709862,"consecutive_failures":0,"reconnect_count":2,"error_code":""}
```

判定：**pass**。设备留在保活开启、MITM 默认关闭的健康状态。
