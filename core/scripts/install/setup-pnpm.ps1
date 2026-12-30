<#
.SYNOPSIS
  khyaihub 的 pnpm 环境装配 —— 把「本机有没有 pnpm」从巧合变成受仓库治理的事实。

.DESCRIPTION
  背景（2026-11-25 实测）：
    根 package.json 钉了 packageManager = pnpm@10.18.0，仓库文档与 CI 一律写
    `corepack pnpm install`（deploy-staging.yml:66-73 明确说 corepack 会按
    packageManager 自己下载并切换版本）。但本机**没有 corepack**：node runtime
    下只有 node.exe / npm / npx，corepack 的 dist 不存在。于是「仓库约定的安装
    入口」在开发机上是断的，只能靠 opencode 的 xdg 目录里那份 pnpm 碰巧可用。

  本脚本做四件事，全部幂等：
    1. 确认 node runtime 在位；
    2. 在**khyaihub 专属 prefix**（D:\Portable\2-tools\agent\khy-pnpm）装 corepack，
       不碰共享的 npm-global —— 那里已有 opencode 的 pnpm，覆写会动到别人的工具；
    3. 把 pnpm 的 store-dir **显式钉住**。这一项原先是推出来的：pnpm 10 在 Windows
      上也认 XDG_DATA_HOME，而本机四个 XDG 变量都指向 opencode 的 xdg 目录，
      也就是 khyaihub 的 store 一直寄居在 opencode 家里。为什么不搬：
      node_modules/.pnpm 里 99% 的文件是与该 store 的硬链接（fsutil hardlink list
      实测），搬 store 等于让整个 node_modules 变孤儿、要重下 600+ MB 并另建一份
      store，与缩小体积直接矛盾。所以位置不变，但把巧合变成显式决策；
    4. 校验 corepack 解析出的 pnpm 版本与根 packageManager 一致，并用
      --frozen-lockfile --lockfile-only --ignore-scripts 做一次**不落盘**的连通性验证
      （1.1s，锁文件一个字节都不会动；本机空闲物理内存只有约 1.47 GB，禁止全量 install）。

.NOTES
  - 本机没有 pwsh，只有 PowerShell 5.1：写 .ps1 用 powershell 而非 pwsh。
  - 文件必须是 UTF-8 **带 BOM** + CRLF。中文 Windows 上 PS 5.1 对无 BOM 的 .ps1
    按 GBK 读，会把中文搅乱并合并代码行，报错还指向数十行外。
  - 全部操作为幂等装配，不删不改仓库内任何文件，不 commit、不 push（R1）。
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# ── 路径（全部绝对，不依赖调用方 cwd）─────────────────────────────────────────
# 本脚本住在 core/scripts/install/ 下，退两级才是仓库根。
# 注意：只退一级会落到 core/scripts/（本机 Split-Path -Parent 少算一级的坑踩过）。
$RepoRoot  = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$ToolRoot  = if ($env:KHY_TOOL_ROOT) { $env:KHY_TOOL_ROOT } else { Join-Path (Split-Path -Parent (Split-Path -Parent $RepoRoot)) '2-tools\agent' }
$NodeRt    = if ($env:KHY_NODE_RUNTIME) { $env:KHY_NODE_RUNTIME } else { Join-Path $ToolRoot 'nodejs-runtime' }
$NodeExe   = Join-Path $NodeRt 'node.exe'
$NpmCmd    = Join-Path $NodeRt 'npm.cmd'
# khyaihub 专属 prefix：与 nodejs-runtime 平级，便携树内，不占用 opencode 的 npm-global
$PfxDir    = if ($env:KHY_PNPM_PREFIX) { $env:KHY_PNPM_PREFIX } else { Join-Path $ToolRoot 'khy-pnpm' }
$CoreHome  = if ($env:KHY_COREPACK_HOME) { $env:KHY_COREPACK_HOME } else { Join-Path $ToolRoot 'corepack' }
# store 位置：与现有 node_modules 的硬链接源一致，**不要改**
$StoreDir  = if ($env:KHY_PNPM_STORE) { $env:KHY_PNPM_STORE } else { Join-Path $ToolRoot 'opencode\xdg\pnpm\store\v10' }

function Ok($m)   { Write-Host "  [ok] $m" -ForegroundColor Green }
function Step($m) { Write-Host "`n== $m" -ForegroundColor Cyan }
function Warn($m) { Write-Host "  [!]  $m" -ForegroundColor Yellow }

if (-not (Test-Path -LiteralPath $NodeExe)) {
  throw "找不到 node runtime：$NodeExe。先修 node 环境，再跑本脚本。"
}

# ── 1. node ──────────────────────────────────────────────────────────────────
Step 'node runtime'
$nodeVer = & $NodeExe --version
Ok "node $nodeVer  ($NodeRt)"

