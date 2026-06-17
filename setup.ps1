#Requires -Version 5.1
<#
.SYNOPSIS
    VisionRouter interactive setup.

.DESCRIPTION
    Guides you through building config.json: one or more "profiles", each
    describing a text model (the main model your AI client talks to) and an
    optional vision model (used internally to describe images). Text and vision
    may come from DIFFERENT vendors. Then installs the proxy + MCP launcher to
    ~/.config/vision-router/.

    No client-specific config files are patched. After setup, point your AI
    client at http://127.0.0.1:<port> with model name = profile name.

.PARAMETER InstallDir
    Where to install the proxy files. Default: ~/.config/vision-router

.PARAMETER Port
    Port written into config.json (also used for the startup test). Default: 3456.

.EXAMPLE
    .\setup.ps1
#>

param(
    [string]$InstallDir,
    [int]$Port = 3456
)

$ErrorActionPreference = 'Stop'

function Write-Ok   { param($msg) Write-Host "  [OK] $msg" -ForegroundColor Green }
function Write-Err  { param($msg) Write-Host "  [X]  $msg" -ForegroundColor Red }
function Write-Warn { param($msg) Write-Host "  [!]  $msg" -ForegroundColor Yellow }
function Write-Step { param($msg) Write-Host "`n$msg" -ForegroundColor Cyan }

# ─── 1. 检查 Node.js ──────────────────────────────────────────

Write-Step "[1/5] Checking Node.js..."
try {
    $nodeVer = & node --version 2>&1
    Write-Ok "Node.js $nodeVer"
} catch {
    Write-Err "Node.js not found in PATH."
    Write-Host "  Install from https://nodejs.org/ (v18+ recommended)"
    exit 1
}

# ─── 2. 确定安装目录 ──────────────────────────────────────────

if (-not $InstallDir) {
    $InstallDir = "$env:USERPROFILE\.config\vision-router"
}

# ─── 3. 端口占用清理 ──────────────────────────────────────────

Write-Step "[2/5] Checking port $Port..."
$portCheck = netstat -ano 2>$null | Select-String ":${Port}\s.*LISTENING"
if ($portCheck) {
    $oldPid = ($portCheck -split '\s+')[-1]
    if ($oldPid -match '^\d+$') {
        $oldProc = Get-Process -Id ([int]$oldPid) -ErrorAction SilentlyContinue
        if ($oldProc) {
            Write-Warn "Port $Port is in use by: $($oldProc.ProcessName) (PID $oldPid)"
            Write-Host "  Killing old process to free port..." -ForegroundColor Yellow
            Stop-Process -Id ([int]$oldPid) -Force -ErrorAction SilentlyContinue
            Start-Sleep -Seconds 1
            Write-Ok "Port $Port freed"
        }
    }
} else {
    Write-Ok "Port $Port is free"
}

# ─── 4. 交互式构建 config.json ────────────────────────────────

Write-Step "[3/5] Building config.json..."

# Locate an existing config.json to merge into (prefer install dir, else repo)
$existingConfigPath = Join-Path $InstallDir "config.json"
if (-not (Test-Path $existingConfigPath)) {
    $existingConfigPath = Join-Path $PSScriptRoot "proxy\config.json"
}

$config = @{ port = $Port; defaultProfile = $null; profiles = @{} }
if (Test-Path $existingConfigPath) {
    try {
        $config = Get-Content $existingConfigPath -Raw | ConvertFrom-Json -AsHashtable -ErrorAction Stop
    } catch {
        Write-Warn "Existing config.json could not be parsed; starting fresh."
        $config = @{ port = $Port; defaultProfile = $null; profiles = @{} }
    }
}
if (-not $config.profiles) { $config.profiles = @{} }
$config.port = $Port

function Read-Endpoint($role) {
    Write-Host ""
    Write-Host "  --- $role model ---" -ForegroundColor Magenta
    $format = Read-Host "  Format [openai/anthropic] (default: openai)"
    if (-not $format) { $format = 'openai' }
    $format = $format.ToLower()
    if ($format -ne 'openai' -and $format -ne 'anthropic') { $format = 'openai' }

    $host_ = Read-Host "  API host (e.g. api.deepseek.com)"
    while (-not $host_) { $host_ = Read-Host "  host (required)" }

    $basePath = Read-Host "  Base path (e.g. /v1 ; press Enter for none)"
    if ($null -eq $basePath) { $basePath = "" }

    $model = Read-Host "  Model name (as the upstream vendor expects it)"
    while (-not $model) { $model = Read-Host "  model (required)" }

    $apiKey = Read-Host "  API key"
    while (-not $apiKey) { $apiKey = Read-Host "  API key (required)" }

    return @{ format = $format; host = $host_; basePath = $basePath; model = $model; apiKey = $apiKey }
}

