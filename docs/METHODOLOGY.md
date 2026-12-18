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
4. The runner takes a first reading. A reading that fails ends the run as `error`. A reading whose meter request was billed to anything but the plan ends the run as `skipped_auth`. Paid overage in use ends the run as `skipped_near_limit`. Paid overage that is switched on does the same, unless the account sets `allow_overage_enabled`.
5. The idle gate waits `idle.wait_seconds` (300) and reads again. The wait is quiet when no window moved by a display step. Where the adapter can see local sessions, no such session may show use of the login in the last `idle.recent_activity_minutes` (10). One quiet wait is enough when nothing moved. After a wait that was not quiet, the gate needs two quiet waits in a row, and the run gets the flag `idle_gate_saw_movement`. After `idle.attempts` (3) waits with no pass, the run ends as `skipped_not_idle`. The checks of step 4 apply to every reading of the gate.

   Some harnesses show the meter only with a model response. A reading there sends one small request first (a meter probe), and that request moves the meter too. On a display with a step of 0.1 points or less, a probe moves the display at almost every reading. With a probe, the gate counts such a window as moved only when it rose by one step plus 0.1 points (`PROBE_ALLOWANCE_PP` in `bench/runner.mjs`). On a coarser display one step counts, as without a probe. The 0.1 points are an assumption. If a probe costs more, every wait looks busy and the run ends as `skipped_not_idle`. Outside use below that rise passes the gate.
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
| Paid overage | A task unit or a reading shows paid overage in use. A reading shows paid overage switched on, and the account does not set `allow_overage_enabled`. | flags `overage_in_use`, `overage_enabled` |
| Limit reached | The harness reports that a limit stopped a task unit. | |
| Wrong billing | A task unit or a meter probe reports billing other than the subscription. | flag `not_subscription_billing` |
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

A request that a harness makes to read its meter is usage too. The result records it with the role `meter_probe`. Its tokens count as work of the block it falls in only when it ran on the model of the block. That holds when every model the probe reports is the model of the cell, or the model that did most of the output of a good task unit of the same cell in that run. A harness can take a short name for a cell and report the full id, and the second test covers that case. A helper model that a unit also used does not pass it. A probe on another model costs the meter at a rate that the analysis does not know. Counted one for one, its tokens would move the rate of the block down when the probe model costs less. Left out, as they are, its cost stays on the block and moves the rate up. Leaving them out is the smaller error when the probe model costs less than about half the model of the block. Probe work above 5 percent of the work of a cell sets the flag `meter_requests_over_5pct_of_work`.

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

The weights are a fixed convention, and no vendor published the exact weights of its meter. On 2026-12-18 every base row of `data/pricing.json` priced output at 5 times input. The rows of one vendor for prompts over 272,000 tokens priced it at 3.75 times input. A cache read cost 0.025 to 0.1 times input, and in 9 of the 11 base rows it cost 0.05 or less, so the weight 0.1 is at the top of that range. A short-lived cache write, where billed, cost 1.25 times input. Before 2026-12-18 every row of the table belonged to one vendor, and the weights have the shape of that vendor's rows. Google writes that its plans draw quota down "according to API pricing" ([Google, 2026-05-19](https://antigravity.google/blog/changes-to-antigravity-plans/)). If that holds for each class of token, a Google meter counts a cache read at 0.05 of an input token, half the weight used here. The weights matter between two readings inside a suite. Over a whole number of suites they cancel, because the figure is the rate times the work units of one suite.

`weight_sensitivity` shows how far a pooled figure moves under five other weightings (`ALT_WEIGHTS`): `flat` (all 1), `output_heavy` (output 10), `cache_low` (cache read 0.05), `cache_high` (cache read 0.25) and `cache_write_high` (cache write 2). The value is the largest relative change of the median among the weightings that fit the same runs. Each weighting also takes the size of a suite from the same runs as the figure, spare runs included, and the display step of the figure, so only the weighting differs. When another weighting makes the readings fit no single rate, `weight_sensitivity_unfit` is true and the site prints a caution note.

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

