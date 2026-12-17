// Adapter: Claude Code command line (`claude -p`), on a claude.ai subscription login.
//
// Vendor-specific choices made here (each is repeated in docs/AUDIT.md):
//
//   Meter source      The `rate_limit_event` that `claude -p --output-format stream-json`
//                     prints with a model response (whole percent). A reading therefore
//                     costs one very small request on the vendor's smallest model, and
//                     that request is recorded as own usage. When the login can read it,
//                     a finer report replaces the whole-percent value: first the
//                     documented (experimental) `usage_report` that answers a `/usage`
//                     prompt, then the `get_usage` control request from the vendor's SDK
//                     types. Either one is used only if it agrees with the live event,
//                     because the harness may answer from an older snapshot.
//   Token mapping     input = inputTokens, cache_read = cacheReadInputTokens,
//                     cache_write_5m / cache_write_1h = the two cacheCreationEphemeral
//                     counts, output = outputTokens (the vendor counts thinking tokens
//                     inside output), reasoning = thinkingTokens.
//   Isolation         --safe-mode (no user settings, hooks, plugins, memory files),
//                     --strict-mcp-config (no MCP servers), --disable-slash-commands,
//                     --no-session-persistence, fresh working folder per unit.
//   Rights            Read-only tasks get Read, Glob and Grep. Edit tasks get those plus
//                     Edit, Write and a shell tool that may run only `node --test`.
//   Environment       Variables that would move the run to an API key or another provider,
//                     or override model, effort, thinking or cache settings, are removed.

import os from 'node:os'
import path from 'node:path'
import { readdir, stat } from 'node:fs/promises'
import { runCommand, buildEnv, parseJsonLines } from '../proc.mjs'
import { emptyUsage } from '../../shared/cost.mjs'
import { sessionsInFolder } from './claude-transcripts.mjs'
import { toIso, slug, makeWindow, round, commandParts, describeFailure, clip, scrub } from './common.mjs'

export const ID = 'claude-code'
export const VENDOR = 'anthropic'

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
const READ_TOOLS = 'Read,Glob,Grep'
const EDIT_TOOLS = 'Read,Glob,Grep,Edit,Write,Bash,PowerShell'
const TEST_COMMAND_RULES = ['Bash(node --test)', 'Bash(node --test *)', 'PowerShell(node --test)', 'PowerShell(node --test *)']

// Windows the vendor reports, mapped to neutral ids. Anything not listed is kept under a
// generic id so that a new window type is recorded, not dropped.
const WINDOW_MAP = {
  five_hour: { id: 'session', kind: 'session' },
  seven_day: { id: 'weekly', kind: 'weekly', primary: true },
}

function mapWindowName(name) {
  if (WINDOW_MAP[name]) return WINDOW_MAP[name]
  if (name.startsWith('seven_day_')) {
    const scope = name.slice('seven_day_'.length)
    return { id: `weekly:${slug(scope)}`, kind: 'weekly', scope: slug(scope) }
  }
  return { id: `other:${slug(name)}`, kind: 'other', scope: slug(name) }
}

/** Windows from a `rate_limit_event` (utilization is a 0 to 1 fraction, shown in whole percent). */
export function windowsFromRateLimitInfo(info) {
  const out = []
  const uw = info?.unifiedWindows
  if (uw && typeof uw === 'object') {
    for (const [name, w] of Object.entries(uw)) {
      if (!w || typeof w.utilization !== 'number') continue
      const m = mapWindowName(name)
      out.push(makeWindow({ ...m, used_pp: w.utilization * 100, step_pp: 1, resets_at: toIso(w.resetsAt ?? w.resets_at) }))
    }
  }
  // Scoped rows carry an opaque id from the vendor. The id is replaced by a position
  // number: it is stable inside one run, which is all the analysis needs.
  const scopes = info?.usageScopes
  if (scopes && typeof scopes === 'object') {
    for (const group of Object.keys(scopes).sort()) {
      const rows = scopes[group]
      if (!rows || typeof rows !== 'object') continue
      Object.keys(rows).sort().forEach((key, i) => {
        const w = rows[key]
        if (!w || typeof w.utilization !== 'number') return
        out.push(makeWindow({ id: `scope:${slug(group)}:${i}`, kind: 'other', scope: slug(group), used_pp: w.utilization * 100, step_pp: 1, resets_at: toIso(w.resets_at ?? w.resetsAt) }))
      })
    }
  }
  return out
}

