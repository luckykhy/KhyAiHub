# 主诉

- 谁：Khyaihub 手机端与桌面端用户。
- 条件：电脑已运行 KhyOS Desktop，手机已开启无线调试；尝试终端 `khy mobile app` 扫码配对，并使用「电脑桌面 → 手机」投屏。
- 现象：扫描终端二维码没有生效；电脑端不弹配对二维码；投屏不可用。
- 用户原话：`khyaihub无法投影到手机无法和电脑正确配对`
- 用户补充：二维码来源是 `khy mobile app`；允许修复后重建并重启桌面应用。

# 原始复现输出

## 桌面二维码生成

```text
[pairing-qr] 生成配对二维码失败：Cannot find module './cli/handlers/mobile.js'
Require stack:
- D:\Portable\1-code\Khyaihub\core\runtime\node\backend\src\__khy_pairing_qr__.js
```

## 终端二维码

```text
✓ 生成配对二维码 · Khy-OS Companion · 已就绪
http://192.168.2.11:3000
i 出向链路在线但本次未取得配对票据：仍可配对基本地址，登记可在 App 内重试。
⚠ 未发现后端运行时记录（后端可能未启动），端口取自配置默认值。
```

## 运行时事实

```text
device-link-runtime.json:
pid=25588 (tasklist: 无此进程)
startedAt=2026-12-29T07:17:02.878Z
wssPort=8792
adminPort=8793
pinMatch=true
```

PC 端口实测：9100 在监听；3000/8792/8793 均无监听。

手机状态：

```json
{
  "link": {
    "state": "idle",
    "auth": "none",
    "mode": "file",
    "endpoint": "wss://192.168.2.11:8792",
    "source": "qr",
    "reconnect_count": 140
  }
}
```

桌面打包时间：

```text
desktop/dist/win-unpacked/resources/app.asar  2026-12-28 21:18
desktop/out/main/index.js                     2026-12-29 14:21
desktop/out/host/index.js                     2026-12-28 21:18
```
