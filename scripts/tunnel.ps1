<#
.SYNOPSIS
  Starts the local PeakMatcher static server and opens a public HTTPS tunnel
  so Android Chrome can use GPS and DeviceOrientation compass sensors.
  Uses cloudflared if installed; otherwise falls back to built-in OpenSSH (localhost.run).
#>
param(
    [int]$Port = 8080
)

$ErrorActionPreference = 'Stop'
$serveScript = Join-Path $PSScriptRoot "serve.ps1"

Write-Host "Starting local PeakMatcher server on http://localhost:$Port ..."
$serverProc = Start-Process -FilePath "powershell.exe" -ArgumentList @(
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$serveScript`"", "-Port", "$Port"
) -PassThru -WindowStyle Minimized

Start-Sleep -Milliseconds 800

try {
    $cf = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cf) {
        Write-Host "Opening Cloudflare Quick Tunnel (HTTPS)..."
        & $cf.Source tunnel --url "http://localhost:$Port" --http-host-header "localhost:$Port"
    } else {
        Write-Host "cloudflared not found - using built-in OpenSSH tunnel (localhost.run)..."
        Write-Host "Tip: For faster/dedicated tunnels, install Cloudflare tunnel with: winget install Cloudflare.cloudflared"
        & ssh.exe -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -R "80:localhost:$Port" nokey@localhost.run
    }
} finally {
    if ($serverProc -and -not $serverProc.HasExited) {
        Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
    }
}
