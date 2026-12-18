# LLM subscription value benchmark

This project measures how much of a subscription plan a fixed set of coding tasks uses. It measures each model and each effort level that you configure, through the coding agent program of the vendor. This document calls that program the harness. The same code path, the same suite and the same arithmetic apply to every vendor.

The benchmark runs on your own machine once a week, with your own logins. It writes every reading to a public result file. A static site shows the figures, at `https://<owner>.github.io/LLM-Subscription-Value-Benchmark/` after the owner of the repository switches on GitHub Pages.

## The headline figure

A plan has one or more windows, such as a weekly limit, and the vendor shows a meter for each. The suite is three small coding tasks. The headline says how many percentage points of a window one suite uses, for one model at one effort level on one account, with a central 95 percent range. Three figures follow from it: the suites that fit in the window, the suites that fit in a month, and the suites per dollar of the plan price. None of them reads an API price, so every vendor gets them in the same way. A second layer prices the tokens of a suite at API list prices. The site shows that layer below the price-free figures, and it never ranks vendors by it.

`docs/METHODOLOGY.md` defines each figure and each rule.

The benchmark does not measure the quality of a model or its speed.

## What ran live and what did not

Read this before you trust a number. The date of this status is 2026-12-18.

- The adapter `claude-code` ran against the live service on Linux in the build session, with one small model. Its present flags for task units ran only against a stand-in program.
- The adapter `antigravity` ran a few commands against the live harness on Linux on 2026-12-18 (version 1.6.0). No task unit ran live. `docs/AUDIT.md` lists the commands.
- The adapters `codex` and `command` ran only against stand-in programs.
- Nothing ran on Windows.
- The desktop comparison never ran with a real desktop app.
- The deploy to GitHub Pages did not run.
- The folder `data/results/` held no result file on that date.

`docs/AUDIT.md` has the full list, and every known difference between the adapters.

## Quick start

You need Node.js 22 or later and git. You also need the harness of each vendor that you measure, logged in with the subscription. The project has no dependencies to install.

1. Copy the example configuration. Git ignores `bench.config.json`.

   ```bash
   cp config.example.json bench.config.json
   ```

2. Edit `bench.config.json`. Write your public handle in `submitter`. Keep one entry in `accounts` for each plan login, and delete the others. Replace every placeholder: the text `your-public-handle` and every value that starts with `replace-with`. `docs/CONFIG.md` lists every key.

3. Check each account. The command checks the login, the billing mode and the meter. For some adapters a reading of the meter costs one small request.

   ```bash
   node bench/cli.mjs doctor
   ```

4. Print what a run would do. This command starts no harness and uses no allowance. Its exit code is 1 while a placeholder is left.

   ```bash
   node bench/cli.mjs run --all --dry-run
   ```

5. Do one run of one account. It uses allowance of the plan.

   ```bash
   node bench/cli.mjs run --account <id>
   ```

The run writes one file to `data/results/<submitter>/<account id>/`. With the default budget, a run moves a weekly whole-percent meter by up to about 3 points. The section "What the budget means" in `docs/METHODOLOGY.md` gives the reason.

Before a run, switch off paid overage for each account in the settings of the vendor. The benchmark stops a run when the harness shows paid overage. It cannot see what a harness does not report.

## One run in short

1. The harness must show a subscription login. A login that bills to an API key ends the run with the status `skipped_auth`.
2. The idle gate reads the meter, waits 5 minutes and reads again. A meter that moved means other usage, and the run does not start.
3. Each configured model and effort level does the three tasks once. The benchmark reads the meter after each task.
4. One of them then repeats the three tasks. It stops at a precision target, at a budget or at another stop rule.
5. The benchmark waits, reads the meter a last time and writes one JSON result file.

A skipped run also writes a result file, with its status and the reason.

## The weekly schedule

One run gives a wide range on a meter that shows whole percent. The analysis pools up to 8 weekly runs of the same account, and the range narrows over the weeks.

- On Windows, `scripts\windows\Install-BenchTask.ps1` registers a weekly task. `docs/WINDOWS_SETUP.md` has the procedure. Nobody ran it on Windows.
- On Linux and macOS, `scripts/unix/install-cron.sh` adds a weekly crontab line. Nobody ran that job with a real cron program for this project.

Both run `node bench/cli.mjs run --all --scheduled`. With `--scheduled` the benchmark skips each account that has `"unattended": false`. Every account in `config.example.json` has that value. So the scheduler runs no account until you set `"unattended": true` on it. Read the terms of each vendor first. The owner of an account decides whether a scheduler may use it.

## How results reach the site

