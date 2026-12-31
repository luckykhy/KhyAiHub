# 手机配对与电脑桌面投屏修复收尾

- 缺陷编号：BUG-040
- 代码提交：`5be308534`
- 完成日期：2026-12-30
- 状态：已闭环

## 修复内容

1. Windows 防火墙仅放行局域网 Node TCP 8792 / UDP 8794，解决手机无法到达电脑设备链路的直接根因。
2. 桌面二维码改读 monorepo 迁移后的 terminal handler，并校验 runtime pid 与 admin `/cert`。
3. `server.js` / `daemonEntry.js` 自启 `deviceLinkHost`；终端在 runtime 陈旧时 detached 拉起后端。
4. 手机扫码 link 载荷保存目标后直接触发后台 enroll/auth，不再被 HTTP `verifyAndSave` 卡住。
5. 对齐 `pairingScanOpen` MethodChannel 名；watcher 支持无线 serial 轮换。
6. 桌面 KHYB 二进制帧失败回退 JSON `desktop:frame`。
7. 重建并重启 KhyOS Desktop，实际运行进程加载新接线。

## 验证结论

- 真机：`link=wss / auth=ok / ticketPending=false / pinMatch=true`。
- 真机：手机显示真实 1280×720 电脑桌面，目标 5 fps。
- 真机：反向点按使电脑 `inputs 34→35 / acks 16→17`。
- 真机：重启电脑端后链路保持在线，投屏会话恢复 `active/streaming`。
- 自动化：桌面 10 pass、后端 28 pass、Flutter 64 pass。

## 证据

- `complaint.md`
- `differential.md`
- `repro-after.txt`
- `link-status.json`
- `desktop-status.json`
- 根因报告：`docs/11_报告/其它报告/2026-12-30_手机配对与电脑桌面投屏修复根因记录.md`

## 清理

一次性配对票据、含票据的 logcat、UI dump、临时探针脚本与截图已从 T4 临时区清理；证据文件只保留脱敏状态和计数。未 commit/push 本条收尾文档与证据。
