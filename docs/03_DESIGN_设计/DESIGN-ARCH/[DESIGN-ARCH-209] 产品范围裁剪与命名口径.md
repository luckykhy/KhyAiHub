# [DESIGN-ARCH-209] 产品范围裁剪与命名口径

> 状态：**待评审**（只提案，未实施；本文不改任何代码、不改目录结构、不迁移任何用户数据、
> 不改任何版本号）。
> 范围：回答三件事——
> ① 仓库里哪些东西属于「平台本体」、哪些是**随平台分发的独立项目载体**、哪些是可卸载的**伴侣应用**；
> ② 同一事物在代码 / 清单 / 界面 / 文档里有几种叫法，**以哪一列为准**；
> ③ `~/.khyquant` 旧数据家给出多长兼容期、以及为什么**不做自动迁移**。
> 上位规范：`AGENTS.md` 项目概览（khyquant 是独立项目，人 2026-09-28 明示）、
> `[DESIGN-LAY-005]`（层级）、`[DESIGN-ARCH-068]`（板块切分）、
> `[DESIGN-ARCH-207]`（版本轨道）。本文不覆盖它们，只补它们没回答的「范围与名字」问题。

## 1. 现状事实（2026-11-12 实测）

### 1.1 四个范围档位

判据沿用 `[DESIGN-LAY-005]` §1.1 那一问：**删掉它，Khy OS 还是 Khy OS 吗？**
是 → 平台本体；不是，但随包发出去 → 载体或伴侣应用。

| 档位 | 目录 | 实例 | 版本声明 | 被哪条轨道守 |
|---|---|---|---|---|
| A 平台本体 | `runtime/boot/kernel/` | 裸机 x86_64 内核，`README.md:3` 自称 **v0.1.0 "Genesis"** | 无 `package.json`，版本只在 README | **无**（`.github/workflows/native-ci.yml` 有 `kernel-build` 作业，只编译不校版本） |
| A 平台本体 | `runtime/substrate/platform/` | Python 启动器 `khy_platform/cli.py` | 动态读 `pyproject.toml` | G1/G2 间接 |
| A 平台本体 | `runtime/node/backend/` | Node 后端（CLI / 网关 / 服务 / Web API） | `package.json` 1.2.2 | G1 |
| A 平台本体 | `runtime/node/ai-backend/` | AI 后端生态 | `package.json` 1.6.5 | G2 |
| A 平台本体 | `delivery/web/ai-frontend/` | AI 平台 UI | `package.json` 1.6.5 | G3（只守它的 `@khy/ui-shared` 依赖声明） |
| B 独立项目载体 | `delivery/channel/khyquant/` | khyquant 量化终端随平台分发的那一份：Python 包目录 `khy_quant/`、模块清单 `id: khy-quant`（`works/ship/modules/modules.json:48`）、前端依赖进 G3 | 自身 `package.json` 与 `modules.json` 均随 G1 1.2.2 | G1（打包事实）+ G3（前端依赖） |
| C 伴侣应用 | `apps/khyos-desktop/` | Electron 桌面端 | `package.json` **0.1.1** | **无**（`.github/workflows/` 里零处引用） |
| C 伴侣应用 | `delivery/mobile/khy-os-client-app/` | Flutter 移动端 | `pubspec.yaml:4` **1.1.17+2** | **无**（workflows 零处 flutter / pubspec 引用） |
| D 工具与扩展 | `delivery/extension/tools/` | `khy-markdown`（包名 `khyos-markdown`，1.0.0）、`khy-dsh-compat`、`khy-notebook` | 各自 `package.json` | 无 |
| D 工具与扩展 | `delivery/extension/bridges/` | `khy-amoon-bridge`、`khy-trae-bridge` | 各自 `package.json` | 无 |
| D 工具与扩展 | `delivery/extension/scripts/` | portab/installer/iso/diagnostics/qoder-bridge 等分发脚本 | 无版本或随主包 | 无 |
| D 工具与扩展 | `delivery/web/provider-hub/` | `khy-provider-hub` **0.1.0** | `package.json` | 无 |

`delivery/brand/`（品牌几何 / 图标 / 宠物）与 `delivery/market/`（`catalogs/` + `index.json`）
是**资产与清单**，不参与范围判定，也不该有自己的版本号。

### 1.2 命名变体

同一实体四种写法，命中文件数（`grep -rIl`，范围 `runtime/ delivery/ works/ship/ scripts/ docs/`，
排除 `node_modules` / `.git` / `docs/html`，2026-11-12 实测）：

