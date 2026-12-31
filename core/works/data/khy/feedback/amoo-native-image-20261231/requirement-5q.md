# Amoo 原生工具失败与 image_gen 需求五问

1. **谁用？** 在手机上通过 Amoo 原生代理要求生成图片、创建任务或执行桥外工具的调用者。source: 「修复『Amoo 原生工具被判失败』，覆盖 text_to_image、task_create 这类桥里没有、只在 Amoo 侧存在的能力。」
2. **什么时候用？** Amoo 返回原生工具调用，尤其是只声称已发起但还没有工具回执时。source: 「当前截图那两条应落到 pending，文案为『Amoo 声称已执行，未回执』。」
3. **现在替代做法？** 桥没有图片工具，Amoo 原生调用无法执行；UI 又只有成功/失败两态，把待回执误判成失败。source: 「桥里没有出图工具，也没有任务类工具」「证据模型粒度不够。」
4. **成功长什么样？** `image_gen` 真机返回 `ok=true` 与可校验 artifacts；三份回执 fixture 分别判 verified/pending/failed；产物落盘后 pending 翻 verified；界面显示待确认而非失败。source: 「同一 prompt 连调两次，各自回 ok=true、路径不同、文件可打开、回执 sha256 与实算一致」「三种分别判 verified / pending / failed。」
5. **不做会怎样？** 图片与任务能力继续不可用，用户被「失败」误导去排查图片服务，真实待回执状态被隐藏。source: 「图片实际未生成」「这个措辞会把人引向『图片服务坏了』，真实状态应该是等回执。」

## 理解

新增纯逻辑 `ImageGenSpec` 与桥工具 `ImageGenTool`，走 Khy OS `/api/image/generate`；Amoo 原生工具增加 native_only 三态回执；产物导入写日期目录与 manifest；pending 使用独立 UI 状态；完成工具清单/schema/路由/指南/前言预算接线并升级版本。