1. A run writes its result file after each account.
2. With `"git": { "publish": true }` the benchmark commits and pushes the file at that point, with the git login of the machine. A push that fails stays as a commit in the checkout, and the next publish sends it.
3. The workflow `ci.yml` runs the tests, checks the data files and builds the site on every push and pull request.
4. The workflow `pages.yml` checks the data files again on `main`, builds the site and deploys it. The owner sets the Pages source to "GitHub Actions" once.
5. The workflow `watchdog.yml` looks at the results once a day. It opens one issue when a series has no scheduled result for 9 days.

GitHub runs no benchmark. A result file that cannot reach the results folder goes to the folder `llm-sub-bench-unsaved`, and the message names the file.

The site has three pages: the results, the methodology and the audit guide. The results page starts with the build date and the counts of runs. Its sections are the method in brief, the plan usage headline, the plan multipliers that vendors claim, the desktop app against the command line, the value at API list prices, the history, the list of runs, a reading guide and the flag glossary. It sorts by vendor name, then by plan price, then by account label. That order is no ranking. The pages load nothing from another host.

A run flag marks a condition that a reader must know, such as a model with no price row. `shared/flags.mjs` holds the list with one text per flag, and the flag glossary of the site prints it.

Prices and plan facts are in `data/pricing.json` and `data/plans.json`, not in the documents. Each row has a `source_url`, the date `retrieved` and a field `verified` that says how the row was checked. A model with no price row gets every price-free figure and no dollar figure. A plan with no row gets no figure per plan dollar.

## How to submit results

Anyone can run the benchmark on a plan of their own and send the result files. The site lists results by submitter and never pools two submitters in one figure. Nobody can prove a meter reading, so the site shows who submitted each result.

1. Fork the repository. Write your GitHub login in `submitter`.
2. Run the benchmark. The files go to `data/results/<your login>/<account id>/<run id>.json`.
3. Check the files.

   ```bash
   node bench/cli.mjs validate
   ```

   With a `results_dir` outside the repository, add `--config bench.config.json`.

4. Open a pull request with the result files only.

The pull request goes through these checks: the test suite, the schema of each result file, a scan for private data, the path of each file, and a rule that each changed file is in the folder of the author of the pull request. `docs/AUDIT.md` describes them in the section "Checks on a submitted result".

An account id is public. Choose one that holds no name and no e-mail address.

## Desktop apps

The benchmark does not drive a desktop app. The command `bracket` reads the meter, prints a folder and a prompt, waits while the app does the task and reads the meter again.

```bash
node bench/cli.mjs bracket --account <id> --task bugfix --interactive
```

The site shows such a result next to the command-line result of the same account. `docs/WINDOWS_SETUP.md` has the procedure in the section "Measure a desktop app".

## Other vendors

- A harness that prints token counts and has a readable usage figure needs configuration only, through the adapter `command`.
- A harness that needs more gets one adapter file in `bench/adapters/`.
- With no readable meter, a person types the meter value before and after the run.

`docs/ADDING_A_VENDOR.md` has the adapter contract and two worked examples.

## Checks you can run

The tests start no vendor program.

```bash
node --test "tests/*.test.mjs"
```

This command checks the price table, the plan table and every result file.

```bash
node bench/cli.mjs validate
```

To look at the site with no real results, write sample data to a folder outside the repository and build from it. Every vendor, plan and price in the sample is invented, and every page carries a sample banner.

```bash
node scripts/make-sample-data.mjs --out ../bench-sample
node scripts/build-site.mjs --data ../bench-sample --out _site
```

Then open `_site/index.html`. The option `--sample-banner` forces the banner for other data.

`scripts/simulate.mjs` runs the real runner and the real analysis against a simulated meter with a known truth. The section "What the simulations showed" in `docs/METHODOLOGY.md` has the results.

```bash
node scripts/simulate.mjs --reps 5 --weeks 8
```

## Documents

| Document | Content |
|---|---|
| `docs/METHODOLOGY.md` | What the benchmark measures, one run step by step, the estimator, the pooling rules and the limits. |
| `docs/AUDIT.md` | How a reviewer checks that no vendor is favored, every difference between the adapters, and a figure recomputed by hand. |
| `docs/CONFIG.md` | Every key of the configuration file. |
| `docs/ADDING_A_VENDOR.md` | The adapter contract and worked examples. |
| `docs/WINDOWS_SETUP.md` | The weekly task on Windows, and the cron job on Linux and macOS. |

## Who wrote this

Claude, an AI model of Anthropic, wrote the code and the documents for the owner of the repository. Anthropic is one of the vendors that the benchmark measures. That is a conflict of interest. The owner asked for a design that favors no vendor, and `docs/AUDIT.md` says how other people and other models can check that.

## License

The repository has no license file yet. The owner decides on one.
