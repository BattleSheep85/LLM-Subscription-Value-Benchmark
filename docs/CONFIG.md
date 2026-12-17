# Configuration reference

The benchmark reads one JSON file, `bench.config.json` in the repository root, or the file named with `--config`. The file stays outside version control. Start from `config.example.json`.

This page lists every key. The defaults come from `DEFAULTS` in `bench/config.mjs`. Adapter keys come from the adapters in `bench/adapters/`.

Keys that start with `_comment` are allowed anywhere the example uses them. The loader copies unknown keys and nothing reads them. Do not put a `_comment` key inside `budget.max_pp`: every value there must be a number, because the result file copies that object.

## Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `submitter` | string | required | Your public handle, for example your GitHub user name. Letters, digits, `-` and `_`, at most 39 characters. It is published in every result file. |
| `results_dir` | path | `data/results` | Where result files are written. Relative to the configuration file. |
| `work_dir` | path | none | Parent folder for desktop comparison work (`bracket`). Relative to the configuration file. Without it, `bracket` uses a folder in your home directory. |
| `git.publish` | boolean | `false` | Commit and push new result files after a run. |
| `git.remote` | string | `origin` | Remote to push to. |
| `git.branch` | string | `main` | Branch to push to. |
| `defaults` | object | see below | Values for every account. Any account key in the tables below can appear here, and an account's own value wins. Objects merge key by key. |
| `accounts` | list | required | One entry per plan login. At least one. |

## Account keys used by every adapter

| Key | Type | Default | Meaning |
|---|---|---|---|
| `id` | string | required | A label you choose, for example `claude-plan-a`. It is published, so it must not contain a name or an e-mail address. Letters, digits and `_ . : / @ + -`, at most 96 characters. Unique in the file. |
| `adapter` | string | required | `claude-code`, `codex`, `antigravity` or `command`. |
| `plan` | string | required | A plan id from `data/plans.json`, for example `anthropic/pro`. The analysis needs the plan to exist there. |
| `cells` | list | required | The models and effort levels to measure: `[{ "model": "...", "effort": "high" }]`. `effort` may be left out or `null`. Model and effort use the same character rules as `id`. |
| `enabled` | boolean | `true` | `run --all` skips accounts set to `false`. `--account <id>` still runs them. |
| `unattended` | boolean | `true` | When `false`, `run --scheduled` skips the account. Use it for accounts that need a person, such as a typed-in meter. |
| `suites_per_cell` | number | `1` | How many times each cell runs the three standard tasks. |
| `unit_timeout_seconds` | number | `900` | Time limit for one task. The process tree is stopped after it. |
| `filler` | string or object | `"rotate"` | After the standard suites, one cell repeats the tasks until a budget or the precision target is reached. `"rotate"` picks a different cell each week, `"none"` turns this off, `{ "model": "...", "effort": "..." }` names the cell. |
| `desktop.adapter` | string | `<adapter>-desktop` | Label recorded for a desktop comparison (`bracket`). |
| `desktop.model` | string | `app-default` | Model label recorded for a desktop comparison. |
| `desktop.effort` | string | none | Effort label recorded for a desktop comparison. |
| `desktop.wait_minutes` | number | `30` | How long `bracket` waits for the desktop app to finish. |

### `idle`

The run starts only if the plan meter does not move across a wait and no session on this machine used the login recently.

| Key | Default | Meaning |
|---|---|---|
| `idle.wait_seconds` | `300` | Wait between the two meter readings of the idle check. |
| `idle.attempts` | `3` | How many times the idle check is tried before the run is skipped. |
| `idle.recent_activity_minutes` | `10` | Local session activity this recent counts as "not idle". Only adapters that can see local activity use it. |

### `budget`

