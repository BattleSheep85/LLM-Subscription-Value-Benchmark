// Adapter: OpenAI Codex command line (`codex exec`), on a ChatGPT plan login.
//
// Vendor-specific choices made here (each one belongs in docs/AUDIT.md as well):
//
//   Harness version   `codex --version` is recorded. Versions older than 0.178.0 (the stable
//                     release the research was checked against) are refused. Flags are
//                     chosen by version: `--effort` and `--no-subagents` are used only from
//                     the first version where the research found them (0.180.0-alpha.2 and
//                     0.179.0-alpha.5). Older versions get the same settings through the
//                     config keys `-c model_reasoning_effort=...` and `-c agents.enabled=false`,
//                     which exist in every checked version. A version that is newer than the
//                     newest checked one is used, and probe() says so in `info`.
//   Isolation         CODEX_HOME = the account's config_dir (one folder per account, holding
//                     its own login). Every unit runs `codex exec --json` with
//                     --ignore-user-config (no config.toml, profiles or MCP servers from the
//                     folder), --skip-git-repo-check, -C <fresh work folder>, and these config
//                     keys: approval_policy "never", web_search "disabled",
//                     project_doc_max_bytes 0 (no AGENTS.md), agents.enabled false (no
//                     sub-agents), memories.use_memories false, memories.generate_memories
//                     false, features.memories false, check_for_update_on_startup false,
//                     service_tier "default" (the harness drops this value, so no tier is
//                     requested, which is what `codex exec` does with no setting), and
//                     forced_login_method "chatgpt" (refuses an API-key login).
//                     `--ephemeral` is NOT used: the session file is needed (see below).
//   Rights            Read-only tasks run with `-s read-only`, edit tasks with
//                     `-s workspace-write`. The harness has no per-command allow list, so an
//                     edit task can run any shell command inside the work folder sandbox.
//   Prompt            Sent on stdin (`-` as the prompt argument).
//   Meter source      In this order, configurable with meter.sources:
//                     1. `app_server_rate_limits`: `codex app-server` over stdio, JSON-RPC
//                        `initialize`, the `initialized` notification, then
//                        `account/rateLimits/read`. No model request, so free of plan usage.
//                        The harness types this value as a whole percent (i32, rounded from
//                        its internal value), so step_pp is 1.
//                     2. `rollout_token_count`: one very small `codex exec` request on
//                        meter.probe_model (default: the first cell's model) at
//                        meter.probe_effort (default "low"), then the last `token_count`
//                        record of its session file under CODEX_HOME/sessions that carries
//                        limit_id "codex" and a non-null window. This costs plan usage and is
//                        recorded as a meter_probe unit. Values are rounded to whole percent
//                        with the same rule the app-server uses, so both sources share one
//                        display rule; a fractional raw value is mentioned in the note.
//   Windows           Mapped by the window length the harness reports, never by slot
//                     (primary / secondary): 300 min -> "session", 1440 -> "daily",
//                     10080 -> "weekly", 43200 -> "monthly", within +/-5 % (the harness's own
//                     label rule). Other lengths become "other:<minutes>m". Snapshots of other
//                     limit families (limit id not "codex") get the id "<kind>:<limit id>" and
//                     a scope. The "codex" weekly window is marked primary.
//   Token mapping     Source: `turn.completed.usage` of `codex exec --json`, summed over turns.
//                     The harness takes these from the Responses API usage object:
//                     input_tokens = usage.input_tokens, cached_input_tokens =
//                     input_tokens_details.cached_tokens, cache_write_input_tokens =
//                     input_tokens_details.cache_write_tokens, output_tokens =
//                     usage.output_tokens, reasoning_output_tokens =
//                     output_tokens_details.reasoning_tokens (codex-rs/codex-api/src/sse/
//                     responses.rs; `non_cached_input() = input_tokens - cached_input_tokens`
//                     in codex-rs/protocol/src/protocol.rs). So cached input is INSIDE
//                     input_tokens and reasoning is INSIDE output_tokens. Mapping:
//                       cache_read     = cached_input_tokens
//                       cache_write_5m = cache_write_input_tokens (assumed inside input, as a
//                                        detail of it; the cache lifetime is not reported,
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
//   Environment       CODEX_API_KEY, CODEX_ACCESS_TOKEN and OPENAI_API_KEY are removed (the
//                     first one would bill an API key, or with forced_login_method set, make
//                     the harness delete the saved login). OPENAI_BASE_URL, OPENAI_ORG_ID,
//                     OPENAI_ORGANIZATION, OPENAI_PROJECT and AZURE_OPENAI_API_KEY are removed
//                     as a precaution; the research did not establish that this harness reads
//                     them. CODEX_HOME is set to config_dir when one is configured.
//   Privacy           The app-server answers carry an account id and an e-mail address, and
//                     session files carry account ids. Only numbers, window lengths, limit ids,
//                     model names and the plan type wire value are read from them.
//   Local activity    Modification times of CODEX_HOME/sessions/**/rollout-*.jsonl, ignoring
//                     the files of sessions this adapter started.

