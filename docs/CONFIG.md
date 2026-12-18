# Configuration reference

The benchmark reads one JSON file. The default is `bench.config.json` in the repository root. The option `--config <file>` names another file. The file stays outside version control. Start from `config.example.json`.

This page lists every key that `bench/config.mjs` accepts. The defaults come from `DEFAULTS` in that file. The keys of one adapter come from `ADAPTER_CONFIG_KEYS` in `bench/adapters/index.mjs`. Adapters appear in alphabetical order.

## Checks at load time

The loader checks the whole file before a run starts. It prints every problem and starts nothing when it finds one.

- A key that the loader does not know is an error, at every level of the file. The message names the nearest known key.
- A key that starts with `_comment` is a note. The loader removes notes at every depth, so a note can sit next to any key.
- A key that only one adapter reads is accepted only for that adapter.
- An adapter id that does not exist is an error.
- Each number has a range. The tables below give it.
- The submitter, the account id, the plan, each model label and each effort label go into result files. The loader refuses a label that looks like private data: an e-mail address, a home folder path, a key or a long id. A long id is allowed in the submitter and in the account id.
- An account id may appear once.

The loader accepts the example values `your-public-handle` and every value that holds `replace-with`. So the example file loads. `doctor` and `run --dry-run` name each example value, and the dry run then exits with code 1. A real run does not start an account that still holds one, and it does not start at all with an example value as the submitter.

A plan id with no row in `data/plans.json` is a warning in `doctor` and in the dry run. The run still works. The site then has no plan price for it.

## Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `submitter` | string | required | Your public handle, for example your GitHub user name. Letters, digits, `-` and `_`, at most 39 characters, and it starts with a letter or a digit. Every result file shows it. |
| `results_dir` | path | `data/results` | The folder for result files. Relative to the configuration file. |
| `work_dir` | path | none | The parent folder for the work of a desktop comparison, and for result files that the benchmark could not write to `results_dir`. Relative to the configuration file. Without it, a desktop comparison uses `.llm-sub-bench` in your home folder. |
| `git.publish` | boolean | `false` | Commit and push each new result file after its account. |
| `git.remote` | string | `origin` | The remote to push to. Letters, digits and `_ . / -`. |
| `git.branch` | string | `main` | The branch to push to. The same characters. |
| `defaults` | object | see below | Values for every account, for the keys `idle`, `budget`, `meter`, `suites_per_cell`, `unit_timeout_seconds` and `filler`. The value of an account wins. Objects merge key by key. |
| `accounts` | list | required | One entry for each plan login. At least one. |

`defaults.meter` accepts only the three meter keys that every adapter has. A meter key of one adapter goes in the `meter` object of the account.

## Account keys of every adapter

| Key | Type | Default | Meaning |
|---|---|---|---|
| `id` | string | required | A label that you choose, for example `plan-a`. Result files show it, and it becomes a folder name. Letters, digits and `_ . -`, at most 64 characters. It starts with a letter or a digit. It must not contain `..`, must not end with a dot and must not be a Windows device name such as `nul` or `com1`. It must not be an e-mail address. |
| `adapter` | string | required | `antigravity`, `claude-code`, `codex` or `command`. |
| `plan` | string | required | A plan id in the form `vendor/plan`. Letters, digits and `_ . : / @ + -`, at most 96 characters. The analysis needs a row with this id in `data/plans.json` for a plan price. |
| `cells` | list | required | The models and effort levels to measure: `[{ "model": "...", "effort": "high" }]`. At least one. `effort` can be absent or `null`. Both use the characters of `plan`. |
| `enabled` | boolean | `true` | `run --all` skips an account with `false`. `--account <id>` still runs it. |
| `unattended` | boolean | `true` | With `false`, `run --scheduled` skips the account. `config.example.json` sets `false` for every account. Set `true` after you read the terms of the vendor. |
| `allow_overage_enabled` | boolean | `false` | A run does not start while the harness shows that paid overage is switched on. `true` lets it start. The result then has the flag `overage_enabled`. |
| `allow_billing_unknown` | boolean | `false` | A run does not start when the harness cannot confirm that the login bills to the subscription. `true` lets it start. The result then has the flag `billing_unconfirmed`. |
| `suites_per_cell` | whole number | `1` | How many times each cell runs the three standard tasks. From 0 to 100. |
| `unit_timeout_seconds` | number | `900` | The time limit for one task. After it, the runner stops the process tree. From 10 to 7200. |
| `filler` | string or object | `"rotate"` | The repeated cell. After the suites, one cell does the three tasks again and again until a stop rule applies. `"rotate"` takes another cell each week. `"none"` turns the repeats off. `{ "model": "...", "effort": "..." }` names the cell. |
| `desktop.adapter` | string | `<adapter>-desktop` | The adapter label that a desktop comparison records. |
| `desktop.model` | string | `app-default` | The model label that a desktop comparison records. |
| `desktop.effort` | string | none | The effort label that a desktop comparison records. |
| `desktop.wait_minutes` | number | `30` | How long `bracket` waits for the desktop app. From 1 to 1440. |

