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
  stepRule,
  overageEnabledFrom,
  rerouteTarget,
  CONFIG_KEYS,
  SOURCE_APP_SERVER,
  SOURCE_ROLLOUT,
} from '../bench/adapters/codex.mjs'
import { ADAPTER_CONFIG_KEYS } from '../bench/adapters/index.mjs'
import { runAccount, unitEvent } from '../bench/runner.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { validateResult, SCHEMA_VERSION, PROTOCOL_VERSION } from '../shared/schema.mjs'
import { substitutedModel } from '../bench/adapters/common.mjs'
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
  // Lengths within 5 % match. Others are kept under a generic id.
  assert.equal(windowsFromSnapshot({ primary: { usedPercent: 1, windowDurationMins: 290 } }).windows[0].id, 'session')
  assert.equal(windowsFromSnapshot({ primary: { usedPercent: 1, windowDurationMins: 60 } }).windows[0].id, 'other:60m')
  assert.equal(windowsFromSnapshot({ primary: { usedPercent: 1, windowDurationMins: 1440 } }).windows[0].kind, 'daily')
  assert.equal(windowsFromSnapshot({ primary: { usedPercent: 1 } }).windows[0].id, 'other:primary')
})

test('a window with a missing or unknown length is listed for the caller, with the length seen', () => {
  const ok = windowsFromSnapshot({ primary: { usedPercent: 1, windowDurationMins: 300 }, secondary: { usedPercent: 2, windowDurationMins: 10080 } })
  assert.deepEqual(ok.unknown, [])
  const odd = windowsFromSnapshot({ primary: { usedPercent: 1, windowDurationMins: 720 }, secondary: { usedPercent: 2, windowDurationMins: 10080 } })
  assert.deepEqual(odd.unknown, [{ id: 'other:720m', seen: 'a length of 720 minutes' }])
  assert.equal(odd.windows[0].kind, 'other')
  const none = windowsFromSnapshot({ primary: { usedPercent: 1 } })
  assert.deepEqual(none.unknown, [{ id: 'other:primary', seen: 'no length' }])
  // A length that is not a number is not repeated in the message.
  const text = windowsFromSnapshot({ primary: { usedPercent: 1, windowDurationMins: 'person@example.com' } })
  assert.deepEqual(text.unknown, [{ id: 'other:primary', seen: 'no length' }])
  const res = windowsFromRateLimitsResult({ rateLimits: { limitId: 'codex', primary: { usedPercent: 1, windowDurationMins: 720 }, secondary: { usedPercent: 2, windowDurationMins: 10080 } } })
  assert.deepEqual(res.unknown, [{ id: 'other:720m', seen: 'a length of 720 minutes' }])
})

test('a fractional session file value is kept; 42.0 is a whole number', () => {
  const s = summarizeRollout('{"type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"limit_id":"codex","primary":{"used_percent":42.0,"window_minutes":300,"resets_at":1800000000},"secondary":null}}}\n')
  const r = windowsFromSnapshot(s.snapshot)
  assert.equal(r.fractional, false)
  assert.equal(r.windows[0].used_pp, 42)
  assert.equal(r.windows[0].step_pp, 1)
  const f = windowsFromSnapshot({ primary: { used_percent: 12.5, window_minutes: 300 }, secondary: { used_percent: 40, window_minutes: 10080 } })
  assert.equal(f.fractional, true)
  assert.equal(f.windows[0].used_pp, 12.5, 'not rounded to whole percent')
  assert.equal(f.windows[0].step_pp, 0.1)
  assert.equal(f.windows[1].used_pp, 40)
  assert.equal(f.windows[1].step_pp, 0.1, 'the step belongs to the source, so both windows carry it')
  // Float noise is removed, a real second decimal is kept.
  assert.equal(windowsFromSnapshot({ primary: { used_percent: 12.300000000000001, window_minutes: 300 } }).windows[0].used_pp, 12.3)
  const two = windowsFromSnapshot({ primary: { used_percent: 12.34, window_minutes: 300 } }).windows[0]
  assert.equal(two.used_pp, 12.34)
  assert.equal(two.step_pp, 0.01)
})

