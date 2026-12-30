#Requires -Version 5.1
<#
Installs the current-user Portable-KhyUpstreamWatch scheduled task.
The task runs the long-lived Node watchdog at logon and restarts it on failure.
No administrator privileges are required.
#>
param(
  [switch]$Uninstall,
  [switch]$Status
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path $PSScriptRoot -Parent
$PortableRoot = Split-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) -Parent
$TaskName = 'Portable-KhyUpstreamWatch'
$Watchdog = Join-Path $PSScriptRoot 'upstream-watchdog.cjs'
$StateDir = Join-Path $env:LOCALAPPDATA 'KhyAIHub\upstream-watchdog'
$TokenFile = Join-Path $StateDir 'amoo-token.txt'
$LogDir = Join-Path $PortableRoot '4-output\logs'
$LogFile = Join-Path $LogDir 'install-upstream-watchdog.log'

function Write-Log([string]$message) {
  $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  $line = "[$stamp] $message"
  try {
    if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
  } catch {}
  Write-Host $line
}

function Resolve-Node {
  $candidates = @(
    (Join-Path $PortableRoot '2-tools\agent\nodejs-runtime-22\node.exe'),
    (Join-Path $PortableRoot '2-tools\agent\nodejs-runtime\node.exe')
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  $onPath = Get-Command node -ErrorAction SilentlyContinue
  if ($onPath) { return $onPath.Source }
  return $null
}

if ($Status) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Log 'STATUS: not installed'; exit 1 }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Log "STATUS: installed state=$($task.State) lastRun=$($info.LastRunTime) lastResult=$($info.LastTaskResult)"
  exit 0
}

if ($Uninstall) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Log 'UNINSTALL: task removed'
  } else {
    Write-Log 'UNINSTALL: task was not installed'
  }
  exit 0
}

$node = Resolve-Node
if (-not $node) { throw 'No Node runtime found (tried nodejs-runtime-22, nodejs-runtime, PATH).' }
if (-not (Test-Path -LiteralPath $Watchdog)) { throw "Watchdog script not found: $Watchdog" }

if (-not (Test-Path -LiteralPath $TokenFile)) {
  New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
  $token = 'sk-amoo-local-' + [guid]::NewGuid().ToString('N')
  Set-Content -LiteralPath $TokenFile -Value $token -Encoding ASCII -NoNewline
}
$amooToken = (Get-Content -LiteralPath $TokenFile -Raw).Trim()
Write-Log "Amoo local token ready (length=$($amooToken.Length))"

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

$action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $Watchdog + '" run') -WorkingDirectory $RepoRoot
$trigger = New-ScheduledTaskTrigger -AtLogon -User ($env:USERDOMAIN + '\' + $env:USERNAME)
$principal = New-ScheduledTaskPrincipal -UserId ($env:USERDOMAIN + '\' + $env:USERNAME) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Hidden -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Keep Khyaihub backend, AI daemon, Amoo AgentBus adapter and phone ADB upstream alive.' -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Log "INSTALL: task=$TaskName node=$node watchdog=$Watchdog"
