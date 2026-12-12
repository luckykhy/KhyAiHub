# 真机验证

日期：2026-12-03  
设备：StepX PZ261A / Android 16

## 1. v2 原生执行已成功，但成功收尾抛错

安装 `app-debug-amoo-native-execution-v2-signed.apk` 后，输入 ASCII 等价请求：

```text
make-a-snake-game-HTML-file
```

原生链路实际完成：

- `native_tools=["write","exec","exec"]`
- `artifact_count=1`
- `verified_count=1`
- `verdict=done`
- `reason=verified file artifact present`

但 UI 最终显示：

```text
Amoo 原生执行异常，结果未知（UnsupportedError），未自动重发。
```

读取 App 日志栈后定位：

```text
#0 _UnmodifiableMapMixin.addAll
#1 ExecutionStep.complete (execution_log.dart:64)
#2 ChatScreenNewState._tryDispatchAmooNativeAgent
```

根因：`ExecutionStep.metadata` 默认是 `const {}`，native 分支调用 `complete(extra: ...)` 时触发不可变 map 写入。已在 `ExecutionStep` 构造器复制为可变 map，并新增回归测试。

## 2. v3 修复

- `ExecutionStep.metadata` 改为 `Map<String,dynamic>.from(metadata)`。
- 新增 `execution_log_metadata_test.dart`。
- native catch 增加 error/stack 日志，便于定位。
- 生成 `app-debug-amoo-native-execution-v3-signed.apk`。

v3 安装时无线调试连接反复 offline；APK 已 push 到 `/sdcard/khy-amoo-native-v3.apk`，但 `pm install` 尚未执行成功。待连接稳定后复测同一请求。

## 3. v3 结果

v3 安装成功后，同一请求不再抛 UnsupportedError，但返回：

```text
任务尚未完成。
```

日志：

```text
native_tools=["write","read","read","exec","exec"]
artifact_count=0
verified_count=0
verdict=incomplete
reason=required file artifact is missing or unverified
```

说明原生工具确实执行，但 write 结果未被 `AmooArtifactStore` 识别为成功。已增加 `status=success/succeeded/completed/done` 的无 result 对象回退，并增加安全诊断日志（只记录工具名、status、result 类型，不记录内容）。

## 4. 已确认的产物

v2 原生 artifact：

```text
/sdcard/bridge-amoobridge/amoo-artifacts/snake-game.html
bytes: 14416
```

manifest 同目录生成。Dart 导入器报告 verified；当前对话工作区展示路径为 `/sdcard/khy-os`。

## 5. v4 状态（未闭合）

- 已在共享工作树构建并签名：`app-debug-amoo-native-execution-v4-signed.apk`，221230720 bytes，SHA-256 `015c6e7d84fcc00a5c07453eb469b213274be75cdab4b2afc7649b76705a142b`（2026-12-03 收尾时以 `dir` + `certutil -hashfile` 实测）。
- 协作会话记录显示 2026-12-03 08:45:55Z 安装成功、08:46:55Z 拉起并 dump UI，08:47:14Z 会话中断，没有取回 `amoo_native_artifacts` 日志。
- 因此 v3 的 artifact 0/0 仍未闭合；需在本包上重跑同一请求，确认 `verdict=done`、`artifact_count>=1`、`verified_count>=1` 与原生工具卡。
