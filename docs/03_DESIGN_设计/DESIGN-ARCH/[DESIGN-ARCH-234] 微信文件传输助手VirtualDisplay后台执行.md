<!-- IMPL-STATUS: partial -->
<!-- 文档分类: DESIGN-ARCH-234 | 阶段: 设计 / 实现中 -->

# [DESIGN-ARCH-234] 微信文件传输助手 VirtualDisplay 后台执行

> 状态：代码已实现；真机已确认主屏隔离与后台微信启动，但发送结果受模型网关 401 影响为 unknown，禁止重发（2026-12-01）。
> 上游：Mika（Apache-2.0，idea）、ShadowAuto（Apache-2.0，idea）。本仓不复制上游源码。
> 关联：[DESIGN-ARCH-207] G5 重估、[DESIGN-ARCH-233] Android 视觉智能体。

## 1. 问题与目标

微信在物理屏上会屏蔽无障碍节点；既有截图+剪贴板兜底虽然能尝试发送，但仍会把微信拉到前台，违背“用户继续用手机”的目标。

本轮把微信发送迁移到每任务 VirtualDisplay：

- 主屏保持 khy-os，微信只在后台显示运行。
- 审批仍在主屏完成，且每次发送都确认精确正文。
- 后台屏必须获得独立焦点；不支持时失败关闭，不回退物理屏。
- 节点读取、输入、点击、截图、手势全部绑定 `displayId`。
- 发送后不确定即 `unknown`，禁止自动重放。

## 2. 架构

```text
ChatScreenNew（主屏审批）
  → WechatFileTransferSender
    → DeviceWechatDisplaySession
      → MainActivity / TaskDisplayController
        → ShellDisplayClient（认证 loopback RPC）
          → ShellSidecar（uid 2000）
            → ShellDisplayBridge（VirtualDisplay / lease / launch）
    → DeviceWechatUiGateway(displayId)
      → KhyAccessibilityService / AccessibilityPrimitives
```

### 2.1 既有 sidecar 的类型化扩展

`ShellSidecarProtocol` 增加 `DISPLAY <b64 action> <b64 json>` / `DISPLAY_RESULT`，action 固定为 create/launch/heartbeat/release/status。`ShellSidecar` 保持纯 Java，通过反射调用 `ShellDisplayBridge`，不引入 Android 依赖。

`ShellDisplayBridge`：

- 在 shell `app_process` 内取得 system context：准备主 Looper 后仅构造 `ActivityThread`，调用 `ContextImpl.createSystemContext`；不调用会额外 attach、初始化 Instrumentation 与 Application 的 `systemMain()`。DisplayManager 获取失败时回退隐藏构造器。
- 创建 `ImageReader` + `VirtualDisplay`，持续 drain 防止 buffer 冻结。
- flag 使用 `PUBLIC | PRESENTATION | OWN_CONTENT_ONLY`，反射加入 `SUPPORTS_TOUCH/OWN_FOCUS/TRUSTED`。
- 必须拿到 `OWN_FOCUS` 才允许启动微信。
- lease 最大一个微信任务，token 随机，TTL 60s–15min，支持 heartbeat、幂等 release、status。
- 仅允许 `com.tencent.mm`；launch 使用固定 argv `am start --display <id> -f 0x18000000 -n <component>`，不使用 `sh -c`、不使用 `CLEAR_TASK`。
- sidecar 进程死亡时 OS 回收其 VirtualDisplay。

### 2.2 跨显示无障碍

`KhyAccessibilityService` / `AccessibilityPrimitives`：

- snapshot、setTextAndReadback、clickNode、tap、swipe、screenshot 均接受 `displayId`。
- API 33+ 用 `getRootInActiveWindow(displayId)`；API 30+ 回退 `getWindowsOnAllDisplays()[displayId]`。
- 非默认 display 永不回退默认 root。
- generation 按 display 记录，避免主屏事件污染后台任务。
- 截图使用 `takeScreenshot(displayId)`，手势使用 `GestureDescription.Builder.setDisplayId(displayId)`。

