# projectHygiene

D2 业务上下文里的一个功能单元（`core/runtime/node/backend/src/services/domain/project/projectHygiene`）。

## 谁要
维护者与调用本单元的运行时模块；单元内各文件的具体用途以文件头注释为准。

## 为什么在这
按仓库层级规范落在 D2 域根之下；本单元的生命周期记录见同目录 `khy.module.json`。

## 怎么验
每个源文件都有同名同目录的共置测试（node:test）。跑法：

```bash
cd core/runtime/node/backend && node --require ./tests/nodeTestEnvPin.cjs --test src/services/domain/project/projectHygiene/duplicateModule.test.js \
  src/services/domain/project/projectHygiene/index.test.js \
  src/services/domain/project/projectHygiene/symbols.test.js
```

## 源文件

- `duplicateModule.js`
- `index.js`
- `symbols.js`

fan-in（直接 require 本单元的外部非测试文件）：1 个。
