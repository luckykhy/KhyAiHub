# KhyAiHub 双端合并指南（Web PWA × Flutter Android 客户端）

本指南用于把 KhyAiHub 的 Web 端与 Android 客户端合并在同一个仓库里维护，避免再次出现「两个项目互相嵌套/重复页面/重复路由」的问题。

## 1. 结论：一个仓库，两个工程，单向同步

本仓库只允许存在两个工程入口：

| 位置 | 工程 | 职责 |
| --- | --- | --- |
| 仓库根目录 | Web 端（React/Vite PWA） | 页面、路由、信任环、文件、聊天、控制台、设备、设置、能力、插件市场、模型配置、项目等全部界面与业务逻辑 |
| `apk/khy-os-client-app/` | Android 客户端（Flutter + Kotlin/Java） | Android 原生能力、宿主桥、无障碍、屏幕捕获、Shell、应用管理、通知镜像、悬浮窗/桌宠等 |
| `apk/khy-os-client-app/assets/trust_ring/` | Web 端构建产物 | 只由 `npm run build:embed` 生成后复制过来，**不是第三份源码** |
| `docs/khy-client-integration/` | 宿主桥协议与示例 | Kotlin / Dart 桥接示例与嵌入说明，双方共同维护 |
| `supabase/` | 平台后端 | 数据表与云函数，跟随 Web 端 |

**禁止**：
- 在仓库根再嵌套一份 `trust-ring-pwa/`；
- 把 `apk/khy-os-client-app/` 的 Flutter 源码复制进 `src/`，或把 `src/` 复制进 `lib/`；
- 用 `apk/khy-os-client-app/` 覆盖根的 `package.json`、`index.html`、`src/`；
- 同一功能在 Web 与 APK 两端各写一套实现并同时修改（只会造成漂移与重复）。

## 2. 正确同步流程（全部单向）

### 2.1 同步上游 KhyAiHub 的 Web 源码

源：`https://github.com/luckykhy/KhyAiHub` 的 `main` 分支 `trust-ring-pwa/` 与 `docs/khy-client-integration/`。

1. 稀疏检出或拉取源仓库，不要把仓库中的 `core/`、`desktop/`、`web/` 等其它目录带进当前仓库。
2. 将 `trust-ring-pwa/` 的**内容**平铺同步到当前仓库根，排除：
   - `.git/`、`node_modules/`、`dist/`、`.env.local`、签名证书（`capsule/signing/*.p12`、`*.jks`、`*.keystore`）；
   - 平台必需文件（`AGENTS.md`、`capsule/manifest.json`、平台迁移文件等）不得被覆盖或删除。
3. 不要创建 `trust-ring-pwa/` 子目录；根目录就是 Web 工程。
4. 同步 `docs/khy-client-integration/` 到根 `docs/khy-client-integration/`。
5. 完成后运行：`npm run typecheck`、`npm run build`、`npm run build:embed`。

### 2.2 同步 APK 源码

源：`apk/khy-os-client-app/`。

1. 只同步到当前仓库的 `apk/khy-os-client-app/`，**禁止平铺到根**。
2. 排除：`.dart_tool/`、`build/`、`.gradle/`、`node_modules/`、`*.apk`、测试证书夹具（如 `*.p12`）与本地签名文件。
3. 不要修改 Flutter 的 `pubspec.yaml` 里的资源声明以外的东西来「顺手」引入 Web 源码；Web 端只通过 `assets/trust_ring/` 进入客户端。
4. 保存的 APK 源码用于客户端构建与桥接参考，不参与根目录的 Vite 构建。

### 2.3 把 Web 更新放进 APK 内嵌资源

