# Windows setup

This page has the procedures for a Windows machine that runs the benchmark once a week. The benchmark runs on your own machine, because it needs the harness of each vendor with your subscription login. A harness is the coding agent program of a vendor. GitHub tests the code, builds the site and watches for missing results. GitHub runs no benchmark.

Nobody ran any step of this page on Windows. The author of the scripts had no Windows machine. Report each step that fails.

Each step carries one of two marks.

| Mark | Meaning |
|---|---|
| [NOT RUN] | Nobody ran this step for this project, on any system. |
| [LINUX] | The command ran on Linux with stand-in programs in place of the vendor programs. Nobody ran it on Windows. |

A line with the mark [UNVERIFIED] says what the program of a vendor does. No data file of this repository holds a source for such a line. Check it in the documentation of the vendor before you rely on it.

The page names adapters in alphabetical order: `antigravity`, `claude-code`, `codex`, `command`.

## Before you start

You need these things.

- A Windows user account that stays logged on. The scheduled task runs only while that user is logged on.
- One subscription login for each account that you want to measure.
- A GitHub login that can push to the repository, if the machine publishes its results.

Read the terms of each vendor before a scheduler runs its account. The owner of an account decides that. Every account in `config.example.json` has `"unattended": false`, so the scheduler starts no account until you change the value. The section "Terms of service" in `docs/AUDIT.md` has notes on this subject. All of them are [UNVERIFIED].

## Install Node.js and git

1. [NOT RUN] Install Node.js, version 22 or later.
2. [NOT RUN] Install git.
3. [NOT RUN] Open a new PowerShell window and check both programs.

   ```powershell
   node --version
   git --version
   ```

4. [NOT RUN] Give git a name and an e-mail address for commits. Both go into the public history of the repository, so choose values that you want to publish.
5. [NOT RUN] Give git a login that can push to this one repository with no prompt. The benchmark pushes result files with that login. It reads no credential of its own.

A login for git can expire. Publishing then stops while runs go on. Each result file stays in the checkout, and the next publish that works sends it. The watchdog reports the gap (section "Keep the machine ready").

## Get the repository

1. [NOT RUN] Clone the repository to a path with no spaces.

   ```powershell
   git clone https://github.com/<owner>/LLM-Subscription-Value-Benchmark.git C:\bench\LLM-Subscription-Value-Benchmark
   cd C:\bench\LLM-Subscription-Value-Benchmark
   ```

2. [LINUX] Run the tests. They start no vendor program.

   ```powershell
   npm test
   ```

3. Keep the checkout on the branch `main`. The scheduled script pulls `main`, and the benchmark pushes to the branch that `git.branch` names (default `main`). On another branch the benchmark writes the result files and pushes nothing.

## Install the harness of each vendor

1. [NOT RUN] Log on as the Windows user that runs the benchmark.
2. [NOT RUN] Install the harness of each vendor as the vendor documents it. Install the program of the vendor itself, with no changes.
3. [NOT RUN] Check that PowerShell finds each program by its name. If it does not, write the full path in the account key `command` (`docs/CONFIG.md`).

Two adapters refuse old versions of their harness. The table "Differences between the adapters" in `docs/AUDIT.md` has the version numbers. `doctor` prints the version that it found.

The benchmark reads no credential file and no keyring. It only starts the harness.

## Make one login per account

Each account in `bench.config.json` is one plan login. The adapters keep two logins apart in different ways.

### Adapter `antigravity`

This adapter refuses the key `config_dir`. One Windows user holds one login.

1. [NOT RUN] Log on as the Windows user for this account.
2. [NOT RUN] Start the harness once and sign in with the subscription. The adapter names the command `agy login` for this step. [UNVERIFIED]
3. [NOT RUN] For a second account, create a second Windows user. Clone the repository again as that user, and write a separate `bench.config.json` there.

Nobody verified that two Windows users on one machine keep separate logins for this harness. Nobody verified that a scheduled task in a locked session can read the login. [UNVERIFIED]

### Adapter `claude-code`

The adapter passes the key `config_dir` to the harness as the environment variable `CLAUDE_CONFIG_DIR`.

1. [NOT RUN] Make one folder per account, outside the repository.

   ```powershell
   mkdir C:\llm-bench-homes\plan-a
   ```

2. [NOT RUN] Start the harness once with that variable, and sign in with the subscription of the account. The adapter names the command `/login` for this step. [UNVERIFIED]

   ```powershell
   $env:CLAUDE_CONFIG_DIR = 'C:\llm-bench-homes\plan-a'
   claude
   ```

