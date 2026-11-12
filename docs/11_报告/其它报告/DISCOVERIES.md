# 发现记录（improve/audit-batch-1）

> 本文件只登记执行中注意到、但不在本轮任务清单内的问题。按约定「发现不执行」：
> 只记录，不顺手修改；是否处理由后续批次决定。状态与证据位置同步记于
> [PROGRESS.md](PROGRESS.md)。
>
> 字段口径：预估改动量分小/中/大；优先级分 P0（阻断交付/发布）/ P1（应尽快修）/
> P2（可排期）。所列行号均以基线 `4424c00d` 的隔离工作树为准。

## Phase 0：侦察与验证基线

本阶段三问的回答：

1. **清单外问题**：见 D-0-1 至 D-0-8。最重的一条是双渠道发布链依赖的构建脚本
   从未入仓（D-0-3）。
2. **暴露架构问题的难点**：`.gitignore` 的全局 `build/` 规则与「构建脚本放在
   `works/ship/build/`」的目录选择相冲突，而 LAYOUT-005 迁移目录时只搬了文件、
   没有搬豁免；这说明「忽略规则」与「层级规范」是两套独立真源，迁移缺一个对账步骤。
3. **README/AGENTS 与现实不符**：README 的目录树与运行路径整体过期（D-0-1），
   版本真源数在 README/CLAUDE/规范三处仍写 9（D-0-5）；AGENTS.md 自身的
   版本真源一节（3 轨道 10 源）与守卫一致，未发现失真。

### D-0-1：README 顶层目录与运行路径整体过期

- **证据**：`README.md:42` 称 `kernel/` 下有手写 C 内核；`README.md:97`、`:103`、
  `:126`、`:155` 均以 `services/backend/` 为实际路径；`README.md:167-178` 的
  L0–L6 表写 `kernel/`、`platform/`、`services/`、`software/`、`packaging/`。
  实测仓库根只有 `apps/ delivery/ docs/ entries/ khy-Trajectory/ runtime/ scripts/
  vibe_images/ works/`，上述五个目录均不存在。
- **类型**：文档失真（迁移后未回写）。
- **为什么值得做**：README 是新用户与外部评审的第一入口，路径全错会直接导致
  「照文档操作必失败」；也会让 AI 助手按过期路径改代码。
- **预估改动量**：中（227 行中布局、快速开始、架构速查三节需按 LAYOUT-005 重写）。
- **风险**：低（纯文档），但需与 `check-repo-layout.js` 的 LAYERS 名册核对，
  避免二次漂移。
- **优先级**：P1。

### D-0-2：发布链依赖的 `works/ship/build/*` 未入仓，新克隆必然构建失败

- **证据**：`.github/workflows/dual-channel-release.yml:97` 调用
  `node works/ship/build/esbuild-modules.js --prod`，`:98` 调用
  `pack-executable.js --all`；`.gitignore:10` 的全局 `build/` 规则命中该目录，
  而 `:12-16` 的豁免仍写 `packaging/build/`（LAYOUT-005 已于 2026-09-18 把构建脚本
  迁到 `works/ship/build/`，豁免未随迁）。`git ls-files works/ship/build` 为空；
  原工作区 `works/ship/build/` 下实际有 `esbuild-modules.js`、`pack-executable.js`、
  `build-all.js` 等 7 项，全部处于未跟踪状态。
  `.gitignore:14` 的注释自己写明「否则 Build Standalone Executables workflow 会以
  MODULE_NOT_FOUND 失败」——该风险在迁移后已重新成立。
- **类型**：发布链缺陷 / 忽略规则与目录规范脱节。
- **为什么值得做**：这是「本机能跑、CI 必挂」的典型形态；tag 发布会直接失败，
  且 `check-dependency-size.js:464` 等守卫在未构建时只打印「跳过」，不会报警。
- **预估改动量**：小（改 `.gitignore` 豁免路径并 `git add` 该目录 7 个源文件），
  但需确认 `shims/` 与 `*.json` 是否同为源。
- **风险**：中（触碰发布链与忽略规则，需在干净克隆上复跑工作流的构建步骤）。
- **优先级**：P0。

### D-0-3：双渠道发布工作流恒带 `--rehearse`

- **证据**：`.github/workflows/dual-channel-release.yml:211`
  `ARGS=( "--version" "$VERSION" "--rehearse" )`，仅在 `workflow_dispatch` 时追加
  `--tag --push -y`；tag 触发的自动发布路径没有任何分支移除 `--rehearse`。
- **类型**：发布链缺陷。
- **为什么值得做**：若 `publish-dual.sh` 的 `--rehearse` 语义为「演练不真发」，
  则 tag 发布永远不会产出正式包，与 `[DESIGN-SEMVER-002]` §4 「推 v* tag → 全链发布」
  的承诺相反。需先读脚本确认语义，再决定是删参数还是补条件。
- **预估改动量**：小（一行条件），但需一次真实发布演练验证。
- **风险**：中（错误修改可能导致误发，需人工批准后验证）。
- **优先级**：P1。

### D-0-4：版本真源数量三处仍写 9，CLAUDE 版本值也停在 1.1.15

- **证据**：`README.md:184`「三条独立版本轨道、共 9 个真源」；
  `CLAUDE.md:29`「三条轨道共 **9 个真源**」，`:33` G1 值写 `1.1.15`；
  `docs/10_规范/其它规范/[DESIGN-SEMVER-002] 版本管理与发布触发规范.md:11` 与 `:201`
  同样写「9 源 / 9 个真源」。实际守卫 `check-version-sync.js` 校验 G1 4 + G2 3 + G3 3
  = 10 个声明，当前值为 1.2.2 / 1.6.5 / 0.1.0（本次实测 exit 0）。
- **类型**：文档失真（G3 引入后未回写）。
- **为什么值得做**：G3 是「依赖声明对齐」而非版本号对齐，漏登会让人误以为
  前端版本也要追 G1；错误版本值会让读者以为仓库停在旧版。
- **预估改动量**：小（4 处文字 + 1 处版本值）。
- **风险**：低。
- **优先级**：P1。

