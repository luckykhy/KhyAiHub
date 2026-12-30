@echo off
set "JAVA_HOME=C:\Program Files\Microsoft\jdk-17.0.21.103-hotspot"
set "PATH=%JAVA_HOME%\bin;%PATH%"
cd /d D:\Portable\1-code\Khyaihub\apk\khy-os-client-app\android
call gradlew.bat assembleDebug > D:\Portable\1-code\Khyaihub\core\scripts\gradle-out.txt 2>&1
echo EXIT=%ERRORLEVEL% >> D:\Portable\1-code\Khyaihub\core\scripts\gradle-out.txt
"