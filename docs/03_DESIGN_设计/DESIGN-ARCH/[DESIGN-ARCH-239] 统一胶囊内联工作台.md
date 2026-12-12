# [DESIGN-ARCH-239] 统一胶囊内联工作台

- 日期：2026-12-02
- 状态：实施中（原生/Dart 已接线，验收进行中）
- 前置：[DESIGN-ARCH-238] 桥与任务胶囊统一悬浮窗

## 1. 人的意愿与边界

用户要求把合并后的胶囊“去重美化”，并直接在其中输入提示词、上传附件、处理 AI 工具审批和 Android 权限，减少来回进入主应用。

本设计不改变任务/运行/审批身份、120 秒审批超时、eventId 去重、微信发送、抓包和 no-replay 规则。不新增 Android 权限，不后台自动启动 Activity，不增加第二个 overlay 根窗口，不升级 MINOR/MAJOR，不提交或推送。

## 2. 单根窗口与组件

`TaskStatusOverlayService` 继续是唯一 WindowManager 所有者。面板由共享状态投影、桥内容、权限区和 composer 组成：

- `OverlayTaskPresentation`：胶囊与正文的唯一状态文案，负责 error/done/approval 去重。
- `OverlayComposer`：本地 Agent 与 Amoo 共用输入组件；本地模式支持附件，Amoo 模式区分入队和立即发送。
- `OverlayPermissionSection`：通知、悬浮窗、无障碍的真实状态；只有用户点击才恢复。
- `OverlaySystemActionActivity`：透明、短生命周期、不导出的系统操作宿主，只处理 SAF、运行时通知权限和系统设置。
- `OverlayReceiptTracker`：只消费当前 in-flight eventId 的 Dart 回执。

桥内容移除固定宽度、嵌套背景和重复标题；状态/计时进入共享 header，正文不再重复渲染错误或结果。

## 3. 输入、附件与回执

本地 composer 在空闲、终态、运行中和待审批时都保留可编辑草稿；运行中/待审批时提交被明确拒绝，不伪装成插话成功。提示词上限 16 KiB。

SAF 选择结果立即复制到 `getDataDir()/app_flutter/floating/attachments/<batch>/`，与 Dart 的附件校验根一致。StepOS 文件管理器的多选确认会丢失结果，因此最终使用可靠的单选；用户可重复添加，composer 仍累计最多 5 个附件。content:// URI 不落盘。最多 5 个附件、4 张图片；图片最长边 1600px、JPEG quality 85、归一化后不超过 2 MiB；非图片不超过 10 MiB。批次软上限 100 MiB，旧批次按替换和容量清理。

TXT/MD/CSV/JSON 使用严格 UTF-8；DOCX 用 DOM 解析 `word/document.xml`，保留段落、换行与表格分隔；Android 不支持全部 JVM XML 安全特性，因此特性逐项降级并由空 EntityResolver 强制阻断外部实体；PDF 使用 Android `PdfRenderer` 渲染页面 + 应用已内置的中文 MLKit OCR 提取正文，避免标准 PDFBox 的 `java.awt.Point` 在 Android 上无法解析。最多处理 30 页、最长边 1600px，单文档正文上限 256 KiB；sidecar 记录绝对路径、字符数和截断标记。旧 DOC、损坏文件、OCR 无文本结果明确返回不可提取，不把“空文本”当作成功。

Dart `AgentPrompt` 校验数量、类型、大小、SHA-256、图片签名和 canonical path 包含关系。纯文本请求仍是 string；图片请求为 text block + image_url data URI；文档正文追加到 text block，并带文件名/截断说明。

inbox 写入成功只表示“已写入任务信箱”。Dart 按 eventId 写 `receipts.jsonl`，原生收到 accepted 才显示“已受理”；rejected/failed 显示真实原因；5 秒无回执显示“执行端尚未确认”。旧结果文件不会被重启后的 service 自动重新注入 composer。

## 4. 审批与权限

AI 审批复用 pendingApproval 的 taskId/runId/approvalId。胶囊和审批卡共用身份；点击后禁用双按钮并检查 inbox 写入结果。写入失败恢复按钮并显示“未发送决定”；新审批只自动展开一次，轮询不重复抢焦点。

Android 权限区与 AI 审批分区。通知走运行时权限请求，悬浮窗/无障碍走显式系统设置；打开设置不等于已授权，返回后重新查询真实状态。

## 5. 验证判据

- JVM：状态去重、附件路径/数量/文件名、TXT/DOCX/PDF、截断和损坏文件；单 addView 与 helper Activity 不自动启动。
- Dart：附件 manifest 严格校验、文档进入 text block、图片进入 content blocks、纯文本形状不变、回执状态与审批身份。
- 真机：去重视觉、双 composer、SAF 图片/PDF/DOCX/TXT、取消/超限/损坏、回执诚实性、AI 审批双击/写失败/迟到身份、权限拒绝与返回刷新、IME/草稿/resize。
- 安装只使用 `adb install -r`，记录最终 APK 大小和 SHA-256，不卸载、不清数据。

## 6. 当前证据

Dart 定向 analyze 已通过（仅 3 条存量 style info），格式检查 0 文件变化；Android 定向 JVM 60 项通过（含状态去重、附件路径/限制、TXT/DOCX、PDF 头校验、回执与架构守卫）。真机已验证：单根窗口、任务/桥页签、状态去重、内联 composer、草稿跨收起/页签保留、三项 Android 权限状态、SAF 单选导入 TXT/DOCX/PDF/PNG、PNG 归一化为 JPEG、DOCX/PDF 正文 sidecar 内容正确、选择器期间 overlay 不遮挡、附件路径 canonical 校验通过。带附件任务已进入 AgentLoop，但 LLM 调用失败；设备设置显示未配置 API Key，未继续联网排障。AI 审批真机点击与权限拒绝恢复尚未验收。Flutter tester 被本机 WDAC 阻止。

最终签名 APK：`build/app/outputs/flutter-apk/app-debug-inline-workspace-v14-signed.apk`，220698240 bytes，SHA-256 `2c40b49b373ad8e2990d160e137adee7d7d0941d82eebf5871f900ec02248cee`；`adb install -r` 后设备 base.apk 哈希一致。