### `idle`

| Key | Default | Range | Meaning |
|---|---|---|---|
| `idle.wait_seconds` | `300` | 0 to 3600 | The wait between two readings of the idle gate. |
| `idle.attempts` | `3` | 1 to 100, whole | How many waits the gate tries before the run ends as `skipped_not_idle`. |
| `idle.recent_activity_minutes` | `10` | 0 to 1440 | A local session that used the login this recently counts as "not idle". Only adapters that can see local sessions use it. |
| `idle.probe_allowance_pp` | `0.1` | 0 to 5 | Where a reading sends a small model request to get the meter, the rise of a window, in points, that the gate puts down to those requests. A window moved when it rose by one display step or more and by more than this. Raise it only when `node bench/cli.mjs sample` shows that the requests of the readings alone move the meter by more. |

### `budget`

A budget is in points of a window. `docs/METHODOLOGY.md` explains what the budget means and how far a run can pass it.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `budget.max_pp.session` | `25` | 0 to 100 | The most that one block of a run may move a session window. |
| `budget.max_pp.daily` | `10` | 0 to 100 | The same for a daily window. |
| `budget.max_pp.weekly` | `2` | 0 to 100 | The same for a weekly window. |
| `budget.max_pp.monthly` | `2` | 0 to 100 | The same for a monthly window. |
| `budget.max_pp.other` | `2` | 0 to 100 | The same for a window of any other kind. |
| `budget.target_rel_half_width` | `0.1` | 0 to 1 | The precision target. The repeats stop when the range of the rate of the repeated cell on its main window is this narrow, relative to the estimate. |
| `budget.stop_at_used_pp` | `85` | 0 to 100 | Do not start, and stop at once, when a window shows this much used. |
| `budget.max_units` | `150` | 1 to 10000, whole | The most tasks that one run may start. |
| `budget.stale_meter_factor` | `3` | 1 to 100 | The stale meter rule. By the rate of earlier runs, the work is worth this many times two budgets plus two display steps, and the window moved less than one budget. Then the run stops. |
| `budget.max_units_without_movement` | `30` | 1 to 10000, whole | Stop when no window moved after this many tasks. |
| `budget.max_minutes` | `120` | 1 to 1440 | The most minutes that one run may take. |
| `budget.ignore_windows` | `[]` | list of window ids | Windows that neither stop a run nor count against a budget. The result still records them. |

`budget.max_pp` accepts only the five kinds in the table.

### `meter`

The runner reads these keys for every adapter. An adapter adds its own keys to the same object.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `meter.settle_seconds` | `15` | 0 to 600 | The wait after a task before the reading. |
| `meter.final_wait_seconds` | `60` | 0 to 3600 | The wait before the last reading of a run. |
| `meter.every_units` | `1` | 1 to 1000, whole | Read the meter after every N tasks. A larger number gives fewer meter requests and a wider gap between two budget checks. |

## Adapter `antigravity`

Source: `bench/adapters/antigravity.mjs`.

