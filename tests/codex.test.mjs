import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import {
  createAdapter,
  parseVersion,
  compareVersions,
  hasFlag,
  windowsFromSnapshot,
  windowsFromRateLimitsResult,
  normalizeUsage,
  summarizeRollout,
  readExecEvents,
} from '../bench/adapters/codex.mjs'
import { runAccount, unitEvent } from '../bench/runner.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { validateResult, SCHEMA_VERSION, PROTOCOL_VERSION } from '../shared/schema.mjs'
import { fakeClock } from './fakes/sim-adapter.mjs'

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fakes', 'fake-codex.mjs')

async function setup({ scenario = '', version = '0.178.0', extraEnv = {}, account = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-test-'))
  const home = path.join(root, 'codex-home')
  const scratch = path.join(root, 'scratch')
  const work = path.join(root, 'work')
  await mkdir(home, { recursive: true })
  await mkdir(scratch, { recursive: true })
  await mkdir(work, { recursive: true })
  const logFile = path.join(root, 'calls.jsonl')
  const env = { ...process.env, FAKE_CODEX_SCENARIO: scenario, FAKE_CODEX_VERSION: version, FAKE_CODEX_LOG: logFile, ...extraEnv }
  const acct = { id: 'codex-a', adapter: 'codex', plan: 'openai/test', command: ['node', FAKE], config_dir: home, cells: [{ model: 'gpt-test', effort: 'high' }], ...account }
  const adapter = createAdapter(acct, { env, scratchDir: scratch, benchVersion: '0.0.0+test' })
  const calls = async () => {
    try {
      return (await readFile(logFile, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l))
    } catch {
      return []
    }
  }
  const cleanup = () => rm(root, { recursive: true, force: true })
  return { adapter, home, scratch, work, calls, cleanup, root }
}

/** Wrap adapter outputs in a minimal result file and validate it. */
function validateEvents(parts) {
  let seq = 0
  const at = '2026-12-17T10:00:00Z'
  const events = []
  for (const p of parts) {
    if (p.kind === 'meter') {
      const e = { seq: seq++, type: 'meter', at, windows: p.m.windows, source: p.m.source }
      if (p.m.free) e.free = true
      if (p.m.note) e.note = p.m.note
      events.push(e)
      if (p.m.probeUnit) {
        const u = p.m.probeUnit
        events.push({ seq: seq++, ...unitEvent(at, 'meter_probe', u.cell, u.task, u, null) })
      }
    } else {
      events.push({ seq: seq++, ...unitEvent(at, 'suite', p.cell, 'explain', p.r, null) })
    }
  }
  const result = {
    schema_version: SCHEMA_VERSION,
    protocol_version: PROTOCOL_VERSION,
    run_id: 'test-run-codex',
    kind: 'manual',
    status: 'partial',
    submitter: 'tester',
    account: { id: 'codex-a', plan: 'openai/test', vendor: 'openai' },
    harness: { adapter: 'codex', surface: 'cli', version: '0.178.0', os: process.platform, bench_version: '0.0.0' },
    started_at: at,
    finished_at: at,
    events,
    flags: [],
  }
  return validateResult(result)
}

const CELL = { model: 'gpt-test', effort: 'high' }

// ---------------------------------------------------------------------------------------
// Pure helpers

test('version parsing and comparison', () => {
  assert.equal(parseVersion('codex-cli 0.178.0\n'), '0.178.0')
  assert.equal(parseVersion('codex-cli 0.180.0-alpha.2'), '0.180.0-alpha.2')
  assert.equal(parseVersion('no version here'), null)
  assert.equal(compareVersions('0.180.0-alpha.2', '0.180.0'), -1)
  assert.equal(compareVersions('0.180.0-alpha.10', '0.180.0-alpha.2'), 1)
  assert.equal(compareVersions('0.179.0-alpha.5', '0.178.0'), 1)
  assert.equal(compareVersions('0.178.0', '0.178.0'), 0)
  assert.equal(hasFlag('0.178.0', '--effort'), false)
  assert.equal(hasFlag('0.178.0', '--no-subagents'), false)
  assert.equal(hasFlag('0.179.0-alpha.5', '--no-subagents'), true)
  assert.equal(hasFlag('0.179.0-alpha.5', '--effort'), false)
  assert.equal(hasFlag('0.180.0', '--effort'), true)
  assert.equal(hasFlag(null, '--effort'), false)
})

test('windows are named by their length, not by their slot', () => {
  const five = { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800003600 }
  const week = { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1800086400 }
  const a = windowsFromSnapshot({ primary: five, secondary: week })
  const b = windowsFromSnapshot({ primary: week, secondary: five })
  const byId = ws => Object.fromEntries(ws.windows.map(w => [w.id, w]))
  assert.equal(byId(a).session.used_pp, 12)
  assert.equal(byId(b).session.used_pp, 12)
  assert.equal(byId(a).weekly.used_pp, 40)
  assert.equal(byId(b).weekly.primary, true)
  assert.equal(byId(a).session.kind, 'session')
  assert.equal(byId(a).weekly.resets_at, new Date(1800086400 * 1000).toISOString().replace('.000Z', 'Z'))
  // A weekly-only plan reports the week in the first slot.
  const pro = windowsFromSnapshot({ primary: week, secondary: null })
  assert.deepEqual(pro.windows.map(w => w.id), ['weekly'])
  // Lengths within 5 % match; others are kept under a generic id.
  assert.equal(windowsFromSnapshot({ primary: { usedPercent: 1, windowDurationMins: 290 } }).windows[0].id, 'session')
  assert.equal(windowsFromSnapshot({ primary: { usedPercent: 1, windowDurationMins: 60 } }).windows[0].id, 'other:60m')
  assert.equal(windowsFromSnapshot({ primary: { usedPercent: 1, windowDurationMins: 1440 } }).windows[0].kind, 'daily')
  assert.equal(windowsFromSnapshot({ primary: { usedPercent: 1 } }).windows[0].id, 'other:primary')
})

test('whole numbers written as 42.0 are not taken as finer resolution; fractions are rounded', () => {
  const s = summarizeRollout('{"type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"limit_id":"codex","primary":{"used_percent":42.0,"window_minutes":300,"resets_at":1800000000},"secondary":null}}}\n')
  const r = windowsFromSnapshot(s.snapshot)
  assert.equal(r.fractional, false)
  assert.equal(r.windows[0].used_pp, 42)
  assert.equal(r.windows[0].step_pp, 1)
  const f = windowsFromSnapshot({ primary: { used_percent: 12.5, window_minutes: 300 } })
  assert.equal(f.fractional, true)
  assert.equal(f.windows[0].used_pp, 13)
  assert.equal(f.windows[0].step_pp, 1)
})

test('other limit families get scoped ids and the default family stays primary', () => {
  const r = windowsFromRateLimitsResult({
    accountId: 'account-123',
    rateLimits: { limitId: 'codex', primary: { usedPercent: 5, windowDurationMins: 300 }, secondary: { usedPercent: 9, windowDurationMins: 10080 }, credits: { hasCredits: true, unlimited: false, balance: '12.50' }, planType: 'plus' },
    rateLimitsByLimitId: {
      codex_bengalfox: { limitId: 'codex_bengalfox', limitName: 'gpt-5.2-codex-sonic', primary: { usedPercent: 88, windowDurationMins: 300 } },
    },
    rateLimitResetCredits: { availableCount: 2 },
  })
  const ids = r.windows.map(w => w.id)
  assert.deepEqual(ids, ['session', 'weekly', 'session:codex-bengalfox'])
  assert.equal(r.windows[2].scope, 'codex-bengalfox')
  assert.equal(r.windows[2].primary, undefined)
  assert.equal(r.windows[1].primary, true)
  assert.equal(r.plan_type, 'plus')
  assert.equal(r.credits.balance, 12.5)
  assert.equal(r.reset_credits, 2)
  assert.ok(!JSON.stringify(r).includes('account-123'))
})

test('token usage mapping: cached and cache writes inside input, reasoning inside output', () => {
  const n = normalizeUsage({ input_tokens: 22000, cached_input_tokens: 19000, cache_write_input_tokens: 500, output_tokens: 800, reasoning_output_tokens: 300 })
  assert.deepEqual(n, { input: 2500, cache_read: 19000, cache_write_5m: 500, cache_write_1h: 0, output: 800, reasoning: 300, requests: null, max_prompt_tokens: null })
  // Inconsistent numbers are clamped, never negative.
  const bad = normalizeUsage({ input_tokens: 10, cached_input_tokens: 50, output_tokens: 5, reasoning_output_tokens: 9 })
  assert.equal(bad.input, 0)
  assert.equal(bad.cache_read, 10)
  assert.equal(bad.reasoning, 5)
  // No reasoning field means "not reported", not zero.
  assert.equal(normalizeUsage({ input_tokens: 1, output_tokens: 1 }).reasoning, null)
})

test('exec event reading finds the thread, usage, failures and reroutes', () => {
  const ev = readExecEvents([
    { type: 'thread.started', thread_id: '0199a213-81c0-7800-8aa1-bbab2a035a53' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'error', message: 'model rerouted: a -> b (x)' } },
    { type: 'turn.completed', usage: { input_tokens: 5, cached_input_tokens: 1, output_tokens: 2, reasoning_output_tokens: 0 } },
  ])
  assert.equal(ev.threadId, '0199a213-81c0-7800-8aa1-bbab2a035a53')
  assert.equal(ev.completed, 1)
  assert.equal(ev.usage.input_tokens, 5)
  assert.match(ev.reroute, /rerouted/)
  assert.equal(readExecEvents([{ type: 'thread.started', thread_id: '../../etc' }]).threadId, null, 'unsafe thread ids are refused')
  const f = readExecEvents([{ type: 'turn.failed', error: { message: 'boom' } }])
  assert.equal(f.failed, 1)
  assert.equal(f.usage, null)
})

