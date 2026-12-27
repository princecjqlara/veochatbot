$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
Set-Location -LiteralPath $project
$env:NODE_EXTRA_CA_CERTS = (Resolve-Path -LiteralPath '.vercel/veo-supabase-public-roots.crt').Path
$log = Join-Path $env:LOCALAPPDATA 'VEO-Recovery/live-offload.log'
$node = (Get-Command node.exe).Source
# Append only validated aggregate status. Never forward driver error bodies.
$ErrorActionPreference = 'Continue'
& $node --env-file=.env.local --env-file=.env.shard03.local scripts/offload-live-history.mjs auto 1500 4 2>&1 |
    ForEach-Object {
        $line = "$_"
        if ($line.StartsWith('{"mode":"auto"')) {
            Add-Content -LiteralPath $log -Value ("{0:o} {1}" -f [DateTime]::UtcNow, $line)
        }
    }
$code = $LASTEXITCODE
if ($code -ne 0) { Add-Content -LiteralPath $log -Value ("{0:o} worker exit {1}" -f [DateTime]::UtcNow, $code) }
exit $code