| 写法 | 命中文件 | 主要用途 |
|---|---|---|
| `khyquant` | 823 | 产品名 / 目录名 / 文档叙述 |
| `khy-quant` | 152 | 模块清单 `id`、入口文件名 `khy-quant-entry.js` |
| `khy_quant` | 44 | Python 包目录 `delivery/channel/khyquant/khy_quant/` 与 import |
| `khyQuant` | 1 | 历史 camelCase 遗留 |

三列（产品名 / 清单 id / import 名）**各有各的语法约束**，不是随意混用：
kebab 是 `modules.json` 的 id 契约，snake 是 Python 的 import 契约。真正需要裁的是
**禁止新增第四种写法**（`khyQuant` 这类）。

内核有一处口径冲突：`runtime/boot/kernel/README.md:3` 自称「**混合内核**」，
而草稿 `[DESIGN-ARCH-007]`（标题「M1 微内核 + IPC + MoonBit 接口草案」）写的是「微内核」。
ARCH-007 是 M1 阶段草案，**当前以代码与 README 为准**（混合内核）；草案不订正，只在此备案。

### 1.3 「单一真源」的层级文档有三份，互不一致

| 文档 | 自称 | 实际内容 |
|---|---|---|
| `scripts/ci/check-repo-layout.js:111-121`（`LAYERS`） | 执行面 | `runtime/boot/kernel`、`runtime/substrate/platform`、`runtime/node`、`apps`、`delivery/channel`、`delivery/extension`、`delivery/extension/tools` —— **与物理树一致** |
| `[DESIGN-LAY-005]` §一 L0–L6 表 | 「单一真源」 | 仍写 `kernel/`、`platform/`、`services/`、`apps/ai-frontend`、**`software/`**、`extensions/`、`tools/` —— 2026-10 方案 P 物理化**之前**的形态 |
| `[DESIGN-ARCH-068]` | 「单一真源」 | 同上，两套口径并存 |

物理事实：`software/` 目录**已不存在**（并入 `delivery/channel/`，khyquant 是唯一内容）；
`extensions/` → `delivery/extension/`；`tools/` → `delivery/extension/tools/`。
`[DESIGN-LAY-005]` §1.4b 已按新形态修订过一部分，**但 §一 表没改** —— 同一份文档里
上半截和下半截描述的不是同一棵树。

后果是具体的：按文档去 `software/khyquant/` 找代码会扑空；而按 `check-repo-layout.js`
的 `LAYERS` 找得到。**执行面真源是守卫，不是任何一篇文档。**

### 1.4 `~/.khyquant` 引用基线

| 范围 | 命中文件 |
|---|---|
| `runtime/node/backend/src/` + `runtime/substrate/` | **191** |
| `docs/` | **227** |
| `delivery/` + `apps/` | **38** |

解析器已存在且语义明确（`runtime/node/backend/src/utils/dataHome.js`）：

- `:1-32` 文件头写明解析顺序与兼容承诺：`KHY_DATA_HOME` → 指针文件 → established-wins →
  最大非系统盘 → `~/.khy` 兜底；并明确「**本解析器只选择并创建空目录，绝不复制/移动既有数据**」。
- `:11-12` 旧数据家登记为 `~/.khyquant`；`:20` 应用（khyquant）归属「`~/.khyquant` 或 `~/.khy`（现状数据家）」。
- `:148-167` `getLegacyDataHome()` / `getLegacyBaseHome()`：读旧数据的唯一合法入口。
- `:720` `getAppHome()`：注释 `:172-178` 称它是「应用数据家的唯一解析器」，新增写入点必须经它。
- `:776-787` `getBaseHome()`：底座归属解析，**明确「nothing is migrated here automatically」**。
- `:331` `_isEstablished()`：既有非空数据家原地钉死。

已存在的迁移命令 `khy storage migrate`（`src/cli/handlers/storage.js:297` 起的显式迁移段）只做
**「搬到非系统盘 + 写指针文件」**，显式、可回滚（`--rollback`，`:378`），且解析器里
绝不自动触发（`dataHome.js:31`）。**它没有「`~/.khyquant` → 新数据家」的专门动线**。

## 2. 问题

1. **范围没有登记表。** 四个档位只活在人的记忆和零散文档里；B/C/D 的六个版本号
   （desktop 0.1.1、mobile 1.1.17+2、kernel v0.1.0、ai-frontend 1.6.5、
   provider-hub 0.1.0、markdown 1.0.0）**既不在 `[DESIGN-ARCH-207]` 的三条轨道内，
   也没有任何 CI 覆盖**——发不发、什么时候 bump，无人负责。
