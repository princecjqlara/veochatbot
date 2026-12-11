$ErrorActionPreference='Stop'
$cronNode=[IO.File]::ReadAllText('D:\VEO-Local-Cron\node-executable.txt').Trim()
if(-not [IO.File]::Exists($cronNode)){throw 'Configured Node executable is missing; rerun cron:configure'}
$cronRunner=[IO.Path]::Combine($PSScriptRoot,'runner.mjs')
# Give Node its own hidden process instead of inheriting Task Scheduler's
# console handles. Keep diagnostics in the existing private runtime directory.
$cronWorkingDirectory=[IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot,'..\..'))
$cronChild=Start-Process -FilePath $cronNode -ArgumentList @('--max-old-space-size=128',('"'+$cronRunner+'"')) -WorkingDirectory $cronWorkingDirectory -WindowStyle Hidden -PassThru -RedirectStandardOutput 'D:\VEO-Local-Cron\runner-stdout.log' -RedirectStandardError 'D:\VEO-Local-Cron\runner-stderr.log'
$cronChild.WaitForExit()
exit $cronChild.ExitCode
