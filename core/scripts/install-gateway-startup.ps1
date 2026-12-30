#Requires -Version 5.1
<#
Installs a current-user AtLogon task for the local Khy gateway only.
The task follows this script's current portable root after reinstalling it; no admin rights are required.
#>
param(
  [switch]$Uninstall,
  [switch]$Status
)

$ErrorActionPreference = 'Stop'
$TaskName = 'Portable-KhyGateway'
$RepoRoot = Split-Path $PSScriptRoot -Parent
$GatewayDaemon = Join-Path $RepoRoot 'core\runtime\node\backend\scripts\proxy-startup.cjs'
$NodeOverride = [string]$env:KHY_NODE_BIN
$DataHome = Join-Path $RepoRoot 'works\data\khy'

function Resolve-Node {
  if ($NodeOverride -and (Test-Path -LiteralPath $NodeOverride)) { return $NodeOverride }
  $dir = $RepoRoot
  while ($dir) {
    foreach ($candidate in @(
      (Join-Path $dir '2-tools\agent\nodejs-runtime-22\node.exe'),
      (Join-Path $dir '2-tools\agent\nodejs-runtime\node.exe')
    )) {
      if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    $parent = Split-Path $dir -Parent
    if (-not $parent -or $parent -eq $dir) { break }
    $dir = $parent
  }
  $onPath = Get-Command node -ErrorAction SilentlyContinue
  if ($onPath) { return $onPath.Source }
  return $null
}

if ($Status) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Host 'STATUS: not installed'; exit 1 }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Host "STATUS: installed state=$($task.State) lastRun=$($info.LastRunTime) lastResult=$($info.LastTaskResult)"
  exit 0
}

if ($Uninstall) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
  Write-Host 'UNINSTALL: gateway task removed; gateway logs and user data preserved'
  exit 0
}

$node = Resolve-Node
if (-not $node) { throw 'No Node runtime found (tried portable Node and PATH).' }
if (-not (Test-Path -LiteralPath $GatewayDaemon)) { throw "Gateway daemon not found: $GatewayDaemon" }
if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.portable'))) {
  Write-Warning 'The repository is not marked portable; the task will follow its current path and must be reinstalled after relocation.'
}
if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.portable'))) {
  $DataHome = Join-Path $env:USERPROFILE '.khy'
}
if (-not (Test-Path -LiteralPath $DataHome)) {
  New-Item -ItemType Directory -Path $DataHome -Force | Out-Null
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
$startupScript = Join-Path $RepoRoot 'core\runtime\node\backend\scripts\proxy-startup.cjs'
$action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $startupScript + '"') -WorkingDirectory $RepoRoot
$trigger = New-ScheduledTaskTrigger -AtLogon -User ($env:USERDOMAIN + '\' + $env:USERNAME)
$principal = New-ScheduledTaskPrincipal -UserId ($env:USERDOMAIN + '\' + $env:USERNAME) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Hidden -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Start the local Khy API gateway at user logon.' -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "INSTALL: task=$TaskName node=$node gateway=$GatewayDaemon"
