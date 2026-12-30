#requires -Version 5.1
<#
.SYNOPSIS
  Creates the KhyOS Desktop desktop shortcut(s).

.DESCRIPTION
  The main shortcut points at launcher\start-khyos.cmd - neither at the packaged
  exe nor at `npm run dev`:

    * start-khyos.cmd is self-locating: it resolves electron.exe from this repo,
      so the shortcut survives being copied elsewhere. It refreshes out/ only
      when src/ is newer, and a second double-click is handed to the
      already-running instance instead of taskkill-ing a live session.
    * core\entries\electron\dist-electron\win-unpacked\ is not guaranteed to be
      populated. Packaging can stop between extracting the electron runtime and
      the final move, which is exactly the state this repo was found in - a
      shortcut pointing there is dead on arrival.
    * `npm run dev` starts a Vite dev server with its own console window and a
      cold compile. That is a maintainer path, so it stays as the second,
      explicitly named shortcut.

  Encoding: UTF-8 WITH BOM, on purpose. HEAD's copy of this file has no BOM
  because it held no Chinese; this one does ("(开发用)"), and PowerShell 5.1 on
  this machine reads a BOM-less file as GBK - which silently mangles it. The
  sibling .bat files are the opposite shape: UTF-8 without BOM plus `chcp
  65001`, because cmd.exe does not skip a BOM.
#>

$ErrorActionPreference = 'Stop'

$AppDir      = $PSScriptRoot
$LauncherDir = Join-Path $AppDir 'launcher'
$Launcher    = Join-Path $LauncherDir 'start-khyos.cmd'
$Icon        = Join-Path $LauncherDir 'khyos.ico'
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
