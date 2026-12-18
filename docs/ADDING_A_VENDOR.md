# Adding a vendor

A vendor with no adapter can be measured in two ways.

1. Write a configuration block for the `command` adapter. You write no code. This works when the coding agent of the vendor has a non-interactive mode. The meter must print from a program, or show on a page that a person can read.
2. Write an adapter. Do this when a configuration block cannot describe the program of the vendor. One example is a meter that appears only inside a model response. Another is a token report that exists only in session files.

The same rules apply to both ways. Read them first.

In this document, "harness" is the coding agent program of a vendor.

## Rules for every vendor

- Run only the program of the vendor itself, with no changes, in a non-interactive mode that the vendor documents. Do not call an HTTP endpoint directly. Do not read stored credential files or keyrings. Do not automate a user interface.
- Read the meter only through the program of the vendor itself, or let a person read the page or the app of the vendor.
- The `command` adapter refuses generic HTTP clients such as `curl`. It also refuses a shell or an interpreter that gets its program on the command line, such as `bash -c` or `node -e`. A script file is allowed. This check guards against mistakes. It is not a sandbox, and it cannot tell whether a program belongs to the vendor. That is your responsibility.
- Run each task with the default tool set of the harness. Limit the rights of a task only through the permission mechanism of the harness. The next section gives the reason.
- Never put the prompt on the command line. It goes on stdin or in a file.
- Keep everything that identifies the account out of result files: an e-mail address, an account id, an organization id, a home folder path and a token. The adapters scrub error text, and the validator rejects such strings.
- Fail closed on billing. If nothing shows that a run uses the plan, the billing is `unknown`. Never report `subscription` without evidence.
- Shared code has no special case for a vendor. Vendor facts go in the header comment of an adapter or in a configuration block. Prices and plan claims go in `data/pricing.json` and `data/plans.json`, each with a source address and a read date.
- Read the terms of the vendor before you run a task. The owner of the account decides whether a run is allowed.

## The default tool set and the rights of a task

Every adapter runs a task unit with the default tool set of its harness. Sub-agents and web search stay as the harness sets them. An adapter limits the rights of a task only through the permission mechanism of the harness: a permission mode, an allow rule, an ask rule or a sandbox.

The reason is the token count. Every request carries the tool descriptions of the session, and they count as usage. A flag that passes a shorter tool list makes each request cheaper than a default session of that harness. The benchmark would then measure a product that no subscriber gets by default, and the size of the effect would differ by vendor.

So an argument list such as `["--tools", "Read,Glob,Grep"]` is wrong for a task unit, in an adapter and in a `command` block. A meter probe request is the one exception. It reads the meter and does no task, so an adapter can switch its tools off.

A harness can lack a read-only mode or an allow list for single commands. Then the read task and the edit task run with the rights that the harness offers. Write down which rights those are when you publish. `docs/AUDIT.md` lists the rights of each adapter.

The `command` adapter passes the arguments in `unit.profile_args` as you write them. It cannot check that they leave the tool set alone.

## Levels of support

| Level | What the vendor must offer | What a run looks like |
|---|---|---|
| Full automation | A non-interactive mode that reads the prompt from stdin or a file and prints token counts. A program of the vendor that prints the plan meter. | Scheduled runs with no person present. |
| Automated run, manual meter | The same non-interactive mode. A meter that a person can see on a page or in an app. | A person starts the run and types each meter reading when the benchmark asks. Set `"unattended": false`. |
| Desktop comparison only | A meter that a program or a person can read before and after a task. | `node bench/cli.mjs bracket` prepares the task folder and reads the meter. It waits while the desktop app does the task, and reads the meter again. One task for each run. |

With a manual meter, the person reads the meter at every point where the runner reads it. That is two or more times for the idle gate, once after every task and once when the run ends. Raise `meter.every_units` and lower `budget.max_units` to keep the number of questions small. A run with a manual meter does not start without a terminal, so a scheduler cannot record readings that nobody typed.

