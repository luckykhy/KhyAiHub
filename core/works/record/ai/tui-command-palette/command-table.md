| 命令 | 现分组 | 说明原文 | 含 CC 备注 |
|---|---|---|---|
| `/model` | model | 选择 AI 服务提供商和模型 | 否 |
| `/mode` | model | 切换行为预设/人格(对齐 Claude Code /mode → khy persona) | 是 |
| `/provider` | model | 配置 AI 服务商/端点(对齐 Claude Code /provider → khy gateway config) | 是 |
| `/poor` | model | 切到低 token 努力档(对齐 Claude Code /poor → khy effort low) | 是 |
| `/advisor` | model | 基于实测表现(成功率×速度·多臂老虎机)推荐当前最佳可执行模型(recommend\|status)，对齐 Claude Code /advisor | 是 |
| `/local` | model | 强制使用本地能力，不调用 AI 模型 | 否 |
| `/gateway` | model | 管理 AI 网关和适配器 | 否 |
| `/apikey` | model | 引导配置 API Key、URL 与模型 | 否 |
| `/models` | model | Ollama/NVIDIA 模型下载管理 | 否 |
| `/runtime` | model | 查看/按需安装本地推理运行时 (ollama/llama.cpp) | 否 |
| `/arena` | model | 多模型并行对比 (含排行榜) | 否 |
| `/moa` | model | 多模型并行 + aggregator 合成最终答案 | 否 |
| `/max` | model | 切换 AI 到最高精度模式 | 否 |
| `/20x` | model | 满负荷档开关（effort=max + 扩展思考 + 更高工具迭代/并行子代理上限，对齐 CC Max 20x 体感）：`/20x on\|off\|status` | 否 |
| `/high` | model | 切换 AI 到高精度模式 | 否 |
| `/medium` | model | 切换 AI 到标准精度模式 | 否 |
| `/low` | model | 切换 AI 到快速响应模式 | 否 |
| `/thinking` | model | 切换扩展思考显示（on/off） | 否 |
| `/voice` | model | 切换语音输入/输出 | 否 |
| `/effort` | model | 设置投入档位（low/medium/high） | 否 |
| `/fast` | model | 切换快速响应模式 | 否 |
| `/persona` | model | 切换 AI 人格预设 | 否 |
| `/khymodel` | model | 查看 KHY/Ollama/本地模型 | 否 |
| `/cost` | data | 查看 Token 用量和费用统计 | 否 |
| `/history` | data | 查看和恢复历史对话 | 否 |
| `/growth` | data | 查看量化学习成长进度 | 否 |
| `/knowledge` | data | 搜索和管理量化知识 | 否 |
| `/prompt` | data | 管理保存的提示词模板 | 否 |
| `/prompt compose` | data | 在编辑器里从容撰写多行长提示词后发送 | 否 |
| `/prompt normalize` | data | 静态检查愿望词/条件分支/反幻觉/收口四项，只报不改 | 否 |
| `/prompt optimize` | data | 按超级提示词方法论 LLM 改写为资产级提示词（单次调用） | 否 |
| `/backup` | data | 备份/恢复数据库与状态文件，SQLite 热备不停机 (create/list/verify/restore/prune) | 否 |
| `/export` | data | 导出对话到文件 | 否 |
| `/stats` | data | 查看会话统计 | 否 |
| `/usage` | data | 查看用量统计 | 否 |
| `/sandbox-toggle` | security | 查看/切换 OS 级命令沙箱（bwrap/Seatbelt/Job Object）on\|off\|auto\|toggle，持久化到 .env，对齐 Claude Code sandbox-toggle | 是 |
| `/security-review` | security | 对工作树跑安全扫描(对齐 Claude Code /security-review → khy security scan) | 是 |
| `/local-vault` | security | 管理本地密钥库(对齐 Claude Code /local-vault → khy vault) | 是 |
| `/sandbox` | security | 切换沙箱执行模式(对齐 Claude Code /sandbox → khy sandbox-toggle) | 是 |
| `/permissions` | security | 查看/编辑细粒度权限策略（auto/confirm/deny、白名单、敏感操作） | 否 |
| `/vault` | security | 本地存放 API token 等机密(0600),模型用 {{vault:NAME}} 引用、真值服务端注入绝不进入上下文(对齐 Claude Code)；`/vault set <名称> <值>`、`/vault list` | 是 |
| `/scan` | security | ClamAV 病毒扫描项目文件 | 否 |
| `/security` | security | 安全状态、完整性校验、威胁扫描 | 否 |
| `/login` | security | API 认证登录 | 否 |
| `/logout` | security | 清除认证信息 | 否 |
| `/user` | security | 重命名当前登录账号，旧名保留为登录别名(/user rename <新账号名>) | 否 |
| `/commit` | dev | 保存一个版本快照（= git commit）：khy repo save "说明" | 否 |
| `/debug` | dev | 调试工具调用 | 否 |
| `/keybindings` | dev | 按上下文列出所有键盘快捷键（可按上下文/关键词过滤，对齐 Claude Code keybindings） | 是 |
| `/instructions` | dev | 审核 khy 主动写 khy.md/agent.md 的待审核候选：`list` 列出、`approve <id>` 批准写入、`discard <id>` 丢弃、`clear` 清空 | 否 |
| `/gitignore` | dev | 生成/维护 .gitignore：`generate` 按技术栈生成、`add <pattern>` 追加、`review` 看待审核、`approve <id>` 批准写入、`discard <id>` 丢弃、`clear` 清空 | 否 |
| `/add-dir` | dev | 授权会话访问额外的工作目录 | 否 |
| `/output-style` | dev | 查看或切换 AI 输出风格（senior-engineer/concise/verbose/code-only/off） | 否 |
| `/lang` | dev | 查看/设置输出语言偏好（zh/en/auto，对齐 Claude Code /lang） | 是 |
| `/release-notes` | dev | 显示本地 CHANGELOG.md 的发布说明（可按版本/数量，对齐 Claude Code /release-notes） | 是 |
| `/terminal-setup` | dev | 检测当前终端并给出 Shift+Enter 换行配置方案（对齐 Claude Code terminalSetup） | 是 |
| `/perf-issue` | dev | 生成本会话 token/成本/回合/墙钟性能报告到本地（md/json/csv，离线，对齐 Claude Code perf-issue） | 是 |
| `/init-verifiers` | dev | 引导创建功能校验器技能（Web/CLI/API，脚手架到 .khy/skills），对齐 Claude Code init-verifiers | 是 |
| `/debug-tool-call` | dev | 从当前会话 transcript 配对展示最近 N 个工具调用(tool_use)及其结果，对齐 Claude Code /debug-tool-call(khy transcript 未存结果时如实标注,绝不编造) | 是 |
| `/heapdump` | dev | 落一份 V8 堆快照(.heapsnapshot,供 Chrome DevTools 内存分析)+ 内存诊断 JSON(含原生内存指标,快照不含),对齐 Claude Code /heapdump | 是 |
| `/break-cache` | dev | 击穿 Anthropic 前缀提示缓存(once 一次性 · always 持久 · off 关闭 · status 查看),往系统提示前缀注入 nonce 强制下次/每次调用重算上下文,对齐 Claude Code /break-cache | 是 |
| `/reload-plugins` | dev | 重新加载插件(对齐 Claude Code /reload-plugins → khy plugin reload) | 是 |
| `/commit-push-pr` | dev | 编排 git 提交/推送并开 PR(对齐 Claude Code /commit-push-pr → khy pr create) | 是 |
| `/autofix-pr` | dev | 读当前分支 CI;失败则在本地工作树跑审计修复闭环(status\|run\|stop)，对齐 Claude Code /autofix-pr(khy 本地修复而非云端 teleport) | 是 |
| `/ide` | dev | 查看本机已探测 IDE + khy bridge 通道状态(status\|list)，对齐 Claude Code /ide(khy 只读探测+bridge,不伪造 IDE 扩展握手) | 是 |
| `/web-tools` | dev | 查看当前联网搜索后端(Kiro MCP)与运行期动态引擎(search_engines.json / KHY_SEARCH_EXTRA_ENGINES)配置并给出编辑指引，对齐 Claude Code /web-tools(khy 只读浮现现状，写入式配置暂不移植) | 是 |
| `/statusline` | dev | 查看/预览/设置终端状态栏(show\|preview\|set\|off\|setup…，对齐 Claude Code /statusline → khy statusline，handler 早已存在,仅补菜单入口) | 是 |
| `/monitor` | dev | 查看 AI 请求监控(总数/成功率/延迟/缓冲;status/tail/dashboard/tools/selfcheck/slow/profile)，对齐 Claude Code /monitor | 是 |
| `/bridge` | dev | 查看 IDE 桥接服务状态(start/stop/status/token),对齐 Claude Code /bridge(只读默认,菜单不自动 start) | 是 |
| `/init` | dev | khy OS 初始化向导：数据库类型与端口、.env、种子数据、khy.md、AI 网关配置（环境无 issue 时需 --force） | 否 |
| `/route` | dev | 查看最近一张路由票据、P0 指标与 replay 审计：`/route` 报告、`/route explain` 最近一张票、`/route replay` 审计 | 否 |
| `/channels` | dev | 查看通道熔断/冷却/错误率，管理故障转移顺序 | 否 |
| `/cleanup` | dev | 清理历史数据释放磁盘空间 | 否 |
| `/cleandisk` | dev | C 盘大规模清理：自动清安全垃圾 + 大文件分组确认 | 否 |
| `/self` | dev | 查看 khy OS 完整能力、边界与运行时状态 | 否 |
| `/proxy` | dev | 配置 Clash/HTTP/SOCKS5 代理 | 否 |
| `/image` | dev | 加载图片文件进行视觉分析或网页还原 | 否 |
| `/image2web` | dev | 将网页截图转为可运行 HTML 并可自动保存 | 否 |
| `/paste` | dev | 从剪贴板粘贴图片进行分析 | 否 |
| `/doctor` | dev | 检查依赖、数据库、网络状态 | 否 |
| `/state` | dev | 查看启动/REPL/工具循环状态机的当前状态与最近转移历史 | 否 |
| `/health` | dev | 统一自助诊断：运行时/数据目录/认证/网络/模型通道/外部后端/磁盘/内存 一条命令聚合，支持 --json | 否 |
| `/maintain` | dev | 单人维护者健康总览：元数据/架构债/基建裸奔/版本 一条命令看全 + 唯一下一步 | 否 |
| `/maintainer` | dev | 查看维护地图、入口文档与分层验证命令 | 否 |
| `/docs-check` | dev | 改源码后哪些文档可能过时(过时提醒 + 产物重生成 + 内嵌值同步),--fix 修复 · --ai 出改稿建议 | 否 |
| `/publish` | dev | 构建/发布 Python 包、导出 Docker/pip/npm 包、还原 origin code、自修复与自发布、推送 Git 远程 | 否 |
| `/repo` | dev | 小白安全版版本管理：看状态 / 保存版本 / 看历史 / 切分支 / 发布 | 否 |
| `/git` | dev | 看当前工作区：位置 / 分支 / 远端 / 领先落后 / 待保存改动 | 否 |
| `/push` | dev | 把保存的版本发布到远程仓库（= git push） | 否 |
| `/forge` | dev | 在 GitHub/Gitee/GitLab 上搜索、侦察(元数据/结构/构建·部署提示)并克隆项目（search / recon / clone / pull） | 否 |
| `/mobile` | dev | 生成二维码，手机扫描即可在同一局域网访问 Web 界面 | 否 |
| `/hardware` | dev | 查看硬件配置和本地模型推荐 | 否 |
| `/review` | dev | AI 审查当前 Git 改动 | 否 |
| `/clipboard` | dev | Web AI 剪贴板中继 + Windows 图片粘贴桥接 | 否 |
| `/websearch` | dev | 通过 Kiro 搜索网页获取最新信息 | 否 |
| `/linux` | dev | 网络诊断与基础 Linux 命令执行 | 否 |
| `/khyos` | dev | 进入裸机内核终端 (QEMU shell + KhyFS 磁盘) | 否 |
| `/shell` | dev | 执行 shell 命令（支持 --cwd/--timeout） | 否 |
| `/deploy` | dev | 把项目部署到指定位置并启动 (list/status/stop/logs) | 否 |
| `/portable` | dev | 把开发版最新代码增量同步到便携版 (sync/status) | 否 |
| `/clean` | dev | 清点并回收构建产物/可重装依赖/运行时状态 (--build/--deps/--runtime) | 否 |
| `/storage` | dev | 查看磁盘/数据家位置，迁移到非系统盘防止系统盘崩溃 (status/migrate) | 否 |
| `/uninstall` | dev | 预览并清理所有历史数据家/运行时残留 (默认仅预览，--yes 执行) | 否 |
| `/features` | dev | 按类别浏览全部可用命令 (可 /features <关键字> 过滤) | 否 |
| `/toollist` | dev | 按类别浏览 khy 拥有的全部 AI 工具 (可 /toollist <关键字> 过滤) | 否 |
| `/toolcheck` | dev | 审计 khy 工具契约与命名冲突，保证工具精准可用 (可 --json) | 否 |
| `/heal` | dev | 检查并修复缺失/损坏的运行时源码文件 (默认 dry-run；--apply 真修复) | 否 |
| `/update` | dev | 检查并安装最新版本 | 否 |
| `/daemon` | dev | 管理后台守护进程 (start/stop/status) | 否 |
| `/vim` | dev | 切换 Vim 按键模式 | 否 |
| `/diff` | dev | 查看近期改动的 git diff | 否 |
| `/hooks` | dev | 管理生命周期钩子 | 否 |
| `/mcp` | dev | 管理 MCP 服务器 | 否 |
| `/plugin` | dev | 管理插件 | 否 |
| `/theme` | dev | 切换配色主题 | 否 |
| `/upgrade` | dev | 检查并安装更新 | 否 |
| `/branch` | dev | 创建/切换 git 分支 | 否 |
| `/worktree` | dev | 开/退隔离 git worktree（enter [名称] \| exit [keep\|remove] \| list \| status） | 否 |
| `/docs` | dev | 查看和维护项目文档 | 否 |
| `/log` | dev | 查看系统日志 | 否 |
| `/admin` | dev | 系统管理面板 | 否 |
| `/services` | dev | 查看外部服务状态 | 否 |
| `/convert` | dev | 文档格式转换 | 否 |
| `/manage` | dev | 系统维护管理 | 否 |
| `/skin` | dev | 切换界面皮肤 | 否 |
| `/remote` | dev | 远程开发管理 | 否 |
| `/ci` | dev | 查看 CI 状态 | 否 |
| `/remember` | workflow | 追加一条记忆到 khy.md（等同输入 # 开头的行） | 否 |
| `/memory` | workflow | 管理 khy.md 指令文件；`/memory distill` 蒸馏记忆（归档陈旧/重复/空记忆，可恢复） | 否 |
| `/agents` | workflow | 列出可用的代理类型（内置 + .khy/agents/、.claude/agents/ 自定义） | 否 |
| `/issue` | workflow | 从会话上下文创建 GitHub issue（gh 可用即创建，否则给浏览器链接/本地草稿，对齐 Claude Code /issue） | 是 |
| `/feedback` | workflow | 对 khy 工具本身提反馈/报 bug（--category bug\|idea\|praise\|other <内容>，落本地草稿并指向上游 issues，绝不静默上传，对齐 Claude Code /feedback） | 是 |
| `/bug` | workflow | 把 khy 的问题记为反馈草稿（/feedback 的别名，落本地并指向上游，绝不静默上传，对齐 Claude Code /bug） | 是 |
| `/fork` | workflow | 把当前对话复制成一份独立副本并切过去探索岔路（原会话不动），对齐 Claude Code /fork | 是 |
| `/topology` | workflow | 把历次 /fork 分叉组织成一张「会话拓扑网」并可视化（view 树视图 / digest 各分支摘要），学自 Stello 把线性对话炸开成一张网 | 否 |
| `/btw` | workflow | 不打断当前请求地排队一条补充提示，下一回合并入用户输入一起发给模型，对齐 Claude Code by-the-way | 是 |
| `/autonomy` | workflow | 只读巡检 khy 的自治活动（编排运行/受管 flow/cron 计划/proactive tick/远端会话/权限模式），并可对单个 flow 查看/取消/恢复，对齐 Claude Code /autonomy | 是 |
| `/proactive` | workflow | 开/关主动 idle-tick 模式（on\|off\|toggle\|status），开启后后台周期性驱动记忆 dream 整理，对齐 Claude Code /proactive | 是 |
| `/onboarding` | workflow | 重跑首次引导的某个步骤（full\|theme\|trust\|model\|mcp\|status；trust 委托真实文件夹信任 workspace-trust，显示当前信任状态并可当场信任本目录），对齐 Claude Code /onboarding | 是 |
| `/recap` | workflow | 回顾当前会话发生了什么(主题/决策/改动文件/命令/未决问题/洞见)，对齐 Claude Code /recap(khy 用确定性抽取,无模型也可用,绝不阻塞等模型)；子命令 narrative 生成任务叙事(热奈特话语层 DESIGN-ARCH-130，句句带证据锚点) | 是 |
| `/thinkback` | workflow | 对本地使用数据做周期回顾(token/请求/成本/活跃天/会话/常用模型/高频话题，--days N 默认30，确定性离线，对齐 Claude Code /thinkback；khy 不复刻其云端/动画层，数据不足如实提示) | 是 |
| `/copy` | workflow | 把最近(或第 N 条)助手回复 / 其中代码块复制到系统剪贴板(/copy · /copy N · /copy code [N])，对齐 Claude Code /copy(khy 走 pbcopy/xclip/wl-copy/Set-Clipboard,无内容时如实告知绝不假装成功) | 是 |
| `/rename` | workflow | 重命名当前会话标题(/rename <新标题>)，对齐 Claude Code /rename(khy 不在此命令偷起模型,无参时提示需显式给名绝不伪造) | 是 |
| `/tag` | workflow | 给当前会话打/去可搜索标签(/tag 列出 · /tag <名...> 打或去,逗号/空格分隔,同名再打=移除)，对齐 Claude Code /tag | 是 |
| `/color` | workflow | 给当前会话设/重置显示强调色(/color 列出 · /color <色> 设 · /color default 重置),应用到 TUI 输入框边框与 ❯ 标记并随会话持久化,对齐 Claude Code /color | 是 |
| `/force-snip` | workflow | 手动裁剪近期消息以省上下文(对齐 Claude Code /force-snip → khy snip) | 是 |
| `/skills` | workflow | 列出可用技能(对齐 Claude Code /skills → khy skill list) | 是 |
| `/skill-learning` | workflow | 从近期会话学习/沉淀技能(对齐 Claude Code /skill-learning → khy skill learn) | 是 |
| `/skill-search` | workflow | 按关键词搜索技能(对齐 Claude Code /skill-search → khy skill search) | 是 |
| `/learn-skill` | workflow | 把一个目录或网页提炼成可复用技能:/learn-skill dir <目录> · /learn-skill url <网页>(对齐 Hermes /learn → khy skill learn dir\|url;顶层别名不撞 /learn 课程,尾参 dir/url 经 router 展开为 skill learn dir/url) | 别名式 |
| `/agent-assets` | workflow | 盘点/迁移外部 agent 工具的记忆·工具·技能(opencode、Claude Code 等);import/export/sync 默认干跑,加 --apply 才落盘 | 否 |
| `/local-memory` | workflow | 查看/管理本地记忆(对齐 Claude Code /local-memory → khy memory) | 是 |
| `/workflows` | workflow | 工作流编排 CLI(对齐 Claude Code /workflows → khy workflow) | 是 |
| `/subscribe-pr` | workflow | 订阅 PR/分支 CI(<ref>\|list\|check\|unsubscribe);check 时本地轮询并在变终态时推送，对齐 Claude Code /subscribe-pr(khy 本地轮询+既有推送而非云端 OAuth 回推) | 是 |
| `/pr-comments` | workflow | 把当前(或指定 <PR号>)GitHub PR 的讨论/评审/行内评论拉进会话，对齐 Claude Code /pr_comments(khy shell gh 只读抓取，仅 GitHub) | 是 |
| `/rewind` | workflow | 列出/恢复会话·版本检查点,或把文件回退到某个快照(list\|<checkpointId>\|file <path>，对齐 Claude Code /rewind → khy rewind) | 是 |
| `/undo` | workflow | 撤销最近一次(或指定文件)的文件编辑(patch 级,对齐 Claude Code /undo → khy undo) | 是 |
| `/turn-rollback` | workflow | 按回合原子回滚最近(或指定)AI 回合的全部文件改动,逐文件原子 + 冲突零写入(对齐 ycode turn_undo, DESIGN-ARCH-096 §2-A) | 否 |
| `/cron` | workflow | 持久化 cron 定时任务调度(list/add/remove/enable/disable/status,支持 --channel/--no-agent/--context-from/--timeout),对齐 Claude Code /schedule(khy 的 /cron 覆盖面更全) | 是 |
| `/schedule` | workflow | Claude Code /schedule 的 khy 等价入口 → khy cron(持久化 cron 调度器) | 别名式 |
| `/coordinator` | workflow | 多代理协调者模式(on/off/status/workers/spawn/kill/log/board),对齐 Claude Code /coordinator | 是 |
| `/ultraplan` | workflow | 查看深度规划会话(status/list),对齐 Claude Code /ultraplan | 是 |
| `/assistant` | workflow | 后台助理模式与每日简报(on/off/status/dream/log/brief),对齐 Claude Code /assistant | 是 |
| `/brief` | workflow | 生成当前会话/工作的简报,对齐 Claude Code /brief | 是 |
| `/buddy` | workflow | 查看伙伴/宠物卡片(hatch/pet/card/mute)，对齐 Claude Code /buddy | 是 |
| `/plan` | workflow | AI 制定执行计划后再操作 | 否 |
| `/ulw-loop` | workflow | 以 ultrawork 高强度模式执行任务 | 否 |
| `/profile` | workflow | 查看使用习惯和用户画像 | 否 |
| `/skill` | workflow | 查看、安装和管理 Skills | 否 |
| `/ext` | workflow | 查看、搜索、安装和管理扩展（extension marketplace） | 否 |
| `/resume` | workflow | 恢复上次的 AI 对话上下文 | 否 |
| `/goal` | workflow | 设定/查看/清除持久目标(每轮提醒模型朝它推进,直到清除——对齐 Claude Code /goal)；`/goal set <文本>`、`/goal clear` | 是 |
| `/mesh` | workflow | 同机多个 khy 实例彼此发现、attach/detach、跨进程互发消息(对齐 Claude Code 多实例协作)；`/mesh peers`、`/mesh send <id> <消息>` | 是 |
| `/notify` | workflow | 把消息推到终端之外(手机/桌面 —— ntfy/Bark/Discord/Slack/webhook,对齐 Claude Code 推送);长任务完成或阻塞点主动提醒；`/notify set <provider> <目标>`、`/notify test` | 是 |
| `/msg` | workflow | 向钉钉/飞书/企业微信群机器人收发消息:填入群机器人 webhook(及可选加签/收信密钥)即可发送;把 /webhooks/<平台> 配到平台后台可接收;`/msg set <平台> webhook=<url>`、`/msg send <平台> <文本>` | 否 |
| `/wx` | workflow | 扫码把 khy 接进微信个人号(走微信官方 ilink bot API,与 ClawBot 同一套后端):扫完 khy 会作为联系人出现在微信里,发消息即可驱动完整 agent;需微信已灰度到 ClawBot；`/wx`看状态、`/wx scan`扫码绑定、`/wx connect`启动收信 | 否 |
| `/feishu` | workflow | 把 khy 接进飞书,两种传输任选:① 群机器人+事件订阅(填 webhook 即用,需公网入口把 /webhooks/feishu 配到飞书后台);② 长连接(不需公网入口,要 app 凭据,掉线按指数退避自动重连)。两条路的入站消息都进同一套 AI 应答回路;`/feishu`看状态、`/feishu set`配凭据、`/feishu connect`开长连接 | 否 |
| `/wxscan` | workflow | 当场调出微信登录二维码:终端里渲染出来,用微信扫 → 手机确认 → 自动拉起守护进程接管收信。等价于 `/wx scan` 或 `khy wx login`;二维码过期会自动换一张 | 否 |
| `/job` | workflow | 从 markdown 模板实例化可复现任务 (list/new/jobs/status/reply)，对齐 Claude Code /job | 是 |
| `/subscribe` | workflow | AI 模型订阅与获取指南 (含国内方案) | 否 |
| `/compact` | workflow | 压缩对话以节省上下文 | 否 |
| `/snip` | workflow | 手动裁剪近期消息以释放上下文 | 否 |
| `/context` | workflow | 查看当前上下文窗口占用 | 否 |
| `/session` | workflow | 会话管理 | 否 |
| `/sessions` | workflow | 浏览/恢复/重命名/删除历史会话（list\|show\|resume\|rename\|delete） | 否 |
| `/share` | workflow | 分享当前对话 | 否 |
| `/summary` | workflow | 总结当前对话 | 否 |
| `/tasks` | workflow | 查看与控制运行时任务 | 否 |
| `/learn` | workflow | 从零学习 KHY OS 交互式课程 (10 层递进) | 否 |
| `/checkpoint` | workflow | 手动保存当前项目状态（可通过 /rollback 恢复） | 否 |
| `/rollback` | workflow | 回滚到最近的自动或手动检查点 | 否 |
| `/cloud` | workflow | 管理云服务配置 | 否 |
| `/train` | workflow | 管理模型训练 | 否 |
| `/compute` | workflow | 管理计算资源 | 否 |
| `/agent` | workflow | 管理 AI 代理 | 否 |
| `/sync` | workflow | 同步数据到云端 | 否 |
| `/workflow` | workflow | 工作流编排管理 | 否 |
| `/pr` | workflow | 管理 Pull Request | 否 |
| `/extension` | workflow | 管理扩展插件 | 否 |
| `/claim-main` | system | 在同机多 khy 实例间认领唯一「主」角色(claim\|status\|release)，对齐 Claude Code /claim-main(khy 用 getDataDir 指针+PID 存活而非 socket/pipe IPC) | 是 |
| `/help` | system | 显示所有可用命令 | 否 |
| `/clear` | system | 清除终端内容 | 否 |
| `/desktop` | system | 开关鼠标/键盘/窗口自动化 (on/ask/strict/off) | 否 |
| `/exit` | system | 保存对话并退出 khy OS | 否 |
| `/config` | system | 查看/编辑配置 | 否 |
| `/env` | system | 查看环境信息 | 否 |
| `/files` | system | 列出上下文中的文件 | 否 |
| `/status` | system | 查看当前状态 | 否 |
| `/version` | system | 查看版本信息 | 否 |
| `/stickers` | system | 趣味贴纸 | 否 |
| `/api-and-interface-design` | default | Guides stable API and interface design. Use when designing APIs, module boundaries, or any public interface. Use when creating REST or GraphQL endpoints, defining type contracts between modules, or establishing boundaries between frontend and backend. | 否 |
| `/batch` | default | Run a batch of commands or tasks sequentially | 否 |
| `/browser-testing-with-devtools` | default | Tests in real browsers via Chrome DevTools MCP. Use when building or debugging anything that runs in a browser. Use when you need to inspect the DOM, capture console errors, analyze network requests, profile performance, or verify visual output with real runtime data. Requires the chrome-devtools MCP server to be configured. | 否 |
| `/ci-cd-and-automation` | default | Automates CI/CD pipeline setup. Use when setting up or modifying build and deployment pipelines. Use when you need to automate quality gates, configure test runners in CI, or establish deployment strategies. | 否 |
| `/claude-api` | default | Guide for using the Anthropic API and Claude models | 否 |
| `/code-review-and-quality` | default | Conducts multi-axis code review. Use before merging any change. Use when reviewing code written by yourself, another agent, or a human. Use when you need to assess code quality across multiple dimensions before it enters the main branch. | 否 |
| `/code-simplification` | default | Simplifies code for clarity. Use when refactoring code for clarity without changing behavior. Use when code works but is harder to read, maintain, or extend than it should be. Use when reviewing code that has accumulated unnecessary complexity. | 否 |
| `/context-engineering` | default | Optimizes agent context setup. Use when starting a new session, when agent output quality degrades, when switching between tasks, or when you need to configure rules files and context for a project. | 否 |
| `/create-mcp-server` | default | Scaffold a new MCP (Model Context Protocol) server project with TypeScript, tool definitions, and build configuration | 否 |
| `/create-skill` | default | Create a new custom skill with manifest, prompt template, and optional handler | 否 |
| `/debugging-and-error-recovery` | default | Guides systematic root-cause debugging. Use when tests fail, builds break, behavior doesn't match expectations, or you encounter any unexpected error. Use when you need a systematic approach to finding and fixing the root cause rather than guessing. | 否 |
| `/deprecation-and-migration` | default | Manages deprecation and migration. Use when removing old systems, APIs, or features. Use when migrating users from one implementation to another. Use when deciding whether to maintain or sunset existing code. | 否 |
| `/documentation-and-adrs` | default | Records decisions and documentation. Use when making architectural decisions, changing public APIs, shipping features, or when you need to record context that future engineers and agents will need to understand the codebase. | 否 |
| `/doubt-driven-development` | default | Subjects every non-trivial decision to a fresh-context adversarial review before it stands. Use when correctness matters more than speed, when working in unfamiliar code, when stakes are high (production, security-sensitive logic, irreversible operations), or any time a confident output would be cheaper to verify now than to debug later. | 否 |
| `/dream` | default | Background autonomous agent that works on tasks while you're away | 否 |
| `/frontend-beautify` | default | 美化 khyos 三个前端（ai-frontend / khyquant frontend / khy-mobile）。当用户要求美化界面、调整样式、改进视觉、打磨 UI、提升设计感、让页面更好看、改主题/配色/间距/字体，或让现有 Vue3 + Element Plus 页面达到「生产级而非 AI 生成感」时使用。也用于统一三端设计语言、建立设计 token、暗色主题调优、数据密集型交易/监控界面排版。 | 否 |
| `/frontend-ui-engineering` | default | Builds production-quality UIs. Use when building or modifying user-facing interfaces. Use when creating components, implementing layouts, managing state, or when the output needs to look and feel production-quality rather than AI-generated. | 否 |
| `/git-workflow-and-versioning` | default | Structures git workflow practices. Use when making any code change. Use when committing, branching, resolving conflicts, or when you need to organize work across multiple parallel streams. | 否 |
| `/hunter` | default | Hunt for bugs, security issues, or code smells in the codebase | 否 |
| `/idea-refine` | default | Refines raw ideas into sharp, actionable concepts through structured divergent and convergent thinking. Use when an idea is still vague, when you need to stress-test assumptions before committing to a plan, or when you want to expand options before converging on one. Triggers on "ideate", "refine this idea", or "stress-test my plan". | 否 |
| `/incremental-implementation` | default | Delivers changes incrementally. Use when implementing any feature or change that touches more than one file. Use when you're about to write a large amount of code at once, or when a task feels too big to land in one step. | 否 |
| `/init-project` | default | Initialize a new project with best practices: git, linting, testing, CI/CD, and documentation | 否 |
| `/interview-me` | default | Extracts what the user actually wants instead of what they think they should want. Achieves this through one-question-at-a-time interview until ~95% confidence about the underlying intent. Use when an ask is underspecified ("build me X" without "for whom" or "why now"), when the user explicitly invokes ("interview me", "grill me", "are we sure?", "stress-test my thinking"), or when you catch yourself silently filling in ambiguous requirements before any plan, spec, or code exists. | 否 |
| `/loop` | default | Iteratively improve code through repeated test-fix cycles | 否 |
| `/pdf` | default | Read and analyze PDF documents, extract text, summarize content, and answer questions about PDFs | 否 |
| `/performance-optimization` | default | Optimizes application performance. Use when performance requirements exist, when you suspect performance regressions, or when Core Web Vitals or load times need improvement. Use when profiling reveals bottlenecks that need fixing. | 否 |
| `/planning-and-task-breakdown` | default | Breaks work into ordered tasks. Use when you have a spec or clear requirements and need to break work into implementable tasks. Use when a task feels too large to start, when you need to estimate scope, or when parallel work is possible. | 否 |
| `/review-pr` | default | Review a pull request for correctness, style, and potential issues | 否 |
| `/security-and-hardening` | default | Hardens code against vulnerabilities. Use when handling user input, authentication, data storage, or external integrations. Use when building any feature that accepts untrusted data, manages user sessions, or interacts with third-party services. | 否 |
| `/shipping-and-launch` | default | Prepares production launches. Use when preparing to deploy to production. Use when you need a pre-launch checklist, when setting up monitoring, when planning a staged rollout, or when you need a rollback strategy. | 否 |
| `/simplify` | default | Review changed code for reuse, quality, and efficiency, then fix any issues found | 否 |
| `/skillify` | default | Convert a conversation into a reusable skill | 否 |
| `/source-driven-development` | default | Grounds every implementation decision in official documentation. Use when you want authoritative, source-cited code free from outdated patterns. Use when building with any framework or library where correctness matters. | 否 |
| `/spec-driven-development` | default | Creates specs before coding. Use when starting a new project, feature, or significant change and no specification exists yet. Use when requirements are unclear, ambiguous, or only exist as a vague idea. | 否 |
| `/stuck` | default | Help when you're stuck — suggests alternative approaches | 否 |
| `/test-driven-development` | default | Drives development with tests. Use when implementing any logic, fixing any bug, or changing any behavior. Use when you need to prove that code works, when a bug report arrives, or when you're about to modify existing functionality. | 否 |
| `/update-config` | default | Update project or global configuration files | 否 |
| `/using-agent-skills` | default | Discovers and invokes agent skills. Use when starting a session or when you need to discover which skill applies to the current task. This is the meta-skill that governs how all other skills are discovered and invoked. | 否 |
| `/verify` | default | Verify that recent changes work correctly by running tests and checks | 否 |
| `/project` | analysis | 分析大项目结构：map 查看地图、analyze AI 分析、structure 详细结构、index 紧凑索引、scan 文件扫描 | 否 |
| `/insights` | analysis | 回顾本次会话:轮次、最常用工具、话题关键词、耗时(对齐 Claude Code /insights)；`/insights`、`/insights list` | 是 |
| `/habit` | analysis | 查看使用习惯分析 | 否 |
| `/study` | default | 学习模式开关 | 否 |
| `/role` | default | 让 AI 扮演角色(本次对话生效,--save 可长期保留) | 否 |
| `/mind` | default | 查看 AI 当前任务节点与下一步 | 否 |
| `/new` | default | 新建会话（清空当前上下文） | 否 |
| `/reset` | default | 重置会话（同 /new） | 否 |
| `/folded` | default | 查看本轮折叠状态明细（等同 Ctrl+O） | 否 |
| `/trace` | default | 轨迹回放 [show\|list\|verify] 查看/校验会话轨迹 | 否 |
| `/pool` | default | 查看 API Key 池状态（多账号轮询） | 否 |
