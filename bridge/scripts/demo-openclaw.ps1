<#
.SYNOPSIS
  Isolated OpenClaw demo runner for Naihuangbao (never touches personal ~/.openclaw).
.EXAMPLE
  .\bridge\scripts\demo-openclaw.ps1 version
  .\bridge\scripts\demo-openclaw.ps1 plugins
  .\bridge\scripts\demo-openclaw.ps1 login
  .\bridge\scripts\demo-openclaw.ps1 probe
  .\bridge\scripts\demo-openclaw.ps1 unbind
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet("version", "plugins", "login", "probe", "gateway", "demo-backend", "demo-gateway", "unbind")]
  [string]$Action = "version"
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$DemoRoot = Join-Path $RepoRoot ".local\openclaw-demo"
$RuntimeBin = Join-Path $DemoRoot "runtime\node_modules\.bin\openclaw.cmd"
$StateDir = Join-Path $DemoRoot "state"

if (-not (Test-Path $RuntimeBin)) {
  Write-Error "Isolated OpenClaw runtime not found at $RuntimeBin. Install openclaw@2026.6.35 into .local\openclaw-demo\runtime first."
}

New-Item -ItemType Directory -Force -Path $StateDir | Out-Null

function Import-DemoEnv {
  param([string]$EnvPath)
  if (-not (Test-Path $EnvPath)) {
    Write-Error "Demo env file not found: $EnvPath"
  }
  foreach ($line in Get-Content $EnvPath -Encoding UTF8) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
    $idx = $trimmed.IndexOf("=")
    if ($idx -le 0) { continue }
    $k = $trimmed.Substring(0, $idx).Trim()
    $v = $trimmed.Substring($idx + 1).Trim()
    [System.Environment]::SetEnvironmentVariable($k, $v, "Process")
  }
}

# Strictly isolate OpenClaw state & config from user's personal ~/.openclaw
$env:OPENCLAW_STATE_DIR = $StateDir
$env:OPENCLAW_CONFIG_PATH = Join-Path $StateDir "openclaw.json"

switch ($Action) {
  "version" {
    & $RuntimeBin --version
  }
  "plugins" {
    & $RuntimeBin plugins list
  }
  "login" {
    Write-Host "Starting isolated WeChat ClawBot QR login (state: $StateDir)..."
    Write-Host "NOTE: Scan QR code with your own test WeChat account. Never share or commit QR/tokens."
    & $RuntimeBin channels login --channel openclaw-weixin
  }
  "probe" {
    Write-Host "Starting isolated OpenClaw gateway in NHB_PROBE_ONLY=true mode (port 18899, redacted field probe only, no backend forwarding, no outbound push)..."
    $env:NHB_MODE = "fixture"
    $env:NHB_LOCAL_TOKEN = "fixture-only"
    $env:NHB_PROBE_ONLY = "true"
    $env:NHB_ENABLE_PUSH = "false"
    & $RuntimeBin gateway run --port 18899
  }
  "gateway" {
    Write-Host "Starting isolated OpenClaw gateway (port 18899, state: $StateDir)..."
    & $RuntimeBin gateway run --port 18899
  }
  "demo-backend" {
    $DemoEnv = Join-Path $RepoRoot ".local\demo.env"
    Import-DemoEnv -EnvPath $DemoEnv
    $PyBin = Join-Path $RepoRoot "backend\.venv\Scripts\python.exe"
    Write-Host "Starting Naihuangbao demo backend on http://127.0.0.1:8787 (NHB_MODE=demo, NHB_ENABLE_PUSH=false)..."
    Push-Location $RepoRoot
    try {
      & $PyBin -m uvicorn backend.app:factory --factory --host 127.0.0.1 --port 8787 --workers 1 --no-access-log
    } finally {
      Pop-Location
    }
  }
  "demo-gateway" {
    $DemoEnv = Join-Path $RepoRoot ".local\demo.env"
    Import-DemoEnv -EnvPath $DemoEnv
    Write-Host "Starting isolated OpenClaw demo gateway (port 18899, NHB_MODE=demo, NHB_PROBE_ONLY=false, NHB_ENABLE_PUSH=false)..."
    & $RuntimeBin gateway run --port 18899
  }
  "unbind" {
    Write-Host "Removing isolated demo state directory: $StateDir"
    if (Test-Path $StateDir) {
      Remove-Item -Recurse -Force $StateDir
    }
    Write-Host "Done. Also remove the ClawBot authorization in WeChat if needed."
  }
}
