@echo off
chcp 65001 >nul
rem Same as ..\create-shortcut.bat, but this copy sits inside launcher\, so the
rem paths shift one level down: the launcher IS this directory, and the app root
rem (what `npm run dev` needs) is the parent.
rem
rem Encoding and quoting notes live in the parent copy - read them there before
rem touching the `chcp` line or the powershell one-liners below.

setlocal

set "LAUNCHER_DIR=%~dp0"
set "LAUNCHER=%LAUNCHER_DIR%start-khyos.cmd"
set "ICON=%LAUNCHER_DIR%khyos.ico"
for %%d in ("%LAUNCHER_DIR%..") do set "APP_ROOT=%%~fd"
set "DESKTOP=%USERPROFILE%\Desktop"
set "SHORTCUT_PATH=%DESKTOP%\KhyOS Desktop.lnk"
set "DEV_SHORTCUT_PATH=%DESKTOP%\KhyOS Desktop (开发用).lnk"

if not exist "%LAUNCHER%" (
    echo [FAIL] 找不到启动器: %LAUNCHER%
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

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut('%DEV_SHORTCUT_PATH%'); $sc.TargetPath = '%COMSPEC%'; $sc.Arguments = '/c npm run dev'; $sc.WorkingDirectory = '%APP_ROOT%'; $sc.WindowStyle = 7; $sc.Description = 'KhyOS Desktop (dev)'; $sc.Save(); Write-Host 'dev OK'"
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