`suiteSize` gives the work units of one suite for a cell. It is the sum, over the three tasks, of the mean work units of that task. For a pooled figure, the mean takes only the task units with `ok` true in the runs that agree with the figure (`run_ids` and `spare_run_ids`). Runs from before a change, odd runs and unfit runs are left out. A cell with no such task unit for one of the tasks has no figure. The earlier figure of a change takes the size of a suite from its own runs. So when the tasks used more or fewer tokens after the change, the two figures per suite differ by another factor than the ratio of the rates.

The standard error comes from the spread between task units of the same task. A task that ran once takes the mean relative spread of the tasks that ran more often. On the work-unit axis, a run stops at its precision target only when the repeated cell has two complete suites, so that the spread between suites is measured, or when every task of the suite has two good tries or two failed ones. A task that keeps failing never completes a suite, and more tries of it would not measure that spread either.

Points per suite is the rate times the size of a suite. When the standard error exists, the range covers both parts.

## Pooling over runs

`summarize` groups the results into series. For each series it pools the last 8 usable runs that share the plan, the protocol version and the suite list of the latest usable run.

A run is usable (`usable`) when three conditions hold. Its status is `ok` or `partial`. It has at least two readings and one task unit. It has neither the flag `not_subscription_billing` nor the flag `overage_in_use`. A run with the flag `idle_check_skipped` is usable. So is a run with `billing_unconfirmed`.

`poolCellWindow` pools one cell on one window. The rules, in order:

1. A run whose own readings fit no rate is left out (`unfit_run_ids`).
2. A run that another cell of the series found odd on this window, reading high there, is left out too, unless no other run would remain. Usage from outside during a run can reach every cell of that run. Such a run is listed in `dropped_run_ids`.
3. The pool takes runs from the newest to the oldest. It widens the hard bounds of each run by `RUN_SPREAD`. A run whose bounds do not overlap the kept runs is left out.
4. A run that was left out is an odd run (`dropped_run_ids`) when an older run reads lower than it. That is an older kept run, or a run from before the pool whose bounds agree with the kept runs. Outside usage only raises a reading, so only a run that reads lower can show that another run saw it. `summarize` passes up to 8 runs from before the pool for this (`CONTEXT_RUNS`). These context runs never enter a figure. A kept run that fits both rates contradicts nothing. Only the odd runs that read higher than the rate they are taken against pass to the other cells by rule 2.
5. When no older run reads lower than a run that was left out, the rate changed. Every run from that one back belongs to the time before the change, and the pool leaves those runs out. Where the earlier rate is higher than the kept runs, this needs two runs or more at the earlier rate that the kept runs rule out, context runs that agree with them included. One such run alone stays an odd run. Where the earlier rate is lower, one run is enough, because outside usage cannot lower a reading. The earlier rate comes from the largest group of those runs whose bounds share a rate. Between two groups of one size, the group at the lower rate wins, because outside usage only adds to what a meter shows. A run before the change that reads above the earlier rate, and not below the later one, is an odd run. Every other run before the change is not.
6. The pool splits the kept runs at every point into the newest m runs and the runs before them. `sameRateTest` in `shared/stats.mjs` says how well one common rate explains the runs, and how well a second rate within a factor 3 for the newest m runs explains them. The split that the second rate explains best is the candidate. Splits within 0.01 of it in log odds count as equal (`TIE_LOG_ODDS`), and of those the later point wins. At odds of 3 to 1 for a change there (`CHANGE_ODDS.possible`), the pool keeps only the newest m runs and reports a change.
7. A change is clear only when three conditions hold. The odds reach 20 to 1 (`CHANGE_ODDS.clear`), or the bounds of the two groups do not overlap. Each side has two runs or more. With any one run left out, on either side, the other runs still give odds of 3 to 1 or more for a change. A clear change sets `rate_changed`. Any other change sets `possible_change`. The pool also notes whether three runs or more carry the newer side, with any two of them left out (`firm`). Rules 9 and 10 of the series use it.
8. Of the runs that remain, the pool uses only as many of the newest as the precision target needs (`POOL_TARGET`, 0.1). The others are `spare_run_ids`.
9. `poolPosterior` computes the pooled estimate. Each run can sit off the common rate by the factor of `RUN_SPREAD`.

