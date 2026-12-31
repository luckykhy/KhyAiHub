# apk_analyze 需求五问

1. **谁用？** 通过 khy-os 桥操作 Android 设备的调用方与维护者。source: 「在 khy-os 的桥里加一个只读的 apk_analyze 工具」
2. **什么时候用？** 需要核对一个 APK 的包名、版本、权限、组件、原生库、DEX、签名与摘要时，通过桥工具调用。source: 「输入一个 APK 路径，回一份解包报告（Markdown 或 JSON）」
3. **现在替代做法？** 设备层没有 node/python3/java/aapt2，只能依赖 App 外部分析或 shell；当前无法在 App 内稳定完成。source: 「拆包不能是 shell 管道，只能是 App 内的代码」
4. **成功长什么样？** `tool=apk_analyze`、`args.path` 指向 APK、`format=both` 返回包名/versionCode/权限/组件/DEX/ABI/证书 SHA-256/整包 SHA-256；不存在、不可读、非 zip、format 错误分别返回明确错误码且不崩。source: 「完成标准：上面四条验收全过，并回一份真机执行记录（命令 + 回执关键字段）」
5. **不做会怎样？** 桥无法在不联网、不 root、不引入外部可执行文件的前提下提供 APK 只读分析，调用方只能依靠人工或电脑侧工具。source: 「不要引入 aapt / apktool / python / root / 联网依赖」

## 理解

新增纯 Java APK 只读分析器与桥工具，完成工具清单/schema/路由/循环门控/前言预算/指南联动，升级版本到 1.1.55+45，并以指定 adb 真机验收正常路径和四类错误。

注：并发会话在实施期间已将主工作树版本推进到 1.1.56+46；最终真机包使用 1.1.56+46，满足题目“必须 ≥45”的约束。
