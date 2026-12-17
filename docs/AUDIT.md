# Audit list

This file is for any person or model that checks the benchmark for bias. It lists each place where the code treats a vendor differently. It also lists each fact that nobody verified and each known weakness in the numbers. A difference that is not on this list is a defect. Please open an issue for it.

## Conflict of interest

Claude, an Anthropic model, wrote this harness in a Claude Code session. The repository owner asked for a design that favors no vendor. The owner also said that models from other vendors will audit it. Read every choice below with that in mind.

## Where vendor-specific code and facts live

Vendor names appear in three kinds of files only.

- One adapter file per harness in `bench/adapters/`. An adapter starts the official program of the vendor and turns its output into the shared shapes. The header of each adapter lists its vendor-specific choices.
- The registry `bench/adapters/index.mjs`. It maps adapter names to files, and it lists the process names that the idle check counts.
- The data files `data/pricing.json` and `data/plans.json`. Each row has a source URL, a retrieval date and a `verified` level.

The runner, the workload, the statistics, the cost function, the analysis and the site builder contain no vendor name and no vendor branch. The test `tests/neutrality.test.mjs` scans those files for vendor, product and model names and fails if it finds one.

All vendors get the same task files, the same prompt text, the same stop rules and the same analysis code.

## Differences between vendors that remain

Each item names the direction of the possible error where it is known.

### Evidence

- The build environment opened the web pages of Anthropic. It did not open the pricing, plan or terms pages of OpenAI or Google, because the network policy of the build session blocked those hosts. So the data files hold no OpenAI or Google API prices and no plan claims for them.
- Until a person reads those pages and adds rows, the site shows meter movement and token counts for those vendors. It shows no dollar figure and no tier verdict for them.
- Facts about the Codex CLI and the Antigravity CLI come from their public source repositories and changelogs. The research read them on 2026-12-17.

### Live testing

- Only the Claude Code adapter ran against a live service. It ran three units with a small model in a cloud sandbox on 2026-12-17. That login had no access to the finer usage report, so the one-decimal meter path ran only against a fake.
- The Codex, Antigravity and generic adapters ran only against fake programs. Those fakes follow the source code and changelogs of the vendors. The first live run on the computer of the owner is the real test. Expect fixes.
- Nothing ran on Windows yet. The process code has a Windows path, and no test ran it there.

### Meter

- Resolution differs. Claude Code reports whole percent on every response, and a finer report where the login allows it. The Codex app-server reports whole percent. The step of the Antigravity meter is unknown until a live run. A coarse meter needs more plan allowance for the same precision.
- Reading cost differs. Claude Code shows its meter on a model response, so a reading costs one very small request. In the live test that request cost about $0.00004 at API prices. The Codex and Antigravity readings use no allowance. The analysis counts every probe request as own usage, so the probe does not bias the figure.
- The number of reads per reading differs. A Claude Code or Codex reading is one read. An Antigravity reading is one read when it equals the reading before it. When it differs, and for the first reading of a run, the adapter takes three reads and reports the median. The reason is a user report of one-point bounces between reads of that meter. Nobody verified the report. The setting `meter.reads_on_change` of 1 turns the extra reads off.
- A harness may round the meter in its own way. The estimator does not need the rule. It does assume that the rule stays the same during a run.

### Tokens and prices

- Cache writes. Claude Code on a subscription login writes its prompt cache with a 1-hour lifetime. An API customer gets the 5-minute lifetime by default, which costs less per token. The headline figure prices cache writes at the API default of each vendor. The site also shows the figure with writes priced as reported. For Anthropic the headline choice gives the lower value of the two.
- Long-prompt price tiers. A unit reports only its largest request. If that request is over the long-prompt limit of the price row, the cost function prices the whole unit at the higher tier. It also sets the flag `long_prompt_tier_whole_unit`. That overstates the cost of that unit. The standard tasks stay far below every limit in `data/pricing.json`.
- Token classes. Each adapter maps the token report of its harness to one shared shape. The Codex mapping assumes that the input count includes cached and cache-write tokens. It also assumes that the output count includes reasoning tokens. If either is wrong, the Codex cost is too low.
- The value multiple compares a plan with the API list prices of the same vendor. A vendor with high API prices gets a high multiple for the same work. The multiple does not rank vendors.
- No figure counts bundled extras, for any vendor. Example: the Max and Ultra plans of Anthropic include monthly API credits. Anthropic says those credits "don't change your usage limits in Claude or Claude Code" (https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans). The notes in `data/plans.json` list such extras.

