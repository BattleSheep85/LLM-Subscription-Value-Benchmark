# Methodology

This document describes what the benchmark measures and how one run works. It also shows how a meter reading becomes a number, and where the numbers can be wrong. The protocol here is version 1.0.0. Every result file records the protocol version and a fingerprint of the workload.

## What the benchmark measures

It measures one quantity: how many percentage points of a plan's usage meter a fixed piece of work consumes. This document writes a percentage point as "pp".

The headline per model and effort is "pp per suite": the share of the plan window that one pass through the standard tasks uses.

Every other figure on the site is arithmetic on that quantity and on public prices:

- API-equivalent cost per point. The same tokens have a cost at the vendor's API list price. Divide that cost by the meter movement.
- Window value. This is 100 times the cost per point. A full window of the plan costs this much on the API, for this kind of work.
- Monthly value. This is the window value times the number of windows in an average month (365.25 / 7 / 12 for a weekly window).
- Value multiple. This is the monthly value divided by the plan's monthly price.
- Tier ratio. This is the cost per point on one plan over the cost per point on a base plan from the same vendor. A "5x" claim is a claim about this number.

The benchmark does not measure answer quality or speed, and it does not rank vendors. It records whether the agent completed each task for one reason. An agent that stops early uses few tokens, and the record makes that visible.

## The workload

The workload is one small Node.js project ("stockroom", in `bench/workload/fixture/base`) and three tasks on it:

1. `explain`: explain one function in at most 150 words. The agent changes no files.
2. `bugfix`: a test fails. Find the cause, fix the code, run the tests.
3. `feature`: add one function with tests, then run the tests.

The three tasks are one suite. Every vendor gets the same files and the same prompt text. The prompts read like ordinary requests and do not mention a benchmark.

Each task runs in a fresh copy of the project and in a fresh session. The session has no user settings, no memory files and no extra tools. The agent can read and edit files in the work folder, and it can run one command, `node --test`.

After a task, the benchmark checks the result itself. For `bugfix`, the tests must pass and the test files must be the same as before. For `feature`, the benchmark copies in an acceptance test that the agent never saw. For `explain`, every file must be the same as before.

The tasks are small on purpose. The budget sets the cost of a run in plan terms, and the task size does not. Small tasks give more meter readings for each point spent.

## One run

A run is one account on one harness. The steps are:

1. Login check. The benchmark removes environment variables that move billing to an API key. Then it confirms that the harness has a subscription login. If not, the run stops.
2. Idle gate. The benchmark reads the meter, waits five minutes, and reads it again. The run starts only if the meter did not move. It also needs the machine to have no recent session on the same login. The benchmark tries the gate three times and then records the run as skipped.
3. Standard suites. A "cell" is one model with one effort setting. Each configured cell runs the suite once. The cell order rotates by week, so no cell always runs first.
4. Filler. One cell repeats the tasks until the run reaches its budget or its precision target. The filler cell rotates by week.
5. Final readings. The benchmark waits and reads the meter again, so a slow meter has time to show all the work.

The benchmark reads the meter after every unit. It stops the run at once in three cases: the run reaches a budget, a window shows 85% used, or the harness reports paid overage.

The site shows skipped runs too. They prove that the automation is alive, and they show how often an account was busy.

## From meter readings to a number

A plan meter shows usage in steps, often whole percent. The benchmark knows its own token use exactly. A plain before-and-after difference can be wrong by a full step at each end. That is too coarse for a run that moves the meter by two or three steps. So the harness reads the meter after every unit of work, and the estimator uses all of those readings.

The estimator uses every reading and makes one assumption. During a run, the true meter value is a straight line in the benchmark's own cumulative cost: `p = a + s * x`. The display shows that value rounded to a step `q` in some fixed way (floor, round or ceiling). Then each reading `i` with display `d_i` obeys

    d_i <= a' + s * x_i < d_i + q

and any two readings `i < j` give

    (d_j - d_i - q) / (x_j - x_i)  <  s  <  (d_j - d_i + q) / (x_j - x_i).

The slopes that fit all readings are the intersection of these pairwise bounds. The result is an exact interval, and it assumes no distribution. Cost per point is `1 / s`, so the interval gives a floor and a ceiling in dollars per point.

Three properties follow.

- The estimate has no ceiling until the display steps two times. Until then the site shows "at least $X per point".
- After two steps, the width of the interval depends on the size of one unit of work, not on the size of a meter step. The benchmark knows the cost between the two steps to within one unit at each end.
- If no straight line fits, the analysis flags the run as `inconsistent`. Other usage moved the meter, or the meter was late, or the meter does not weight tokens in proportion to their API price.
- Usage from outside the benchmark can only push the meter up. It can make a plan look smaller. It cannot lift the floor above the truth.

### Pooled figure

The site also shows a pooled figure over the last eight runs of an account on the same plan. It counts only from step to step. For each run it takes the own cost between the first and the last observed step of the display, and the meter movement between those two steps. The pooled figure is the sum of those costs divided by the sum of those movements.

The first-to-last difference is not used, because it is biased. A run stops when the display reaches the budget, so the last reading comes right after a step. The first reading comes at a random place between two steps. The displayed movement is then about half a step larger than the true movement. At a budget of 2 points, that makes a plan look about 25% smaller than it is. Between two steps the true movement is exact, and both ends are found the same way, so the stopping rule cannot tilt the figure. A test in `tests/analyze.test.mjs` simulates 300 such runs and checks that the pooled figure stays within 5% of the truth.

Each step happened somewhere between two readings. The estimator takes the middle of that gap, and the error it reports comes from the two gaps of each run. A run with fewer than two steps adds nothing to the pooled figure. It still adds its floor.