// ---------------------------------------------------------------------------------------
// probe()

test('probe: ChatGPT login on 0.178.0 is the subscription; nothing private is returned', async () => {
  const t = await setup({ extraEnv: { CODEX_API_KEY: 'sk-should-be-removed-0000', OPENAI_API_KEY: 'sk-also-removed-0000' } })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, true, p.problems.join('; '))
    assert.equal(p.version, '0.178.0')
    assert.equal(p.billing, 'subscription')
    assert.equal(p.info.plan_type, 'plus')
    assert.equal(p.info.account_type, 'chatgpt')
    assert.equal(p.info.flags.effort, '-c model_reasoning_effort')
    assert.ok(p.info.env_removed >= 2)
    const text = JSON.stringify(p)
    assert.ok(!text.includes('person@example.com'))
    assert.ok(!text.includes('account-123'))
    const calls = await t.calls()
    assert.ok(calls.length >= 3)
    for (const c of calls) {
      assert.equal(c.env.CODEX_API_KEY, undefined, 'API key must not reach the harness')
      assert.equal(c.env.OPENAI_API_KEY, undefined)
      assert.equal(c.env.CODEX_HOME, t.home)
    }
  } finally {
    await t.cleanup()
  }
})

test('probe: an API key kept in the environment is refused before any run', async () => {
  const t = await setup({ extraEnv: { CODEX_API_KEY: 'sk-kept-0000000000' }, account: { keep_env: ['CODEX_API_KEY'] } })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.equal(p.billing, 'api_key')
    assert.match(p.problems.join(' '), /CODEX_API_KEY/)
    // And a unit run anyway is reported as API-key billing (the harness logs out and stops).
    const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, false)
    assert.equal(r.billing, 'api_key')
  } finally {
    await t.cleanup()
  }
})

