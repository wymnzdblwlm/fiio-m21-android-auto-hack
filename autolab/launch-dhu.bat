@echo off
title Google Android Auto Desktop Head Unit (DHU)
cd /d "%~dp0"

echo [1/2] Forwarding Android Auto Head Unit Server port via ADB...
"%~dp0tools\platform-tools\adb.exe" forward tcp:5277 tcp:5277
if errorlevel 1 (
    echo.
    echo ADB forward failed. Make sure your Android device is connected with USB Debugging enabled.
    pause
    exit /b 1
)

echo [2/2] Starting Google Desktop Head Unit (720p)...
echo Tip: Type 'help', 'day', 'night', 'gear park', 'gear drive', or 'quit' in this console.
echo.
cd /d "%~dp0tools\dhu"
desktop-head-unit.exe -c config\default_720p.ini
pause
