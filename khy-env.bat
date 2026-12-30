@echo off
REM =============================================================================
REM khy-env.bat - single source of truth for the KHY_* environment contract
REM =============================================================================
REM
REM Four entry points reach the same Node CLI:
REM   khy-os\khy.bat                (Python-preferred launcher)
REM   khy-os\khy-cli.bat            (shortcut, now delegates to khy.bat)
REM   <PORTABLE_ROOT>\bin\khy.cmd   (the one on PATH, used outside the repo)
REM   <PORTABLE_ROOT>\bin\khy-os.cmd
REM
REM They used to declare their own subsets. khy-cli.bat and bin\khy.cmd set no
REM KHY_* variable at all, so they silently forked the data home onto a
REM different tree than khy.bat did -- two caches, two session stores, and a
REM `metadata` command that wrote its output relative to the caller's cwd.
REM `call` this file instead of re-declaring the contract.
REM
REM Portability: every path is derived from %~dp0 (this file's own directory).
REM No literal drive letter, no user directory.

set "KHY_ENV_ROOT=%~dp0"

REM Data home: default source/portable checkouts keep the in-repo canonical
REM works\data\khy (DATA-LOCATIONS roots.khy). External data/source separation
REM stays opt-in: when a caller/deployment injects APP_DATA_DIR + APP_CONFIG_DIR,
REM the strict APP_* layout wins; otherwise we pin the legacy KHY_* roots to the
REM repo's works\data\khy so existing user data stays reachable.
if not defined APP_ENV set "APP_ENV=dev"
if /i not "%APP_ENV%"=="prod" if not defined APP_DATA_DIR if not defined APP_CONFIG_DIR (
    if not defined APP_STRICT_DATA_HOME set "APP_STRICT_DATA_HOME=0"
)
if /i not "%APP_ENV%"=="prod" if defined APP_STRICT_DATA_HOME if not "%APP_STRICT_DATA_HOME%"=="0" if not defined APP_DATA_DIR set "APP_DATA_DIR=%LOCALAPPDATA%\khy-os\data"
if /i not "%APP_ENV%"=="prod" if defined APP_STRICT_DATA_HOME if not "%APP_STRICT_DATA_HOME%"=="0" if not defined APP_CONFIG_DIR set "APP_CONFIG_DIR=%APPDATA%\khy-os"
if defined APP_DATA_DIR if defined APP_CONFIG_DIR (
    set "KHY_DATA_HOME=%APP_DATA_DIR%\%APP_ENV%"
    set "KHY_PROJECT_DATA_HOME=%APP_DATA_DIR%\%APP_ENV%"
    set "KHYQUANT_DATA_HOME=%APP_DATA_DIR%\%APP_ENV%"
    set "KHY_APP_HOME=%APP_DATA_DIR%\%APP_ENV%"
    set "KHYOS_HOME=%APP_DATA_DIR%\%APP_ENV%\T1-domains\base"
    set "KHY_CACHE_HOME=%APP_DATA_DIR%\%APP_ENV%\T2-regenerable\cache"
    set "KHY_LOG_HOME=%APP_DATA_DIR%\%APP_ENV%\T3-archives\logs"
    set "KHY_TEMP_HOME=%APP_DATA_DIR%\%APP_ENV%\T4-transient\tmp"
    set "KHY_ARCHIVE_HOME=%APP_DATA_DIR%\%APP_ENV%\T3-archives"
    set "KHY_TRANSIENT_HOME=%APP_DATA_DIR%\%APP_ENV%\T4-transient"
)
if /i not "%APP_ENV%"=="prod" if defined APP_CONFIG_DIR if not defined APP_SECRETS_DIR set "APP_SECRETS_DIR=%APP_CONFIG_DIR%\%APP_ENV%\secrets"
if /i not "%APP_ENV%"=="prod" if defined APP_DATA_DIR if not defined APP_LOG_DIR set "APP_LOG_DIR=%APP_DATA_DIR%\%APP_ENV%\T3-archives\logs"
if /i not "%APP_ENV%"=="prod" if defined APP_DATA_DIR if not defined APP_TMP_DIR set "APP_TMP_DIR=%APP_DATA_DIR%\%APP_ENV%\T4-transient\tmp"
if /i not "%APP_ENV%"=="prod" if defined APP_DATA_DIR if not defined APP_ARCHIVE_DIR set "APP_ARCHIVE_DIR=%APP_DATA_DIR%\%APP_ENV%\T3-archives"
if /i not "%APP_ENV%"=="prod" if defined APP_DATA_DIR if not defined APP_TRANSIENT_DIR set "APP_TRANSIENT_DIR=%APP_DATA_DIR%\%APP_ENV%\T4-transient"

set "KHYQUANT_PORTABLE_ROOT=%KHY_ENV_ROOT%"
set "KHY_PORTABLE_ROOT=%KHY_ENV_ROOT%"
set "KHY_OS_ROOT=%KHY_ENV_ROOT%"

REM In-repo / legacy data home pins. Only fill when no external APP_* branch
REM already set them, so an injected deployment never gets overridden.
if not defined KHY_DATA_HOME set "KHY_DATA_HOME=%KHY_ENV_ROOT%works\data\khy"
if not defined KHY_PROJECT_DATA_HOME set "KHY_PROJECT_DATA_HOME=%KHY_DATA_HOME%"
if not defined KHYQUANT_DATA_HOME set "KHYQUANT_DATA_HOME=%KHY_DATA_HOME%"

set "KHY_COORDINATOR_MODE=true"
if defined KHY_DATA_HOME set "KHY_RUNTIME_HOME=%KHY_DATA_HOME%\runtime"
if not defined KHY_CACHE_HOME if defined KHY_DATA_HOME set "KHY_CACHE_HOME=%KHY_DATA_HOME%\T2-regenerable\cache"
if not defined KHY_LOG_HOME if defined KHY_DATA_HOME set "KHY_LOG_HOME=%KHY_DATA_HOME%\T3-archives\logs"
if not defined KHY_TEMP_HOME if defined KHY_DATA_HOME set "KHY_TEMP_HOME=%KHY_DATA_HOME%\T4-transient\tmp"
if not defined KHY_CACHE_HOME set "KHY_CACHE_HOME=%TEMP%\khy-os-cache"
set "KHY_PLATFORM_PATH=%KHY_ENV_ROOT%core\runtime\substrate\platform"
set "KHY_INVOKED_AS=khy"
set "KHYQUANT_ROOT=%KHY_ENV_ROOT%core\runtime\node\backend"
set "KHYQUANT_INVOKED_AS=khy"

exit /b 0