test('probe: an access token in the environment makes billing unknown', async () => {
  const t = await setup({ extraEnv: { CODEX_ACCESS_TOKEN: 'tok' }, account: { keep_env: ['CODEX_ACCESS_TOKEN'] } })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.equal(p.billing, 'unknown')
  } finally {
    await t.cleanup()
  }
})

test('probe: API-key logins are reported as api_key', async () => {
  for (const scenario of ['login_apikey', 'account_apikey', 'ratelimits_apikey']) {
    const t = await setup({ scenario })
    try {
      const p = await t.adapter.probe()
      assert.equal(p.billing, 'api_key', scenario)
      assert.equal(p.ok, false, scenario)
      assert.ok(!JSON.stringify(p).includes('sk-proj'), 'no key text in the answer')
    } finally {
      await t.cleanup()
    }
  }
})

test('probe: logged out, old version, missing CODEX_HOME and broken app-server fail closed', async () => {
  let t = await setup({ scenario: 'loggedout' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.notEqual(p.billing, 'subscription')
    assert.match(p.problems[0], /not logged in/)
  } finally {
    await t.cleanup()
  }
  t = await setup({ version: '0.170.0' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.equal(p.version, '0.170.0')
    assert.match(p.problems.join(' '), /older than 0\.178\.0/)
  } finally {
    await t.cleanup()
  }
  t = await setup({ account: { config_dir: path.join(os.tmpdir(), 'codex-test-does-not-exist-xyz') } })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.ok(!p.problems.join(' ').includes(os.tmpdir()), 'no path in the problem text')
  } finally {
    await t.cleanup()
  }
  t = await setup({ scenario: 'appserver_down' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.billing, 'unknown', 'login status alone is not enough')
  } finally {
    await t.cleanup()
  }
  const missing = createAdapter({ id: 'x', command: ['node', path.join(os.tmpdir(), 'no-such-fake.mjs')], cells: [CELL] }, { env: process.env })
  const p = await missing.probe()
  assert.equal(p.ok, false)
  assert.equal(p.billing, 'unknown')
})

test('probe: a newer version is accepted and noted', async () => {
  const t = await setup({ version: '0.181.0' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, true, p.problems.join('; '))
    assert.match(p.info.note, /newer than the newest version checked/)
    assert.equal(p.info.flags.effort, '--effort')
  } finally {
    await t.cleanup()
  }
})

// ---------------------------------------------------------------------------------------
// readMeter()

test('readMeter: app-server reading is free, whole percent, mapped by length', async () => {
  for (const [scenario, expect] of [
    ['', { session: 5, weekly: 10 }],
    ['swapped', { session: 5, weekly: 10 }],
    ['pro', { weekly: 10 }],
  ]) {
    const t = await setup({ scenario })
    try {
      await t.adapter.probe()
      const m = await t.adapter.readMeter()
      assert.equal(m.ok, true, m.error)
      assert.equal(m.source, 'app_server_rate_limits')
      assert.equal(m.free, true)
      assert.equal(m.probeUnit, undefined)
      assert.deepEqual(Object.fromEntries(m.windows.map(w => [w.id, w.used_pp])), expect, scenario)
      assert.ok(m.windows.every(w => w.step_pp === 1))
      assert.equal(m.windows.find(w => w.id === 'weekly').primary, true)
      assert.equal(m.overage, false)
      assert.deepEqual(validateEvents([{ kind: 'meter', m }]), [])
      // The initialize handshake comes first; requests before it would be refused.
      const calls = await t.calls()
      assert.ok(calls.some(c => c.argv[0] === 'app-server'))
    } finally {
      await t.cleanup()
    }
  }
})

test('readMeter: other limit families are recorded under their own ids', async () => {
  const t = await setup({ scenario: 'otherfamily' })
  try {
    const m = await t.adapter.readMeter()
    assert.deepEqual(m.windows.map(w => w.id), ['session', 'weekly', 'session:codex-bengalfox'])
    assert.deepEqual(validateEvents([{ kind: 'meter', m }]), [])
  } finally {
    await t.cleanup()
  }
})

test('readMeter: falls back to the session file of a small request, recorded as a probe unit', async () => {
  const t = await setup({ scenario: 'appserver_down' })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.ok, true, m.error)
    assert.equal(m.source, 'rollout_token_count')
    assert.equal(m.free, false)
    assert.ok(m.probeUnit)
    assert.equal(m.probeUnit.role, 'meter_probe')
    assert.equal(m.probeUnit.cell.model, 'gpt-test')
    assert.equal(m.probeUnit.cell.effort, 'low')
    assert.equal(m.probeUnit.usage_by_model['gpt-test'].output, 800)
    assert.match(m.note, /fallback after app_server/)
    assert.doesNotMatch(m.note, /fractional/, '42.0-style whole numbers are not fractions')
    assert.deepEqual(Object.fromEntries(m.windows.map(w => [w.id, w.used_pp])), { session: 5, weekly: 10 })
    assert.deepEqual(validateEvents([{ kind: 'meter', m }]), [])
  } finally {
    await t.cleanup()
  }
})

