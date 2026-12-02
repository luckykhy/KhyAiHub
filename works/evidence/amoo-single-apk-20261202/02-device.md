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

## On-device 实际抓包

操作：启动 Amoo `ChatMainActivity`，等待网络请求后读取 MITM 指标。

结果：`请求 0 · 失败 0`。未安装用户 CA，不能判定 TLS 解密成功；Amoo 可能使用 IPv6/QUIC、DoH 或自行绑定 Network，当前路径未覆盖。

判定：**未测/未通过**。不宣称 MITM 已抓到 Amoo 流量。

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
