@echo off
rem KhyOS Desktop launcher - self-locating, no window flash on double-click.
rem The shortcut's WorkingDirectory is this launcher folder, so this file
rem always runs from its own location regardless of where the .lnk was
rem copied. electron.exe is resolved 4 levels up from this folder:
rem   <root>\apps\khyos-desktop\launcher -> <root>
setlocal
set "APP_DIR=%~dp0"
for %%d in ("%APP_DIR%..") do set "APP_DIR=%%~fd"
rem launcher -> khyos-desktop -> apps -> khy-os (root): 3 levels up from APP_DIR
set "ROOT="
for %%d in ("%APP_DIR%..\..\..") do set "ROOT=%%~fd"
rem the electron app itself lives one level up (package.json + out/), not in launcher
for %%d in ("%APP_DIR%..") do set "APP_DIR=%%~fd"
rem electron.exe: exact pnpm version, then the app's own node_modules, then a
rem pnpm wildcard, then the root node_modules
set "ELECTRON="
for /d %%p in ("%ROOT%\node_modules\.pnpm\electron@44.2.0") do if exist "%%~p\node_modules\electron\dist\electron.exe" set "ELECTRON=%%~p\node_modules\electron\dist\electron.exe"
rem The app's own node_modules outranks the pnpm wildcard: .pnpm\electron@44.2.0
rem ships metadata only (no dist\), so without this the wildcard below lands on
rem electron@32.3.3, which GPU-FATALs this app - "Validating command decoder is
rem not supported", bare frame, main never finishes init. 44.2.0 is what
rem devDependencies pins, and it is the one with a real dist\electron.exe here.
if not defined ELECTRON (
    for /d %%p in ("%ROOT%\apps\khyos-desktop\node_modules\electron") do if exist "%%~p\dist\electron.exe" set "ELECTRON=%%~p\dist\electron.exe"
)
if not defined ELECTRON (
    for /d %%p in ("%ROOT%\node_modules\.pnpm\electron@*") do if exist "%%~p\node_modules\electron\dist\electron.exe" set "ELECTRON=%%~p\node_modules\electron\dist\electron.exe"
)
if not defined ELECTRON (
    if exist "%ROOT%\node_modules\electron\dist\electron.exe" set "ELECTRON=%ROOT%\node_modules\electron\dist\electron.exe"
)
if not defined ELECTRON (
    echo [ERR] electron.exe not found under %ROOT% - repo moved? & pause & exit /b 1
)

rem --force: escape hatch for a hung instance. Without it a second click only
rem brings the running window forward; with it we do what this script used to
rem always do — kill every electron started from this app dir, then start clean.
rem It has to stay: a stuck main process never answers the second-instance
rem handoff, so the window would never come forward and the icon looks dead.
rem Kept as a jump target instead of an inline if(...) block on purpose — a
rem for /f with escaped pipes nested in parentheses is where cmd's parser lies.
if /i "%~1"=="--force" goto :force_restart

rem An instance launched from THIS app dir is already running: re-launching is
rem all that is needed. The new process fails requestSingleInstanceLock, hands
rem focus to the running window and exits (src/main/index.ts) — the user sees
rem the existing window come forward instead of a second one.
rem
rem The taskkill /F block that used to sit here is gone on purpose: it killed
rem the live session (in-flight AI turns, PTY terminals) and turned every second
rem double-click into a 3-second black-screen restart. It only ever existed to
rem dodge the GPU-cache lock, and the single-instance lock now prevents that at
rem the source. Hung-instance case is covered by --force below.
set "RUNNING="
for /f "usebackq tokens=*" %%p in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" ^| Where-Object { $_.CommandLine -like '*%APP_DIR%*' } ^| Select-Object -First 1 -ExpandProperty ProcessId" 2^>nul`) do set "RUNNING=%%p"
if defined RUNNING (
    pushd "%APP_DIR%"
    start "" "%ELECTRON%" . --disable-gpu --disable-software-rasterizer --in-process-gpu
    popd
    exit /b 0
)

:launch
rem Bring out/ up to date before a cold start: rebuild only when src/ is newer,
rem otherwise this costs one timestamp comparison. A failed build still falls
rem through to the old artifacts - the window must stay openable, and the error
rem is already on the console.
rem Only the cold-start path reaches here (the single-instance handoff returns
rem above), so the build can never race a running instance over out/.
where node >nul 2>nul
if errorlevel 1 goto :skip_ensure
if not exist "%APP_DIR%\scripts\dev\watch-rebuild.cjs" goto :skip_ensure
pushd "%APP_DIR%"
node scripts\dev\watch-rebuild.cjs --ensure
popd
:skip_ensure
if exist "%APP_DIR%\out\main\index.js" (
    pushd "%APP_DIR%"
    start "" "%ELECTRON%" . --disable-gpu --disable-software-rasterizer --in-process-gpu
    popd
) else (
    echo [i] out/ not built yet - launching dev mode ^(npm run dev^)
    pushd "%APP_DIR%"
    call npm run dev
    popd
)
endlocal
exit /b 0

:force_restart
for /f "usebackq tokens=*" %%p in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" ^| Where-Object { $_.CommandLine -like '*%APP_DIR%*' } ^| Select-Object -ExpandProperty ProcessId" 2^>nul`) do (
    taskkill /F /PID %%p >nul 2>&1
)
rem The GPU cache files are released asynchronously after the kill; without this
rem wait a fresh instance can hit ACCESS_DENIED on GPUCache - the exact reason
rem the old script waited here.
ping -n 4 127.0.0.1 >nul
goto :launch
