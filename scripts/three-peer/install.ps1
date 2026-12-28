[CmdletBinding(SupportsShouldProcess)]
param()

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$worker = Join-Path $PSScriptRoot 'run.ps1'
$hostPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$node = Get-Command -Name node.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
foreach ($path in @($hostPath, $worker, $node, (Join-Path $PSScriptRoot 'auto.mjs'),
        (Join-Path $project '.env.local'), (Join-Path $project '.vercel\veo-supabase-public-roots.crt'))) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Missing task dependency: $path"
    }
}

$taskName = 'VEO-Three-Peer-Plan'
if (Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -eq $taskName }) {
    throw 'A task named VEO-Three-Peer-Plan already exists. No changes made.'
}

$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $worker + '"'
$action = New-ScheduledTaskAction -Execute $hostPath -Argument $arguments -WorkingDirectory $project
$trigger = New-ScheduledTaskTrigger -Daily -At (Get-Date).Date.AddHours(4).AddMinutes(11)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 6) `
    -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 15)
$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) `
    -LogonType Interactive -RunLevel Limited

if ($PSCmdlet.ShouldProcess($taskName, 'Register daily read-only three-peer planning task')) {
    Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Description 'Measure three database peers and prepare a local placement proposal.' |
        Select-Object TaskName, State
}
