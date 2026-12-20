param(
  [string]$Version = 'latest',
  [string]$InstallDir = (Join-Path (Get-Location) 'muguang-studio'),
  [string]$Proxy = ''
)

$ErrorActionPreference = 'Stop'
$owner = if ($env:MUGUANG_GITHUB_OWNER) { $env:MUGUANG_GITHUB_OWNER } else { 'zjccc1999' }
$repo = if ($env:MUGUANG_GITHUB_REPO) { $env:MUGUANG_GITHUB_REPO } else { 'muguang-studio' }
$headers = @{ Accept = 'application/vnd.github+json' }
$Proxy = if ($Proxy) { $Proxy } elseif ($env:MUGUANG_PROXY) { $env:MUGUANG_PROXY } elseif ($env:HTTPS_PROXY) { $env:HTTPS_PROXY } else { $env:HTTP_PROXY }
$token = $env:GH_TOKEN
if (-not $token -and (Get-Command gh -ErrorAction SilentlyContinue)) {
  $token = (& gh auth token 2>$null | Select-Object -First 1)
}
if ($token) { $headers.Authorization = "Bearer $token" }

$api = "https://api.github.com/repos/$owner/$repo/releases"
if ($Version -eq 'latest') { $api += '/latest' } else { $api += "/tags/$Version" }
$invoke = @{ Uri = $api; Headers = $headers; ErrorAction = 'Stop' }
if ($Proxy) { $invoke.Proxy = $Proxy }
$release = Invoke-RestMethod @invoke
$asset = $release.assets | Where-Object { $_.name -eq 'muguang-studio-windows-x64-portable.zip' } | Select-Object -First 1
$sums = $release.assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1
if (-not $asset -or -not $sums) { throw 'Release 中缺少 Windows zip 或 SHA256SUMS.txt' }

function Download-GitHubAsset([string]$AssetId, [string]$OutputPath) {
  $assetApi = "https://api.github.com/repos/$owner/$repo/releases/assets/$AssetId"
  $assetHeaders = @{ Accept = 'application/octet-stream' }
  if ($token) { $assetHeaders.Authorization = "Bearer $token" }
  $download = @{ Uri = $assetApi; OutFile = $OutputPath; Headers = $assetHeaders; ErrorAction = 'Stop'; MaximumRedirection = 0 }
  if ($Proxy) { $download.Proxy = $Proxy }
  try {
    Invoke-WebRequest @download
    return
  }
  catch {
    $response = $_.Exception.Response
    $status = if ($response) { [int]$response.StatusCode } else { 0 }
    $location = if ($response) { $response.Headers['Location'] } else { $null }
    if ($status -notin @(301, 302, 303, 307, 308) -or -not $location -or $location -notmatch '^https://') { throw }
    $redirect = @{ Uri = $location; OutFile = $OutputPath; ErrorAction = 'Stop'; MaximumRedirection = 3 }
    if ($Proxy) { $redirect.Proxy = $Proxy }
    Invoke-WebRequest @redirect
  }
}

$temp = Join-Path ([IO.Path]::GetTempPath()) ('muguang-release-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
  $archive = Join-Path $temp $asset.name
  $sumFile = Join-Path $temp 'SHA256SUMS.txt'
  Download-GitHubAsset $asset.id $archive
  Download-GitHubAsset $sums.id $sumFile
  $expected = ((Get-Content -LiteralPath $sumFile) | Where-Object { $_ -match [regex]::Escape($asset.name) } | Select-Object -First 1) -split '\s+' | Select-Object -First 1
  $actual = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected.ToLowerInvariant()) { throw "SHA256 校验失败：$actual != $expected" }
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  Expand-Archive -LiteralPath $archive -DestinationPath $temp -Force
  $extracted = Join-Path $temp 'muguang-studio-windows-x64'
  Get-ChildItem -LiteralPath $extracted -Force | Copy-Item -Destination $InstallDir -Recurse -Force
  New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir 'runtime\data'), (Join-Path $InstallDir 'runtime\storage'), (Join-Path $InstallDir 'runtime\logs'), (Join-Path $InstallDir 'runtime\run') | Out-Null
  Write-Output "安装完成：$InstallDir"
  Write-Output '双击 launch.exe 启动，已有 app\.env 不会被覆盖。'
}
finally {
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
