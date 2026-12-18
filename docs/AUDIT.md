# Audit guide

This document says how a reviewer, human or LLM, can check that the benchmark favors no vendor. It names the files to read, the tests to run and every known difference between vendors. `docs/METHODOLOGY.md` defines the terms and the figures.

Claude, an AI model of Anthropic, wrote the code and the documents of the benchmark. Anthropic is one of the vendors that the benchmark measures. That is a conflict of interest, so a reviewer has a reason to look for bias toward that vendor first. The sections "Differences between the adapters" and "Conventions that can fit one vendor better" say where to look.

Adapters and vendors appear in alphabetical order in this document.

A line that says what the program of a vendor does carries the mark [UNVERIFIED], unless a data file holds a source for it. A line with no mark says what the code of this repository does.

## The single code path

Every vendor goes through the same code, from the first reading to the published figure.

| Step | File | What is the same for every vendor |
|---|---|---|
| Tasks | `bench/workload/tasks.mjs` | The fixture files, the prompt text and the check of each task. |
| Run | `bench/runner.mjs` | The gates, the order of the cells, the readings, the stop rules and the budgets. |
| Desktop comparison | `bench/bracket.mjs` | The gates and the readings around one task. |
| Result file | `shared/schema.mjs` | One schema. The validator rejects an unknown key. |
| Private data | `shared/privacy.mjs` | One list of patterns for the scrub and for the validator. |
| Estimate | `shared/stats.mjs` | The meter model and the estimator. |
| Analysis | `shared/analyze.mjs` | Work units, pooling, the main window, tier checks and surface checks. |
| Dollar layer | `shared/cost.mjs` | One function prices the tokens of every vendor from one table. |
| Flags | `shared/flags.mjs` | One list of flags with one text each. |
| Site | `scripts/build-site.mjs` and `site/` | Three pages. The results page is built from the return value of `summarize()`. The two other pages are the methodology and this guide. |

Vendor facts sit in these places and nowhere else:

- `bench/adapters/antigravity.mjs`, `bench/adapters/claude-code.mjs` with `bench/adapters/claude-transcripts.mjs`, and `bench/adapters/codex.mjs`. Each file drives one harness. Its header lists every choice that is specific to that harness.
- `bench/adapters/index.mjs`. It holds the adapter ids, the configuration keys of each adapter and a list of process names of coding programs. The idle gate counts those processes and records the count. The count stops no run.
- `data/plans.json` and `data/pricing.json`.
- `config.example.json`.
- The stand-in programs in `tests/fakes/` and the adapter tests.
- The documents.

The adapter `command` (`bench/adapters/command.mjs`) holds no vendor fact. The owner of an account writes every fact into the configuration.

The shared code reads the field `vendor` of a result in three places. `findPrice` in `shared/cost.mjs` matches it against the vendor of a price row. `summarize` copies it into a series. A tier check copies the vendor of the plan row. No line of the shared code compares the field with a name.

An adapter returns tokens in one shape (`emptyUsage` in `shared/cost.mjs`). An adapter can also return a cost that the harness reported. The result file stores it as `reported_cost_usd`. The analysis does not read it.

## What the neutrality test enforces

`tests/neutrality.test.mjs` has 17 tests. Run it with `node --test tests/neutrality.test.mjs`.

### The name scan

The first test scans these files for the name of a vendor, a product or a model family: `shared/`, `bench/runner.mjs`, `bench/bracket.mjs`, `bench/config.mjs`, `bench/publish.mjs`, `bench/proc.mjs`, `bench/cli.mjs`, `bench/workload/`, `bench/adapters/common.mjs`, `bench/adapters/command.mjs`, `scripts/`, `site/`, `.github/` and `package.json`. It reads files that end in `.mjs`, `.js`, `.html`, `.css`, `.json`, `.md`, `.ps1`, `.sh`, `.yml` or `.yaml`. It fails when it finds fewer than 10 files, or when one of 16 named files is not in the scan.

The list `NAMES` in the test holds the names. Three rules apply to each line.

1. Any name with no letter or digit before it and no letter after it, in any letter case.
2. A name that is not also part of ordinary words, anywhere in the line. This rule finds a name inside an identifier.
3. A short name, or a name that sits inside ordinary words (list `BOUNDED`), as one part of an identifier in camel case or in capitals.