| Key | Default | Meaning |
|---|---|---|
| `command` | `"agy"` | The program, as a string or as an array such as `["node", "path/to/cli.js"]`. |
| `config_dir` | none | Not supported. The login check reports it as a problem. Use one user of the operating system for each login. |
| `scrub_env` | `true` | Remove the variables that move a run to an API key or to another billing route. `false` passes them through, and the result gets the flag `env_not_scrubbed`. |
| `keep_env` | `[]` | Variable names to keep although `scrub_env` removes them. |
| `print_timeout` | the unit time limit less one minute | The value for `--print-timeout`, such as `14m`. Without it the adapter passes the unit time limit less one minute, in whole minutes. A unit time limit under two minutes gets no flag. |
| `conversations_dir` | `~/.gemini/antigravity-cli/conversations` and `~/.gemini/antigravity/conversations` | The folder, or a list of folders, that the idle gate scans for recent use of the login. The two defaults are the folders of the CLI and of the desktop app. |
| `meter.reads` | `1` | Reads for one reading while the value does not change. From 1 to 15. |
| `meter.reads_on_change` | `3` | Reads in all when a read differs from the reading before it, and for the first reading of a run. The reading is the median. From 1 to 15. |
| `meter.read_gap_seconds` | `2` | The wait between two reads of one reading. From 0 to 600. |
| `meter.read_timeout_seconds` | `60` | The time limit for one read. From 1 to 600. |
| `meter.step_pp` | none | The display step of the meter in points. Without it, the step is the finest decimal place that the meter showed in the run. Set `1` if the display moves in whole points and shows decimals. |

The login check refuses a login with paid credits switched on. So `allow_overage_enabled` does not start such a run with this adapter.

## Adapter `claude-code`

Source: `bench/adapters/claude-code.mjs`.

| Key | Default | Meaning |
|---|---|---|
| `command` | `"claude"` | The program, as a string or as an array. |
| `config_dir` | none | The folder passed as `CLAUDE_CONFIG_DIR`, one for each login. Relative to the configuration file. Without it the program uses its default folder. |
| `scrub_env` | `true` | Remove the variables that move a run to an API key or to another provider. Also remove the variables that change the model, the effort or the cache settings. `false` passes them through, and the result gets the flag `env_not_scrubbed`. |
| `keep_env` | `[]` | Variable names to keep although `scrub_env` removes them, for example a login token with a long life. |
| `meter.probe_model` | `"haiku"` | The model for the small request that reads the meter. |
| `meter.fine_sources` | `["usage_report", "usage_request"]` | The finer meter reports to try, in order. An empty list turns them off. |
| `meter.step_pp` | none | The display step of every window of this account in points. Without it, the step of a meter source is the finest decimal place that the source showed in the run. Set it only when you know the step. |

## Adapter `codex`

Source: `bench/adapters/codex.mjs`.

| Key | Default | Meaning |
|---|---|---|
| `command` | `"codex"` | The program, as a string or as an array. |
| `config_dir` | none | The folder passed as `CODEX_HOME`, one for each login. It must exist. Relative to the configuration file. |
| `scrub_env` | `true` | Remove the variables that move a run to an API key. `false` passes them through, and the result gets the flag `env_not_scrubbed`. |
| `keep_env` | `[]` | Variable names to keep although `scrub_env` removes them. |
| `use_user_config` | `false` | With `false`, every task runs with `--ignore-user-config`. With `true`, the user configuration of the harness applies to every task. The result then has the flag `user_config_used`, and `doctor` says so. |
| `expect_plan_type` | none | The plan type that the login must report. Another value is a problem in the login check. |
| `meter.sources` | `["app_server", "rollout_probe"]` | The meter sources to try, in order. A reading records them as `app_server_rate_limits` and `rollout_token_count`. |
| `meter.probe_model` | the model of the first cell | The model for the small request of the source `rollout_probe`. |
| `meter.probe_effort` | `"low"` | The effort for that request. |
| `meter.step_pp` | none | The display step of the meter in points. Without it, the first source has a step of 1, and the second source gets the finest decimal place that it showed in the run. |

A plan window with a length that the adapter does not know gets the kind `other`. The known lengths are 300, 1440, 10080 and 43200 minutes. `doctor` names the length it saw, the reading has a note, and the result has the flag `meter_window_length_unknown`. The budget for the kind `other` applies.

