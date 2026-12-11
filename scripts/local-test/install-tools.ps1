$ErrorActionPreference = 'Stop'
$pilotRoot = 'D:\VEO-Local-Test'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$inventory = Get-Content -LiteralPath (Join-Path $pilotRoot 'evidence\source-inventory.json') -Raw | ConvertFrom-Json
if (-not $inventory.passed -or [math]::Floor($inventory.version.number / 10000) -ne 17) { throw 'A verified PostgreSQL 17 inventory is required' }
$sourceTools = Join-Path $repoRoot '.vercel\physical-reclaim-20261202\tools\pgsql'
$targetTools = Join-Path $pilotRoot 'tools\pgsql'
if (-not (Test-Path -LiteralPath $targetTools)) {
    New-Item -ItemType Directory -Path (Join-Path $pilotRoot 'tools') -Force | Out-Null
    Copy-Item -LiteralPath $sourceTools -Destination $targetTools -Recurse
}
$release = Invoke-RestMethod -Uri 'https://api.github.com/repos/PostgREST/postgrest/releases/tags/v16.6'
$asset = $release.assets | Where-Object { $_.name -eq 'postgrest-v16.6-windows-x86-64.zip' }
$expected = '77c9e51d7c177a8e1a1e7399f1c43ebecd4c0a895c231b58a3e524a87df115ea'
if ($asset.digest -ne ('sha256:' + $expected)) { throw 'Release checksum differs from pinned asset' }
$zip = Join-Path $pilotRoot 'tools\postgrest.zip'
if (-not (Test-Path -LiteralPath $zip)) { Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $zip }
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) { throw 'PostgREST download checksum differs' }
Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $pilotRoot 'tools\postgrest') -Force
@{ postgrest = $asset.browser_download_url; sha256 = $expected; postgres_source = $sourceTools; postgres_version = (& (Join-Path $targetTools 'bin\postgres.exe') --version) } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $pilotRoot 'evidence\tools.json') -Encoding UTF8
Write-Output 'Portable PostgreSQL 17 and verified PostgREST 16.6 installed inside D:\VEO-Local-Test'