import os from 'node:os'
import path from 'node:path'
import { readdir, readFile, stat } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { runCommand, buildEnv, parseJsonLines, killTree } from '../proc.mjs'
import { emptyUsage } from '../../shared/cost.mjs'
import { toIso, slug, makeWindow, commandParts, describeFailure, clip, scrub } from './common.mjs'

export const ID = 'codex'
export const VENDOR = 'openai'

const PROBE_PROMPT = 'Reply with the single word OK.'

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

// Config keys passed on every `codex exec`. Values are TOML.
const CONFIG_OVERRIDES = [
  'approval_policy="never"',
  'web_search="disabled"',
  'project_doc_max_bytes=0',
  'memories.use_memories=false',
  'memories.generate_memories=false',
  'features.memories=false',
  'check_for_update_on_startup=false',
  'service_tier="default"',
  'forced_login_method="chatgpt"',
]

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

function pick(o, ...keys) {
  for (const k of keys) if (o && o[k] !== undefined) return o[k]
  return undefined
}

/**
 * Windows from one rate-limit snapshot. Accepts the app-server shape (camelCase) and the
 * session file shape (snake_case).
 * @returns {{windows: object[], fractional: boolean}}
 */
export function windowsFromSnapshot(snap, { limitId = DEFAULT_LIMIT_ID } = {}) {
  const out = []
  let fractional = false
  if (!snap || typeof snap !== 'object') return { windows: out, fractional }
  const isDefault = limitId === DEFAULT_LIMIT_ID
  const scope = isDefault ? null : slug(limitId)
  for (const slot of ['primary', 'secondary']) {
    const w = snap[slot]
    if (!w || typeof w !== 'object') continue
    const used = pick(w, 'usedPercent', 'used_percent')
    if (typeof used !== 'number' || !Number.isFinite(used)) continue
    const mins = pick(w, 'windowDurationMins', 'window_minutes')
    const base = windowByLength(typeof mins === 'number' ? mins : NaN) ?? { id: `other:${slot}`, kind: 'other' }
    if (!Number.isInteger(used)) fractional = true
    let id = isDefault ? base.id : `${base.id}:${scope}`
    if (out.some(x => x.id === id)) id = `${id}:${slot}`
    out.push(
      makeWindow({
        id,
        kind: base.kind,
        // The app-server rounds half away from zero; the same rule is applied here so that
        // both sources report on one display rule.
        used_pp: Math.sign(used) * Math.round(Math.abs(used)),
        step_pp: 1,
        resets_at: toIso(pick(w, 'resetsAt', 'resets_at')),
        scope,
        primary: isDefault && base.kind === 'weekly' ? true : null,
      }),
    )
  }
  return { windows: out, fractional }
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

function reachedType(snap) {
  const r = pick(snap ?? {}, 'rateLimitReachedType', 'rate_limit_reached_type')
  if (r == null) return null
  return typeof r === 'string' ? r : (r.type ?? 'reached')
}

/**
 * Windows from an app-server `account/rateLimits/read` result. Account ids and the upsell
 * text in the result are never read.
 */
export function windowsFromRateLimitsResult(result) {
  const windows = []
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
    const r = windowsFromSnapshot(snap, { limitId })
    fractional = fractional || r.fractional
    for (const w of r.windows) if (!windows.some(x => x.id === w.id)) windows.push(w)
  }
  const plan = codexSnap?.planType
  const resetCount = result?.rateLimitResetCredits?.availableCount
  return {
    windows,
    fractional,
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
 * What a session (rollout) file says: per-response usage, model, effort, and the last
 * rate-limit snapshot of the default limit family.
 */
export function summarizeRollout(text) {
  const out = {
    model: null,
    effort: null,
    requests: 0,
    maxPrompt: null,
    usage: null,
    snapshot: null,
    otherLimitIds: [],
    balances: [],
    reached: null,
  }
  let prevKey = null
  for (const r of parseJsonLines(text)) {
    const p = r.payload && typeof r.payload === 'object' ? r.payload : r
    if (r.type === 'turn_context') {
      if (typeof p.model === 'string' && SAFE_TOKEN_RE.test(p.model)) out.model = p.model
      const eff = p.effort ?? p.reasoning_effort
      if (typeof eff === 'string' && SAFE_TOKEN_RE.test(eff)) out.effort = eff
      continue
    }
    if (r.type !== 'event_msg' || p.type !== 'token_count') continue
    const info = p.info
    if (info && info.last_token_usage) {
      // The same totals can be written more than once; count a response only when the
      // running total changed.
      const key = JSON.stringify(info.total_token_usage ?? info.last_token_usage)
      if (key !== prevKey) {
        prevKey = key
        out.requests++
        out.usage = addRaw(out.usage ?? {}, info.last_token_usage)
        const prompt = int(info.last_token_usage.input_tokens)
        out.maxPrompt = Math.max(out.maxPrompt ?? 0, prompt)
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

  let version = null
  let probeBilling = 'unknown'
  const ownThreads = new Set()
  let lastBalance = null
  let lastResetCredits = null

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
    const problems = []
    const info = { env_scrubbed: scrubEnv, env_removed: built.removed.length, codex_home_isolated: Boolean(account.config_dir) }
    const v = await run(['--version'], { timeoutMs: 30_000 })
    if (v.spawnError || v.code !== 0) {
      return { ok: false, version: null, billing: 'unknown', problems: [`cannot run the codex command (${describeFailure(v)})`], info }
    }
    version = parseVersion(v.stdout) ?? parseVersion(v.stderr)
    if (!version) problems.push('could not read the codex version')
    else if (compareVersions(version, MIN_VERSION) < 0) problems.push(`codex ${version} is older than ${MIN_VERSION}, the oldest version this adapter was checked against`)
    else if (compareVersions(version, NEWEST_CHECKED_VERSION) > 0) info.note = `codex ${version} is newer than the newest version checked (${NEWEST_CHECKED_VERSION})`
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
        const parsed = windowsFromRateLimitsResult(rl.result)
        meterOk = parsed.windows.length > 0
        if (!info.plan_type && parsed.plan_type) info.plan_type = parsed.plan_type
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
    if (!scrubEnv) problems.push('scrub_env is false: API key and override variables are passed through (results are flagged)')
    return { ok: problems.filter(p => !p.startsWith('scrub_env')).length === 0, version, billing, problems, info }
  }

  function execArgs({ model, effort, sandbox, cwd }) {
    if (typeof model !== 'string' || !SAFE_TOKEN_RE.test(model)) throw new Error(`model name "${String(model).slice(0, 40)}" is not accepted`)
    if (effort != null && !SAFE_TOKEN_RE.test(effort)) throw new Error(`effort "${String(effort).slice(0, 40)}" is not accepted`)
    const args = ['exec', '--json', '--skip-git-repo-check']
    if (!useUserConfig) args.push('--ignore-user-config')
    args.push('-m', model, '-s', sandbox, '-C', cwd)
    if (effort) {
      if (hasFlag(version, '--effort')) args.push('--effort', effort)
      else args.push('-c', `model_reasoning_effort="${effort}"`)
    }
    if (hasFlag(version, '--no-subagents')) args.push('--no-subagents')
    else args.push('-c', 'agents.enabled=false')
    for (const c of CONFIG_OVERRIDES) args.push('-c', c)
    args.push('-')
    return args
  }

  async function runModel({ prompt, model, effort, sandbox, cwd, timeoutMs }) {
    let args
    try {
      args = execArgs({ model, effort, sandbox, cwd })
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
    const usedModel = ro?.model ?? model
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
    else if (ex.reroute) error = clip(`harness rerouted the model: ${scrub(ex.reroute)}`)
    else if (r.code !== 0) error = describeFailure(r, ex.errors.length ? `(${scrub(ex.errors[ex.errors.length - 1])})` : '')
    else if (ex.failed) error = clip(`turn failed: ${scrub(ex.errors[ex.errors.length - 1] ?? 'unknown')}`)
    else if (!ex.completed) error = 'no turn.completed event in the output'
    else if (!usage) error = 'the harness reported no token usage'
    if (!error && ro?.model && ro.model !== model) error = clip(`the session ran on ${ro.model}, not on ${model}`)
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
    const parsed = windowsFromRateLimitsResult(resp?.result)
    if (!parsed.windows.length) return { error: 'account/rateLimits/read returned no window' }
    return { ...parsed, source: 'app_server_rate_limits', free: true }
  }

  async function fromRolloutProbe() {
    if (!probeModel) return { error: 'no probe model configured (meter.probe_model)' }
    const cwd = ctx.scratchDir ?? os.tmpdir()
    const p = await runModel({ prompt: PROBE_PROMPT, model: probeModel, effort: probeEffort, sandbox: 'read-only', cwd, timeoutMs: 120_000 })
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
    const r = windowsFromSnapshot(snap, { limitId: DEFAULT_LIMIT_ID })
    if (!r.windows.length) return { error: 'the rate-limit snapshot had no usable window', probeUnit }
    return { windows: r.windows, fractional: r.fractional, credits: creditsOf(snap), reached: reachedType(snap), reset_credits: null, usage_allowed: null, source: 'rollout_token_count', free: false, probeUnit, unitOverage: p.overage }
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
      if (m.fractional) notes.push('the harness reported a fractional percent; rounded to whole percent')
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
      const out = { ok: true, windows: m.windows, source: m.source, free: m.free, overage, limited }
      if (probeUnit) out.probeUnit = probeUnit
      if (notes.length) out.note = clip(notes.join('; '), 300)
      return out
    }
    const out = { ok: false, windows: [], source: 'none', free: false, overage: null, error: clip(errors.join('; ') || 'no meter source configured', 280) }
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
        entries = await readdir(dir, { withFileTypes: true })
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

  return { id: ID, vendor: VENDOR, surface: 'cli', probe, readMeter, runUnit, localActivity, envScrubbed: scrubEnv, execArgs }
}
