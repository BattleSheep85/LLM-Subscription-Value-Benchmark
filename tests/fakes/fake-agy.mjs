#!/usr/bin/env node
// A stand-in for the Antigravity command line (`agy`), for adapter tests. It sends nothing
// anywhere.
//
// Output shapes follow the research notes: the `agy usage --json` sample from the public
// issue tracker (status, command.data.groups[].buckets[] with id, window,
// remaining_fraction, reset_time), the status line quota map, and the headless JSON
// result from the docs (conversation_id, status, response, duration_seconds, num_turns,
// usage with input/output/thinking/cache_read/total tokens). Behaviour is chosen with
// environment variables:
//   FAKE_AGY_VERSION   version to report (default 1.5.30)
//   FAKE_AGY_SCENARIO  comma-separated switches, see `has(...)` below
//   FAKE_AGY_STATE     folder for a state file (units run, meter reads)
//   FAKE_AGY_LOG       file that receives one JSON line per call
//   FAKE_AGY_5H        comma-separated remaining fractions for gemini-5h, one per read, cycled

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
const version = process.env.FAKE_AGY_VERSION || '1.5.30'
const scenario = new Set((process.env.FAKE_AGY_SCENARIO || '').split(',').filter(Boolean))
const has = s => scenario.has(s)
const stateDir = process.env.FAKE_AGY_STATE || null
const stateFile = stateDir ? path.join(stateDir, 'fake-agy-state.json') : null

function loadState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch {
    return { units: 0, reads: 0 }
  }
}
function saveState(s) {
  if (!stateFile) return
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(stateFile, JSON.stringify(s))
}