test('the step belongs to the source for the whole run', () => {
  const week = { used_percent: 40, window_minutes: 10080 }
  // Session file: the finest decimal place seen so far, and it never gets coarser.
  const rule = stepRule()
  const a = windowsFromSnapshot({ primary: { used_percent: 12, window_minutes: 300 }, secondary: week }, { source: SOURCE_ROLLOUT, stepFor: rule })
  assert.deepEqual(a.windows.map(w => w.step_pp), [1, 1])
  const b = windowsFromSnapshot({ primary: { used_percent: 12.5, window_minutes: 300 }, secondary: week }, { source: SOURCE_ROLLOUT, stepFor: rule })
  assert.deepEqual(b.windows.map(w => w.step_pp), [0.1, 0.1])
  const c = windowsFromSnapshot({ primary: { used_percent: 13, window_minutes: 300 }, secondary: week }, { source: SOURCE_ROLLOUT, stepFor: rule })
  assert.deepEqual(c.windows.map(w => w.step_pp), [0.1, 0.1], 'a later whole value does not bring the step back to 1')
  // The app-server value is a whole percent by its type: step 1, whatever the other source showed.
  const d = windowsFromRateLimitsResult({ rateLimits: { limitId: 'codex', primary: { usedPercent: 12, windowDurationMins: 300 } } }, rule)
  assert.equal(d.windows[0].step_pp, 1)
  // A fraction from that source contradicts the type. The value is kept, the step stays the documented one.
  const e = windowsFromRateLimitsResult({ rateLimits: { limitId: 'codex', primary: { usedPercent: 12.5, windowDurationMins: 300 } } }, rule)
  assert.equal(e.windows[0].used_pp, 12.5)
  assert.equal(e.windows[0].step_pp, 1)
  assert.equal(e.fractional, true)
  // meter.step_pp of the account replaces both.
  const set = stepRule(0.5)
  assert.equal(windowsFromSnapshot({ primary: { used_percent: 12.25, window_minutes: 300 } }, { source: SOURCE_ROLLOUT, stepFor: set }).windows[0].step_pp, 0.5)
  assert.equal(windowsFromRateLimitsResult({ rateLimits: { limitId: 'codex', primary: { usedPercent: 12, windowDurationMins: 300 } } }, set).windows[0].step_pp, 0.5)
  assert.equal(SOURCE_APP_SERVER, 'app_server_rate_limits')
})

test('paid overage is read from the credits fields of a snapshot', () => {
  assert.equal(overageEnabledFrom(null), null, 'no credits object: not known')
  assert.equal(overageEnabledFrom({ has: false, unlimited: false, balance: 0 }), false)
  assert.equal(overageEnabledFrom({ has: true, unlimited: false, balance: 0 }), false, 'credits with nothing left cannot be spent')
  assert.equal(overageEnabledFrom({ has: true, unlimited: false, balance: 12.5 }), true)
  assert.equal(overageEnabledFrom({ has: false, unlimited: true, balance: null }), true)
  assert.equal(overageEnabledFrom({ has: true, unlimited: false, balance: null }), true, 'credits and no balance: the careful reading')
  assert.equal(overageEnabledFrom({ has: false, unlimited: false, balance: null }), false)
})

test('the target of a reroute notice is read, or null', () => {
  assert.equal(rerouteTarget('model rerouted: gpt-a -> gpt-b (capacity)'), 'gpt-b')
  assert.equal(rerouteTarget('Model rerouted: gpt-a to gpt-b.'), 'gpt-b')
  assert.equal(rerouteTarget('model rerouted (capacity)'), null)
  assert.equal(rerouteTarget('model rerouted: gpt-a -> "$(x)"'), null, 'only a plain model id is accepted')
  assert.equal(rerouteTarget(null), null)
})