### Harness behavior

- Each harness adds its own system prompt and tool descriptions. Those tokens are part of what the plan charges, so the benchmark counts them. A harness with a long system prompt uses more of its plan for the same task.
- Tool rights differ. Claude Code can limit the shell to one command, and the adapter allows only `node --test`. The Codex CLI has no per-command list, so its edit tasks run in the `workspace-write` sandbox and may run any command inside the task folder. Read-only tasks are read-only for both.
- Effort names are not comparable across vendors. "high" on one model is not "high" on another. The site never puts two vendors' effort levels on one scale.
- Speed tiers and extra agents can change what a harness charges. The Codex adapter asks for the default service tier and turns subagents off. The Claude Code adapter turns off connectors, slash commands and session storage.
- Paid overage. A run does not start while the harness shows that paid overage is switched on, unless the account sets `allow_overage_enabled`. The Claude Code adapter reads that state from the rate limit event (`overageStatus`, `overageEnabled`). The Antigravity adapter reads the AI credits setting and fails its login check when credits are on. The Codex adapter cannot see the state before use. It reports overage only when a credit balance falls. So a Codex run can spend paid credits on one task before it stops.
- Harnesses update themselves. Every result records the harness version. A change between weeks may come from the harness and not from the plan.

### The Antigravity adapter

The Antigravity CLI is closed source. The adapter in `bench/adapters/antigravity.mjs` rests on the public changelog of the CLI and on user reports. It differs from the other dedicated adapters in these ways.

- User rule files. The CLI has no documented switch to skip the rule files of the user (for example `~/.gemini/GEMINI.md`). The adapter checks only whether such files exist, and sets the flag `user_rules_present` if they do. Such files add tokens to every unit, so the plan looks smaller. The Claude Code adapter (`--safe-mode`) and the Codex adapter (`project_doc_max_bytes=0`) turn such files off.
- Saved permission rules. Rules in the settings of the user can still apply. The adapter counts them and sets the flag `user_permission_rules_present`.
- Tool rights. Read tasks run in the default mode with a rule that denies every command. Edit tasks run in the accept-edits mode with one allowed command, `node --test`. The adapter never uses the Auto mode, because that mode sends some commands to a second agent for review.
- Token classes. The result has one usage object. The documentation does not say whether thinking tokens are inside the output count, or whether cache reads are inside the input count. The adapter tests each reading against the reported total and keeps one that fits. If none fits, it uses the smallest reading, so no token counts twice. That can make the cost too low. A run flag that starts with `token_arithmetic_` marks a run where the test did not give one clear answer.
- One model per unit. The result has no split by model, so all tokens go to the model of the cell.
- Billing proof. Billing is "subscription" only if the login status, the usage output and the active settings all agree, and the AI credit setting shows as off. If the adapter cannot find the credit setting, billing is "unknown" and the run has the flag `ai_credit_setting_unverified`.
- Accounts. The login is in the keyring of the operating system. So one operating system user holds one Google account, and the adapter refuses `config_dir`.
- Slash commands. The adapter passes `/config` and `/permissions` as the value of `-p`. The changelog says that these two commands start no agent turn and use no allowance.

### The generic adapter

`bench/adapters/command.mjs` measures a vendor from a configuration block, with no vendor-specific code. Its rules differ from the dedicated adapters in these ways.

- It refuses generic HTTP clients (`curl`, `wget` and similar) as the program of any command. A vendor whose only meter is a web API then needs a manual meter or its own program.
- A manual meter needs a person at a terminal. Such an account never runs from the scheduler.
- The setting `assume_subscription` gives billing "unknown" and the flag `billing_assumed`. It never gives "subscription".
- It attributes all tokens of a unit to one model. A unit whose output names two models fails. That works against a harness that sends background work to a second model.
- A percent meter gets a step of 1 point unless the owner states a finer one. That widens the ranges until the owner knows the real step.
- A harness with no token report gets the flag `no_token_report`, and the analysis gives it meter movement only. It never prices missing tokens at zero.
- The worked examples in `docs/ADDING_A_VENDOR.md` rest on facts that nobody verified. That file marks each one.

## Weak points in the numbers

