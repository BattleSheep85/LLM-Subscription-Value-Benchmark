# Windows setup

This page sets up a Windows virtual machine that runs the benchmark once a week by itself. The benchmark runs on your own machine because it needs the vendor programs, logged in to your subscriptions. GitHub only tests the code, builds the site and watches for missing results.

Scripts on this page were written without access to a Windows machine. They were not executed before release. Report anything that fails.

## 1. Install Node.js and git

1. Install Node.js 22 or later from nodejs.org. Check in a new PowerShell window: `node --version`.
2. Install Git for Windows. Check: `git --version`.
3. Set your git name and e-mail for commits, and make sure `git push` to the repository works from this machine without a prompt. The benchmark pushes result files with this login.

For the push login, GitHub offers two narrow choices: a deploy key with write access to this one repository, or a fine-grained personal access token limited to this repository with "Contents: write". A deploy key has no expiry date. A fine-grained token expires (at most 366 days, unless you choose no expiry), and then publishing stops while runs go on. The watchdog (section 9) notices that.

## 2. Clone the repository

```powershell
git clone https://github.com/<owner>/LLM-Subscription-Value-Benchmark.git C:\bench\LLM-Subscription-Value-Benchmark
cd C:\bench\LLM-Subscription-Value-Benchmark
npm test
```

Use a path without spaces. Keep the checkout on branch `main`: the scheduled script pulls `main` and the benchmark pushes to it.

## 3. Install the vendor programs

Install each vendor's command-line program as that vendor documents it, as the Windows user that runs the benchmark. The Antigravity CLI README gives this PowerShell install line: `irm https://antigravity.google/cli/install.ps1 | iex`. Use the vendor's own, unmodified program. The benchmark never reads credential files or keyrings; it only runs the program.

## 4. One login per account

Each account in `bench.config.json` is one plan login. The way to keep two logins apart differs by program. Each adapter's header comment and `docs/CONFIG.md` describe it.

### Claude Code: one folder per account

Give each Claude account its own folder through `config_dir`. The adapter passes it to the program as `CLAUDE_CONFIG_DIR`. Keep these folders outside the repository.

```powershell
mkdir C:\llm-bench-homes\claude-plan-a
$env:CLAUDE_CONFIG_DIR = 'C:\llm-bench-homes\claude-plan-a'
claude
```

Sign in with that account's subscription inside the program (`/login`), then close it. Repeat with a second folder for a second account. Then set `"config_dir": "C:/llm-bench-homes/claude-plan-a"` on the account. Not verified on Windows: that the login is kept inside that folder and not somewhere shared. `node bench/cli.mjs doctor` shows which login each account uses; check that two accounts do not show the same plan state.

### Codex CLI: one folder per account

Same idea with `config_dir`, which the adapter passes as `CODEX_HOME`. The folder must exist.

### Antigravity CLI: one Windows user per Google account

The Antigravity CLI keeps its settings under `~/.gemini` in the user's profile and its login in the operating system keyring (on Windows, the Credential Manager), with a file fallback. Its changelog names no variable that moves the configuration folder. So one Windows user holds one Google login. For a second Google account, create a second Windows user on the same machine, sign in as that user, clone the repository again under that user, and set up a separate `bench.config.json` and scheduled task there. The default task name carries the Windows user name, so the tasks do not collide.

Not verified: the exact place of the token file used by the fallback; that two Windows users on one machine keep fully separate Antigravity logins; that a scheduled task in a locked session can read the Credential Manager login. Run `agy login --status` (exit code 0 when signed in) and `node bench/cli.mjs doctor` as each user to check.

The benchmark runs one account at a time on a machine (it holds a lock in the temporary folder of the user). Two Windows users with tasks at the same time could still overlap; give them different days or hours.

## 5. Configuration

```powershell
copy config.example.json bench.config.json
notepad bench.config.json
```

Set `submitter` to your GitHub login. A pull request check accepts result files only under `data/results/<your login>/`. Add one account per login. Set `"git": { "publish": true }` when you want results pushed. `docs/CONFIG.md` describes every key.

## 6. Turn off paid overage on every test account

Each vendor lets a plan continue past its limit on paid credits. If that is on, a run near the limit can bill money, and the meter reading is wrong. Turn it off on every account you measure, in the vendor's own settings:

- Claude: usage credits (earlier name: extra usage). `/usage-credits` in Claude Code opens the claude.ai usage settings, where you can turn them off.
- Antigravity: the AI credits setting (`Use AI Credits` in the CLI's `/config`; "Enable AI credit overages" in the plan text).
- ChatGPT and Codex: credits bought under Settings, Usage. Turn off auto-reload where your plan offers it.

The benchmark also stops when a run reaches its budget, and an adapter reports billing as unknown when it cannot show that the subscription paid. Turning overage off is still your job.

## 7. Check, then one manual run

```powershell
node bench/cli.mjs doctor
node bench/cli.mjs run --all --dry-run
node bench/cli.mjs run --all
```

`doctor` checks each login, the billing mode and the meter. Fix everything it reports. The dry run uses no allowance. The last command is a real run; it takes a while and writes files under `data/results/`.

## 8. Install the scheduled task

In a normal (not elevated) PowerShell window, as the user that owns the logins:

```powershell
.\scripts\windows\Install-BenchTask.ps1 -Day Sunday -Time 03:17
Start-ScheduledTask -TaskName "LLM-Subscription-Benchmark-$env:USERNAME"
```

The task runs `scripts\windows\Run-Bench.ps1`, which pulls `main` (fast-forward only), runs `node bench/cli.mjs run --all --scheduled`, appends the output to `logs\bench-<date>.log`, keeps the newest 20 logs and returns the benchmark's exit code. Task Scheduler shows that code as "Last Run Result".

Task settings: start as soon as possible after a missed start (Windows waits about 10 minutes first), wake the computer, run on battery, one instance at a time, stop after 6 hours.

The task runs only while you are logged on. Lock the screen; do not sign out. The other mode, "Run whether user is logged on or not", would store your Windows password in Task Scheduler and run without a desktop session. Desktop apps cannot run there, and a login kept in the Credential Manager may not open. The "do not store password" variant has no network access. That is why the script does not use either.

To remove the task: `.\scripts\windows\Uninstall-BenchTask.ps1`.

If PowerShell refuses to run the scripts, run them with `powershell -ExecutionPolicy RemoteSigned -File <script>` or change the policy for your user. The task itself starts PowerShell with `-ExecutionPolicy RemoteSigned`.

## 9. Keep the machine awake and its clock right

- Set the virtual machine never to sleep while plugged in (Settings, System, Power). "Wake the computer" can only wake the guest. If the Linux host is off or asleep, the guest does not exist. Keep the host on at the scheduled time, or have it wake itself (a systemd timer with `WakeSystem=true` runs only in the system service manager).
- Keep the clock synced (Settings, Time and language, Date and time, Sync now). Result files carry timestamps, and the meter windows reset by the vendor's clock.
- Results are checked from GitHub every day by `.github/workflows/watchdog.yml`. When an account has no result for 9 days, or only skipped or failed runs for more than 14 days, it opens one issue that names the account and lists what to check. It closes the issue when results arrive again.

## 10. When a login expires

The run for that account ends as `skipped_auth` and the result file says so. The watchdog issue lists it after two weeks; the log on the machine shows it at once.

1. Log in to Windows as the user that runs the task.
2. Sign in again with the vendor's program (for Claude, with `CLAUDE_CONFIG_DIR` set to the account's folder, as in section 4).
3. Run `node bench/cli.mjs doctor`.
4. Run `node bench/cli.mjs run --account <id>` once, or wait for the next scheduled run.

## 11. Desktop comparison (bracket mode)

A desktop app is not driven from a script here, because that would mean automating its user interface. Instead, `node bench/cli.mjs bracket --account <id>` reads the plan meter, prepares a work folder, waits while the app does the task, then reads the meter again. The app's own scheduler can start the task, so this also runs unattended.

The work folder is `<work_dir>\desktop\<account id>\<task>`, with `work_dir` from `bench.config.json` (`docs/CONFIG.md`). Bracket resets it before each run and prints the prompt. It waits up to `desktop.wait_minutes` (default 30) after its idle check for activity in that folder, and stops when the folder has been quiet for 90 seconds.

### Pairing with the app's own scheduled task

1. Register a second Windows task for the bracket, at a time when the weekly benchmark does not run:

   ```powershell
   .\scripts\windows\Install-BenchTask.ps1 -BracketAccount claude-plan-a -Day Wednesday -Time 03:17
   ```

2. In the desktop app, create a scheduled task in the same work folder, with the prompt that bracket prints, weekly on the same day, 20 minutes after the bracket task. The bracket first checks for 5 to 15 minutes that the account is idle (default `idle` settings), and the app's task must not start during that check.
3. Set `desktop.wait_minutes` to 45 or more for that account, so the wait covers the 20-minute gap and the app's run.

What is verified about Claude Desktop local scheduled tasks (code.claude.com, desktop scheduled tasks page): they need Claude Desktop 1.1.5368 or later; a local task "only fires while the app is open and your computer is awake"; schedules include "Weekly" and a custom cron expression of at most once per hour in the form; each task starts a few minutes after its time, by a fixed offset; "If your computer sleeps through a scheduled time, the run is skipped", and Desktop makes one catch-up run for the most recent missed time; each run is a fresh session; a run stalled on a permission prompt waits until you answer it in that session, so allow file edits in that folder for the task; "If a task's model requires usage credits on your plan, Desktop can skip its runs". Keep the app open and signed in to the same account as the command-line login in `config_dir`.

Cloud scheduled tasks and Cowork scheduled tasks run on the vendor's servers, not in this folder, so bracket cannot see them. Use a local task.

The Antigravity desktop app has a scheduler that its changelog calls Automations (earlier name: Scheduled Tasks). Its documentation could not be opened when this page was written, so how it picks a folder, what happens to missed runs and whether it needs the app open are not verified. The ChatGPT and Codex desktop app has scheduled tasks too; its page could not be opened either. Pair them the same way and check the app's own documentation first. Without an app scheduler, run `node bench/cli.mjs bracket --account <id> --interactive`, start the task in the app by hand and press Enter when it is done.

A desktop unit records billing as `unknown`: the meter is read through the command-line program, and nothing shows how the app itself was billed.

## Linux and macOS

`scripts/unix/install-cron.sh [day 0-6] [HH:MM]` adds a weekly crontab line that runs `scripts/unix/run-bench.sh`, which does the same as `Run-Bench.ps1`. `install-cron.sh --remove` takes it out. cron skips a run when the computer sleeps or is off. On a laptop, a systemd user timer with `Persistent=true` or a macOS launchd agent with `StartCalendarInterval` catches up on missed runs instead; neither is set up by these scripts.
