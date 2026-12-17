<#
.SYNOPSIS
What the scheduled task runs: update the checkout, run the benchmark, keep a log.

.DESCRIPTION
1. git pull --ff-only on the main branch. A failed pull is logged and the run goes on with
   the code already in the folder.
2. node bench/cli.mjs run --all --scheduled (or "bracket --account <id>" with -BracketAccount).
   The benchmark writes and pushes the result files itself, with this machine's git login.
3. Appends all output to logs\bench-<yyyy-MM-dd>.log and keeps the newest 20 log files.
4. Exits with the benchmark's exit code, so Task Scheduler shows it as "Last Run Result".

This script holds no secrets. Logins stay with the vendor programs and with git.
#>
[CmdletBinding()]
param(
    [string]$RepoPath = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),
    [string]$Branch = 'main',
    # The account id rule of the benchmark (shared/schema.mjs): no slash, colon or space.
    [ValidatePattern('^$|^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$')]
    [string]$BracketAccount = '',
    [ValidateRange(1, 1000)]
    [int]$KeepLogs = 20
)

# Native programs write progress to stderr. With "Stop", Windows PowerShell would treat that
# as a failure, so errors are checked through exit codes instead.
$ErrorActionPreference = 'Continue'

$repo = (Resolve-Path -LiteralPath $RepoPath).Path
Set-Location -LiteralPath $repo
$logDir = Join-Path $repo 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir ('bench-{0}.log' -f (Get-Date -Format 'yyyy-MM-dd'))

function Write-Log([string]$Message) {
    $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:sszzz'), $Message
    Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

# Run a program with an argument array (no command string) and append its output to the log.
function Invoke-Logged([string]$Program, [string[]]$Arguments) {
    Write-Log ("> {0} {1}" -f $Program, ($Arguments -join ' '))
    & $Program @Arguments 2>&1 | ForEach-Object { "$_" } | Add-Content -LiteralPath $log -Encoding UTF8
    return $LASTEXITCODE
}

Write-Log "start, user $env:USERNAME, folder $repo"

foreach ($tool in 'git', 'node') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        Write-Log "$tool is not on PATH for this user. Install it (docs/WINDOWS_SETUP.md) and sign out and in again."
        exit 1
    }
}

$current = (& git rev-parse --abbrev-ref HEAD 2>$null)
if ($current -ne $Branch) {
    Write-Log "the checkout is on branch '$current', not '$Branch'. Not pulling. Results will be written but not pushed."
} else {
    $pull = Invoke-Logged 'git' @('pull', '--ff-only', 'origin', $Branch)
    if ($pull -ne 0) { Write-Log "git pull failed (exit $pull). Running with the code already in the folder." }
}

if ($BracketAccount) {
    $benchArgs = @('bench/cli.mjs', 'bracket', '--account', $BracketAccount)
} else {
    $benchArgs = @('bench/cli.mjs', 'run', '--all', '--scheduled')
}
$code = Invoke-Logged 'node' $benchArgs
if ($null -eq $code) { $code = 1 }
Write-Log "end, exit code $code"

Get-ChildItem -LiteralPath $logDir -Filter 'bench-*.log' |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip $KeepLogs |
    Remove-Item -Force -ErrorAction SilentlyContinue

exit $code