A token report matters as much as the meter. With no token report, the work axis is whole suites, and the range of every figure is wide. The `command` adapter allows `unit.usage: null`. Such runs get the flag `usage_not_reported`.

Token counts of a desktop run exist only where an adapter can read the session records of the app. The `command` adapter cannot.

## What the benchmark cannot measure

- A plan with no usage meter. If the plan shows no number in any place, there is nothing to read.
- A meter that shows only "limit reached". That signal does not say how much of the plan one task used.
- A meter that no program and no page of the vendor shows.
- Usage that the vendor bills outside the plan meter. Such runs do not move the meter.
- An allowance that refills all the time. A difference between two readings then mixes the refill with the work. The analysis does not correct for it.
- A result that depends on the time of day. The result records the time of the run, and the analysis does not correct for it.
- With the `command` adapter, a task that the harness spreads over several models. The adapter gives the tokens of a task to one model and fails the task if the output names more than one. Do not switch sub-agents off to avoid that, because that changes the tool set.

## Way 1: a configuration block for the `command` adapter

`docs/CONFIG.md` describes every key.

1. Install the program of the vendor and log in with the plan account, as the vendor documents. If the program can keep its configuration in a folder of your choice, give the benchmark its own folder. Set it in `env.set` with an absolute path.
2. Run the program once by hand in its non-interactive mode, in an empty folder, with a short prompt on stdin or in a file. Save the output. It shows the token fields and the field that says whether the run worked.
3. Find the meter. If a program of the vendor prints it, save that output too. If only a page shows it, write `"meter": { "manual": true, ... }`.
4. Write the block. Set `vendor` to the id that `data/pricing.json` has for the vendor, or add price rows for it. Add the plan to `data/plans.json`. Each row needs `source_url` and `retrieved`.
5. Run `node bench/cli.mjs doctor --account <id>`. It shows the version, the billing, each problem with the block and one meter reading.
6. Run `node bench/cli.mjs run --account <id> --no-save` once. Read the error of each task before you publish a result. That run does the tasks, so it uses plan allowance. It writes no result file.

### Billing

A block with `"billing": "unknown"` or `"billing": "assume_subscription"` reports the billing `unknown`. The runner does not start such a run. Check on the billing page of the vendor that the login bills to the plan. Then set `"allow_billing_unknown": true` on the account. The result gets the flag `billing_unconfirmed`, with `billing_unchecked` or `billing_assumed` beside it.

A billing check that reports an API key stops the run in every case.

### Token fields

Vendors do not agree on whether "input tokens" holds the cached tokens, or whether "output tokens" holds the reasoning tokens. When a block maps both numbers of such a pair, it must say which is true. The keys are `input_includes_cache_read`, `input_includes_cache_write` and `output_includes_reasoning`. They have no default. If the documentation of the vendor does not say, compare a total field with the sum of the parts in a saved output. Then write down that you inferred the switch.

### The model id

When `usage.model_id` is a selector, the model id in the output must be the model of the cell, or the task fails. A date stamp or a tag after the name is accepted. Write in the cell the id that the program reports.

### The two worked examples

An earlier build session wrote both examples and recorded a source for each fact. Nobody opened those sources again for this version, and nobody ran either example against a live service. So every fact in the two tables below is [UNVERIFIED]. Check each one against the program before you use a block.

The examples name real products, because a worked example needs real flags. They are not a statement that these vendors are supported.

### Worked example 1: automated run with a manual meter

This example uses a program named `grok`. The recorded source is the public repository `xai-org/grok-build` at commit 2bdd1d6, read 2026-12-17.

