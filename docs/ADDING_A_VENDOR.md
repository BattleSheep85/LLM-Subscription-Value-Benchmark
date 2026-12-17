# Adding a vendor

There are two ways to measure a vendor that has no adapter yet:

1. Write a configuration block for the `command` adapter. No code is needed. This works for any vendor whose coding agent has a non-interactive mode, and whose meter either prints from a program or shows on a page that a person can read.
2. Write a dedicated adapter. Do this when the vendor's program needs something a configuration cannot express, for example a meter that appears only inside a model response, a meter read over a stdio protocol, or token counts that are only in session files.

Both ways follow the same rules. Read them first.

## Rules that apply to every vendor

- Drive only the vendor's own unmodified program, in its documented non-interactive mode. Do not call private or undocumented HTTP endpoints. Do not read stored credential files or keyrings. Do not automate a user interface.
- Read the meter only through the vendor's own program, or by a person reading the vendor's own page or app. The `command` adapter refuses generic HTTP clients such as `curl` as programs. It cannot check that a program belongs to the vendor; that is your responsibility.
- Never put the prompt on the command line. It goes on stdin or in a file.
- Nothing that identifies the account may reach a result file: no e-mail, account or organization id, home directory path or token. The adapters scrub error text, and the result validator rejects such strings.
- Fail closed on billing. If nothing shows that a run uses the plan, the billing is `unknown`. Never report `subscription` without evidence.
- No vendor gets a special case in shared code. Vendor facts go in the adapter's header comment or in a configuration block, and prices and plan claims go in `data/pricing.json` and `data/plans.json` with a source URL.
- Read the vendor's terms before you run anything. Several plans say they are for interactive use only, and some terms restrict publishing benchmark results. The research behind this project found such wording for more than one vendor, from search summaries that were not read first-hand. A person must read the terms and decide.

## Levels of support

| Level | What the vendor must offer | What a run looks like |
|---|---|---|
| Full automation | A non-interactive mode that reads the prompt from stdin or a file and prints token counts. A program of the vendor's that prints the plan meter. | Scheduled runs with no person present. |
| Automated run, manual meter | The same non-interactive mode. A meter that a person can see in a web page or an app. | A person starts the run and types each meter reading when asked. Set `"unattended": false`. |
| Desktop bracket only | A meter that can be read before and after, by a program or by a person. | `node bench/cli.mjs bracket` prepares the task folder, reads the meter, waits while the desktop app does the task, and reads the meter again. One task per run. Token counts only where an adapter can read the app's own session records, which the `command` adapter cannot. |

A manual meter is read at every point where the runner reads a meter: twice or more for the idle check, after every task (or every `meter.every_units` tasks), and once at the end. Raise `meter.every_units` and lower `budget.max_units` to keep the number of questions reasonable. A run with a manual meter refuses to start without a terminal, so a scheduler cannot record readings nobody typed.

A token report matters as much as the meter. Without one, the cost of the work at API prices is unknown, and the run gives meter movement only. The `command` adapter allows `unit.usage: null` and flags such runs `usage_not_reported`.

## What cannot be measured

- Plans with no usage meter at all. If the plan only says "fair use" and shows no number anywhere, there is nothing to read.
- Meters that show only "limit reached". A signal that appears at exhaustion (for example an HTTP 402 with a quota code) says nothing about how much of the plan one task used.
- Meters that exist only behind private endpoints and are shown by no vendor program or page. Reading them would break the rules above.
- Usage billed outside the plan meter. Some plans bill some models (for example third-party models) in prepaid dollars at list price. Those runs never move the meter, so there is no "percent of plan" for them.
- Allowances that refill continuously (a small share comes back every few hours). A before-and-after difference mixes the refill with the work. The adapter does not correct for it; such a plan needs readings inside one refill step, or a dedicated adapter that knows the refill rule.
- Results that depend on the time of day. Some plans charge more at peak hours. The run time is recorded, but the adapter does not correct for it.
- A task that the program spreads over several models. The `command` adapter attributes a task's tokens to one model and fails the task if the output names more than one. Pin the model and turn off sub-agents where the program allows it.
- The same rights for every vendor. Each program has its own permission switches. Where a program has no read-only mode or no per-command allow list, the read and edit tasks run with whatever rights the program offers. The configuration block records which.

## Way 1: a configuration block for the `command` adapter

Every key is described in `docs/CONFIG.md`. The steps:

1. Install the vendor's program and log in with the plan account, as the vendor documents. Use a separate configuration folder for the benchmark if the program supports one, and set it in `env.set` with an absolute path.
2. Run the program once by hand in its non-interactive mode, in an empty folder, with a short prompt on stdin or in a file. Save the output. This is where you find the token fields and the success field.
3. Find the meter. If a vendor program prints it, save that output too. If only a page shows it, use `"meter": { "manual": true, ... }`.
4. Write the block. Give `vendor` the id that `data/pricing.json` uses, or add price rows for the vendor (with `source_url` and `retrieved`). Add the plan to `data/plans.json`.
5. Run `node bench/cli.mjs doctor --account <id>`. It shows the version, the billing mode, any problem with the block, and one meter reading.
6. Run once with `--dry-run` and look at the per-task errors before publishing anything.

### Token fields without double counting

Vendors disagree on whether "input tokens" includes cached tokens and whether "output tokens" includes reasoning. The block must say which, with `input_includes_cache_read`, `input_includes_cache_write` and `output_includes_reasoning`, whenever both numbers of a pair are mapped. There is no default. If the vendor's documentation does not say, compare a total field with the sum of the parts in a saved output, and write down that the switch is inferred.

### Worked example 1: Grok Build (xAI), automated run with a manual meter

This example uses the `grok` program from the research notes (`others_ide.md` section 2, `others_model_vendor.md` section 2). The source was read in the vendor's public repository at a commit dated 2026-09-29. The product was renamed after that date, so flags may have changed.

Facts used, with their status:

| Fact | Status |
|---|---|
| `-p` / `--single` runs one prompt and exits; `--prompt-file` reads the prompt from a file | Read in the vendor's source. Whether `--prompt-file` alone starts non-interactive mode, or needs `-p` as well, is not verified. |
| `--output-format json`, `-m <model>`, `--effort <level>`, `--always-approve` | Read in the vendor's source and user guide. |
| JSON result has `usage.input_tokens`, `usage.cache_read_input_tokens`, `usage.cache_creation_input_tokens`, `usage.output_tokens`, `usage.reasoning_tokens`, `modelUsage` keyed by model, `total_cost_usd` | From a sample in the vendor's user guide. |
| `usage.input_tokens` is uncached input only | Stated in the vendor's user guide. Whether it also leaves out cache writes is not stated (the sample has zero cache writes). |
| Reasoning tokens are inside `output_tokens` | Not stated. Inferred from the sample: `total_tokens` (50,103) equals input + cache read + cache creation + output, without the 412 reasoning tokens. |
| `total_cost_usd` appears only when the server reported a complete cost | Stated in the vendor's user guide. It is a cross-check only. |
| `GROK_HOME` moves the configuration folder; `GROK_CLI_CHAT_PROXY_BASE_URL` overrides the service address | Read in the vendor's source. |
| The plan meter is a percent of a weekly pool, shown on the account's usage page | From search summaries of vendor pages and from the program's billing code. A program command that prints the account meter (`grok usage --json`) is described only by a third-party tool and is absent from the source that was read, so this example types the meter in by hand. |
| The pool covers the vendor's own models only; other vendors' models are billed in prepaid dollars | From search summaries of vendor pages. Measure only the vendor's own models. |
| A version flag | Not in the notes. Add `version` after checking `grok --help`. |
| The variable that selects API-key billing | Not in the notes. Find it and add it to `env.remove` and to `billing.api_key_env`. |
| The terms bar giving benchmark results to third parties unless the tests can be replicated | From search summaries; the exact clause was not read. This project publishes everything needed to replicate a run, but a person must read the terms. |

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

- `step_pp` is 1 because a person reads a rounded figure. If the page shows one decimal, set 0.1. A smaller step than the display really has would make the published range too narrow.
- `profile_args.read` is empty because the notes name no read-only mode. Without `--always-approve` the program may stop at a permission question. Check this with one run. If read tasks cannot run without full approval, write `["--always-approve"]` there too, and say so when you publish.
- The cache write lifetime is not reported, so those tokens go to `cache_write_5m`.
- `billing` is `unknown` because the notes name no output that shows the login is on the plan. The run is flagged `billing_unchecked`.

### Worked example 2: MiniMax, full automation through a documented third-party harness

MiniMax's own command-line program (`mmx`) prints the plan quota, but it is not a coding agent. The coding harness that the research notes name for MiniMax plans is an Anthropic-compatible client such as Claude Code (`others_model_vendor.md` section 5). This example drives Claude Code against MiniMax's endpoint for the work and reads the meter with `mmx`. The same pattern fits other vendors whose notes name a third-party harness.

This example bends the rule "drive only the vendor's own program": the harness is another vendor's program that this vendor documents. Decide for yourself whether that is acceptable, and say so when you publish. MiniMax's plan pages describe the plan as being for individual, interactive use (search summary, not read first-hand). Read the terms before running this.

Facts used, with their status:

| Fact | Status |
|---|---|
| `mmx quota show --output json` displays plan usage and remaining quota | Read in the vendor's public CLI source. |
| Quota rows have `model_name`, `current_interval_usage_count`, `current_interval_total_count`, `current_weekly_usage_count`, `current_weekly_total_count`, `end_time`, `weekly_end_time` | Read in the vendor's CLI source (type definitions). The name of the list that holds the rows is not in the notes, so the paths below use `[*]` to look one level down. Check with one real output. |
| Older answers use the `usage_count` fields as remaining counts, newer ones as used counts | Stated in a comment in the vendor's CLI source. Compare one reading with the vendor's web page and pick `count_used` or `count_remaining` to match. |
| The interval window is five hours and rolling; a weekly window also exists | From search summaries. |
| Whether the same quota command serves the newer "M Plan" keys | Not verified. |
| The plan is reached through an Anthropic-compatible base URL, listed as `https://api.minimax.io/anthropic/v1` | From a community price database (medium confidence). Check the exact form on the vendor's setup page. |
| Model id `MiniMax-M4` | From the same community database. Check that the quota rows use the same name. |
| Claude Code flags and its `stream-json` result event (`modelUsage` per model with `inputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `outputTokens`, plus `num_turns` and `is_error`) | Used by this project's `claude-code` adapter. Cache reads and writes are reported apart from `inputTokens`. |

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
      "read": ["--tools", "Read,Glob,Grep"],
      "edit": ["--permission-mode", "acceptEdits", "--tools", "Read,Glob,Grep,Edit,Write,Bash,PowerShell",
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

- The plan key reaches the harness from the environment of the shell that starts the benchmark (for Claude Code, `ANTHROPIC_AUTH_TOKEN`). Never write a key into the configuration file. `mmx` needs its own login, as its documentation describes.
- `count_used` with the total count as `limit` gives a step of one request over the window's total, unless `step_count` or `step_pp` is set.
- `billing` is `assume_subscription` because no output in the notes tells a plan key from a pay-as-you-go key. The billing is still reported as `unknown`, and the run is flagged `billing_assumed`.
- `cost_usd` is left out: the harness computes its cost from its own vendor's prices, which say nothing about this plan.
- If the harness uses a second model for small background work, the output names two models and the task fails. Set the harness's small-model variable to the same model, or accept the failures and investigate.
- The `effort` is `null` because the notes say nothing about how this endpoint treats the harness's effort setting.

### Smaller fragments

A meter printed as text, with a count and a total on one line (the line shape is from a user report about another vendor's program, not from vendor documentation):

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

A meter that reports the fraction remaining and a reset time:

```json
{ "id": "weekly", "kind": "weekly", "scale": "fraction_remaining", "step_pp": 0.01,
  "value": "quota.weekly.remaining_fraction", "resets_at": "quota.weekly.reset_time" }
```

Set `step_pp` (or, for counts, `step_count`) from the number of decimals the program really prints. In the first fragment the count has two decimals, so the step is 0.01 credits. Do not guess the step from one reading that happens to be round.

## Way 2: a dedicated adapter

Write one when a configuration block cannot express the vendor's program. Look at `bench/adapters/claude-code.mjs` and `bench/adapters/codex.mjs` for the expected structure.

1. Add `bench/adapters/<id>.mjs`. It exports `ID`, `VENDOR` and `createAdapter(account, ctx)`. The contract is in `bench/adapters/common.mjs`: `probe()`, `readMeter()`, `runUnit()`, and optionally `localActivity()` and `desktopSessions()`.
2. Start the file with a header comment that lists every vendor-specific choice: meter source and its display step, token mapping (which counts include which), isolation and permission flags, billing detection, environment variables removed, and what is read from files. Each choice is repeated in `docs/AUDIT.md`.
3. Use `runCommand` from `bench/proc.mjs` for every process. It handles Windows `.cmd` shims and refuses arguments that cmd.exe could expand. Put the prompt on stdin.
4. Build the child environment with `buildEnv`, removing variables that would move billing to an API key or change model, effort or cache settings. Honour `scrub_env` and `keep_env` as the existing adapters do.
5. Report windows with neutral ids (`session`, `weekly`, `weekly:<scope>`) and the display step the source really has. Report billing `subscription` only with evidence, and `unknown` otherwise.
6. Pass every piece of text from the program through `scrub()` and `clip()` before it goes into an error or a note.
7. Register the adapter in `bench/adapters/index.mjs`.
8. Add a fake program in `tests/fakes/` (a small Node script that prints what the real program prints) and tests in `tests/<id>.test.mjs`. Tests start the fake as `["node", "<path>"]` through the adapter's `command` option. No test may send a request to a vendor.
9. Add price rows to `data/pricing.json` and plan rows to `data/plans.json`, each with a source URL and the date it was read.

Shared code (`bench/runner.mjs`, `shared/`) must not learn the vendor's name. If the adapter needs something the runner does not offer, add it to the contract in a form every vendor can use.
