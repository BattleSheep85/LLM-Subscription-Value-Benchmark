// Adapter: OpenAI Codex command line (`codex exec`), on a ChatGPT plan login.
//
// Nothing here ran against the live service or on Windows. Tests use the fake in tests/fakes.
//
// Vendor-specific choices made here (each one belongs in docs/AUDIT.md as well):
//
//   Harness version   `codex --version` is recorded. Versions older than 0.178.0 (the stable
//                     release the research was checked against) are refused. Flags are
//                     chosen by version: `--effort` is used only from the first version
//                     where the research found it (0.180.0-alpha.2). Older versions get the
//                     same setting through the config key `-c model_reasoning_effort=...`,
//                     which exists in every checked version. A version that is newer than
//                     the newest checked one is used, and probe() says so in `info`.
//   Isolation         CODEX_HOME = the account's config_dir (one folder per account, holding
//                     its own login). Every unit runs `codex exec --json` with
//                     --ignore-user-config (no config.toml, profiles or MCP servers from the
//                     folder), --skip-git-repo-check, -C <fresh work folder>, and these config
//                     keys: approval_policy "never", project_doc_max_bytes 0 (no AGENTS.md),
//                     memories.use_memories false, memories.generate_memories false,
//                     features.memories false, check_for_update_on_startup false,
//                     service_tier "default" (the harness drops this value, so no tier is
//                     requested, which is what `codex exec` does with no setting), and
//                     forced_login_method "chatgpt" (refuses an API-key login).
//                     `--ephemeral` is NOT used: the session file is needed (see below).
//                     With `use_user_config: true` the unit runs without
//                     --ignore-user-config, so the user's own configuration applies. The run
//                     then carries the flag `user_config_used`.
//   Tool set          Task units get the default tool set of the harness. No flag and no
//                     config key removes a tool from a task unit: web search and sub-agents
//                     stay as the harness sets them by default, and their descriptions count
//                     as usage. Which tools the default set holds in each version is NOT
//                     verified. The meter probe request is a meter reading device and not a
//                     task, so it alone runs with web_search "disabled" and with sub-agents
//                     off (`--no-subagents`, or `-c agents.enabled=false` on older versions).
//                     Whether the tokens of a sub-agent are inside the `turn.completed.usage`
//                     of the unit that started it is NOT verified. If they are not, a unit
//                     that starts a sub-agent reports too few tokens.
//   Rights            Limited with the permission mechanism of the harness only, which is
//                     its sandbox. Read-only tasks run with `-s read-only`, edit tasks with
//                     `-s workspace-write`, both with approval_policy "never". The harness
//                     has no per-command allow list. So a read task can run commands that
//                     only read, and an edit task can run any command inside the work folder
//                     sandbox, not only `node --test`. With the default tool set, a task can
//                     also use web search where the harness has it on by default.
//   Prompt            Sent on stdin (`-` as the prompt argument).
//   Meter source      In this order, configurable with meter.sources:
//                     1. `app_server_rate_limits`: `codex app-server` over stdio, JSON-RPC
//                        `initialize`, the `initialized` notification, then
//                        `account/rateLimits/read`. No model request, so free of plan usage.
//                     2. `rollout_token_count`: one very small `codex exec` request on
//                        meter.probe_model (default: the first cell's model) at
//                        meter.probe_effort (default "low"), then the last `token_count`
//                        record of its session file under CODEX_HOME/sessions that carries
//                        limit_id "codex" and a non-null window. This costs plan usage and is
//                        recorded as a meter_probe unit.
//   Meter values      A value is passed on as the harness gave it, with float noise removed
//                     (at most 4 decimals). It is never rounded to whole percent. The step
//                     belongs to the source for the whole run (stepTracker in common.mjs):
//                     - `app_server_rate_limits`: the harness types this value as a whole
//                       percent (i32, rounded from its internal value). So this source has
//                       the documented step 1. A fractional value from it would contradict
//                       the type. The value is then kept as given and the reading gets a
//                       note.
//                     - `rollout_token_count`: the session file holds a float and no
//                       documented precision. The step is the finest decimal place this
//                       source has shown so far in the run: 1, 0.1 or 0.01.
//                     `meter.step_pp` on the account replaces both. Whether the session file
//                     value rounds or truncates is not known.
//   Windows           Mapped by the window length the harness reports, never by slot
//                     (primary / secondary): 300 min -> "session", 1440 -> "daily",
//                     10080 -> "weekly", 43200 -> "monthly", within +/-5 % (the harness's own
//                     label rule). A window with another length becomes "other:<minutes>m",
//                     and a window with no length becomes "other:<slot>". Both have kind
//                     "other", so the budget for that kind applies. This is never silent:
//                     probe() lists it as a problem that names the length it saw (it does
//                     not stop the run), each reading names it in its note, and the run
//                     carries the flag `meter_window_length_unknown`. Snapshots of other
//                     limit families (limit id not "codex") get the id "<kind>:<limit id>" and
//                     a scope. The "codex" weekly window is marked primary.
//   Model check       A task unit fails when the model that produced most of its output
//                     tokens is not the model the cell asked for (substitutedModel in
//                     common.mjs, the same code as in every adapter). The harness reports
//                     no split by model, so all tokens of a unit go to one model: the
//                     target of a "model rerouted" notice when the harness printed one,
//                     else the model in the session file, else the model of the cell. A
//                     reroute notice whose target cannot be read fails the unit too. A task
//                     unit with no token usage at all also fails. The meter probe is not a
//                     task unit, so neither rule applies to it.
//   Token mapping     Source: `turn.completed.usage` of `codex exec --json`, summed over turns.
//                     The harness takes these from the Responses API usage object:
//                     input_tokens = usage.input_tokens, cached_input_tokens =
//                     input_tokens_details.cached_tokens, cache_write_input_tokens =
//                     input_tokens_details.cache_write_tokens, output_tokens =
//                     usage.output_tokens, reasoning_output_tokens =
//                     output_tokens_details.reasoning_tokens (codex-rs/codex-api/src/sse/
//                     responses.rs, and `non_cached_input() = input_tokens - cached_input_tokens`
//                     in codex-rs/protocol/src/protocol.rs). So cached input is INSIDE
//                     input_tokens and reasoning is INSIDE output_tokens. Mapping:
//                       cache_read     = cached_input_tokens
//                       cache_write_5m = cache_write_input_tokens (assumed inside input, as a
//                                        detail of it. The cache lifetime is not reported,
//                                        so it goes to the short-lived class)
//                       input          = input_tokens - cached - cache_write (not below 0)
//                       output         = output_tokens
//                       reasoning      = reasoning_output_tokens (capped at output)
//                     Request count and largest prompt come from the session file's
//                     `token_count` records (one per model response, repeats removed). When a
//                     turn fails, `turn.failed` carries no usage, and the session file's
//                     per-response usage is used instead.
//   Billing           "subscription" only when all of these hold: no CODEX_API_KEY or
//                     CODEX_ACCESS_TOKEN in the child environment, `codex login status` says
//                     "Logged in using ChatGPT", app-server `account/read` reports account
//                     type "chatgpt", and the meter can be read. Otherwise "api_key" or
//                     "unknown". A unit is "subscription" only when the probe said so and the
//                     unit's session file carries a "codex" rate-limit snapshot.
//   Credits           The meter reading and the session file carry a purchased-credit
//                     balance. A drop in the balance during the run is reported as overage.
//                     A drop in the count of usage-reset credits is noted, because a redeemed
//                     reset breaks a before/after comparison.
//   Paid overage      Every reading reports `overage_enabled` from the credits fields of the
//                     same snapshot: true when the credits are unlimited, when the balance
//                     is above zero, or when the harness says the account has credits and
//                     gives no balance. False when the snapshot shows no credits to spend.
//                     Null when the snapshot has no credits object. The runner does not
//                     start a run while this is true, unless the account allows it. That
//                     such credits are spent with no question once a limit is reached is
//                     NOT verified. The rule takes the careful reading.
//   Environment       CODEX_API_KEY, CODEX_ACCESS_TOKEN and OPENAI_API_KEY are removed (the
//                     first one would bill an API key, or with forced_login_method set, make
//                     the harness delete the saved login). OPENAI_BASE_URL, OPENAI_ORG_ID,
//                     OPENAI_ORGANIZATION, OPENAI_PROJECT and AZURE_OPENAI_API_KEY are removed
//                     as a precaution. The research did not establish that this harness reads
//                     them. CODEX_HOME is set to config_dir when one is configured.
//   Privacy           The app-server answers carry an account id and an e-mail address, and
//                     session files carry account ids. Only numbers, window lengths, limit ids,
//                     model names and the plan type wire value are kept from them. The
//                     desktop reader also reads the folder and the start time of a session,
//                     to match it to the bracket, and keeps neither.
//   Local activity    Modification times of CODEX_HOME/sessions/**/rollout-*.jsonl, ignoring
//                     the files of sessions this adapter started.
//   Desktop tokens    `desktopSessions` reads the rollout files of sessions that ran in the
//                     bracket folder and started within 5 seconds before the bracket or
//                     later. Each model gets the tokens of the turns that ran on it. A
//                     session that started earlier (a resumed chat) is left out whole. At
//                     most about 20,000 files are read, newest folders first.

