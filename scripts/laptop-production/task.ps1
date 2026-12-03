param([ValidateSet('Install','Start','Stop','Status')][string]$Action='Status')
$ErrorActionPreference='Stop'
$veoTaskName='VeoBot-Laptop-Backend'
$veoTaskHost=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$veoRepo=(Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$veoTaskArgs='-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+(Join-Path $PSScriptRoot 'run-task.ps1')+'"'
$veoNode=(Get-Command node.exe).Source
if($Action -eq 'Install'){
    $veoConfig=Get-Content -LiteralPath 'D:\VEO-Production\runtime-config.json' -Raw | ConvertFrom-Json
    if($veoConfig.phase -ne 'production'){throw 'Service installation requires an accepted production runtime'}
    $veoNode | Set-Content -LiteralPath 'D:\VEO-Production\node-executable.txt' -Encoding UTF8
    $veoIdentity=[Security.Principal.WindowsIdentity]::GetCurrent().Name
    $veoExisting=Get-ScheduledTask -TaskName $veoTaskName -ErrorAction SilentlyContinue
    if($veoExisting -and ($veoExisting.Actions.Execute -ne $veoTaskHost -or $veoExisting.Actions.Arguments -ne $veoTaskArgs)){throw 'Existing backend task has a different action'}
    $veoTaskAction=New-ScheduledTaskAction -Execute $veoTaskHost -Argument $veoTaskArgs -WorkingDirectory $veoRepo
    $veoTriggers=@((New-ScheduledTaskTrigger -AtLogOn -User $veoIdentity),(New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(10) -RepetitionInterval (New-TimeSpan -Minutes 1)))
    $veoSettings=New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $veoPrincipal=New-ScheduledTaskPrincipal -UserId $veoIdentity -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $veoTaskName -Action $veoTaskAction -Trigger $veoTriggers -Settings $veoSettings -Principal $veoPrincipal -Description 'VEO private laptop database, application, storage and realtime supervisor.' -Force | Out-Null
    Start-ScheduledTask -TaskName $veoTaskName
}elseif($Action -eq 'Start'){
    Start-ScheduledTask -TaskName $veoTaskName
}elseif($Action -eq 'Stop'){
    & $veoNode (Join-Path $PSScriptRoot 'control.mjs') stop
    if($LASTEXITCODE -ne 0){throw 'Backend stop failed'}
}else{
    Get-ScheduledTask -TaskName $veoTaskName -ErrorAction SilentlyContinue | Select-Object TaskName,State
    & $veoNode (Join-Path $PSScriptRoot 'control.mjs') status
}