test('the key list of the adapter is the one the configuration loader uses', () => {
  assert.deepEqual(CONFIG_KEYS, ADAPTER_CONFIG_KEYS.codex)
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

test('probe: a window with an unknown or missing length is a problem that names the length', async () => {
  for (const [scenario, seen, id] of [
    ['odd_length', /a length of 720 minutes/, 'other:720m'],
    ['no_length', /no length/, 'other:primary'],
  ]) {
    const t = await setup({ scenario })
    try {
      const p = await t.adapter.probe()
      const text = p.problems.join(' | ')
      assert.match(text, seen, scenario)
      assert.match(text, /kind "other"/, scenario)
      assert.ok(text.includes(`"${id}"`), scenario)
      assert.equal(p.ok, true, `${scenario}: the problem is shown and does not stop the run`)
      assert.equal(p.billing, 'subscription', scenario)
      assert.deepEqual(p.info.meter_windows, [id, 'weekly'], scenario)
      assert.ok(t.adapter.flags.includes('meter_window_length_unknown'), scenario)
      // The reading still carries the window, with kind "other", and says so.
      const m = await t.adapter.readMeter()
      assert.equal(m.ok, true, m.error)
      const w = m.windows.find(x => x.id === id)
      assert.equal(w.kind, 'other', scenario)
      assert.equal(w.used_pp, 5, scenario)
      assert.match(m.note, /window length not known/, scenario)
      assert.match(m.note, seen, scenario)
      assert.deepEqual(validateEvents([{ kind: 'meter', m }]), [], scenario)
    } finally {
      await t.cleanup()
    }
  }
  // The known lengths give no problem, no note and no flag.
  const t = await setup()
  try {
    const p = await t.adapter.probe()
    assert.deepEqual(p.problems, [])
    assert.deepEqual(p.info.meter_windows, ['session', 'weekly'])
    const m = await t.adapter.readMeter()
    assert.equal(m.note, undefined)
    assert.deepEqual(t.adapter.flags, [])
  } finally {
    await t.cleanup()
  }
})

test('probe: a problem that stops the run comes before one that does not', async () => {
  // The runner gives the first problem as the reason when it does not start.
  const t = await setup({ scenario: 'odd_length', account: { expect_plan_type: 'pro', use_user_config: true } })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.match(p.problems[0], /plan type is "plus"/)
    assert.ok(p.problems.some(x => /plan window with a length of 720 minutes/.test(x)))
    assert.ok(p.problems.some(x => /use_user_config is true/.test(x)))
  } finally {
    await t.cleanup()
  }
})

test('probe: the unknown length is reported from the session file source as well', async () => {
  const t = await setup({ scenario: 'appserver_down,odd_length' })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.ok, true, m.error)
    assert.equal(m.source, 'rollout_token_count')
    assert.equal(m.windows.find(w => w.id === 'other:720m').kind, 'other')
    assert.match(m.note, /window length not known: other:720m \(a length of 720 minutes\)/)
    assert.ok(t.adapter.flags.includes('meter_window_length_unknown'))
  } finally {
    await t.cleanup()
  }
})

