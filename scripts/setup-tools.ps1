param(
    [string]$ToolsDir = (Join-Path (Split-Path -Parent $PSScriptRoot) "autolab\tools")
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null

Write-Host "[1/2] Downloading Google Android Platform Tools (adb)..." -ForegroundColor Cyan
$adbZip = Join-Path $ToolsDir "platform-tools.zip"
Invoke-WebRequest -Uri "https://dl.google.com/android/repository/platform-tools-latest-windows.zip" -OutFile $adbZip -UseBasicParsing
Expand-Archive -Path $adbZip -DestinationPath $ToolsDir -Force
Remove-Item $adbZip -Force
& (Join-Path $ToolsDir "platform-tools\adb.exe") version

Write-Host "`n[2/2] Downloading Google Android Auto Desktop Head Unit (DHU v2.0)..." -ForegroundColor Cyan
$dhuZip = Join-Path $ToolsDir "dhu.zip"
$dhuDir = Join-Path $ToolsDir "dhu"
Invoke-WebRequest -Uri "https://dl.google.com/android/repository/desktop-head-unit-windows-x64_r02.0.zip" -OutFile $dhuZip -UseBasicParsing
Expand-Archive -Path $dhuZip -DestinationPath $dhuDir -Force
Remove-Item $dhuZip -Force

Write-Host "`nSetup complete!" -ForegroundColor Green
Write-Host " - ADB: $ToolsDir\platform-tools\adb.exe"
Write-Host " - DHU: $dhuDir\desktop-head-unit.exe"
Write-Host "`nRun autolab\launch-dhu.bat to test Android Auto projection via Google DHU, or autolab\launch.bat for the AutoLab protocol debugger."
