<#
.SYNOPSIS
Removes the scheduled task that Install-BenchTask.ps1 registered for the current user.

.PARAMETER TaskName
Name in Task Scheduler. Default: LLM-Subscription-Benchmark-<user name>. For a desktop
comparison task, pass the name that Install-BenchTask.ps1 printed.

.EXAMPLE
.\scripts\windows\Uninstall-BenchTask.ps1
#>
[CmdletBinding()]
param(
    [string]$TaskName = ''
)

$ErrorActionPreference = 'Stop'

if (-not $TaskName) {
    $TaskName = 'LLM-Subscription-Benchmark-{0}' -f ($env:USERNAME -replace '[^A-Za-z0-9_.-]', '-')
}

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
    Write-Host "No task named '$TaskName'. Nothing to remove."
    Write-Host 'List the benchmark tasks with: Get-ScheduledTask -TaskName "LLM-Subscription-*"'
    exit 0
}
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "Removed task '$TaskName'. Result files and logs in the repository folder are kept."