| Key | Default | Meaning |
|---|---|---|
| `budget.max_pp.session` | `25` | Most meter movement one run may cause on a session window, in percentage points. |
| `budget.max_pp.daily` | `10` | The same for a daily window. |
| `budget.max_pp.weekly` | `2` | The same for a weekly window. |
| `budget.max_pp.monthly` | `1` | The same for a monthly window. |
| `budget.max_pp.other` | `100` | The same for any other window. |
| `budget.target_rel_half_width` | `0.1` | Stop early once the main window's cost per point is known this tightly (relative half width of the range). |
| `budget.stop_at_used_pp` | `85` | Do not start, and stop at once, when any window shows this much used. |
| `budget.max_units` | `150` | Most tasks one run may start. |
| `budget.max_minutes` | `120` | Most minutes one run may take. |
| `budget.ignore_windows` | `[]` | Window ids that neither stop a run nor count against a budget, for example a sub-limit for a model the run does not use. They are still recorded. |

### `meter`

These keys are read by the runner for every adapter. Adapters add their own keys to the same object (see below).

| Key | Default | Meaning |
|---|---|---|
| `meter.settle_seconds` | `15` | Wait after a task before the meter is read. |
| `meter.final_wait_seconds` | `60` | Wait before the last reading of a run, for meters that trail the usage. |
| `meter.every_units` | `1` | Read the meter after every N tasks. A larger number means fewer meter requests. |

## Adapter `claude-code`

Source: `bench/adapters/claude-code.mjs`.

| Key | Default | Meaning |
|---|---|---|
| `command` | `"claude"` | The program, as a string or as an array (`["node", "path/to/cli.js"]`). |
| `config_dir` | none | Folder passed as `CLAUDE_CONFIG_DIR`, one per login. Relative to the configuration file. Without it the program's default folder is used. |
| `scrub_env` | `true` | Remove variables that would move the run to an API key or another provider, or change model, effort or cache settings. `false` passes them through and flags the results. |
| `keep_env` | `[]` | Variable names to keep although `scrub_env` would remove them, for example a long-lived login token. |
| `meter.probe_model` | `"haiku"` | Model for the very small request that reads the meter. |
| `meter.fine_sources` | `["usage_report", "usage_request"]` | Finer meter reports to try, in order. |

## Adapter `codex`

Source: `bench/adapters/codex.mjs`.

| Key | Default | Meaning |
|---|---|---|
| `command` | `"codex"` | The program, as a string or an array. |
| `config_dir` | none | Folder passed as `CODEX_HOME`, one per login. It must exist. Relative to the configuration file. |
| `scrub_env` | `true` | As for `claude-code`. |
| `keep_env` | `[]` | As for `claude-code`. |
| `use_user_config` | `false` | When `false`, every task runs with `--ignore-user-config`. |
| `expect_plan_type` | none | Plan type the login should report. A different value is reported as a problem. |
| `meter.sources` | `["app_server", "rollout_probe"]` | Meter sources to try, in order. |
| `meter.probe_model` | first cell's model | Model for the small request of the `rollout_probe` source. |
| `meter.probe_effort` | `"low"` | Effort for that request. |

## Adapter `antigravity`

Source: `bench/adapters/antigravity.mjs`. That file was being written when this page was written. Its header comment lists its keys. The keys `command`, `scrub_env` and `keep_env` are expected to work as for the other adapters; check the header before relying on that.

## Adapter `command`

Source: `bench/adapters/command.mjs`. This adapter measures a vendor with no dedicated adapter. Everything vendor-specific is in the account block. `docs/ADDING_A_VENDOR.md` explains how to write one, with two worked examples.

The adapter checks the block when it starts and refuses to run with a list of problems if anything is missing or inconsistent.

### Commands, placeholders and formats

Every command is an array: the program, then its arguments. Nothing goes through a shell. Generic HTTP clients (`curl`, `wget`, `Invoke-WebRequest` and similar) are refused as programs.

Unit commands can use these placeholders inside an argument:

| Placeholder | Value |
|---|---|
| `{model}` | The cell's model. |
| `{effort}` | The cell's effort. A task whose cell has no effort fails if an argument needs `{effort}`, so put effort flags in `unit.effort_args`. |
| `{cwd}` | The task's work folder. The program also starts in this folder. |
| `{prompt_file}` | Path of a temporary file that holds the prompt. Only with `unit.prompt_via: "file"`. |
| `{profile_args}` | A whole argument that is replaced by the list in `unit.profile_args` for the task's profile. Without it, that list goes at the end. |
| `{effort_args}` | A whole argument that is replaced by `unit.effort_args` when the cell has an effort, and by nothing otherwise. Without it, that list goes at the end. |