2. **命名没有规则。** 四种写法并存，新人（或 AI）按猜选一个，`khyQuant` 就是这么来的。
3. **文档真源互相矛盾。** 三份文档两份过时且自称唯一；`software/` 已不存在仍在表里。
4. **旧数据家兼容期未定义。** 191 个代码文件、227 篇文档提到 `~/.khyquant`，
   解析器写好了「不迁移」，但没有说**新增硬编码什么时候停、旧路径什么时候只读、
   有没有一天真的搬**。用户数据不可逆，任何自动迁移都必须人来点头。

## 3. 决策

### D1 四个档位写进登记表，判据只有一条

新增 `docs/10_规范/registry/PRODUCT-SCOPE.json`（提案，不随本文创建），每项四字段：
`tier`（A 本体 / B 载体 / C 伴侣 / D 工具扩展）、`path`、`versionSource`（哪个文件的哪个字段）、
`owner`（谁决定它发不发）。判据固定为 LAY-005 §1.1 那一问，**不看目录名猜**。

### D2 版本归属按档位分层，不强行并轨

| 档位 | 版本策略 |
|---|---|
| A 本体 | 已由 G1/G2/G3 三条轨道守（`[DESIGN-ARCH-207]`）；内核单独，见待裁项 1 |
| B 载体 | 随 G1（打包事实：它和主包一起发）；**不因为「独立项目」就给它单独号**——这里独立的是项目与著作权主体，不是发布物 |
| C 伴侣应用 | 各自独立轨道，**独立发版，不随主包 bump**；当前 0.1.1 / 1.1.17+2 保持不动 |
| D 工具扩展 | 独立；只要求「同一个 `package.json` 内部自洽」，不建轨道 |

理由：把伴侣应用并入主包轨道会让「升级桌面端」变成「升级平台」，反之亦然；
而载体和主包是**同一份 tarball / wheel 里的同一批文件**，分轨会立刻说谎。

### D3 命名三列固定，禁止第四种

| 列 | 形态 | 约束来源 | 例 |
|---|---|---|---|
| 产品名（对用户说 / 文档标题） | 全小写连写 | 人 2026-09-28 的定名 | `khyquant` |
| 清单 / 包 id（kebab） | 全小写连字符 | `modules.json` id 契约、npm 包名 | `khy-quant` |
| 语言 import / 目录（snake） | 全小写下划线 | Python | `khy_quant` |

规则：**同一实体三列取值固定**；新增 camelCase（如 `khyQuant`）禁止；一个实体的产品名
不得在同一个文件里写成两种形态（改名一律走 D4 的文档订正，不在代码里顺手改）。

内核口径同此办理：对外称「混合内核」，`[DESIGN-ARCH-007]` 的「微内核」是 M1 草案措辞，
不追改历史草案，但新文档不得再写「微内核」。

### D4 层级真源收敛到守卫，文档改成指针

1. `scripts/ci/check-repo-layout.js` 的 `LAYERS` 是**唯一执行面真源**（它已经在拦人）。
2. `[DESIGN-LAY-005]` §一 表按物理树重写（或整表改为「见 `LAYERS`」指针），§1.4b 已是新形态，向它对齐。
3. `[DESIGN-ARCH-068]` 降级为历史方案记录，文首加一行「层级以 `[DESIGN-LAY-005]` 与 `LAYERS` 为准」。
4. `software/` 在所有在产文档里改为 `delivery/channel/khyquant/`；**只改表述，不重建目录**。

这一步只改文档，不改守卫逻辑、不改目录。它需要一次人工裁决（见待裁项 3），因为
「哪篇是真源」本质上是编辑决定，不是守卫能自证的。

### D5 `~/.khyquant` 三期兼容，且**永不自动迁移**

| 期 | 行为 | 退出条件 |
|---|---|---|
| A 冻结新增 | 新代码禁止再拼 `os.homedir() + '.khyquant'`；写入点一律走 `getAppHome()` / `getBaseHome()`；旧数据仍经 `getLegacyDataHome()` 读 | 新增硬编码在评审与守卫里归零（建议 S1 观察者档统计，不阻断） |
| B 显式迁移 | 需要搬家时人执行 `khy storage migrate`（已验证、可 `--rollback`）；`~/.khyquant` 保持 established-wins 原地钉死 | 人明确要求搬 |
| C 只读回退 | 若将来把某类数据搬到新家，旧路径保留**只读回退 + 警告**，不删除、不自动搬 | 由人来定，本文不预设日期 |