When the newest run alone differs from all runs before it, the data cannot tell a change of allowance from outside usage in that run. The pool then holds that one run and sets `possible_change`. A second run at the new rate makes the change clear when the change still shows with either run left out, by rule 7 above and rule 5 of the series. A change that one cell alone shows needs a third run, by rule 9 of the series. A next run at the old rate makes the newest run an odd run.

A change of allowance moves every model of a plan. One cell alone often cannot say when the rate changed, because a run in which it did little work fits both rates. So `poolSeries` places a change for the whole series, on each window:

1. The candidate points are the start times of the pooled runs, except the oldest run.
2. Each cell votes at each point. The test behind the vote is `splitScan` in `shared/stats.mjs`. It takes every run of the cell that fits a rate on its own, and the context runs. It leaves out each run that any cell found odd, reading high, on that window by the rules above. A point needs two runs or more before it, context runs included. One run at the old end can be odd, and with nothing older there is no way to tell.
3. The test allows any run to be odd. A run reads high, by up to a factor 30, with a prior of 3 percent (`ODD_RUN_SHARE`). It reads low with a prior of 0.3 percent (`ODD_LOW_SHARE`). Beyond a factor 30 the prior falls by a factor e for each further factor of about 5.5, the square root of 30. This tail adds half as much again, so a run far above every other run is odd under every hypothesis and makes no change on its own. Otherwise it is at the rate of its side. Outside usage only adds to what the meter shows, so a high odd run is ten times as likely as a low one. With these priors, one newest run at four times the earlier rate favours a change over an odd run by about 5 to 1, and one at twice the earlier rate by about 40 to 1. The second rate lies within a factor 3 of the first with a prior of 75 percent, and within a factor 30 with a prior of 25 percent. So a change by a factor 8 counts as a change and not as a set of odd runs.
4. A vote has two parts. The first is the odds of the cell for a change at its own best point over no change at all. `JOINT_ODDS` caps this part at 10 to 1. The cap is 100 to 1 in two cases: the change at that point is clear by the conditions of rule 7 above, judged with the same test, or the rate falls there on a fixed, non-bouncing window. Outside usage cannot lower a fixed meter that only counts up, so one run that reads lower is stronger evidence than one that reads higher. On a rolling window, or on a display whose value moves back and forth (`spread_pp` above 0), a fall in one run keeps the cap of 10 to 1. The second part has no cap. Every other point loses by as much as it explains the runs of the cell worse than the cell's best point does. A vote is never below 1 to 100. So a cell that is sure of a change still says where it was, and one cell with one higher run cannot reach 20 to 1 alone.
5. The votes of the cells multiply. The point with the highest product wins. Points within 0.01 of it in log odds count as equal, and of those the later point wins. A product of 3 to 1 or more is a possible change of the series at that point. A product of 20 to 1 or more is a clear change when two conditions hold. Each side of the point has two runs or more, context runs included. With any one run left out, from the pool or the context, the product at that point is still 3 to 1 or more. Usage from outside during one run can reach every cell of that run, so the odds of several cells do not replace a second run.
6. After a clear change, each cell pools only its runs from that point on (`cut_at`) and reports `rate_changed`. Its field `change` holds the odds of the series and the earlier figure of the cell. The earlier figure comes from the largest group of its runs before the point whose bounds share a rate. Runs that other cells found odd are left out of it. A cell with no run after the point keeps its old figure with the mark `predates_change`.
7. Every cell should show about the same change. A cell whose range for the ratio lies wholly above the range of another cell may rest on outside usage. Its change counts as possible, by rule 8.
8. After a possible change, a cell whose runs since the point give an estimate with a half width of 50 percent of the median or less (`SINCE_CHANGE_WIDTH`) pools only those runs and reports `possible_change`. When the change is real, that figure is right. When the runs since the point saw usage from outside instead, it is too high, and the mark says that it can be. Every other cell shows the figure from its runs before the point, with the mark `pending_change`. Where the runs before the point give only a bound, the cell shows the figure from its runs since the point with `possible_change` instead, because a bound from before a change may no longer hold. A point just before the best one with a product within a factor 3 of the best is almost as good. The runs between such a point and the best one could be on either side, so the figure from before leaves them out. The runs before and after the point are never pooled together.
9. A cell keeps a change of its own in place of the change of the series in two cases. Its own change is later than the point of the series, and its own point explains its runs better by 3 to 1 or more. Or its own change is clear and the change of the series is only possible. A clear change of one cell at a point that the series did not place as clear needs three runs or more after it that still show it with any two of them left out (`firm`). Otherwise it counts as possible. Outside usage in two runs that both fall on the repeated block of one model looks the same as a change of that model alone.
10. A possible rise of one cell alone, where the series has no change, stands only when the votes of all cells multiply to 1 or more at its point or at a later one. A cell can place a change at a run in which it did little work, one run before the run that carries its evidence, so the later points count too. Below 1 at all of them, the series favours no change there. A change of the allowance of a plan would show in the other cells too, so usage from outside during a run is the likely cause. The cell then shows the figure from its runs before that point, with the mark `lone_change`. That figure can be an upper bound, which holds when outside usage raised the runs since. Runs that any cell found odd are left out of it. Where that figure shows a rise of its own of the same kind, the rule applies to it again. A possible fall stands, because outside usage cannot lower a meter. A rise that three runs or more carry, with any two of them left out (`firm`), stands too. A vendor can change the rate of one model, and outside usage in three runs on the work of that model is unlikely.

