$ErrorActionPreference='Stop'
$veoNodePath=(Get-Content -LiteralPath 'D:\VEO-Production\node-executable.txt' -Raw).Trim()
$veoRuntimeScript=Join-Path $PSScriptRoot 'service.mjs'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..\..')
& $veoNodePath --max-old-space-size=128 $veoRuntimeScript
exit $LASTEXITCODE
