$ErrorActionPreference='Stop'
$cronNode=[IO.File]::ReadAllText('D:\VEO-Local-Cron\node-executable.txt').Trim()
if(-not [IO.File]::Exists($cronNode)){throw 'Configured Node executable is missing; rerun cron:configure'}
$cronRunner=[IO.Path]::Combine($PSScriptRoot,'runner.mjs')
# The Task Scheduler action launches this PowerShell host with WindowStyle Hidden.
# Its native child inherits that hidden console; no PATH scan or second host is needed.
& $cronNode --max-old-space-size=128 $cronRunner
exit $LASTEXITCODE
