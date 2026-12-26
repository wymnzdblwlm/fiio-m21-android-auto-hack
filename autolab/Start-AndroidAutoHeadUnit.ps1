param(
    [int]$Port = 38450
)

$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Url = "http://127.0.0.1:$Port"

Write-Host "Starting AutoLab Android Auto Head Unit on $Url ..." -ForegroundColor Cyan

$env:PORT = "$Port"
$nodeProc = Start-Process -FilePath "node" -ArgumentList "`"$ProjectDir\src\server\app.js`"" -WorkingDirectory $ProjectDir -PassThru -WindowStyle Minimized

# Wait until local HTTP server is ready
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    try {
        $resp = Invoke-WebRequest -Uri "$Url/api/status" -UseBasicParsing -TimeoutSec 1
        if ($resp.StatusCode -eq 200) {
            $ready = $true
            break
        }
    } catch {
        Start-Sleep -Milliseconds 200
    }
}

if (-not $ready) {
    Write-Error "Head Unit backend failed to start on $Url."
    if ($nodeProc -and -not $nodeProc.HasExited) { Stop-Process -Id $nodeProc.Id -Force }
    exit 1
}

# Launch as a dedicated frameless Windows desktop app window (Edge App Mode -> Chrome App Mode -> Default Browser)
$edgeCandidates = @(
    "$env:ProgramFiles(x86)\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
)
$chromeCandidates = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles(x86)\Google\Chrome\Application\chrome.exe"
)

$browserExe = $null
foreach ($c in ($edgeCandidates + $chromeCandidates)) {
    if (Test-Path $c) { $browserExe = $c; break }
}

if ($browserExe) {
    Write-Host "Launching desktop window via $browserExe ..." -ForegroundColor Green
    $appProc = Start-Process -FilePath $browserExe -ArgumentList "--app=$Url", "--window-size=1480,920" -PassThru
    Write-Host "AutoLab is running. Close this console or press Ctrl+C to stop the Head Unit backend." -ForegroundColor Gray
    Wait-Process -Id $appProc.Id -ErrorAction SilentlyContinue
} else {
    Start-Process $Url
    Write-Host "Opened $Url in default browser. Press Enter to stop the Head Unit backend."
    Read-Host
}

if ($nodeProc -and -not $nodeProc.HasExited) {
    Stop-Process -Id $nodeProc.Id -Force -ErrorAction SilentlyContinue
}