test('readMeter: session file hazards (other family last, empty late snapshot, fractions)', async () => {
  for (const scenario of ['appserver_down,otherfamily', 'appserver_down,nullwindow']) {
    const t = await setup({ scenario })
    try {
      const m = await t.adapter.readMeter()
      assert.equal(m.ok, true, `${scenario}: ${m.error}`)
      assert.deepEqual(Object.fromEntries(m.windows.map(w => [w.id, w.used_pp])), { session: 5, weekly: 10 }, scenario)
    } finally {
      await t.cleanup()
    }
  }
  const t = await setup({ scenario: 'appserver_down,fraction' })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.windows.find(w => w.id === 'session').used_pp, 13)
    assert.equal(m.windows.find(w => w.id === 'session').step_pp, 1)
    assert.match(m.note, /fractional/)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: no source works -> not ok, and an API-key answer is reported', async () => {
  const t = await setup({ scenario: 'ratelimits_apikey', account: { meter: { sources: ['app_server'] } } })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.ok, false)
    assert.match(m.error, /chatgpt authentication required/)
    assert.equal(m.billing, 'api_key')
    assert.equal(m.probeUnit, undefined, 'no unit is invented when nothing ran')
  } finally {
    await t.cleanup()
  }
})

test('readMeter: a falling credit balance is overage; a used reset credit is noted', async () => {
  const t = await setup({ scenario: 'credits_drop,reset_used' })
  try {
    const a = await t.adapter.readMeter()
    assert.equal(a.overage, false)
    await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    const b = await t.adapter.readMeter()
    assert.equal(b.overage, true)
    assert.match(b.note, /reset credit/)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: a reached limit is reported as limited', async () => {
  const t = await setup({ scenario: 'reached' })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.limited, true)
    assert.match(m.note, /limit reached/)
  } finally {
    await t.cleanup()
  }
})