| Fact that the block uses | Recorded source | Status |
|---|---|---|
| `--prompt-file` reads the prompt from a file. | Source file `crates/codegen/xai-grok-pager/src/app/cli.rs`. | [UNVERIFIED] The source did not show whether this flag alone starts the non-interactive mode. |
| `--output-format json`, `-m <model>`, `--effort <level>`, `--always-approve`. | The same file and the user guide `14-headless-mode.md` in that repository. | [UNVERIFIED] |
| The JSON result has `usage.input_tokens`, `usage.cache_read_input_tokens`, `usage.cache_creation_input_tokens`, `usage.output_tokens`, `usage.reasoning_tokens`, `modelUsage` with one key for each model, and `total_cost_usd`. | A sample in the same user guide. | [UNVERIFIED] |
| `usage.input_tokens` leaves out the cache reads. | The same user guide. | [UNVERIFIED] The guide did not say whether it also leaves out the cache writes. |
| The reasoning tokens are inside `output_tokens`. | Inferred from the totals of the sample. | [UNVERIFIED] |
| `GROK_HOME` moves the configuration folder. `GROK_CLI_CHAT_PROXY_BASE_URL` changes the service address. | Source files `crates/codegen/xai-dirs/src/lib.rs` and `crates/codegen/xai-grok-config/src/endpoints.rs`. | [UNVERIFIED] |
| The plan meter is a percent of a weekly allowance on the usage page of the account. | Search summaries. | [UNVERIFIED] The recorded source had no command that prints the meter, so the block has a manual meter. |
| A version flag. | None. | Not known. Add `version` after you read the help text of the program. |
| The variable that selects API key billing. | None. | Not known. Find it and add it to `env.remove` and to `billing.api_key_env`. |

```json
{
  "id": "xai-plan-a",
  "adapter": "command",
  "vendor": "xai",
  "surface": "cli",
  "plan": "xai/replace-with-plan-id",
  "unattended": false,
  "cells": [{ "model": "replace-with-model-id", "effort": "high" }],
  "billing": "unknown",
  "meter": {
    "manual": true,
    "every_units": 3,
    "windows": [
      { "id": "weekly", "kind": "weekly", "scale": "percent_used", "step_pp": 1, "primary": true,
        "label": "the weekly usage figure on the account's usage page" }
    ]
  },
  "unit": {
    "command": ["grok", "--prompt-file", "{prompt_file}", "--output-format", "json",
                "-m", "{model}", "{effort_args}", "{profile_args}"],
    "prompt_via": "file",
    "effort_args": ["--effort", "{effort}"],
    "profile_args": { "read": [], "edit": ["--always-approve"] },
    "output": "json",
    "usage": {
      "input": "usage.input_tokens",
      "cache_read": "usage.cache_read_input_tokens",
      "cache_write_5m": "usage.cache_creation_input_tokens",
      "output": "usage.output_tokens",
      "reasoning": "usage.reasoning_tokens",
      "input_includes_cache_read": false,
      "input_includes_cache_write": false,
      "output_includes_reasoning": true,
      "model_id": "modelUsage.$keys"
    },
    "cost_usd": "total_cost_usd"
  },
  "env": {
    "remove": ["GROK_CLI_CHAT_PROXY_BASE_URL"],
    "set": { "GROK_HOME": "C:/llm-bench-homes/xai-plan-a" }
  }
}
```

Notes on this block:

- The block passes no tool list. Both argument lists in `profile_args` are permission arguments.
- `profile_args.read` is empty, because the recorded sources name no read-only mode. So a read task has the default rights of the program. If the program then stops at a permission question, the task fails. Find that out with one run, and say what you did when you publish.
- `profile_args.edit` approves every action. The recorded sources name no allow list for single commands. So an edit task can run any command, and that is wider than the edit tasks of the other adapters.
- `step_pp` is 1 because a person reads a figure with no decimals. If the page shows one decimal, set 0.1. A step below the real step of the display makes the published range too narrow.
- The program does not report the lifetime of a cache write, so those tokens go to `cache_write_5m`.
- `billing` is `unknown`, because the recorded sources name no output that shows the plan login. The run does not start until the account sets `"allow_billing_unknown": true`.
- `config.example.json` holds the same block with `"enabled": false`.

### Worked example 2: full automation through the harness of another vendor

