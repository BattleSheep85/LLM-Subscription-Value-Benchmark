# Configuration reference

The benchmark reads one JSON file, `bench.config.json` in the repository root, or the file named with `--config`. The file stays outside version control. Start from `config.example.json`.

This page lists every key. The defaults come from `DEFAULTS` in `bench/config.mjs`. Adapter keys come from the adapters in `bench/adapters/`.

Keys that start with `_comment` are notes. The loader removes them at every depth before it checks the file. So a note can sit next to any key, also inside `budget.max_pp`. Every other value in `budget.max_pp` must be a number, because the result file copies that object.

## Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `submitter` | string | required | Your public handle, for example your GitHub user name. Letters, digits, `-` and `_`, at most 39 characters. Every result file shows it. |
| `results_dir` | path | `data/results` | The folder for result files. Relative to the configuration file. |
| `work_dir` | path | none | Parent folder for desktop comparison work (`bracket`). Relative to the configuration file. Without it, `bracket` uses a folder in your home directory. |
| `git.publish` | boolean | `false` | Commit and push new result files after a run. |
| `git.remote` | string | `origin` | Remote to push to. |
| `git.branch` | string | `main` | Branch to push to. |
| `defaults` | object | see below | Values for every account, for the keys `idle`, `budget`, `meter`, `suites_per_cell`, `unit_timeout_seconds` and `filler`. The value of the account wins. Objects merge key by key. The loader ignores other keys here. |
| `accounts` | list | required | One entry per plan login. At least one. |

## Account keys used by every adapter

| Key | Type | Default | Meaning |
|---|---|---|---|
| `id` | string | required | A label you choose, for example `claude-plan-a`. Result files show it, so it must not contain a name or an e-mail address. Letters, digits and `_ . : / @ + -`, at most 96 characters. Unique in the file. |
| `adapter` | string | required | `claude-code`, `codex`, `antigravity` or `command`. |
| `plan` | string | required | A plan id from `data/plans.json`, for example `anthropic/pro`. The analysis needs the plan to exist there. |
| `cells` | list | required | The models and effort levels to measure: `[{ "model": "...", "effort": "high" }]`. `effort` may be left out or `null`. Model and effort use the same character rules as `id`. |
| `enabled` | boolean | `true` | `run --all` skips accounts set to `false`. `--account <id>` still runs them. |
| `unattended` | boolean | `true` | When `false`, `run --scheduled` skips the account. Use it for accounts that need a person, such as a typed-in meter. |
| `allow_overage_enabled` | boolean | `false` | A run does not start while the harness shows that paid overage is switched on for the account. `true` lets the run start in that state. The result then has the flag `overage_enabled`. Only some adapters can see this state. |
| `suites_per_cell` | number | `1` | How many times each cell runs the three standard tasks. |
| `unit_timeout_seconds` | number | `900` | Time limit for one task. After it, the runner stops the process tree. |
| `filler` | string or object | `"rotate"` | After the standard suites, one cell repeats the tasks. It stops at a budget or at the precision target. `"rotate"` picks a different cell each week, `"none"` turns this off, `{ "model": "...", "effort": "..." }` names the cell. |
| `desktop.adapter` | string | `<adapter>-desktop` | Label recorded for a desktop comparison (`bracket`). |
| `desktop.model` | string | `app-default` | Model label recorded for a desktop comparison. |
| `desktop.effort` | string | none | Effort label recorded for a desktop comparison. |
| `desktop.wait_minutes` | number | `30` | How long `bracket` waits for the desktop app to finish. |

### `idle`

The run starts only if the plan meter does not move across a wait. Also, no session on this machine can show recent use of the login.

| Key | Default | Meaning |
|---|---|---|
| `idle.wait_seconds` | `300` | Wait between the two meter readings of the idle check. |
| `idle.attempts` | `3` | How many times the runner tries the idle check before it skips the run. |
| `idle.recent_activity_minutes` | `10` | Local session activity this recent counts as "not idle". Only adapters that can see local activity use it. |

### `budget`

| Key | Default | Meaning |
|---|---|---|
| `budget.max_pp.session` | `25` | Most meter movement one run may cause on a session window, in percentage points. |
| `budget.max_pp.daily` | `10` | The same for a daily window. |
| `budget.max_pp.weekly` | `2` | The same for a weekly window. |
| `budget.max_pp.monthly` | `1` | The same for a monthly window. |
| `budget.max_pp.other` | `100` | The same for any other window. |
| `budget.target_rel_half_width` | `0.1` | Stop early when the runner knows the cost per point of the main window this tightly (relative half width of the range). |
| `budget.stop_at_used_pp` | `85` | Do not start, and stop at once, when any window shows this much used. |
| `budget.max_units` | `150` | Most tasks one run may start. |
| `budget.max_minutes` | `120` | Most minutes one run may take. |
| `budget.ignore_windows` | `[]` | Window ids that neither stop a run nor count against a budget. An example is a sub-limit for a model the run does not use. The result still records them. |

### `meter`

The runner reads these keys for every adapter. Adapters add their own keys to the same object (see below).