// ---------------------------------------------------------------------------------------
// runUnit()

test('runUnit on 0.178.0: config keys instead of missing flags, prompt on stdin, usage mapped', async () => {
  const t = await setup()
  try {
    const p = await t.adapter.probe()
    assert.equal(p.billing, 'subscription')
    const prompt = 'Explain the pricing module.'
    const r = await t.adapter.runUnit({ prompt, profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, true, r.error)
    assert.equal(r.billing, 'subscription')
    assert.equal(r.effort_effective, 'high')
    assert.equal(r.turns, 2)
    assert.equal(r.overage, false)
    assert.equal(r.limited, false)
    assert.equal(r.reported_cost_usd, null)
    assert.deepEqual(r.usage_by_model, { 'gpt-test': { input: 2500, cache_read: 19000, cache_write_5m: 500, cache_write_1h: 0, output: 800, reasoning: 300, requests: 2, max_prompt_tokens: 12000 } })
    const exec = (await t.calls()).find(c => c.argv[0] === 'exec')
    assert.ok(!exec.argv.includes(prompt), 'prompt is not an argument')
    assert.equal(exec.stdin, prompt)
    assert.ok(!exec.argv.includes('--effort'))
    assert.ok(!exec.argv.includes('--no-subagents'))
    assert.ok(exec.argv.includes('model_reasoning_effort="high"'))
    assert.ok(exec.argv.includes('agents.enabled=false'))
    assert.ok(exec.argv.includes('forced_login_method="chatgpt"'))
    assert.ok(exec.argv.includes('--ignore-user-config'))
    assert.ok(!exec.argv.includes('--ephemeral'))
    const s = exec.argv.indexOf('-s')
    assert.equal(exec.argv[s + 1], 'read-only')
    assert.deepEqual(validateEvents([{ kind: 'unit', cell: CELL, r }]), [])
  } finally {
    await t.cleanup()
  }
})

test('runUnit on a version with the dedicated flags uses them; edit tasks get workspace-write', async () => {
  const t = await setup({ version: '0.180.0' })
  try {
    await t.adapter.probe()
    const r = await t.adapter.runUnit({ prompt: 'fix it', profile: 'edit', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, true, r.error)
    const exec = (await t.calls()).find(c => c.argv[0] === 'exec')
    const i = exec.argv.indexOf('--effort')
    assert.equal(exec.argv[i + 1], 'high')
    assert.ok(exec.argv.includes('--no-subagents'))
    assert.ok(!exec.argv.includes('agents.enabled=false'))
    assert.equal(exec.argv[exec.argv.indexOf('-s') + 1], 'workspace-write')
  } finally {
    await t.cleanup()
  }
})

test('runUnit before probe() does not assume the newer flags', async () => {
  const t = await setup({ version: '0.180.0' })
  try {
    const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'gpt-test', effort: null }, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, true, r.error)
    const exec = (await t.calls()).find(c => c.argv[0] === 'exec')
    assert.ok(!exec.argv.some(a => a.startsWith('model_reasoning_effort')), 'no effort setting for a null effort')
    assert.equal(r.billing, 'unknown', 'no probe, no subscription claim')
  } finally {
    await t.cleanup()
  }
})

