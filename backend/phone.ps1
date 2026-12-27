# Private iPhone preview. Run from the project root after Tailscale sign-in.
$ErrorActionPreference = 'Stop'
$ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
$root = Split-Path $PSScriptRoot -Parent
$state = & $ts status --json | ConvertFrom-Json
if ($state.BackendState -ne 'Running') { throw 'Sign in to Tailscale first.' }
if (!$state.Self.DNSName -or !$state.User.($state.Self.UserID.ToString()).LoginName) { throw 'Missing device owner or DNS name.' }
$config = & $ts serve status --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $config.Web -or $config.TCP -or $config.AllowFunnel) { throw 'Inspect existing Serve rules before continuing.' }
if (Get-NetTCPConnection -LocalPort 8797 -State Listen -ErrorAction SilentlyContinue) { throw 'Port 8797 is in use.' }
$python = Join-Path $root 'backend\.venv\Scripts\python.exe'
$proc = Start-Process -WindowStyle Hidden -FilePath $python -WorkingDirectory $root -ArgumentList '-B','-m','uvicorn','backend.phone:factory','--factory','--host','127.0.0.1','--port','8797','--no-proxy-headers','--no-access-log' -PassThru
for ($attempt=0; $attempt -lt 20; $attempt++) {
    if ($proc.HasExited) { throw 'Phone app failed to start.' }
    Start-Sleep -Milliseconds 500
    $code = curl.exe --noproxy '*' -s --max-time 1 -o NUL -w '%{http_code}' http://127.0.0.1:8797/
    if ($code -eq '403') { break }
}
if ($code -ne '403' -or $proc.HasExited) { throw 'Owner guard not ready.' }
& $ts serve --bg --https=443 http://127.0.0.1:8797