| Key | Default | Meaning |
|---|---|---|
| `meter.settle_seconds` | `15` | Wait after a task before the meter reading. |
| `meter.final_wait_seconds` | `60` | Wait before the last reading of a run, for meters that trail the usage. |
| `meter.every_units` | `1` | Read the meter after every N tasks. A larger number means fewer meter requests. |

## Adapter `claude-code`

Source: `bench/adapters/claude-code.mjs`.

| Key | Default | Meaning |
|---|---|---|
| `command` | `"claude"` | The program, as a string or as an array (`["node", "path/to/cli.js"]`). |
| `config_dir` | none | Folder passed as `CLAUDE_CONFIG_DIR`, one per login. Relative to the configuration file. Without it the program uses its default folder. |
| `scrub_env` | `true` | Remove variables that would move the run to an API key or another provider. Also remove variables that change model, effort or cache settings. `false` passes them through and flags the results. |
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
| `expect_plan_type` | none | Plan type the login should report. The adapter reports a different value as a problem. |
| `meter.sources` | `["app_server", "rollout_probe"]` | Meter sources to try, in order. |
| `meter.probe_model` | model of the first cell | Model for the small request of the `rollout_probe` source. |
| `meter.probe_effort` | `"low"` | Effort for that request. |

## Adapter `antigravity`

Source: `bench/adapters/antigravity.mjs`. The adapter refuses `config_dir`, because the program keeps its login in the keyring of the operating system. Use one operating system user for each Google account.

| Key | Default | Meaning |
|---|---|---|
| `command` | `"agy"` | The program, as a string or an array. |
| `scrub_env` | `true` | As for `claude-code`. |
| `keep_env` | `[]` | As for `claude-code`. |
| `meter.reads` | `1` | Reads of the meter for one reading, when the reading does not change. From 1 to 15. |
| `meter.reads_on_change` | `3` | Reads in all when a read differs from the reading before it, and for the first reading of a run. The adapter reports the median. `1` turns the extra reads off. From 1 to 15. |
| `meter.read_gap_seconds` | `2` | Wait between two reads of one reading. |
| `meter.read_timeout_seconds` | `60` | Time limit for one read. |
| `meter.step_pp` | `1` | Display step of the meter, in percentage points. Set a finer value only after a live run shows it. |
| `print_timeout` | none | Value passed as `--print-timeout`. Nobody verified the value format, so the adapter leaves the flag out by default. |
| `conversations_dir` | `~/.gemini/antigravity-cli/conversations` | Folder that the idle check scans for recent use of the login. |

A reading of this meter uses no plan allowance. Each read does make the service refresh the quota, so keep the number of reads low. `docs/AUDIT.md` gives the source.

## Adapter `command`

Source: `bench/adapters/command.mjs`. This adapter measures a vendor with no dedicated adapter. Everything vendor-specific is in the account block. `docs/ADDING_A_VENDOR.md` explains how to write one, with two worked examples.

The adapter checks the block when it starts. If something is missing or inconsistent, it refuses to run and lists the problems.

### Commands, placeholders and formats

Every command is an array: the program, then its arguments. Nothing goes through a shell. The adapter refuses generic HTTP clients (`curl`, `wget`, `Invoke-WebRequest` and similar) as programs.

Unit commands can use these placeholders inside an argument:

| Placeholder | Value |
|---|---|
| `{model}` | The model of the cell. |
| `{effort}` | The effort of the cell. A task whose cell has no effort fails if an argument needs `{effort}`, so put effort flags in `unit.effort_args`. |
| `{cwd}` | The work folder of the task. The program also starts in this folder. |
| `{prompt_file}` | Path of a temporary file that holds the prompt. Only with `unit.prompt_via: "file"`. |
| `{profile_args}` | A whole argument. The adapter puts the list in `unit.profile_args` for the profile of the task in its place. Without it, that list goes at the end. |
| `{effort_args}` | A whole argument. The adapter puts `unit.effort_args` in its place when the cell has an effort, and nothing otherwise. Without it, that list goes at the end. |

An output format is `json`, `jsonl` or `text`. With `json` the output is one JSON document. If the whole output does not parse, the adapter uses the last line that is a JSON document. So it skips a banner before a one-line document. With `jsonl` the output has one JSON object per line, and the document is the list of lines.

A selector reads a value from the output. For `json` and `jsonl` it is a JSON path. For `text` it is a regular expression with exactly one capture group. The adapter uses the first match.

The JSON path supports:

| Form | Meaning |
|---|---|
| `a.b` | Key `b` of key `a`. A leading `$` or `$.` is allowed. |
| `["a.b"]` | A key that contains dots or brackets. |
| `[0]`, `[-1]` | Array element. A negative index counts from the end. |
| `[*]` | Every element of an array, or every value of an object. |
| `[?type=result]` | Array elements whose key `type` equals the value. You can also use `!=`. The value can have quotes, or be a number, `true`, `false` or `null`. |
| `$keys` | The keys of an object, for a model id that is a key. |