### 2.3 Dart 会话与发送器

- `WechatDisplaySession` 在发送前 acquire，`finally` 释放；已有 lease 时拒绝重叠执行。
- `WechatFileTransferSender` 不再调用物理屏 `openApp`。
- 节点不可用时只使用 display-scoped 视觉兜底；截图绝不回退 MediaProjection 主屏镜像。
- display 在 dispatch 后丢失 = `unknown`。

### 2.4 定向输入通道（只写不发送）

既有 `ui_type` 增加快照身份模式：

1. `ui_dump {targeted:true}` 返回 `packageName/windowId/generation/nodeId/fingerprint` 与节点列表，同时保留旧 XML 输出。
2. `ui_type` 携带上述身份时走 `AccessibilityPrimitives.setTextAndReadback`，校验包、窗口、节点指纹与 generation，并回读文本。
3. 该路径只执行 `ACTION_SET_TEXT`，不包含发送动作；超时或异常返回 `dispatchMayHaveOccurred`，不自动重放。
4. 未携带身份时保留旧焦点输入行为，AppFunction 描述已纠正为“不承诺回读、不发送”。

## 3. 安全与审批

- 发送审批保持每次精确正文确认，`bypass/auto` 不豁免。
- VirtualDisplay 创建在审批之后。
- 提权开关关闭时 acquire 失败；release 仍允许执行，避免清理被开关阻断。
- sidecar VERSION 升为 2；`ElevationBootstrap` 检测旧版本后请求旧进程退出并重拉，不切换用户提权开关。
- 不新增通用 shell 工具，不接受调用方 shell 文本。
- 设置页新增“后台显示与提权”入口，复用 `VfsElevationGuideSheet`。

## 4. 验证

### 已通过

- Dart 定向测试：178/178。
- 改动文件 analyze：0 error / 0 warning；仅既有 info。
- `:app:compileDebugKotlin`、`:app:compileDebugJavaWithJavac`：通过。
- `ShellSidecarProtocolTest`：通过（含 DISPLAY 编解码与防注入）。
- arm64 release：构建成功，v2 签名验证通过。

### 真机探针（2026-12-01）

已确认：

- 修正前，`ActivityThread.systemMain()` 在 sidecar socket 线程因无 Looper 立即失败；改用完整系统初始化又超时。AOSP 调用链核对后改为最小 `createSystemContext` 路径。
- PC provision 脚本原使用 `dalvikvm`，不注册 Looper/MessageQueue native；手动加载 `libandroid_runtime.so` 又撞 APEX linker namespace。 isolated `app_process` 探针确认 native Looper 可用后，脚本统一改为 `app_process`，不手动加载 native 库。
- 最终后台微信进程已启动；执行期间 `dumpsys window` 的 `mCurrentFocus` 与 `mFocusedApp` 均为 khy-os，未抢占主屏。
- 最终模型网关返回 `401 API key 无效或无权访问`，工具回执与发送结果无法由当前界面证明，判定 **unknown**。停止重试与重发，等待用户修复网关并另行批准新的发送验证。

尚未取得：

- 最终 `verified` 发送回执；
- 后台 display 内微信节点/截图的直接读取证据；
- 新“定向输入、不发送”通道的真机回读结果。

因此不得把本次运行记为发送成功。

## 5. 残余风险

- 微信是否进入后台 display、是否在该 display 暴露节点，必须真机验证。
- Android 12/13 独立焦点支持可能不完整；本设备 Android 16，能力不足即失败关闭。
- 不使用 `CLEAR_TASK`，避免破坏主屏微信任务；launch mode 导致无法落入后台屏时返回失败。
- 完整 SQLite task/effect 持久化未接入；进程死亡后的发送结果仍不能证明 exactly-once。
- 不引入 root、Shizuku、任意联系人、附件、群发、任意 shell。
