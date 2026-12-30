# Khy-OS Quick Setup Script
# Run this in PowerShell for instant configuration

Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "  Khy-OS Global Command Setup" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

# Check if profile exists
if (!(Test-Path -Path $PROFILE)) {
    Write-Host "[1/4] Creating PowerShell profile..." -ForegroundColor Yellow
    New-Item -ItemType File -Path $PROFILE -Force | Out-Null
    Write-Host "      Profile created: $PROFILE" -ForegroundColor Green
} else {
    Write-Host "[1/4] PowerShell profile exists" -ForegroundColor Green
}

# Check if khy already configured
$content = Get-Content $PROFILE -ErrorAction SilentlyContinue
if ($content -match 'khy-os|function khy') {
    Write-Host "[2/4] khy command already configured" -ForegroundColor Yellow
    $overwrite = Read-Host "      Overwrite? (y/n)"
    if ($overwrite -ne 'y') {
        Write-Host ""
        Write-Host "Setup cancelled. Use existing configuration." -ForegroundColor Yellow
        Write-Host ""
        exit
    }
}

# Add khy function
Write-Host "[2/4] Adding khy global command..." -ForegroundColor Yellow

# Resolve the entry point from this script's own location, so the generated
# profile points at wherever the user actually cloned khy-os. Hardcoding an
# absolute path here would leak one machine's layout to every user.
$khyEntry = Join-Path $PSScriptRoot 'terminal\bin\khy.js'
if (!(Test-Path -Path $khyEntry)) {
    Write-Host "      ERROR: khy entry not found at $khyEntry" -ForegroundColor Red
    Write-Host "      Run this script from the khy-os repository root." -ForegroundColor Red
    exit 1
}

# The generated function used to be a bare `node <entry> $args`, which set none
# of the KHY_* environment contract. With data/source separation, APP_* is the
# single source of truth and legacy KHY_* vars are derived from it; keep this
# in sync with khy-env.bat (the .bat side contract). KHYOS_HOME is derived from
# the external APP_DATA_DIR root, never the retired in-repo works\data\khyos
# junction (2026-11-19 no-junction adjudication).
# $PSScriptRoot is resolved now, at setup time, and baked into the profile --
# the profile is a per-machine artifact, so that is where the absolute path
# belongs.
$khyRepoRoot = $PSScriptRoot
$khyFunction = @"

# ========================================
# Khy-OS Global Command
# ========================================
# Env contract mirrors khy-os\khy-env.bat. APP_* is the single source of truth
# for external data; dev/test derive from user system vars, prod injects none
# (the Node self-check fail-fasts when APP_DATA_DIR / APP_CONFIG_DIR are absent).
function khy {
    if (!`$env:APP_ENV) { `$env:APP_ENV = "dev" }
    if (`$env:APP_ENV -ine "prod") {
        if (!`$env:APP_DATA_DIR) { `$env:APP_DATA_DIR = Join-Path `$env:LOCALAPPDATA "khy-os\data" }
        if (!`$env:APP_CONFIG_DIR) { `$env:APP_CONFIG_DIR = Join-Path `$env:APPDATA "khy-os" }
    }
    if (`$env:APP_DATA_DIR) {
        `$khyExternalRoot = Join-Path `$env:APP_DATA_DIR `$env:APP_ENV
        if (`$env:APP_CONFIG_DIR) {
            if (!`$env:APP_SECRETS_DIR) { `$env:APP_SECRETS_DIR = Join-Path (Join-Path `$env:APP_CONFIG_DIR `$env:APP_ENV) "secrets" }
        }
        if (!`$env:APP_LOG_DIR) { `$env:APP_LOG_DIR = Join-Path `$khyExternalRoot "T3-archives\logs" }
        if (!`$env:APP_TMP_DIR) { `$env:APP_TMP_DIR = Join-Path `$khyExternalRoot "T4-transient\tmp" }
        if (!`$env:APP_ARCHIVE_DIR) { `$env:APP_ARCHIVE_DIR = Join-Path `$khyExternalRoot "T3-archives" }
        if (!`$env:APP_TRANSIENT_DIR) { `$env:APP_TRANSIENT_DIR = Join-Path `$khyExternalRoot "T4-transient" }
        `$env:KHY_DATA_HOME = `$khyExternalRoot
        `$env:KHY_PROJECT_DATA_HOME = `$khyExternalRoot
        `$env:KHYQUANT_DATA_HOME = `$khyExternalRoot
        `$env:KHY_APP_HOME = `$khyExternalRoot
        `$env:KHYOS_HOME = Join-Path `$khyExternalRoot "T1-domains\base"
        `$env:KHY_CACHE_HOME = Join-Path `$khyExternalRoot "T2-regenerable\cache"
        `$env:KHY_LOG_HOME = Join-Path `$khyExternalRoot "T3-archives\logs"
        `$env:KHY_TEMP_HOME = Join-Path `$khyExternalRoot "T4-transient\tmp"
        `$env:KHY_ARCHIVE_HOME = Join-Path `$khyExternalRoot "T3-archives"
        `$env:KHY_TRANSIENT_HOME = Join-Path `$khyExternalRoot "T4-transient"
        `$env:KHY_RUNTIME_HOME = Join-Path `$khyExternalRoot "runtime"
    }
    `$env:KHYQUANT_PORTABLE_ROOT = "$khyRepoRoot"
    `$env:KHY_PORTABLE_ROOT = "$khyRepoRoot"
    `$env:KHY_OS_ROOT = "$khyRepoRoot"
    `$env:KHY_COORDINATOR_MODE = "true"
    `$env:KHY_PLATFORM_PATH = "$khyRepoRoot\core\runtime\substrate\platform"
    `$env:KHY_INVOKED_AS = "khy"
    `$env:KHYQUANT_ROOT = "$khyRepoRoot\core\runtime\node\backend"
    `$env:KHYQUANT_INVOKED_AS = "khy"
    node "$khyEntry" `$args
}
"@

Add-Content -Path $PROFILE -Value $khyFunction
Write-Host "      khy function added" -ForegroundColor Green

# Reload profile
Write-Host "[3/4] Reloading configuration..." -ForegroundColor Yellow
. $PROFILE
Write-Host "      Configuration reloaded" -ForegroundColor Green

# Enable transparent NTFS compression (Windows, best-effort, never fails setup)
Write-Host "[4/4] Enabling NTFS transparent compression..." -ForegroundColor Yellow
$compressScript = Join-Path $PSScriptRoot 'core\scripts\install\enable-ntfs-compression.ps1'
if (Test-Path -Path $compressScript) {
    & $compressScript -ProjectRoot $PSScriptRoot
} else {
    Write-Host "      Compression helper not found, skipped (files stay uncompressed)" -ForegroundColor DarkGray
}

# Test
Write-Host ""
Write-Host "========================================" -ForegroundColor Green
Write-Host "  Setup Complete!" -ForegroundColor Green
Write-Host "========================================" -ForegroundColor Green
Write-Host ""
Write-Host "Testing..." -ForegroundColor Yellow
try {
    $version = khy --version 2>&1
    Write-Host "khy version: $version" -ForegroundColor Green
    Write-Host ""
    Write-Host "Success! You can now use 'khy' command anywhere!" -ForegroundColor Green
} catch {
    Write-Host "Please restart PowerShell and try: khy --version" -ForegroundColor Yellow
}
Write-Host ""
