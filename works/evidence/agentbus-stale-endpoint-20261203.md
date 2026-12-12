# AgentBus 旧无线调试地址 starvation 修复记录

日期：2026-12-03  
设备：StepX PZ261A / Android 16 / `pandora`

## 用户症状

重启后 App 的 Amoo/AgentBus 报错：

```text
adb_agentbus_unavailable:
connect(192.168.2.60:33629): EHOSTUNREACH
connect(127.0.0.1:5555): ECONNREFUSED
```

当时真机当前无线调试地址已经是 `192.168.2.61:39615`。复现时 App 的 `khy_elevation.xml` 已自愈为 `.61`，`status.json` 显示 `agentbus_probe_ok=true / backend_healthy=true / agentbus_forward_error=""`，说明旧包最终能恢复，但旧地址会先造成一次长时间失败。

## 根因

`ElevationBootstrap.ensureAgentBusStream()` 的候选顺序是：

```text
remembered → discovered
```

并且每个候选连接使用「整个剩余 attempt budget」。旧地址 `192.168.2.60:33629` 先消耗掉大部分时间，mDNS 刚发现的当前地址没有机会被尝试，最后只剩必然失败的 loopback 5555。

## 修复

- AgentBus 候选改为 `discovered → remembered`，当前发现地址优先，旧地址仅作兜底。
- 最多保留 4 个候选，并始终为 remembered 兜底保留一个槽位。
- 每个候选的连接与 OPEN 共用 3 秒独立上限，不再能吃光 20 秒总预算。
- sidecar bootstrap 同样改为 discovered 优先，成功后把实际可用地址写回 remembered。
- 增加回归测试：旧 `.60` 地址必须排在当前 `.61` 地址之后。

## 验证

```powershell
.\gradlew.bat :app:testDebugUnitTest --tests "com.khyos.khy_os_client.shell.ElevationBootstrapAgentBusTest"
```

结果：`4 tests passed`。

真机复测结果：

- 最终包：`app-debug-agentbus-fixed-signed.apk`
- APK SHA-256：`143204cef4b56ff26734d5c8fb82a70952285da5deff15d1c1a44fb5b5fc8624`
- 冷启动 `am start -W`：`TotalTime: 990ms`
-  remembered endpoint：`192.168.2.61:39615`
- `status.json`：`state=HEALTHY`、`agentbus_probe_ok=true`、`backend_healthy=true`、`agentbus_forward_error=""`、`consecutive_failures=0`

判定：**pass**。
