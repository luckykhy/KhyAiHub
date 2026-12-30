@echo off
setlocal

REM khy standalone entry - ?? khy-os ?????
REM ??? Portable ???????%~dp0 ????????????????????
REM Keep this file ASCII-only (cmd.exe mis-parses non-ASCII in LF-terminated .cmd).

set "PROJECT_ROOT=%~dp0"
if "%PROJECT_ROOT:~-1%"=="\" set "PROJECT_ROOT=%PROJECT_ROOT:~0,-1%"
set "KHY_BACKEND=%PROJECT_ROOT%\core\runtime\node\backend"

if not exist "%PROJECT_ROOT%\terminal\bin\khy.js" (
    echo [ERROR] khy entry not found: %PROJECT_ROOT%\terminal\bin\khy.js
    echo [HINT] This file must sit in the khy-os project root.
    exit /b 1
)

set "KHY_NODE=node"
where node >nul 2>&1
if errorlevel 1 (
    if exist "%PROJECT_ROOT%\runtime\node\bin\node.exe" (
        set "KHY_NODE=%PROJECT_ROOT%\runtime\node\bin\node.exe"
    ) else (
        echo [ERROR] node not found on PATH and no bundled runtime at runtime\node\bin\node.exe
        exit /b 1
    )
)

REM Data/source separation: APP_* is injected by khy-env.bat (dev/test derive
REM from %LOCALAPPDATA% / %APPDATA%, prod sets no default -> Node fail-fasts),
REM and legacy KHY_* vars are written back from the same external root.
if not exist "%PROJECT_ROOT%\khy-env.bat" (
    echo [ERROR] Missing khy-env.bat in %PROJECT_ROOT%.
    echo         khy-env.bat holds the APP_* / KHY_* environment contract.
    exit /b 1
)
call "%PROJECT_ROOT%\khy-env.bat"

"%KHY_NODE%" "%PROJECT_ROOT%\terminal\bin\khy.js" %*