import os from 'node:os'
import path from 'node:path'
import { readdir, readFile, stat } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { runCommand, buildEnv, parseJsonLines, killTree } from '../proc.mjs'
import { addUsageByModel, emptyUsage } from '../../shared/cost.mjs'
import { toIso, slug, makeWindow, round, commandParts, describeFailure, clip, scrub, stepTracker, meterValue, substitutedModel } from './common.mjs'

export const ID = 'codex'
export const VENDOR = 'openai'

// Account keys and meter keys that only this adapter reads. The configuration loader
// refuses a key it does not know. The loader reads its copy of this list from
// ADAPTER_CONFIG_KEYS in index.mjs. The two lists must be the same (a test compares them).
export const CONFIG_KEYS = {
  account: ['command', 'config_dir', 'scrub_env', 'keep_env', 'use_user_config', 'expect_plan_type'],
  meter: ['sources', 'probe_model', 'probe_effort', 'step_pp'],
}

const PROBE_PROMPT = 'Reply with the single word OK.'

// Names of the two meter sources, as recorded with each reading.
export const SOURCE_APP_SERVER = 'app_server_rate_limits'
export const SOURCE_ROLLOUT = 'rollout_token_count'
// A source whose step the harness documents. See "Meter values" in the header.
const DOCUMENTED_STEP = { [SOURCE_APP_SERVER]: 1 }

// Oldest and newest versions the research checked. Older is refused, newer is noted.
export const MIN_VERSION = '0.178.0'
export const NEWEST_CHECKED_VERSION = '0.180.0-alpha.2'

// First version in which the research found each optional flag.
export const FLAG_SINCE = {
  '--effort': '0.180.0-alpha.2',
  '--no-subagents': '0.179.0-alpha.5',
}

const ENV_REMOVE = [
  'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_API_KEY',
  'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT', 'AZURE_OPENAI_API_KEY',
]
// Variables that move billing away from the saved ChatGPT login if they reach the harness.
const BILLING_ENV = ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']

// Config keys passed on every `codex exec`. Values are TOML. None of them removes a tool.
const CONFIG_OVERRIDES = [
  'approval_policy="never"',
  'project_doc_max_bytes=0',
  'memories.use_memories=false',
  'memories.generate_memories=false',
  'features.memories=false',
  'check_for_update_on_startup=false',
  'service_tier="default"',
  'forced_login_method="chatgpt"',
]
// Config keys for the meter probe request only. It is a meter reading device and not a
// task, so it may run with tools switched off. See "Tool set" in the header.
const PROBE_OVERRIDES = ['web_search="disabled"']

const WINDOW_LENGTHS = [
  { mins: 300, id: 'session', kind: 'session' },
  { mins: 1440, id: 'daily', kind: 'daily' },
  { mins: 10080, id: 'weekly', kind: 'weekly' },
  { mins: 43200, id: 'monthly', kind: 'monthly' },
]

const DEFAULT_LIMIT_ID = 'codex'
const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/

// ---------------------------------------------------------------------------------------
// Versions

