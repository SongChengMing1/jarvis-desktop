param(
  [switch]$AllowUnconfiguredOAuth
)

$ErrorActionPreference = 'Stop'
$appDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$envFile = Join-Path $appDir '.env.packaging.local'

if (Test-Path $envFile) {
  Get-Content -Path $envFile -Encoding UTF8 | ForEach-Object {
    $line = $_.Trim()
    if (-not $line -or $line.StartsWith('#')) { return }
    $idx = $line.IndexOf('=')
    if ($idx -le 0) { return }
    $key = $line.Substring(0, $idx).Trim()
    $val = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
    if ($key -in @('JARVIS_GOOGLE_OAUTH_CLIENT_ID', 'JARVIS_GOOGLE_OAUTH_CLIENT_SECRET') -and $val) {
      if (-not (Get-Item -Path "Env:$key" -ErrorAction SilentlyContinue)?.Value) {
        Set-Item -Path "Env:$key" -Value $val
      }
    }
  }
}

$hasId = -not [string]::IsNullOrWhiteSpace($env:JARVIS_GOOGLE_OAUTH_CLIENT_ID)
$hasSecret = -not [string]::IsNullOrWhiteSpace($env:JARVIS_GOOGLE_OAUTH_CLIENT_SECRET)

if ($hasId -and $hasSecret) {
  Write-Host '[bundle] 内置 Google OAuth 桌面客户端：已注入' -ForegroundColor Green
} elseif ($AllowUnconfiguredOAuth) {
  Write-Warning '[bundle] 未配置内置 Google OAuth 凭据，打包产物将在新电脑要求手动导入凭据。'
} else {
  Write-Error (
    "未检测到 JARVIS_GOOGLE_OAUTH_CLIENT_ID / JARVIS_GOOGLE_OAUTH_CLIENT_SECRET。`n" +
    "请复制 .env.example 为 .env.packaging.local 并填入 Google Desktop OAuth 凭据（或在终端中设置环境变量）；`n" +
    "如确实需要无内置凭据测试包，请追加参数 -AllowUnconfiguredOAuth。"
  )
  exit 1
}

Push-Location $appDir
try {
  npm run bundle:windows
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  $nsisDir = Join-Path $appDir 'src-tauri\target\x86_64-pc-windows-msvc\release\bundle\nsis'
  $installers = Get-ChildItem -Path $nsisDir -Filter '*-setup.exe' -ErrorAction SilentlyContinue
  if ($installers) {
    $sumLines = foreach ($file in $installers) {
      $hash = (Get-FileHash -Path $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
      "$hash  $($file.Name)"
    }
    $sumPath = Join-Path $nsisDir 'SHA256SUMS.txt'
    $sumLines | Set-Content -Path $sumPath -Encoding UTF8
    Write-Host "[bundle] 安装包与校验和已生成：$nsisDir" -ForegroundColor Cyan
    $sumLines | ForEach-Object { Write-Host "  $_" }
  }
} finally {
  Pop-Location
}
