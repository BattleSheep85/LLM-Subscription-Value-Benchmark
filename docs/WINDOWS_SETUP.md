# Windows setup

This page sets up a Windows virtual machine that runs the benchmark once a week by itself. The benchmark runs on your own machine because it needs the vendor programs, logged in to your subscriptions. GitHub only tests the code, builds the site and watches for missing results.

The author of the scripts on this page had no Windows machine. Nobody ran them before release. Report anything that fails.

## 1. Install Node.js and git

1. Install Node.js 22 or later from nodejs.org. Check in a new PowerShell window: `node --version`.

2. Install Git for Windows. Check: `git --version`.

3. Set your git name and e-mail for commits. Make sure that `git push` to the repository works from this machine without a prompt. The benchmark pushes result files with this login.

For the push login, GitHub offers two narrow choices. One is a deploy key with write access to this one repository. The other is a fine-grained personal access token, limited to this repository, with "Contents: write".

A deploy key has no expiry date. A fine-grained token expires (at most 366 days, unless you choose no expiry). After that, publishing stops while runs go on. The watchdog (section 9) notices that.

## 2. Clone the repository

```powershell
git clone https://github.com/<owner>/LLM-Subscription-Value-Benchmark.git C:\bench\LLM-Subscription-Value-Benchmark
cd C:\bench\LLM-Subscription-Value-Benchmark
npm test
```

Use a path without spaces. Keep the checkout on branch `main`: the scheduled script pulls `main` and the benchmark pushes to it.

## 3. Install the vendor programs

