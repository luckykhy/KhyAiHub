# 真机记录

日期：2026-12-02  
设备：StepX PZ261A / Android 16  
ADB：`192.168.2.56:33865`

## 默认关闭

命令：

```text
adb shell dumpsys activity services com.khyos.khy_os_client
adb shell dumpsys connectivity
```

结果：无 `AmooMitmVpnService`，无 `VPN:com.khyos.khy_os_client` network。

判定：**pass**。

## Amoo-only VPN scope

命令：

```text
adb shell dumpsys connectivity
adb shell pm list packages -U com.stepos.ailauncher
```

关键输出：

```text
InterfaceName: tun0
LinkAddresses: [ 10.24.0.1/24 ]
DnsAddresses: [ /10.24.0.1 ]
Uids: <{10137-10137, 20137-20137}>
package:com.stepos.ailauncher uid:10137
```

判定：**pass**。VPN 只覆盖 Amoo UID。

## 状态机

操作：设置页开启 Amoo MITM，同意应用内说明与系统 VPN 弹窗。

结果：UI 显示 `running · 请求 0 · 失败 0`；停止后显示 `已停止`，VPN network 消失。

判定：**pass**。

## CA 信任

操作：在 Khyaihub 设置页导出 CA，然后通过系统「可信凭据 → 用户」安装。

结果：用户可信凭据列表出现 `AmooMITM-CA`。

判定：**pass**。

## TLS MITM 直连探针

命令：

```text
adb forward tcp:18444 tcp:8444
node mitm-tls-probe.cjs amoo-ca.crt
```

探针先发送 `KHY-AMOO-MITM/1 <base64(api.stepos.com)> 443\n`，再用 CA 校验 TLS 并请求 `GET / HTTP/1.1`。

结果：`{"status":"HTTP/1.1 200 OK","bytes":1284}`。

判定：**pass**。证明手机端 CA、TLS 终止、真实上游转发链路可用。

## On-device 实际抓包

操作：启动 Amoo `ChatMainActivity`，等待网络请求后读取 MITM 指标；并检查 `dumpsys connectivity` 的网络请求。

结果：

```text
dns_hijacked=0 tcp_opened=0 requests=0
NetworkRequest ... Capabilities: ... NOT_VPN ... RequestorPkg: com.stepos.ailauncher
```

Amoo 显式请求 `NOT_VPN` 网络，StepOS 允许其绕过 VpnService。日志同时出现 `UnknownHostException: biz-gw.stepos.com / api.stepaos.com`。

判定：**未通过**。不能宣称 MITM 已抓到 Amoo 实际流量；需要 StepOS 系统级支持或改用 AgentBus/OpenClaw IPC 通道。

## 内置 Amoo 提供商

操作：设置页选择 `Amoo · 本机助手`，Base URL `http://127.0.0.1:8899/v1`，模型 `openclaw/default`；发送 `AMOO_OK`。

结果：会话文件出现 assistant 回复 `收到，通信正常。需要我做什么？`。

判定：**pass（聊天冒烟）**。SSE 与工具调用未单独真机验证。

## 旧 APK 移除

命令：

```text
adb uninstall com.khyos.amoomitm
adb shell pm path com.khyos.amoomitm
```

结果：`Success`；随后 `pm path` 无输出。

再次发送 `AMOO_OK`，仍收到助手回复。

判定：**pass**。

## Apex target-36

未单独执行隐藏 API 探测；AgentBus/无障碍回退路径保留。旧 APK 移除后内置提供商聊天可用。

判定：**未测**。

## 最终健康检查

安装 v9 后未启动 MITM：`dumpsys activity services` 无 `AmooMitmVpnService`，`dumpsys connectivity` 无 Amoo VPN network。

AgentBus 探针：

```text
sessions.list ok keys=sessions
chat.history session not found
```

模型请求返回 `{"ok":true,"model":"deepseek-v4.1-flash-adaptive","chars":13}`。

判定：**pass**。设备网络、AgentBus 与 Amoo 模型通道恢复健康；MITM 保持默认关闭。