An output format is `json` (one JSON document; a banner line before it is skipped), `jsonl` (one JSON object per line; the document is the list of lines) or `text`.

A selector reads a value from the output. For `json` and `jsonl` it is a JSON path. For `text` it is a regular expression with exactly one capture group; the first match is used.

The JSON path supports:

| Form | Meaning |
|---|---|
| `a.b` | Key `b` of key `a`. A leading `$` or `$.` is allowed. |
| `["a.b"]` | A key that contains dots or brackets. |
| `[0]`, `[-1]` | Array element; a negative index counts from the end. |
| `[*]` | Every element of an array, or every value of an object. |
| `[?type=result]` | Array elements whose key `type` equals the value. `!=` is also allowed. The value may be quoted, a number, `true`, `false` or `null`. |
| `$keys` | The keys of an object, for a model id that is a key. |

When a selector finds several numbers, they are added. Number text may use `,` as a thousands separator (`1,889`) and may end in `%`. A decimal comma is not accepted.

### Keys

| Key | Type | Default | Meaning |
|---|---|---|---|
| `vendor` | string | required | Vendor id used to look up prices in `data/pricing.json`. |
| `surface` | string | `"cli"` | `cli`, `desktop`, `ide` or `web`. |
| `version.command` | command | none | Prints the program version. |
| `version.regex` | regex | a dotted version number | The version is the first capture group, or the whole match. |
| `billing` | string or object | `"unknown"` | How to show that runs use the plan. See below. |
| `meter.command` | command | required unless manual | Prints the meter. It must be the vendor's own program. |
| `meter.format` | format | `json` | Output format of the meter command. |
| `meter.timeout_seconds` | number | `120` | Time limit for the meter command. |
| `meter.free` | boolean | `false` | Set to `true` only if reading the meter uses no plan allowance. |
| `meter.source` | string | `command` or `manual` | Name recorded with each reading. |
| `meter.manual` | boolean | `false` | The person at the terminal types each window's value. Refused without a terminal. Set `unattended` to `false` with it. |
| `meter.windows` | list | required | The windows to read, see below. |
| `unit.command` | command | required | Runs one task. Placeholders allowed. |
| `unit.prompt_via` | string | `stdin` | `stdin` or `file`. With `file`, an argument must contain `{prompt_file}`. The file is outside the work folder and is removed afterwards. |
| `unit.profile_args.read` | list | required | Arguments for tasks that only read files. Write `[]` if there are none. |
| `unit.profile_args.edit` | list | required | Arguments for tasks that edit files and run tests. Write `[]` if there are none. |
| `unit.effort_args` | list | `[]` | Arguments added only when the cell has an effort, for example `["--effort", "{effort}"]`. |
| `unit.output` | format | `text` | Output format of the unit command. |
| `unit.usage` | object or null | required | Token mapping, see below. `null` when the program reports no tokens. |
| `unit.success.exit_codes` | number or list | `0` | Exit codes that mean the program ran to the end. |
| `unit.success.path` | selector | none | For `json` and `jsonl`: a field that must equal `unit.success.equals` (default `true`) in every place it is found. |
| `unit.success.regex` | regex | none | For `text`: must match the output. |
| `unit.limited_regex` | regex | none | Matched against stdout and stderr. A match means the plan limit was reached and the run stops. |
| `unit.turns` | selector | none | Number of agent turns. |
| `unit.cost_usd` | selector | none | Cost the program reports. Kept as a cross-check only; published figures use `data/pricing.json`. |
| `unit.billing` | object | none | Like the billing object below, without `command`, read from each task's output. Without it, tasks get the probe's billing. |
| `env.remove` | list | `[]` | Variable names removed from the programs' environment. |
| `env.remove_prefixes` | list | `[]` | Variable name prefixes removed. |
| `env.set` | object | `{}` | Variables set for the programs, passed as written (use absolute paths). Never put a key or token here. |

With both `env.remove` and `env.remove_prefixes` empty, results carry the flag `env_not_scrubbed`.

### Billing

| Value | Reported billing | Run flag |
|---|---|---|
| absent or `"unknown"` | `unknown` | `billing_unchecked` |
| `"assume_subscription"` | `unknown` | `billing_assumed` |
| object | from the check | none |