test('use_user_config: the run is flagged, the login check says so, and the flag is not passed', async () => {
  const t = await setup({ account: { use_user_config: true } })
  try {
    assert.deepEqual(t.adapter.flags, ['user_config_used'])
    const p = await t.adapter.probe()
    assert.equal(p.ok, true, p.problems.join('; '))
    assert.match(p.problems.join(' '), /use_user_config is true/)
    assert.equal(p.info.user_config, 'used')
    const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, true, r.error)
    const exec = (await t.calls()).find(c => c.argv[0] === 'exec')
    assert.ok(!exec.argv.includes('--ignore-user-config'))
  } finally {
    await t.cleanup()
  }
  const plain = await setup()
  try {
    assert.deepEqual(plain.adapter.flags, [])
    assert.equal((await plain.adapter.probe()).info.user_config, 'ignored')
  } finally {
    await plain.cleanup()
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
      assert.equal(m.overage_enabled, false, 'the fake account has no credits to spend')
      assert.deepEqual(validateEvents([{ kind: 'meter', m }]), [])
      // The initialize handshake comes first. Requests before it would be refused.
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
    assert.equal(m.windows.find(w => w.id === 'session').used_pp, 12.5, 'the fraction is kept')
    assert.ok(m.windows.every(w => w.step_pp === 0.1))
    assert.doesNotMatch(m.note, /fractional|rounded/, 'a fraction from the session file is the plain value')
    assert.deepEqual(validateEvents([{ kind: 'meter', m }]), [])
  } finally {
    await t.cleanup()
  }
})

test('readMeter: the step of the session file source stays at the finest value seen in the run', async () => {
  const t = await setup({ scenario: 'appserver_down,fraction_once' })
  try {
    const a = await t.adapter.readMeter()
    assert.equal(a.windows.find(w => w.id === 'session').used_pp, 12.5)
    assert.ok(a.windows.every(w => w.step_pp === 0.1))
    const b = await t.adapter.readMeter()
    assert.equal(b.windows.find(w => w.id === 'session').used_pp, 8, 'the second reading is a whole number')
    assert.ok(b.windows.every(w => w.step_pp === 0.1), 'and the step is still 0.1')
  } finally {
    await t.cleanup()
  }
})

test('readMeter: a fraction from the app-server is kept, with the documented step and a note', async () => {
  const t = await setup({ scenario: 'as_fraction' })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.source, 'app_server_rate_limits')
    assert.equal(m.windows.find(w => w.id === 'session').used_pp, 12.5)
    assert.ok(m.windows.every(w => w.step_pp === 1))
    assert.match(m.note, /documented as whole percent/)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: meter.step_pp of the account replaces the step of both sources', async () => {
  for (const scenario of ['', 'appserver_down,fraction']) {
    const t = await setup({ scenario, account: { meter: { step_pp: 0.5 } } })
    try {
      const m = await t.adapter.readMeter()
      assert.ok(m.windows.every(w => w.step_pp === 0.5), scenario)
    } finally {
      await t.cleanup()
    }
  }
})

test('readMeter: overage_enabled says whether paid credits could pay for usage', async () => {
  for (const [scenario, expect] of [
    ['', false],
    ['credits', true],
    ['credits_unlimited', true],
    ['credits_no_balance', true],
    ['no_credits_object', null],
    ['appserver_down', false],
    ['appserver_down,credits', true],
    ['appserver_down,no_credits_object', null],
  ]) {
    const t = await setup({ scenario })
    try {
      const m = await t.adapter.readMeter()
      assert.equal(m.ok, true, `${scenario}: ${m.error}`)
      assert.equal(m.overage_enabled, expect, scenario)
    } finally {
      await t.cleanup()
    }
  }
  // A reading that failed says nothing about it.
  const t = await setup({ scenario: 'ratelimits_apikey', account: { meter: { sources: ['app_server'] } } })
  try {
    assert.equal((await t.adapter.readMeter()).overage_enabled, null)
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
    assert.equal(a.overage_enabled, true)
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
    assert.ok(!exec.argv.includes('agents.enabled=false'), 'a task unit keeps the default tool set')
    assert.ok(!exec.argv.includes('web_search="disabled"'), 'a task unit keeps the default tool set')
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
    assert.ok(!exec.argv.includes('--no-subagents'), 'a task unit keeps the default tool set')
    assert.ok(!exec.argv.includes('agents.enabled=false'))
    assert.ok(!exec.argv.includes('web_search="disabled"'))
    assert.equal(exec.argv[exec.argv.indexOf('-s') + 1], 'workspace-write')
  } finally {
    await t.cleanup()
  }
})