The field `change` holds `since`, `since_run_id`, `odds`, `clear`, `ratio` and the earlier figure. `ratio` is the new rate over the old rate.

A meter that trailed the work in one pooled run counts as one that can trail in every pooled run (`lag_allowed`). `runs_agree` is true when no run was odd, no change was found, and the figure carries none of the marks `pending_change`, `predates_change` and `lone_change`.

## The display step guard

A display can move in coarser steps than the harness declares. A bar that moves in fifths is one example. Such a display shows only values on a coarse grid, which starts at zero or at a fixed offset. A step that is too fine makes a range too narrow, and nothing else in the analysis would notice.

`displayStep` tests whether every displayed value sits on a grid coarser than the declared step. On a display with the declared step, a value sits on a grid m times as coarse one time in m. Each distinct starting value above zero counts as one piece of evidence, and starting values on one line of the grid count once. Each distinct size of a rise counts as one more. The first piece proves nothing, because the grid comes from the values themselves. A grid with a fixed offset (19.718, 20.718, 22.718 on a display of thousandths) shares no useful divisor with zero. For it, `displayStep` takes the greatest common divisor of the rises. This test takes only a step 10 times the declared one or more. Every value must sit on that grid, and the evidence is each distinct rise multiple after the first and each distinct starting value after the first. A looser test for rounded values (3.33, 6.67, 10) takes a step only when every rise is a whole number of steps. Values near one another (40, 41, 42) sit on one line of a step as large as themselves, so they give no evidence for it, and a rise of one point rules it out. The guard takes the coarser step when chance explains the grid with a probability of 1 in 20 or less (`STEP_ODDS`). The tests run one after another on the same values, so the chance that one of them takes a wrong step can be somewhat above 1 in 20 for a single run with two rises.

So a step 20 times the declared one shows in one run that started above zero. A step 5 times the declared one needs two runs, and a step twice the declared one needs five. Pooled runs share the evidence. The run gets the flag `coarser_step_seen:<window>`. The fields `step_pp` and `step_declared_pp` hold both steps.

Until the evidence is in, such a display is measured too narrowly, by up to the factor between the two steps. An owner who knows the step sets `meter.step_pp`.

## The main window

`mainWindow` picks the window that the headline of a series refers to. It prefers a window with no scope, then a percent window, then the longest kind (monthly, weekly, daily, session, other), then a window marked primary. Where a plan has only scoped windows, each cell takes the window of that kind that its own work moved the most. Where the main window has no scope and did not move in the pooled runs of a cell, while a scoped window of the same kind and unit moved, that cell takes the scoped window that moved the most. A cell that has no reading of the main window takes the window of that kind and unit that its work moved the most.

## Tier checks

A plan row in `data/plans.json` can hold a claim, for example "5 times the usage of the base plan". `summarize` checks each claim. It needs a series on the plan and a series on the base plan from the same submitter, adapter and surface. Each pair of such series gets its own rows, which name both accounts.

