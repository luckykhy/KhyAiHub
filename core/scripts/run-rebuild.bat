@echo off
cd /d D:\Portable\1-code\Khyaihub\desktop
call npm run build > D:\Portable\1-code\Khyaihub\core\scripts\rebuild-out.txt 2>&1
echo BUILD_EXIT=%ERRORLEVEL% >> D:\Portable\1-code\Khyaihub\core\scripts\rebuild-out.txt
if exist D:\Portable\1-code\Khyaihub\desktop\out\main\index.js (
  call node node_modules\electron-builder\out\cli\cli.js --dir > D:\Portable\1-code\Khyaihub\core\scripts\eb-out.txt 2>&1
  echo EB_EXIT=%ERRORLEVEL% >> D:\Portable\1-code\Khyaihub\core\scripts\eb-out.txt
)
