param([ValidateSet('Install','Start','Stop','Status','Remove')][string]$Action='Status')
$ErrorActionPreference='Stop'
$cronTaskName='VeoBot-Local-Cron'
$cronRepo=(Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$cronNode=(Get-Command node.exe).Source
$cronRunner=Join-Path $PSScriptRoot 'runner.mjs'
$cronConfig='D:\VEO-Local-Cron\config.json'
function Wait-CronRunner {
    $cronExpected=Get-Content -LiteralPath $cronConfig -Raw | ConvertFrom-Json
    for($cronAttempt=0;$cronAttempt -lt 50;$cronAttempt++){
        try{
            $cronStatus=Invoke-RestMethod -Uri 'http://127.0.0.1:35552/status' -TimeoutSec 1
            if($cronStatus.instance -eq $cronExpected.instance){return}
        }catch{}
        Start-Sleep -Milliseconds 200
    }
    throw 'Scheduled cron runner did not become ready; inspect D:\VEO-Local-Cron\status.json'
}
if($Action -eq 'Install'){
    if(-not(Test-Path -LiteralPath $cronConfig)){throw 'Run npm run cron:configure first'}
    $cronIdentity=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $cronTaskHost=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $cronArguments='-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+(Join-Path $PSScriptRoot 'run-task.ps1')+'"'
    $cronTaskAction=New-ScheduledTaskAction -Execute $cronTaskHost -Argument $cronArguments -WorkingDirectory $cronRepo
    $cronTriggers=@((New-ScheduledTaskTrigger -AtLogOn -User $cronIdentity),(New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(10) -RepetitionInterval (New-TimeSpan -Minutes 1)))
    $cronSettings=New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $cronPrincipal=New-ScheduledTaskPrincipal -UserId $cronIdentity -LogonType Interactive -RunLevel Limited
    $existingCron=Get-ScheduledTask -TaskName $cronTaskName -ErrorAction SilentlyContinue
    if($existingCron -and ($existingCron.Actions.Execute -ne $cronTaskHost -or $existingCron.Actions.Arguments -ne $cronArguments)){throw 'An existing task has a different action; refusing to overwrite it'}
    Register-ScheduledTask -TaskName $cronTaskName -Action $cronTaskAction -Trigger $cronTriggers -Settings $cronSettings -Principal $cronPrincipal -Description 'VEO local UTC schedules; fixed protected endpoints, bounded concurrency, no Vercel schedules.' -Force | Out-Null
    Start-ScheduledTask -TaskName $cronTaskName
    Wait-CronRunner
    Write-Output 'Local cron installed and started for the current Windows user. It restarts at sign-in and is checked every minute.'
}elseif($Action -eq 'Start'){
    $cronTask=Get-ScheduledTask -TaskName $cronTaskName
    $cronHost=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $expectedArgs='-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+(Join-Path $PSScriptRoot 'run-task.ps1')+'"'
    if($cronTask.Actions.Count -ne 1 -or $cronTask.Actions[0].Execute -ne $cronHost -or
       $cronTask.Actions[0].Arguments -ne $expectedArgs -or $cronTask.Actions[0].WorkingDirectory -ne $cronRepo){
        throw 'Scheduled task does not match this VEO runner'
    }
    & $cronNode (Join-Path $PSScriptRoot 'configure.mjs') --enable
    if($LASTEXITCODE -ne 0){throw 'Cron configuration failed'}
    try {
        if($cronTask.State -eq 'Disabled'){Enable-ScheduledTask -TaskName $cronTaskName | Out-Null}
        Start-ScheduledTask -TaskName $cronTaskName
        Wait-CronRunner
    } catch {
        if($cronTask.State -eq 'Disabled'){Disable-ScheduledTask -TaskName $cronTaskName | Out-Null}
        & $cronNode (Join-Path $PSScriptRoot 'control.mjs') stop
        throw
    }
}elseif($Action -eq 'Stop' -or $Action -eq 'Remove'){
    & $cronNode (Join-Path $PSScriptRoot 'control.mjs') stop
    if($LASTEXITCODE -ne 0){throw 'Cron stop failed'}
    $cronStopDeadline=(Get-Date).AddSeconds(10)
    while((Get-Date) -lt $cronStopDeadline){
        $cronTask=Get-ScheduledTask -TaskName $cronTaskName -ErrorAction SilentlyContinue
        if(-not $cronTask -or $cronTask.State -ne 'Running'){break}
        Start-Sleep -Milliseconds 200
    }
    if($Action -eq 'Remove'){Unregister-ScheduledTask -TaskName $cronTaskName -Confirm:$false}
}else{
    Get-ScheduledTask -TaskName $cronTaskName -ErrorAction SilentlyContinue | Select-Object TaskName,State
    & $cronNode (Join-Path $PSScriptRoot 'control.mjs') status
}