In this example the program of the plan vendor (`mmx`) prints the quota, and it is not a coding agent. A harness of another vendor (`claude`) does the tasks against an endpoint of the plan vendor. The recorded sources are the repository `MiniMax-AI/cli` at commit 95de8fe and the community database `anomalyco/models.dev` at commit 48316fc, both read 2026-12-17.

This example bends the first rule. The harness is the program of another vendor, and only a community database links it to this plan. Decide for yourself whether that is acceptable, and say so when you publish.

| Fact that the block uses | Recorded source | Status |
|---|---|---|
| `mmx quota show --output json` prints the plan usage. | Source file `src/commands/quota/show.ts` in the first repository. | [UNVERIFIED] |
| A quota row has `model_name`, `current_interval_usage_count`, `current_interval_total_count`, `current_weekly_usage_count`, `current_weekly_total_count`, `end_time` and `weekly_end_time`. | Type definitions in `src/types/api.ts`. | [UNVERIFIED] The source did not name the list that holds the rows. So the paths below look one level down with `[*]`. |
| The `usage_count` fields are counts used. | A comment in `src/utils/quota.ts` says that older answers hold counts left. | [UNVERIFIED] Compare one reading with the page of the vendor. Then choose `count_used` or `count_remaining`. |
| The interval window is a session window, and a weekly window exists. | Search summaries. | [UNVERIFIED] |
| The harness reaches the plan through the address `https://api.minimax.io/anthropic/v1`. | The community database. | [UNVERIFIED] |
| The model id is `MiniMax-M4`. | The community database. | [UNVERIFIED] The quota rows must use the same name. |
| The flags of the harness and the fields of its result event. | `bench/adapters/claude-code.mjs` in this repository passes the same flags and reads the same fields. | [UNVERIFIED] The header of that file says which of them ran live. |

The read task needs a settings file that you write once. The harness has no flag for ask rules, so they go in a file. Create it at the path that the block names, with this content:

```json
{ "permissions": { "ask": ["Bash", "PowerShell", "Edit"] } }
```

```json
{
  "id": "minimax-plan-a",
  "adapter": "command",
  "vendor": "minimax",
  "surface": "cli",
  "plan": "minimax/replace-with-plan-id",
  "cells": [{ "model": "MiniMax-M4", "effort": null }],
  "billing": "assume_subscription",
  "meter": {
    "command": ["mmx", "quota", "show", "--output", "json"],
    "format": "json",
    "free": true,
    "source": "mmx-quota",
    "windows": [
      { "id": "session", "kind": "session", "scale": "count_used",
        "value": "[*][?model_name=MiniMax-M4].current_interval_usage_count",
        "limit": "[*][?model_name=MiniMax-M4].current_interval_total_count",
        "resets_at": "[*][?model_name=MiniMax-M4].end_time" },
      { "id": "weekly", "kind": "weekly", "scale": "count_used", "primary": true,
        "value": "[*][?model_name=MiniMax-M4].current_weekly_usage_count",
        "limit": "[*][?model_name=MiniMax-M4].current_weekly_total_count",
        "resets_at": "[*][?model_name=MiniMax-M4].weekly_end_time" }
    ]
  },
  "unit": {
    "command": ["claude", "-p", "--output-format", "stream-json", "--verbose", "--model", "{model}",
                "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
                "--permission-prompts", "none", "{profile_args}"],
    "prompt_via": "stdin",
    "profile_args": {
      "read": ["--permission-mode", "default", "--settings", "C:/llm-bench-homes/read-task-settings.json"],
      "edit": ["--permission-mode", "acceptEdits",
               "--allowedTools", "Bash(node --test)", "Bash(node --test *)", "PowerShell(node --test)", "PowerShell(node --test *)"]
    },
    "output": "jsonl",
    "usage": {
      "input": "[?type=result].modelUsage[*].inputTokens",
      "cache_read": "[?type=result].modelUsage[*].cacheReadInputTokens",
      "cache_write_5m": "[?type=result].modelUsage[*].cacheCreationInputTokens",
      "output": "[?type=result].modelUsage[*].outputTokens",
      "input_includes_cache_read": false,
      "input_includes_cache_write": false,
      "model_id": "[?type=result].modelUsage.$keys"
    },
    "success": { "path": "[?type=result].is_error", "equals": false },
    "turns": "[?type=result].num_turns"
  },
  "env": {
    "remove": ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"],
    "remove_prefixes": ["ANTHROPIC_DEFAULT_"],
    "set": { "ANTHROPIC_BASE_URL": "https://api.minimax.io/anthropic/v1" }
  }
}
```