The adapter reads the credit fields of the meter before a run. Unlimited credits, a balance above 0, or credits with no balance shown count as paid overage that is switched on. A run does not start then, unless the account sets `allow_overage_enabled`.

## Adapter `command`

Source: `bench/adapters/command.mjs`. This adapter measures a vendor that has no adapter of its own. The account block holds every fact about the vendor. `docs/ADDING_A_VENDOR.md` explains how to write one, with two worked examples.

The adapter checks the block when it starts. It refuses to run and lists the problems when a part is absent or does not fit another part.

### Commands, placeholders and formats

Every command is an array: the program, then its arguments. No command goes through a shell, with one exception. On Windows a program that is a `.cmd` or `.bat` file runs through `cmd.exe`. The benchmark quotes each argument for `cmd.exe` and refuses an argument that `cmd.exe` could read as a second command. Nobody ran this on Windows.

The adapter refuses two kinds of program in every command (version, billing, meter and unit).

- A generic HTTP client: `curl`, `wget`, `http`, `https`, `httpie` or `xh`.
- A shell or an interpreter that gets its program text on the command line or on standard input. That covers `cmd` in every form, and `powershell` or `pwsh` without `-File <script>`. It covers `sh`, `bash`, `zsh`, `dash`, `ksh` and `fish` with `-c` or `-s`. It covers `node` and `bun` with `-e`, `--eval`, `-p` or `--print`, and `deno eval`. It covers `python -c`, `perl -e`, `perl -E` and `ruby -e`. It also covers each of them with no script file.

An interpreter that runs a script file is allowed, for example `node read-meter.mjs`. The name of the script file must not hold a placeholder.

This check guards against mistakes. It is not a sandbox. It reads only the name of the program and its arguments. It does not see a program under another name, a wrapper such as `env` or `npx`, or what a script file does. The owner of the account is responsible for what the commands do. The Windows forms of the check did not run on Windows.

A unit command can use these placeholders inside an argument:

| Placeholder | Value |
|---|---|
| `{model}` | The model of the cell. |
| `{effort}` | The effort of the cell. A task of a cell with no effort fails if an argument needs `{effort}`. So put effort flags in `unit.effort_args`. |
| `{cwd}` | The work folder of the task. The program also starts in this folder. |
| `{prompt_file}` | The path of a temporary file that holds the prompt. Only with `unit.prompt_via: "file"`. |
| `{profile_args}` | A whole argument. The adapter puts the list in `unit.profile_args` for the rights of the task in its place. Without it, that list goes at the end. |
| `{effort_args}` | A whole argument. The adapter puts `unit.effort_args` in its place when the cell has an effort, and nothing otherwise. Without it, that list goes at the end. |

An output format is `json`, `jsonl` or `text`. With `json` the output is one JSON document. If the whole output does not parse, the adapter takes the last line that is a JSON document. With `jsonl` the output has one JSON object on each line, and the document is the list of lines.

A selector reads a value from the output. For `json` and `jsonl` it is a JSON path. For `text` it is a regular expression with exactly one capture group, and the adapter takes the first match.

The JSON path has these forms:

| Form | Meaning |
|---|---|
| `a.b` | Key `b` of key `a`. A `$` or `$.` at the start is allowed. |
| `["a.b"]` | A key that contains dots or brackets. |
| `[0]`, `[-1]` | An array element. A negative index counts from the end. |
| `[*]` | Every element of an array, or every value of an object. |
| `[?type=result]` | The array elements whose key `type` equals the value. `!=` also works. The value can have quotes, or be a number, `true`, `false` or `null`. |
| `$keys` | The keys of an object, for a model id that is a key. |

When a selector finds several numbers, the adapter adds them. Number text can use `,` between thousands (`1,889`) and can end in `%`. A decimal comma is not accepted.

### Keys