When a selector finds several numbers, the adapter adds them. Number text may use `,` as a thousands separator (`1,889`) and may end in `%`. A decimal comma is not accepted.

### Keys

| Key | Type | Default | Meaning |
|---|---|---|---|
| `vendor` | string | required | Vendor id used to look up prices in `data/pricing.json`. |
| `surface` | string | `"cli"` | `cli`, `desktop`, `ide` or `web`. |
| `version.command` | command | none | Prints the program version. |
| `version.regex` | regex | a dotted version number | The version is the first capture group, or the whole match. |
| `billing` | string or object | `"unknown"` | How to show that runs use the plan. See below. |
| `meter.command` | command | required unless manual | Prints the meter. It must be the program of the vendor itself. |
| `meter.format` | format | `json` | Output format of the meter command. |
| `meter.timeout_seconds` | number | `120` | Time limit for the meter command. |
| `meter.free` | boolean | `false` | Set to `true` only if reading the meter uses no plan allowance. |
| `meter.source` | string | `command` or `manual` | Name recorded with each reading. |
| `meter.manual` | boolean | `false` | The person at the terminal types the value of each window. The adapter refuses it without a terminal. Set `unattended` to `false` with it. |
| `meter.windows` | list | required | The windows to read, see below. |
| `unit.command` | command | required | Runs one task. Placeholders allowed. |
| `unit.prompt_via` | string | `stdin` | `stdin` or `file`. With `file`, an argument must contain `{prompt_file}`. The file is outside the work folder, and the adapter deletes it afterwards. |
| `unit.profile_args.read` | list | required | Arguments for tasks that only read files. Write `[]` if there are none. |
| `unit.profile_args.edit` | list | required | Arguments for tasks that edit files and run tests. Write `[]` if there are none. |
| `unit.effort_args` | list | `[]` | Arguments added only when the cell has an effort, for example `["--effort", "{effort}"]`. |
| `unit.output` | format | `text` | Output format of the unit command. |
| `unit.usage` | object or null | required | Token mapping, see below. `null` when the program reports no tokens. |
| `unit.success.exit_codes` | number or list | `0` | Exit codes that mean the program ran to the end. |
| `unit.success.path` | selector | none | For `json` and `jsonl`: a field that must equal `unit.success.equals` (default `true`) in every place where it occurs. |
| `unit.success.regex` | regex | none | For `text`: must match the output. |
| `unit.limited_regex` | regex | none | The adapter matches it against stdout and stderr. A match means that the program hit the plan limit, and the run stops. |
| `unit.turns` | selector | none | Number of agent turns. |
| `unit.cost_usd` | selector | none | Cost the program reports. The benchmark keeps it as a cross-check only. Published figures use `data/pricing.json`. |
| `unit.billing` | object | none | Like the billing object below, without `command`. The adapter reads it from the output of each task. Without it, tasks get the billing of the probe. |
| `env.remove` | list | `[]` | Variable names removed from the programs' environment. |
| `env.remove_prefixes` | list | `[]` | Variable name prefixes removed. |
| `env.set` | object | `{}` | Variables set for the programs, passed as you write them (use absolute paths). Never put a key or token here. |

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
| `command` | A command that prints the login state. Optional if you give `api_key_env`. |
| `format` | Output format, default `json`. |
| `value` | Selector for the value to compare. |
| `subscription`, `api_key`, `credits` | Lists of values. A value found in a list gives that billing. Anything else gives `unknown`. |
| `api_key_env` | Variable names that, when set and not empty in the programs' environment, mean API-key billing. |

The adapter compares the value and then discards it. No result file contains it. The runner stops a run whose billing is `api_key` or `credits`.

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
| `primary` | `true` for the window that the tier claims of the plan refer to. |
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

The result records count windows with `unit: "count"`. The adapter refuses a reading that converts to less than -1 or more than 1000 pp. It treats such a reading as a configuration error, for example a percent read with a fraction scale.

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
| `input_includes_cache_read` | Required when `input` and `cache_read` are both mapped. `true` if the input count of the program already contains the cache reads. |
| `input_includes_cache_write` | Required when `input` and a cache write field are both mapped. |
| `output_includes_reasoning` | Required when `output` and `reasoning` are both mapped. `true` if the output count of the program already contains the reasoning tokens. |
| `model_id` | Selector for the model id, or `{ "literal": "..." }`. Default: the model of the cell. |

There is no default for the three switches, so the adapter cannot add a count twice by accident. The adapter converts to the shared shape: `input` without cache tokens, `output` with reasoning. A task fails when the result does not add up. Examples are input smaller than the cache tokens it contains, or reasoning larger than output. A task also fails when the output has no token counts, or when it names more than one model. Fields that are absent count as zero, because some programs leave out zero values.

With `unit.usage: null`, tasks report an empty token map and results carry the flag `usage_not_reported`. Their cost is unknown, not zero.

### Run flags from the `command` adapter

The adapter lists run-level flags in its `flags` property: `billing_unchecked`, `billing_assumed`, `usage_not_reported` and `meter_manual`. The runner (`bench/runner.mjs`) copies them into the flags of the result file.
