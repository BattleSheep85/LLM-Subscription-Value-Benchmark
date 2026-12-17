#!/usr/bin/env node
// A stand-in for the `codex` command line, for adapter tests. It sends nothing anywhere.
//
// Output shapes follow the research notes on codex 0.178.0 (exec JSONL events, session
// file records, app-server JSON-RPC answers). Behaviour is chosen with environment
// variables:
//   FAKE_CODEX_VERSION   version to report (default 0.178.0)
//   FAKE_CODEX_SCENARIO  comma-separated switches, see `has(...)` below
//   FAKE_CODEX_LOG       file that receives one JSON line per call (argv, stdin, key env)
// By default the account has no purchased credits (has_credits false, balance 0). The
// switches `credits`, `credits_drop`, `credits_unlimited`, `credits_no_balance` and
// `no_credits_object` change that.
// State that must survive between calls (units run, meter reads) is kept in
// $CODEX_HOME/fake-state.json.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import readline from 'node:readline'

const argv = process.argv.slice(2)
const version = process.env.FAKE_CODEX_VERSION || '0.178.0'
const scenario = new Set((process.env.FAKE_CODEX_SCENARIO || '').split(',').filter(Boolean))
const has = s => scenario.has(s)
const home = process.env.CODEX_HOME || null
const stateFile = home ? path.join(home, 'fake-state.json') : null

function loadState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch {
    return { units: 0, reads: 0 }
  }
}
function saveState(s) {
  if (stateFile) writeFileSync(stateFile, JSON.stringify(s))
}