| Key | Type | Default | Meaning |
|---|---|---|---|
| `vendor` | string | required | The vendor id for the price rows in `data/pricing.json`. |
| `surface` | string | `"cli"` | `cli`, `desktop`, `ide` or `web`. |
| `version.command` | command | none | Prints the version of the program. |
| `version.regex` | regex | a version number with dots | The version is the first capture group, or the whole match. |
| `billing` | string or object | `"unknown"` | How to show that runs use the plan. See below. |
| `meter.command` | command | required unless manual | Prints the meter. It must be the program of the vendor itself. |
| `meter.format` | format | `json` | The output format of the meter command. |
| `meter.timeout_seconds` | number | `120` | The time limit for the meter command. Above 0. |
| `meter.free` | boolean | `false` | Set `true` only if a reading uses no plan allowance. |
| `meter.source` | string | `command` or `manual` | The name recorded with each reading. |
| `meter.manual` | boolean | `false` | The person at the terminal types the value of each window. The adapter refuses it without a terminal. Set `unattended` to `false` with it. |
| `meter.windows` | list | required | The windows to read. See below. |
| `unit.command` | command | required | Runs one task. Placeholders are allowed. |
| `unit.prompt_via` | string | `stdin` | `stdin` or `file`. With `file`, an argument must contain `{prompt_file}`. The file is outside the work folder, and the adapter deletes it after the task. |
| `unit.profile_args.read` | list | required | Arguments for a task that only reads files. Write `[]` if there are none. |
| `unit.profile_args.edit` | list | required | Arguments for a task that edits files and runs tests. Write `[]` if there are none. |
| `unit.effort_args` | list | `[]` | Arguments added only when the cell has an effort, for example `["--effort", "{effort}"]`. |
| `unit.output` | format | `text` | The output format of the unit command. |
| `unit.usage` | object or null | required | The token mapping. See below. `null` when the program reports no tokens. |
| `unit.success.exit_codes` | number or list | `0` | The exit codes of a program that ran to the end. |
| `unit.success.path` | selector | none | For `json` and `jsonl`: a field that must equal `unit.success.equals` (default `true`) in every place where it occurs. |
| `unit.success.regex` | regex | none | For `text`: it must match the output. |
| `unit.limited_regex` | regex | none | The adapter tests it against stdout and stderr. A match says that the program hit the plan limit, and the run stops. |
| `unit.turns` | selector | none | The number of agent turns. |
| `unit.cost_usd` | selector | none | The cost that the program reports. The result stores it. No published figure reads it. |
| `unit.billing` | object | none | Like the billing object below, without `command`. The adapter reads it from the output of each task. Without it, a task gets the billing of the login check. |
| `env.remove` | list | `[]` | Variable names that the adapter removes from the environment of the programs. |
| `env.remove_prefixes` | list | `[]` | Prefixes of variable names that it removes. |
| `env.set` | object | `{}` | Variables set for the programs, passed as you write them. Write absolute paths. Never put a key or a token here. |

With `env.remove` and `env.remove_prefixes` both empty, the result gets the flag `env_not_scrubbed`.

The right arguments for `unit.profile_args` come from the permission mechanism of the harness. Do not pass a flag that changes the tool set. `docs/ADDING_A_VENDOR.md` gives the reason.

### Billing

| Value | Reported billing | Run flag |
|---|---|---|
| absent or `"unknown"` | `unknown` | `billing_unchecked` |
| `"assume_subscription"` | `unknown` | `billing_assumed` |
| object | from the check | none |

The object has these keys:

| Key | Meaning |
|---|---|
| `command` | A command that prints the state of the login. Optional if you give `api_key_env`. |
| `format` | The output format. Default `json`. |
| `value` | The selector for the value to compare. |
| `subscription`, `api_key`, `credits` | Lists of values. A value in a list gives that billing. Any other value gives `unknown`. |
| `api_key_env` | Variable names. One that is set and not empty in the environment of the programs gives the billing `api_key`. |

The adapter compares the value and does not keep it. No result file holds it.

The runner stops a run with the billing `api_key` or `credits`. It also stops a run with the billing `unknown`, unless the account sets `"allow_billing_unknown": true`. The result then has the flag `billing_unconfirmed`. So an account with `"unknown"` or `"assume_subscription"` needs that key before it can run.

