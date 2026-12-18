<#
.SYNOPSIS
Registers a weekly Task Scheduler task that runs the benchmark as the current Windows user.

.DESCRIPTION
The task runs scripts\windows\Run-Bench.ps1 once a week. It runs as the user who runs this
script, and only while that user is logged on (a locked screen is fine). That is on purpose:
the vendor programs keep their logins in this user's profile, and some keep them in the
Windows Credential Manager, which belongs to the user's logon session.

"Run whether user is logged on or not" would need the task to store this user's Windows
password in Task Scheduler (logon type Password). The task would then run in a session with
no desktop. Desktop apps cannot run there, and a login kept in the Credential Manager may not
open there (not tested). The other choice, "Do not store password" (logon type S4U), has no
network access according to Microsoft's task schema documentation, so the benchmark cannot
reach the vendors at all. For these reasons the default is "Run only when user is logged on".

Task settings: start as soon as possible after a missed start, wake the computer to run, run
and keep running on battery, one instance at a time, stop after 24 hours (-TimeLimitHours).
The benchmark publishes after each account, so a stop loses at most the account that was
running. Each account has its own caps in the configuration (budget.max_minutes).

Not tested on Windows: the handling of a host that is not a PowerShell console (the ISE),
of a repository at a drive root, and the time limit parameter were written without a
Windows machine.

Run it in a normal (not elevated) PowerShell window, as the Windows user that owns the
vendor logins. Several Windows users on one machine can each register their own task: the
default task name carries the user name.

.PARAMETER Day
Day of the week. Default Sunday.

.PARAMETER Time
Start time, 24-hour HH:mm, local time. Default 03:17 (not on the hour).

.PARAMETER RepoPath
The repository folder. Default: two folders above this script.

.PARAMETER TaskName
Name in Task Scheduler. Default: LLM-Subscription-Benchmark-<user name>.

.PARAMETER BracketAccount
Optional. Register a task that runs a desktop comparison ("bracket") for this account
instead of the weekly benchmark. See docs/WINDOWS_SETUP.md.

.PARAMETER TimeLimitHours
Task Scheduler stops the task after this many hours. Default 24. Choose more than the sum
of the time caps of your accounts (budget.max_minutes, plus the idle checks and waits).

.EXAMPLE
.\scripts\windows\Install-BenchTask.ps1 -Day Sunday -Time 03:17
#>
[CmdletBinding()]
param(
    [ValidateSet('Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday')]
    [string]$Day = 'Sunday',

    [ValidatePattern('^([01][0-9]|2[0-3]):[0-5][0-9]$')]
    [string]$Time = '03:17',

    [string]$RepoPath = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),

    [string]$TaskName = '',

    # The account id rule of the benchmark (shared/schema.mjs): no slash, colon or space.
    [ValidatePattern('^$|^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$')]
    [string]$BracketAccount = '',

    [ValidateRange(1, 72)]
    [int]$TimeLimitHours = 24
)

$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path -LiteralPath $RepoPath).Path
$runner = Join-Path $repo 'scripts\windows\Run-Bench.ps1'
if (-not (Test-Path -LiteralPath $runner)) {
    throw "Run-Bench.ps1 not found at $runner. Check -RepoPath."
}
if (-not (Test-Path -LiteralPath (Join-Path $repo 'bench.config.json'))) {
    Write-Warning 'bench.config.json is missing in the repository folder. Create it before the first scheduled run (docs/WINDOWS_SETUP.md).'
}

if (-not $TaskName) {
    $safeUser = $env:USERNAME -replace '[^A-Za-z0-9_.-]', '-'
    if ($BracketAccount) {
        $TaskName = 'LLM-Subscription-Bracket-{0}-{1}' -f ($BracketAccount -replace '[^A-Za-z0-9_.-]', '-'), $safeUser
    } else {
        $TaskName = "LLM-Subscription-Benchmark-$safeUser"
    }
}

# The user that runs this script, as DOMAIN\name or COMPUTER\name.
$userId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

# Use the same PowerShell that runs this script (Windows PowerShell or PowerShell 7).
# Another host (the ISE, an editor) is not a program that takes -File. The console program
# of the same edition is looked up in that case.
$shell = (Get-Process -Id $PID).Path
$shellName = [System.IO.Path]::GetFileNameWithoutExtension($shell)
if (@('powershell', 'pwsh') -notcontains $shellName) {
    $wanted = if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh.exe' } else { 'powershell.exe' }
    $found = Get-Command $wanted -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $found) {
        throw "This window is not a PowerShell console (it is $shellName), and $wanted is not on PATH. Run this script in a PowerShell console window."
    }
    $shell = $found.Source
}

# The action's argument line. Paths are quoted; the account id is limited to safe characters
# by the parameter check above.
# A path that ends in a backslash (a drive root such as D:\) would put that backslash in
# front of the closing quote, and the program would read the quote as part of the path.
# A dot after the backslash names the same folder and avoids that.
$repoArg = if ($repo.EndsWith('\')) { "$repo." } else { $repo }
$argLine = '-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "{0}" -RepoPath "{1}"' -f $runner, $repoArg
if ($BracketAccount) { $argLine += " -BracketAccount $BracketAccount" }

$at = [datetime]::ParseExact($Time, 'HH:mm', [System.Globalization.CultureInfo]::InvariantCulture)

$trigger = New-ScheduledTaskTrigger -Weekly -WeeksInterval 1 -DaysOfWeek $Day -At $at
$action = New-ScheduledTaskAction -Execute $shell -Argument $argLine -WorkingDirectory $repo
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -WakeToRun `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Hours $TimeLimitHours)

$what = if ($BracketAccount) { "desktop comparison for account $BracketAccount" } else { 'weekly subscription benchmark' }
Register-ScheduledTask -TaskName $TaskName `
    -Description "LLM subscription value benchmark: $what. Runs scripts\windows\Run-Bench.ps1 in $repo." `
    -Trigger $trigger -Action $action -Principal $principal -Settings $settings -Force | Out-Null

Write-Host "Registered task '$TaskName' for $userId, every $Day at $Time (local time)."
Write-Host 'It runs only while this user is logged on. Lock the screen instead of signing out.'
Write-Host "Task Scheduler stops a run after $TimeLimitHours hours."
Write-Host "Test it now with: Start-ScheduledTask -TaskName '$TaskName'"
Write-Host "Logs: $(Join-Path $repo 'logs')"