test('only the meter probe request runs with tools switched off', async () => {
  for (const [version, flag] of [['0.178.0', 'agents.enabled=false'], ['0.180.0', '--no-subagents']]) {
    const t = await setup({ scenario: 'appserver_down', version })
    try {
      await t.adapter.probe()
      const m = await t.adapter.readMeter()
      assert.equal(m.source, 'rollout_token_count', m.error)
      const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
      assert.equal(r.ok, true, r.error)
      const execs = (await t.calls()).filter(c => c.argv[0] === 'exec')
      assert.equal(execs.length, 2)
      const [probeCall, taskCall] = execs
      assert.ok(probeCall.argv.includes(flag), `${version}: the probe switches sub-agents off`)
      assert.ok(probeCall.argv.includes('web_search="disabled"'), `${version}: the probe switches web search off`)
      for (const a of ['agents.enabled=false', '--no-subagents', 'web_search="disabled"']) assert.ok(!taskCall.argv.includes(a), `${version}: ${a} on a task unit`)
      // The same keys in both, apart from the tool switches, the model settings and the folder.
      for (const a of ['approval_policy="never"', 'project_doc_max_bytes=0', 'forced_login_method="chatgpt"', '--ignore-user-config']) {
        assert.ok(probeCall.argv.includes(a) && taskCall.argv.includes(a), a)
      }
    } finally {
      await t.cleanup()
    }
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

test('runUnit: a unit that ran on another model fails, with the rule every adapter uses', async () => {
  for (const scenario of ['reroute', 'ran_other_model']) {
    const t = await setup({ scenario })
    try {
      await t.adapter.probe()
      const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
      assert.equal(r.ok, false, scenario)
      assert.equal(r.error, 'the unit ran on gpt-other, not on gpt-test', scenario)
      // The tokens are booked on the model that did the work.
      assert.deepEqual(Object.keys(r.usage_by_model), ['gpt-other'], scenario)
      assert.equal(substitutedModel('gpt-test', r.usage_by_model), 'gpt-other', scenario)
      assert.deepEqual(validateEvents([{ kind: 'unit', cell: CELL, r }]), [])
    } finally {
      await t.cleanup()
    }
  }
})

test('runUnit: the same model under a dated name is not another model', async () => {
  const t = await setup({ scenario: 'reroute_stamped' })
  try {
    await t.adapter.probe()
    const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, true, r.error)
    assert.deepEqual(Object.keys(r.usage_by_model), ['gpt-test-20261201'])
  } finally {
    await t.cleanup()
  }
})

test('runUnit: a reroute notice that names no model fails the unit', async () => {
  const t = await setup({ scenario: 'reroute_unreadable' })
  try {
    await t.adapter.probe()
    const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, false)
    assert.match(r.error, /rerouted the model/)
  } finally {
    await t.cleanup()
  }
})

test('runUnit: a unit with no token usage fails', async () => {
  for (const scenario of ['no_usage', 'zero_usage']) {
    const t = await setup({ scenario })
    try {
      await t.adapter.probe()
      const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
      assert.equal(r.ok, false, scenario)
      assert.equal(r.error, 'the harness reported no token usage', scenario)
      assert.deepEqual(validateEvents([{ kind: 'unit', cell: CELL, r }]), [], scenario)
    } finally {
      await t.cleanup()
    }
  }
})

test('the meter probe is not a task unit: the model check and the token rule do not apply to it', async () => {
  for (const scenario of ['appserver_down,ran_other_model', 'appserver_down,no_usage']) {
    const t = await setup({ scenario })
    try {
      const m = await t.adapter.readMeter()
      assert.equal(m.ok, true, `${scenario}: ${m.error}`)
      assert.equal(m.probeUnit.ok, true, scenario)
      assert.deepEqual(Object.fromEntries(m.windows.map(w => [w.id, w.used_pp])), { session: 5, weekly: 10 }, scenario)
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
    assert.ok(!result.flags.includes('overage_enabled'))
    assert.ok(!result.flags.includes('user_config_used'))
    const text = JSON.stringify(result)
    for (const secret of ['person@example.com', 'account-123', 'acct-secret-123', 'user-123', t.home]) assert.ok(!text.includes(secret), secret)
  } finally {
    await t.cleanup()
  }
})

/** One run of the fake harness through the runner, with the given scenario and account keys. */
async function runThroughRunner({ scenario = '', account = {} } = {}) {
  const t = await setup({ scenario, account })
  try {
    const { config, problems } = normalizeConfig({
      submitter: 'tester',
      accounts: [{ id: 'codex-a', adapter: 'codex', plan: 'openai/test', cells: [CELL], filler: 'none', budget: { max_pp: { session: 100, weekly: 100, other: 100 } }, ...account }],
    })
    assert.deepEqual(problems, [])
    const clock = fakeClock()
    const workload = {
      SUITE: ['explain'],
      getTask: id => ({ id, prompt: `do ${id}`, profile: 'read' }),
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
    return result
  } finally {
    await t.cleanup()
  }
}

test('through the runner: credits that could pay for usage stop the run before any unit', async () => {
  const result = await runThroughRunner({ scenario: 'credits' })
  assert.ok(result.flags.includes('overage_enabled'), result.flags.join(','))
  assert.notEqual(result.status, 'ok')
  assert.equal(result.events.filter(e => e.type === 'unit').length, 0)
  // The owner can allow it, and the result keeps the flag.
  const allowed = await runThroughRunner({ scenario: 'credits', account: { allow_overage_enabled: true } })
  assert.ok(allowed.flags.includes('overage_enabled'))
  assert.equal(allowed.events.filter(e => e.type === 'unit').length, 1)
})

test('through the runner: the run flags of the adapter reach the result', async () => {
  const user = await runThroughRunner({ account: { use_user_config: true } })
  assert.ok(user.flags.includes('user_config_used'), user.flags.join(','))
  const odd = await runThroughRunner({ scenario: 'odd_length' })
  assert.ok(odd.flags.includes('meter_window_length_unknown'), odd.flags.join(','))
  assert.equal(odd.events.filter(e => e.type === 'unit').length, 1, odd.status_detail)
  const meters = odd.events.filter(e => e.type === 'meter')
  assert.ok(meters.length >= 2)
  for (const m of meters) assert.equal(m.windows.find(w => w.id === 'other:720m').kind, 'other')
  // The runner puts its own note on some readings. A reading with no runner note keeps
  // the note of the adapter.
  assert.ok(meters.some(m => /window length not known/.test(m.note ?? '')), meters.map(m => m.note).join(' | '))
})

test('desktopSessions reads rollout files matching cwd since the bracket start and ignores others', async () => {
  const t = await setup()
  try {
    const dir = path.join(t.home, 'sessions', '2026', '12', '18')
    await mkdir(dir, { recursive: true })
    const nowMs = Date.now()
    const ts = new Date(nowMs).toISOString()
    const mkRollout = (id, cwd, model, tsIso, input, cached, out) =>
      [
        JSON.stringify({ timestamp: tsIso, type: 'session_meta', payload: { id, cwd, source: 'desktop' } }),
        JSON.stringify({ timestamp: tsIso, type: 'turn_context', payload: { model, effort: 'high' } }),
        JSON.stringify({
          timestamp: tsIso,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: out, reasoning_output_tokens: 100 },
              last_token_usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: out, reasoning_output_tokens: 100 },
            },
          },
        }),
      ].join('\n') + '\n'
    // Matching desktop rollout in t.work.
    await writeFile(path.join(dir, 'rollout-2026-12-18T10-00-00-11111111-1111-1111-1111-111111111111.jsonl'), mkRollout('11111111-1111-1111-1111-111111111111', t.work, 'gpt-6.2-sol', ts, 5000, 3000, 400))
    // Another folder must be ignored.
    await writeFile(path.join(dir, 'rollout-2026-12-18T10-00-00-22222222-2222-2222-2222-222222222222.jsonl'), mkRollout('22222222-2222-2222-2222-222222222222', t.scratch, 'gpt-6.2-sol', ts, 9000, 0, 900))
    // A session that started well before sinceMs (resumed chat) must be ignored.
    const oldTs = new Date(nowMs - 600_000).toISOString()
    await writeFile(path.join(dir, 'rollout-2026-12-18T09-50-00-33333333-3333-3333-3333-333333333333.jsonl'), mkRollout('33333333-3333-3333-3333-333333333333', t.work, 'gpt-6.2-sol', oldTs, 9000, 0, 900))

    const res = await t.adapter.desktopSessions(t.work, nowMs - 1000)
    assert.equal(res.found, true)
    assert.equal(res.sessions, 1)
    assert.equal(res.requests, 1)
    assert.deepEqual(res.usage_by_model['gpt-6.2-sol'], {
      input: 2000,
      cache_read: 3000,
      cache_write_5m: 0,
      cache_write_1h: 0,
      output: 400,
      reasoning: 100,
      requests: 1,
      max_prompt_tokens: 5000,
    })
  } finally {
    await t.cleanup()
  }
})

