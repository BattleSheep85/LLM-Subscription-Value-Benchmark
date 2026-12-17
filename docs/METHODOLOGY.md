# Methodology

This document says what the benchmark measures and how it computes each figure. The code is the reference. Where a rule has a name or a constant in the code, this document gives that name. `docs/AUDIT.md` says how to check the benchmark for bias.

## Terms

| Term | Meaning |
|---|---|
| harness | The coding agent program of a vendor, for example its command-line tool. |
| adapter | The file in `bench/adapters/` that drives one harness. |
| window | One limit of a plan with its own meter. Its kind is `session`, `daily`, `weekly`, `monthly` or `other`. |
| display | The value that a meter shows for a window, in percent used. |
| point | One percentage point of a window. |
| reading | One read of the display of every window. |
| task unit | One task that one model does once. |
| suite | The three standard tasks, each done once. |
| cell | One model at one effort level. |
| series | The runs of one submitter on one account label, through one adapter and one surface. |
| work unit | One million weighted tokens. |
| rate | Points per work unit, for one cell on one window. |

## What the benchmark measures

The headline is the share of a plan window that one suite uses, for one cell of one series. Its unit is points per suite. It comes with a central 95 percent range. The analysis reads no price table for it, and it computes it the same way for every vendor.

Three figures follow from the headline with no price of a model:

- Suites per window: 100 divided by the points per suite.
- Suites per month: suites per window times the windows in a month. `PERIODS_PER_MONTH` in `shared/analyze.mjs` holds 365.25 / 7 / 12 for a weekly window, 365.25 / 12 for a daily window and 1 for a monthly window. A session window and a window of kind `other` have no such figure.
- Suites per plan dollar: suites per month divided by the monthly plan price in `data/plans.json`.

A dollar layer sits on top. It exists only for a model with a price row in `data/pricing.json`. The section "The dollar layer" describes it.

## What the benchmark does not measure

- The quality of a model. The task check shows only whether the agent finished the task.
- Speed.
- Other work. The suite is three small coding tasks on one small project. A long session with a large context can use a plan in another proportion.
- Every account. A figure comes from the accounts that submitters measured, at the times they ran.
- The future. A vendor can change an allowance at any time. The pooling rules notice a change only after some runs.
- A desktop app, unless a submitter ran the desktop comparison for it.
- The terms of a vendor. The owner of an account decides whether a run is allowed.

## The suite

The suite is in `bench/workload/tasks.mjs`. The fixture project is in `bench/workload/fixture/base`. Every vendor gets the same files and the same prompt text.

| Task | Rights | What the prompt asks | What the check needs |
|---|---|---|---|
| `explain` | read | Explain one function in at most 150 words. | Every file that was there before has the same bytes. |
| `bugfix` | edit | Find why a test fails and fix the code. | The three test files are unchanged and `node --test` passes. |
| `feature` | edit | Add one function with tests. | Two test files are unchanged, `node --test` passes, and a hidden test passes. |

Each task unit starts from a fresh copy of the fixture and a fresh session of the harness. The prompts do not name the benchmark.

The check gives `task_ok`. A task unit with `task_ok` false still counts as work, and the run gets the flag `task_not_completed`. A new file does not fail the `explain` task, because a harness can keep its own state in the work folder. `files_created` records the count of new files.

A task unit fails (`ok` false) when the harness reports an error, runs out of time or reports no tokens. It also fails when the work ran on another model than the cell names. `docs/AUDIT.md` lists the one exception per adapter.

Every adapter runs a task unit with the default tool set of its harness. An adapter limits the rights of a task only through the permission mechanism of that harness. So the tool descriptions of a default session count as usage for every vendor. The permission mechanisms differ, and `docs/AUDIT.md` lists the differences.

`workloadFingerprint()` hashes the fixture files, the prompts, the changes made before a task, the rights profile and the hidden test. A result records it in `harness.bench_version`, after the package version. The hash does not cover the check rules.

The check runs `node --test` in the work folder. That executes code that the model wrote, on the benchmark machine, outside the sandbox of the harness.

## One run, step by step

`bench/runner.mjs` does one run on one account. The defaults below are in `DEFAULTS` in `bench/config.mjs`.

