# [DESIGN-SEMVER-001] 语义化版本规范

<!-- RULES-REGISTRY: PROCESS-002 -->

> **用途**：定义 khy-os 项目的语义化版本（SemVer）标准，并持有**版本号一致性**的真源清单。
> 版本号何时变更、推送到哪里、什么自动触发，见 `[DESIGN-SEMVER-002]`（`PROCESS-005`）。

---

## 1. 版本格式

```
MAJOR.MINOR.PATCH[-PRERELEASE][+BUILDMETA]
```

| 部分 | 说明 | 示例 |
|------|------|------|
| MAJOR | 不兼容变更 | `2.0.0` |
| MINOR | 向下兼容新功能 | `1.2.0` |
| PATCH | 向下兼容修复 | `1.2.3` |
| PRERELEASE | 预发布标识 | `1.3.0-beta.1` |
| BUILDMETA | 构建元数据 | `1.2.3+build.20260910` |

---

## 2. 版本递增规则

### 2.1 MAJOR

| 触发条件 | 示例 |
|---------|------|
| API 破坏性变更 | `1.x` → `2.0.0` |
| 删除已废弃功能 | `1.5.0` → `2.0.0` |
| 最低依赖版本提升 | Node 18 → Node 20 |

### 2.2 MINOR

| 触发条件 | 示例 |
|---------|------|
| 新增 API 端点 | `1.2.0` → `1.3.0` |
| 新增 CLI 命令 | `1.2.0` → `1.3.0` |
| 新增规范（不影响现有代码） | — |

### 2.3 PATCH

| 触发条件 | 示例 |
|---------|------|
| Bug 修复 | `1.2.0` → `1.2.1` |
| 安全修复 | `1.2.0` → `1.2.1` |
| 文档修正 | `1.2.0` → `1.2.1` |
| 性能优化（无 API 变更） | `1.2.0` → `1.2.1` |

---

## 3. 预发布版本

| 标识 | 用途 | 示例 |
|------|------|------|
| `alpha` | 内部测试 | `2.0.0-alpha.1` |
| `beta` | 公开测试 | `2.0.0-beta.2` |
| `rc` | 候选发布 | `2.0.0-rc.1` |

**规则**：
- `alpha` < `beta` < `rc` < 正式版
- 同一预发布系列递增：`beta.1` → `beta.2`
- 预发布版本优先级低于正式版：`1.0.0-beta.1` < `1.0.0`

---

## 4. 废弃周期

### 4.1 废弃流程

```
公告废弃 → 保留至少 1 个 MINOR 版本 → 移除
```

| 步骤 | 动作 | 时间 |
|------|------|------|
| 1. 废弃公告 | 代码加 `@deprecated`，文档标注 | 当前版本 |
| 2. 警告期 | 运行时输出 deprecation warning | ≥ 1 个 MINOR 版本 |
| 3. 移除 | 删除废弃代码 | 下一个 MAJOR 版本 |

### 4.2 示例

```javascript
// v1.3.0: 废弃
/** @deprecated Use validateStrategyV2() instead. Will be removed in v2.0. */
function validateStrategy(config) { }

// v1.4.0, v1.5.0: 警告
if (validateStrategy.deprecated) {
  console.warn('[DEPRECATED] validateStrategy() will be removed in v2.0. Use validateStrategyV2()');
}

// v2.0.0: 移除
// validateStrategy() 完全删除
```

---

## 5. 三条版本轨道

khy-os 有**三条独立版本轨道**，组内必须完全一致，组间**刻意不同**：

| 轨道 | 包含 | 版本号示例 |
|------|------|----------|
| G1 主包 | khy-os pip/npm 包、backend、模块化打包清单 | `1.2.x` |
| G2 ai-backend 生态 | ai-backend、`@khy/shared`、`@khy/plugin-sdk` | `1.6.x` |
| G3 浏览器 UI | `@khy/ui-shared` 及其两个前端的依赖声明 | `0.1.x` |

**规则**：
- 三轨道独立递增，互不影响（**禁止对齐**三条轨道的版本号）；
- G3 是**依赖声明对齐**而非版本号对齐：两个前端应用各自保留独立发布版本，
  但它们的 `@khy/ui-shared` 依赖必须精确等于 ui-shared 包版本；
- `check-version-sync.js` 在 CI 中强制校验，代码即真源——文档表述与守卫不一致时以守卫为准。

---

## 6. 版本同步

### 6.1 真源清单

全部 **10 个真源声明**（G1 4 + G2 3 + G3 3）：

**G1 主包（4 源，组内必须完全一致）**：
1. `pyproject.toml` → `[project] version`
2. `works/ship/npm/package.json` → `version`（npm 渠道清单）
3. `runtime/node/backend/package.json` → `version`
4. `works/ship/modules/modules.json` → `version`（模块化打包清单，各模块构建时继承此版本）

**G2 ai-backend 生态（3 源，组内必须一致）**：
1. `runtime/node/ai-backend/package.json` → `version`
2. `runtime/substrate/platform/packages/shared/package.json` → `version`（`@khy/shared`）
3. `runtime/substrate/platform/packages/plugin-sdk/package.json` → `version`（`@khy/plugin-sdk`）

**G3 浏览器 UI（3 源，依赖声明必须精确对齐）**：
1. `runtime/substrate/platform/packages/ui-shared/package.json` → `version`
2. `delivery/web/ai-frontend/package.json` → 其 `@khy/ui-shared` 依赖声明
3. `delivery/channel/khyquant/frontend/package.json` → 其 `@khy/ui-shared` 依赖声明

G2 与 G1 的版本**刻意不同**：ai-backend 与 `@khy/shared` 作为捆绑单元随 pip wheel
一起发布、共同开发，因此共享一条独立的版本轨道，脚本将其作为单独分组校验。

不要编辑 `runtime/substrate/platform/khy_platform/__init__.py`：它的 `__version__`
从 `pyproject.toml` / 已安装元数据中动态解析。在那里硬编码一个字面量
`__version__ = "1.2.3"` 会让 `check-version-sync.js` 故意失败。

### 6.2 发布脚本

<!-- IMPL-STATUS: todo -->
<!-- IMPL-DRIFT-AUDIT: 2026-10-18 · DOCS-005 范围补标，依据见下 -->
> **标记依据**：5 条路径可解析，但文中未自述已实现；保守标 todo 待人工复核。

```bash
# 同步主轨道
node scripts/release/publish-dual.sh --version 1.2.0

# 自动更新 G1 前三源
# 最后由 check-version-sync.js 验证
```

`works/ship/modules/modules.json` 由构建流程/人工维护，
最终由 `scripts/ci/check-version-sync.js` 统一校验。何时 bump、推到哪里、
什么自动触发见 `[DESIGN-SEMVER-002]`（`PROCESS-005`）。

---

## 7. API 版本与包版本的关系

| 类型 | 版本 | 示例 | 关系 |
|------|------|------|------|
| 包版本 | SemVer | `1.2.0` | 发布节奏 |
| API 版本 | URL 路径 | `/api/v1` | 独立于包版本 |
| 协议版本 | 内部 | ACP-001 v1 | 独立演进 |

**规则**：包版本 MINOR 递增不必然导致 API 版本递增；API 版本只在破坏性变更时递增。

---

## 8. 版本历史

| 版本 | 日期 | 变更 |
|------|------|------|
| 1.0.0 | 2026-09-10 | 初始版本，定义语义化版本规范 |

---

*本规范由 khy-os 平台团队维护*
