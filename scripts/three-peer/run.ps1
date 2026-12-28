$ErrorActionPreference = 'Stop'
try {
    $project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
    Set-Location -LiteralPath $project
    $env:NODE_EXTRA_CA_CERTS = (Resolve-Path -LiteralPath '.vercel\veo-supabase-public-roots.crt').Path
    $node = Get-Command -Name node.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
    if (-not (Test-Path -LiteralPath '.env.local' -PathType Leaf) -or
        -not (Test-Path -LiteralPath 'scripts/three-peer/auto.mjs' -PathType Leaf) -or
        -not (Test-Path -LiteralPath $env:NODE_EXTRA_CA_CERTS -PathType Leaf)) {
        exit 1
    }
    # The planner owns its status file. Keep native output out of scheduler logs.
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 1
    & $node --env-file=.env.local scripts/three-peer/auto.mjs *> $null
    exit $global:LASTEXITCODE
} catch {
    exit 1
}