三条硬约束：
1. **解析器永不移动数据**（`dataHome.js:29-31` 已有此承诺，本文只是把它升格为规则）。
2. **不自动迁移**：用户数据不可逆，首次启动静默搬迁是不可接受的失败模式。
3. **established-wins 不改**：既有非空数据家继续原地读写，避免「升级后找不到数据」。

## 4. 备选方案与取舍

| 方案 | 为什么不做 |
|---|---|
| A. 直接把 `~/.khyquant` 改名为 `~/.khy` 并批量改代码 | 191 个代码文件 + 227 篇文档 + 活体用户数据；一次改名=一次不可逆数据事故。且解析器已明确不搬 |
| B. 只写命名规范，不建登记表 | 没有执行面 → 退化成「建议」。本仓已有 93 条规则的教训：无绑定的规范不算规则 |
| C. 立刻删掉 `software/` 相关文档表述 | 属 D4 的文档订正，应单独评审；且 `[DESIGN-LAY-005]` 已有 §1.4b 部分修订，整体重写需要编辑判断 |
| D. 给伴侣应用也并入 G1 | 发布节奏不同，强行同轨会让任何一方 bump 都被另一方拖着走 |

## 5. 落地步骤（提案，按顺序）

1. 建 `PRODUCT-SCOPE.json`，按 D1 四栏填 A/B/C/D 四档（纯登记，不动代码）。
2. 新增 `scripts/ci/check-scope-registry.js`（S1 观察者）：校验每一档 `path` 存在、
   `versionSource` 可读、命名三列无 camelCase 新变体。
3. 按 D4 修文档：`[DESIGN-LAY-005]` §一 表、`[DESIGN-ARCH-068]` 文首指针、`software/` 表述。
4. 按 D5 期 A 统计新增硬编码（只统计不阻断），把 `getLegacyDataHome()` 登记为唯一合法读入口。
5. `AGENTS.md` 项目概览补一句「四档 + 命名三列」，避免每次都要翻本文。

## 6. 验证与测试（实施后应满足）

- 四档目录与 `versionSource` 全部可读；删掉任一档目录，登记守卫报红（不是静默通过）。
- 命名负例：`khyQuant`、`khy-Quant`、`KHYQUANT` 在登记守卫里判违规；`khyquant` /
  `khy-quant` / `khy_quant` 三列各自合法且只在指定列出现。
- `~/.khyquant` 兼容：在临时 data home 建既有数据 → 解析器 established-wins 原地不动；
  `KHYOS_HOME` / `KHY_DATA_HOME` 覆盖生效；`khy storage migrate --dry-run` 只打印不改盘；
  `--rollback` 后指针与数据回到原状。
- 文档：`docs:verify` 通过（三篇 ADR 与索引都要有 `.html` 孪生）。

## 7. 风险与非目标

风险：
- **改名风险**：`khy-quant` 是 `modules.json` 的 id 与入口文件名，跨包契约；本文只冻结「不新增写法」，
  不发起改名。
- **软著一致性**：`COPYRIGHT.json` 的名称口径与本档位表相关（khyquant 不在本件登记客体内），
  改名前须先过 `npm run check:copyright`。
- **文档订正范围**：D4 会触碰多篇文档，属编辑决策，必须单独提交、单独评审。

非目标：本文不删任何目录、不移动 `kernel/` 或 `software/` 下任何文件、不改 `~/.khyquant`
目录结构、不改任何代码、不做自动迁移、不改任何版本号。

## 8. 待裁项

1. **内核版本**：`v0.1.0 "Genesis"` 只写在 README，是否参与平台版本（随 G1）还是独立发版？
2. **伴侣应用发版节奏**：桌面端 0.1.1 / 移动端 1.1.17+2 当前无 CI、无轨道，是否纳入发布链？
3. **文档真源收敛**：`[DESIGN-LAY-005]` §一 表是重写还是改指针？`[DESIGN-ARCH-068]` 是否降级为历史记录？
4. **`~/.khyquant` 兼容期长度**：期 A 冻结多久、期 C 是否永久保留只读回退（默认：永久，不设截止日）。
5. **khyquant 著作权表述**：在材料与文档里如何写「独立项目 + 随平台分发载体」的边界（默认沿 `AGENTS.md` 现表述）。