### D-0-5：README 把国内镜像写成首选安装路径

- **证据**：`README.md:31`
  `python -m pip install -U khy-os -i https://pypi.tuna.tsinghua.edu.cn/simple   # 国内镜像，更快`。
- **类型**：规范冲突（`PROCESS-013` / 规则 11 的「默认原生」精神写进了用户文档）。
- **为什么值得做**：守卫只扫构建配置与运行时源码，扫不到 README；但文档推荐
  会让用户默认走镜像，与「镜像须显式 opt-in」的口径相反。修法是默认命令去掉
  `-i`，把镜像放成可选备注（或环境变量示例）。
- **预估改动量**：小。
- **风险**：低。
- **优先级**：P2。

### D-0-6：`pre-push` 钩子未入仓，推送前版本提示只对老克隆有效

- **证据**：`works/build/githooks/` 只跟踪 `pre-commit`、`commit-msg`、`post-commit`
  （`git ls-files works/build/githooks`）；AGENTS.md「该换版本号了」一节承诺
  `pre-push` 钩子会在推送前报告版本新鲜度。
- **类型**：机制缺口（承诺有、载体无）。
- **为什么值得做**：新克隆拿不到该提示，版本 bump 提醒退化为「只有原作者本机有效」。
- **预估改动量**：小（新增并跟踪 `works/build/githooks/pre-push`，补安装脚本引用）。
- **风险**：低（钩子恒 exit 0）。
- **优先级**：P2。

### D-0-7：直接入口 `node server.js` 在生产模式会先自生成 JWT_SECRET，生产不拒启

- **证据**：`runtime/node/backend/server.js:92-106` 在
  `applyEnvDefaults/validateRequiredEnv`（`:123-126`）之前调用
  `ensureJwtSecret()`；`src/bootstrap/ensureAuthSecret.js` 的顺序是
  env → 文件 → `crypto.randomBytes(32)` 生成并写回，失败仅告警。
  对照：`docker-entrypoint.js:11-22` 与 `ai-backend/src/routes/auth.js:23-33`
  在 production 缺密钥时确实 `exit(1)` / 抛错。
- **类型**：安全边界不一致（同一「生产必须显式密钥」的承诺，入口不同结论不同）。
- **为什么值得做**：容器入口安全，直接入口不安全；攻击面取决于用户怎么启动。
  Phase 3 只记录并补文档，不改首次启动自生成行为（避免破坏便携版）。
- **预估改动量**：中（需定义「直接入口生产模式」并决定是拒启还是强制告警，
  还要处理已有安装的迁移）。
- **风险**：中（拒启会打断现有直接启动用户）。
- **优先级**：P1。

### D-0-8：基线守卫存量红，且有一条是新增回归

- **证据**（原始输出存于 `D:/Temp/guard-*-baseline.txt`）：
  - `check-repo-layout.js` exit 1：`layer-registry` error 1 处（顶层 `vibe_images/`
    未登记）；`extension-id-hardcode` error 1 处
    （`runtime/node/backend/src/services/domain/network/amoo/amooToolContract.test.js:85`
    硬编码 `khy-amoon-bridge`，基线 0，属新增回归）；另有 6 类 warning
    （dangling-task 101、cross-layer-require 37、domain-direction 199、
    functional-unit 272、entry-buffer 2406、root-uncatalogued 1）。
  - `check-agent-docs.js` exit 1：AGENTS.md:1296 一条「D3d 路径」warning。
  - `docs:verify` exit 1：49 个问题（35 个源 md 缺 html 孪生、14 条断链；
    1400 源 md / 1374 html / 15466 本地链接）。
- **类型**：基线债务。
- **为什么值得做**：本轮所有阶段的验证都只能做「finding 身份集合」比较，
  不能以 exit 0 为通过标准；不登记清楚就无法判断新改动是否引入新红。
- **预估改动量**：大（仅 `vibe_images` 登记与 extension-id 修复是小改；
  docs 孪生与 entry-buffer 是批量工程）。
- **风险**：低（记录不改）。
- **优先级**：P1。

### D-0-9：任务书要求的提交标题被仓库提交守卫拒绝

- **证据**：`scripts/ci/check-commit-message.js:37` 要求 Conventional Commits，
  标题不得为 `phase-N: <任务名>`；本轮改为 `docs(phase-N): ...` /
  `test(phase-N): ...`，并在正文保留原任务名。
- **类型**：规范冲突（一次性任务书 vs 仓库长期约定）。
- **为什么值得做**：后续批次若照抄任务书标题会全部提交失败；应把适配写法
  写进批次说明。
- **预估改动量**：小（只改说明，不改守卫）。
- **风险**：低。
- **优先级**：P2。

### D-0-10：11 份 AI 指令文件共同引用一个不存在的种子文档

- **证据**：`node scripts/ci/check-agent-docs.js` 全仓扫描 16 份指令文件，得到
  0 error / 11 warning，全部为同一类 `D3d-path`：`AGENTS.md:1296`、`CLAUDE.md:332`、
  `.clinerules:11`、`.cursor/rules/khy-maintainability.mdc:15`、
  `.github/copilot-instructions.md:11`、`runtime/node/backend/{AGENTS,CLAUDE}.md:11`、
  `runtime/node/backend/.github/copilot-instructions.md:11`、
  `works/record/{AGENTS,CLAUDE}.md:11`、`works/record/.github/copilot-instructions.md:11`
  都写「若 `works/record/ai/SKELETON.auto.md` 存在，则以三份人写文档为准」，
  但该文件在仓库中不存在。只用 `--files=AGENTS.md` 复跑只能看到 1 条，
  会把它低估为单文件问题。
- **类型**：文档失真（条件式引用生成源缺失）。
- **为什么值得做**：11 份文件重复同一句失效引用，说明它们由同一模板生成且没做
  存在性校验；读者无法判断机器骨架层到底有没有。
- **预估改动量**：小（要么补生成该文件，要么删掉条件句并同步 11 份模板）。
- **风险**：低。
- **优先级**：P2。

## Phase 1：元数据与许可

本阶段三问的回答：