1. The command line takes a lock file in the temporary folder of the system. A second run on the same machine stops at once with a message.
2. The adapter checks the login. A login that is not ready ends the run as `skipped_auth`. So does a login that bills to an API key or to credits.
3. A login whose billing the harness cannot confirm also ends the run as `skipped_auth`. With `allow_billing_unknown` on the account, the run goes on and gets the flag `billing_unconfirmed`.
4. The runner takes a first reading. A reading that fails ends the run as `error`. Paid overage in use ends the run as `skipped_near_limit`. Paid overage that is switched on does the same, unless the account sets `allow_overage_enabled`.
5. The idle gate waits `idle.wait_seconds` (300) and reads again. The wait is quiet when no window moved by a display step. Where the adapter can see local sessions, no such session may show use of the login in the last `idle.recent_activity_minutes` (10). One quiet wait is enough when nothing moved. After a wait that was not quiet, the gate needs two quiet waits in a row, and the run gets the flag `idle_gate_saw_movement`. After `idle.attempts` (3) waits with no pass, the run ends as `skipped_not_idle`.
6. The last reading of the idle gate is the baseline. A window at `budget.stop_at_used_pp` (85) or more ends the run as `skipped_near_limit`.
7. The runner orders the cells. The list rotates by the week number, which is the count of whole weeks since 1970-01-01 UTC. One cell is the repeated cell: the last cell of the rotated list (`"filler": "rotate"`), a cell that the account names, or none. The repeated cell runs last.
8. Each cell runs `suites_per_cell` (1) suites. The adapter starts the harness for each task unit with a time limit of `unit_timeout_seconds` (900). After the limit the runner stops the process tree.
9. After each task unit the runner waits `meter.settle_seconds` (15) and takes a reading. With `meter.every_units` above 1 it reads after every Nth task unit. It always reads after the last task unit of a cell and after a task unit that raised a stop.
10. After each task unit the runner applies the stop rules below.
11. After its suite, the repeated cell does the same three tasks again and again (role `filler`). It stops at the first stop rule that applies.
12. The runner waits `meter.final_wait_seconds` (60) and takes a last reading. It skips this step after a failure.
13. The runner checks the result against the schema and returns it. The command line writes the file after each account. With `git.publish` it also commits and pushes the file at that point.

### Stop rules

| Rule | Condition | Constant or key |
|---|---|---|
| Precision target | The range of the repeated cell on its main window is within 10 percent of the estimate, from this run alone. | `budget.target_rel_half_width` (0.1) |
| No single rate | The readings of the repeated cell on its main window fit no rate. | status `inconsistent` |
| Budget | A window moved up by its budget since the count started. | `budget.max_pp` (session 25, daily 10, weekly 2, monthly 2, other 2) |
| Near the limit | A window shows 85 percent used or more. | `budget.stop_at_used_pp` |
| Task cap | The run started 150 task units. | `budget.max_units` |
| Time cap | The run took 120 minutes. | `budget.max_minutes` |
| Stale meter | By the rate of earlier runs the work is worth 3 times two budgets plus two steps, and the window moved less than one budget. | `budget.stale_meter_factor` (3), flag `meter_stale` |
| No movement | No window moved after 30 task units. | `budget.max_units_without_movement`, flag `no_meter_movement` |
| Paid overage | A task unit or a reading shows paid overage in use. | flag `overage_in_use` |
| Limit reached | The harness reports that a limit stopped a task unit. | |
| Wrong billing | A task unit reports billing other than the subscription. | flag `not_subscription_billing` |
| Failures | Three task units in a row failed, or a reading failed. | |

The first two rules apply only to the repeated cell. The rule for the precision target reads no price.

The stale meter rule needs earlier runs. The command line passes up to 12 earlier results of the account, and the runner uses the last 8 usable ones.

### Status of a run

| Status | Meaning |
|---|---|
| `ok` | Every planned suite task unit ran, and the meter was not stale. |
| `partial` | A stop rule cut the suites short, or the meter was stale. A run that stopped on a failure after two readings and one task unit is also `partial`. |
| `skipped_auth`, `skipped_not_idle`, `skipped_near_limit` | A gate stopped the run before the first task unit. |
| `error` | The run has fewer than two readings or no task unit. |

### What the budget means

A budget caps how far a run moves the display of a window, in points. The runner adds up every rise between two readings of a window. It checks the budget after each reading.

The count starts at the baseline for the suites of the other cells. It starts again at the first reading of the block of the repeated cell. So a run can move a display by up to about two budgets less one step. With a whole-percent weekly meter and the default budget of 2, that is 3 points. The last task unit before a stop can add what one task uses.