test('runUnit: a failed turn keeps the tokens from the session file and reports the limit', async () => {
  const t = await setup({ scenario: 'fail' })
  try {
    await t.adapter.probe()
    const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, false)
    assert.equal(r.limited, true)
    assert.equal(r.usage_by_model['gpt-test'].input, 2500)
    assert.equal(r.usage_by_model['gpt-test'].requests, 2)
    assert.ok(!r.error.includes('person@example.com'), 'harness text is scrubbed')
    assert.deepEqual(validateEvents([{ kind: 'unit', cell: CELL, r }]), [])
  } finally {
    await t.cleanup()
  }
})

test('runUnit: a model reroute or a different session model fails the unit', async () => {
  for (const scenario of ['reroute', 'ran_other_model']) {
    const t = await setup({ scenario })
    try {
      await t.adapter.probe()
      const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
      assert.equal(r.ok, false, scenario)
      assert.match(r.error, /rerouted|ran on/)
      assert.deepEqual(validateEvents([{ kind: 'unit', cell: CELL, r }]), [])
    } finally {
      await t.cleanup()
    }
  }
})

test('runUnit: unsafe model or effort names are refused without running anything', async () => {
  const t = await setup()
  try {
    const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'gpt"; rm', effort: null }, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, false)
    const r2 = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'gpt-test', effort: 'high"x' }, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r2.ok, false)
    assert.equal((await t.calls()).filter(c => c.argv[0] === 'exec').length, 0)
  } finally {
    await t.cleanup()
  }
})

// ---------------------------------------------------------------------------------------
// localActivity()

test('localActivity sees other sessions and ignores the adapter own', async () => {
  const t = await setup()
  try {
    await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal((await t.adapter.localActivity(10)).active, false)
    const dir = path.join(t.home, 'sessions', '2026', '12', '17')
    const other = path.join(dir, 'rollout-2026-12-17T09-00-00-11111111-2222-3333-4444-555555555555.jsonl')
    await writeFile(other, '{}\n')
    assert.equal((await t.adapter.localActivity(10)).active, true)
    const old = new Date(Date.now() - 3 * 3600_000)
    await utimes(other, old, old)
    const a = await t.adapter.localActivity(10)
    assert.equal(a.active, false)
    assert.ok(a.minutes_since_last >= 179)
  } finally {
    await t.cleanup()
  }
})

// ---------------------------------------------------------------------------------------
// Whole run

test('a full run with the fake harness produces a valid, private-data-free result', async () => {
  const t = await setup()
  try {
    const { config, problems } = normalizeConfig({
      submitter: 'tester',
      accounts: [{ id: 'codex-a', adapter: 'codex', plan: 'openai/test', cells: [CELL], filler: 'none', budget: { max_pp: { session: 100, weekly: 100 } } }],
    })
    assert.deepEqual(problems, [])
    const clock = fakeClock()
    const workload = {
      SUITE: ['explain', 'bugfix', 'feature'],
      getTask: id => ({ id, prompt: `do ${id}`, profile: id === 'explain' ? 'read' : 'edit' }),
      prepareFixture: async (id, dir) => {
        await mkdir(dir, { recursive: true })
        return { dir, before: {} }
      },
      checkTask: async () => ({ task_ok: true, reason: null }),
    }
    const result = await runAccount(config.accounts[0], {
      adapter: t.adapter,
      pricing: { schema_version: 1, currency: 'USD', unit: 'per_million_tokens', models: [] },
      submitter: 'tester',
      benchVersion: '0.0.0+test',
      kind: 'manual',
      workRoot: path.join(t.root, 'runs'),
      sleep: clock.sleep,
      now: clock.now,
      workload,
      processNames: () => [],
    })
    assert.deepEqual(validateResult(result), [])
    assert.equal(result.status, 'ok', result.status_detail)
    assert.equal(result.harness.version, '0.178.0')
    const units = result.events.filter(e => e.type === 'unit')
    assert.equal(units.length, 3)
    assert.ok(units.every(u => u.billing === 'subscription'))
    const text = JSON.stringify(result)
    for (const secret of ['person@example.com', 'account-123', 'acct-secret-123', 'user-123', t.home]) assert.ok(!text.includes(secret), secret)
  } finally {
    await t.cleanup()
  }
})
