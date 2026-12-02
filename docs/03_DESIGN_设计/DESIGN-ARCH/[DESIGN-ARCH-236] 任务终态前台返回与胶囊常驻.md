# [DESIGN-ARCH-236] 任务终态前台返回与胶囊常驻

> 状态：代码已实现；Dart 定向测试、Android 编译与关键真机场景通过（2026-12-02）。
> 关联：[DESIGN-ARCH-235] wechat_send 原子发送与多策略自动降级。

## 1. 问题

任务完成/失败时状态层立刻补写 `idle`，终态只存在一瞬；`TaskSnapshot` 缺少会话、消息和 run 身份，终态无法安全回到原执行页。原生 `openStatus` 只有 boolean pending，多来源回调可能串台，冷启动恢复又会覆盖持久化状态。

## 2. 决策

### 2.1 身份完整的终态总线

`TaskSnapshot` 增加 `runId / origin / conversationId / messageId / terminalEventId / terminalAtMs`，新增 `cancelled / unknown` phase。所有任务级写入携带 `TaskRunIdentity`，不匹配的迟到回调忽略；同一 run 的首个终态不可变。

`FloatingStatusController.finish()` 生产默认保持终态，只有显式 `idle()` 或新任务才清除。`abandoned()` 映射 `unknown`，因为当前运行时只能证明“放弃等待”，不能证明任务已终止。

### 2.2 冷启动恢复不制造导航

hub 启动先 `restore(store.read())`，不再无条件写 idle：

- 持久化活动态转为 `unknown/runtimeLost`；
- 持久化终态只展示；
- 恢复过程不触发 live terminal stream，也不创建导航 handoff。

### 2.3 单槽终态交接

新增不可变 `TerminalHandoff` 与内存单槽。live done/error 才进入 handoff，按 terminalEventId 去重；新任务不会改写旧 handoff，新终态可原子替换旧终态。不引入历史任务库，进程死亡后 handoff 丢失，但持久化快照仍可点按查看。

### 2.4 前台内自动返回，后台只等点击

- Khy 处于 `resumed` 且未锁屏：done/error 自动返回一次。
- 其他 App、锁屏、inactive/paused/detached：不调用 `startActivity`，保持胶囊与通知，用户点击后才返回。
- 用户手动回到 App 不代替点击。
- `cancelled/unknown` 永不自动导航。
- Navigator 未就绪时保留 handoff；期间若转后台，后续 resume 不自动消费。

聊天任务切到 AI tab 并打开捕获的 conversationId/messageId；overlay/wechat 打开 frozen `TaskStatusScreen`。冻结页忽略后续任务快照，避免 A 页显示 B。

### 2.5 原生胶囊与通知

胶囊与展开面板统一展示 done/error/cancelled/unknown 文案、颜色和返回入口；终态不 stale-hide。`openStatus`、stop、approval 携带 taskId/runId/terminalEventId。通知按 terminalEventId 去重，只有用户点击才拉起 Activity；复用已有 `POST_NOTIFICATIONS`，不新增权限或前台服务。

显式点击同时写 inbox 与 Intent extras。`MainActivity` 暂存 pending task-open，Dart resumed 消费，保证 App 已死时的点击仍可返回；普通冷启动不重放历史 openStatus。信箱按持久化 byte offset 续读，首次升级跳过既有历史，避免重放旧 prompt/stop/approval。

真机另发现原生 `getDir("app_flutter")` 会解析到 `app_app_flutter`，与 path_provider 的 `app_flutter` 不一致，导致胶囊/通知读错文件；已改为 `getDataDir()/app_flutter`。

### 2.6 单一任务悬浮窗与便捷操作

胶囊和展开面板合并为唯一 `TYPE_APPLICATION_OVERLAY` 根窗口：折叠只隐藏 panel 子树，不销毁 composer、详情、审批和截图 View；展开切换 focusability 与 IME resize。头部拖动只移动窗口，chevron 才收起；右下角 48dp handle 只调整高度。

终态面板提供返回 Khy、复制、分享和新任务。新任务只清空草稿并聚焦输入，不自动发送；复制/分享使用当前结果或失败原因。分享和显式返回前先收起悬浮窗、释放焦点，避免覆盖系统 chooser 或返回后的 App。

自动返回增加 1.5 秒宽限；展开、composer focus、审批和显式返回写 `terminalNavigation/deferReturn`，收起且无草稿/审批写 `resumeReturn`。身份不匹配的旧命令忽略。

真机定位并修复一个触摸帧错位：未加 `FLAG_LAYOUT_IN_SCREEN` 时，绘制位置比系统触摸帧少 143px 状态栏高度，出现“看得到、点不中”。修复后可见胶囊坐标可直接展开，复制、分享、返回、新任务、草稿保留和 resize 均按真实触摸坐标验收。

## 3. 聊天全路径收尾

本地 AgentLoop、remote、driver、Amoo 统一经过 `completeChatTurn`：更新捕获的消息 → 按捕获会话落盘 → 清 matching busy → 投影终态 → 释放自动导航。

remote sessionId remap 只更新本轮捕获会话；driver 流耗尽无明确 finish 为 unknown；Amoo 完成回调携带 outcome/error，并在 `AmooTurnStore.settle` 后触发。

忙时禁止手动新建/载入/删除当前会话；分享文字暂存到当前 turn 结束。`_loadConversation` 先清消息并加 generation token，防止旧 load 覆盖新选择。

## 4. 验证

Dart 定向回归 127 项全绿。全量 `flutter test` 仍被既有无关测试编译错误阻塞（`arena_runner_test` 的 const TimeoutException、`multimodal_message_test` 缺少 Uint8List import、`rag_retrieval_test` maxChars 参数、`trace_chain_test` normalizeProducer 签名等），未修改这些存量测试。

Android 编译覆盖：`:app:compileDebugJavaWithJavac`、`:app:compileDebugKotlin`。

真机已验收：Khy 前台本地任务完成后从文件 tab 自动回到 AI 原会话；其他 App 前台完成后 topResumedActivity 仍是 launcher，不抢前台；`task_terminal` 通知已生成，点击通知回到 AI 会话；force-stop 冷启动仍停在文件 tab，不补导航；持久化快照为 done 且保留 terminalEventId。

单窗版追加真机验收：同一时刻只有一个任务悬浮根窗口；可见胶囊坐标可直接展开；复制出现“任务状态已复制”；分享打开系统 chooser 且悬浮窗先折叠，Back 可正常关闭 chooser；新任务只聚焦 composer并把按钮切为“开始任务”，未自动发送；草稿经 chevron 收起/展开后保留；resize handle 将面板高度从 1560px 调到 1416px；显式返回先折叠悬浮窗，再打开原会话并显示两条“会话不存在”历史消息。锁屏场景未单独执行。