1. 在 Web 根执行 `npm run build:embed`，产物在 `dist/khy-embed/`。
2. 用 `dist/khy-embed/` 的内容整体替换 `apk/khy-os-client-app/assets/trust_ring/`（保留 `index.html` 与 `assets/` 结构）。
3. `pubspec.yaml` 只声明一次 `assets/trust_ring/`（已有），不要同时新增 `assets/khyaihub/` 或 `assets/trust-ring/` 造成重复。
4. 只提交 `apk/khy-os-client-app/assets/trust_ring/` 的同步结果；根的 `dist/` 与 `node_modules/` 不入库。

## 3. 重复/套娃自查清单

每次同步或合并后执行：

```bash
# 1) 应只找到两个工程入口：根 package.json 与 apk/khy-os-client-app/pubspec.yaml
find . -path ./node_modules -prune -o -path ./.git -prune -o \
  \( -name package.json -o -name pubspec.yaml \) -print

# 2) 不应出现嵌套副本目录
find . -path ./node_modules -prune -o -path ./.git -prune -o \
  \( -name 'trust-ring-pwa' -o -name 'khy-os-client-app' \) -print

# 3) 路由只注册一次
rg -n "path=\"/" src/app/App.tsx

# 4) 禁止入库的产物/密钥
git status --short | rg -i 'node_modules|/dist/|\.env|\.p12|\.jks|\.keystore|\.dart_tool|/build/' || echo "OK"
```

人工核对：
- `src/app/pages/` 中每个页面只保留一份，不出现 `src/trust-ring-pwa/` 或 `apk/.../lib` 的镜像页面；
- 底部六页签只在 `src/app/layout/AppShell.tsx` 出现一次；
- 信任环只有 Web 端 `src/app/trust-ring/` 与 `src/app/pages/TrustRingPage.tsx` 一套实现，Android 只通过 `TrustRingChannel`/`khyClientBridge` 提供原生能力；
- 同一功能的文案、状态、接口只在归属端维护。

## 4. 常见错误与修复

| 错误做法 | 后果 | 正确修复 |
| --- | --- | --- |
| 把整个 KhyAiHub 仓库拷到当前仓库根 | 多出 `core/`、`web/`、`desktop/` 等无关工程，构建扫描混乱 | 只保留 `trust-ring-pwa/` 内容平铺在根，以及 `apk/khy-os-client-app/` 与 `docs/khy-client-integration/` |
| 把 `apk/khy-os-client-app` 直接覆盖根项目 | 根的 `package.json`、Vite 配置、路由全部丢失，平台无法构建 | 恢复根 Web 工程；APK 仅保存在 `apk/khy-os-client-app/` |
| 在根又建 `trust-ring-pwa/` 子目录 | 出现两套 Web 源码，修改一份另一份不生效 | 删除子目录，根即 Web 工程；上游同步到根 |
| Web 与 APK 各做一个信任环页面/同步引擎 | 页面重复、状态不一致、难以排查 | Web 端统一维护；Android 仅做宿主与桥接 |
| 同步时把 `apps/...` 的 dist/assets 当源码提交 | 构建产物膨胀与旧产物覆盖新代码 | 只用 `build:embed` 生成并同步 `assets/trust_ring/`，根 `dist/` 不入库 |
| 覆盖平台必需文件（`AGENTS.md`、`capsule/manifest.json`、平台迁移） | 平台打包/后端/权限声明丢失 | 同步前列保护清单，同步后核对 `git status` |

## 5. 职责与桥接边界

- **Web 端负责**：所有可见界面与交互（聊天、文件、控制台、设备、设置、能力、插件市场、模型与 API 配置、项目工作台、信任环、流转记录等），本地存储与平台后端调用。
- **Android 客户端负责**：系统能力（已安装应用读取/启动、无障碍、屏幕捕获、Shell、文件系统、通知镜像、悬浮窗/桌宠、宿主桥），通过宿主协议向上暴露。
- **桥接**统一记录在 `docs/khy-client-integration/README.md` 的桥接能力表（`getInstalledApps`、`launchApp`、`getDeviceInfo`、`getHostConfig`、`httpRequest`、`openNativeScreen`、`openExternalUrl` 等）。
- **新增桥接能力时**：先更新 `docs/khy-client-integration/`（Kotlin/Dart/Web 三端约定）→ Android 实现 → Web 端 `khyClientBridge`/桥接层接入 → 两端各做一次能力检测与降级提示（不能伪装成功）。

