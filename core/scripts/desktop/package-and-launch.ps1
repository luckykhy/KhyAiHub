# 桌面端「重打包 + 启动」一键脚本（Windows）
#
# 用途：把 desktop 重新构建、打包，并在带 KHY_OS_DIR 的环境下启动打包版。
#
# 两个环境变量是有原因的，不是玄学：
#   · DESKTOP_UPDATE_URL —— package.json 的 build.publish.url 里写的是 ${env.DESKTOP_UPDATE_URL}，
#     不给值 electron-builder 会在配置展开阶段直接失败。
#   · KHY_OS_DIR —— host 进程靠它找后端（core/runtime/node/backend）；打包版没有仓库上下文，
#     不指回仓库根目录就会出现「会话列表加载失败」。
#
# 用法（仓库根目录）：
#   powershell -ExecutionPolicy Bypass -File core/scripts/desktop/package-and-launch.ps1

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$appDir = Join-Path $repo 'desktop'

# T4 暂存根：迁移后可能在仓外（2026-11-26 体积治理 · 杠杆 2）。
# 真源是仓内标记文件 works/data/khy/tier-roots.json（与 dataHome.js 同一份）；
# 标记缺失时回落到仓内默认 —— 与迁移前逐字节一致。
$tierMarker = Join-Path $repo 'works\data\khy\tier-roots.json'
$transientRoot = Join-Path $repo 'works\data\khy\T4-transient'
if (Test-Path $tierMarker) {
  try {
    $tier = Get-Content -Raw -Encoding UTF8 $tierMarker | ConvertFrom-Json
    if ($tier.transientHome) { $transientRoot = $tier.transientHome }
  } catch { throw "tier-roots.json 解析失败：$tierMarker" }
}
$cacheDir = Join-Path $transientRoot 'tmp\electron-cache'

# 工具一律从 PATH / 环境变量推导，不写死本机路径（守卫 no-hardcoded-abs-path）。
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
$npm = (Get-Command npm -ErrorAction SilentlyContinue).Source
if (-not $node -or -not $npm) { throw 'node / npm must be in PATH' }

# pnpm：electron-builder 用它收集 workspace 依赖；不在 PATH 时可用 KHY_PNPM_DIR 指定。
$pnpmCmd = Get-Command pnpm -ErrorAction SilentlyContinue
if ($pnpmCmd) {
  $env:PATH = (Split-Path $pnpmCmd.Source -Parent) + ';' + $env:PATH
} elseif ($env:KHY_PNPM_DIR) {
  $env:PATH = $env:KHY_PNPM_DIR + ';' + $env:PATH
}

# 打包要 electron 运行时；默认走国内镜像（否则会卡在 GitHub 下载）。
$env:ELECTRON_MIRROR = 'https://registry.npmmirror.com/-/binary/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://registry.npmmirror.com/-/binary/electron-builder-binaries/'
$env:ELECTRON_CACHE = $cacheDir
# package.json 的 build.publish.url 写的是 ${env.DESKTOP_UPDATE_URL}，不给值配置展开就失败。
$env:DESKTOP_UPDATE_URL = 'https://updates.khy-os.invalid/releases'
New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null

Write-Output '=== 1/3 构建（electron-vite + host + scheduler） ==='
Push-Location $appDir
& $npm run build
if ($LASTEXITCODE -ne 0) { Pop-Location; throw 'build failed' }
Pop-Location

Write-Output '=== 2/3 打包（electron-builder） ==='
$cli = Join-Path $appDir 'node_modules\electron-builder\cli.js'
$log = Join-Path $transientRoot 'tmp\eb-final.log'
$errLog = Join-Path $transientRoot 'tmp\eb-final.err.log'
$args = @($cli, '--publish', 'never', "-c.electronDownload.cache=$cacheDir")
$proc = Start-Process -FilePath $node -ArgumentList $args -WorkingDirectory $appDir -RedirectStandardOutput $log -RedirectStandardError $errLog -PassThru -NoNewWindow
$proc.WaitForExit()
Get-Content $log -ErrorAction SilentlyContinue | Select-Object -Last 6
if ($proc.ExitCode -ne 0) {
  Get-Content $errLog -ErrorAction SilentlyContinue | Select-Object -Last 10
  throw "electron-builder failed (exit $($proc.ExitCode))"
}

Write-Output '=== 3/3 启动打包版 ==='
# 打包输出自 2026-11-19 起落仓库根 core/entries/electron/dist-electron（LAYOUT-005），
# app 内 dist-electron/ 已不存在。回退位原是 2026-11-20 冗余构建整合时归档到
# core/works/backup/ 的 pet 变体（见该目录 README）——留它是为了新构建缺 exe 时还能拉起旧的。
#
# 2026-11-25 体积治理：core/works/backup/ 与 core/works/brand/khyos-desktop/out 整体外迁到
# 仓外归档（D:\Portable\4-output\khyaihub-archive-20261125\，清单见其 README），
# 仓内只留 git 跟踪的 README.md。故回退位改为按优先级试三个候选，第一个存在的胜出：
# 仓内正品 → 仓内归档位（万一将来又迁回）→ 仓外归档位。
# 仓外归档根可用 KHY_BUILD_ARCHIVE 覆盖；未设时从仓库根逐级向上找 4-output\<归档名>，
# 不假设仓库嵌在几层之下（Split-Path -Parent 在仓库根上只给到 1-code，踩过）。
$petRel = 'khyos-electron-variants\dist-electron-pet\win-unpacked\KhyOS Desktop.exe'
$archiveDirName = 'khyaihub-archive-20261125'
if (-not $env:KHY_BUILD_ARCHIVE) {
  $probe = $repo
  $env:KHY_BUILD_ARCHIVE = ''
  while ($probe) {
    $cand = Join-Path $probe "4-output\$archiveDirName"
    if (Test-Path -LiteralPath $cand) { $env:KHY_BUILD_ARCHIVE = $cand; break }
    $parent = Split-Path $probe -Parent
    if (-not $parent -or $parent -eq $probe) { break }
    $probe = $parent
  }
}
$archiveRoot = $env:KHY_BUILD_ARCHIVE
$exeCandidates = @(
  (Join-Path $repo 'core\entries\electron\dist-electron\win-unpacked\KhyOS Desktop.exe'),
  (Join-Path $repo "core\works\backup\build-artifacts-20261120\$petRel"),
  $(if ($archiveRoot) { Join-Path $archiveRoot "build-artifacts-20261120\$petRel" })
)
$exe = $exeCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if (-not $exe) { throw "packaged exe not found（试过：$($exeCandidates -join '; ')）" }
$env:KHY_OS_DIR = $repo
$app = Start-Process -FilePath $exe -WorkingDirectory (Split-Path $exe) -PassThru
Start-Sleep -Seconds 18
$alive = Get-Process -Id $app.Id -ErrorAction SilentlyContinue
if ($alive) {
  Write-Output ("launched pid=" + $app.Id + "  title='" + $alive.MainWindowTitle + "'")
} else {
  Write-Output 'process exited early'
}
Write-Output ("exe: " + $exe)