Notes on this block:

- The block passes no tool list. The read task gets a permission mode and the ask rules of the settings file. The edit task gets a permission mode and four allow rules for `node --test`. These are the arguments that the `claude-code` adapter passes for the same two tasks.
- An earlier version of this example passed `--tools` with a short tool list. That cut the tool set of the harness and made every request cheaper than a default session. Do not copy that form.
- The plan key reaches the harness from the environment of the shell that starts the benchmark. Never write a key into the configuration file. `mmx` needs its own login.
- The windows have no `step_count` and no `step_pp`. So the step is the finest decimal place that the count showed in the run, over the total of the window. For whole counts that is one request over the total.
- `billing` is `assume_subscription`, because no recorded output tells a plan key from a key with pay-as-you-go billing. The adapter reports `unknown`, and the run gets the flag `billing_assumed`. The run does not start until the account sets `"allow_billing_unknown": true`.
- The block has no `cost_usd`. The harness computes a cost from the prices of its own vendor, and those say nothing about this plan.
- If the harness sends small background work to a second model, the output names two models and the task fails.
- The `effort` is `null`, because the recorded sources say nothing about how this endpoint treats the effort setting of the harness.

### Smaller fragments

A meter that prints text, with a count and a total on one line:

```json
"meter": {
  "command": ["vendor-cli", "usage"],
  "format": "text",
  "windows": [
    { "id": "monthly", "kind": "monthly", "scale": "count_used", "step_count": 0.01,
      "value": "Credits \\(([\\d.,]+) of", "limit": "of ([\\d.,]+) covered" }
  ]
}
```

A meter that reports the fraction left and a reset time:

```json
{ "id": "weekly", "kind": "weekly", "scale": "fraction_remaining", "step_pp": 0.01,
  "value": "quota.weekly.remaining_fraction", "resets_at": "quota.weekly.reset_time" }
```

Set `step_pp`, or `step_count` for counts, from the number of decimals that the program prints. In the first fragment the count has two decimals, so the step is 0.01 credits. If you set no step, the adapter takes the finest decimal place that it saw in the run. Do not guess the step from one reading that is a round number.

## Way 2: an adapter

Write an adapter when a configuration block cannot describe the program of the vendor. `bench/adapters/common.mjs` holds the contract and the shared helpers. `bench/adapters/index.mjs` holds the registry.

### The contract

An adapter file `bench/adapters/<id>.mjs` exports four names.

| Export | Meaning |
|---|---|
| `ID` | The adapter id. Result files record it in `harness.adapter`. |
| `VENDOR` | The vendor id. It selects the price rows in `data/pricing.json`. |
| `CONFIG_KEYS` | `{ account: [...], meter: [...] }`: the configuration keys that only this adapter reads. |
| `createAdapter(account, ctx)` | Returns the adapter object for one account. `ctx` holds `scratchDir`, `workDir` and, in tests, `env`. |

The adapter object has these members.