The count starts again for this reason. A budget that also counted the movement of an earlier cell stopped the block of a cheap model at a point that depended on the display offset. In the simulation that tilted the weekly figure of the cheap cell 12 to 23 percent high.

A budget that the other cells reach ends the run before the repeated cell starts. The run is then `partial`.

A window that counts something other than percent has no budget. Windows named in `budget.ignore_windows` have none either. A run with no percent window gets the flag `no_percent_window`, and only the task cap and the time cap limit it. A budget below two display steps gets the flag `budget_below_two_steps`.

## The meter model and the estimator

The code is in `shared/stats.mjs`.

A meter shows the display d = q × floor((p + o) / q). Here p is the true percent used, q is the display step, and o is an unknown offset from 0 up to q. One offset covers a display that rounds down, rounds to nearest or rounds up. In one block of work, p = a + s × x. Here x is the work done so far and s is the rate.

The hard bounds come first. Take two readings with work dx between them and a display difference dd. Then (dd − q) / dx < s < (dd + q) / dx. `slopeBounds` applies this to every pair of readings. The rates that fit all readings are the interval between the largest lower bound and the smallest upper bound.

The likelihood comes next. For a given rate, the offsets that fit every reading form an interval. `offsetLength` gives its length. Nothing favors one offset, so that length is the likelihood of the rate. Separate segments multiply.

The estimate is a median. The prior is flat in the logarithm of the rate. `slopePosterior` sums the likelihood on a grid of 4096 points over the hard interval. It reports the median and the central 95 percent range. It also keeps 200 equally likely points for later steps.

The status of an estimate is one of four values.

| Status | Meaning |
|---|---|
| `none` | No segment has two readings with work between them. |
| `inconsistent` | No rate fits the readings. The run gets the flag `inconsistent:<window>`. |
| `upper_only` | The display never moved by a full step. Only "one suite uses less than X" is known. |
| `estimate` | The display moved. A median and a range exist. |

With `upper_only`, the field `pp_per_suite_max` holds the bound. Suites per window then have a lower end only, and the site writes "at least N suites".

Usage from outside the benchmark can only push a display up. So it cannot make the bound "less than X" too low.

A stop rule that looks only at the display does not change a likelihood. So the budget and the precision target do not tilt the estimate of the block that they stop.

### Blocks, segments and sources

A block is a row of task units of one cell with the readings around them. Work counts from the start of the block. The reading before a block is its start only when no other cell worked after that reading. Each cell gets its own estimate from its own blocks. The analysis computes no rate for a whole run, because a run mixes models.

Two readings with no task between them count as one reading: the later one. When the display rose by a step between the two, the meter trails the work. The run gets the flag `late_meter_step:<window>`, and the estimate allows a lag. With a lag, a reading may show the meter as it was before the last task unit. Only a reading after a quiet wait counts in full.

A request that a harness makes to read its meter is usage too. The result records it with the role `meter_probe`. Its tokens count as work of the block it falls in. Above 5 percent of the work of a cell, the run gets the flag `meter_requests_over_5pct_of_work`.

A new segment starts when the display goes down. It also starts when the reset time differs from the first reset time of the segment by more than 120 seconds. The run gets the flag `window_reset_midrun:<window>`. A reset time that moves along with the clock marks a rolling window (`rolling_window:<window>`). The analysis then ignores the reset time.

A harness can have more than one meter source. Each source keeps its own readings and its own step, which is the smallest step that the source declared in the run. For each cell and window, the analysis picks the source that brackets the most work per display step. That choice does not depend on what the readings say. The run gets the flag `mixed_sources:<window>`.

A reading can carry a spread between repeated reads (`spread_pp`). The analysis then widens the step to q plus twice the largest spread.

## Work units and token weights

The work axis is the same for every vendor. One work unit is one million weighted tokens. `WORK_WEIGHTS` in `shared/analyze.mjs` holds the weights.

| Token class | Weight |
|---|---|
| input | 1 |
| cache read | 0.1 |
| cache write (both lifetimes) | 1.25 |
| output (with reasoning) | 5 |

The weights are a fixed convention. No price table sets them, and no vendor published how its meter counts tokens. They matter between two readings inside a suite. Over a whole number of suites they cancel, because the figure is the rate times the work units of one suite.