$addMore = $true
while ($addMore) {
    Write-Host ""
    Write-Host "  Existing profiles: $($config.profiles.Keys -join ', ')" -ForegroundColor Gray
    $profileName = Read-Host "  New profile name (this is the model name your AI client uses)"
    while (-not $profileName -or $config.profiles[$profileName]) {
        if ($config.profiles[$profileName]) {
            Write-Warn "Profile '$profileName' already exists."
            $overwrite = Read-Host "  Overwrite? (y/N)"
            if ($overwrite -ne 'y' -and $overwrite -ne 'Y') { $profileName = Read-Host "  New profile name"; continue }
            break
        }
        $profileName = Read-Host "  Profile name (required)"
    }

    $text = Read-Endpoint "Text (main)"

    $separateVision = Read-Host "  Configure a SEPARATE vision model/vendor? (y/N)"
    $vision = $null
    if ($separateVision -eq 'y' -or $separateVision -eq 'Y') {
        $vision = Read-Endpoint "Vision"
    }

    $profile = @{ text = $text }
    if ($vision) { $profile.vision = $vision }
    $config.profiles[$profileName] = $profile

    if (-not $config.defaultProfile) {
        $config.defaultProfile = $profileName
        Write-Ok "Default profile set to '$profileName'"
    }

    $cont = Read-Host "  Add another profile? (y/N)"
    $addMore = ($cont -eq 'y' -or $cont -eq 'Y')
}

if (-not $config.defaultProfile -and $config.profiles.Count -gt 0) {
    $config.defaultProfile = ($config.profiles.Keys | Select-Object -First 1)
}

# Write config.json to install dir
if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}
$configPath = Join-Path $InstallDir "config.json"

# Use Node.js for robust JSON serialization (handles nested objects reliably)
$configJson = $config | ConvertTo-Json -Depth 10
Set-Content -Path $configPath -Value $configJson -Encoding UTF8
Write-Ok "config.json written to $configPath"

# ─── 5. 复制代理文件 ──────────────────────────────────────────

Write-Step "[4/5] Installing proxy files..."

$installerDir = $PSScriptRoot
$srcProxyDir = Join-Path $installerDir "proxy"
$files = @("server.js", "mcp-launcher.js", "start.ps1")
foreach ($f in $files) {
    $src = Join-Path $srcProxyDir $f
    $dst = Join-Path $InstallDir $f
    if (Test-Path $src) {
        Copy-Item -Path $src -Destination $dst -Force
        Write-Ok "$f"
    } else {
        Write-Err "Source not found: $src"
        exit 1
    }
}

# ─── 6. 验证启动 ──────────────────────────────────────────────

Write-Step "[5/5] Verifying proxy startup..."
$testProc = Start-Process -WindowStyle Hidden -FilePath "node" -ArgumentList "`"$(Join-Path $InstallDir 'server.js')`"" -PassThru
Start-Sleep -Seconds 2

try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -ErrorAction Stop
    Write-Ok "Proxy responds: status=$($health.status), profiles=$($health.profiles.Count)"
} catch {
    Write-Warn "Proxy not responding on port $Port. Check the API keys in config.json."
} finally {
    Stop-Process -Id $testProc.Id -Force -ErrorAction SilentlyContinue
}

# ─── 完成 ─────────────────────────────────────────────────────

Write-Host ""
Write-Host "=======================================================" -ForegroundColor Green
Write-Host "  VisionRouter setup complete!" -ForegroundColor Green
Write-Host "=======================================================" -ForegroundColor Green
Write-Host ""
Write-Host "  Installed to: $InstallDir" -ForegroundColor Gray
Write-Host "  Config:       $configPath" -ForegroundColor Gray
Write-Host "  Profiles:     $($config.profiles.Keys -join ', ')" -ForegroundColor Gray
Write-Host "  Default:      $($config.defaultProfile)" -ForegroundColor Gray
Write-Host ""
Write-Host "  Use it in your AI client:" -ForegroundColor Cyan
Write-Host "    Base URL: http://127.0.0.1:$Port" -ForegroundColor White
Write-Host "    Model:    <profile-name>   (e.g. $($config.defaultProfile))" -ForegroundColor White
Write-Host "    API Key:  any non-empty value (the real keys are in config.json)" -ForegroundColor White
Write-Host ""
Write-Host "  Endpoints:" -ForegroundColor Cyan
Write-Host "    OpenAI:     POST http://127.0.0.1:$Port/v1/chat/completions" -ForegroundColor Gray
Write-Host "    Anthropic:  POST http://127.0.0.1:$Port/v1/messages" -ForegroundColor Gray
Write-Host ""
Write-Host "  Start manually:  node `"$InstallDir\server.js`"" -ForegroundColor Gray
Write-Host "  Or via MCP:      register `"$InstallDir\mcp-launcher.js`" as an MCP server" -ForegroundColor Gray
Write-Host ""
Write-Host "  See README.md for client-specific wiring examples." -ForegroundColor Gray
Write-Host ""