1. **清单外问题**：见 D-1-1（没有 LICENSE 文件，三处包元数据的许可声明不一致）。
   这是「许可无法交付」之外的另一层问题：即便人补齐商业联系方式，分发物里仍然
   没有任何许可文本。
2. **暴露架构问题的难点**：本仓库的「许可」只有 README 一段自然语言，没有进入
   PyPI/npm 的打包链；三处 `package.json` 与 `pyproject.toml` 各自为政，说明
   许可事实没有单一真源。
3. **README/AGENTS 与现实不符**：README 的 `Source-Available` 徽章与实际包元数据
   不一致（根与 npm 渠道无 `license` 字段，pyproject 未声明），见 D-1-1。

### D-1-1：仓库没有 LICENSE 文件，包元数据的许可声明三处不一致

- **证据**：仓库根无 `LICENSE*` 文件；根 `package.json` 与
  `works/ship/npm/package.json` 都**没有** `license` 字段；
  `runtime/node/backend/package.json` 只有非标准引用
  `"license": "LicenseRef-Source-Available"`；`pyproject.toml` 未声明 `license`；
  `README.md:223-227` 是唯一的许可表述（Source-available，复制/修改/再分发/商业
  均需书面许可）。
- **类型**：分发合规缺口。
- **为什么值得做**：pip/npm 安装包里没有任何许可文本，下游无法合规使用；
  `LicenseRef-Source-Available` 不是 SPDX 标准许可，工具链会按未知处理；
  三处声明不一致还会让「以哪个为准」无法自动判定。
- **预估改动量**：小（新增 LICENSE/许可声明并纳入打包），但内容依赖 4.3 的
  商业联系方式与法律确认。
- **风险**：中（许可文本写错的代价高于普通文档）。
- **优先级**：P1。

## Phase 2：精简 AGENTS 并迁移真源

本阶段三问的回答：

1. **清单外问题**：见 D-2-1 至 D-2-5。集中在一件事上：AGENTS 的「真源」地位
   不只靠文本，还靠规则登记表的 ssot 锚点、规则卡生成器、守卫的标记行校验和
   孪生链共同支撑；把它降为速查后，这些面各留了一截旧指向。
2. **暴露架构问题的难点**：版本一致性长期被叙述为「6 个真源 / 两个轨道」，实测
   `check-version-sync.js` 的 `specs` 是 3 轨道 10 个声明（G3 与 plugin-sdk 都在）。
   文档改口不是笔误级修改：它还牵动 `PROCESS-002` 的约束文本、规则卡生成器的
   ENRICH 文案与逐字节校验。另一个难点是规则卡与工作区的行尾差异会让「逐字节
   一致」检查产生大批假红（D-2-4）。
3. **README/AGENTS 与现实不符**：旧 AGENTS 称「如何新增 CLI 命令（3 步）」，
   OPS-MAN-013 §5 是「4 步」（多一步 `commandSchema.js`）；OPS-MAN-013 内仍大量
   引用已不存在的 `services/backend/...` 路径；`MGMT-STD-008` 与 `TOOLING-009`
   仍以 `AGENTS.md#工程规则-规则1` 为 ssot 示例，而该锚点已随精简消失。

### D-2-1：OPS-MAN-013 仍以 `services/backend` 描述现仓库路径

- **证据**：`docs/07_OPS_运维/OPS-MAN/[OPS-MAN-013] khy-os-开发者指南.md` 第 25、59、
  99、101、152、164、184、193、221、225 行仍写 `services/backend/...`；实际目录是
  `runtime/node/backend/`（Phase 2 只改了 §5/§6 两处入口命令，未全篇替换）。
- **类型**：文档漂移（路径已随分层方案 P 物理化迁移）。
- **为什么值得做**：开发者照着跑会得到 `ENOENT`；这类路径在文档里越滚越多，
  最后没人敢按文档操作。
- **预估改动量**：小（同一文件的路径替换 + 少量上下文改写）。
- **风险**：低。
- **优先级**：P1。

### D-2-2：`MGMT-STD-008` 与 `TOOLING-009` 仍引用已不存在的 `AGENTS.md#工程规则-规则1`

- **证据**：`docs/08_MGMT_项目管理/MGMT-STD/[MGMT-STD-008] 规则编写与管理规范（元规则）.md`
  第 104、330 行的 ssot 示例；`docs/10_规范/规则卡/[TOOLING-009] 规则接线完整性.md`
  第 12、52 行的 exception 文案。AGENTS 精简后不再有 `#工程规则-规则1` 锚点。
- **类型**：死锚点 / 文档漂移。
- **为什么值得做**：元规则与规则卡的示例是别人照抄的模板；示例指向不存在的锚点，
  抄出来的 ssot 也指向空处。
- **预估改动量**：小。注意 `TOOLING-009` 是生成产物，须先改登记表条目再重生成卡片。
- **风险**：低。
- **优先级**：P1。

### D-2-3：规则脚手架与自证测试仍以 AGENTS 锚点为 ssot 样例

- **证据**：`scripts/lib/ruleScaffold.js:157` 的注释示例 `"AGENTS.md#工程规则-规则1"`；
  `scripts/tests/ruleScaffold.test.js:114`、`:122` 的夹具字符串。
- **类型**：工具链陈旧样例。
- **为什么值得做**：脚手架是按样例生成新规则 ssot 的；样例过期会批量复制死锚点。
  测试夹具是自证字符串，不会因锚点失效而变红，问题不会自己暴露。
- **预估改动量**：小。
- **风险**：低。
- **优先级**：P2。

### D-2-4：规则卡「逐字节一致」校验对行尾敏感，会产生大批假红

- **证据**：`check-rules-registry.js` 的 TOOLING-008 用原始字符串比较（`current === content`）；
  本仓 `core.autocrlf=false` 且工作区为 CRLF（`w/crlf`、`i/lf`），生成器输出 LF。
  实测：先还原 CRLF 备份卡后报「97 份产物与登记表不一致」，重生成（LF）后只剩 5 份
  真实内容差异。