`weight_sensitivity` shows how far a pooled figure moves under two other weightings (`ALT_WEIGHTS`). One counts every class as 1. The other counts output as 10. The value is the larger of the two relative changes of the median, on the same runs.

When a task unit of a cell has no token report, the axis of that cell is whole suites. Only readings after a whole suite in suite order count. The run gets the flag `work_counted_in_suites`.

## Tolerances

Three constants say how exact the model is. They are assumptions. Nobody measured them for any vendor.

| Constant | Value | Meaning |
|---|---|---|
| `WORK_TOLERANCE` | 0.05 | The counted work of one task unit can be off by 5 percent of that unit (one standard deviation). The error adds up like a random walk. A reading gets twice the standard deviation as its tolerance. |
| `SUITE_TOLERANCE` | 0.25 | On the suite axis, one suite can differ from the next by 25 percent (one standard deviation). |
| `RUN_SPREAD` | 0.1 | The rate of one run can differ from the common rate of pooled runs by a factor of up to e^0.1, about 1.105, either way. |

A reading with a tolerance t can stand for any work from x − t to x + t. That only widens the bounds.

## The size of a suite

`suiteSize` gives the work units of one suite for a cell. It is the sum, over the three tasks, of the mean work units of that task. The mean takes every task unit with `ok` true in the pooled runs, from suites and from repeats. A cell with no such task unit for one of the tasks has no figure.

The standard error comes from the spread between task units of the same task. A task that ran once takes the mean relative spread of the tasks that ran more often.

Points per suite is the rate times the size of a suite. When the standard error exists, the range covers both parts.

## Pooling over runs

`summarize` groups the results into series. For each series it pools the last 8 usable runs that share the plan, the protocol version and the suite list of the latest usable run.

A run is usable (`usable`) when three conditions hold. Its status is `ok` or `partial`. It has at least two readings and one task unit. It has neither the flag `not_subscription_billing` nor the flag `overage_in_use`. A run with the flag `idle_check_skipped` is usable. So is a run with `billing_unconfirmed`.

`poolCellWindow` pools one cell on one window. The rules, in order:

1. A run whose own readings fit no rate is left out (`unfit_run_ids`).
2. The pool takes runs from the newest to the oldest. It widens the hard bounds of each run by `RUN_SPREAD`. A run whose bounds do not overlap the kept runs is left out.
3. A run that was left out is an odd run (`dropped_run_ids`) when an older kept run contradicts it. The rate that it shows came and went, so it saw usage from outside the benchmark. With no such older run, the rate changed. Every run from that one back then belongs to the time before the change, and the pool leaves those runs out. A kept run that fits both rates contradicts nothing.
4. The pool splits the kept runs at every point into the newest m runs and the runs before them. `sameRateFactor` gives the odds of one common rate against a second rate within a factor 3. At odds of 3 to 1 for a change (`CHANGE_ODDS.possible`), the pool keeps only the newest m runs and reports a change.
5. A change is clear only when more than one run on each side carries it. When the bounds of the two groups do not overlap, two runs on each side must lie apart from the other group. When they overlap, the odds must reach 20 to 1 (`CHANGE_ODDS.clear`), with two runs or more on each side. A clear change sets `rate_changed`. Any other change sets `possible_change`.
6. Of the runs that remain, the pool uses only as many of the newest as the precision target needs (`POOL_TARGET`, 0.1). The others are `spare_run_ids`.
7. `poolPosterior` computes the pooled estimate. Each run can sit off the common rate by the factor of `RUN_SPREAD`.

When the newest run alone differs from all runs before it, the data cannot tell a change of allowance from outside usage in that run. The pool then holds that one run and sets `possible_change`. A second run at the new rate makes the change clear. A next run at the old rate makes the newest run an odd run.

A change of allowance moves every model of a plan. One cell alone often cannot say when the rate changed, because a run in which it did little work fits both rates. So `poolSeries` places a change for the whole series, on each window:

1. The candidate points are the start times of the pooled runs, except the oldest run.
2. For each point, each cell gives its odds for another rate from that point on. `sameRateFactor` computes them from the runs of the cell after the point and before it. The odds of the cells multiply.
3. `JOINT_ODDS` caps what one cell counts for. The cap is 10 to 1 while only one run on a side carries the difference, and 100 to 1 otherwise. A cell counts against a change by 100 to 1 at most. So one cell with one differing run cannot reach 20 to 1 alone.
4. A cell whose runs on one side of a point fit no common rate rules that point out.
5. The point with the highest product wins. Between equal points the later one wins. When the product reaches 20 to 1 (`CHANGE_ODDS.clear`), the series has a change at that point.
6. Each cell then pools only its runs from that point on (`cut_at`), unless its own change is later. Its field `change` holds the odds of the series and the earlier figure of the cell, and the cell reports `rate_changed`. A cell with no run after the point keeps its old figure with the mark `predates_change`.
7. A change that one cell shows and the series has not confirmed marks the other cells. A cell with an estimate keeps its figure and gets `pending_change`. A cell with no estimate leaves out its runs from before that point, because a bound from before a change can be too low.

The field `change` holds `since`, `since_run_id`, `odds`, `clear`, `ratio` and the earlier figure. `ratio` is the new rate over the old rate.

A meter that trailed the work in one pooled run counts as one that can trail in every pooled run (`lag_allowed`). `runs_agree` is true when no run was odd and no change was found.

## The display step guard

A display can move in coarser steps than the harness declares. A bar that moves in fifths is one example. Such a display shows only values on a coarse grid that starts at zero. A step that is too fine makes a range too narrow, and nothing else in the analysis would notice.

`displayStep` tests whether every displayed value sits on a grid coarser than the declared step. On a display with the declared step, a value sits on a grid m times as coarse one time in m. Each distinct starting value above zero counts as one piece of evidence. Each distinct size of a rise counts as one more. The first piece proves nothing, because the grid comes from the values themselves. The guard takes the coarser step when chance explains the grid with a probability of 1 in 20 or less (`STEP_ODDS`).

So a step 20 times the declared one shows in one run that started above zero. A step 5 times the declared one needs two runs, and a step twice the declared one needs five. Pooled runs share the evidence. The run gets the flag `coarser_step_seen:<window>`. The fields `step_pp` and `step_declared_pp` hold both steps.

Until the evidence is in, such a display is measured too narrowly, by up to the factor between the two steps. An owner who knows the step sets `meter.step_pp`.

## The main window

`mainWindow` picks the window that the headline of a series refers to. It prefers a window with no scope, then a percent window, then the longest kind (monthly, weekly, daily, session, other), then a window marked primary. Where a plan has only scoped windows, each cell takes the window of that kind that its own work moved the most.

## Tier checks

A plan row in `data/plans.json` can hold a claim, for example "5 times the usage of the base plan". `summarize` checks each claim. It needs a series on the plan and a series on the base plan from the same submitter, adapter and surface.

For each cell that both series ran, the ratio is the rate of the base plan over the rate of the plan. A plan that gives m times the usage gives a ratio of m. The claim names a window kind, and the check uses the window of that kind in each series.

| Verdict | Condition |
|---|---|
| `below_claim` | The 99 percent range of the ratio lies below the claim. |
| `above_claim` | The 99 percent range lies above the claim. |
| `consistent_with_claim` | The 95 percent range holds the claim, and its upper end is at most 1.5 times its lower end. |
| `not_yet_resolved` | A ratio exists and none of the three conditions holds. |
| `not_yet_bounded` | One side has no estimate yet. |
| `inconsistent_run` | One side has readings that fit no rate. |
| `no_common_cell` | The two series ran no common cell. |
| `base_has_no_such_window`, `plan_has_no_such_window` | One series has no window of the kind the claim names. |

A verdict against a claim needs the 99 percent range, because the table has many rows.

## Surface checks

A surface check compares the same account on the same plan through two surfaces. One is the command line. The other is a desktop app, measured with `node bench/cli.mjs bracket`. A person or the scheduler of the app does one task in the app, and the benchmark reads the meter before and after.

The ratio is the points that the tasks use through the other surface over the points that the same tasks use through the command line. More tokens for the same task and a higher charge per token both show in it.

| Verdict | Condition |
|---|---|
| `uses_more` | The 99 percent range lies above 1. |
| `uses_less` | The 99 percent range lies below 1. |
| `about_the_same` | The 95 percent range holds 1, and its upper end is at most 1.5 times its lower end. |
| `not_yet_resolved` | A ratio exists and none of the three conditions holds. |
| `not_yet_bounded`, `inconsistent_run`, `no_common_cell` | As for tier checks. |
| `tasks_not_comparable` | Both sides have an estimate, and the command-line series has no figure for the same tasks. |

A desktop run has the same gates as a command-line run. It has no budget in points, because it holds one task.

