// Adapter: Claude Code command line (`claude -p`), on a claude.ai subscription login.
//
// Vendor-specific choices made here (each is repeated in docs/AUDIT.md).
//
// Where a line below says what a flag or a rule does, the source is `claude --help` of
// version 2.1.351 and the vendor documentation at code.claude.com/docs (pages cli-reference,
// permissions, permission-modes, headless, debug-your-config and tools-reference, read on
// 2026-12-17). The flags for task units in "Tool set" and "Rights" did NOT run against a live
// service in this form. Tests use the fake in tests/fakes. Nothing here ran on Windows.
//
//   Meter source      The `rate_limit_event` that `claude -p --output-format stream-json`
//                     prints with a model response. A reading therefore costs one very small
//                     request on the vendor's smallest model, and that request is recorded
//                     as own usage. The probe request is a meter reading device and not a
//                     task, so it runs with the built-in tools switched off (`--tools ""`).
//                     When the login can read it, a finer report replaces the event value:
//                     first the documented (experimental) `usage_report` that answers a
//                     `/usage` prompt, then the `get_usage` control request from the vendor's
//                     SDK types. Either one is used only if it agrees with the live event,
//                     because the harness may answer from an older snapshot. A window keeps
//                     the display of its first merged reading for the whole run, so one
//                     window never mixes two displays under one source name.
//   Meter values      A value is passed on as the harness gave it, with float noise removed
//                     (at most 4 decimals). It is never rounded to whole percent. The vendor
//                     does NOT document the precision of any of these reports, so the
//                     adapter assumes no step. The step of a source is the finest decimal
//                     place that source has shown so far in this run (stepTracker in
//                     common.mjs), or `meter.step_pp` when the account sets it. Whether a
//                     report rounds or truncates is not known. The finer reports ran only
//                     against the fake.
//   Overage           Paid overage in use: the rate limit event says isUsingOverage or
//                     overageInUse, or has rateLimitType "overage". Paid overage switched on
//                     (overage_enabled): the event's overageEnabled, or overageStatus
//                     "allowed" / "allowed_warning" (on) and "rejected" (off). Field names
//                     come from the vendor's SDK types, and a live reading showed "rejected".
//                     When the event gives no boolean, the finer report decides with
//                     `rate_limits.extra_usage.is_enabled` (a boolean only), from the
//                     `usage_report` or the `get_usage` response: the first of the two (in
//                     `meter.fine_sources` order) that says. That field comes from the SDK
//                     types and ran only against the fake. An event value that is a
//                     boolean is kept. The runner refuses to start, and stops a run, while
//                     overage_enabled is true, unless the account accepts it.
//   Token mapping     input = inputTokens, cache_read = cacheReadInputTokens,
//                     cache_write_5m / cache_write_1h = the two cacheCreationEphemeral
//                     counts, output = outputTokens (the vendor counts thinking tokens
//                     inside output), reasoning = thinkingTokens.
//   Isolation         --safe-mode, --strict-mcp-config (no MCP servers),
//                     --disable-slash-commands, --no-session-persistence, fresh working
//                     folder per unit. The vendor documents that --safe-mode turns off
//                     memory files, skills, plugins, hooks, MCP servers and custom commands
//                     and agents, and that "permissions work normally" in it. So permission
//                     rules in the user's own settings files still apply. The ask rules
//                     below stand above user allow rules in read tasks. In edit tasks a
//                     user allow rule can permit more commands, and in every task a user
//                     deny rule for a whole tool removes that tool. So the login check
//                     counts the permission rules in `settings.json` of the configuration
//                     folder of the login, keeps only the count, and sets the run flag
//                     `user_permission_rules_present` when there is one. Rules from managed
//                     settings of an organization are not seen. An account with its own
//                     `config_dir` has no such rules unless its owner adds them.
//   Tool set          Task units get the default tool set of the harness. No `--tools` flag
//                     is passed, so every request carries the tool descriptions of a default
//                     session, and they count as usage. One documented side effect remains:
//                     with `--permission-prompts none` the harness removes the tools that
//                     need an answer from a person (for example AskUserQuestion).
//                     The default set differs by platform. The vendor documents that on
//                     macOS, Linux and WSL it has no Glob and no Grep tool, and that the
//                     model searches there with `find` and `grep` through the shell tool.
//                     On Windows the set holds both tools. The adapter does not even this
//                     out, because that would change the default set. The effect on read
//                     tasks is under "Rights".
//   Rights            Limited with the permission mechanism of the harness only.
//                     Every task unit: `--permission-prompts none`. Nobody answers a
//                     permission prompt, so every call that would prompt is denied.
//                     Read tasks: `--permission-mode default`, in which edits and commands
//                     prompt (the flag also overrides a default mode from a settings file),
//                     and a settings file passed with `--settings` that holds three "ask"
//                     rules: Bash, PowerShell and Edit. An ask rule makes every call of the
//                     tool prompt. That includes the commands that the harness treats as
//                     read-only, and calls that a user allow rule matches. The vendor
//                     documents that Bash rules also apply to the Monitor tool and Edit
//                     rules to Write and NotebookEdit. Result: no command runs and no file
//                     is edited. Deny rules are not used for this, because a deny rule for
//                     a whole tool removes the tool from the model's context, and that
//                     would cut the tool set again.
//                     One consequence on macOS, Linux and WSL: a search is a shell command
//                     there, so in a read task the model can open a file by its path, but
//                     it cannot list or search files. A denied call costs a turn. That can
//                     make a read task cost more on those platforms than on Windows.
//                     Edit tasks: `--permission-mode acceptEdits` allows file edits inside
//                     the work folder, and allow rules (`--allowedTools`) let the shell
//                     tools run `node --test`. Every other command that would prompt is
//                     denied. The harness runs two more groups of commands with no prompt,
//                     and no documented switch turns them off without also blocking
//                     `node --test`: its built-in read-only set (ls, cat, grep and others)
//                     and, in this mode, file commands on paths inside the work folder
//                     (mkdir, touch, rm, rmdir, mv, cp, sed).
//   Model check       A task unit fails when the model that produced most of its output
//                     tokens is not the model the cell asked for (substitutedModel in
//                     common.mjs). A date stamp or a bracket suffix on the reported id is
//                     the same model. A short family name such as "opus" carries no
//                     version. It passes when the session model that the harness reports
//                     in its init event holds that name, and the work ran on that session
//                     model. If the init event only repeats the short name, the id of the
//                     model that did the work is tested for the name instead. Which of the
//                     two the init event shows for a short name is NOT verified. A task
//                     unit with no token usage at all fails too. The meter probe is not a
//                     task unit, so neither rule applies to it.
//   Billing           "subscription" needs positive signals. When the login method or the
//                     key source is missing, the result is "unknown".
//                     Login check, three signals: `claude auth status` prints JSON,
//                     authMethod is "claude.ai" or "oauth_token", and the login is on the
//                     vendor's own service (apiProvider is "firstParty", or the field is
//                     absent). loggedIn false, or authMethod "none", is a problem and
//                     stops the run. authMethod "api_key" gives "api_key". Everything else
//                     gives "unknown", and the runner decides what happens then.
//                     Each unit and each meter probe, two signals: the init event says
//                     apiKeySource "none", and one more signal is present. That signal is
//                     a rate limit event with plan windows on the same response, or a
//                     subscription login seen by the login check of this adapter
//                     instance. Another apiKeySource value gives "api_key". No init event,
//                     or no apiKeySource field, gives "unknown".
//   Environment       Variables that would move the run to an API key or another provider,
//                     or override model, effort, thinking or cache settings, are removed.
//   Privacy           A window name or display name from a meter report that looks like
//                     private data (an e-mail address, a credential, a long id) never
//                     becomes part of a window id. Its position in the report replaces it.