- **类型**：工具链缺陷（判定对无关差异过敏）。
- **为什么值得做**：这类假红会训练维护者忽略 TOOLING-008，真正的漂移反而漏看；
  修法很小（比较前统一换行，或比较逻辑行）。
- **预估改动量**：小。
- **风险**：中（动守卫的判定口径需要证明不放松真实漂移）。
- **优先级**：P1。

### D-2-5：CLI 命令新增步骤数在 AGENTS 与 OPS-MAN-013 间不一致（3 步 vs 4 步）

- **证据**：旧 AGENTS「如何新增一个 CLI 命令（3 步）」为别名 / handler / router；
  `[OPS-MAN-013]` §5「CLI 命令开发规范（4 步）」在别名前多一步
  `cli/commandSchema.js`（第 123–130 行）。
- **类型**：文档口径不一致。
- **为什么值得做**：少掉的正是「新命令要在 schema 里登记」这一步；照 3 步做出来的
  命令在清单/帮助里不存在，属于会真实复现的缺陷。
- **预估改动量**：小（AGENTS 已删该节，只需确认 OPS-MAN-013 为唯一入口并修 D-2-1）。
- **风险**：低。
- **优先级**：P2。

## Phase 3：凭据调查与 README 安全说明

本阶段三问的回答：

1. **清单外问题**：见 D-3-1 至 D-3-5。最要紧的是 `adminService.js` 里的硬编码口令回退
   （D-3-1）——它和「默认管理员口令由随机熵生成」的叙述正面冲突；其余是 README/注释
   的路径漂移与 daemon 入口缺失的环境校验。
2. **暴露架构问题**：同一条「生产必须显式密钥」的承诺由三层各自实现——
   `docker-entrypoint.js` 自己 `exit(1)`、`@khy/shared` 的 `validateRequiredEnv` 在
   `NODE_ENV=production` 时抛、`ensureAuthSecret` 则自愈生成。入口选谁，结论就不同。
   另一个结构性难点是 `bootstrap/init.js` 的 deferred best-effort 契约（「失败不得拒绝」）
   与 fail-fast 天然冲突：拒启只能是**入口级**决定，不能下沉到共享初始化步骤，
   否则会连带打断不需要 JWT 的 CLI 命令。
3. **README/AGENTS 与现实不符**：README 原第 78 行写「生产部署务必覆盖 `JWT_SECRET`」，
   但改动前的代码在直接入口会自生成并以「重启后保持，登录态不失效」告警，缺失被抹平；
   README 原「管理页登录」给的 `.khy/credentials/default-admin.json` 与 dataHome 的
   T1 映射不符；README 第 97/103/112/126 行仍用 `services/backend` 描述已迁移的路径。

### D-3-1：`adminService.js` 用硬编码口令回退，任何未设 `KHY_ADMIN_PASSWORD` 的部署都可用

- **证据**：`runtime/node/backend/src/services/adminService.js:21`
  `const ADMIN_PASSWORD = process.env.KHY_ADMIN_PASSWORD || 'khyguanli0203';`，
  文件头注释第 10 行把这个值直接写成「ALL admin functions require password: …」；
  `verifyAdminPassword()` 只做 `trim()` 后字符串相等。
- **类型**：安全缺陷（凭据硬编码 / 默认口令）。
- **为什么值得做**：默认管理员口令明明是随机生成的，管理函数却另有一条公开常量口令；
  它的存在使「生产务必改密码」在管理 API 上形同虚设。且该常量已进入提交历史，
  应视为泄露值。
- **预估改动量**：小（删回退，改为「仅 env 或已初始化管理员凭据」并补拒绝路径测试）。
- **风险**：中（改的是鉴权面，需要同时确认没有调用方依赖该常量做内部自动化）。
- **优先级**：P0。

### D-3-2：README 多处仍以 `services/backend` 描述现有路径

- **证据**：`README.md` 第 97、103、112、126 行分别为
  `services/backend/src/services/configSyncService.js`、`services/backend/src/constants/serviceDefaults.js`、
  `services\backend` 下 `npm run cli`、`services/backend/package.json`；
  实际目录为 `runtime/node/backend/`（Phase 0 侦察与 `package.json` 均证实）。
- **类型**：文档漂移。
- **为什么值得做**：三条是开发者会直接执行的路径/命令；照做会 `ENOENT` 或找不到脚本。
- **预估改动量**：小。
- **风险**：低。
- **优先级**：P1。

### D-3-3：`credentialGenerator.js` 注释里的凭据落点与 dataHome 映射不一致

- **证据**：`src/services/credentialGenerator.js` 文件头写
  “stored ONCE under the portable data home at `.khy/credentials/default-admin.json`”，
  但同一文件 `getCredentialsDir()` 走 `dataHome.getDataDir('credentials')`，
  而 `utils/dataHome.js:91` 把 `credentials` 映射为 `T1-domains/secrets/credentials`；
  实测启动日志为 `<数据目录>\T1-domains\secrets\credentials\default-admin.json`。
- **类型**：注释漂移（注释引导到不存在的旧路径）。
- **为什么值得做**：运维按注释去找明文口令会扑空，进而误判「没有生成」。
- **预估改动量**：小（一句注释 + README 已在本阶段改为实测落点）。
- **风险**：低。
- **优先级**：P2。

### D-3-4：CLI 初始化步骤是 deferred best-effort，生产缺密钥时 CLI 不拒启

- **证据**：`src/bootstrap/init.js` 把 `ensureAuthSecret` 放进
  `_buildDeferredInitSteps()`，`_runDeferredInitStepOnce()` 的 `.catch` 注释为
  “best-effort: a failed step must never reject the shared promise”；
  本阶段新增的 `JWT_SECRET_MISSING` 因此不会从 CLI 路径抛出。
- **类型**：机制边界（拒启覆盖面只到 HTTP/daemon 入口）。
- **为什么值得做**：需要明确「CLI 是否也属于生产启动面」。若 CLI 会拉起 Web 服务
  （`khy web`），子进程的 RC=1 是否如实回报决定了用户能否看到拒启原因——本阶段未实测。