| Member | Meaning |
|---|---|
| `id`, `vendor`, `surface` | Copied into the result file. |
| `probe()` | The login check. Returns `{ ok, version, billing, problems, info }`. With `ok` false the run ends as `skipped_auth`, and the first problem is the reason. So put a problem that stops the run before one that does not. |
| `readMeter()` | One reading. Returns `{ ok, windows, source, free, probeUnit, overage, overage_enabled, limited, note, error, billing }`. Only `ok`, `windows`, `source` and `free` are required. |
| `runUnit({ prompt, profile, cell, cwd, timeoutMs })` | One task. `profile` is `read` or `edit`. Returns `{ ok, usage_by_model, turns, reported_cost_usd, billing, overage, effort_effective, cache_ttl, error, duration_ms, limited }`. |
| `localActivity(minutes)` | Optional. Returns `{ active, minutes_since_last }` for the idle gate. Read only modification times, never file contents. |
| `desktopSessions(cwd, sinceMs)` | Optional. Returns the token counts of sessions that a desktop app ran in a folder. |
| `envScrubbed` | `false` when the adapter removed no variable. The result then gets the flag `env_not_scrubbed`. |
| `flags` | A list of run flags. The runner copies it after the login check and again when the run ends. |

All methods are async.

A window has `id`, `kind`, `used_pp` and `step_pp`. It can have `resets_at`, `scope`, `primary`, `spread_pp` and `unit`. Build it with `makeWindow`.

`probeUnit` is for a harness that shows its meter only on a model response. The runner records it as a task unit with the role `meter_probe`. Its tokens count as work only when it ran on the model of the block it falls in. `docs/METHODOLOGY.md` gives the rule.

`overage` is true when paid overage is in use. `overage_enabled` is true when the harness shows that paid overage is switched on. Null says that the harness does not tell.

### Rules that every adapter follows in the same way

- The harness runs with its default tool set. Rights come only from the permission mechanism of the harness. A meter probe request can switch tools off.
- A task unit fails when `substitutedModel()` names another model than the cell asked for.
- A task unit with no token usage fails with the error "the harness reported no token usage".
- A meter value goes through `meterValue()`. An adapter never rounds it to whole percent. The step comes from `stepTracker()`, unless the vendor documents a step or the account sets `meter.step_pp`.
- Billing is `subscription` only with positive evidence. A value that is absent gives `unknown`.
- Every text from the program goes through `scrub()` and `clip()` before it becomes an error or a note.
- An adapter returns no dollar figure for a published number. A cost that the harness reports goes in `reported_cost_usd`, and the analysis does not read it.

### Steps

1. Add `bench/adapters/<id>.mjs` with the four exports.
2. Start the file with a header comment that lists every choice that is specific to the vendor. Cover the meter source and its display step, and the token mapping with which count holds which. Cover the isolation flags, the permission arguments, the billing evidence, the variables removed and every file that the adapter reads. Say for each fact where it comes from, and say what did not run against a live service.
3. Start every process with `runCommand` from `bench/proc.mjs`. Put the prompt on stdin.
4. Build the environment of the child process with `buildEnv`. Remove each variable that moves billing to an API key or changes the model, the effort or the cache settings. Read `scrub_env` and `keep_env` as the present adapters do.
5. Report windows with neutral ids such as `session`, `weekly` and `weekly:<scope>`. Never copy an account id or an organization id.
6. Add the adapter to `LOADERS` and its keys to `ADAPTER_CONFIG_KEYS` in `bench/adapters/index.mjs`. The loader refuses a key that is not in that table. `tests/config.test.mjs` compares the table with the adapter source and with `CONFIG_KEYS`.
7. Add a stand-in program in `tests/fakes/`, a small Node script that prints what the real program prints. Add tests in `tests/<id>.test.mjs`. A test starts the stand-in as `["node", "<path>"]` through the `command` key of the account. No test sends a request to a vendor.
8. Add price rows to `data/pricing.json` and plan rows to `data/plans.json`, each with a source address and the date of the read.
9. Add a column for the adapter to the table in `docs/AUDIT.md`, and add each new flag to `shared/flags.mjs`.

`bench/runner.mjs` and the files in `shared/` do not learn the name of the vendor. `tests/neutrality.test.mjs` fails when they do. If the adapter needs something that the runner does not offer, add it to the contract in a form that every vendor can use.
