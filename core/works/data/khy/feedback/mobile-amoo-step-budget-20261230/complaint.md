# 主诉

- 谁：手机端 Amoo / 本地 Agent 用户。
- 条件：任务需要多轮工具调用。
- 现象：最多执行 15 步，随后提示「已达到最大步骤数 (15)，任务可能未完全完成」。
- 用户原话：`还有就是手机上的amoo最多只能跑15步需要修复，应该动态调整`

# 原始复现输出

使用本地 mock OpenAI completion，让模型连续调用 `tick` 工具；旧实现请求 15 次后强制结束：

```text
REPRO maxSteps=15 requests=15 toolSteps=15 last=已达到最大步骤数 (15)，任务可能未完全完成。
00:01 +1: All tests passed!
```

复现脚本：`core/works/data/khy/T4-transient/tmp/repro_agent_loop_15_test.dart`（修复后删除）。