function log(extra = {}) {
  if (!process.env.FAKE_CODEX_LOG) return
  const env = {}
  for (const k of ['CODEX_HOME', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']) if (process.env[k] != null) env[k] = process.env[k]
  appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify({ argv, env, ...extra })}\n`)
}

function cmpVersion(a, b) {
  const sp = v => {
    const i = v.indexOf('-')
    return { core: (i < 0 ? v : v.slice(0, i)).split('.').map(Number), pre: i < 0 ? null : v.slice(i + 1) }
  }
  const x = sp(a)
  const y = sp(b)
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1
  if (x.pre === y.pre) return 0
  if (x.pre == null) return 1
  if (y.pre == null) return -1
  return x.pre.localeCompare(y.pre, 'en', { numeric: true })
}

const nowSec = 1_800_000_000

function meterValues(state) {
  const credits = has('credits') || has('credits_drop')
  return { session: 5 + state.units * 3, weekly: 10 + state.units, balance: has('credits_drop') ? 100 - state.units * 5 : credits ? 100 : 0 }
}

// The credits object of a rate-limit snapshot, or null. `hasKey` is "hasCredits" in an
// app-server answer and "has_credits" in a session file.
function creditsObject(balance, hasKey) {
  if (has('no_credits_object')) return null
  if (has('credits_unlimited')) return { [hasKey]: true, unlimited: true, balance: null }
  if (has('credits_no_balance')) return { [hasKey]: true, unlimited: false, balance: null }
  return { [hasKey]: has('credits') || has('credits_drop'), unlimited: false, balance: String(balance) }
}

// Length of the short window in minutes: 300, or a length the adapter does not know, or none.
function shortWindowMins() {
  if (has('no_length')) return null
  return has('odd_length') ? 720 : 300
}

function snapshotV2(state) {
  const m = meterValues(state)
  const w5 = { usedPercent: has('as_fraction') ? 12.5 : m.session, windowDurationMins: shortWindowMins(), resetsAt: nowSec + 3600 }
  const ww = { usedPercent: m.weekly, windowDurationMins: 10080, resetsAt: nowSec + 86400 }
  let primary = w5
  let secondary = ww
  if (has('pro')) {
    primary = ww
    secondary = null
  } else if (has('swapped')) {
    primary = ww
    secondary = w5
  }
  return {
    limitId: 'codex',
    limitName: null,
    normalModelSlug: null,
    primary,
    secondary,
    credits: creditsObject(m.balance, 'hasCredits'),
    individualLimit: null,
    spendControlReached: null,
    planType: has('pro') ? 'pro' : 'plus',
    rateLimitReachedType: has('reached') ? 'rate_limit_reached' : null,
  }
}

// ----- subcommands

if (argv[0] === '--version') {
  log()
  process.stdout.write(`codex-cli ${version}\n`)
  process.exit(0)
}

if (argv[0] === 'login' && argv[1] === 'status') {
  log()
  if (has('loggedout')) {
    process.stderr.write('Not logged in\n')
    process.exit(1)
  }
  if (has('login_apikey')) process.stderr.write('API key configured - sk-proj-***abcd\n')
  else process.stderr.write('Logged in using ChatGPT\n')
  process.exit(0)
}

if (argv[0] === 'app-server') {
  log()
  if (has('appserver_down')) {
    process.stderr.write('app-server failed to start\n')
    process.exit(1)
  }
  const state = loadState()
  let initialized = false
  let initializeSeen = false
  const send = o => process.stdout.write(`${JSON.stringify(o)}\n`)
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', line => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      initializeSeen = true
      if (!msg.params?.clientInfo?.name) return send({ id: msg.id, error: { code: -32600, message: 'missing clientInfo' } })
      return send({ id: msg.id, result: { userAgent: 'codex_cli_rs/fake' } })
    }
    if (msg.method === 'initialized') {
      initialized = initializeSeen
      return
    }
    if (!initialized) return send({ id: msg.id, error: { code: -32600, message: 'Not initialized' } })
    if (msg.method === 'account/read') {
      if (has('account_apikey')) return send({ id: msg.id, result: { account: { type: 'apiKey' }, requiresOpenaiAuth: true } })
      return send({ id: msg.id, result: { account: { type: 'chatgpt', email: 'person@example.com', planType: has('pro') ? 'pro' : 'plus', workspaceName: null }, userId: 'user-123', requiresOpenaiAuth: true } })
    }
    if (msg.method === 'account/rateLimits/read') {
      // Notification noise before the answer, as a real server may send.
      send({ method: 'account/rateLimits/updated', params: { rateLimits: snapshotV2(state) } })
      if (has('ratelimits_apikey')) return send({ id: msg.id, error: { code: -32600, message: 'chatgpt authentication required to read rate limits' } })
      state.reads++
      saveState(state)
      const byId = { codex: snapshotV2(state) }
      if (has('otherfamily')) byId.codex_bengalfox = { limitId: 'codex_bengalfox', limitName: 'gpt-5.2-codex-sonic', primary: { usedPercent: 88, windowDurationMins: 300, resetsAt: nowSec + 600 }, secondary: null, credits: null, planType: null }
      return send({
        id: msg.id,
        result: {
          ordinaryUsageAllowed: true,
          accountId: 'account-123',
          rateLimitUpsell: { title: 'Usage limit reached', description: 'Contact person@example.com' },
          rateLimits: snapshotV2(state),
          rateLimitsByLimitId: byId,
          rateLimitResetCredits: { availableCount: has('reset_used') ? Math.max(0, 3 - state.reads + 1) : 3, credits: [] },
        },
      })
    }
    return send({ id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } })
  })
  rl.on('close', () => {
    process.exitCode = 0
  })
} else if (argv[0] === 'exec') {
  runExec()
} else {
  log()
  process.stderr.write(`error: unrecognized subcommand '${argv[0]}'\n`)
  process.exit(2)
}

function runExec() {
  const known = new Set(['--json', '--skip-git-repo-check', '--ignore-user-config', '--ephemeral'])
  const withValue = new Set(['-m', '--model', '-s', '--sandbox', '-C', '--cd', '-c', '--config', '-o'])
  if (cmpVersion(version, '0.180.0-alpha.2') >= 0) withValue.add('--effort')
  if (cmpVersion(version, '0.179.0-alpha.5') >= 0) known.add('--no-subagents')
  const opts = { c: [] }
  let promptArg = null
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]
    if (known.has(a)) opts[a] = true
    else if (withValue.has(a)) {
      const v = argv[++i]
      if (a === '-c' || a === '--config') opts.c.push(v)
      else opts[a] = v
    } else if (a === '-' || !a.startsWith('-')) promptArg = a
    else {
      log({ rejected: a })
      process.stderr.write(`error: unexpected argument '${a}' found\n`)
      process.exit(2)
    }
  }
  let stdin = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', d => (stdin += d))
  process.stdin.on('end', () => finishExec(opts, promptArg, stdin))
}

function finishExec(opts, promptArg, stdin) {
  log({ stdin })
  if (process.env.CODEX_API_KEY) {
    process.stderr.write('ChatGPT login is required, but an API key is currently being used. Logging out.\n')
    process.exitCode = 1
    return
  }
  const out = o => process.stdout.write(`${JSON.stringify(o)}\n`)
  const model = opts['-m'] || 'gpt-default'
  const effortCfg = opts.c.find(c => c.startsWith('model_reasoning_effort='))
  const effort = opts['--effort'] || (effortCfg ? effortCfg.split('=')[1].replace(/"/g, '') : null)
  const state = loadState()
  const tid = randomUUID()
  const m = meterValues(state)

  // Session file.
  const dir = path.join(home, 'sessions', '2026', '12', '17')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `rollout-2026-12-17T10-00-00-${tid}.jsonl`)
  const lines = []
  const ts = '2026-12-17T10:00:00.000Z'
  const rec = (type, payload) => lines.push(JSON.stringify({ timestamp: ts, type, payload }))
  rec('session_meta', { id: tid, cwd: opts['-C'], originator: 'codex_exec', cli_version: version, creator_user_id: 'user-123', creator_account_id: 'acct-secret-123', source: 'exec' })
  rec('turn_context', { model: has('ran_other_model') ? 'gpt-other' : model, effort, approval_policy: 'never' })
  // `fraction` gives a fractional value on every request, `fraction_once` on the first only.
  const used = has('fraction') || (has('fraction_once') && state.units === 0) ? 12.5 : m.session
  // Rate limits written by hand so that whole numbers keep their ".0", as the harness prints f64.
  const rl = (lid, primaryNull = false, balance = m.balance) =>
    `{"limit_id":${lid == null ? 'null' : `"${lid}"`},"limit_name":null,"primary":${primaryNull ? 'null' : `{"used_percent":${Number.isInteger(used) ? `${used}.0` : used},"window_minutes":${shortWindowMins()},"resets_at":${nowSec + 3600}}`},"secondary":${primaryNull ? 'null' : `{"used_percent":${m.weekly}.0,"window_minutes":10080,"resets_at":${nowSec + 86400}}`},"credits":${JSON.stringify(creditsObject(balance, 'has_credits'))},"individual_limit":null,"spend_control_reached":null,"plan_type":"plus","rate_limit_reached_type":${has('reached') ? '"rate_limit_reached"' : 'null'}}`
  const usage = (i, c, w, o, r, tot) => ({ input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: w, output_tokens: o, reasoning_output_tokens: r, total_tokens: tot })
  const r1 = usage(10000, 8000, 500, 300, 200, 10300)
  const r2 = usage(12000, 11000, 0, 500, 100, 12500)
  const t1 = r1
  const t2 = usage(22000, 19000, 500, 800, 300, 22800)
  const tc = (info, rlText) => lines.push(`{"timestamp":"${ts}","type":"event_msg","payload":{"type":"token_count","info":${info ? JSON.stringify(info) : 'null'},"rate_limits":${rlText}}}`)
  tc(null, rl('codex'))
  if (has('no_usage')) {
    // A session with rate limits and no token counts at all.
    tc(null, rl('codex'))
  } else {
    tc({ total_token_usage: t1, last_token_usage: r1, model_context_window: 272000 }, rl('codex'))
    tc({ total_token_usage: t1, last_token_usage: r1, model_context_window: 272000 }, rl('codex')) // repeat of the same totals
    tc({ total_token_usage: t2, last_token_usage: r2, model_context_window: 272000 }, rl('codex', false, has('credits_drop') ? m.balance - 1 : m.balance))
  }
  if (has('otherfamily')) tc(null, rl('codex_bengalfox'))
  if (has('nullwindow')) tc(null, rl('codex', true))
  writeFileSync(file, `${lines.join('\n')}\n`)

  state.units++
  saveState(state)

  out({ type: 'thread.started', thread_id: tid })
  out({ type: 'turn.started' })
  if (has('reroute')) out({ type: 'item.completed', item: { id: 'item_0', type: 'error', message: `model rerouted: ${model} -> gpt-other (capacity)` } })
  // The same model under a dated name is not another model.
  if (has('reroute_stamped')) out({ type: 'item.completed', item: { id: 'item_0', type: 'error', message: `model rerouted: ${model} -> ${model}-20261201 (snapshot)` } })
  // A notice that names no model.
  if (has('reroute_unreadable')) out({ type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'model rerouted (capacity)' } })
  out({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'OK' } })
  if (has('fail')) {
    out({ type: 'turn.failed', error: { message: "You've hit your usage limit. Contact person@example.com" } })
    process.exitCode = 1
    return
  }
  if (has('no_usage')) return out({ type: 'turn.completed' })
  if (has('zero_usage')) return out({ type: 'turn.completed', usage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 } })
  out({ type: 'turn.completed', usage: { input_tokens: 22000, cached_input_tokens: 19000, cache_write_input_tokens: 500, output_tokens: 800, reasoning_output_tokens: 300 } })
}