function log(extra = {}) {
  if (!process.env.FAKE_AGY_LOG) return
  const env = {}
  for (const k of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_APPLICATION_CREDENTIALS', 'AGY_LLM_GATEWAY_MODELS']) {
    if (process.env[k] != null) env[k] = process.env[k]
  }
  appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ argv, env, cwd: process.cwd(), ...extra })}\n`)
}

const out = s => process.stdout.write(s)
const RESET_5H = '2026-12-17T15:00:00Z'
const RESET_WEEK = '2026-12-21T09:00:00Z'

function readStdin() {
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function usageJson(state, readIndex) {
  let five = 0.9 - state.units * 0.03
  if (process.env.FAKE_AGY_5H) {
    const seq = process.env.FAKE_AGY_5H.split(',').map(Number)
    five = seq[readIndex % seq.length]
  } else if (has('bounce')) {
    // A one-point bounce on every third read: the median of three reads does not move.
    five += [0, -0.01, 0][readIndex % 3]
  }
  const week = 0.98 - state.units * 0.004
  const gemini = [
    { id: 'gemini-5h', window: '5h', remaining_fraction: Number(five.toFixed(6)), reset_time: RESET_5H },
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: Number(week.toFixed(6)), reset_time: RESET_WEEK },
  ]
  const third = [
    { id: '3p-5h', window: '5h', remaining_fraction: has('3p_limited') ? 0 : 1, reset_time: has('epoch_reset') ? '1970-01-01T00:00:00Z' : RESET_5H },
    { id: '3p-weekly', window: 'weekly', remaining_fraction: has('3p_limited') ? 0 : 0.75, reset_time: RESET_WEEK },
  ]
  if (has('unknown_bucket')) {
    gemini.push({ id: 'gemini-argon-wtu-weekly', remaining_fraction: 0.5, reset_time: RESET_WEEK })
    gemini.push({ id: 'mystery-pool', remaining_fraction: 0.25 })
  }
  if (has('count_bucket')) gemini.push({ id: 'image-daily-count', remaining_amount: '40', reset_time: RESET_5H })
  if (has('reset_rolls')) gemini[0].reset_time = new Date(Date.parse(RESET_5H) + readIndex * 3_600_000).toISOString()
  if (has('flat_quota')) {
    const quota = {}
    for (const b of [...gemini, ...third]) {
      const { id, window, ...rest } = b
      quota[id] = { ...rest, reset_in_seconds: 560580 }
    }
    return { quota }
  }
  const data = { groups: [{ name: 'Gemini Models', buckets: gemini }, { name: 'Claude and GPT models', buckets: third }] }
  if (has('credits_balance')) data.ai_credits = 500 - state.units * 25
  return { status: 'SUCCESS', command: { name: 'usage', data } }
}

function configJson(settingsOverride = null) {
  const settings = { agentMode: '', colorScheme: 'dark', account: { email: 'person@example.com' }, workspace: '/home/someone/project' }
  if (!has('credits_missing')) settings.UseG1Credits = has('credits_on') || has('credits_on_overridable')
  // In real agy 1.6.0, --settings overrides useG1Credits unless locked by host/policy.
  if (settingsOverride && typeof settingsOverride === 'object' && 'useG1Credits' in settingsOverride && has('credits_on_overridable')) {
    settings.UseG1Credits = settingsOverride.useG1Credits
  }
  if (has('credits_rows')) {
    delete settings.UseG1Credits
    return { status: 'SUCCESS', command: { name: 'config', data: { rows: [{ name: 'Use AI Credits', value: 'off' }, { name: 'Theme', value: 'dark' }] } } }
  }
  if (has('provider_gemini')) settings.modelProvider = 'gemini'
  return { status: 'SUCCESS', command: { name: 'config', data: { settings } } }
}

function resultUsage() {
  // Docs example: total = input + output (thinking inside output, cache reads inside input).
  if (has('tokens_outside')) return { input_tokens: 10415, output_tokens: 41, thinking_tokens: 616, cache_read_tokens: 8113, total_tokens: 11072 }
  // The same work with a total that holds the cache reads.
  if (has('tokens_cache_outside')) return { input_tokens: 10415, output_tokens: 657, thinking_tokens: 616, cache_read_tokens: 8113, total_tokens: 19185 }
  if (has('tokens_mismatch')) return { input_tokens: 10415, output_tokens: 657, thinking_tokens: 616, cache_read_tokens: 8113, total_tokens: 99999 }
  if (has('tokens_ambiguous')) return { input_tokens: 1000, output_tokens: 300, thinking_tokens: 200, cache_read_tokens: 200, total_tokens: 1500 }
  if (has('tokens_no_total')) return { input_tokens: 10415, output_tokens: 657, thinking_tokens: 616, cache_read_tokens: 8113 }
  if (has('zero_usage')) return { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }
  return { input_tokens: 10415, output_tokens: 657, thinking_tokens: 616, cache_read_tokens: 8113, total_tokens: 11072 }
}

async function main() {
  if (argv[0] === '--version') {
    log()
    out(`${version}\n`)
    return 0
  }
  if (argv[0] === 'login' && argv[1] === '--status') {
    log()
    if (has('logged_out')) {
      process.stderr.write('Not signed in.\n')
      return 1
    }
    out('Signed in.\n')
    return 0
  }
  if (argv[0] === 'usage') {
    const state = loadState()
    const readIndex = state.reads
    state.reads++
    saveState(state)
    log()
    if (has('api_key_usage')) {
      process.stderr.write('Usage is not available with a Gemini API key. See AI Studio for key usage.\n')
      return 2
    }
    if (has('usage_bad')) {
      out('quota info unavailable\n')
      return 1
    }
    if (has('usage_flaky') && readIndex % 2 === 1) {
      process.stderr.write('temporary failure\n')
      return 1
    }
    if (has('usage_status_error')) {
      out(`${JSON.stringify({ status: 'ERROR', error: 'location not eligible' })}\n`)
      return 0
    }
    out(`${JSON.stringify(usageJson(state, readIndex), null, 2)}\n`)
    if (has('usage_linger')) await new Promise(r => setTimeout(r, 10_000))
    return 0
  }
  const readSettingsArg = () => {
    const si = argv.indexOf('--settings')
    if (si < 0) return null
    try {
      return JSON.parse(readFileSync(argv[si + 1], 'utf8'))
    } catch {
      return 'unreadable'
    }
  }
  if (argv[0] === 'plugin' && argv[1] === 'list' && argv[2] === '--json') {
    log()
    const list = has('plugins')
      ? [
          { name: 'example-plugin', enabled: true, version: '1.0.0', rules: ['AGENTS.md'], hooks: ['h1'], path: '/home/someone/.gemini/config/plugins/example-plugin' },
          { name: 'disabled-plugin', enabled: false, version: '1.0.0' },
        ]
      : []
    out(`${JSON.stringify(list)}\n`)
    return 0
  }
  const pIndex = argv.indexOf('-p')
  if (pIndex >= 0 && argv[pIndex + 1] === '/config') {
    const settings = readSettingsArg()
    log({ settings })
    out(`${JSON.stringify(configJson(settings))}\n`)
    return 0
  }
  if (pIndex >= 0 && argv[pIndex + 1] === '/permissions') {
    const settings = readSettingsArg()
    log({ settings })
    const allow = has('allow_rules') ? ['command(git status)', 'write_file(src/**)'] : []
    out(`${JSON.stringify({ status: 'SUCCESS', command: { name: 'permissions', data: { permissions: [{ scope: 'project' }, { scope: 'shared', allow }, { scope: 'global' }] } } })}\n`)
    return 0
  }
  if (argv[argv.length - 1] === '--print') {
    log()
    process.stderr.write('flag needs an argument: -print\n')
    return 2
  }
  if (argv[argv.length - 2] === '--print' && argv[argv.length - 1] === '-') {
    const stdin = readStdin()
    const settings = readSettingsArg()
    log({ stdin, settings })
    // The documented values of --mode (docs/cli/reference, read 2026-12-17). The fake
    // refuses any other value, as the real program may.
    const mi = argv.indexOf('--mode')
    if (mi >= 0 && !['accept-edits', 'auto', 'plan'].includes(argv[mi + 1])) {
      process.stderr.write(`AGY_ERROR: {"status":"INVALID_ARGUMENT","message":"unknown mode ${argv[mi + 1]}"}\n`)
      return 2
    }
    // A --settings file is checked against the settings schema. The fake knows the keys
    // the adapter may write.
    if (settings && typeof settings === 'object') {
      const unknown = Object.keys(settings).filter(k => !['agentMode', 'permissions', 'useG1Credits', 'toolPermission'].includes(k))
      if (unknown.length) {
        process.stderr.write(`AGY_ERROR: {"status":"INVALID_ARGUMENT","message":"unknown settings key ${unknown[0]}"}\n`)
        return 2
      }
      if ('toolPermission' in settings && !['request-review', 'proceed-in-sandbox', 'always-proceed', 'strict'].includes(settings.toolPermission)) {
        process.stderr.write(`AGY_ERROR: {"status":"INVALID_ARGUMENT","message":"unknown toolPermission ${settings.toolPermission}"}\n`)
        return 2
      }
    }
    const state = loadState()
    state.units++
    saveState(state)
    if (has('exit3')) {
      process.stderr.write('AGY_ERROR: {"status":"UNAVAILABLE","code":503,"retryable":true,"message":"model overloaded for person@example.com"}\n')
      out(`${JSON.stringify({ conversation_id: 'conv-x', status: 'ERROR', response: 'partial', usage: resultUsage() })}\n`)
      return 3
    }
    if (has('limit')) {
      process.stderr.write('AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429,"message":"5-hour usage limit reached"}\n')
      return 3
    }
    if (has('crash')) {
      process.stderr.write('panic: something broke in C:\\Users\\someone\\agy\n')
      return 1
    }
    const result = {
      conversation_id: `conv-${state.units}`,
      status: 'SUCCESS',
      response: 'Done.',
      duration_seconds: 12.5,
      num_turns: 4,
      usage: resultUsage(),
    }
    if (has('status_error')) {
      result.status = 'ERROR'
      result.error = 'model request failed'
    }
    if (has('finished_timeout')) result.finished_reason = 'print_timeout'
    if (has('no_usage')) delete result.usage
    // A `model` field in the result is not verified to exist. These switches add one: the
    // requested model under a dated name, another model, the requested model with the
    // effort in the name, and a display name that is not a plain id.
    const asked = argv[argv.indexOf('--model') + 1]
    if (has('reported_model')) result.model = `${asked}-20261201`
    if (has('other_model')) result.model = 'gemini-4-neon'
    if (has('model_with_effort')) result.model = `${asked}-high`
    if (has('model_display_name')) result.model = 'Gemini 4 Carbon (High)'
    out(`${JSON.stringify(result)}\n`)
    return 0
  }
  log()
  process.stderr.write(`fake agy: unsupported arguments ${JSON.stringify(argv)}\n`)
  return 2
}

process.exitCode = await main()