### Meter windows

| Key | Meaning |
|---|---|
| `id` | A neutral window id, for example `weekly`, `session` or `weekly:pro-models`. One use in a meter. |
| `kind` | `session`, `daily`, `weekly`, `monthly` or `other`. Each kind has its budget. |
| `value` | The selector for the reading. A manual meter does not use it. |
| `scale` | What the value is. See below. |
| `limit` | For count scales: a number, or a selector that reads it. Required. |
| `step_pp` | The display step in points, above 0 and at most 100. |
| `step_count` | Count scales only: the display step in counts, for example `0.01` for credits with two decimals. The step in points is step_count / limit × 100. Give `step_pp` or `step_count`, not both. |
| `resets_at` | The selector for the reset time: ISO text, epoch seconds or epoch milliseconds. |
| `scope` | A short label for a window that covers a part of the plan, for example one group of models. |
| `primary` | `true` for the window that the tier claims of the plan refer to. |
| `optional` | `true` if the output can lack the window. Otherwise a reading with no value fails. |
| `label` | Manual meters only: where to find the value. The question shows it. |

Without `step_pp` and `step_count`, the step is the finest decimal place that the window showed in the run. That is in points for percent and fraction scales, and in counts over the limit for count scales. This rule cannot see a display that moves in larger steps than its last decimal place. State the step when you know it, or the published range is too narrow.

| Scale | Value | Points used |
|---|---|---|
| `percent_used` | 0 to 100 used | value |
| `percent_remaining` | 0 to 100 left | 100 − value |
| `fraction_used` | 0 to 1 used | value × 100 |
| `fraction_remaining` | 0 to 1 left | (1 − value) × 100 |
| `count_used` | requests, credits or dollars used | value / limit × 100 |
| `count_remaining` | requests, credits or dollars left | (limit − value) / limit × 100 |

The result records a count window with `unit: "count"`. Such a window has no budget. The analysis gives it a rate and no suites per window. The adapter refuses a reading that converts to less than −1 or more than 1000 points. That points to a wrong scale.

### Token mapping (`unit.usage`)

| Key | Meaning |
|---|---|
| `input` | Input tokens. Required. |
| `output` | Output tokens. Required. |
| `cache_read` | Input tokens read from a prompt cache. |
| `cache_write_5m` | Input tokens written to a cache with a short life, or with an unknown life. |
| `cache_write_1h` | Input tokens written to a cache with a long life. |
| `reasoning` | Reasoning tokens. |
| `requests` | The number of model requests. |
| `input_includes_cache_read` | Required when `input` and `cache_read` are both mapped. `true` if the input count of the program holds the cache reads. |
| `input_includes_cache_write` | Required when `input` and a cache write field are both mapped. |
| `output_includes_reasoning` | Required when `output` and `reasoning` are both mapped. `true` if the output count of the program holds the reasoning tokens. |
| `model_id` | A selector for the model id, or `{ "literal": "..." }`. Default: the model of the cell. |

The three switches have no default, so the adapter cannot add a count twice by accident. The adapter converts to the shared shape: `input` without cache tokens, `output` with reasoning. A field that is absent counts as zero.

A task fails in these cases:

- The counts do not add up, for example an input count below the cache tokens it holds.
- Every token count is zero or absent. The error is "the harness reported no token usage".
- The output names more than one model.
- `model_id` is a selector and the output names another model than the cell. A date stamp or a tag after the name is accepted. The error is "the unit ran on X, not on Y". If the program takes a short name and reports a full id, write the full id in the cell.

A `literal` is not checked. A selector that finds no model id sets the flag `reported_model_unreadable`, and the tokens go to the model of the cell.

With `unit.usage: null`, a task reports an empty token map and the result has the flag `usage_not_reported`. Its cost is unknown, not zero.

### Run flags of the `command` adapter

The adapter sets these flags: `billing_unchecked`, `billing_assumed`, `usage_not_reported`, `meter_manual` and `reported_model_unreadable`. The runner copies them into the result after the login check and again when the run ends. `shared/flags.mjs` holds the text of every flag.