- **预估改动量**：小到中（取决于是否要把该步骤改成「生产必抛」；要避免打断纯 CLI 命令）。
- **风险**：中（改共享初始化契约会波及所有 CLI 命令）。
- **优先级**：P1。

### D-3-5：daemon 入口完全不跑 `validateRequiredEnv`

- **证据**：`src/services/daemonEntry.js` 与 `scripts/ai-manage-daemon.js` 只调用
  `ensureJwtSecret`，全文无 `validateRequiredEnv` / `applyEnvDefaults`；而
  `server.js:123-126` 两者都调，包含弱值黑名单（`secret`/`changeme`…）与
  `PORT`、`DB_TYPE` 校验。
- **类型**：入口校验不一致。
- **为什么值得做**：同样长度的弱密钥（如 `changeme` 重复到 32 字符）在 HTTP 入口会被拒，
  在 daemon 入口会被接受；排查时会得到互相矛盾的结论。
- **预估改动量**：小（daemon 入口补同一校验，或把校验下沉到共享引导函数）。
- **风险**：中（daemon 的既有部署可能依赖当前宽松行为）。
- **优先级**：P2。

## Phase 4：真实路径测试与 CI

### 三问

1. **清单外问题**：熔断器的状态机基本没接进请求路径（D-4-1），且默认参数组合
   一旦被半开探测成功即永久锁死（D-4-2）。
2. **意外困难暴露的架构问题**：网关的容错能力由三套彼此独立的原语拼成
   （`retryWithBackoff` 的重试策略、`circuitBreaker` 的状态机、`ucbRouter` 的臂统计），
   本阶段实测只有第一套在请求路径上生效。写「真路径」测试时不能靠模块名假设调用关系，
   必须回到 `grep` 调用点。
3. **README/AGENTS 主张与真实不符**：`GW-002` 规则卡声称「熔断器 OPEN 直接降级下一级」，
   并给出 50%/60s 窗口、`minSampleSize: 10`、`openDuration: 30s`、`halfOpenMaxCalls: 5`
   这组参数；实测 gateway 请求路径上没有熔断器调用点，`circuitBreaker.js` 的真实默认值
   也是次数阈值 5、窗口 120s、`halfOpenMaxProbes: 1`、`successThreshold: 2`，与卡片逐项不同。
   守卫 `scripts/ci/check-ai-gateway.js` 只校验「存在性与形态」，不校验运行时接线。

### D-4-1：`fetchWithCircuitBreaker` 零生产调用，熔断状态机未接入网关请求路径

- **证据**：
  - `grep -rn "fetchWithCircuitBreaker" runtime/node/backend/src` 在 `fetchTimeout.js`
    之外零命中（定义在 `src/services/fetchTimeout.js:322`，导出在 `:336`）。
  - `getBreaker(` 在 `circuitBreaker.js` 之外只有两处：`fetchTimeout.js:328`（就在无人调用的
    包装里）与 `src/tasks/largeTaskOrchestrator.js:49`（大任务提交路径，不是 AI 请求路径）。
  - 网关自身的失败切换走 `retryWithBackoff` / `classifyError` / `computeBackoffMs`
    （`src/services/retryWithBackoff.js`、`src/services/circuitBreaker.js:52`），
    没有 `breaker.execute` 包住 adapter 调用。
- **类型**：文档承诺与运行时接线不一致（`GW-002` P1 约束）。
- **为什么值得做**：`GW-002` 是 P1 约束且 scope 明确写了 `gateway/**`。现状下
  「熔断器 OPEN 直接降级下一级」不会发生——只有重试次数与退避在起作用，
  连续失败的 provider 仍会被每个请求打到，直到重试耗尽。
- **预估改动量**：中（把 `CircuitBreaker` 包进实际 adapter 调用点，或订正 GW-002
  与规则卡，二选一；两者都要同步卡片与 `RULES-REGISTRY.json`）。
- **风险**：中（接入熔断会改变失败时的请求时序与用户可见状态，需与前端「正在使用备选模型」
  提示一起验证）。
- **优先级**：P1。

### D-4-2：默认参数下熔断器会永久卡在 HALF_OPEN，既不恢复也不重新探测

- **证据**：`src/services/circuitBreaker.js`：
  - 默认值 `halfOpenMaxProbes: 1`（:36）、`successThreshold: 2`（:37）。
  - OPEN → HALF_OPEN 时 `_halfOpenProbes = 1`、`_halfOpenSuccesses = 0`（:134-135）。
  - HALF_OPEN 放行条件是 `_halfOpenProbes < halfOpenMaxProbes`（:142）→ `1 < 1` 恒假。
  - `_onSuccess` 只把 `_halfOpenSuccesses` 加到 1（:159），达不到 2（:160）→ 状态保持 HALF_OPEN。
  - `_halfOpenProbes` 除初始化（:89）与 `reset()`（:243）外再无写点。
  于是：一次成功的半开探测之后，后续请求全部被拒（`retryAfterMs` 为 0），
  又没有失败事件能把它送回 OPEN —— 只能 `reset()` 人工解开。
- **类型**：状态机缺陷（默认参数组合不可达 CLOSED）。
- **为什么值得做**：目前是**潜伏**的——唯一接线消费者 `largeTaskOrchestrator.js:19`
  显式传了 `successThreshold: 1`，而用默认值的 `fetchWithCircuitBreaker` 零调用（D-4-1）。
  一旦有人按 D-4-1 把熔断接进网关却不传 options，故障后网关会进入永久拒服，
  比不熔断更糟。
- **预估改动量**：小（在 `_onSuccess` 的半开分支清零 `_halfOpenProbes`，或把默认
  `successThreshold` 调成 1；补一条守该组合的测试）。
- **风险**：低（当前无默认参数的线上消费者）。
- **优先级**：P1（若先做 D-4-1 则升为 P0 前置条件）。

### D-4-3：阻塞作业 `src-suite-baseline` 在本机不可复现为绿（50 red / 16 文件）

