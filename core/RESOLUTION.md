# core 解析契约（可复制 / 可同级共用）

`core/` 支持两种组合布局，产品面（web/apk/terminal/desktop）应通过统一解析逻辑定位 core，而不是硬编码相对路径。

## 布局 A：同级共用（推荐）

```
<project-root>/
  core/
  web/
  terminal/
  ...
```

产品面从自身目录向上一级找到 `core/`（`../core/...`）。

## 布局 B：复制嵌入

```
<project-root>/
  web/
    core/          # 复制进来的 core
    ...
```

产品面在自身目录内找到 `core/`（`./core/...`）。

## 解析优先级

1. 环境变量 `KHY_CORE_ROOT`（绝对路径）—— 最高优先级，便于覆盖。
2. 同级 `../core`（布局 A）。
3. 内嵌 `./core`（布局 B）。

解析结果缓存到进程环境，避免重复探测。产品面脚本与运行时统一调用 `core/resolve.js`（或等价逻辑）获取 core 根路径，再拼接子路径。

## 约束

- core 内部路径一律相对于 core 根，不假设仓库根。
- 产品面不得反向硬编码 `core/` 的绝对位置。
- 复制嵌入时，core 的版本以复制时刻为准；升级 core 需重新复制或切换到同级共用布局。
"
## 布局验证

- 同级布局：resolveCoreRoot(web/) → .../core ✅
- 嵌套布局：将 core/ 复制到独立目录后 resolveCoreRoot(...) → 该目录/core ✅