- The floor survives outside usage. Usage by another program on the same account can only push the meter up. That makes the plan look smaller, so "at least $X per point" stays true.
- The ceiling and the tier verdicts do not survive it. Outside usage that spreads evenly through a run can pull the upper bound below the truth. One such run can produce a wrong "below claim" or "above claim" verdict. The idle gate lowers the chance. The pooled verdict over several runs is the one to trust.
- Pooled figures count only from one display step to the next. The earlier first-to-last method came out about 25% low at a 2-point budget, because a run stops right after a step. `docs/METHODOLOGY.md` explains the fix. `tests/analyze.test.mjs` and `tests/capacity.test.mjs` test it.
- Rolling windows. If a window drops old usage continuously, and the harness gives no reset time, the measured movement is too low and the plan looks larger. The analysis cannot see this in the data. Weekly windows with a stated reset time do not have this problem.
- The "pp per suite" figure for one model is usually the derived one. It assumes that the meter charges each model in proportion to its API list price. The direct figure does not assume that. It exists only for the model that ran the long block of a run, and that block rotates through the configured models week by week.
- One account at one time is a small sample. Vendors can change allowances at any time, and they can differ by account.
- The agent's path through a task varies from run to run. Token use for the same task can differ by tens of percent. The ratio of cost to meter movement does not depend on the path, and "pp per suite" does.

## Terms of service

The harness uses only the official, unmodified program of each vendor, in a documented non-interactive mode. It does not call private endpoints, read stored credentials or drive a user interface. The owner of each account decides whether to run it. The notes below record what the research found. They are not legal advice.

- Anthropic says of headless use: "the Claude Agent SDK and claude -p still draw from your subscription limits", and the same page says "For now, nothing has changed" (https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan, read 2026-12-17). The words "for now" mean this can change.
- The Consumer Terms of Anthropic prohibit access "through automated or non-human means, whether through a bot, script, or otherwise". The exception reads: "Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it" (https://www.anthropic.com/legal/consumer-terms, read 2026-12-17). The benchmark relies on the documented headless mode as the permitted route. An account owner who reads this differently should not schedule runs.
- Google: a repository collaborator wrote in issue 2053 of `google-antigravity/antigravity-cli` on 2026-11-30. The advice was to "avoid unattended periodic background polling because each run triggers a live backend quota refresh". The same reply says that GitHub replies cannot change the terms. The research read this issue through a page-extraction tool, not as raw HTML.
- Nobody read the Antigravity terms page for this project, because the build environment did not open that host. So each account has an `unattended` switch, and the example configuration sets it to `false` for the Antigravity account. The adapter also keeps the number of meter reads low: one read while the meter does not change, three reads when it does.
- OpenAI: nobody read the terms for this project. The same `unattended` switch applies.
- xAI: search results report a clause in its consumer terms. The clause limits publication of benchmark results unless the results let others replicate the tests. Nobody read that page first-hand. This repository publishes the code, the tasks and the raw readings, and that is what such a clause asks for.

## Facts nobody verified

- Every OpenAI and Google price, plan price and plan multiplier.
- The step size and the JSON shape of the live Antigravity meter. The adapter parses defensively and refuses output it does not understand.
- Whether the finer Claude Code usage report truncates or rounds.
- What the `overageStatus` values of Claude Code mean on an account with usage credits switched on. The field names come from the SDK type definitions. The one live reading was `rejected` with the reason `org_level_disabled`, on an account with overage off. The adapter treats `allowed` and `allowed_warning` as "switched on".
- Whether each meter is linear over its whole range.
- How long each meter lags behind usage. The `sample` command measures this on a live account.
- Whether a push by deploy key counts as repository activity. GitHub disables scheduled workflows in a public repository after 60 days without activity.

## How to check the benchmark yourself

1. Run `node --test "tests/*.test.mjs"`. The statistics tests build meters whose true rate is known and check that the bounds contain it.
2. Run `node bench/cli.mjs validate`. It checks every published result file, the price table and the plan table.
3. Rebuild the site from the raw result files and compare it with the published site. The site holds no number that is not computed from `data/results/`, `data/pricing.json` and `data/plans.json`.
4. Read the header of each file in `bench/adapters/`. Compare the flags and settings between vendors.
5. Read the raw events of a result file. Each unit has its token counts per model, and each reading has the displayed meter values. Recompute a figure by hand with the formulas in `docs/METHODOLOGY.md`.
6. Run the benchmark on your own account and submit the result. A second submitter is the strongest check there is.
