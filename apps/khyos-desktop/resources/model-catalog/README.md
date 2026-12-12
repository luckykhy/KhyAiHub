# model-catalog — 随包分发的模型清单

`commandcode.json` = Command Code 的模型目录快照（131 个，含 id/名称/分组/上下文/价格/最低套餐/本账号可用）。

- **来源**：`<portable>/2-tools/agent/claude-code/config/models/commandcode/registry.json`
  （由那边的 `refresh.ps1` 联网拉 `/provider/v1/models?view=client` 后由 `gen.js` 生成）
- **不含任何密钥，也不含端点**：`baseUrl` / `upstream` 刻意删掉（仓库门禁 `no-hardcoded-endpoint`
  禁止仓内出现 host:port），端点与 API Key 只在外部 `provider.json`（绝不进仓库，仓库红线 R2）。
- **用途**：KhyOS Desktop「设置 → Claude Code 模型」页的模型列表。
  运行时若设置了 `KHY_CC_MODELS_DIR`，该目录的 `registry.json` 优先于本文件。

## 刷新

```powershell
# 1. 在 claude-code 侧拉最新目录
powershell -ExecutionPolicy Bypass -File "<portable>\2-tools\agent\claude-code\config\models\commandcode\refresh.ps1"
# 2. 覆盖本文件（顺手删掉端点字段，否则 no-hardcoded-endpoint 门禁会红）
node -e "const fs=require('fs');const s='<portable>/2-tools/agent/claude-code/config/models/commandcode/registry.json';const d=JSON.parse(fs.readFileSync(s,'utf8'));delete d.baseUrl;delete d.upstream;fs.writeFileSync('apps/khyos-desktop/resources/model-catalog/commandcode.json',JSON.stringify(d,null,2))"
```