Install the command-line program of each vendor as that vendor documents it, as the Windows user that runs the benchmark. The Antigravity CLI README gives this PowerShell install line: `irm https://antigravity.google/cli/install.ps1 | iex` (README.md in https://github.com/google-antigravity/antigravity-cli at commit d7df0f3, read 2026-12-17). Use the unmodified program of the vendor itself. The benchmark never reads credential files or keyrings. It only runs the program.

## 4. One login per account

Each account in `bench.config.json` is one plan login. The way to keep two logins apart differs by program. The header comment of each adapter and `docs/CONFIG.md` describe it.

### Claude Code: one folder per account

Give each Claude account its own folder through `config_dir`. The adapter passes it to the program as `CLAUDE_CONFIG_DIR`. Keep these folders outside the repository.

```powershell
mkdir C:\llm-bench-homes\claude-plan-a
$env:CLAUDE_CONFIG_DIR = 'C:\llm-bench-homes\claude-plan-a'
claude
```

Sign in with the subscription of that account inside the program (`/login`), then close it. Repeat with a second folder for a second account. Then set `"config_dir": "C:/llm-bench-homes/claude-plan-a"` on the account. Nobody verified on Windows that the program keeps the login inside that folder and not somewhere shared. `node bench/cli.mjs doctor` shows which login each account uses. Check that two accounts do not show the same plan state.

### Codex CLI: one folder per account

Same idea with `config_dir`, which the adapter passes as `CODEX_HOME`. The folder must exist.

### Antigravity CLI: one Windows user per Google account

The Antigravity CLI keeps its settings under `~/.gemini` in the profile of the user. It keeps its login in the operating system keyring (on Windows, the Credential Manager), with a file fallback. Its changelog names no variable that moves the configuration folder (CHANGELOG.md in https://github.com/google-antigravity/antigravity-cli at commit d7df0f3, version 1.5.32, read 2026-12-17). So one Windows user holds one Google login.

For a second Google account, create a second Windows user on the same machine and sign in as that user. Clone the repository again under that user, and set up a separate `bench.config.json` and scheduled task there. The default task name carries the Windows user name, so the tasks do not collide.

Nobody verified these points: the exact place of the token file that the fallback uses, that two Windows users on one machine keep fully separate Antigravity logins, and that a scheduled task in a locked session can read the Credential Manager login. To check, run `agy login --status` (exit code 0 when signed in) and `node bench/cli.mjs doctor` as each user.

The benchmark runs one account at a time on a machine (it holds a lock in the temporary folder of the user). Two Windows users with tasks at the same time could still overlap. Give them different days or hours.

## 5. Configuration

```powershell
copy config.example.json bench.config.json
notepad bench.config.json
```

Set `submitter` to your GitHub login. A pull request check accepts result files only under `data/results/<your login>/`. Add one account per login. Set `"git": { "publish": true }` when you want results pushed. `docs/CONFIG.md` describes every key.

## 6. Turn off paid overage on every test account

Each vendor lets a plan continue past its limit on paid credits. If that is on, a run near the limit can bill money, and the meter reading is wrong. A scheduled run has nobody to ask. Anthropic says of the non-interactive mode: "Claude Code never asks for consent. When a Fable request there would bill to usage credits, Claude Code bills it without asking." (https://code.claude.com/docs/en/model-config#fable-and-usage-credits, read 2026-12-17). Turn paid overage off on every account you measure, in the settings of the vendor itself:

- Claude: usage credits (earlier name: extra usage). `/usage-credits` in Claude Code opens the claude.ai usage settings. There you can turn them off.

- Antigravity: the AI credits setting. In the CLI it is `Use AI Credits` in `/config`. The plan text calls it "Enable AI credit overages".

- ChatGPT and Codex: credits bought under Settings, Usage. Turn off auto-reload where your plan offers it. These names come from a search summary. Nobody verified them.

The benchmark has three guards of its own. A run stops when it reaches its budget, and it stops when any window shows 85 percent used. A run does not start while the harness shows that paid overage is switched on. The Claude Code adapter can see that state, and the Antigravity adapter can see the AI credits setting. The Codex adapter can see only a credit balance that falls, which is after the fact. `doctor` reports what each adapter sees. Turning overage off is still your job.

If you must keep overage on, set `"allow_overage_enabled": true` on the account. The run then starts, and it stops after the first task that used paid overage. That task can cost money.

## 7. Check, then one manual run

```powershell
node bench/cli.mjs doctor
node bench/cli.mjs run --all --dry-run
node bench/cli.mjs run --all
```

`doctor` checks each login, the billing mode and the meter. Fix everything it reports. The dry run does the tasks, so it uses plan allowance, but it writes and publishes no result file. The last command is a real run. It takes a while and writes files under `data/results/`.

## 8. Install the scheduled task

In a normal (not elevated) PowerShell window, as the user that owns the logins:

```powershell
.\scripts\windows\Install-BenchTask.ps1 -Day Sunday -Time 03:17
Start-ScheduledTask -TaskName "LLM-Subscription-Benchmark-$env:USERNAME"
```

The task runs `scripts\windows\Run-Bench.ps1`. That script pulls `main` (fast-forward only) and runs `node bench/cli.mjs run --all --scheduled`. It appends the output to `logs\bench-<date>.log`, keeps the newest 20 logs and returns the exit code of the benchmark. Task Scheduler shows that code as "Last Run Result".

Task settings: start as soon as possible after a missed start (Windows waits about 10 minutes first). Also: wake the computer, run on battery, one instance at a time, stop after 6 hours.

The task runs only while you are logged on. Lock the screen, but do not sign out. The other mode, "Run whether user is logged on or not", would store your Windows password in Task Scheduler. It would also run without a desktop session.

Desktop apps cannot run there, and a login kept in the Credential Manager may not open. The "do not store password" variant has no network access. That is why the script does not use either.

To remove the task: `.\scripts\windows\Uninstall-BenchTask.ps1`.

If PowerShell refuses to run the scripts, run them with `powershell -ExecutionPolicy RemoteSigned -File <script>` or change the policy for your user. The task itself starts PowerShell with `-ExecutionPolicy RemoteSigned`.

## 9. Keep the machine awake and its clock right

- Set the virtual machine never to sleep while plugged in (Settings, System, Power). "Wake the computer" can only wake the guest. If the Linux host is off or asleep, the guest does not exist. Keep the host on at the scheduled time, or have it wake itself. A systemd timer with `WakeSystem=true` does this, but only in the system service manager.

- Keep the clock synced (Settings, Time and language, Date and time, Sync now). Result files carry timestamps, and the meter windows reset by the clock of the vendor.

- The workflow `.github/workflows/watchdog.yml` checks the results from GitHub every day. It acts when an account has no result for 9 days, or only skipped or failed runs for more than 14 days. Then it opens one issue that names the account and lists what to check. It closes the issue when results arrive again.

## 10. When a login expires

The run for that account ends as `skipped_auth` and the result file says so. The watchdog issue lists it after two weeks. The log on the machine shows it at once.

1. Log in to Windows as the user that runs the task.
2. Sign in again with the program of the vendor (for Claude, with `CLAUDE_CONFIG_DIR` set to the folder of the account, as in section 4).
3. Run `node bench/cli.mjs doctor`.
4. Run `node bench/cli.mjs run --account <id>` once, or wait for the next scheduled run.

## 11. Desktop comparison (bracket mode)

The scripts here do not drive a desktop app, because that would mean automating its user interface. Instead, `node bench/cli.mjs bracket --account <id>` reads the plan meter and prepares a work folder. Then it waits while the app does the task, and reads the meter again. The scheduler of the app itself can start the task, so this also runs unattended.

The work folder is `<work_dir>\desktop\<account id>\<task>`, with `work_dir` from `bench.config.json` (`docs/CONFIG.md`). Bracket resets it before each run and prints the prompt. After its idle check, it waits up to `desktop.wait_minutes` (default 30) for activity in that folder. It stops when the folder stays quiet for 90 seconds.

### Pairing with the scheduled task of the app

1. Register a second Windows task for the bracket, at a time when the weekly benchmark does not run:

   ```powershell
   .\scripts\windows\Install-BenchTask.ps1 -BracketAccount claude-plan-a -Day Wednesday -Time 03:17
   ```

2. In the desktop app, create a scheduled task in the same work folder, with the prompt that bracket prints. Set it to weekly on the same day, 20 minutes after the bracket task. The bracket first checks for 5 to 15 minutes that the account is idle (default `idle` settings). The task of the app must not start during that check.
3. Set `desktop.wait_minutes` to 45 or more for that account, so the wait covers the 20-minute gap and the run of the app.

These facts about Claude Desktop local scheduled tasks are verified (https://code.claude.com/docs/en/desktop-scheduled-tasks.md, read 2026-12-17):

- They need Claude Desktop 1.1.5368 or later.

- A local task "only fires while the app is open and your computer is awake".

- Schedules include "Weekly", and a custom cron expression of at most once per hour in the form.

- Each task starts a few minutes after its time, by a fixed offset.
- "If your computer sleeps through a scheduled time, the run is skipped". Desktop makes one catch-up run for the most recent missed time.
- Each run is a fresh session.

- A run stalled on a permission prompt waits until you answer it in that session. So allow file edits in that folder for the task.
- "If a task's model requires usage credits on your plan, Desktop can skip its runs".

Keep the app open and signed in to the same account as the command-line login in `config_dir`.

Cloud scheduled tasks and Cowork scheduled tasks run on the servers of the vendor, not in this folder, so bracket cannot see them. Use a local task.

A search summary says that the Antigravity desktop app has a scheduler that its changelog calls Automations (earlier name: Scheduled Tasks). Nobody verified this. Nobody could open its documentation when this page was written. So how it picks a folder, what happens to missed runs and whether it needs the app open are not verified.

The ChatGPT and Codex desktop app has scheduled tasks too. Nobody could open its page (https://developers.openai.com/codex/app/automations) either. Pair them the same way and check the documentation of the app first. Without an app scheduler, run `node bench/cli.mjs bracket --account <id> --interactive`. Then start the task in the app by hand and press Enter at the end.

A desktop unit records billing as `unknown`. The benchmark reads the meter through the command-line program, and nothing shows how the vendor billed the app itself.

## Linux and macOS

`scripts/unix/install-cron.sh [day 0-6] [HH:MM]` adds a weekly crontab line that runs `scripts/unix/run-bench.sh`. That script does the same as `Run-Bench.ps1`. `install-cron.sh --remove` takes the line out. cron skips a run when the computer sleeps or is off. On a laptop, a systemd user timer with `Persistent=true` catches up on missed runs instead. A macOS launchd agent with `StartCalendarInterval` also does. These scripts set up neither.