The object form:

| Key | Meaning |
|---|---|
| `command` | A command that prints the login state. Optional if `api_key_env` is given. |
| `format` | Output format, default `json`. |
| `value` | Selector for the value to compare. |
| `subscription`, `api_key`, `credits` | Lists of values. A value found in a list gives that billing. Anything else gives `unknown`. |
| `api_key_env` | Variable names that, when set and not empty in the programs' environment, mean API-key billing. |

The value read is compared and then discarded. It is never written to a result file. A run whose billing is `api_key` or `credits` is stopped by the runner.

### Meter windows

| Key | Meaning |
|---|---|
| `id` | Neutral window id, for example `weekly`, `session` or `weekly:pro-models`. Unique within the meter. |
| `kind` | `session`, `daily`, `weekly`, `monthly` or `other`. Budgets are set per kind. |
| `value` | Selector for the reading. Not used by a manual meter. |
| `scale` | What the value is, see below. |
| `limit` | For count scales: a number, or a selector that reads it. Required. |
| `step_pp` | Display step in percentage points. Default 1 for percent and fraction scales, one count over the limit (100 / limit) for count scales. |
| `step_count` | Count scales only: display step in counts, for example `0.01` for credits shown with two decimals. The step in pp is step_count / limit x 100. Give `step_pp` or `step_count`, not both. |
| `resets_at` | Selector for the reset time: ISO text, epoch seconds or epoch milliseconds. |
| `scope` | Short label for a window that covers part of the plan, for example one model group. |
| `primary` | `true` for the window that the plan's tier claims refer to. |
| `optional` | `true` if the window may be absent from the output. Otherwise a missing value fails the reading. |
| `label` | Manual meters only: where to find the value, shown in the question. |

| Scale | Value | Percentage points used |
|---|---|---|
| `percent_used` | 0 to 100 used | value |
| `percent_remaining` | 0 to 100 left | 100 - value |
| `fraction_used` | 0 to 1 used | value x 100 |
| `fraction_remaining` | 0 to 1 left | (1 - value) x 100 |
| `count_used` | requests, credits or dollars used | value / limit x 100 |
| `count_remaining` | requests, credits or dollars left | (limit - value) / limit x 100 |

Count windows are recorded with `unit: "count"`. A reading that converts to less than -1 or more than 1000 pp is refused as a configuration error, for example a percent read with a fraction scale.

### Token mapping (`unit.usage`)

| Key | Meaning |
|---|---|
| `input` | Input tokens. Required. |
| `output` | Output tokens. Required. |
| `cache_read` | Input tokens read from a prompt cache. |
| `cache_write_5m` | Input tokens written to a short-lived cache, or to a cache of unknown lifetime. |
| `cache_write_1h` | Input tokens written to a long-lived cache. |
| `reasoning` | Reasoning tokens. |
| `requests` | Number of model requests. |
| `input_includes_cache_read` | Required when `input` and `cache_read` are both mapped. `true` if the program's input count already contains the cache reads. |
| `input_includes_cache_write` | Required when `input` and a cache write field are both mapped. |
| `output_includes_reasoning` | Required when `output` and `reasoning` are both mapped. `true` if the program's output count already contains the reasoning tokens. |
| `model_id` | Selector for the model id, or `{ "literal": "..." }`. Default: the cell's model. |

There is no default for the three switches, so a count cannot be added twice by accident. The adapter converts to the shared shape: `input` without cache tokens, `output` with reasoning. A task fails when the result does not add up (input smaller than the cache tokens it is said to contain, reasoning larger than output), when the output has no token counts, or when it names more than one model. Fields that are absent count as zero, because some programs leave out zero values.

With `unit.usage: null`, tasks report an empty token map and results carry the flag `usage_not_reported`. Their cost is unknown, not zero.

### Run flags from the `command` adapter

The adapter lists run-level flags in its `flags` property: `billing_unchecked`, `billing_assumed`, `usage_not_reported` and `meter_manual`. The runner (`bench/runner.mjs`) does not copy them into the result file yet. Until it does, these conditions are visible only in the `doctor` output and in this configuration.