/** Windows from a `get_usage` control response (percent, with an optional one-decimal field). */
export function windowsFromUsageResponse(resp) {
  const rl = resp?.rate_limits
  if (!resp?.rate_limits_available || !rl || typeof rl !== 'object') return []
  const out = []
  const one = (m, w) => {
    if (!w || typeof w !== 'object') return
    const precise = typeof w.utilization_precise === 'number'
    const v = precise ? w.utilization_precise : w.utilization
    if (typeof v !== 'number') return
    out.push(makeWindow({ ...m, used_pp: v, step_pp: precise ? 0.1 : 1, resets_at: toIso(w.resets_at) }))
  }
  for (const [name, w] of Object.entries(rl)) {
    if (name === 'extra_usage' || name === 'model_scoped') continue
    one(mapWindowName(name), w)
  }
  if (Array.isArray(rl.model_scoped)) {
    rl.model_scoped.forEach(w => {
      const s = slug(w?.display_name ?? 'model')
      one({ id: `weekly:model:${s}`, kind: 'weekly', scope: s }, w)
    })
  }
  return out
}

/** Windows from a `usage_report` (the structured copy of the `/usage` screen). */
export function windowsFromUsageReport(report) {
  const rows = report?.rate_limits?.limits
  if (!Array.isArray(rows)) return []
  const out = []
  const seen = new Set()
  for (const row of rows) {
    if (!row || typeof row.percent !== 'number') continue
    let m
    if (row.kind === 'session') m = { id: 'session', kind: 'session' }
    else if (row.kind === 'weekly_all') m = { id: 'weekly', kind: 'weekly', primary: true }
    else {
      const label = row.scope?.model?.display_name ?? row.scope?.surface?.display_name ?? row.kind ?? 'scoped'
      const group = row.group === 'session' ? 'session' : row.group === 'weekly' ? 'weekly' : 'other'
      m = { id: `${group}:${row.scope?.surface ? 'surface' : 'model'}:${slug(label)}`, kind: group, scope: slug(label) }
    }
    if (seen.has(m.id)) continue
    seen.add(m.id)
    // No precision is stated for this field. A whole number is treated as a whole-percent
    // reading, anything else as one decimal.
    out.push(makeWindow({ ...m, used_pp: row.percent, step_pp: Number.isInteger(row.percent) ? 1 : 0.1, resets_at: toIso(row.resets_at) }))
  }
  return out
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
  let authMethod = null

  const run = (args, opts) => runCommand(cmd, [...pre, ...args], { env, ...opts })

  async function probe() {
    const problems = []
    const info = { env_scrubbed: scrubEnv, env_removed: built.removed.length }
    const v = await run(['--version'], { timeoutMs: 30_000 })
    if (v.spawnError || v.code !== 0) {
      return { ok: false, version: null, billing: 'unknown', problems: [`cannot run the claude command (${describeFailure(v)})`], info }
    }
    const version = (v.stdout.match(/\d+\.\d+\.\d+/) || [null])[0]
    const a = await run(['auth', 'status'], { timeoutMs: 30_000 })
    let billing = 'unknown'
    try {
      const j = JSON.parse(a.stdout)
      authMethod = j.authMethod ?? null
      info.auth_method = authMethod
      info.api_provider = j.apiProvider ?? null
      if (j.subscriptionType) info.subscription_type = String(j.subscriptionType)
      if (j.loggedIn === false || authMethod === 'none') problems.push('not logged in: run `claude` once with this account and use /login')
      else if (authMethod === 'claude.ai' || authMethod === 'oauth_token') billing = 'subscription'
      else if (authMethod) {
        billing = authMethod === 'api_key' ? 'api_key' : 'unknown'
        problems.push(`login method is "${authMethod}", not a claude.ai subscription login`)
      }
      if (j.apiProvider && j.apiProvider !== 'firstParty') problems.push(`API provider is "${j.apiProvider}", not the vendor's own service`)
      if (authMethod === 'oauth_token') info.note = 'token login: the one-decimal usage report is not available to setup-token credentials'
    } catch {
      problems.push('`claude auth status` did not return JSON (old version?)')
    }
    if (!scrubEnv) problems.push('scrub_env is false: API key and override variables are passed through (results are flagged)')
    return { ok: problems.filter(p => !p.startsWith('scrub_env')).length === 0, version, billing, problems, info }
  }

  // Finer meter reports. Neither costs tokens. Each returns null when this login cannot
  // read it, and a source that failed once is not tried again in the same run.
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
          const windows = windowsFromUsageReport(report)
          if (windows.length) return windows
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
      const windows = response ? windowsFromUsageResponse(response) : []
      return windows.length ? windows : null
    },
  }
  const fineOrder = (account.meter?.fine_sources ?? ['usage_report', 'usage_request']).filter(k => fineSources[k])
  const fineFailed = new Set()

  async function fineReading() {
    for (const name of fineOrder) {
      if (fineFailed.has(name)) continue
      let windows = null
      try {
        windows = await fineSources[name]()
      } catch {
        windows = null
      }
      if (windows) return { windows, source: name }
      fineFailed.add(name)
    }
    return null
  }

  function inspect(events) {
    const init = events.find(e => e.type === 'system' && e.subtype === 'init')
    const rle = events.filter(e => e.type === 'rate_limit_event').map(e => e.rate_limit_info).filter(Boolean)
    const last = rle[rle.length - 1] ?? null
    let billing = 'unknown'
    if (init) {
      // Subscription billing needs a positive sign: the harness says no API key is in use,
      // and either a plan meter came back or the login is a claude.ai one. A missing field
      // stays "unknown".
      if (init.apiKeySource && init.apiKeySource !== 'none') billing = 'api_key'
      else if (init.apiKeySource === 'none' && (last?.unifiedWindows || authMethod === 'claude.ai' || authMethod === 'oauth_token')) billing = 'subscription'
    }
    const overage = rle.length ? rle.some(i => i.isUsingOverage === true || i.overageInUse === true || i.rateLimitType === 'overage') : null
    const limited = rle.some(i => i.status === 'rejected')
    // Whether paid overage can start on this account, before any of it is in use. Headless
    // mode bills such credits without a question, so the runner refuses to start when this
    // is true. Field names come from the SDK types; a live reading showed "rejected".
    let overageEnabled = null
    if (last) {
      if (last.overageEnabled === true || last.overageStatus === 'allowed' || last.overageStatus === 'allowed_warning') overageEnabled = true
      else if (last.overageEnabled === false || last.overageStatus === 'rejected') overageEnabled = false
    }
    return { init, rateLimit: last, billing, overage, overageEnabled, limited }
  }

  async function runModel({ prompt, model, effort, tools, allowed, cwd, timeoutMs, editing }) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', model]
    if (effort) args.push('--effort', effort)
    args.push(...ISOLATION_FLAGS)
    if (editing) args.push('--permission-mode', 'acceptEdits')
    args.push('--permission-prompts', 'none', '--tools', tools)
    if (allowed?.length) args.push('--allowedTools', ...allowed)
    const r = await run(args, { cwd, input: prompt, timeoutMs })
    const events = parseJsonLines(r.stdout)
    const { byModel, result } = usageFromEvents(events)
    const seen = inspect(events)
    let error = null
    if (r.spawnError || r.timedOut || r.code !== 0) error = describeFailure(r)
    else if (!result) error = 'no result event in the output'
    else if (result.is_error) error = clip(`harness reported an error: ${scrub(String(result.subtype ?? result.result ?? 'unknown'))}`)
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
    const p = await runModel({ prompt: PROBE_PROMPT, model: probeModel, effort: null, tools: '', allowed: null, cwd: ctx.scratchDir, timeoutMs: 120_000, editing: false })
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
    const eventWindows = p.rateLimit ? windowsFromRateLimitInfo(p.rateLimit) : []
    // 2. A finer report, when this login can read one. It is used only where it agrees
    //    with the reading from step 1.
    const fine = await fineReading()
    let windows = eventWindows
    let source = 'rate_limit_event'
    let note = null
    if (fine && eventWindows.length) {
      const merged = []
      let stale = false
      for (const ew of eventWindows) {
        const fw = fine.windows.find(w => w.id === ew.id)
        if (fw && Math.abs(fw.used_pp - ew.used_pp) <= 1.05) merged.push({ ...ew, used_pp: fw.used_pp, step_pp: fw.step_pp, resets_at: ew.resets_at ?? fw.resets_at })
        else {
          if (fw) stale = true
          merged.push(ew)
        }
      }
      if (!stale) for (const fw of fine.windows) if (!merged.some(w => w.id === fw.id)) merged.push(fw)
      windows = stale ? eventWindows : merged
      source = stale ? 'rate_limit_event' : `${fine.source}+rate_limit_event`
      if (stale) note = 'the finer usage report disagreed with the live reading and was not used'
    } else if (fine) {
      windows = fine.windows
      source = fine.source
      note = 'no rate limit event on the probe response'
    }
    if (!windows.length) {
      return { ok: false, windows: [], source, free: false, probeUnit, overage: p.overage, overage_enabled: p.overage_enabled, limited: p.limited, error: p.error ?? 'the harness reported no plan meter (not a subscription login?)' }
    }
    return { ok: true, windows: windows.map(w => ({ ...w, used_pp: round(w.used_pp, 4) })), source, free: false, probeUnit, overage: p.overage, overage_enabled: p.overage_enabled, limited: p.limited, note }
  }

  async function runUnit({ prompt, profile, cell, cwd, timeoutMs }) {
    const editing = profile === 'edit'
    const u = await runModel({
      prompt,
      model: cell.model,
      effort: cell.effort,
      tools: editing ? EDIT_TOOLS : READ_TOOLS,
      allowed: editing ? TEST_COMMAND_RULES : null,
      cwd,
      timeoutMs,
      editing,
    })
    const { rateLimit, denials, ...rest } = u
    return rest
  }

  // Has anything on this machine written to a session transcript of this login lately?
  // Only file modification times are read, never file contents.
  async function localActivity(withinMinutes) {
    const root = path.join(account.config_dir || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')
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

  return { id: ID, vendor: VENDOR, surface: 'cli', probe, readMeter, runUnit, localActivity, desktopSessions, envScrubbed: scrubEnv }
}