For each cell that both series ran, the ratio is the rate of the base plan over the rate of the plan. A plan that gives m times the usage gives a ratio of m. The claim names a window kind, and the check uses the window of that kind in each series. A claim that names none (`unspecified`) is checked on each kind of window that the latest run of the plan shows for the whole plan, not for one group of models.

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
| `no_unscoped_window` | The claim names no window kind, and the runs of the plan or of the base plan show only windows of one group of models. |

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

The build session recorded three earlier results. The scripts behind them are not in the repository, so a reader cannot run them again.

- The estimator alone, 300 trials per case. The mean of the median over the truth was 0.996 to 1.0005 when one task unit moved the true value by half a display step or more. The 95 percent range held the truth in 92 to 97 percent of the trials. With little information (8 runs of 3 task units of 0.2 steps) the mean was 0.915 and the coverage 0.95. So a figure with a wide range sits several percent low, inside its range.
- The budget rule. Before the count started again at the repeated block, the weekly figure of the cheap cell was 12 to 23 percent high. After the change it was within 1.2 percent of the truth.
- A change of allowance by a factor 1.5, with the earliest pooling rules. Four weeks later the pooled figure was still 19 percent off, and its range held the truth in 27 percent of the cases.

The table below comes from `scripts/simulate.mjs` and the analysis code of this repository on 2026-12-17, with the default seed 7 and 20 campaigns per case. Each command starts with `node scripts/simulate.mjs --reps 20`. The cheap cell has the true rate 0.3 points per work unit and the expensive cell 1.5. In the cases with a change, the rates change before run 6 (counted from 0), so `--weeks 8` leaves two runs after the change and `--weeks 10` four.

The columns, per cell, from the pooled figure after the last run:

- Estimate: share of campaigns with an estimate that carries no mark.
- Median over truth: mean, over those estimates, of the median over the true points per suite at the end.
- In range: share of those estimates whose 95 percent range holds that truth.
- Half width: mean half width of the range over its median.
- Marked: share of campaigns whose figure carries `pending_change`, `predates_change` or `lone_change`. These figures are not in the three columns before. In brackets, the share of them whose range holds the truth from before the change.
- Clear and Possible: share of campaigns whose figure reports a clear or a possible change.

| Options | Cell | Estimate | Median over truth | In range | Half width | Marked | Clear | Possible |
|---|---|---|---|---|---|---|---|---|
| `--weeks 8` | cheap | 1.00 | 1.003 | 1.00 | 0.092 | 0.00 | 0.00 | 0.00 |
| | expensive | 1.00 | 1.009 | 1.00 | 0.134 | 0.00 | 0.00 | 0.00 |
| `--weeks 7 --change-at 6 --factor 1.5` | cheap | 0.50 | 0.668 | 0.00 | 0.096 | 0.50 (1.00) | 0.00 | 0.00 |
| | expensive | 1.00 | 0.918 | 0.50 | 0.212 | 0.00 | 0.00 | 0.50 |
| `--weeks 8 --change-at 6 --factor 1.5` | cheap | 1.00 | 0.997 | 1.00 | 0.138 | 0.00 | 0.45 | 0.55 |
| | expensive | 0.70 | 1.071 | 1.00 | 0.301 | 0.30 (0.83) | 0.45 | 0.25 |
| `--weeks 10 --change-at 6 --factor 1.5` | cheap | 1.00 | 1.001 | 1.00 | 0.110 | 0.00 | 1.00 | 0.00 |
| | expensive | 1.00 | 1.046 | 1.00 | 0.221 | 0.00 | 1.00 | 0.00 |
| `--weeks 8 --change-at 6 --factor 2` | cheap | 0.85 | 1.009 | 1.00 | 0.162 | 0.05 (1.00) | 0.90 | 0.05 |
| | expensive | 1.00 | 0.970 | 1.00 | 0.324 | 0.00 | 0.90 | 0.10 |
| `--weeks 10 --change-at 6 --factor 2` | cheap | 1.00 | 1.007 | 1.00 | 0.137 | 0.00 | 1.00 | 0.00 |
| | expensive | 1.00 | 1.006 | 1.00 | 0.229 | 0.00 | 1.00 | 0.00 |
| `--weeks 10 --change-at 6 --factor 1.25` | cheap | 0.95 | 0.982 | 0.74 | 0.095 | 0.05 (1.00) | 0.15 | 0.55 |
| | expensive | 1.00 | 0.973 | 0.80 | 0.191 | 0.00 | 0.15 | 0.40 |
| `--weeks 10 --change-at 6 --factor 0.67` | cheap | 1.00 | 1.001 | 1.00 | 0.097 | 0.00 | 1.00 | 0.00 |
| | expensive | 1.00 | 1.007 | 1.00 | 0.141 | 0.00 | 1.00 | 0.00 |
| `--weeks 8 --change-at 6 --factor 5` | cheap | 0.45 | 1.277 | 1.00 | 1.149 | 0.00 | 1.00 | 0.00 |
| | expensive | 1.00 | 1.056 | 1.00 | 0.275 | 0.00 | 0.95 | 0.05 |
| `--weeks 10 --change-at 6 --factor 5` | cheap | 0.75 | 0.890 | 1.00 | 1.181 | 0.00 | 1.00 | 0.00 |
| | expensive | 1.00 | 1.067 | 1.00 | 0.196 | 0.00 | 0.95 | 0.05 |
| `--weeks 10 --change-at 6 --factor 0.2` | cheap | 1.00 | 0.900 | 1.00 | 0.498 | 0.00 | 1.00 | 0.00 |
| | expensive | 1.00 | 1.000 | 1.00 | 0.102 | 0.00 | 1.00 | 0.00 |
| `--weeks 8 --step 0.1` | cheap | 1.00 | 0.996 | 1.00 | 0.095 | 0.00 | 0.00 | 0.00 |
| | expensive | 1.00 | 1.008 | 1.00 | 0.102 | 0.00 | 0.00 | 0.00 |
| `--weeks 8 --rates 1,5` | cheap | 0.90 | 1.090 | 1.00 | 0.559 | 0.00 | 0.00 | 0.00 |
| | expensive | 1.00 | 1.002 | 1.00 | 0.167 | 0.00 | 0.00 | 0.00 |

