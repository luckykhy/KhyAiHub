@echo off
chcp 65001 >nul
rem Create the KhyOS Desktop desktop shortcut(s).
rem
rem The main shortcut targets launcher\start-khyos.cmd - not the packaged exe,
rem not `npm run dev`. Reasons, in order of how often they bite:
rem   * start-khyos.cmd is self-locating (it resolves electron.exe from this
rem     repo, so the .lnk keeps working wherever it gets copied), refreshes out/
rem     only when src/ is newer, and hands a second double-click to the
rem     already-running instance instead of taskkill-ing a live session.
rem   * core\entries\electron\dist-electron\win-unpacked\ is NOT guaranteed to be
rem     populated: packaging can stop between extracting the electron runtime
rem     and the final move, which leaves a shortcut pointing at a missing exe.
rem   * `npm run dev` starts a Vite dev server with its own console window and a
rem     cold compile. That is a maintainer path, kept as the second shortcut.
rem
rem Quoting note (this cost an hour, so it is written down): the dev shortcut
rem below deliberately uses `/c npm run dev` - no `cd /d`, no nested quotes.
rem `\"` inside a powershell -Command argument is eaten by the CRT argv parser on
rem the way in, so what PowerShell ends up parsing is
rem   '/c "cd /d "<APPDIR>" && npm run dev"'
rem - a single-quoted string broken in three places, and the only symptom is
rem "string is missing the terminator". The shortcut's WorkingDirectory already
rem puts cmd in the app dir, so the cd is redundant anyway.
rem
rem Encoding note: UTF-8 WITHOUT BOM, paired with the `chcp 65001` on line 2.
rem cmd.exe does not skip a BOM (it would execute the first line as garbage),
rem and it decodes this file with the console codepage - the two only line up
rem when the file is BOM-less UTF-8 and the codepage is 65001. Do not drop the
rem chcp and do not add a BOM.

setlocal

set "APP_DIR=%~dp0"
set "LAUNCHER_DIR=%APP_DIR%launcher"
set "LAUNCHER=%LAUNCHER_DIR%\start-khyos.cmd"
set "ICON=%LAUNCHER_DIR%\khyos.ico"
set "DESKTOP=%USERPROFILE%\Desktop"
set "SHORTCUT_PATH=%DESKTOP%\KhyOS Desktop.lnk"
set "DEV_SHORTCUT_PATH=%DESKTOP%\KhyOS Desktop (开发用).lnk"

if not exist "%LAUNCHER%" (
    echo [FAIL] 找不到启动器: %LAUNCHER%
    echo        本脚本要放在 desktop\ 目录下运行。
    pause
    exit /b 1
)

set "ICON_LINE="
if exist "%ICON%" set "ICON_LINE=$sc.IconLocation = '%ICON%,0'; "

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut('%SHORTCUT_PATH%'); $sc.TargetPath = '%LAUNCHER%'; $sc.WorkingDirectory = '%LAUNCHER_DIR%'; %ICON_LINE%$sc.WindowStyle = 7; $sc.Description = 'KhyOS Desktop'; $sc.Save(); Write-Host 'main OK'"
if errorlevel 1 (
    echo [FAIL] 主快捷方式创建失败。
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut('%DEV_SHORTCUT_PATH%'); $sc.TargetPath = '%COMSPEC%'; $sc.Arguments = '/k \"D:\Portable\2-tools\agent\nodejs-runtime\npm.cmd\" run dev'; $sc.WorkingDirectory = '%APP_DIR%'; $sc.WindowStyle = 1; $sc.IconLocation = '%LAUNCHER_DIR%\khyos.ico,0'; $sc.Description = 'KhyOS Desktop (dev)'; $sc.Save(); Write-Host 'dev OK'"
if errorlevel 1 (
    echo [FAIL] 开发用快捷方式创建失败。
    pause
    exit /b 1
)

echo.
echo [OK] %SHORTCUT_PATH%
echo [OK] %DEV_SHORTCUT_PATH%
echo.
echo 双击桌面上的 "KhyOS Desktop" 即可启动；开发调试用 "(开发用)" 那个。
pause