# VisionRouter Proxy - manual start/stop/status script.
# Usage:
#   .\start.ps1          start the proxy
#   .\start.ps1 stop     stop the proxy
#   .\start.ps1 status   show status
param([string]$Action = "start")

$ProxyScript = Join-Path $PSScriptRoot "server.js"
$ConfigPath  = Join-Path $PSScriptRoot "config.json"

# Read port from config.json, fall back to 3456
$Port = 3456
if (Test-Path $ConfigPath) {
    try {
        $cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
        if ($cfg.port) { $Port = $cfg.port }
    } catch {}
}

function Test-ProxyRunning {
    try {
        $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -ErrorAction Stop
        return $true
    } catch { return $false }
}

function Start-Proxy {
    if (Test-ProxyRunning) {
        Write-Host "[OK] Proxy already running on port $Port" -ForegroundColor Green
        return
    }

    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = "node"
    $startInfo.Arguments = "`"$ProxyScript`""
    $startInfo.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true

    $proc = [System.Diagnostics.Process]::Start($startInfo)
    Start-Sleep -Seconds 2

    try {
        $response = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -ErrorAction Stop
        Write-Host "[OK] VisionRouter proxy started (PID $($proc.Id))" -ForegroundColor Green
        Write-Host "  Listening on http://127.0.0.1:$Port"
        Write-Host "  Profiles: $($response.profiles.name -join ', ')"
        Write-Host "  Default:  $($response.defaultProfile)"
    } catch {
        Write-Host "[!]  Proxy started but not responding yet (PID $($proc.Id)). Check logs." -ForegroundColor Yellow
    }
}

function Stop-Proxy {
    $processes = Get-Process -Name "node" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*server.js*" }
    if (-not $processes) {
        try {
            $conn = Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue
            if ($conn) {
                $processes = $conn | ForEach-Object { Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue }
            }
        } catch {}
    }
    if ($processes) {
        $processes | ForEach-Object {
            Write-Host "  Stopping PID $($_.Id)..."
            Stop-Process -Id $_.Id -Force
        }
        Write-Host "[OK] Proxy stopped" -ForegroundColor Green
    } else {
        Write-Host "Proxy not running" -ForegroundColor Yellow
    }
}

function Get-Status {
    try {
        $response = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -ErrorAction Stop
        Write-Host "[OK] Proxy is running" -ForegroundColor Green
        Write-Host "  URL:      http://127.0.0.1:$Port"
        Write-Host "  Default:  $($response.defaultProfile)"
        Write-Host "  Profiles:"
        foreach ($p in $response.profiles) {
            $vis = if ($p.hasVision) { "$($p.visionModel)" } else { "none" }
            Write-Host ("    {0}  text={1} ({2})  vision={3}" -f $p.name, $p.textModel, $p.textFormat, $vis) -ForegroundColor Gray
        }
        try {
            $conn = Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue
            if ($conn) {
                $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
                if ($proc) { Write-Host "  PID: $($proc.Id)  Started: $($proc.StartTime)" }
            }
        } catch {}
    } catch {
        Write-Host "[X]  Proxy is not running" -ForegroundColor Red
    }
}

switch ($Action) {
    "start"  { Start-Proxy }
    "stop"   { Stop-Proxy }
    "status" { Get-Status }
    default  { Write-Host "Usage: .\start.ps1 [start|stop|status]" }
}
