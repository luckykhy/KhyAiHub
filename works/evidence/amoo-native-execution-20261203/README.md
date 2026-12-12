# Amoo 原生执行委托与完成裁决证据

日期：2026-12-03  
设计：[DESIGN-ARCH-244](../../../docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-244]%20Amoo%20原生执行委托与任务完成裁决.md)  
实施：[IMPL-DOC-009](../../../docs/04_IMPL_实现/其它实现/[IMPL-DOC-009]%20Amoo%20原生执行委托与任务完成裁决实施记录.md)

## 目标

修复 Amoo 只回复「我来做……」却没有工具执行、没有文件产出却显示完成的问题。

## 核心判据

- 原生 history 首次出现计划文本不得提前结束。
- pending 工具未解析不得结束。
- native 模式不得把工具调用交给 Flutter 重复执行。
- 文件任务只有 verified artifact 才能 done。
- 纯聊天不要求工具或工件。
- timeout/歧义/取消为 unknown，不自动重发。

## 文件

- `01-automated.md`：JVM、Dart、纯 Dart 断言与仓库守卫。
- `02-device.md`：真机贪吃蛇任务与兼容性验收。
- `03-apk.md`：构建、签名、安装与产物指纹。