/** Parse "codex-cli 0.178.0" (or any text with a version) into a version string, or null. */
export function parseVersion(text) {
  const m = String(text ?? '').match(/\b(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?\b/)
  return m ? m[0] : null
}

/** Compare two semantic versions. Returns -1, 0 or 1. A pre-release sorts before its release. */
export function compareVersions(a, b) {
  const pa = splitVersion(a)
  const pb = splitVersion(b)
  for (let i = 0; i < 3; i++) if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1
  if (!pa.pre.length && !pb.pre.length) return 0
  if (!pa.pre.length) return 1
  if (!pb.pre.length) return -1
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1
    } else if (nx !== ny) {
      return nx ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

function splitVersion(v) {
  const s = String(v).split('+')[0]
  const i = s.indexOf('-')
  const core = i < 0 ? s : s.slice(0, i)
  const pre = i < 0 ? '' : s.slice(i + 1)
  return { core: core.split('.').map(n => Number(n) || 0), pre: pre ? pre.split('.') : [] }
}

/** Does this harness version have the given optional flag? Unknown versions do not. */
export function hasFlag(version, flag) {
  const since = FLAG_SINCE[flag]
  if (!since || !version) return false
  return compareVersions(version, since) >= 0
}

// ---------------------------------------------------------------------------------------
// Meter windows

function windowByLength(mins) {
  if (!Number.isFinite(mins) || mins <= 0) return null
  for (const w of WINDOW_LENGTHS) if (mins >= w.mins * 0.95 && mins <= w.mins * 1.05) return w
  return { id: `other:${Math.round(mins)}m`, kind: 'other' }
}

// The window length as the harness gave it, for a message. Only a number is repeated.
function lengthSeen(mins) {
  return typeof mins === 'number' && Number.isFinite(mins) ? `a length of ${round(mins, 2)} minutes` : 'no length'
}

function pick(o, ...keys) {
  for (const k of keys) if (o && o[k] !== undefined) return o[k]
  return undefined
}

/**
 * The step rule of one run: one stepTracker per meter source, because one of the two
 * sources has a documented step and the other has none. `configured` is meter.step_pp of
 * the account and replaces both. See "Meter values" in the header.
 * @returns {(source: string, value: number) => number}
 */
export function stepRule(configured = null) {
  const bySource = new Map()
  return function stepFor(source, value) {
    if (!bySource.has(source)) bySource.set(source, stepTracker({ documented: DOCUMENTED_STEP[source] ?? null, configured }))
    return bySource.get(source)(source, value)
  }
}

/**
 * Windows from one rate-limit snapshot. Accepts the app-server shape (camelCase) and the
 * session file shape (snake_case).
 *
 * `unknown` lists the windows whose length is missing or is not one of the known lengths.
 * They have kind "other". The caller must report them: they are never passed on in silence.
 * `fractional` is true when a value is not a whole number.
 *
 * @param {object} snap
 * @param {{limitId?: string, source?: string, stepFor?: Function}} [opts]  `stepFor` is the
 *   step rule of the run. Without it the step comes from this one snapshot.
 * @returns {{windows: object[], fractional: boolean, unknown: {id: string, seen: string}[]}}
 */
export function windowsFromSnapshot(snap, { limitId = DEFAULT_LIMIT_ID, source = SOURCE_ROLLOUT, stepFor = stepRule() } = {}) {
  const rows = []
  const unknown = []
  let fractional = false
  if (!snap || typeof snap !== 'object') return { windows: [], fractional, unknown }
  const isDefault = limitId === DEFAULT_LIMIT_ID
  const scope = isDefault ? null : slug(limitId)
  for (const slot of ['primary', 'secondary']) {
    const w = snap[slot]
    if (!w || typeof w !== 'object') continue
    const raw = pick(w, 'usedPercent', 'used_percent')
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue
    // The value as the harness gave it. It is not rounded to whole percent.
    const used = meterValue(raw)
    const mins = pick(w, 'windowDurationMins', 'window_minutes')
    const base = windowByLength(typeof mins === 'number' ? mins : NaN) ?? { id: `other:${slot}`, kind: 'other' }
    if (!Number.isInteger(used)) fractional = true
    let id = isDefault ? base.id : `${base.id}:${scope}`
    if (rows.some(x => x.id === id)) id = `${id}:${slot}`
    if (base.kind === 'other') unknown.push({ id, seen: lengthSeen(mins) })
    rows.push({
      id,
      kind: base.kind,
      used_pp: used,
      resets_at: toIso(pick(w, 'resetsAt', 'resets_at')),
      scope,
      primary: isDefault && base.kind === 'weekly' ? true : null,
    })
  }
  // The step belongs to the source. Every value of this snapshot is shown to the rule
  // first, so all its windows carry the same step.
  let step = null
  for (const r of rows) step = stepFor(source, r.used_pp)
  return { windows: rows.map(r => makeWindow({ ...r, step_pp: step })), fractional, unknown }
}

function creditsOf(snap) {
  const c = snap?.credits
  if (!c || typeof c !== 'object') return null
  const balance = pick(c, 'balance')
  const n = balance == null ? null : Number(balance)
  return {
    has: pick(c, 'hasCredits', 'has_credits') === true,
    unlimited: pick(c, 'unlimited') === true,
    balance: Number.isFinite(n) ? n : null,
  }
}

/**
 * Can paid credits start to pay for usage on this account? From the credits fields of a
 * rate-limit snapshot (the output of creditsOf). See "Paid overage" in the header.
 * @returns {boolean|null}  null when the snapshot has no credits object
 */
export function overageEnabledFrom(credits) {
  if (!credits) return null
  if (credits.unlimited) return true
  if (credits.balance != null) return credits.balance > 0
  // The harness says there are credits and gives no balance: take it that some can be spent.
  return credits.has === true
}

function reachedType(snap) {
  const r = pick(snap ?? {}, 'rateLimitReachedType', 'rate_limit_reached_type')
  if (r == null) return null
  return typeof r === 'string' ? r : (r.type ?? 'reached')
}

/**
 * Windows from an app-server `account/rateLimits/read` result. Account ids and the upsell
 * text in the result are never read.
 * @param {object} result
 * @param {Function} [stepFor]  the step rule of the run (stepRule)
 */
export function windowsFromRateLimitsResult(result, stepFor = stepRule()) {
  const windows = []
  const unknown = []
  let fractional = false
  const byId = result?.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === 'object' ? result.rateLimitsByLimitId : null
  const snaps = []
  if (byId) {
    for (const key of Object.keys(byId).sort((a, b) => (a === DEFAULT_LIMIT_ID ? -1 : b === DEFAULT_LIMIT_ID ? 1 : a < b ? -1 : 1))) {
      const s = byId[key]
      if (s && typeof s === 'object') snaps.push({ limitId: String(s.limitId ?? key), snap: s })
    }
  }
  const main = result?.rateLimits
  if (main && typeof main === 'object') {
    const lid = String(main.limitId ?? DEFAULT_LIMIT_ID)
    if (!snaps.some(s => s.limitId === lid)) snaps.unshift({ limitId: lid, snap: main })
  }
  let codexSnap = null
  for (const { limitId, snap } of snaps) {
    if (!SAFE_TOKEN_RE.test(limitId)) continue
    if (limitId === DEFAULT_LIMIT_ID) codexSnap = snap
    const r = windowsFromSnapshot(snap, { limitId, source: SOURCE_APP_SERVER, stepFor })
    fractional = fractional || r.fractional
    for (const w of r.windows) {
      if (windows.some(x => x.id === w.id)) continue
      windows.push(w)
      const u = r.unknown.find(x => x.id === w.id)
      if (u) unknown.push(u)
    }
  }
  const plan = codexSnap?.planType
  const resetCount = result?.rateLimitResetCredits?.availableCount
  return {
    windows,
    fractional,
    unknown,
    credits: creditsOf(codexSnap),
    reached: reachedType(codexSnap),
    plan_type: typeof plan === 'string' && SAFE_TOKEN_RE.test(plan) ? plan : null,
    reset_credits: Number.isInteger(resetCount) ? resetCount : null,
    usage_allowed: typeof result?.ordinaryUsageAllowed === 'boolean' ? result.ordinaryUsageAllowed : null,
  }
}

// ---------------------------------------------------------------------------------------
// Token usage

const int = v => (Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0)

/** Normalized usage from one harness usage object (snake_case or camelCase). */
export function normalizeUsage(u) {
  const n = emptyUsage()
  const input = int(pick(u, 'input_tokens', 'inputTokens'))
  const cached = int(pick(u, 'cached_input_tokens', 'cachedInputTokens'))
  const write = int(pick(u, 'cache_write_input_tokens', 'cacheWriteInputTokens'))
  const output = int(pick(u, 'output_tokens', 'outputTokens'))
  const reasoningRaw = pick(u, 'reasoning_output_tokens', 'reasoningOutputTokens')
  n.cache_read = Math.min(cached, input)
  n.cache_write_5m = Math.min(write, input - n.cache_read)
  n.input = input - n.cache_read - n.cache_write_5m
  n.output = output
  n.reasoning = Number.isFinite(reasoningRaw) ? Math.min(int(reasoningRaw), output) : null
  return n
}

function addRaw(a, b) {
  for (const k of ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens']) {
    const camel = k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
    const v = pick(b, k, camel)
    if (Number.isFinite(v)) a[k] = (a[k] ?? 0) + v
  }
  return a
}

/** What a `codex exec --json` event stream says about one unit. */
export function readExecEvents(events) {
  let threadId = null
  let usage = null
  let completed = 0
  let failed = 0
  const errors = []
  let reroute = null
  for (const e of events) {
    if (e.type === 'thread.started' && typeof e.thread_id === 'string') threadId = e.thread_id
    else if (e.type === 'turn.completed') {
      completed++
      if (e.usage && typeof e.usage === 'object') usage = addRaw(usage ?? {}, e.usage)
    } else if (e.type === 'turn.failed') {
      failed++
      const m = e.error?.message ?? e.error
      if (m) errors.push(String(m))
    } else if (e.type === 'error' && e.message) {
      errors.push(String(e.message))
    } else if (e.type === 'item.completed' && e.item?.type === 'error' && e.item.message) {
      const m = String(e.item.message)
      if (/model rerouted/i.test(m)) reroute = m
      else errors.push(m)
    }
  }
  return { threadId: threadId && THREAD_ID_RE.test(threadId) ? threadId : null, usage, completed, failed, errors, reroute }
}

/**
 * The model a "model rerouted: <from> -> <to> (<reason>)" notice names as the new model,
 * or null when the text has no model id this adapter can read. The form of the notice
 * comes from the research notes. It did not run against the live service.
 */
export function rerouteTarget(text) {
  const m = /model rerouted:?\s*\S+\s*(?:->|→|to)\s*([^\s,;()]+)/i.exec(String(text ?? ''))
  const id = m ? m[1].replace(/[.:]+$/, '') : null
  return id && SAFE_TOKEN_RE.test(id) ? id : null
}

function hasTokens(byModel) {
  return Object.values(byModel).some(u => u.input + u.cache_read + u.cache_write_5m + u.cache_write_1h + u.output > 0)
}

/**
 * What a session (rollout) file says: per-response usage, model, effort, and the last
 * rate-limit snapshot of the default limit family.
 */
export function summarizeRollout(text) {
  const out = {
    cwd: null,
    startedAtMs: null,
    model: null,
    effort: null,
    requests: 0,
    maxPrompt: null,
    usage: null,
    // The same tokens split by the model of the turn they came in. Tokens before the first
    // model go to the first model named after them.
    byModel: {},
    snapshot: null,
    otherLimitIds: [],
    balances: [],
    reached: null,
  }
  let prevKey = null
  let pending = null
  const addTo = (model, raw, requests, maxPrompt) => {
    const b = (out.byModel[model] ??= { raw: {}, requests: 0, maxPrompt: null })
    b.raw = addRaw(b.raw, raw)
    b.requests += requests
    if (maxPrompt != null) b.maxPrompt = Math.max(b.maxPrompt ?? 0, maxPrompt)
  }
  for (const r of parseJsonLines(text)) {
    const p = r.payload && typeof r.payload === 'object' ? r.payload : r
    if (out.startedAtMs == null && typeof r.timestamp === 'string') {
      const t = Date.parse(r.timestamp)
      if (!Number.isNaN(t)) out.startedAtMs = t
    }
    if (r.type === 'session_meta') {
      if (typeof p.cwd === 'string' && p.cwd) out.cwd = p.cwd
      continue
    }
    if (r.type === 'turn_context') {
      if (!out.cwd && typeof p.cwd === 'string' && p.cwd) out.cwd = p.cwd
      if (typeof p.model === 'string' && SAFE_TOKEN_RE.test(p.model)) {
        out.model = p.model
        if (pending) {
          addTo(p.model, pending.raw, pending.requests, pending.maxPrompt)
          pending = null
        }
      }
      const eff = p.effort ?? p.reasoning_effort
      if (typeof eff === 'string' && SAFE_TOKEN_RE.test(eff)) out.effort = eff
      continue
    }
    if (r.type !== 'event_msg' || p.type !== 'token_count') continue
    const info = p.info
    if (info && info.last_token_usage) {
      // The same totals can be written more than once. A response counts only when the
      // running total changed.
      const key = JSON.stringify(info.total_token_usage ?? info.last_token_usage)
      if (key !== prevKey) {
        prevKey = key
        out.requests++
        out.usage = addRaw(out.usage ?? {}, info.last_token_usage)
        const prompt = int(info.last_token_usage.input_tokens)
        out.maxPrompt = Math.max(out.maxPrompt ?? 0, prompt)
        if (out.model) addTo(out.model, info.last_token_usage, 1, prompt)
        else {
          pending ??= { raw: {}, requests: 0, maxPrompt: null }
          pending.raw = addRaw(pending.raw, info.last_token_usage)
          pending.requests++
          pending.maxPrompt = Math.max(pending.maxPrompt ?? 0, prompt)
        }
      }
    }
    const rl = p.rate_limits
    if (rl && typeof rl === 'object') {
      const lid = rl.limit_id
      if (lid === DEFAULT_LIMIT_ID) {
        const c = creditsOf(rl)
        if (c?.balance != null) out.balances.push(c.balance)
        if (reachedType(rl)) out.reached = reachedType(rl)
        // A snapshot with no window (a response without rate-limit headers) must not
        // replace an earlier one that had windows.
        if (rl.primary || rl.secondary) out.snapshot = rl
      } else if (typeof lid === 'string' && SAFE_TOKEN_RE.test(lid) && !out.otherLimitIds.includes(lid)) {
        out.otherLimitIds.push(lid)
      }
    }
  }
  return out
}

/** Find the session file of a thread under CODEX_HOME/sessions. Newest date folders first. */
export async function findRollout(home, threadId) {
  if (!home || !threadId || !THREAD_ID_RE.test(threadId)) return null
  const suffix = `-${threadId}.jsonl`
  const walk = async (dir, depth) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return null
    }
    entries.sort((a, b) => (a.name < b.name ? 1 : -1))
    for (const ent of entries) if (ent.isFile() && ent.name.startsWith('rollout-') && ent.name.endsWith(suffix)) return path.join(dir, ent.name)
    if (depth >= 4) return null
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      const hit = await walk(path.join(dir, ent.name), depth + 1)
      if (hit) return hit
    }
    return null
  }
  return walk(path.join(home, 'sessions'), 0)
}