3. [NOT RUN] Close the harness. Write `"config_dir": "C:/llm-bench-homes/plan-a"` on the account.

Nobody verified on Windows that the harness keeps the login inside that folder. [UNVERIFIED]

### Adapter `codex`

The adapter passes the key `config_dir` to the harness as the environment variable `CODEX_HOME`. The folder must exist, or `doctor` reports a problem.

1. [NOT RUN] Make one folder per account, outside the repository.
2. [NOT RUN] Start the login of the harness once with that variable. The adapter names the command `codex login` for this step. [UNVERIFIED]

   ```powershell
   mkdir C:\llm-bench-homes\plan-b
   $env:CODEX_HOME = 'C:\llm-bench-homes\plan-b'
   codex login
   ```

3. [NOT RUN] Write `"config_dir": "C:/llm-bench-homes/plan-b"` on the account.

### Adapter `command`

This adapter has no login rule of its own. The block `env` of the account sets and removes environment variables for the harness. `docs/ADDING_A_VENDOR.md` has two worked examples.

### Two logins on one machine

The benchmark runs one account at a time. It holds a lock file in the temporary folder of the system. Two Windows users can have two temporary folders, so their tasks can overlap. Give the two tasks different days or hours.

## Write the configuration

1. [NOT RUN] Copy the example file.

   ```powershell
   copy config.example.json bench.config.json
   notepad bench.config.json
   ```

2. Write your GitHub login in `submitter`. A pull request check accepts result files only in `data/results/<your login>/`.
3. Write one entry per plan login under `accounts`. Delete the entries that you do not need.
4. Replace every placeholder. The text `your-public-handle` and every value that starts with `replace-with` are placeholders. A run does not start an account that still has one.
5. Choose an account id that holds no name and no e-mail address. The site publishes the id.
6. Write `"git": { "publish": true }` if the machine pushes its results.
7. Write `"unattended": true` on each account that the scheduler has your permission to run.

`docs/CONFIG.md` lists every key, its default and the checks at load time. A key that the loader does not know stops the program with a message.

## Switch off paid overage

Paid overage means that a plan continues past its limit on paid credits. A run near a limit can then bill money, and a scheduled run has nobody to ask.

1. [NOT RUN] Open the usage or billing settings of each vendor.
2. [NOT RUN] Switch off paid overage, extra credits and automatic top-up for each account that you measure.
3. [LINUX] Run `node bench/cli.mjs doctor`. A line with the word PROBLEM names an account where the harness shows paid overage.

The benchmark has guards of its own.

- A run stops when it reaches its budget of points (`budget.max_pp`).
- A run does not start when a window shows 85 percent used or more (`budget.stop_at_used_pp`).
- A run does not start while a reading shows paid overage in use.
- A run does not start while a reading shows that paid overage is on, unless the account has `"allow_overage_enabled": true`.

The adapters `antigravity`, `claude-code` and `codex` report whether paid overage is on, where the harness shows it. The adapter `command` reports nothing about paid overage. For the adapter `antigravity` the key `allow_overage_enabled` has no effect: the login check refuses the run first.

With `"allow_overage_enabled": true` a run starts with paid overage on. It stops after the first task or reading that shows paid overage in use. That task can cost money.

The guards read what the harness reports. If a harness reports nothing, the guards see nothing. To switch off paid overage is your job.

## Check the setup and do one run by hand

1. [LINUX] Check each account.

   ```powershell
   node bench/cli.mjs doctor
   ```

   `doctor` prints the harness version, the billing mode, the source of the meter and each window. Correct each line that starts with PROBLEM or FAIL. For some adapters each reading of the meter costs one small request, and `doctor` says so.

2. [LINUX] Print the plan of a run. This command starts no harness and uses no allowance. It ends with exit code 1 while a placeholder is left.

   ```powershell
   node bench/cli.mjs run --all --dry-run
   ```

3. [LINUX] Do one real run of one account. It uses allowance of the plan.

   ```powershell
   node bench/cli.mjs run --account <id>
   ```

   The run first waits for a quiet meter, 5 to 15 minutes with the default settings. It writes one file in `data/results/<submitter>/<account id>/`. With `git.publish` it commits and pushes that file.

4. [LINUX] Check the data files.

   ```powershell
   node bench/cli.mjs validate
   ```

A run does not start while the harness cannot confirm that the login bills to the subscription. `doctor` reports that case as a PROBLEM. The account key `allow_billing_unknown` accepts the unknown, and each result then carries the flag `billing_unconfirmed`. Write that key only after you checked the billing page of the vendor.