test('desktopSessions gives each model the tokens of its own turns, and skips files written before the bracket', async () => {
  const t = await setup()
  try {
    const dir = path.join(t.home, 'sessions', '2026', '12', '18')
    await mkdir(dir, { recursive: true })
    const nowMs = Date.now()
    const ts = new Date(nowMs).toISOString()
    const usage = (input, out) => ({ input_tokens: input, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: out, reasoning_output_tokens: 0 })
    const tokens = (last, total) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } } })
    // A person switched models halfway through the session.
    const lines = [
      JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id: '44444444-4444-4444-4444-444444444444', cwd: t.work, source: 'desktop' } }),
      JSON.stringify({ timestamp: ts, type: 'turn_context', payload: { model: 'test-model-a', effort: 'high' } }),
      tokens(usage(1000, 100), usage(1000, 100)),
      JSON.stringify({ timestamp: ts, type: 'turn_context', payload: { model: 'test-model-b', effort: 'high' } }),
      tokens(usage(3000, 300), usage(4000, 400)),
    ]
    await writeFile(path.join(dir, 'rollout-2026-12-18T10-00-00-44444444-4444-4444-4444-444444444444.jsonl'), lines.join('\n') + '\n')
    // A matching session whose file was last written before the bracket.
    const stale = path.join(dir, 'rollout-2026-12-18T09-00-00-55555555-5555-5555-5555-555555555555.jsonl')
    await writeFile(stale, lines.join('\n').replaceAll('44444444', '55555555') + '\n')
    await utimes(stale, new Date(nowMs - 3_600_000), new Date(nowMs - 3_600_000))
    const res = await t.adapter.desktopSessions(t.work, nowMs - 1000)
    assert.equal(res.sessions, 1)
    assert.equal(res.requests, 2)
    assert.equal(res.usage_by_model['test-model-a'].input, 1000)
    assert.equal(res.usage_by_model['test-model-a'].output, 100)
    assert.equal(res.usage_by_model['test-model-b'].input, 3000)
    assert.equal(res.usage_by_model['test-model-b'].output, 300)
    // The whole-session sum is unchanged.
    const s = summarizeRollout(lines.join('\n'))
    assert.equal(s.usage.input_tokens, 4000)
    assert.equal(s.model, 'test-model-b')
  } finally {
    await t.cleanup()
  }
})