# ── 2. corepack 装进 khyaihub 专属 prefix ────────────────────────────────────
Step 'corepack（khyaihub 专属 prefix）'
if (-not (Test-Path -LiteralPath $PfxDir)) {
  New-Item -ItemType Directory -Force -Path $PfxDir | Out-Null
}
$corepackCmd = Join-Path $PfxDir 'corepack.cmd'
if (-not (Test-Path -LiteralPath $corepackCmd)) {
  Write-Host '  未装，正在安装 corepack ...'
  & $NpmCmd i -g corepack --prefix $PfxDir
  if ($LASTEXITCODE -ne 0) { throw "corepack 安装失败（exit $LASTEXITCODE）。检查 registry 可达性。" }
} else {
  Ok 'corepack 已装'
}
$env:COREPACK_HOME = $CoreHome
$cpVer = & $corepackCmd --version
Ok "corepack $cpVer  prefix=$PfxDir  COREPACK_HOME=$CoreHome"

# ── 3. store-dir 显式钉住（幂等）─────────────────────────────────────────────
Step 'pnpm store-dir 钉住'
if (-not (Test-Path -LiteralPath $StoreDir)) {
  Warn "store 目录不存在：$StoreDir —— node_modules 的硬链接源会失效，先别动 install。"
} else {
  Ok "store 在位：$StoreDir"
}
$userNpmrc = Join-Path $env:USERPROFILE '.npmrc'
$needle = 'store-dir='
$hasStore = $false
if (Test-Path -LiteralPath $userNpmrc) {
  # 逐行读，避免把整个文件按单一编码重写（本机 .npmrc 含中文注释）
  $hasStore = (Select-String -LiteralPath $userNpmrc -Pattern ([regex]::Escape($needle)) -Quiet)
}
if ($hasStore) {
  Ok 'store-dir 已在用户 .npmrc 中'
} else {
  # 字节级追加：不动原有内容与编码
  $note = @"

# khyaihub pnpm store（由 core/scripts/install/setup-pnpm.ps1 钉住）。
# 原先这一项是推出来的：pnpm 10 在 Windows 上也认 XDG_DATA_HOME，而本机四个 XDG
# 变量都指向 opencode 的 xdg 目录 —— khyaihub 的 store 一直寄居在 opencode 家里。
# 不搬的理由：node_modules/.pnpm 里 99% 的文件是与该 store 的硬链接，搬 store 等于
# 让整个 node_modules 变孤儿、要重下 600+ MB 并另建一份 store，与缩小体积直接矛盾。
$needle$StoreDir
"@
  $orig = [System.IO.File]::ReadAllBytes($userNpmrc)
  $add  = [System.Text.Encoding]::UTF8.GetBytes($note.Replace("`n", "`r`n"))
  $ms = New-Object System.IO.MemoryStream
  $ms.Write($orig, 0, $orig.Length); $ms.Write($add, 0, $add.Length)
  [System.IO.File]::WriteAllBytes($userNpmrc, $ms.ToArray())
  Ok "已在 $userNpmrc 钉住 store-dir"
}

# ── 4. 版本一致性 + 连通性验证 ───────────────────────────────────────────────
Step '版本一致性与连通性'
# 必须 -Encoding UTF8：PS 5.1 的 Get-Content 默认按 GBK 读，本仓 package.json 含中文注释，
# 读花之后 ConvertFrom-Json 直接抛 ArgumentException（报错还指向 ConvertFrom-Json 而非编码）。
$pkgJson = Get-Content -LiteralPath (Join-Path $RepoRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$want = $pkgJson.packageManager
if (-not $want) { throw '根 package.json 没有 packageManager 字段，无法钉版本。' }
$wantVer = ($want -split '@')[1]

$pnpmCmd = Join-Path $PfxDir 'pnpm.cmd'
$gotVer = (& $pnpmCmd --version 2>&1 | Select-Object -Last 1).ToString().Trim()
if ($gotVer -ne $wantVer) {
  throw "pnpm 版本不符：packageManager 要 $wantVer，实际 $gotVer。corepack 会按 packageManager 解析，检查根 package.json。"
}
Ok "pnpm $gotVer  与 packageManager 一致"

$storePath = (& $pnpmCmd store path 2>&1 | Select-Object -Last 1).ToString().Trim()
if ($storePath -ne $StoreDir) {
  Warn "pnpm 实际 store 是 $storePath，与脚本预期的 $StoreDir 不一致。"
} else {
  Ok "store path 符合预期"
}

# --lockfile-only：只解析不落盘。本机内存吃紧，禁止全量 install。
Push-Location $RepoRoot
try {
  & $pnpmCmd install --frozen-lockfile --lockfile-only --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw "连通性验证失败（exit $LASTEXITCODE）。锁文件与 package.json 可能不同步。" }
} finally {
  Pop-Location
}
Ok '连通性验证通过（--lockfile-only，锁文件未改动）'

Step '完成'
Write-Host @"

  khyaihub 的 pnpm 环境已纳入管理：
    corepack   $PfxDir\corepack.cmd   (v$cpVer)
    pnpm       $pnpmCmd   (v$gotVer，由 packageManager 钉死)
    store      $StoreDir
    COREPACK_HOME  $CoreHome   ← 这个环境变量需要在你自己的 shell 里导出

  用法与 CI 完全一致：  corepack pnpm install --frozen-lockfile --filter khy-os-backend...

"@ -ForegroundColor Green
