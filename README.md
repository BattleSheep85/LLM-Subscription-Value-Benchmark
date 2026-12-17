# LLM subscription value benchmark

This project measures one thing: how much of the usage meter of a subscription plan a fixed piece of coding work consumes. It reports that per model and per effort setting. It runs by itself once a week and publishes every raw reading to a public page.

Results page: https://battlesheep85.github.io/LLM-Subscription-Value-Benchmark/ (it goes live when the owner turns on GitHub Pages for this repository).

## What you get

- Percent of plan per standard suite, for each model and effort you configure. This is the headline.
- API-equivalent dollars per meter point. From that the site computes what a full week and a full month of the plan cost at API list prices.
- Tier checks. If you hold two plans from one vendor, the site compares the measured ratio with the "5x" or "10x" claim of that vendor. It quotes the claim with its source.
- Every skipped run, with the reason. The harness skips a run when the account is busy, near its limit, or not logged in to the subscription.

The benchmark does not measure answer quality or speed, and it does not rank vendors.

## Status on 2026-12-17

Read this before you trust a number.

- The Claude Code path ran end to end against a live subscription, in a cloud sandbox, with a small model.
- The Codex CLI path and the Antigravity CLI path ran only against fake programs. Those fakes follow the public source code and changelogs of the vendors. The first run on a real account is still to come.
- Nothing ran on Windows yet.
- The price table has Anthropic API prices from the Anthropic pricing page. It has no OpenAI or Google prices, because the build environment did not have access to those pages. Until someone adds them with a source, those vendors get meter and token figures and no dollar figures.

`docs/AUDIT.md` has the full list of gaps and of differences between vendors.

## How a run works

1. Check that the harness is logged in to the subscription and not to an API key. Where the harness shows it, also check that paid overage is switched off.
2. Read the meter twice, a few minutes apart. If it moved, something else is using the account, and the harness skips the run.
3. Run three small coding tasks (explain, fix a bug, add a feature) once for each configured model and effort. Read the meter after each task.
4. Repeat tasks on one model until the meter steps twice or the run reaches its budget. The default budget is 2 points of a weekly window.
5. Wait, read the meter a last time, write one JSON result file and push it.

On a whole-percent meter a run uses between 1 and 2 percent of the weekly allowance of that account. `docs/METHODOLOGY.md` explains the arithmetic and why this is the minimum.

## Quick start

You need Node.js 22 or later and git. You also need the command-line program of each vendor (for example `claude`, `agy` or `codex`), logged in to the subscription.

```bash
cp config.example.json bench.config.json
```

Edit `bench.config.json`: set your public handle, and one account entry per plan login. `docs/CONFIG.md` describes every key.

```bash
node bench/cli.mjs doctor
```

`doctor` checks each account: the login, the billing mode, and where the meter comes from. Fix what it reports.

```bash
node bench/cli.mjs run --account claude-plan-a --dry-run
```

A dry run prints what a run would do. It starts no program and uses no allowance.

```bash
node bench/cli.mjs run --all
```

This runs every enabled account and writes result files under `data/results/`. Set `"git": { "publish": true }` in the configuration, and it also commits and pushes them.

To schedule the weekly run on Windows, follow `docs/WINDOWS_SETUP.md`. Scripts for Linux and macOS are in `scripts/unix/`.

## Desktop apps

A desktop app has no command line, and the harness does not automate a user interface. So the `bracket` command works with you. It reads the meter and tells you which task to paste into the app. It waits until you finish, and it reads the meter again. The result goes to the same site with a desktop label. See `docs/METHODOLOGY.md`, section "Desktop apps".

```bash
node bench/cli.mjs bracket --account claude-plan-a --task bugfix
```

## Other vendors

- Some programs print token counts and a usage figure. You add such a vendor with configuration only, through the `command` adapter. `docs/ADDING_A_VENDOR.md` has worked examples.
- A vendor that needs more gets one adapter file in `bench/adapters/`.
- A vendor with no readable meter still works by hand: you type the meter value before and after the run.

## Other submitters

Anyone can run the benchmark on their own plan and send the result files in a pull request. The site lists results per submitter and never mixes submitters in one figure. Nobody can prove a meter reading, so the site shows who submitted each result.

## Checks

```bash
node --test "tests/*.test.mjs"
```

```bash
node bench/cli.mjs validate
```

The first command runs the unit tests. The second checks every result file, the price table and the plan table. The same two checks run on every push.

To see the site on your own computer, build it and open `_site/index.html`:

```bash
node scripts/build-site.mjs --out _site
```

With no result files yet, `scripts/make-sample-data.mjs` writes simulated results to a folder outside `data/`. The site build then marks every page as sample data.

## What GitHub does

GitHub runs no benchmark. The benchmark needs the logged-in programs on your own machine. Three workflows do the rest.

- `ci.yml` runs the tests and the data checks on every push and pull request. On a pull request it also checks that every result file in it is in the folder of the pull request author.
- `pages.yml` rebuilds the site when results, site code or documents change on `main`.
- `watchdog.yml` looks at the results once a day. If an account has no result for 9 days, it opens an issue that names the account. It closes the issue when results arrive again.

## Documents

- `docs/METHODOLOGY.md`: what is measured and how the numbers are computed.
- `docs/AUDIT.md`: differences between vendors, unverified facts, known weak points, and notes on terms of service.
- `docs/CONFIG.md`: the configuration file.
- `docs/WINDOWS_SETUP.md`: the weekly scheduled task on Windows.
- `docs/ADDING_A_VENDOR.md`: how to add a vendor.

## Who wrote this

Claude, an Anthropic model, wrote the harness for the repository owner. The owner asked for a design that favors no vendor. `docs/AUDIT.md` lets other people and other models check that.

## License

The repository has no license file yet. The owner decides on one.