import os from 'node:os'
import path from 'node:path'
import { readdir, stat, mkdir, writeFile, readFile } from 'node:fs/promises'
import { runCommand, buildEnv, parseJsonLines } from '../proc.mjs'
import { emptyUsage } from '../../shared/cost.mjs'
import { sessionsInFolder } from './claude-transcripts.mjs'
import { toIso, slug, makeWindow, commandParts, describeFailure, clip, scrub, stepTracker, meterValue, sameModel, mainModel, substitutedModel, looksPrivate } from './common.mjs'

export const ID = 'claude-code'
export const VENDOR = 'anthropic'

// Account keys and meter keys that only this adapter reads. The configuration loader
// refuses a key it does not know, so a misspelled key is an error and not a silent default.
// The loader reads its copy of this list from ADAPTER_CONFIG_KEYS in index.mjs. The two
// lists must be the same (a test compares them).
export const CONFIG_KEYS = {
  account: ['command', 'config_dir', 'scrub_env', 'keep_env'],
  meter: ['probe_model', 'fine_sources', 'step_pp'],
}

const PROBE_PROMPT = 'Reply with the single word OK.'

// Removed from the child environment unless the account sets "scrub_env": false.
const ENV_REMOVE = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_BETAS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_EFFORT_LEVEL', 'CLAUDE_EFFORT', 'MAX_THINKING_TOKENS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_SUBAGENT_MODEL',
  'DISABLE_PROMPT_CACHING', 'CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_OAUTH_TOKEN',
]
const ENV_REMOVE_PREFIXES = ['ANTHROPIC_DEFAULT_', 'DISABLE_PROMPT_CACHING_', 'ENABLE_PROMPT_CACHING_', 'FORCE_PROMPT_CACHING_', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_VERTEX_', 'ANTHROPIC_BEDROCK_', 'ANTHROPIC_FOUNDRY_']

const ISOLATION_FLAGS = ['--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']

// Rights of a task unit. See "Tool set" and "Rights" in the header. No task unit gets a
// `--tools` flag: the tool set stays the default one, and only permission rules limit it.
//
// Edit tasks: allow rules for the one command the tasks need, for both shell tools.
export const TEST_COMMAND_RULES = ['Bash(node --test)', 'Bash(node --test *)', 'PowerShell(node --test)', 'PowerShell(node --test *)']
// Read tasks: ask rules. Every command and every file edit would prompt, nobody answers
// (`--permission-prompts none`), so the harness denies the call. The tools stay in the
// request. The command line has no flag for ask rules, so they travel in a settings file.
export const READ_TASK_SETTINGS = { permissions: { ask: ['Bash', 'PowerShell', 'Edit'] } }

// Windows the vendor reports, mapped to neutral ids. Anything not listed is kept under a
// generic id so that a new window type is recorded, not dropped.
const WINDOW_MAP = {
  five_hour: { id: 'session', kind: 'session' },
  seven_day: { id: 'weekly', kind: 'weekly', primary: true },
}

// A name from the harness becomes part of an id only when it does not look like private
// data (an e-mail address, a credential, a long id). Otherwise its position in the report
// stands in for it, which is stable inside one run, as for the opaque scope ids.
function safeName(name, at) {
  return looksPrivate(name) ? `n${at}` : slug(name)
}

function mapWindowName(name, at) {
  if (WINDOW_MAP[name]) return WINDOW_MAP[name]
  if (name.startsWith('seven_day_')) {
    const scope = safeName(name.slice('seven_day_'.length), at)
    return { id: `weekly:${scope}`, kind: 'weekly', scope }
  }
  const scope = safeName(name, at)
  return { id: `other:${scope}`, kind: 'other', scope }
}

// Turn the rows of ONE report into windows. Each row names the source its value came from.
// The step is a property of that source for the run, not of one value: all values of the
// report go to the tracker first, and every row then gets the step of its source. So a
// report that shows 31 and 10.4 declares one decimal for both rows.
function toWindows(rows, stepFor) {
  const steps = new Map()
  for (const r of rows) steps.set(r.source, stepFor(r.source, r.used_pp))
  return rows.map(({ source, ...r }) => makeWindow({ ...r, step_pp: steps.get(source) }))
}

/**
 * Windows from a `rate_limit_event` (utilization is a 0 to 1 fraction of the window).
 * @param {object} info
 * @param {(source: string, value: number) => number} [stepFor]  the step rule of the run
 *   (stepTracker). Without it the step comes from the values of this one report.
 */
export function windowsFromRateLimitInfo(info, stepFor = stepTracker()) {
  const rows = []
  const source = 'rate_limit_event'
  const uw = info?.unifiedWindows
  if (uw && typeof uw === 'object') {
    for (const [at, [name, w]] of Object.entries(uw).entries()) {
      if (!w || !Number.isFinite(w.utilization)) continue
      rows.push({ ...mapWindowName(name, at), source, used_pp: meterValue(w.utilization * 100), resets_at: toIso(w.resetsAt ?? w.resets_at) })
    }
  }
  // Scoped rows carry an opaque id from the vendor. The id is replaced by a position
  // number: it is stable inside one run, which is all the analysis needs.
  const scopes = info?.usageScopes
  if (scopes && typeof scopes === 'object') {
    for (const group of Object.keys(scopes).sort()) {
      const groupRows = scopes[group]
      if (!groupRows || typeof groupRows !== 'object') continue
      Object.keys(groupRows).sort().forEach((key, i) => {
        const w = groupRows[key]
        if (!w || !Number.isFinite(w.utilization)) return
        rows.push({ id: `scope:${slug(group)}:${i}`, kind: 'other', scope: slug(group), source, used_pp: meterValue(w.utilization * 100), resets_at: toIso(w.resets_at ?? w.resetsAt) })
      })
    }
  }
  return toWindows(rows, stepFor)
}

/**
 * Windows from a `get_usage` control response. A window carries a percent in `utilization`
 * and may carry a second, finer field `utilization_precise`. The two fields are two
 * displays, so each one has its own step: a window that shows only the first field does
 * not inherit the decimals of the second.
 */
export function windowsFromUsageResponse(resp, stepFor = stepTracker()) {
  const rl = resp?.rate_limits
  if (!resp?.rate_limits_available || !rl || typeof rl !== 'object') return []
  const rows = []
  const one = (m, w) => {
    if (!w || typeof w !== 'object') return
    const precise = Number.isFinite(w.utilization_precise)
    const v = precise ? w.utilization_precise : w.utilization
    if (!Number.isFinite(v)) return
    rows.push({ ...m, source: precise ? 'usage_request' : 'usage_request.utilization', used_pp: meterValue(v), resets_at: toIso(w.resets_at) })
  }
  for (const [at, [name, w]] of Object.entries(rl).entries()) {
    if (name === 'extra_usage' || name === 'model_scoped') continue
    one(mapWindowName(name, at), w)
  }
  if (Array.isArray(rl.model_scoped)) {
    rl.model_scoped.forEach((w, at) => {
      const s = safeName(w?.display_name ?? 'model', at)
      one({ id: `weekly:model:${s}`, kind: 'weekly', scope: s }, w)
    })
  }
  return toWindows(rows, stepFor)
}

/**
 * Whether paid overage is switched on, from a finer report: `rate_limits.extra_usage.is_enabled`
 * of a `get_usage` response or of a `usage_report`. Only a boolean counts. Anything else
 * gives null (the report does not say).
 */
export function overageEnabledFromUsage(report) {
  const v = report?.rate_limits?.extra_usage?.is_enabled
  return typeof v === 'boolean' ? v : null
}

/**
 * Windows from a `usage_report` (the structured copy of the `/usage` screen). The vendor
 * states no precision for `percent`. So the step is not read from one value: it is the
 * finest decimal place this report has shown in the run (see toWindows).
 */
export function windowsFromUsageReport(report, stepFor = stepTracker()) {
  const limits = report?.rate_limits?.limits
  if (!Array.isArray(limits)) return []
  const rows = []
  const seen = new Set()
  for (const [at, row] of limits.entries()) {
    if (!row || !Number.isFinite(row.percent)) continue
    let m
    if (row.kind === 'session') m = { id: 'session', kind: 'session' }
    else if (row.kind === 'weekly_all') m = { id: 'weekly', kind: 'weekly', primary: true }
    else {
      const label = safeName(String(row.scope?.model?.display_name ?? row.scope?.surface?.display_name ?? row.kind ?? 'scoped'), at)
      const group = row.group === 'session' ? 'session' : row.group === 'weekly' ? 'weekly' : 'other'
      m = { id: `${group}:${row.scope?.surface ? 'surface' : 'model'}:${label}`, kind: group, scope: label }
    }
    if (seen.has(m.id)) continue
    seen.add(m.id)
    rows.push({ ...m, source: 'usage_report', used_pp: meterValue(row.percent), resets_at: toIso(row.resets_at) })
  }
  return toWindows(rows, stepFor)
}

/** Normalized usage from the `result` event's per-model totals and the assistant messages. */
export function usageFromEvents(events) {
  const result = [...events].reverse().find(e => e.type === 'result')
  const byModel = {}
  const mu = result?.modelUsage
  if (mu && typeof mu === 'object') {
    for (const [model, u] of Object.entries(mu)) {
      const n = emptyUsage()
      const int = v => (Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0)
      n.input = int(u.inputTokens)
      n.cache_read = int(u.cacheReadInputTokens)
      const w5 = u.cacheCreationEphemeral5mInputTokens
      const w1 = u.cacheCreationEphemeral1hInputTokens
      if (Number.isFinite(w5) || Number.isFinite(w1)) {
        n.cache_write_5m = int(w5)
        n.cache_write_1h = int(w1)
        // Keep the total honest if the two parts do not add up to the reported total.
        const rest = int(u.cacheCreationInputTokens) - n.cache_write_5m - n.cache_write_1h
        if (rest > 0) n.cache_write_5m += rest
      } else {
        n.cache_write_5m = int(u.cacheCreationInputTokens)
      }
      n.output = int(u.outputTokens)
      if (Number.isFinite(u.thinkingTokens)) n.reasoning = Math.min(int(u.thinkingTokens), n.output)
      byModel[model] = n
    }
  }
  // Request count and largest prompt per model, from assistant messages (one per request,
  // repeated per content block, so they are counted once per message id).
  const seen = new Set()
  for (const e of events) {
    if (e.type !== 'assistant' || !e.message?.id || seen.has(e.message.id)) continue
    seen.add(e.message.id)
    const model = e.message.model
    const u = e.message.usage
    if (!model || !u || !byModel[model]) continue
    const prompt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
    byModel[model].requests = (byModel[model].requests ?? 0) + 1
    byModel[model].max_prompt_tokens = Math.max(byModel[model].max_prompt_tokens ?? 0, prompt)
  }
  return { byModel, result }
}

function cacheTtl(byModel) {
  let w5 = 0
  let w1 = 0
  for (const u of Object.values(byModel)) {
    w5 += u.cache_write_5m
    w1 += u.cache_write_1h
  }
  if (w5 && w1) return 'mixed'
  if (w1) return '1h'
  if (w5) return '5m'
  return null
}

function hasTokens(byModel) {
  return Object.values(byModel).some(u => u.input + u.cache_read + u.cache_write_5m + u.cache_write_1h + u.output > 0)
}

/**
 * Other names of the requested model, from the session model that the harness reports in
 * its init event. They feed the shared substitution check.
 *
 * A short family name such as "opus" (or "opus[1m]") carries no version, so the harness
 * picks the model. The session model counts as that model only when the family name is one
 * of the parts of its id, and not the first part ("claude-opus-5-5" holds "opus"). A full
 * model id needs no other name: the shared check already accepts a date stamp or a bracket
 * suffix. So a session that the harness started on a different model is never taken for
 * an alias.
 */
export function sessionAliases(requested, sessionModel) {
  if (typeof requested !== 'string' || typeof sessionModel !== 'string' || !sessionModel) return []
  const family = requested.replace(/\[[^\]]*\]$/, '').toLowerCase()
  if (!/^[a-z]+$/.test(family)) return []
  const parts = sessionModel.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  return parts.indexOf(family) > 0 ? [sessionModel] : []
}