The pooled figure assumes a constant plan allowance across those weeks. The analysis checks that assumption: if the exact intervals of two pooled runs do not overlap, the site says that the runs disagree. Then the allowance changed, or one run saw outside usage.

## Cost at API prices

Each harness reports token counts in its own shape. Every adapter converts them to one shape with five classes: uncached input, cache reads, short-lived cache writes, long-lived cache writes, and output. Output includes reasoning tokens.

One function prices that shape from one table, `data/pricing.json`. Each price row names its source page and the day someone read it. The benchmark never guesses a price. If a model has no row, the analysis marks the run `cost_incomplete`.

Some harnesses report a dollar figure of their own. The result file keeps it as a cross-check only.

### Cache-write convention

Some harnesses request a longer-lived prompt cache on a subscription login than they request with an API key. Longer-lived cache writes cost more on the API. If the benchmark priced them as reported, the plan would get credit for dollars that an API customer does not pay by default. So the headline figures price cache writes at the API default rate. The site shows the as-reported figure next to it.

## What the value figures do not tell you

The value multiple compares a plan with the same vendor's API prices. A vendor with a high API price gets a high multiple for the same tokens. The multiple does not rank vendors.

For comparisons across vendors the site shows work-based figures per model and effort: pp per suite, and the number of standard suites that fit in one window, in one month and in one plan dollar. These figures depend on the model, so the site shows the task completion counts beside them.

The analysis computes pp per suite in two ways. The direct way uses only the meter steps seen while that one model ran, and it needs two steps inside that block of units. The derived way multiplies the API cost of the suite by the account's points per dollar from the whole run. The derived figure assumes that the meter charges each model in proportion to its API list price. Where both exist the site shows both, and a gap between them means that the assumption fails for that model.

Monthly value assumes that the owner uses the whole weekly allowance every week on this kind of work. Few people do that. A short session window also limits how fast the owner can use the weekly allowance.

`data/plans.json` lists bundled extras (API credits, other products, priority access) in its notes. No measured figure includes them.

## Tier checks

The benchmark tests a tier claim only when someone read the vendor's own page directly. `data/plans.json` stores the quote and the link. The measured ratio is the cost per point on the higher plan over the cost per point on the base plan. It uses the window that the claim names.

Both plans need runs from the same submitter, with the same harness and surface. The verdict is one of four: below the claim (the whole interval is under it), above it, consistent with it, or not yet bounded.

The two plans are separate accounts, and their runs happen at different times. The site shows how many days apart the two runs were.

## Budget and precision

On a whole-percent meter, a run must see the display step two times. From a random start that takes between 1 and 2 points of the window, 1.5 on average. No method that reads a whole-percent display can do it for less.

The default budget is 2 points of a weekly window and 25 points of a session window per run, so a weekly run stops right after the second step. The precision then depends on the unit size. If one unit costs 5% of a meter step, the range is about plus or minus 5%.

On a large plan, one meter step is a lot of work. A run that reaches the unit limit or the time limit before the second step gives a floor and no pooled figure. The owner can raise those limits for that account, or accept the floor.

Some harnesses report the meter to one decimal. There the same run sees about ten times as many steps.

A larger budget buys precision with plan allowance. The account owner makes that choice per account in the configuration.

## Known limits

- Meter lag. A slow meter makes readings inside a run too low. The harness waits before each reading. A constant lag moves both steps of a run by the same amount, so it does not change the step-to-step figure. A lag that varies does. The `sample` command shows how a given meter behaves.
- Equal steps. The step-to-step figure assumes that the display steps at equal distances of true usage. A meter that rounds in a different way at different levels breaks that assumption.
- Outside usage. The idle gate cannot see usage smaller than one meter step. Such usage widens or breaks the single-run interval, and it pushes the pooled figure toward a smaller plan.
- Token weighting. The straight-line model assumes a meter that counts tokens in proportion to API prices, across token classes and across models. The site shows per-cell figures, so a meter that weights one model differently is visible.
- Promotions, resets and peak rules. Vendors change allowances and grant resets, and some count usage differently at busy times. Runs carry timestamps, and the weekly schedule does not change.
- Account differences. A vendor can meter accounts differently during a rollout. Results from more submitters help. The site labels each series with its submitter.
- Effort names. An effort level name means different things on different models and vendors. The site reports each cell as measured and does not match cells across vendors.
- Harness overhead. Each harness sends its own system prompt and tool definitions. That overhead is real plan consumption, so the figures include it.
- Workload identity. The fixture is public, so a vendor can recognize it. The prompts are ordinary, the runs are small, and the raw data is public.
- Small sample. Each run is one account at one time. Read a single run as an observation and the pooled figure as the estimate.

## Desktop apps

A script cannot drive a desktop app without automating its user interface, and this project does not do that. The desktop comparison brackets the app's own run instead:

1. Prepare the same project folder.
2. Read the meter through the command-line harness of the same account.
3. Let the app run the task. The owner starts it, or the app's own scheduler does.
4. Wait until the session is quiet, then read the meter again.

Some apps write session records that the adapter can read. Then the result has token counts. Otherwise it has meter movement only.

## What "blind" means here

- The analysis code has no branch on a vendor name. Vendor facts enter only through data files with sources.
- Every vendor gets the same files, the same prompts and the same rights.
- The method was in place before any comparison data existed. The protocol version changes when the method changes.
- The raw result files are public, so anyone can compute every number again.
- `docs/AUDIT.md` lists every vendor-specific choice and every known asymmetry.

The harness was written with Claude, an Anthropic model. That is a conflict of interest, and it is the reason the audit list exists.