## 6. 合并验收清单

- [ ] 只存在根 Web 工程与 `apk/khy-os-client-app/` 两个工程入口；
- [ ] 没有嵌套的 `trust-ring-pwa/`、重复的 `package.json`/`pubspec.yaml`；
- [ ] `npm run typecheck` 通过；
- [ ] `npm run build` 通过；
- [ ] `npm run build:embed` 通过，`dist/khy-embed/index.html` 存在；
- [ ] `apk/khy-os-client-app/assets/trust_ring/` 与最新 `dist/khy-embed/` 一致；
- [ ] 没有 `node_modules/`、`dist/`、`.env.local`、签名私钥、`.dart_tool/` 入库；
- [ ] 无重复页面/路由；`docs/khy-client-integration/` 与实际桥接代码一致；
- [ ] `npm run merge:check` 通过（无套娃、内嵌资源已对齐）。

## 7. 自动合并与去重工具

仓库内置 `scripts/merge-khy.mjs`，用来自动消除套娃与重复，不再依赖手工记忆：

```bash
npm run merge:check   # 只检查；发现可自动合并项或需人工确认项时退出码 1
npm run merge:apply   # 安全执行自动合并（要求 git 工作树干净，备份到 .merge-backup/<时间戳>/）
node scripts/merge-khy.mjs --json          # 机器可读结果
node scripts/merge-khy.mjs --apply --force # 跳过工作树干净检查（慎用）
npm run build:embed && npm run merge:apply # 构建后自动同步内嵌资源
```

自动处理范围：
1. **嵌套 Web 工程副本**（`trust-ring-pwa/`、`src/trust-ring-pwa/` 等）：缺文件补齐到根，重复文件按哈希去重，内容冲突保留根版本并把副本存入备份；随后移除嵌套目录。
2. **嵌套 APK 工程副本**（根下的 `khy-os-client-app/` 等）：合并到 `apk/khy-os-client-app/`，同样保留主版本、备份冲突。
3. **重复内嵌资源**：`assets/khyaihub/` 若与 `assets/trust_ring/` 内容相同则移除前者；不同则列为需人工确认。
4. **内嵌资源同步**：`dist/khy-embed/` 与 `apk/khy-os-client-app/assets/trust_ring/` 不一致时自动按最新构建覆盖同步（旧版备份）。
5. **重复路由 / 底部导航 / 同名同内容页面**：保留根版本、去除重复；同名但内容不同只报告，不自动删除。
6. **功能归属审计**：`--apply` 会生成 `docs/MERGE-AUDIT.md`，列出 Web 与 APK 各自负责的功能及未登记页面。

任何自动删除/覆盖都会先备份到 `.merge-backup/`（已通过目录内 `.gitignore` 排除，不会进版本库），可用备份手工回滚。

**已接入构建流程（自动执行）**：

- `npm run build` / `npm run build:client|admin|pwa`：在安装依赖与构建前自动运行 `node scripts/merge-khy.mjs --apply --force --lax`，自动合并套娃与重复项；遇到需要人工确认的冲突会告警但不阻断构建（详见 `.merge-backup/`）。
- `npm run build:embed`：构建完成后自动运行同一合并步骤，把 `dist/khy-embed/` 同步到 `apk/khy-os-client-app/assets/trust_ring/` 并刷新 `docs/MERGE-AUDIT.md`，不需要再手工复制。
- 需要严格失败（便于 CI 卡口）时仍可单独运行 `npm run merge:check`（有套娃/重复项时退出码 1）。
