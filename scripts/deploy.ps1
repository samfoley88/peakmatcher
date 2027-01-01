<#
.SYNOPSIS
  Commits and pushes PeakMatcher SPWA changes to GitHub Pages (main branch).
.EXAMPLE
  .\scripts\deploy.ps1 -Message "Tune Plymouth Sound labels"
#>
param(
    [string]$Message = ""
)

$ErrorActionPreference = 'Stop'
$env:PATH = "C:\Users\samfo\.local\tools\mingit\cmd;C:\Users\samfo\.local\tools\gh\bin;$env:PATH"
$root = Split-Path -Parent $PSScriptRoot
$msgFile = Join-Path $root '.deploy-msg.txt'

if (-not $Message -and (Test-Path -LiteralPath $msgFile)) {
    $Message = (Get-Content -LiteralPath $msgFile -Raw).Trim()
    Remove-Item -LiteralPath $msgFile -Force
}
if (-not $Message) {
    $Message = "Update PeakMatcher SPWA"
}

Push-Location -LiteralPath $root
try {
    git add -A
    $status = git status --porcelain
    if (-not $status) {
        Write-Host "No local changes to deploy."
        return
    }
    git commit -m $Message
    git push origin main
    Write-Host "Pushed to GitHub! GitHub Pages will update in ~20-40 seconds."
} finally {
    Pop-Location
}