- **证据**：在隔离工作树执行 CI 同款命令 `node --test "src/**/*.test.js"`：
  基线（去掉四个新文件）7146 tests / 7096 pass / **50 fail**，`RC=1`；
  加入新文件后 7179 / 7129 / **50 fail**，red 集合逐条相同。失败集中在
  `vision.test.js`、`ToolExecutionPanel.test.js`、`clientApps/{catalog,scan,index}.test.js`、
  `deepseekHarness.test.js`、`webRemoteControl.test.js` 等 16 个文件。
- **类型**：测试基础设施的环境可移植性（作业名写着 baseline/blocking，但本机读数不是绿）。
- **为什么值得做**：本轮新增测试只能以「red 集合不变」作为回归证据，而不能以
  「套件全绿」收口；后续任何人在这台机器上跑同一条命令都会看到 50 条与本次改动无关的红，
  容易误判为回归。
- **预估改动量**：中（逐文件定位是 Windows 路径/临时目录/子进程还是快照差异；补齐
  `skip` 条件或修夹具，需要逐个复现）。
- **风险**：低（只影响本机验证体验，不影响新增测试的有效性）。
- **优先级**：P2。

## Phase 5：双渠道归档校验

### 三问

1. **清单外问题**：发布链上没有任何一步把 pip 与 npm 的包体放在一起比（D-5-1）；
   `khy doctor` 的双渠道检查只披露「本机运行版本 + 渠道」，不是一致性校验（D-5-2）。
2. **意外困难暴露的架构问题**：两条渠道的包体其实同源同构（同一个 `runtimeStaging.js`
   从同一份 `bundle.mjs` 拷贝），真正的差异只有布局前缀。所以「一致性」校验的难点不在
   产物本身，而在**归一化**——不做前缀归一就会把两侧各自的目录树差异误报成缺文件（D-5-3）。
3. **README/AGENTS 主张与真实不符**：`AGENTS.md` 的版本同步一节保证的是「10 个版本声明
   彼此一致」，`publish-dual.sh` 保证的是「两个 registry 都收到了包」；两句话合在一起很容易
   被读成「两个渠道装的是同一份东西」，但没有任何机制在验证后者（D-5-1）。
   另有 `OPS-MAN-139` 补记把 `KHY_DUAL_INSTALL_CHECK` 描述为服务「pip 与 npm 版本号必须一致」
   的红线，实际输出只是运行版本的单侧披露（D-5-2）。

### D-5-1：发布链无任何一步比较双渠道包体，且 npm 包体不在发布附件里

- **证据**：
  - `scripts/release/publish-dual.sh:338` 与 `:348` 只有 `npm publish --access public`
    （`--dry-run` 与真实发布），全程没有 `npm pack`；pip 侧产物在 `entries/pip/`
    （`build-and-audit-pip-purity.sh:37`），两侧都只被各自的审计脚本看过。
  - `.github/workflows/dual-channel-release.yml:143-149` 用
    `npm pack --dry-run` 取一个 tarball **文件名**去签名，不落地文件；
    真正 `npm pack` 的只有 `.github/workflows/build-executables.yml:195`。
  - 同文件 `:223-234` 的附件上传是 `gh release upload "$TAG" publish/payloads/* --clobber`；
    `publish/payloads/` 由 `build-payload-assets.js` 生成，内容是源码快照
    （`source-snapshot.json` / `.tar.gz.enc`）与 markdown vendor，**不含 wheel/sdist/tgz**。
- **类型**：发布链缺少「包体内容一致性」这道校验；附件清单与用户预期（发布页可下载两个渠道的包）
  不一致。
- **为什么值得做**：渠道间内容分叉不会让任何既有守卫变红——两个 registry 各自发布成功，
  唯一的症状是用户装完行为不同。本阶段补的 `verify-dual-channel.sh` 只在被调用时生效，
  目前没有任何 workflow 调用它。
- **预估改动量**：小（workflow 加两步：真实 `npm pack --pack-destination` + 调脚本），
  但会改变发布链，需人裁决。
- **风险**：低（校验失败即中止发布是期望行为；风险在于 pack 出来的 tarball 与
  `npm publish` 实际内容是否一致，需要一次实测）。
- **优先级**：P1。

### D-5-2：`khy doctor` 的双渠道检查只披露单侧版本，不构成一致性校验

- **证据**：`OPS-MAN-139` 补记（§「check #6：双渠道版本一致性」）写明
  `gatherFreshInstallFacts` 产出 `dualInstall={version, channel}`，`version` 缺省惰性读
  `path.join(root,'package.json')`，check #6 恒 `ok:true`、`level:'info'`。也就是说它回答的是
  「本次运行的是哪个渠道、什么版本」，而不是「两个渠道装的是否一致」——只有一份
  `package.json` 被读，没有第二个渠道的产物可对照。
- **类型**：文档用词把「披露」写成了「一致性检查」。
- **为什么值得做**：这条 check 名字（`KHY_DUAL_INSTALL_CHECK`）和文档措辞会让维护者以为
  双渠道分叉会被 doctor 报出来。实际分叉时它照样 `ok:true`。
- **预估改动量**：小（改文档措辞与 detail 文案），中（真要检测需要读第二个安装点，跨进程/跨前缀，收益有限）。
- **风险**：低。
- **优先级**：P2。

### D-5-3：共享载荷只有一个文件，一致性风险集中在打包改写而非组装来源

- **证据**：`works/ship/npm/scripts/assemble.js:37-47` 与
  `scripts/release/assemble-pip-runtime.js:30-40` 的 `entries` 数组各只有一条
  `{ from: entries/executables/modules/khy/bundle.mjs, to: runtime/khy/bundle.mjs }`，
  且都经过同一个 `scripts/release/lib/runtimeStaging.js`；pip 落 `khy_platform/bundled/…`，
  npm 落 `bundled/…`。本阶段比对时若直接对两个 `bundled/` 目录做全树 diff，会把
  两侧布局差异误报成缺文件——必须先锚定到 `*/khy_platform/bundled` 与含
  `"@khy-os/khy-os"` 的 `package.json` 同级 `bundled/`，再以相对路径比对。