`--account` runs an account even when it has `"enabled": false`. `--all` runs each account with `"enabled": true`. Only `--scheduled` looks at `unattended`.

## Install the weekly task

1. [NOT RUN] Open a PowerShell console window with no administrator rights, as the user that owns the logins.
2. [NOT RUN] Register the task.

   ```powershell
   .\scripts\windows\Install-BenchTask.ps1 -Day Sunday -Time 03:17
   ```

3. [NOT RUN] Start the task once by hand and read the log (section "Read the log of a scheduled run").

   ```powershell
   Start-ScheduledTask -TaskName "LLM-Subscription-Benchmark-$env:USERNAME"
   ```

If PowerShell refuses to run the script, start it in this way. [NOT RUN]

```powershell
powershell -ExecutionPolicy RemoteSigned -File .\scripts\windows\Install-BenchTask.ps1
```

`Install-BenchTask.ps1` has these parameters.

| Parameter | Default | Meaning |
|---|---|---|
| `-Day` | `Sunday` | Day of the week. |
| `-Time` | `03:17` | Start time in local time, 24 hours, `HH:mm`. |
| `-RepoPath` | two folders above the script | The repository folder. |
| `-TaskName` | `LLM-Subscription-Benchmark-<user name>` | Name in Task Scheduler. |
| `-BracketAccount` | none | Register a desktop comparison for this account in place of the weekly run. |
| `-TimeLimitHours` | 24 | Task Scheduler stops the task after this time. The range is 1 to 72. |

The task runs `scripts\windows\Run-Bench.ps1`. That script does four things.

1. It pulls `main` with `git pull --ff-only`. After a pull that fails, the run continues with the code in the folder.
2. It runs `node bench/cli.mjs run --all --scheduled`.
3. It appends the output to `logs\bench-<date>.log` and keeps the 20 newest log files.
4. It returns the exit code of the benchmark to Task Scheduler.

`--scheduled` skips each account with `"unattended": false` and writes one log line for it.

The script registers the task with these settings: start after a missed start, wake the computer, run on battery, one instance at a time. The task runs as the user who registers it, and only while that user is logged on. The header of `Install-BenchTask.ps1` gives the reasons.

Choose `-TimeLimitHours` above the sum of the time limits of your accounts. One account takes up to `budget.max_minutes` (default 120), plus the idle check and the waits. The benchmark publishes after each account, so a stop loses at most the account that was running.

The script looks for a PowerShell console program when you start it from another host, such as an editor. Nobody tested that part, a repository at the root of a drive, or the time limit.

## Keep the machine ready

1. [NOT RUN] Lock the screen when you leave. Do not sign out: the task runs only while the user is logged on.
2. [NOT RUN] Set the machine to stay awake while it has mains power. The task asks Windows to wake the computer. On a virtual machine that works only while the host is on.
3. [NOT RUN] Keep the clock in sync. Result files carry times, and a window resets by the clock of the vendor.
4. [NOT RUN] Log on again after each restart of the machine.

The workflow `.github/workflows/watchdog.yml` checks the results on `main` once a day. It reports a series whose newest scheduled run is older than 9 days. It also reports a series with only skipped or failed runs for more than 14 days. It opens one issue with the label `watchdog`, and it closes the issue when every series has a recent result again. The header of the workflow names one assumption that nobody verified.

## Read the log of a scheduled run

The log is `logs\bench-<date>.log` in the repository folder. Task Scheduler shows the exit code as the last run result.

| Exit code | Meaning |
|---|---|
| 0 | Each account wrote its result file, and each publish worked. A skipped run counts here: it writes a result file with its status. |
| 1 | An account did not start, an account failed with an error, a result file did not reach the results folder, or a publish failed. The code is also 1 when another run held the lock, and when `git` or `node` was not on the path. |

The log shows these cases.

- A second run started while one was active. The second run stops at once. The message gives the process number and the start time of the first run.
- An earlier run left a lock file. The benchmark removes the file when its process is gone, or when the file is older than 36 hours.
- A result file did not reach the results folder. The benchmark writes it to the folder `llm-sub-bench-unsaved`, in `work_dir` or in the temporary folder of the system. The message names the file.
- A push failed. The commit stays in the checkout, and the next publish sends it.

Ctrl-C stops a run and the harness that it started. A stop by Task Scheduler cannot be caught by the benchmark, so a harness can stay active after it. Nobody tested a stop on Windows.

## Renew a login

A run of an account with no valid login ends with the status `skipped_auth`. The log shows that at once, and the watchdog reports the account after 14 days.