The second and the third test check the rules themselves. The third test holds 19 lines with a name inside an identifier, which the scan must find. It also holds 7 lines of ordinary words, which the scan must pass.

The scan does not cover the three vendor adapters, `bench/adapters/index.mjs`, the data files, `config.example.json`, the tests and the documents. A reviewer reads those by eye.

### The blind tests

The blind tests run the real runner, the real desktop comparison and the real analysis on a simulated meter.

- The same runs under two vendor names and two adapter names give the same result files and the same summary, after the names are swapped back. The data set holds three weekly runs of two plans and one desktop run. The second plan has a tier claim.
- Two vendors in one call of `summarize` do not change each other. The test tries both orders of the result files and both orders of the plan rows. No tier check crosses vendors.
- The headline does not read the price table. Ten times the prices, an empty price table and a table with rows for another vendor only all leave these fields as they are: the status, the rate, the points per suite, the pooled run ids, the work units of a suite, the suites per window, per month and per plan dollar, and `weight_sensitivity`. Ten times the prices give ten times `suite.usd` and `multiple`. With no price row every dollar field is null.

### The shape tests

A default can suit the plan of one vendor and carry no name. Seven tests run plans with other shapes through the same code: a session window only, a monthly window only, a weekly window only, a daily window only, a window of another length, scoped windows only, and a meter that counts requests. Each test runs with a price row, with no price row and with no plan row. Each test checks the main window, the estimate and that no figure is zero where "unknown" is the truth.

### The adversarial tests

Four tests try one known way to favor a vendor each.

- A cheap model reads the meter between the units of an expensive model. With ten times more probe tokens, the work of the expensive model must stay the same, its range must still hold the truth, and its median must stay within 5 percent below the truth.
- A display that rounds to whole points on a grid with an offset (9.5, 10.5 and 12.5 in one run, 21.5 and 22.5 in another) must give a step of 1. Equal rises on a fine meter must keep the declared step.
- When the main weighting fits a meter and the flat weighting does not, `weight_sensitivity_unfit` must be true. A weighting that does not fit must not drop out as null.
- `data/pricing.json` and `data/plans.json` must hold at least three rows for each of the three built-in vendors, and every row must say `primary_page`. The test reads the field. It cannot check that the page says what the row says.

### What the test cannot see

The test cannot see a difference inside an adapter. The table in the next section lists those. The name scan also cannot see a vendor name that the code builds at run time from parts, or a branch that keys on a field that only one vendor's harness writes. A reviewer reads for those by eye. It also cannot see a convention that fits one vendor better than another. The section after the table lists the ones that are known.

## Differences between the adapters

Each cell says what the adapter does. The source is the header and the code of the adapter file.