// ---------------------------------------------------------------------------------------
// Adapter

export function createAdapter(account, ctx = {}) {
  const { cmd, pre } = commandParts(account.command, 'codex')
  const scrubEnv = account.scrub_env !== false
  const set = {}
  if (account.config_dir) set.CODEX_HOME = account.config_dir
  const keep = new Set((account.keep_env ?? []).map(k => String(k).toUpperCase()))
  const built = scrubEnv
    ? buildEnv(ctx.env ?? process.env, { remove: ENV_REMOVE.filter(k => !keep.has(k)), set })
    : buildEnv(ctx.env ?? process.env, { set })
  const env = built.env
  const envKey = name => Object.keys(env).find(k => k.toUpperCase() === name)
  const home = account.config_dir || env[envKey('CODEX_HOME') ?? 'CODEX_HOME'] || path.join(os.homedir(), '.codex')
  const meterCfg = account.meter ?? {}
  const sourceOrder = (meterCfg.sources ?? ['app_server', 'rollout_probe']).filter(s => s === 'app_server' || s === 'rollout_probe')
  const probeModel = meterCfg.probe_model ?? account.cells?.[0]?.model ?? null
  const probeEffort = meterCfg.probe_effort === undefined ? 'low' : meterCfg.probe_effort
  const useUserConfig = account.use_user_config === true
  // One step rule for the whole run, keyed by meter source. See "Meter values" in the header.
  const stepFor = stepRule(meterCfg.step_pp ?? null)
  // Flags for the whole run. The runner copies them into the result.
  const flags = []
  const addFlag = f => {
    if (!flags.includes(f)) flags.push(f)
  }
  if (useUserConfig) addFlag('user_config_used')

  let version = null
  let probeBilling = 'unknown'
  const ownThreads = new Set()
  let lastBalance = null
  let lastResetCredits = null

  // A window whose length the adapter does not know has kind "other". It is reported in
  // three places: as a problem of the login check, in the note of each reading, and as a
  // run flag. `unknown` is the list from windowsFromSnapshot.
  function unknownLengthText(unknown) {
    if (!unknown?.length) return null
    addFlag('meter_window_length_unknown')
    return `window length not known: ${unknown.map(u => `${u.id} (${u.seen})`).join(', ')}`
  }

  const run = (args, opts) => runCommand(cmd, [...pre, ...args], { env, ...opts })

  /**
   * Talk to `codex app-server` over stdio: initialize, initialized, then the given requests.
   * Returns { responses: Map<id, {result?, error?}>, error }.
   */
  async function appServer(requests, timeoutMs = 60_000) {
    const responses = new Map()
    let child = null
    let initialized = false
    let failure = null
    let killer = null
    const send = o => {
      try {
        child.stdin.write(`${JSON.stringify(o)}\n`)
      } catch {
        /* closed */
      }
    }
    const done = () => {
      if (killer) return
      try {
        child.stdin.end()
      } catch {
        /* closed */
      }
      killer = setTimeout(() => killTree(child), 5_000)
    }
    const r = await run(['app-server'], {
      cwd: ctx.scratchDir,
      timeoutMs,
      onSpawn: c => {
        child = c
        send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'subbench', title: 'LLM subscription value benchmark', version: String(ctx.benchVersion ?? '0.0.0') } } })
      },
      onStdoutLine: line => {
        if (!line.startsWith('{')) return
        let o
        try {
          o = JSON.parse(line)
        } catch {
          return
        }
        if (o.id === 0 && !initialized && ('result' in o || 'error' in o)) {
          if (o.error) {
            failure = `initialize failed: ${o.error.message ?? 'unknown error'}`
            return done()
          }
          initialized = true
          send({ method: 'initialized' })
          for (const q of requests) send(q)
          if (!requests.length) done()
          return
        }
        if (o.id != null && o.id !== 0 && requests.some(q => q.id === o.id) && ('result' in o || 'error' in o)) {
          responses.set(o.id, { result: o.result, error: o.error })
          if (responses.size >= requests.length) done()
        }
      },
    })
    if (killer) clearTimeout(killer)
    if (!failure && responses.size < requests.length) failure = describeFailure(r, 'from app-server')
    return { responses, error: failure ? clip(scrub(failure)) : null }
  }

  async function probe() {
    // `problems` stop a run. `remarks` are problems the owner must see that do not stop it.
    // They are returned after the others, because the runner gives the first problem as
    // the reason when it does not start.
    const problems = []
    const remarks = []
    const mention = text => remarks.push(text)
    const info = { env_scrubbed: scrubEnv, env_removed: built.removed.length, codex_home_isolated: Boolean(account.config_dir), user_config: useUserConfig ? 'used' : 'ignored' }
    const v = await run(['--version'], { timeoutMs: 30_000 })
    if (v.spawnError || v.code !== 0) {
      return { ok: false, version: null, billing: 'unknown', problems: [`cannot run the codex command (${describeFailure(v)})`], info }
    }
    version = parseVersion(v.stdout) ?? parseVersion(v.stderr)
    if (!version) problems.push('could not read the codex version')
    else if (compareVersions(version, MIN_VERSION) < 0) problems.push(`codex ${version} is older than ${MIN_VERSION}, the oldest version this adapter was checked against`)
    else if (compareVersions(version, NEWEST_CHECKED_VERSION) > 0) info.note = `codex ${version} is newer than the newest version checked (${NEWEST_CHECKED_VERSION})`
    // `subagents` is the switch of the meter probe request only. Task units keep the default.
    info.flags = { effort: hasFlag(version, '--effort') ? '--effort' : '-c model_reasoning_effort', subagents: hasFlag(version, '--no-subagents') ? '--no-subagents' : '-c agents.enabled' }

    if (account.config_dir && !(existsSync(account.config_dir) && statSync(account.config_dir).isDirectory())) {
      problems.push('config_dir does not exist or is not a folder (the harness needs CODEX_HOME to exist)')
    }
    if (!account.config_dir) info.note = [info.note, 'no config_dir: the default CODEX_HOME is used, shared with other use of this login'].filter(Boolean).join('; ')

    const billingEnv = BILLING_ENV.filter(k => envKey(k))
    let billing = 'unknown'
    if (billingEnv.includes('CODEX_API_KEY')) {
      billing = 'api_key'
      problems.push('CODEX_API_KEY is set for the harness: it would bill an API key or clear the saved login')
    } else if (billingEnv.length) {
      problems.push(`${billingEnv.join(', ')} is set for the harness: it overrides the saved login, billing cannot be shown`)
    }

    const ls = await run(['login', 'status'], { timeoutMs: 30_000 })
    const lsText = `${ls.stdout}\n${ls.stderr}`
    let loginMethod = null
    if (/Logged in using ChatGPT/i.test(lsText)) loginMethod = 'chatgpt'
    else if (/API key/i.test(lsText)) loginMethod = 'api_key'
    else if (/not logged in/i.test(lsText)) loginMethod = 'none'
    info.login_method = loginMethod
    if (loginMethod === 'none' || (!loginMethod && ls.code !== 0)) problems.push('not logged in: run `codex login` once with this CODEX_HOME and sign in with ChatGPT')
    else if (loginMethod === 'api_key') {
      billing = 'api_key'
      problems.push('the saved login is an API key, not a ChatGPT plan login')
    } else if (!loginMethod) problems.push('`codex login status` gave no recognisable answer')

    const as = await appServer([
      { method: 'account/read', id: 1 },
      { method: 'account/rateLimits/read', id: 2, params: {} },
    ])
    let accountType = null
    let meterOk = false
    if (as.error) {
      info.app_server = as.error
    } else {
      const acc = as.responses.get(1)?.result?.account
      accountType = typeof acc?.type === 'string' && SAFE_TOKEN_RE.test(acc.type) ? acc.type : null
      if (typeof acc?.planType === 'string' && SAFE_TOKEN_RE.test(acc.planType)) info.plan_type = acc.planType
      const rl = as.responses.get(2)
      if (rl?.error) {
        info.meter_error = clip(scrub(rl.error.message ?? 'error'))
        if (/chatgpt authentication required/i.test(rl.error.message ?? '')) {
          billing = 'api_key'
          problems.push('the harness says ChatGPT authentication is required to read rate limits (API key login?)')
        }
      } else if (rl?.result) {
        const parsed = windowsFromRateLimitsResult(rl.result, stepFor)
        meterOk = parsed.windows.length > 0
        info.meter_windows = parsed.windows.map(w => w.id)
        if (!info.plan_type && parsed.plan_type) info.plan_type = parsed.plan_type
        // Never in silence: a window with a missing or unknown length gets kind "other".
        if (unknownLengthText(parsed.unknown)) {
          for (const u of parsed.unknown) {
            mention(`the harness reports a plan window with ${u.seen}, which is not a length this adapter knows (${WINDOW_LENGTHS.map(w => w.mins).join(', ')} minutes): it is recorded as "${u.id}" with kind "other", and the budget for that kind applies`)
          }
        }
      }
    }
    info.account_type = accountType
    if (accountType === 'apiKey') {
      billing = 'api_key'
      problems.push('app-server reports an API key account')
    }
    const expected = account.expect_plan_type
    if (expected && info.plan_type && info.plan_type !== expected) problems.push(`plan type is "${info.plan_type}", the configuration expects "${expected}"`)

    if (billing === 'unknown' && !billingEnv.length && loginMethod === 'chatgpt' && accountType === 'chatgpt' && meterOk) billing = 'subscription'
    probeBilling = billing
    if (useUserConfig) mention('use_user_config is true: the configuration of the user applies to every task (results are flagged)')
    if (!scrubEnv) mention('scrub_env is false: API key and override variables are passed through (results are flagged)')
    return { ok: problems.length === 0, version, billing, problems: [...problems, ...remarks], info }
  }

  // `probe` is true for the meter probe request, which alone runs with tools switched off.
  function execArgs({ model, effort, sandbox, cwd, probe = false }) {
    if (typeof model !== 'string' || !SAFE_TOKEN_RE.test(model)) throw new Error(`model name "${String(model).slice(0, 40)}" is not accepted`)
    if (effort != null && !SAFE_TOKEN_RE.test(effort)) throw new Error(`effort "${String(effort).slice(0, 40)}" is not accepted`)
    const args = ['exec', '--json', '--skip-git-repo-check']
    if (!useUserConfig) args.push('--ignore-user-config')
    args.push('-m', model, '-s', sandbox, '-C', cwd)
    if (effort) {
      if (hasFlag(version, '--effort')) args.push('--effort', effort)
      else args.push('-c', `model_reasoning_effort="${effort}"`)
    }
    if (probe) {
      if (hasFlag(version, '--no-subagents')) args.push('--no-subagents')
      else args.push('-c', 'agents.enabled=false')
      for (const c of PROBE_OVERRIDES) args.push('-c', c)
    }
    for (const c of CONFIG_OVERRIDES) args.push('-c', c)
    args.push('-')
    return args
  }

  // One model request. `role` is "task" for a task unit and "probe" for the meter probe.
  async function runModel({ prompt, model, effort, sandbox, cwd, timeoutMs, role }) {
    let args
    try {
      args = execArgs({ model, effort, sandbox, cwd, probe: role === 'probe' })
    } catch (e) {
      return { ok: false, usage_by_model: {}, turns: null, reported_cost_usd: null, billing: 'unknown', overage: null, limited: false, effort_effective: null, cache_ttl: null, error: clip(e.message), duration_ms: 0, rollout: null }
    }
    const r = await run(args, { cwd, input: prompt, timeoutMs })
    const ex = readExecEvents(parseJsonLines(r.stdout))
    if (ex.threadId) ownThreads.add(ex.threadId)
    let ro = null
    const file = await findRollout(home, ex.threadId)
    if (file) {
      try {
        ro = summarizeRollout(await readFile(file, 'utf8'))
      } catch {
        ro = null
      }
    }
    // The model the harness says the work ran on. It reports no split by model, so all
    // tokens of the unit go to this one. See "Model check" in the header.
    const rerouted = rerouteTarget(ex.reroute)
    const usedModel = rerouted ?? ro?.model ?? model
    let usage = null
    if (ex.usage) usage = normalizeUsage(ex.usage)
    else if (ro?.usage) usage = normalizeUsage(ro.usage)
    if (usage && ro && ro.requests) {
      usage.requests = ro.requests
      usage.max_prompt_tokens = ro.maxPrompt
    }
    const usageByModel = usage ? { [usedModel]: usage } : {}

    const allText = `${r.stderr}\n${ex.errors.join('\n')}`
    let billing = 'unknown'
    if (/API key is currently being used/i.test(allText)) billing = 'api_key'
    else if (probeBilling === 'subscription' && ro?.snapshot) billing = 'subscription'

    const balances = [...(lastBalance != null ? [lastBalance] : []), ...(ro?.balances ?? [])]
    let overage = null
    if (balances.length >= 2) overage = balances.some((b, i) => i > 0 && b < balances[i - 1] - 1e-12)
    else if (ro?.snapshot && creditsOf(ro.snapshot)) overage = false
    if (ro?.balances?.length) lastBalance = ro.balances[ro.balances.length - 1]
    const limited = Boolean(ro?.reached) || ex.errors.some(m => /usage limit/i.test(m))

    let error = null
    if (r.spawnError || r.timedOut) error = describeFailure(r)
    else if (r.code !== 0) error = describeFailure(r, ex.errors.length ? `(${scrub(ex.errors[ex.errors.length - 1])})` : '')
    else if (ex.failed) error = clip(`turn failed: ${scrub(ex.errors[ex.errors.length - 1] ?? 'unknown')}`)
    else if (!ex.completed) error = 'no turn.completed event in the output'
    else if (role !== 'probe') {
      // Two rules that every adapter applies to a task unit in the same way.
      const other = substitutedModel(model, usageByModel)
      if (!hasTokens(usageByModel)) error = 'the harness reported no token usage'
      else if (other) error = clip(`the unit ran on ${scrub(other)}, not on ${model}`)
      // The harness said it changed the model and the notice names none that can be read.
      else if (ex.reroute && !rerouted) error = clip(`the harness rerouted the model: ${scrub(ex.reroute)}`)
    }
    return {
      ok: !error,
      usage_by_model: usageByModel,
      turns: ro?.requests ? ro.requests : null,
      reported_cost_usd: null,
      billing,
      overage,
      limited,
      effort_effective: ro?.effort ?? null,
      cache_ttl: null,
      error,
      duration_ms: r.durationMs,
      rollout: ro,
    }
  }

  // Meter sources. Each returns a reading or { error }.
  async function fromAppServer() {
    const as = await appServer([{ method: 'account/rateLimits/read', id: 1, params: {} }])
    if (as.error) return { error: as.error }
    const resp = as.responses.get(1)
    if (resp?.error) {
      const msg = String(resp.error.message ?? 'error')
      return { error: clip(`account/rateLimits/read failed: ${scrub(msg)}`), apiKey: /chatgpt authentication required/i.test(msg) }
    }
    const parsed = windowsFromRateLimitsResult(resp?.result, stepFor)
    if (!parsed.windows.length) return { error: 'account/rateLimits/read returned no window' }
    return { ...parsed, source: SOURCE_APP_SERVER, free: true }
  }

  async function fromRolloutProbe() {
    if (!probeModel) return { error: 'no probe model configured (meter.probe_model)' }
    const cwd = ctx.scratchDir ?? os.tmpdir()
    const p = await runModel({ prompt: PROBE_PROMPT, model: probeModel, effort: probeEffort, sandbox: 'read-only', cwd, timeoutMs: 120_000, role: 'probe' })
    const probeUnit = {
      role: 'meter_probe',
      cell: { model: probeModel, effort: probeEffort ?? null },
      task: 'meter_probe',
      duration_ms: p.duration_ms,
      ok: p.ok,
      usage_by_model: p.usage_by_model,
      turns: p.turns,
      reported_cost_usd: null,
      billing: p.billing,
      overage: p.overage,
      cache_ttl: null,
      error: p.error,
    }
    const snap = p.rollout?.snapshot
    if (!snap) return { error: p.error ?? 'the session file had no rate-limit snapshot for the default limit', probeUnit, limited: p.limited, overage: p.overage }
    const r = windowsFromSnapshot(snap, { limitId: DEFAULT_LIMIT_ID, source: SOURCE_ROLLOUT, stepFor })
    if (!r.windows.length) return { error: 'the rate-limit snapshot had no usable window', probeUnit }
    return { windows: r.windows, fractional: r.fractional, unknown: r.unknown, credits: creditsOf(snap), reached: reachedType(snap), reset_credits: null, usage_allowed: null, source: SOURCE_ROLLOUT, free: false, probeUnit, unitOverage: p.overage }
  }

  async function readMeter() {
    const errors = []
    let probeUnit = null
    let apiKey = false
    for (const name of sourceOrder) {
      const m = name === 'app_server' ? await fromAppServer() : await fromRolloutProbe()
      if (m.probeUnit) probeUnit = m.probeUnit
      if (m.apiKey) apiKey = true
      if (m.error) {
        errors.push(`${name}: ${m.error}`)
        continue
      }
      const notes = []
      if (errors.length) notes.push(`fallback after ${errors.join('; ')}`)
      // The value is kept as given. A fraction is worth a note only where the harness
      // documents whole percent.
      if (m.fractional && DOCUMENTED_STEP[m.source] === 1) notes.push('the harness reported a fractional percent on a source that is documented as whole percent')
      const lengths = unknownLengthText(m.unknown)
      if (lengths) notes.push(lengths)
      // Purchased credits: a falling balance means usage went past the plan allowance.
      let overage = m.unitOverage ?? null
      const bal = m.credits?.balance
      if (bal != null) {
        if (lastBalance != null && bal < lastBalance - 1e-12) overage = true
        else if (overage == null) overage = false
        lastBalance = bal
      }
      if (m.reset_credits != null) {
        if (lastResetCredits != null && m.reset_credits < lastResetCredits) notes.push('a usage reset credit was used on this account during the run')
        lastResetCredits = m.reset_credits
      }
      const limited = Boolean(m.reached) || m.usage_allowed === false
      if (m.reached) notes.push(`limit reached: ${slug(m.reached)}`)
      const out = { ok: true, windows: m.windows, source: m.source, free: m.free, overage, overage_enabled: overageEnabledFrom(m.credits), limited }
      if (probeUnit) out.probeUnit = probeUnit
      if (notes.length) out.note = clip(notes.join('; '), 300)
      return out
    }
    const out = { ok: false, windows: [], source: 'none', free: false, overage: null, overage_enabled: null, error: clip(errors.join('; ') || 'no meter source configured', 280) }
    if (probeUnit) out.probeUnit = probeUnit
    if (apiKey) out.billing = 'api_key'
    return out
  }

  async function runUnit({ prompt, profile, cell, cwd, timeoutMs }) {
    const u = await runModel({
      prompt,
      model: cell.model,
      effort: cell.effort ?? null,
      sandbox: profile === 'edit' ? 'workspace-write' : 'read-only',
      cwd,
      timeoutMs,
      role: 'task',
    })
    const { rollout, ...rest } = u
    return rest
  }

  // Has anything on this machine written to a session file of this login lately? Only file
  // modification times are read, and files of this adapter's own sessions are skipped.
  async function localActivity(withinMinutes) {
    const root = path.join(home, 'sessions')
    const cutoff = Date.now() - withinMinutes * 60_000
    let newest = 0
    let scanned = 0
    const walk = async (dir, depth) => {
      let entries
      try {
        // Newest first: the folders are dates and the file names start with a time, so the
        // cap on files read skips the oldest.
        entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
      } catch {
        return
      }
      for (const ent of entries) {
        if (scanned > 20_000) return
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          if (depth < 4) await walk(full, depth + 1)
        } else if (ent.name.startsWith('rollout-') && /\.jsonl(\.zst)?$/.test(ent.name)) {
          if ([...ownThreads].some(t => ent.name.includes(`-${t}.jsonl`))) continue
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

  // Desktop comparison: read rollout files under CODEX_HOME/sessions that ran in `cwd`
  // and started/wrote at or after `sinceMs`, ignoring this adapter's own CLI threads.
  async function desktopSessions(cwd, sinceMs) {
    const normPath = p => {
      const r = path.resolve(p).replace(/[\\/]+$/, '')
      return process.platform === 'win32' ? r.toLowerCase() : r
    }
    const want = normPath(cwd)
    const root = path.join(home, 'sessions')
    const byModel = {}
    let sessions = 0
    let requests = 0
    let last = null
    let scanned = 0
    const walk = async (dir, depth) => {
      let entries
      try {
        // Newest first: the folders are dates and the file names start with a time, so the
        // cap on files read skips the oldest.
        entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
      } catch {
        return
      }
      for (const ent of entries) {
        if (scanned > 20_000) return
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          if (depth < 4) await walk(full, depth + 1)
          continue
        }
        if (!ent.name.startsWith('rollout-') || !ent.name.endsWith('.jsonl')) continue
        if ([...ownThreads].some(t => ent.name.includes(`-${t}.jsonl`))) continue
        scanned++
        let st
        try {
          st = await stat(full)
        } catch {
          continue
        }
        if (st.mtimeMs < sinceMs || st.size > 200 * 1024 * 1024) continue
        let raw
        try {
          raw = await readFile(full, 'utf8')
        } catch {
          continue
        }
        const ro = summarizeRollout(raw)
        if (!ro.cwd || normPath(ro.cwd) !== want) continue
        // Skip sessions that started well before the bracket window (e.g., resumed chats).
        if (ro.startedAtMs != null && ro.startedAtMs < sinceMs - 5_000) continue
        sessions++
        last = Math.max(last ?? 0, st.mtimeMs)
        // Each model gets the tokens of its own turns: a person can switch models in a
        // desktop session.
        for (const [model, b] of Object.entries(ro.byModel)) {
          const u = normalizeUsage(b.raw)
          if (b.requests) {
            u.requests = b.requests
            u.max_prompt_tokens = b.maxPrompt
            requests += b.requests
          }
          addUsageByModel(byModel, { [model]: u })
        }
      }
    }
    await walk(root, 0)
    if (!sessions) return { found: false, sessions: 0, lastActivityMs: null, usage_by_model: null, requests: 0 }
    return {
      found: true,
      sessions,
      lastActivityMs: last,
      usage_by_model: Object.keys(byModel).length ? byModel : null,
      requests,
    }
  }

  return { id: ID, vendor: VENDOR, surface: 'cli', probe, readMeter, runUnit, localActivity, desktopSessions, envScrubbed: scrubEnv, execArgs, flags }
}