What the table says:

- With no change, no campaign reported a change, and every range held the truth. A display in steps of 0.1 points narrows the ranges of the expensive cell from 13 to 10 percent.
- One run after a change by 1.5, half the campaigns showed no sign of it. In those, both figures still showed the old rate with no mark. In the other half the expensive cell had its repeated block in that run: it showed a possible change with a figure at the new rate, and the cheap cell showed its figure from before with the mark.
- From the second run after a change by 1.5 or 2 on, every estimate was either near the new truth, with the truth in its range, or marked as a figure from before the change. Six of the seven marked figures held the old truth.
- A clear change needs two runs or more on each side of it. With two runs after a change by 1.5, the cheap cell showed a clear change in 9 of 20 campaigns and a possible one in the other 11. The expensive cell showed a clear change in 9, a possible one in 5, and a marked figure from before the change in 6. With two runs after a change by 2, 18 of 20 campaigns showed it as clear. With four runs after either change, every campaign showed it as clear. In some campaigns where the change stayed possible, the odds for it were 20 to 1 or more, but it did not show with every single run left out.
- A change by a factor 5 or 0.2 is far outside the band of a factor 3 that the series test expects first. It was still clear in all 20 campaigns for the cheap cell, and in 19 of 20 for the expensive one, which showed a possible change in the last. In the detailed output of `--weeks 8 --factor 5`, every campaign placed the change at run 6.
- After a rise by a factor 5, one suite of the expensive cell uses most of the weekly budget of 2 points. Of the runs, 26 of 160 and 48 of 200 ended as `partial`. The cheap cell then often had one usable run since the change: an estimate in 9 of 20 and 15 of 20 campaigns, with a half width above 100 percent, and an upper bound in the others. After a fall to 0.2, the cheap cell moves the whole-percent display by 0.02 points per suite. Its figure sat 10 percent low on average, with a half width of 50 percent.
- A change by 1.25 stays hard to see. Four runs after it, the change was clear in 3 of 20 campaigns and possible in 8 to 11. The ranges held the truth in 74 to 80 percent of the estimates, because some pools still held runs from both sides. A change of 25 percent is close to the spread of `RUN_SPREAD` that the pool allows between runs.
- In the two cases with a factor 2, 3 of 160 and 7 of 200 runs ended as `partial`, because the doubled rate reached a budget before the suites were complete. With `--weeks 8` the cheap cell then had only an upper bound in 2 of 20 campaigns.
- With the rates 1 and 5, one suite of the expensive cell uses most of the weekly budget of 2 points. Of the 160 runs, 68 ended as `partial`. The cheap cell had an estimate in 18 of 20 campaigns, with a half width of 56 percent on average. The owner fixes this with a larger budget or fewer cells.