| | `antigravity` | `claude-code` | `codex` | `command` |
|---|---|---|---|---|
| How the model is chosen | `--model` with the model of the cell. | `--model` with the model of the cell. | `-m` with the model of the cell. | The placeholder `{model}` in the command that the owner configured. |
| How the model is checked | Only when the result has a field `model` with a plain id. Otherwise all tokens go to the model of the cell. | The model with the most output tokens must be the model of the cell. A short family name passes when the session model that the harness reports holds that name. | The harness reports no split by model. The adapter takes the target of a reroute notice, else the model in the session file, else the model of the cell. | Only when `unit.usage.model_id` is a selector. A `literal` is not checked. |
| Effort | `--effort` when the cell names one. | `--effort` when the cell names one. The result records the effort that the harness reports. | `--effort` from version 0.180.0-alpha.2 on. Older versions get `-c model_reasoning_effort`. | The arguments in `unit.effort_args`, only when the cell names an effort. |
| Permissions, read task | No `--mode`. A settings file sets `agentMode` to "", the documented default mode, in which a command or an edit needs approval and is soft-denied in print mode. The file also sets `toolPermission` to its default `request-review`, so a preset in the user's settings has no effect. `--sandbox` on. | `--permission-mode default`, `--permission-prompts none` and a settings file with ask rules for `Bash`, `PowerShell` and `Edit`. | Sandbox `-s read-only` with `approval_policy` set to `never`. | The arguments in `unit.profile_args.read`. |
| Permissions, edit task | `--mode accept-edits`, the allow rule `command(node --test)`, `toolPermission` `request-review` and `--sandbox`. | `--permission-mode acceptEdits`, `--permission-prompts none` and four allow rules for `node --test`. | Sandbox `-s workspace-write`. The harness has no allow list per command, so any command can run inside the sandbox. | The arguments in `unit.profile_args.edit`. |
| Tool set of a task unit | The default set. No flag removes a tool. | The default set. No `--tools` flag. | The default set. Web search and sub-agents stay as the harness sets them. | What the configured arguments give. The adapter cannot check it. |
| How the meter is read | `agy usage --json`. One read when the value did not change. Up to 3 reads, 2 seconds apart, on a change and for the first reading. The reading is the median. | The rate limit event on the response to one small request. A finer report replaces the value when the login can read one and it differs by at most 1.05 points. | `codex app-server` with the request `account/rateLimits/read`. The second source is one small request and the last `token_count` record of its session file. | A command that the owner configured, read with a JSON path or a regular expression. Or a person types the values (`meter.manual`). |
| What the meter request costs | The reading has `free: true`. | One model request per reading on `meter.probe_model` (default `haiku`) with tools off. The result records it as a `meter_probe` unit. | The first source has `free: true`. The second source costs one request on the model of the first cell at effort `low`, recorded as a `meter_probe` unit. | The owner states it with `meter.free`. The adapter records no `meter_probe` unit, so the tokens of a paid reading do not count as work. |
| Display step | The finest decimal place that the reads of the run showed. | The finest decimal place that each source showed in the run. | 1 for the first source. The finest decimal place of the run for the second. | `step_pp` or `step_count` of the window. Without them, the finest decimal place of the run. |
| Token report | One `usage` object with input, output, thinking, cache read and total. The documented examples put cache reads outside input and outside the total, and thinking inside output. The adapter uses that reading when the total fits it, and tests other readings when it does not. A flag `token_arithmetic_*` says how that test ended. The documented examples show no cache writes. A `cache_write_tokens` or `cache_creation_tokens` field, if a result has one, goes to the short-lived class. | Per model: input, cache read, two classes of cache write, output. Thinking is inside output. | `turn.completed.usage`, summed over turns. Cached input and cache writes are inside input, and the adapter subtracts them. Reasoning is inside output. Cache writes go to the short-lived class. | The mapping in `unit.usage`. Three switches say whether a total holds a part. They have no default. With `unit.usage: null` there is no token report. |
| Billing proof at the login check | No API key or other route variable reaches the harness. `agy login --status` exits 0. `agy usage` returns a bucket. `/config` shows no provider override. It shows AI credits off, or the account sets `allow_overage_enabled` and the runner flags the run. | `claude auth status` prints JSON. The login method is `claude.ai` or `oauth_token`. The provider is the service of the vendor. | No `CODEX_API_KEY` or `CODEX_ACCESS_TOKEN` reaches the harness. `codex login status` says "Logged in using ChatGPT". The app-server reports the account type `chatgpt`. The meter can be read. | Only a value that the configured billing command prints and that the account lists under `billing.subscription`. `assume_subscription` gives `unknown`. |
| Billing proof per task unit | The billing of the login check. | The init event says that no API key is in use, and plan windows came with the response or the login check saw a subscription login. | The login check said `subscription`, and the session file of the unit holds a rate limit snapshot. | `unit.billing`, read from the output of the task. Without it, the billing of the login check. |
| Paid overage switched on (the runner checks every reading) | From the AI credits setting in `/config` with the benchmark `--settings` file applied (`useG1Credits: false`). When `--settings` turns credits off for the session (verified on `agy 1.6.0`), `overage_enabled` is false. When credits stay on despite `--settings`, `probe()` blocks unless `allow_overage_enabled` is true, and `readMeter()` reports `overage_enabled: true` so the runner flags the run. | From the overage fields of the rate limit event. When the event says nothing, from `rate_limits.extra_usage.is_enabled` of the finer reports, `usage_report` first, then `get_usage`. That field ran only against the fake. | From the credit fields of the rate limit snapshot: unlimited credits, a balance above 0, or credits with no balance shown. | Not reported. |
| User settings of the harness | No switch skips user rules, plugins, hooks or MCP configs. The login check counts rule files, MCP configs, enabled plugins (`agy plugin list --json`) and surviving permission rules (`--settings <file> -p /permissions`). Flags `user_rules_present` (caution, surfaced in the headline table) and `user_permission_rules_present`. | `--safe-mode` and three more isolation flags. The login check counts the permission rules in `settings.json`. Flag `user_permission_rules_present`. | `--ignore-user-config`, unless the account sets `use_user_config`. Flag `user_config_used` (caution, surfaced in the headline table). | Only what `env.remove` and the configured arguments do. Flag `env_not_scrubbed` when no variable is removed. |
| Local activity for the idle gate | Modification times of conversation files in both `~/.gemini/antigravity-cli/conversations` (CLI) and `~/.gemini/antigravity/conversations` (Desktop app). | Modification times of session transcripts. | Modification times of session files. | None. The idle gate has only the meter. |
| Token counts of a desktop run | None. | `desktopSessions` reads the sessions that the desktop app ran in the folder of the benchmark (including `thinking_tokens` as `reasoning`). | `desktopSessions` reads the rollout files under `CODEX_HOME/sessions` that belong to the folder of the benchmark and were written after the start, newest first. Each model gets the tokens of the turns that ran on it. | None. |
| Minimum version | 1.5.28. An older version stops the run. | None. The adapter records the version. | 0.178.0. An older version stops the run. | None. The adapter records the version text. |
| What is verified live | Zero-quota CLI checks on Linux (`agy 1.6.0`): `--version`, `login --status`, `usage --json`, `--settings` with `-p /config` and `-p /permissions`, `plugin list --json`, and `--print -` stdin handling. No paid unit ran. No output of these checks is stored in the repository. | One run on Linux with one small model. The section "What ran live" gives the limits. | Nothing. | Nothing. |

