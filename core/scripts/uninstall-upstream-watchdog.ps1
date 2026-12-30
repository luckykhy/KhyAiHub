#Requires -Version 5.1
<#
Removes the Portable-KhyUpstreamWatch scheduled task.
User data and logs are intentionally preserved.
#>
param()

$ErrorActionPreference = 'Stop'
$TaskName = 'Portable-KhyUpstreamWatch'
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
  Write-Host 'UNINSTALL: task was not installed'
  exit 0
}
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host 'UNINSTALL: task removed; logs and user data preserved'
