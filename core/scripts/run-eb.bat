@echo off
cd /d D:\Portable\1-code\Khyaihub\desktop
call node node_modules\electron-builder\out\cli\cli.js --dir > D:\Portable\1-code\Khyaihub\core\scripts\eb-out.txt 2>&1
echo EXIT=%ERRORLEVEL% >> D:\Portable\1-code\Khyaihub\core\scripts\eb-out.txt
