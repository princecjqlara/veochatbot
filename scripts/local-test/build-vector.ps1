$ErrorActionPreference = 'Stop'
$pilotTools = 'D:\VEO-Local-Test\tools'
$pilotPg = Join-Path $pilotTools 'pgsql'
$pilotVc = 'C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Tools\MSVC\14.29.30133'
$pilotSdk = 'C:\Program Files (x86)\Windows Kits\10'
$archive = Join-Path $pilotTools 'pgvector-0.8.2.zip'
if (-not (Test-Path -LiteralPath $archive)) { Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/pgvector/pgvector/archive/refs/tags/v0.8.2.zip' -OutFile $archive }
Expand-Archive -LiteralPath $archive -DestinationPath $pilotTools -Force
$env:PATH = (Join-Path $pilotVc 'bin\Hostx64\x64') + ';' + (Join-Path $pilotPg 'bin') + ';' + $env:PATH
$env:INCLUDE = @((Join-Path $pilotVc 'include'),(Join-Path $pilotSdk 'Include\10.0.22621.0\ucrt'),(Join-Path $pilotSdk 'Include\10.0.22621.0\shared'),(Join-Path $pilotSdk 'Include\10.0.22621.0\um')) -join ';'
$env:LIB = @((Join-Path $pilotVc 'lib\x64'),(Join-Path $pilotSdk 'Lib\10.0.22621.0\ucrt\x64'),(Join-Path $pilotSdk 'Lib\10.0.22621.0\um\x64'),(Join-Path $pilotPg 'lib')) -join ';'
$env:PGROOT = $pilotPg
Push-Location (Join-Path $pilotTools 'pgvector-0.8.2')
try {
    $ErrorActionPreference = 'Continue' # nmake prints its banner on stderr.
    & (Join-Path $pilotVc 'bin\Hostx64\x64\nmake.exe') /F Makefile.win
    if ($LASTEXITCODE -ne 0) { throw 'pgvector build failed' }
    & (Join-Path $pilotVc 'bin\Hostx64\x64\nmake.exe') /F Makefile.win install
    if ($LASTEXITCODE -ne 0) { throw 'pgvector installation failed' }
} finally { Pop-Location }
@{ tag = 'v0.8.2'; source = 'https://github.com/pgvector/pgvector/archive/refs/tags/v0.8.2.zip'; archive_sha256 = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash; dll_sha256 = (Get-FileHash -LiteralPath (Join-Path $pilotPg 'lib\vector.dll') -Algorithm SHA256).Hash } | ConvertTo-Json | Set-Content -LiteralPath 'D:\VEO-Local-Test\evidence\vector-build.json' -Encoding UTF8
