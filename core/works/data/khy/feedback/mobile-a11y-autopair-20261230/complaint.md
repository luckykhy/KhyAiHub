# 主诉

- 谁：手机端 Khy OS 用户。
- 条件：在 StepOS 手机上，khy-os 无障碍服务已显示启用且系统已绑定服务；提权尚未配对。
- 现象：无法写入无障碍服务；一键自动配对失败。
- 用户原话：`无法写入无障碍服务也无法自动提权需要修复`

# 原始复现输出

真机：PZ261A，Android 16 / StepOS，Khy OS 1.1.54 (44)，设备 `192.168.2.84:36977`。

```text
com.qiang.amoo/com.qiang.amoo.A11yShotService:
com.khyos.khy_os_client/com.khyos.khy_os_client.KhyAccessibilityService
```

设置页显示：

```text
无障碍服务
读界面、点按、输入文字都靠它
[开关 checked=true]
```

点击「一键自动配对（读取系统配对码）」后，系统打开开发者选项页；页面首屏没有「无线调试」，旧自动配对逻辑不滚动。12 秒后返回：

```text
没找到系统配对弹窗。请先打开「无线调试」开关，再点一次「一键自动配对」。
```

对应源码旧分支：系统启用列表已含本服务时仍执行 `settings put secure accessibility_enabled 1`；无 sidecar 时落回 App uid，得到：

```text
无法自动写入无障碍服务：App 自身无写入权限。
请到 系统设置 › 辅助功能 › 无障碍 手动开启本服务。
```