1. [NOT RUN] Log on to Windows as the user that runs the task.
2. [NOT RUN] Sign in again with the harness, as in "Make one login per account".
3. [LINUX] Run `node bench/cli.mjs doctor --account <id>`.
4. [LINUX] Run `node bench/cli.mjs run --account <id>`, or wait for the next scheduled run.

## Measure a desktop app

The benchmark does not drive a desktop app, because it does not automate a user interface. The command `bracket` reads the meter before and after the app does one task.

### By hand

1. [LINUX] Start the command. The task is `explain`, `bugfix` or `feature`. The default is `bugfix`.

   ```powershell
   node bench/cli.mjs bracket --account <id> --task bugfix --interactive
   ```

2. Wait for the checks. They are the checks of a normal run: login, billing, paid overage, a quiet meter and the limit of 85 percent.
3. Read the folder and the prompt that the command prints.
4. [NOT RUN] Open that folder in the desktop app, in its agent mode, and give it the prompt.
5. [NOT RUN] Press Enter in the PowerShell window when the app has finished.

The command then reads the meter twice and writes a result of the kind `desktop_bracket`.

### With a timer in place of the Enter key

Without `--interactive` the command waits by itself. It waits up to `desktop.wait_minutes` (default 30) for activity in the work folder. It ends the wait when the folder has been quiet for 90 seconds. If nothing happens in the folder, the result has the status `error`.

1. [NOT RUN] Register a second task, at a time when the weekly run is not active.

   ```powershell
   .\scripts\windows\Install-BenchTask.ps1 -BracketAccount <id> -Day Wednesday -Time 03:17
   ```

2. [NOT RUN] Start the same task in the desktop app after the checks of the command have passed, by hand or with a scheduler of the app. The checks take 5 to 15 minutes with the default `idle` settings. The app must not start the task during the checks, or the command skips the run.
3. [NOT RUN] Raise `desktop.wait_minutes` so that it covers the gap and the task of the app.

Nobody checked for this project which desktop app has a scheduler, or how such a scheduler behaves. [UNVERIFIED] Read the documentation of the app for three points: whether the app must be open, what happens after a missed start, and whether a run waits at a permission prompt.

### Facts about the command

- The work folder is `<work_dir>\desktop\<account id>\<task>`. Without the key `work_dir` it is in the folder `.llm-sub-bench` of your home folder. The command resets the folder before each measurement.
- The command reads the meter through the command-line harness of the same account. So the app and the harness must have the same login.
- The result records the billing of the desktop task as `unknown`. Nothing shows the benchmark how the vendor billed the app.
- The adapters `claude-code` and `codex` look for token counts of a desktop session. For each other adapter the result has meter movement only, with the flag `no_token_report`.
- The keys `desktop.adapter`, `desktop.model` and `desktop.effort` set the labels of the result. The options `--surface`, `--model` and `--effort` do the same for one measurement.
- `--no-save` measures and writes no file. `bracket` has no dry run.
- The budget of points does not apply. A bracket measures one task.

The desktop bracket never ran with a real desktop app.

## Remove the task

1. [NOT RUN] Remove the weekly task.

   ```powershell
   .\scripts\windows\Uninstall-BenchTask.ps1
   ```

2. [NOT RUN] For a desktop comparison task, pass the name that `Install-BenchTask.ps1` printed.

   ```powershell
   .\scripts\windows\Uninstall-BenchTask.ps1 -TaskName <name>
   ```

The script keeps the result files and the logs.

## Linux and macOS

The scripts are in `scripts/unix/`. The test of `install-cron.sh` runs with a stand-in for the `crontab` command. Nobody ran the job with a real cron program for this project.

1. [NOT RUN] Add a weekly line to the crontab of the current user. The day is 0 to 6, and 0 is Sunday. The defaults are Sunday and 03:17.

   ```
   scripts/unix/install-cron.sh 0 03:17
   ```

2. [NOT RUN] Run the script again after you install a harness in a new folder. The script writes your `PATH` of that moment into the crontab line, and the job finds each harness through it.
3. [NOT RUN] To take the line out, run `scripts/unix/install-cron.sh --remove`.

The job runs `scripts/unix/run-bench.sh`. That script does the same four things as `Run-Bench.ps1`, and it writes its log to `logs/bench-<date>.log`. The path of the repository must have no spaces.

The header of `install-cron.sh` says that cron skips a run while the computer is asleep or off. It names two tools that catch a missed run: a systemd timer with `Persistent=true` and a launchd agent on macOS. The scripts of this repository configure neither.

On Linux and macOS the signals SIGINT, SIGTERM and SIGHUP stop a run and the harness that it started. SIGKILL does not.