To see one line per campaign and model, add `--detail`. `--dump DIR` saves the result files of each campaign, and `--from DIR` analyses saved campaigns again without new runs.

## Limits

- The meter model is linear: the same work moves the true value by the same amount. Nobody verified this for any vendor. A meter that charges more near a limit, or at some hours, breaks it.
- The token weights and the three tolerances are assumptions.
- A whole-percent meter needs several runs. The worked example in `docs/AUDIT.md` moves a display by two steps and gives a half width of 45 percent.
- A figure with a wide range sits low. The site shows a range with no point value when the half width is above 50 percent of the median.
- One run after a change of allowance by a factor 1.5, half the simulated campaigns showed no sign of it, and every figure still showed the old rate with no mark. From the second run on, each figure was near the new rate or marked as from before the change. A change by a factor 1.25 stayed hard to see four runs after it.
- A change that only the newest run shows can be outside usage in that run. The page calls it a possible change.
- Usage from outside in the two newest runs that say much about the rate, in every model, looks the same as a change of allowance. The page reports a clear change until a later run shows the old rate again.
- Outside usage that raises one run by about a third can stay in the pool. Each run may sit off the common rate by `RUN_SPREAD`, and the bounds of such a run still overlap those of the others. In a simulation of 8 weekly runs with one run 1.3 times high in every model, 5 of 20 campaigns (with that run fourth of eight) and 8 of 20 (sixth of eight) had an unmarked figure 13 to 17 percent high, and each of those ranges missed the truth. As the newest run it gave a mark or a possible change in all 20. At a factor 1.2 or 1.5, no unmarked figure was more than 10 percent off.
- When the first run after a change also saw usage from outside, the pool leaves it out as an odd run. The series then places the change one run late.
- A run that one model finds odd leaves the votes of every model. A run that one model finds odd by chance costs the others evidence, so a small change can stay possible for a run longer.
- The prior share of runs that read low (`ODD_LOW_SHARE`) is a choice. No meter seen so far reads low. A meter that counts too little in some runs would make a fall look clearer than it is, because a fall that one run shows counts for up to 100 to 1. A simulation put one run at half the true rate in every model. That run sat at each of the eight newest places of a series of 8 or 11 weekly runs, with three seeds each. In 23 of the 48 campaigns, a figure of one of the two models with narrow ranges missed the truth by more than 10 percent. Each of those figures was marked, 12 as a possible change and 11 as a figure from before a rise. At two thirds of the rate it was 30 of 48, one of them unmarked. At 0.8 it was 14 of 48, one of them unmarked.
- A rise of one model that one or two of its runs with much work carry looks like outside usage on the work of that model. The page shows the figure from before the rise, marked, until three such runs carry it. A simulation doubled the rate of one model. With one or two such runs after the rise, that figure missed the new rate in 16 of 18 campaigns. With three, all 12 campaigns showed a possible change whose range held the new rate.
- A change of allowance right after the first run of a series looks the same. No model has two runs with much work before it, so the series cannot place it. A simulation raised every rate by a factor 1.5 or 2 from the second run on. Every campaign of 4 runs showed figures from before the change, marked, and no change. With 6 runs, 5 of 6 campaigns did so at 1.5 and 1 of 6 at 2. With 8 runs, none did. A model with little work then pools runs from both sides with no mark. At a factor 3, its range missed the truth in 1 to 4 of 6 campaigns.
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

The benchmark program was written with Claude, an AI model of Anthropic. The site build reads that sentence from this document and prints it at the foot of every page.

Anthropic is one of the vendors that the benchmark measures. That is a conflict of interest. `docs/AUDIT.md` says how a reviewer checks the code and the documents for bias.