- **类型**：架构观察（单点载荷 + 布局不对称）。
- **为什么值得做**：后续若 `entries` 增加第二条载荷，比对脚本自动覆盖（按目录遍历），
  但「只比 bundle.mjs」的简化写法会立刻失真；记录这一点可避免有人把脚本改窄。
- **预估改动量**：无（已是当前实现）。
- **风险**：低。
- **优先级**：P2。

## Phase 6：三份 ADR（版本 / 密钥 / 范围）

### 三问

1. **清单外问题**：D-6-1 至 D-6-5。其中 D-6-1 是 Phase 0 已登记的 D-0-2 在
   Phase 6 复核时补到的四处旁证，**同一缺陷，不另计一次**。
2. **意外困难暴露的架构问题**：三件事（版本、凭据、范围命名）看起来互不相干，
   但卡在同一个形状上——**「单一真源」被多份文档各自宣称，而机器只认其中一份**。
   版本有三条轨道 10 个声明，但 6 个包版本无任何守卫；凭据有一条完整的
   v2 信封实现（`channelApiCrypto`），但 `configSyncService` 另起一套无密钥 KDF；
   目录布局有 `check-repo-layout.js` 的 `LAYERS` 名册，但 `[DESIGN-LAY-005]` §一
   与 `[DESIGN-ARCH-068]` 仍各自描述一套已不存在的 `software/` 层级。
   这不是「文档没更新干净」，而是**没有一条规则要求「规范声称的真源」必须等于
   「守卫实际读的那份文件」**——所以三篇 ADR 的 D1 项都收敛到同一个动作：
   把真源登记成机器可读的 JSON，并让规范只引用它。
3. **README/AGENTS 主张与真实不符**：AGENTS「数据存储位置」把 `~/.khyquant`
   写成用户级数据落点，而解析器 `dataHome.js:1-32` 的默认是 `~/.khy`，
   `~/.khyquant` 只是 legacy（D-6-4）；`buildRootGuard.js:27,94` 的注释
   声称根 `.gitignore` 已对 `works/ship/build/` 放行，实际豁免行仍写
   `packaging/build/`（D-6-1）。

### D-6-1：`works/ship/build/` 从未入仓——Phase 6 复核补到的四处旁证（同 D-0-2）

- **证据**（均在基线 `4424c00d`）：隔离工作树 `git ls-files works/ship/build` = 0 行；
  原工作区该目录实有 7 项（`build-all.js`、`esbuild-modules.js`、`pack-executable.js`、
  `verify-executable.js`、`dependency-map.json`、`native-modules.json`、`shims/`），
  `git status --ignored` 整目录显示 `!!`。四处旁证：
  - `.gitignore:10` `build/` 命中该目录，`:12-17` 的 `!packaging/build/` 三行豁免
    仍指向迁移前路径（LAYOUT-005 于 2026-09-18 迁入 `works/ship/`，豁免未随迁）。
  - `.github/workflows/dual-channel-release.yml:97-98` 直接 `node works/ship/build/…`
    调用其中两个脚本 → 新克隆 / CI 上必然 `MODULE_NOT_FOUND`。
  - `scripts/maintenance/clean.js:78` 的 `rebuild` 文案仍写
    `node packaging/build/esbuild-modules.js`，该路径已不存在。
  - `scripts/lib/buildRootGuard.js:27` 与 `:94` 两处注释都称
    「根 `.gitignore` 专门 `!` 放行过」，与 `.gitignore` 实际内容相反——
    守卫据此把该目录列入 `SOURCE_DIR_ALLOWLIST`，即**守卫的保护理由本身是错的**。
- **类型**：发布链缺陷 / 忽略规则与目录规范脱节（Phase 0 已登记为 D-0-2，P0）。
- **为什么值得做**：这是「本机能跑、CI 必挂」的形态，且 `buildRootGuard` 的注释会让
  下一个人相信「已放行」，从而不再核对 `.gitignore`。
- **预估改动量**：小（豁免路径改为 `works/ship/build/` 并 `git add` 7 项源文件，
  或把脚本真源移到不受 `build/` 规则命中的目录）；文案与注释 3 处同步。
- **风险**：中（触碰发布链与忽略规则，需在干净克隆上复跑工作流构建步）。
- **优先级**：P0（沿用 D-0-2；本条只补证，不改判级）。

### D-6-2：三份「单一真源」层级文档互相冲突，`software/` 已不存在

- **证据**：可执行真源是 `scripts/ci/check-repo-layout.js:111-121` 的 `LAYERS`
  （`runtime/boot/kernel`、`runtime/substrate/platform`、`runtime/node`、`apps`、
  `delivery/channel`、`delivery/extension`、`delivery/extension/tools`、`delivery`、`runtime`）。
  `[DESIGN-LAY-005]` §一仍以 `kernel/ platform/ services/ software/ packaging/` 描述顶层；
  `[DESIGN-ARCH-068]` 同样；仓库根实测无 `software/`。LAY-005 §1.4b 已补「以 LAYERS 为准」
  一句，但 §一 未改，读者先撞上的是 §一。
- **类型**：文档失真 + 三处各自宣称真源。
- **为什么值得做**：新增顶层目录时的第一份参考就是 §一；它错会让人按旧名建目录，
  随后被 `check:layout` 拦下，但拦截理由指向的是另一个文件。
- **预估改动量**：中（两份文档的层级表重写 + 交叉引用），若同时落 ADR-209 的 D4
  （真源登记进 `PRODUCT-SCOPE.json`）则更省。
- **风险**：低（纯文档），但需与 `LAYERS` 逐项核对避免二次漂移。
- **优先级**：P1。

### D-6-3：`configSyncService` 的「加密」没有密钥，只有 userId + hostname

- **证据**：`runtime/node/backend/src/services/configSyncService.js:33-41`
  `_deriveKey(userId)` 把 `sha256('khy-config-sync-'+userId+'-'+os.hostname())`
  同时当作 PBKDF2 的 password 与 salt，迭代 10000 次派生 32 字节密钥。两个输入
  都不保密：userId 可从配置读，hostname 本机任意进程可得。