// The model a task unit ran on when that is not the model its cell asked for, or null.
function otherModel(requested, sessionModel, byModel) {
  const aliases = sessionAliases(requested, sessionModel)
  // The init event may only repeat a short name. Then it says nothing about the model
  // behind the name, and the id of the model that did the work is tested the same way.
  if (!aliases.length && sameModel(requested, sessionModel)) aliases.push(...sessionAliases(requested, mainModel(byModel)))
  return substitutedModel(requested, byModel, aliases)
}

export function createAdapter(account, ctx = {}) {
  const { cmd, pre } = commandParts(account.command, 'claude')
  const scrubEnv = account.scrub_env !== false
  const set = { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }
  if (account.config_dir) set.CLAUDE_CONFIG_DIR = account.config_dir
  // "keep_env" names variables to leave alone (for example CLAUDE_CODE_OAUTH_TOKEN on a
  // machine that logs in with a long-lived token made by `claude setup-token`).
  const keep = new Set((account.keep_env ?? []).map(k => String(k).toUpperCase()))
  const built = scrubEnv
    ? buildEnv(ctx.env ?? process.env, { remove: ENV_REMOVE.filter(k => !keep.has(k)), removePrefixes: ENV_REMOVE_PREFIXES, set })
    : buildEnv(ctx.env ?? process.env, { set })
  const env = built.env
  const probeModel = account.meter?.probe_model ?? 'haiku'
  // The folder where the harness keeps the settings and the sessions of this login.
  const configDir = account.config_dir || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
  // Flags for the whole run. The runner copies them into the result.
  const flags = []
  // Set by the login check when it saw a subscription login. Units use it as one signal.
  let subscriptionLogin = false
  // One step rule for the whole run, keyed by meter source. See "Meter values" in the header.
  const stepFor = stepTracker({ configured: account.meter?.step_pp ?? null })
  // The settings file with the ask rules for read tasks. It is written outside the work
  // folder of a unit, so it is never part of what a task can see as project files.
  const settingsDir = ctx.scratchDir ?? path.join(os.tmpdir(), 'llm-sub-bench', 'claude-code')
  async function readTaskSettingsFile() {
    await mkdir(settingsDir, { recursive: true })
    const file = path.join(settingsDir, 'claude-read-task-settings.json')
    // Written before every read task: an edit task runs code the agent wrote.
    await writeFile(file, `${JSON.stringify(READ_TASK_SETTINGS, null, 2)}\n`)
    return file
  }

  const run = (args, opts) => runCommand(cmd, [...pre, ...args], { env, ...opts })

  // How many permission rules the user's own settings file holds. They still apply to a
  // unit (see "Isolation" in the header). Only the count leaves this function. A missing
  // file means no rules. A file that cannot be read gives null (not known).
  async function userPermissionRules() {
    let text
    try {
      text = await readFile(path.join(configDir, 'settings.json'), 'utf8')
    } catch (e) {
      return e?.code === 'ENOENT' ? 0 : null
    }
    try {
      const rules = JSON.parse(text)?.permissions
      if (!rules || typeof rules !== 'object') return 0
      return ['allow', 'ask', 'deny', 'additionalDirectories'].reduce((n, k) => n + (Array.isArray(rules[k]) ? rules[k].length : 0), 0)
    } catch {
      return null
    }
  }

  async function probe() {
    const problems = []
    const info = { env_scrubbed: scrubEnv, env_removed: built.removed.length }
    const v = await run(['--version'], { timeoutMs: 30_000 })
    if (v.spawnError || v.code !== 0) {
      return { ok: false, version: null, billing: 'unknown', problems: [`cannot run the claude command (${describeFailure(v)})`], info }
    }
    const version = (v.stdout.match(/\d+\.\d+\.\d+/) || [null])[0]
    const a = await run(['auth', 'status'], { timeoutMs: 30_000 })
    // Billing stays "unknown" until every positive signal is there. See "Billing" in the header.
    let billing = 'unknown'
    subscriptionLogin = false
    try {
      const j = JSON.parse(a.stdout)
      const authMethod = j.authMethod ?? null
      const firstParty = !j.apiProvider || j.apiProvider === 'firstParty'
      info.auth_method = authMethod
      info.api_provider = j.apiProvider ?? null
      if (j.subscriptionType) info.subscription_type = String(j.subscriptionType)
      if (j.loggedIn === false || authMethod === 'none') problems.push('not logged in: run `claude` once with this account and use /login')
      else if (authMethod === 'claude.ai' || authMethod === 'oauth_token') {
        // A subscription login that is routed to another provider does not bill the plan.
        if (firstParty) billing = 'subscription'
      } else if (authMethod) {
        billing = authMethod === 'api_key' ? 'api_key' : 'unknown'
        problems.push(`login method is "${authMethod}", not a claude.ai subscription login`)
      } else {
        info.note = 'the login check named no login method, so the billing mode is unknown'
      }
      if (!firstParty) problems.push(`API provider is "${j.apiProvider}", not the vendor's own service`)
      if (authMethod === 'oauth_token') info.note = 'token login: the finer usage report is not available to setup-token credentials'
    } catch {
      problems.push('`claude auth status` did not return JSON (old version?)')
    }
    subscriptionLogin = billing === 'subscription'
    info.user_permission_rules = await userPermissionRules()
    if (info.user_permission_rules && !flags.includes('user_permission_rules_present')) flags.push('user_permission_rules_present')
    if (!scrubEnv) problems.push('scrub_env is false: API key and override variables are passed through (results are flagged)')
    return { ok: problems.filter(p => !p.startsWith('scrub_env')).length === 0, version, billing, problems, info }
  }

  // Finer meter reports. Neither costs tokens. Each returns its windows and its overage
  // setting, or null when this login cannot read it. A source that failed once is not tried
  // again in the same run.
  const fineSources = {
    // Documented, experimental: `/usage` as a prompt returns a synthetic assistant message
    // that carries `usage_report` for claude.ai subscriber logins.
    usage_report: async () => {
      const r = await run(['-p', '--output-format', 'stream-json', '--verbose', '--model', probeModel, '--tools', '', '--safe-mode', '--strict-mcp-config', '--no-session-persistence'], {
        cwd: ctx.scratchDir,
        input: '/usage',
        timeoutMs: 60_000,
      })
      for (const e of parseJsonLines(r.stdout)) {
        const report = e.usage_report ?? e.message?.usage_report
        if (e.type === 'assistant' && report) {
          const windows = windowsFromUsageReport(report, stepFor)
          if (windows.length) return { windows, overageEnabled: overageEnabledFromUsage(report) }
        }
      }
      return null
    },
    // From the vendor's SDK type definitions, marked experimental there.
    usage_request: async () => {
      const id = `bench-usage-${Date.now()}`
      let response = null
      let child = null
      await run(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', probeModel, '--tools', '', ...ISOLATION_FLAGS], {
        cwd: ctx.scratchDir,
        timeoutMs: 60_000,
        onSpawn: c => {
          child = c
          c.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'get_usage', skip_behaviors: true } })}\n`)
        },
        onStdoutLine: line => {
          if (response || !line.startsWith('{')) return
          try {
            const o = JSON.parse(line)
            if (o.type === 'control_response' && (o.response?.request_id === id || o.request_id === id)) {
              response = o.response?.response ?? o.response ?? null
              child?.stdin.end()
            }
          } catch {
            /* not JSON */
          }
        },
      })
      const windows = response ? windowsFromUsageResponse(response, stepFor) : []
      return windows.length ? { windows, overageEnabled: overageEnabledFromUsage(response) } : null
    },
  }
  const fineOrder = (account.meter?.fine_sources ?? ['usage_report', 'usage_request']).filter(k => fineSources[k])
  const fineFailed = new Set()
  // "<fine source>|<window id>" -> "fine" or "event": which display a merged reading used.
  const mergedDisplay = new Map()

  // The windows come from the first source that answers. With `needOverage` (the live event
  // did not say whether paid overage is switched on), a later source is asked as well while
  // the sources before it did not say. Its windows are not used.
  async function fineReading(needOverage = false) {
    let first = null
    for (const name of fineOrder) {
      if (fineFailed.has(name)) continue
      let got = null
      try {
        got = await fineSources[name]()
      } catch {
        got = null
      }
      if (!got) {
        fineFailed.add(name)
        continue
      }
      if (!first) first = { windows: got.windows, overageEnabled: got.overageEnabled ?? null, source: name }
      else first.overageEnabled = got.overageEnabled ?? null
      if (!needOverage || first.overageEnabled != null) break
    }
    return first
  }

  function inspect(events) {
    const init = events.find(e => e.type === 'system' && e.subtype === 'init')
    const rle = events.filter(e => e.type === 'rate_limit_event').map(e => e.rate_limit_info).filter(Boolean)
    const last = rle[rle.length - 1] ?? null
    let billing = 'unknown'
    if (init) {
      // Subscription billing needs two positive signals: the harness says that no API key
      // is in use, and either a plan meter came back with this response or the login check
      // saw a subscription login. A missing field stays "unknown".
      if (init.apiKeySource && init.apiKeySource !== 'none') billing = 'api_key'
      else if (init.apiKeySource === 'none' && (last?.unifiedWindows || subscriptionLogin)) billing = 'subscription'
    }
    const overage = rle.length ? rle.some(i => i.isUsingOverage === true || i.overageInUse === true || i.rateLimitType === 'overage') : null
    const limited = rle.some(i => i.status === 'rejected')
    // Whether paid overage can start on this account, before any of it is in use. Headless
    // mode bills such credits without a question, so the runner refuses to start when this
    // is true. Field names come from the SDK types. A live reading showed "rejected".
    let overageEnabled = null
    if (last) {
      if (last.overageEnabled === true || last.overageStatus === 'allowed' || last.overageStatus === 'allowed_warning') overageEnabled = true
      else if (last.overageEnabled === false || last.overageStatus === 'rejected') overageEnabled = false
    }
    return { init, rateLimit: last, billing, overage, overageEnabled, limited }
  }

  // One model request. `rights` is "probe" (the meter probe), "read" or "edit" (task units).
  async function runModel({ prompt, model, effort, rights, cwd, timeoutMs }) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', model]
    if (effort) args.push('--effort', effort)
    args.push(...ISOLATION_FLAGS, '--permission-prompts', 'none')
    if (rights === 'probe') {
      // A meter reading device: no tools at all. Its tokens still count as own usage.
      args.push('--tools', '')
    } else if (rights === 'edit') {
      args.push('--permission-mode', 'acceptEdits', '--allowedTools', ...TEST_COMMAND_RULES)
    } else {
      let file
      try {
        file = await readTaskSettingsFile()
      } catch (e) {
        // Without the ask rules the unit would have wider rights. It does not start.
        // Only the error code is kept: the message of the system holds a local path.
        const error = `could not write the settings file for a read task (${/^[A-Z0-9_]{1,24}$/.test(e?.code ?? '') ? e.code : 'error'})`
        return { ok: false, usage_by_model: {}, turns: null, reported_cost_usd: null, billing: 'unknown', overage: null, overage_enabled: null, limited: false, effort_effective: null, cache_ttl: null, error, duration_ms: 0, rateLimit: null, denials: null }
      }
      args.push('--permission-mode', 'default', '--settings', file)
    }
    const r = await run(args, { cwd, input: prompt, timeoutMs })
    const events = parseJsonLines(r.stdout)
    const { byModel, result } = usageFromEvents(events)
    const seen = inspect(events)
    let error = null
    if (r.spawnError || r.timedOut || r.code !== 0) error = describeFailure(r)
    else if (!result) error = 'no result event in the output'
    else if (result.is_error) error = clip(`harness reported an error: ${scrub(String(result.subtype ?? result.result ?? 'unknown'))}`)
    else if (rights !== 'probe') {
      // Two rules that every adapter applies to a task unit in the same way.
      const other = otherModel(model, seen.init?.model, byModel)
      if (!hasTokens(byModel)) error = 'the harness reported no token usage'
      else if (other) error = clip(`the unit ran on ${scrub(other)}, not on ${model}`)
    }
    return {
      ok: !error,
      usage_by_model: byModel,
      turns: Number.isInteger(result?.num_turns) ? result.num_turns : null,
      reported_cost_usd: Number.isFinite(result?.total_cost_usd) ? result.total_cost_usd : null,
      billing: seen.billing,
      overage: seen.overage,
      overage_enabled: seen.overageEnabled,
      limited: seen.limited,
      effort_effective: typeof seen.init?.effort === 'string' ? seen.init.effort : null,
      cache_ttl: cacheTtl(byModel),
      error,
      duration_ms: r.durationMs,
      rateLimit: seen.rateLimit,
      denials: Array.isArray(result?.permission_denials) ? result.permission_denials.length : null,
    }
  }

  async function readMeter() {
    // 1. A very small request, to get the meter the harness prints with a model response.
    const p = await runModel({ prompt: PROBE_PROMPT, model: probeModel, effort: null, rights: 'probe', cwd: ctx.scratchDir, timeoutMs: 120_000 })
    const probeUnit = {
      role: 'meter_probe',
      cell: { model: probeModel, effort: null },
      task: 'meter_probe',
      duration_ms: p.duration_ms,
      ok: p.ok,
      usage_by_model: p.usage_by_model,
      turns: p.turns,
      reported_cost_usd: p.reported_cost_usd,
      billing: p.billing,
      overage: p.overage,
      cache_ttl: p.cache_ttl,
      error: p.error,
    }
    const eventWindows = p.rateLimit ? windowsFromRateLimitInfo(p.rateLimit, stepFor) : []
    // 2. A finer report, when this login can read one. It is used only where it agrees
    //    with the reading from step 1.
    const fine = await fineReading(typeof p.overage_enabled !== 'boolean')
    let windows = eventWindows
    let source = 'rate_limit_event'
    let note = null
    if (fine && eventWindows.length) {
      const merged = []
      const picked = []
      let unusable = null
      for (const ew of eventWindows) {
        const fw = fine.windows.find(w => w.id === ew.id)
        if (fw && Math.abs(fw.used_pp - ew.used_pp) > 1.05) unusable = 'the finer usage report disagreed with the live reading and was not used'
        // A window keeps the display of its first merged reading. If the finer report
        // gains or loses a row later, the window does not switch between two displays
        // under one source name.
        const key = `${fine.source}|${ew.id}`
        const display = mergedDisplay.get(key) ?? (fw ? 'fine' : 'event')
        if (display === 'fine' && !fw) unusable ??= 'the finer usage report lacked a window it showed before and was not used'
        picked.push([key, display])
        merged.push(display === 'fine' && fw ? { ...ew, used_pp: fw.used_pp, step_pp: fw.step_pp, resets_at: ew.resets_at ?? fw.resets_at } : ew)
      }
      if (!unusable) {
        for (const fw of fine.windows) if (!merged.some(w => w.id === fw.id)) merged.push(fw)
        for (const [key, display] of picked) mergedDisplay.set(key, display)
      }
      windows = unusable ? eventWindows : merged
      source = unusable ? 'rate_limit_event' : `${fine.source}+rate_limit_event`
      note = unusable
    } else if (fine) {
      windows = fine.windows
      source = fine.source
      note = 'no rate limit event on the probe response'
    }
    // Whether paid overage is switched on. The live event decides when it gives a boolean.
    // Otherwise the finer report decides, also one whose windows disagreed with the event:
    // the runner acts only on true, and a false from the report does no more than null.
    const overageEnabled = typeof p.overage_enabled === 'boolean' ? p.overage_enabled : (fine?.overageEnabled ?? null)
    if (!windows.length) {
      return { ok: false, windows: [], source, free: false, probeUnit, overage: p.overage, overage_enabled: overageEnabled, limited: p.limited, error: p.error ?? 'the harness reported no plan meter (not a subscription login?)' }
    }
    return { ok: true, windows: windows.map(w => ({ ...w, used_pp: meterValue(w.used_pp) })), source, free: false, probeUnit, overage: p.overage, overage_enabled: overageEnabled, limited: p.limited, note }
  }

  async function runUnit({ prompt, profile, cell, cwd, timeoutMs }) {
    // Any profile that is not "edit" gets the read rights, which are the narrower ones.
    const u = await runModel({ prompt, model: cell.model, effort: cell.effort, rights: profile === 'edit' ? 'edit' : 'read', cwd, timeoutMs })
    const { rateLimit, denials, ...rest } = u
    return rest
  }

  // Has anything on this machine written to a session transcript of this login lately?
  // Only file modification times are read, never file contents.
  async function localActivity(withinMinutes) {
    const root = path.join(configDir, 'projects')
    const cutoff = Date.now() - withinMinutes * 60_000
    let newest = 0
    let scanned = 0
    const walk = async (dir, depth) => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        if (scanned > 20_000) return
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          if (depth < 3) await walk(full, depth + 1)
        } else if (ent.name.endsWith('.jsonl')) {
          scanned++
          try {
            const st = await stat(full)
            if (st.mtimeMs > newest) newest = st.mtimeMs
          } catch {
            /* file went away */
          }
        }
      }
    }
    await walk(root, 0)
    return { active: newest > cutoff, minutes_since_last: newest ? Math.round((Date.now() - newest) / 60_000) : null }
  }

  // Desktop comparison: usage of sessions the desktop app ran in the benchmark's folder.
  const desktopSessions = (cwd, sinceMs) => sessionsInFolder(account.config_dir || env.CLAUDE_CONFIG_DIR || null, cwd, sinceMs)

  return { id: ID, vendor: VENDOR, surface: 'cli', probe, readMeter, runUnit, localActivity, desktopSessions, envScrubbed: scrubEnv, flags }
}