## The dollar layer

The dollar layer prices the tokens of a suite at API list prices. `costOfUsage` in `shared/cost.mjs` is the one function that does this, for every vendor. An adapter never supplies a dollar figure for a published number.

| Field | Meaning |
|---|---|
| `suite.usd` | API list price of one suite. |
| `usd_per_pp` | Dollars of API list price per point. |
| `monthly_usd` | API list price of the suites that fit in a month. |
| `multiple` | `monthly_usd` over the monthly plan price. |
| `multiple_range` | The smallest and the largest `multiple` over the cells of a series. |

`suite.usd` is a sum over the three tasks. For each task it takes the mean API list price of the task units that count for the size of a suite.

Every dollar field is null when a model has no price row. It is never 0. The run gets the flags `unpriced_model` and `cost_incomplete`.

`findPrice` picks the price row. The vendor must match. The model id must equal `model` or match a pattern in `match`. The most specific pattern wins, then the latest `effective_from` that is not after the run date. A row can hold a tier for long prompts. The tier then prices the whole task unit, with the flag `long_prompt_tier_whole_unit`. Without the size of the largest prompt, the base tier applies and the run gets the flag `price_tier_assumed`.

Cache writes have two prices in some tables. The headline of the dollar layer prices them at the rate that an API customer gets by default (`api_default_cache_write`). `suite.usd_as_reported` prices each token class as the harness reported it.

The price-free figure comes first for two reasons. The first reason is that it needs no price row, so every vendor gets it. The second reason is that `multiple` is relative to the API list prices of each vendor. A vendor with high API prices looks better by it. Suites per plan dollar does not have that property.

`data/pricing.json` and `data/plans.json` hold the prices. Each row has a `source_url` and the date `retrieved`. The field `verified` says how a person or a tool checked the row.

## Flags

A flag is a short id on a run. `shared/flags.mjs` holds the one list, with a label and one sentence for each flag. The site prints that list. `tests/flags.test.mjs` compares it with the flags that the code sets.

## Private data

A result file holds measurements and labels. `shared/privacy.mjs` holds one list of patterns: e-mail addresses, home folder paths, credentials and long ids. The bench removes every match from error text before it stores the text. The validator rejects a result file with a match, and it rejects every unknown key.

The patterns are no proof. A bare user name with no path around it passes. The submitter handle, the account label and the run id are the choice of the owner, so the id patterns do not apply to those three fields.

## What the simulations showed

Each result here comes from a simulated meter with a known true rate. The simulated meter is linear in work units. A real meter may not be. The results check the estimator, the stop rules and the pooling rules. They say nothing about any vendor.

`scripts/simulate.mjs` runs such a check. Each campaign is a row of weekly runs through the real runner and the real analysis. The meter shows whole percent, a session window moves eight times faster, and two cells run with the default budgets.

The build session recorded four results. The scripts behind the first three are not in the repository, so a reader cannot run them again. The pooling rules changed again after the fourth, and the table below repeats it with the present rules.

- The estimator alone, 300 trials per case. The mean of the median over the truth was 0.996 to 1.0005 when one task unit moved the true value by half a display step or more. The 95 percent range held the truth in 92 to 97 percent of the trials. With little information (8 runs of 3 task units of 0.2 steps) the mean was 0.915 and the coverage 0.95. So a figure with a wide range sits several percent low, inside its range.
- The budget rule. Before the count started again at the repeated block, the weekly figure of the cheap cell was 12 to 23 percent high. After the change it was within 1.2 percent of the truth.
- A change of allowance by a factor 1.5, with the earlier pooling rules. Four weeks later the pooled figure was still 19 percent off, and its range held the truth in 27 percent of the cases.
- Pooling rules of a later stage, 10 campaigns per case. With no change, both cells were within 2 percent, and no campaign reported a change. Two runs after a change by 1.5, the cheap cell was within 1 percent, and the expensive cell was 14 percent off with a wide range. Four runs after it, both were within 1 percent.

The numbers below come from `scripts/simulate.mjs` and the analysis code as they were on 2026-12-17, with the default seed. Each case has 40 campaigns. In the two cases with a change, six runs came before the change and four came after it.

