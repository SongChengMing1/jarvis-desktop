param([switch]$Install)

$ErrorActionPreference = 'Stop'
$npm = (Get-Command npm.cmd).Source

Push-Location -LiteralPath $PSScriptRoot
try {
    if ($Install -or -not (Test-Path -LiteralPath 'node_modules/.bin/tauri.cmd')) {
        & $npm ci
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }

    Write-Host 'Starting the JARVIS desktop HUD in Tauri development mode.'
    & $npm run tauri -- dev
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
