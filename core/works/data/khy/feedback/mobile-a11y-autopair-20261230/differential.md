# 候选病因

## A. 自动配对只在当前屏查找，没有滚动到「无线调试」

- 证据：StepOS 的 `ACTION_APPLICATION_DEVELOPMENT_SETTINGS` 落在开发者选项首屏；真机 UI dump 中「无线调试」在向下滚动后才出现。
- 可证伪预测：加入滚动查找后，同一真机同一按钮应能找到「无线调试」并进入配对弹窗；不滚动则仍在 12 秒后失败。

## B. 无障碍已启用时仍执行需要 shell 的主开关写入

- 证据：`AccessibilitySetup.enable()` 的 `already` 分支无条件执行 `settings put secure accessibility_enabled 1`；无提权通道时回退 App uid 并返回失败。
- 可证伪预测：服务对象已绑定且系统主开关已为 1 时，不执行任何写入也应返回 `ok=true, already=true`；当前实现会返回 `ok=false`。

## C. 配对码被拆成多个无障碍节点

- 证据：现解析器只处理单节点 6 位数字或单节点空格分隔；没有拼接连续的单数字节点。
- 可证伪预测：给定 `["配对码", "1", "2", "3", "4", "5", "6"]`，现解析器返回 null；拼接逻辑应返回 `123456`。