| Command options | Cell | Mean of median over truth | Truth in range | Pool cut at a change | Possible change |
|---|---|---|---|---|---|
| `--reps 40 --weeks 8` | cheap | 1.004 | 1.00 | 0.00 | 0.00 |
| | expensive | 1.006 | 1.00 | 0.00 | 0.00 |
| `--reps 40 --weeks 10 --change-at 6 --factor 1.5` | cheap | 1.004 | 1.00 | 0.93 | 0.07 |
| | expensive | 1.039 | 0.97 | 0.95 | 0.00 |
| `--reps 40 --weeks 10 --change-at 6 --factor 2` | cheap | 1.008 | 1.00 | 1.00 | 0.00 |
| | expensive | 1.013 | 1.00 | 1.00 | 0.00 |

Each value except the first column of numbers is a share of the 40 campaigns. Every campaign had an estimate for both cells. The column "Pool cut at a change" counts a campaign when the cell reports `rate_changed`, or when a change of the series cut its pool.

In the second case the pool of the expensive cell was cut at a change in 38 of 40 campaigns. Its figure was 4 percent high on average, and its range held the truth in 39 of 40 campaigns.

Two runs after a change by 1.5 the figures were worse. With `--reps 10 --weeks 8 --change-at 6 --factor 1.5`, the range of the expensive cell held the truth in 6 of 10 campaigns, and its pool was cut at a change in 6 of 10. The mean figure was 1 percent low. The cheap cell was within 1 percent, and its range held the truth in all 10 campaigns.

In the third case 11 of the 400 runs ended as `partial`, because the doubled rate reached a budget before the suites were complete.

One more case shows what a small budget does. With `--reps 5 --weeks 8 --rates 0.3,6` one suite of the expensive cell needs more than the weekly budget of 2 points. Of the 40 runs, 20 ended as `partial`. The cheap cell had an estimate in 1 campaign of 5, with a half width above 100 percent. The owner fixes this with a larger budget or fewer cells.

## Limits

- The meter model is linear: the same work moves the true value by the same amount. Nobody verified this for any vendor. A meter that charges more near a limit, or at some hours, breaks it.
- The token weights and the three tolerances are assumptions.
- A whole-percent meter needs several runs. The worked example in `docs/AUDIT.md` moves a display by two steps and gives a half width of 45 percent.
- A figure with a wide range sits low. The site shows a range with no point value when the half width is above 50 percent of the median.
- A change of allowance by a factor 1.5 takes two to four weekly runs to show on a whole-percent meter. Until then the pool mixes runs at the old and the new rate. Two runs after such a change, the range of the expensive cell held the truth in 6 of 10 simulated campaigns.
- A change that only the newest run shows can be outside usage in that run.
- Outside usage can only push a display up. The bound "less than X" survives it. The lower end of a range and a verdict against a claim do not. The idle gate lowers the chance, and it cannot see usage that starts after the gate.
- A meter that trails the work by more than the waits allow gives readings that fit no rate, or a rate that is too low. `node bench/cli.mjs sample` shows how a meter moves with no work.
- A display with a coarse step that the harness did not declare is measured too narrowly until the guard has its evidence.
- A rolling window drops old usage all the time. With no reset time in the readings, the analysis cannot see that, and the plan looks larger.
- A plan with a suite that needs more than the budget of its main window starves the other cells.
- A harness with no token report gets whole suites as its work axis. A surface check then resolves only a difference of about a factor two. In the test scenario a true ratio of 1 gave a range of 0.68 to 1.95 from three tasks.
- The path of an agent through a task varies. Token use for the same task can differ from run to run, and the points per suite follow it.
- A task unit that starts a second model reports tokens of two models. The model check looks at the model with the most output tokens.
- The harness of each vendor adds its own system prompt and tool descriptions. They count as usage. That is what a subscriber of that harness gets, and it is not the same work for every vendor in tokens.
- The permission mechanisms differ by harness, so the rights of a task differ. `docs/AUDIT.md` lists them.
- The check of a task says nothing about quality.
- The dollar layer uses list prices on the run date. It ignores batch prices, discounts and price changes after the run.
- One suite is three small tasks. A share of a window for this suite does not transfer to other work by a fixed factor.
- Several adapters never ran against a live service. `docs/AUDIT.md` says which.

## Who wrote the benchmark

The harness was written with Claude, an AI model of Anthropic. In that one sentence the word harness means the benchmark program. The site build reads the sentence from this document and prints it at the foot of every page.

Anthropic is one of the vendors that the benchmark measures. That is a conflict of interest. `docs/AUDIT.md` says how a reviewer checks the code and the documents for bias.
