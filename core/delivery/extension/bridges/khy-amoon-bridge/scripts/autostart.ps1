#requires -Version 5.1
[CmdletBinding()]
param(
  [ValidateSet('install', 'uninstall', 'status')]
  [string]$Command = 'status',
  [string]$ArtifactDir = '',
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $root 'bin\cli.js'
$startupDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$startupFile = Join-Path $startupDir 'khy-amoon-bridge.cmd'
$resolvedArtifactDir = if ($ArtifactDir) { [IO.Path]::GetFullPath($ArtifactDir) }
  elseif ($env:KHY_AMOON_ARTIFACT_DIR) { [IO.Path]::GetFullPath($env:KHY_AMOON_ARTIFACT_DIR) }
  else { Join-Path $env:USERPROFILE 'Downloads\Amoo' }

function Resolve-Node {
  if ($env:KHY_NODE -and (Test-Path -LiteralPath $env:KHY_NODE)) { return $env:KHY_NODE }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw '未找到 node.exe'
}

function Invoke-Cli([string[]]$Arguments) {
  $node = Resolve-Node
  $output = & $node $cli @Arguments 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { throw "khy-amoon-bridge CLI 失败：$output" }
  return $output
}

switch ($Command) {
  'install' {
    $node = Resolve-Node
    New-Item -ItemType Directory -Force -Path $startupDir | Out-Null
    $lines = @(
      '@echo off',
      "set `"KHY_AMOON_ARTIFACT_DIR=$resolvedArtifactDir`""
    )
    if ($env:KHY_ADB) { $lines += "set `"KHY_ADB=$($env:KHY_ADB)`"" }
    $lines += "start `"`" /b `"$node`" `"$cli`" start"
    [IO.File]::WriteAllText($startupFile, ($lines -join "`r`n") + "`r`n", [Text.UTF8Encoding]::new($false))
    if (-not $NoStart) { Invoke-Cli @('start', '--json') | Out-Null }
    [pscustomobject]@{ ok = $true; command = 'install'; startup_file = $startupFile; artifact_dir = $resolvedArtifactDir; started = (-not $NoStart) } | ConvertTo-Json
  }
  'uninstall' {
    try { Invoke-Cli @('stop', '--json') | Out-Null } catch { }
    if (Test-Path -LiteralPath $startupFile) { Remove-Item -LiteralPath $startupFile -Force }
    [pscustomobject]@{ ok = $true; command = 'uninstall'; startup_file = $startupFile; removed = $true } | ConvertTo-Json
  }
  'status' {
    $output = Invoke-Cli @('status', '--json')
    [pscustomobject]@{
      ok = $true
      command = 'status'
      startup_installed = (Test-Path -LiteralPath $startupFile)
      startup_file = $startupFile
      artifact_dir = $resolvedArtifactDir
      daemon = ($output | ConvertFrom-Json)
    } | ConvertTo-Json -Depth 8
  }
}