- **类型**：安全实现缺陷（混淆而非加密）。
- **为什么值得做**：同一仓里的 `channelApiCrypto` 已经用 AES-256-GCM 信封 + 密钥环，
  这条路径却退回「无秘密 KDF」；两套并存会让人以为凭据保护是统一的。
  与 ADR-208 的 CMK 方案是同一问题的两个面（ADR-208 处理 API key，本条是配置同步）。
- **预估改动量**：中（接入 ADR-208 的密钥环，保留 v1 密文可读 + 迁移标记）。
- **风险**：中（涉及已落盘密文的兼容读取）。
- **优先级**：P1。

### D-6-4：AGENTS「数据存储位置」把 `~/.khyquant` 写成用户级落点，与解析器默认不符

- **证据**：`AGENTS.md`「用户级数据目录（`~/.khyquant/`）」表列 config / token_usage /
  conversations / models 等；而 `runtime/node/backend/src/utils/dataHome.js:1-32`
  的解析顺序是 `KHY_DATA_HOME` → 已建立指针（`~/.khy/.location.json`）→
  established-wins → 最大非系统盘 → `~/.khy`，**默认从不选 `~/.khyquant`**；
  `getLegacyDataHome` 只用于迁移读取。
- **类型**：文档失真（解析器默认与文档口径不一致）。
- **为什么值得做**：按 AGENTS 找数据会落到 legacy 路径，看到的是旧数据或空目录，
  进而误判「数据丢了」；ADR-209 的 D5 三阶段兼容期正是为这件事定口。
- **预估改动量**：小（该表改名「legacy 落点」并补一句默认路径 + 解析顺序指针）。
- **风险**：低（纯文档）。
- **优先级**：P2。

### D-6-5：ADR 195–206 共 12 份缺 html 孪生，自动「上一篇」把它们变成断链

- **证据**：`docs/html/03_DESIGN_设计/DESIGN-ARCH/` 缺 `195`–`206` 的 12 个 `.html`；
  而 `scripts/docs/build_docs_site.js` 为每个 md 兄弟无条件生成 prev/next 链接。
  本阶段新增的 ADR-207 因此指向上不存在的 `[DESIGN-ARCH-206] …html`，
  使 `npm run docs:verify` 绝对读数由基线 49 升到 50（唯一可归因的新增）。
- **类型**：构建产物缺件 + 生成器不校验目标存在。
- **为什么值得做**：每新增一篇 ADR 都会多一条断链，问题随文档数线性增长；
  要么批量重生孪生，要么让 prev/next 只在目标存在时生成。
- **预估改动量**：小（跑一次全量构建）到中（给生成器加存在性检查）。
  本阶段**刻意不做**：属清单外改动，且会一次写入 12 个其他作者的产物。
- **风险**：低。
- **优先级**：P2。

## 第二轮复核结果（2026-11-12）

按「收益 ÷ 代价」排名逐项处理后，各条目的归口如下（细节与实测读数见
[PROGRESS.md](PROGRESS.md) §10）。**本表是处置台账，不改变上面各条的原始证据与判据**：
原始行号仍以基线 `4424c00d` 为准。

| 条目 | 处置 | 提交 |
|---|---|---|
| D-0-1 | 已修 | `8edefb83` |
| D-0-2 / D-6-1 | 已修 | `8d8f7613` |
| D-0-3 | **假阳性，不改** | — |
| D-0-4 / D-0-5 / D-2-1 / D-3-2 | 已修 | `8edefb83` |
| D-2-4 | 已修 | `c5124630` |
| D-3-1 | 已修 | `3bae0040` |
| D-3-4 | 边界实测，不改 | — |
| D-3-5 | 已修 | `6b27a209` |
| D-4-2 | 已修 | `d5bc977c` |
| D-4-3 | **重新定性** | — |
| D-5-1 | 已修 | `70a0718a` |
| D-6-3 | 阶段修 | `1e3fd5a2` |
| 其余条目 | 未处理 | — |

**依据**（与上表同序，处置与提交列只留短标签）：

- `8edefb83` —— D-0-1：README 路径、L0–L6 表按方案 P 重写；
  D-0-4 / D-0-5 / D-2-1 / D-3-2：README / CLAUDE / OPS-MAN-013 三处订正。
- `8d8f7613` —— 7 个构建脚本入仓 + `.gitignore` 例外。
- D-0-3 —— `publish-dual.sh:101-106` / `:351-360` / `:374-383`：
  `--rehearse` 是「上传前干跑，通过后真发」，真正不上传的是 `--dry-run`。
- `c5124630` —— 规则卡比较前归一化行尾。
- `3bae0040` —— 口令只来自 env 或已初始化凭据，否则拒绝。
- D-3-4 —— 见 PROGRESS §10.3：`khy --version` 生产可用 RC=0，服务入口拒启 RC=1。
- `6b27a209` —— 两个 daemon 入口接 `applyEnvDefaults` + `validateRequiredEnv`。
- `d5bc977c` —— 半开槽位释放；变异对照转红。
- D-4-3 —— 50 red 是隔离树缺 `node_modules` 所致；补依赖树后 tests 7394 /
  pass 7392 / fail 2。余 2 条：CRLF 假红（已修，见 PROGRESS §10.1 第 10 条）、
  D3→D1 棘轮 36 > 35（`bc43302f` 2026-10-04 引入，早于基线，记录不放宽）。
- `70a0718a` —— 上传前双渠道载荷比对；pip 产物改读 `entries/pip`。
- `1e3fd5a2` —— 根密钥 + `_PREVIOUS` 环 + 严格档 + v2 信封 + 读时迁移；
  CMK / 钥匙串 / 主口令仍待裁。
- 其余条目 —— D-0-6～D-0-10、D-1-1、D-2-2/3/5、D-3-3、D-4-1、D-5-2/3、D-6-2/4/5
  越出本轮排名清单，保持原登记。

一条程序性教训（来自 D-0-3）：判发布链行为时，**读被调脚本的实现**与读调用行同等必要；
仅凭调用行推断语义，会产生「看着致命、实际正常」的假阳性，而这类条目会挤占真问题的位置。