A task unit fails in every adapter when the harness reports no tokens. The one exception is a `command` account with `unit.usage: null`. Its runs get the flag `usage_not_reported`.

A harness that is newer than the newest version an adapter was checked against still runs. The login check notes it. The checked versions are 1.6.0 for `antigravity` and 0.180.0-alpha.2 for `codex`.

### What the differences do

These points follow from the table. Each one can move a figure for one vendor.

- The rights of a task differ. A read task of `claude-code` can run no command. A read task of `codex` can run commands that only read. An edit task of `codex` can run any command inside the sandbox, and the edit tasks of the two other adapters can run `node --test`. So the same task can take another path, with another token count.
- The header of `claude-code.mjs` names two more groups of commands that run in an edit task with no prompt: a built-in read-only set, and file commands inside the work folder [UNVERIFIED].
- The same header says that the default tool set has no search tools on macOS, Linux and WSL, and has them on Windows [UNVERIFIED]. If that is right, a read task of `claude-code` can open a file by its path on those systems and cannot search. A denied call costs a turn.
- Neither `antigravity` nor `claude-code` sets a deny rule. Their read tasks see the same tools as their edit tasks, and a refused call costs a turn. An earlier version of `antigravity` set the deny rule `command(*)` for read tasks.
- A reading of `claude-code` costs plan usage, and so does the second source of `codex`. The tokens of a probe count as work of the block only when the probe ran on the model of the block. A short name for the cell, such as a family name, passes when a good task unit of the cell did most of its output on the full id. A helper model that a unit also used does not pass. A probe on another model costs the meter, but its tokens are not work. Its cost moves the rate of the block up. Counted as work, a cheaper probe would move it down. `docs/METHODOLOGY.md` says which error is smaller. Probe work above 5 percent of the work of a cell still sets the flag `meter_requests_over_5pct_of_work`. The default probe model of `claude-code` is a small one, so these rules matter most for that adapter.
- Those requests also move the meter during the idle gate. On a display with a step of 0.1 points or less, the gate puts a rise of up to 0.1 points per window down to them (`idle.probe_allowance_pp`). So on those two adapters, outside use below that rise passes the gate. The other adapters read their meter for free and get no allowance.
- `codex` reports no split by model. A task unit that starts a sub-agent on another model shows all tokens under one model. Nobody checked whether the tokens of a sub-agent are in the report at all [UNVERIFIED].
- `antigravity` reads cache writes only if a result names them. The price table has no cache write price for Gemini 4 on 2026-12-18. The Vertex AI pricing page lists one for two of the three Gemini 4 models, marked "Pricing for cache write effective January 12, 2027" (https://cloud.google.com/vertex-ai/generative-ai/pricing, read 2026-12-18). The notes of those rows in `data/pricing.json` give the prices.
- `claude-code` and `codex` read the token counts of a desktop run from the transcripts or rollout files in the folder of the benchmark. `codex` splits them by model from the turns of the rollout. `antigravity` reads no token counts of a desktop run, so its desktop figure counts whole tasks. `docs/METHODOLOGY.md` gives the size of that limit.
- `command` has no local activity check, no overage check and no version gate. The owner of the account carries those risks.

## Conventions that can fit one vendor better

These carry no vendor name, so the name scan passes them.

- The token weights. `WORK_WEIGHTS` counts output as 5, a cache write as 1.25 and a cache read as 0.1 of an input token. Before 2026-12-18 every row of the price table belonged to one vendor, and the weights have the shape of that vendor's rows. On 2026-12-18 every base row of the table priced output at 5 times input, and the rows of one vendor for prompts over 272,000 tokens priced it at 3.75 times. A cache read cost 0.025 to 0.1 times input, so the weight 0.1 is at the top of that range. A short-lived cache write, where billed, cost 1.25 times input. The weights cancel over whole suites. `weight_sensitivity` and `weight_sensitivity_unfit` repeat the fit with five other weightings (`flat`, `output_heavy`, `cache_low`, `cache_high`, `cache_write_high`) on the same runs.
- The token classes. The shared shape has two classes of cache write, by lifetime. A vendor that bills another class, such as storage time, has no slot for it.
- The cache write convention of the dollar layer (`api_default_cache_write`). It lowers the dollar figure of a harness that asks for the longer cache lifetime. Only a price row with two cache write prices can use it.
- The window kinds. A window that is not a session, a day, a week or a month gets the kind `other`, with no figure per month.
- The suite. Three small tasks in JavaScript, checked with `node --test`. A harness that is tuned for other work gets no credit for it.
- The default budgets. A plan whose main window has a coarse display needs more points per run than the default allows.
- The example configuration and data tables. `data/pricing.json`, `data/plans.json` and `config.example.json` cover Anthropic, Google and OpenAI. Every row says `primary_page` (retrieved 2026-12-17 or 2026-12-18). The review of 2026-12-18 read the Anthropic and Google pages and found the rows to match. It could not open the OpenAI pages. Search excerpts of those pages matched three of the four OpenAI price rows and the plan prices. The note of the fourth row says so. Another vendor needs `command` or an adapter of its own.

To see which vendors have rows today, run this command in the repository:

```
node -e "const c={};for(const [f,k] of [['plans','plans'],['pricing','models']])for(const r of require('./data/'+f+'.json')[k])c[f+' '+r.vendor]=(c[f+' '+r.vendor]??0)+1;console.log(c)"
```

A vendor with no price row gets every price-free figure and no dollar figure. A vendor with no plan row gets no figure per plan dollar and no tier check.

## What ran live

- The `claude-code` adapter ran against the live service on Linux in the build session, with one small model. The header of `bench/adapters/claude-code.mjs` says that the flags which task units get today did not run against a live service in this form. It also says that the finer meter reports ran only against the stand-in program.
- The `antigravity` adapter was checked live with zero-quota CLI commands on Linux (`agy 1.6.0` on 2026-12-18): `--version`, `login --status`, `usage --json`, `--settings <file> -p /config --output-format json`, `--settings <file> -p /permissions --output-format json`, `plugin list --json`, and `--print -` stdin handling (bare `--print` exits 2 with `flag needs an argument: -print`). No paid task unit ran. No output of these checks is stored in the repository.
- An earlier version of the `antigravity` adapter read cache reads as a part of input. On the example in the headless document it gave 2302 input tokens where the document shows 10415, with no flag. The examples in that document showed the error, and the adapter now follows them. That version never ran against the live service, so no result in this repository came from it.
- The `codex` adapter ran only against the stand-in program.
- The `command` adapter ran only against the stand-in program.
- Nothing ran on Windows. That covers the three PowerShell scripts, the quoting for `cmd.exe`, the stop of a process tree with `taskkill` and the lock file.
- The desktop comparison (`node bench/cli.mjs bracket`) ran only against the stand-in program and a simulated meter. No desktop app took part.
- The workflow that deploys the site (`.github/workflows/pages.yml`) did not run.
- `scripts/unix/install-cron.sh` ran against a stand-in for `crontab`. It did not run under a real cron daemon.
- The folder `data/results/` held no result file on 2026-12-17. `node bench/cli.mjs validate` prints the count.

## Recompute a published figure by hand

One raw result file holds everything that the figure of one run needs. This example is small enough for paper. The vendor, the model and the prices are invented.

### The raw data

The run has one cell, `example-model` at effort `high`. The weekly window has a display step of 1 point. The events are, in order:

| Event | Display | Tokens of the task unit |
|---|---|---|
| reading (idle gate) | 12 | |
| reading (baseline) | 12 | |
| task `explain` | | input 20,000, output 4,000 |
| reading | 12 | |
| task `bugfix` | | input 50,000, cache read 200,000, output 10,000 |
| reading | 13 | |
| task `feature` | | input 60,000, cache read 300,000, output 30,000 |
| reading | 14 | |
| reading (final) | 14 | |

### Step 1: work units

Multiply each token class by its weight and divide by one million.

- `explain`: (20,000 + 5 × 4,000) / 1,000,000 = 0.04
- `bugfix`: (50,000 + 0.1 × 200,000 + 5 × 10,000) / 1,000,000 = 0.12
- `feature`: (60,000 + 0.1 × 300,000 + 5 × 30,000) / 1,000,000 = 0.24

One suite is 0.04 + 0.12 + 0.24 = 0.40 work units.

### Step 2: readings

Two readings with no task between them count as one, the later one. That leaves four readings.

| Reading | Work so far (x) | Display (d) |
|---|---|---|
| 0 | 0 | 12 |
| 1 | 0.04 | 12 |
| 2 | 0.16 | 13 |
| 3 | 0.40 | 14 |

### Step 3: hard bounds with no tolerance

For two readings, (dd − q) / dx < s < (dd + q) / dx, with q = 1.

- Readings 1 and 3: dx = 0.36 and dd = 2. So s > 1 / 0.36 = 2.78.
- Readings 0 and 3: dx = 0.40 and dd = 2. So s < 3 / 0.40 = 7.5.

The four other pairs give wider bounds. The rate is between 2.78 and 7.5 points per work unit.

### Step 4: the tolerance of the code

The code lets the work of each reading be off by a tolerance. The tolerance is 2 × 0.05 × the square root of the sum of the squared sizes of the task units so far.

- Reading 1: 0.1 × 0.04 = 0.0040
- Reading 2: 0.1 × √(0.04² + 0.12²) = 0.0126
- Reading 3: 0.1 × √(0.04² + 0.12² + 0.24²) = 0.0271

A lower bound divides by dx plus both tolerances. An upper bound divides by dx less both tolerances.

- Readings 1 and 3: s > 1 / (0.36 + 0.0040 + 0.0271) = 2.557
- Readings 0 and 3: s < 3 / (0.40 − 0.0271) = 8.046

`analyzeResult` gives `slope_hard` 2.5567 to 8.0457 for this file.

### Step 5: the likelihood at one rate

Take s = 5. For each reading compute d + q − s × (x − t) and d − s × (x + t), where t is the tolerance.

| Reading | d + q − s × (x − t) | d − s × (x + t) |
|---|---|---|
| 0 | 13.000 | 12.000 |
| 1 | 12.820 | 11.780 |
| 2 | 13.263 | 12.137 |
| 3 | 13.136 | 11.864 |

The likelihood is the smallest value of the first column less the largest value of the second: 12.820 − 12.137 = 0.683. A rate outside the hard bounds gives a value of zero or less, which counts as zero.

### Step 6: the estimate

The median needs the likelihood on a grid, so it needs a computer. `slopePosterior` gives a median of 4.999 and a 95 percent range of 2.986 to 7.329 for this run.

The published figure comes from the pool. The pool widens the hard bounds of each run by the factor e^0.1 = 1.105: 2.5567 / 1.105 = 2.313 and 8.0457 × 1.105 = 8.892. With this one run, `summarize` gives a median of 4.991 and a range of 2.950 to 7.471.

### Step 7: the figures

- Points per suite: 4.991 × 0.40 = 1.996, with the range 1.180 to 2.988.
- Suites per window: 100 / 1.996 = 50.1, with the range 33.5 to 84.8.
- Suites per month: 50.1 × 4.348 = 217.8, with the range 145.5 to 368.5.
- Suites per plan dollar, at an invented plan price of 20 dollars a month: 217.8 / 20 = 10.9, with the range 7.3 to 18.4.

The half width of the range is (7.471 − 2.950) / 2 / 4.991 = 45 percent of the median. One run with two display steps gives no more than that.

### Step 8: the dollar layer

Take invented prices per million tokens: input 3, cache read 0.3, output 12.

- `explain`: 0.02 × 3 + 0.004 × 12 = 0.108
- `bugfix`: 0.05 × 3 + 0.2 × 0.3 + 0.01 × 12 = 0.330
- `feature`: 0.06 × 3 + 0.3 × 0.3 + 0.03 × 12 = 0.630

One suite costs 1.068 dollars at these prices. Then `usd_per_pp` is 1.068 / 1.996 = 0.535, `monthly_usd` is 217.8 × 1.068 = 232.6, and `multiple` is 232.6 / 20 = 11.6.

### The same check with the code

This command prints the pooled figure of every cell of one result file. Run it in the repository.

```
node --input-type=module -e "
import { readFileSync } from 'node:fs'
import { summarize } from './shared/analyze.mjs'
const [file, pricing = 'data/pricing.json', plans = 'data/plans.json'] = process.argv.slice(1)
const read = f => JSON.parse(readFileSync(f, 'utf8'))
const s = summarize([read(file)], read(pricing), read(plans))
for (const c of s.series[0].cells) {
  const w = c.windows[c.main_window_id]
  console.log(c.model, c.effort, c.main_window_id, w.status, JSON.stringify(w.slope_hard), JSON.stringify(w.pp_per_suite), JSON.stringify(w.value?.multiple ?? null))
}
" data/results/<submitter>/<account>/<run>.json
```

A second and a third argument name another price table and another plan table. A figure on the site pools up to 8 runs. Pass all files of the series to `summarize` in one list to get that figure.

## Checks on a submitted result

A result reaches the site through a pull request, or through a push by the owner of the repository. `.github/workflows/ci.yml` runs on both.

1. The job `test` runs `npm test`, which is the whole test suite.
2. The same job runs `node bench/cli.mjs validate`. The command checks `data/pricing.json`, `data/plans.json` and every file under `data/results/`.
3. The same job builds the site with `--strict`.
4. The job `submitter` runs `scripts/check-pr-results.mjs` on the changed paths of a pull request.

`validate` applies these checks to each result file:

- The schema of `shared/schema.mjs`. It rejects an unknown key, a wrong type and a value out of range.
- The private data patterns of `shared/privacy.mjs`, on every string of the file.
- The path. A file must sit at `data/results/<submitter>/<account id>/<run id>.json`, with the three names from inside the file.
- The run id. No two files may have the same one.

`check-pr-results.mjs` applies these checks to the changed paths:

- Every changed path under `data/results/` sits in the folder of the author of the pull request. So one person cannot file, change or delete runs under the name of another person.
- The folder names and the file name follow the rules for a submitter, an account id and a run id.
- A login listed in the repository variable `RESULTS_MAINTAINERS` may change any folder. The check then prints a note.

A pull request from a fork runs the workflow from its own merge commit. So a submitter could edit the check itself. The owner reads the changed files, and a change under `.github/` or `scripts/` in a results pull request is a reason to stop.

After the merge, `.github/workflows/pages.yml` validates the data again and builds the site from the main branch.

The checks cannot show that the numbers in a file are real. A submitter can write a file by hand that passes all of them. The defense is a second submitter on the same plan, and the raw events that every reader can inspect.

## Prices and plan facts

`data/pricing.json` and `data/plans.json` hold every price, every plan price and every claim of a vendor about its plans. This document repeats none of them.

A row is verified by its fields. `source_url` names the page, and it must start with `https://`. `retrieved` is the date of the read. `verified` says how the read was done.

| Value of `verified` | Meaning |
|---|---|
| `primary_page` | A person or a tool read the page of the vendor itself. |
| `search_excerpt` | The value comes from an excerpt in a search result. |
| `community` | The value comes from a report by a user. |
| `harness_cross_check` | Price rows only. The cost that a harness reported matched the row. |

The field is optional. A row without it says nothing about how it was read. A claim in a plan row carries its own `quote` and `source_url`.

To check a row, open its `source_url` and compare. The pages of a vendor change, so a mismatch can mean a newer price. A price row applies from its `effective_from` date.

## Terms of service

The benchmark runs only the program of each vendor itself, in a non-interactive mode of that program. It does not call an endpoint directly, read stored credentials or drive a user interface. The owner of each account decides whether to run it. Each account has a switch `unattended`. `config.example.json` sets it to `false` for every account of every vendor, so the scheduler starts none until the owner changes that.

Each note gives the address of its page and the date it was read. A note marked [UNVERIFIED] comes from an earlier build session, and nobody opened its page again. The notes are not legal advice.

- Anthropic, headless use. The help article says that "the Claude Agent SDK and claude -p still draw from your subscription limits". It does not say whether scheduled use is permitted. Source: https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan, read 2026-12-18. The earlier session also recorded "For now, nothing has changed" from the same page. [UNVERIFIED]
- Anthropic, consumer terms. The terms (effective 2025-10-08) prohibit access "through automated or non-human means, whether through a bot, script, or otherwise", except "via an Anthropic API Key or where we otherwise explicitly permit it". Source: https://www.anthropic.com/legal/consumer-terms, read 2026-12-18. Whether the documented headless mode is such a permission is for the owner of the account to judge.
- Google, terms. The terms page says that "running the unmodified Antigravity harness through its supported interfaces", including "using the Antigravity CLI in headless mode", "is permitted". The same clause forbids "modifying or bypassing the Antigravity runtime" and "sharing, pooling, or reselling individual entitlements across multiple users". Source: https://antigravity.google/terms, read 2026-12-18. The FAQ says that "running the unmodified Antigravity CLI in headless mode (agy -p)", including calling it from another harness, "is permitted under our Terms of Service": https://antigravity.google/docs/faq, read 2026-12-18.
- Google, scheduled runs. The page on unattended runs says: "In the CLI, use `/schedule` during an open chat, or trigger `agy -p` from your system scheduler." Source: https://antigravity.google/docs/learn/permissions-and-unattended-runs, read 2026-12-18.
- Google, polling. Recorded: a collaborator of the repository `google-antigravity/antigravity-cli` wrote in issue 2053 to "avoid unattended periodic background polling because each run triggers a live backend quota refresh". The earlier session read the issue through a page extraction tool. [UNVERIFIED]
- OpenAI. Nobody read the terms for this project.
- xAI. Recorded from search results only: the consumer terms limit the publication of benchmark results unless others can repeat the tests. [UNVERIFIED]

## Facts nobody verified

- Whether any meter is linear over its whole range.
- How long each meter trails the usage. `node bench/cli.mjs sample` measures it on a live account.
- The display step of each meter, and whether a display rounds or truncates.
- Whether the task flags of the `claude-code` adapter work as its header describes: a settings file together with `--safe-mode`, the value `default` for `--permission-mode`, and ask rules with `--permission-prompts none`.
- What the init event of that harness shows as the model for a short family name.
- What the overage fields of that harness mean on an account with paid overage on. This includes `rate_limits.extra_usage.is_enabled` of its finer reports.
- How much of a window one meter probe of `claude-code` or of the second source of `codex` uses. The idle gate assumes 0.1 points at most.
- Everything about the live behavior of the `codex` harness: the shape of the meter output, the sandbox and the permission rules.
- The live behavior of the `antigravity` harness beyond the commands in "What ran live": the sandbox, the permission rules and the token report of a task unit. Its token fields are documented only through examples, and no task unit ran live.
- Whether the `antigravity` harness accepts `agentMode` "" and `toolPermission` in a `--settings` file, and whether print mode then refuses commands as the documents say.
- Whether `node --test` runs inside the terminal sandbox of the `antigravity` harness on Windows.
- Whether the tokens of a sub-agent are inside the token report of a `codex` task unit.
- The facts in the two worked examples of `docs/ADDING_A_VENDOR.md`.
- Whether paid credits are spent with no question once a limit is reached. The runner assumes that they are.
- Whether a push by deploy key keeps the scheduled workflows of a public repository active.

## How to check the benchmark yourself

1. Run `node --test "tests/*.test.mjs"`.
2. Run `node bench/cli.mjs validate`.
3. Run `node scripts/simulate.mjs --reps 5 --weeks 8`. It compares the pooled figure with a known truth.
4. Read the header of each file in `bench/adapters/` and compare it with the table above.
5. Search the shared code for a branch on a vendor: `grep -rn "vendor ===" shared bench/runner.mjs bench/bracket.mjs`. The command must print nothing.
6. Take one result file and recompute its figure, as in the worked example.
7. Build the site from the raw files and compare it with the published site.
8. Run the benchmark on your own account and submit the result.
