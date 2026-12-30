#requires -Version 5.1
<#
.SYNOPSIS
  Creates the KhyOS Desktop desktop shortcut(s).

.DESCRIPTION
  Same logic as ..\create-shortcut.ps1, shifted one level down because this copy
  lives inside launcher\: the launcher IS this directory, and the app root (what
  `npm run dev` needs) is the parent. See the parent copy for why the main
  shortcut targets start-khyos.cmd instead of the packaged exe.

  Encoding: UTF-8 WITH BOM - PowerShell 5.1 reads BOM-less files as GBK on this
  machine.
#>

$ErrorActionPreference = 'Stop'

$LauncherDir = $PSScriptRoot
$Launcher    = Join-Path $LauncherDir 'start-khyos.cmd'
$Icon        = Join-Path $LauncherDir 'khyos.ico'
$AppDir      = Split-Path -Parent $LauncherDir
$DesktopPath = [Environment]::GetFolderPath('Desktop')

if (-not (Test-Path -LiteralPath $Launcher)) {
    throw "launcher not found: $Launcher"
}

$WshShell = New-Object -ComObject WScript.Shell

# 1) The app, the way a user wants it.
$ShortcutPath = Join-Path $DesktopPath 'KhyOS Desktop.lnk'
$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath       = $Launcher
$Shortcut.WorkingDirectory = $LauncherDir
if (Test-Path -LiteralPath $Icon) { $Shortcut.IconLocation = "$Icon,0" }
$Shortcut.WindowStyle      = 7
$Shortcut.Description      = 'KhyOS Desktop'
$Shortcut.Save()

# 2) The maintainer path.
$DevShortcutPath = Join-Path $DesktopPath 'KhyOS Desktop (开发用).lnk'
$DevShortcut = $WshShell.CreateShortcut($DevShortcutPath)
$DevShortcut.TargetPath       = $env:ComSpec
$DevShortcut.Arguments        = "/c `"cd /d `"$AppDir`" && npm run dev`""
$DevShortcut.WorkingDirectory = $AppDir
$DevShortcut.WindowStyle      = 7
$DevShortcut.Description      = 'KhyOS Desktop (dev)'
$DevShortcut.Save()

Write-Host '========================================'
Write-Host '  Desktop shortcut(s) created'
Write-Host "  $ShortcutPath"
Write-Host "  $DevShortcutPath"
Write-Host '========================================'
