# ADR 模板（复制为 `ADR-NNNN-<slug>.md` 后填写）

```markdown
# ADR-NNNN: <一句话结论>

- 状态: Proposed | Accepted | Superseded by ADR-XXXX | Deprecated
- 日期: YYYY-MM-DD
- 决策人: <人 / AI 提案 + 谁拍板>
- 关联: <任务 T-XXX / Bug BUG-XXX / 规则 ID / DESIGN 文档>

## 背景

<症状、约束、证据（路径:行号或命令输出）。只写事实，不写立场。

## 选项

| 选项 | 做法 | 收益 | 代价 / 风险 |
| --- | --- | --- | --- |
| A | ... | ... | ... |
| B | ... | ... | ... |

## 结论

<选了哪个、为什么；哪些条件变化时要重新评估。>

## 影响

- 正:
- 负:
- 必须同步改动: <代码 / 测试 / 守卫 / 文档 / 索引 / 登记表>
- 回滚方式:
```

## 使用边界

- 关键决策才写 ADR：跨模块契约、协议、存储 schema、常驻服务/端口、能力归属、守卫规则、难以回滚的迁移。
- 小修复不写 ADR；记录进 `core/works/record/ai/hq/BUGS.json` 或任务备注即可。
- 已 Accepted 的 ADR 不改写历史：结论变化时新建一条并在旧条目标注 `Superseded by ADR-XXXX`。
- 新 ADR 必须登记到 [`00_INDEX_ADR-总目录.md`](00_INDEX_ADR-总目录.md)。
