import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { runBracket } from '../bench/bracket.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { validateResult } from '../shared/schema.mjs'
import { analyzeResult } from '../shared/analyze.mjs'
import { emptyUsage } from '../shared/cost.mjs'
import { createSimAdapter, simWorkload, fakeClock, SIM_PRICING } from './fakes/sim-adapter.mjs'

function account(over = {}) {
  const { config, problems } = normalizeConfig({
    submitter: 'tester',
    accounts: [{ id: 'sim-a', adapter: 'sim', plan: 'simvendor/base', cells: [{ model: 'sim-small', effort: 'low' }], ...over }],
  })
  assert.deepEqual(problems, [])
  return config.accounts[0]
}

async function go(adapter, extra = {}) {
  const clock = extra.clock ?? fakeClock()
  const { account: accountOver, ...deps } = extra
  extra = deps
  const result = await runBracket(account(accountOver), {
    adapter,
    submitter: 'tester',
    benchVersion: '0.0.0+test',
    task: 'explain',
    surfaceAdapter: 'sim-desktop',
    model: 'sim-small',
    effort: 'low',
    workDir: path.join(os.tmpdir(), `bracket-test-${process.pid}`),
    sleep: clock.sleep,
    now: clock.now,
    workload: simWorkload,
    quietSeconds: 90,
    pollSeconds: 10,
    waitMinutes: 5,
    ...extra,
  })
  assert.deepEqual(validateResult(result), [])
  return result
}

const desktopUnits = r => r.events.filter(e => e.type === 'unit' && e.role === 'desktop')

// The desktop app uses the plan: the simulated meter shows that many more points at once.
const appWork = (adapter, points) => adapter.state.visible.push({ at: 0, pp: points })

test('ok path with a transcript: the desktop unit carries token usage', async () => {
  const adapter = createSimAdapter({ usdPerPp: 0.05 })
  const clock = fakeClock()
  let calls = 0
  let since = null
  adapter.desktopSessions = async (dir, sinceMs) => {
    calls++
    since = sinceMs
    if (calls === 1) appWork(adapter, 10) // the app does its work
    const u = emptyUsage()
    u.input = 100_000
    u.output = 80_000
    return { found: true, sessions: 1, lastActivityMs: sinceMs + 20_000, usage_by_model: { 'sim-small': u }, requests: 4 }
  }
  const r = await go(adapter, { clock })
  assert.equal(r.status, 'ok')
  assert.equal(r.kind, 'desktop_bracket')
  assert.equal(r.harness.surface, 'desktop')
  assert.equal(r.harness.adapter, 'sim-desktop')
  assert.ok(calls >= 2, 'polled until the session was quiet')
  assert.equal(typeof since, 'number')
  const [u] = desktopUnits(r)
  assert.equal(u.task, 'explain')
  assert.deepEqual(u.cell, { model: 'sim-small', effort: 'low' })
  assert.equal(u.usage_by_model['sim-small'].output, 80_000)
  assert.equal(u.turns, 4)
  assert.equal(u.duration_ms, 20_000)
  assert.equal(u.task_ok, true)
  assert.notEqual(u.billing, 'subscription', 'the desktop app billing is not shown by any reading, so it is not claimed')
  assert.ok(!r.flags.includes('no_token_report'))
  // Meter: two idle readings, one after the unit, one final.
  assert.equal(r.events.filter(e => e.type === 'meter').length, 4)
  const a = analyzeResult(r, SIM_PRICING)
  assert.ok(a.cost.usd > 0)
  assert.ok(a.windows.weekly.delta_pp >= 1)
})

test('ok path without a token report: interactive, meter movement only', async () => {
  const adapter = createSimAdapter({ usdPerPp: 0.05 })
  let waited = 0
  const r = await go(adapter, {
    interactive: true,
    waitForEnter: async () => {
      waited++
      appWork(adapter, 6)
    },
  })
  assert.equal(waited, 1)
  assert.equal(r.status, 'ok')
  const [u] = desktopUnits(r)
  assert.equal(u.usage_by_model, null)
  assert.ok(r.flags.includes('no_token_report'))
  const a = analyzeResult(r, SIM_PRICING)
  assert.ok(a.flags.includes('cost_incomplete'))
  assert.ok(a.windows.weekly.end_pp > a.windows.weekly.start_pp)
})

test('timeout path: no session in the work folder before the wait ends', async () => {
  const adapter = createSimAdapter()
  const clock = fakeClock()
  const r = await go(adapter, { clock, waitMinutes: 1 })
  assert.equal(r.status, 'error')
  assert.match(r.status_detail, /no desktop session ran/)
  assert.equal(desktopUnits(r).length, 0)
  // Idle readings plus a final one.
  assert.equal(r.events.filter(e => e.type === 'meter').length, 3)
  assert.ok(Date.parse(r.finished_at) - Date.parse(r.started_at) >= 60_000)
})

test('skipped_not_idle when the meter moves during the idle check', async () => {
  const adapter = createSimAdapter({ foreignPerRead: 1.2 })
  const r = await go(adapter)
  assert.equal(r.status, 'skipped_not_idle')
  assert.equal(r.idle_check.moved, true)
  assert.equal(r.idle_check.attempts, account().idle.attempts)
  assert.equal(desktopUnits(r).length, 0)
})

test('skipped_auth when the login is not ready or is billed to an API key', async () => {
  let r = await go(createSimAdapter({ probeOk: false }))
  assert.equal(r.status, 'skipped_auth')
  r = await go(createSimAdapter({ billing: 'api_key' }))
  assert.equal(r.status, 'skipped_auth')
  assert.equal(r.events.length, 0)
})

// ---- the gates of a command-line run apply to a desktop run too ----

// The owner "runs the task": the usage shows up on the meter, and the call is counted.
function interactive(adapter) {
  const seen = { waited: 0 }
  return {
    seen,
    deps: {
      interactive: true,
      waitForEnter: async () => {
        seen.waited++
        appWork(adapter, 2)
      },
    },
  }
}

test('the harness version of the probe is recorded', async () => {
  const adapter = createSimAdapter()
  const i = interactive(adapter)
  const r = await go(adapter, i.deps)
  assert.equal(r.status, 'ok')
  assert.equal(r.harness.version, '1.2.3')
})

test('billing that the harness cannot confirm stops the run before any reading, unless the account accepts it', async () => {
  let adapter = createSimAdapter({ billing: 'unknown' })
  let i = interactive(adapter)
  let r = await go(adapter, i.deps)
  assert.equal(r.status, 'skipped_auth')
  assert.match(r.status_detail, /could not confirm that this login bills to the subscription.*"allow_billing_unknown": true/)
  assert.equal(r.events.length, 0)
  assert.equal(adapter.state.reads, 0)
  assert.equal(i.seen.waited, 0, 'the desktop task was not started')
  assert.ok(!r.flags.includes('billing_unconfirmed'))

  adapter = createSimAdapter({ billing: 'unknown' })
  i = interactive(adapter)
  r = await go(adapter, { ...i.deps, account: { allow_billing_unknown: true } })
  assert.equal(r.status, 'ok')
  assert.ok(r.flags.includes('billing_unconfirmed'))
  assert.equal(i.seen.waited, 1)

  // A confirmed subscription login carries no such flag.
  adapter = createSimAdapter()
  r = await go(adapter, interactive(adapter).deps)
  assert.ok(!r.flags.includes('billing_unconfirmed'))
})

test('paid overage in use stops the run before the desktop task', async () => {
  const adapter = createSimAdapter()
  const read = adapter.readMeter
  adapter.readMeter = async () => ({ ...(await read()), overage: true })
  const i = interactive(adapter)
  const r = await go(adapter, i.deps)
  assert.equal(r.status, 'skipped_near_limit')
  assert.equal(r.status_detail, 'paid overage is in use on this account')
  assert.ok(r.flags.includes('overage_in_use'))
  assert.equal(i.seen.waited, 0)
  assert.equal(desktopUnits(r).length, 0)
  assert.equal(adapter.state.reads, 1, 'no idle wait after that reading')
})

test('paid overage that is switched on stops the run, unless the account accepts it', async () => {
  let adapter = createSimAdapter({ overageEnabled: true })
  let i = interactive(adapter)
  let r = await go(adapter, i.deps)
  assert.equal(r.status, 'skipped_near_limit')
  assert.match(r.status_detail, /paid overage is switched on for this account.*"allow_overage_enabled": true/)
  assert.ok(r.flags.includes('overage_enabled'))
  assert.equal(i.seen.waited, 0)

  adapter = createSimAdapter({ overageEnabled: true })
  i = interactive(adapter)
  r = await go(adapter, { ...i.deps, account: { allow_overage_enabled: true } })
  assert.equal(r.status, 'ok')
  assert.ok(r.flags.includes('overage_enabled'), 'the result still says that overage was on')
  assert.equal(i.seen.waited, 1)

  // Off, or not reported: no flag and no stop.
  for (const overageEnabled of [false, null]) {
    adapter = createSimAdapter({ overageEnabled })
    r = await go(adapter, interactive(adapter).deps)
    assert.equal(r.status, 'ok')
    assert.ok(!r.flags.includes('overage_enabled'))
  }
})

test('a window at the "stop at" limit stops the run before the desktop task', async () => {
  let adapter = createSimAdapter({ startPp: 90 })
  let i = interactive(adapter)
  let r = await go(adapter, i.deps)
  assert.equal(r.status, 'skipped_near_limit')
  assert.equal(r.status_detail, 'window weekly shows 90% used')
  assert.equal(i.seen.waited, 0)
  assert.equal(desktopUnits(r).length, 0)

  // The limit of the account decides, not a fixed number.
  adapter = createSimAdapter({ startPp: 90 })
  r = await go(adapter, { ...interactive(adapter).deps, account: { budget: { stop_at_used_pp: 95 } } })
  assert.equal(r.status, 'ok')
  adapter = createSimAdapter({ startPp: 40 })
  r = await go(adapter, { ...interactive(adapter).deps, account: { budget: { stop_at_used_pp: 30 } } })
  assert.equal(r.status, 'skipped_near_limit')

  // A window that the account ignores does not stop the run.
  adapter = createSimAdapter({ startPp: 90 })
  r = await go(adapter, { ...interactive(adapter).deps, account: { budget: { ignore_windows: ['weekly'] } } })
  assert.equal(r.status, 'ok')

  // A window that counts something other than percent has no percent limit.
  adapter = createSimAdapter({ startPp: 90, windows: 'count' })
  r = await go(adapter, interactive(adapter).deps)
  assert.equal(r.status, 'ok')
})

test('a session on this machine that used the login recently keeps the run from starting', async () => {
  const adapter = createSimAdapter({ localActive: true })
  let asked = null
  const local = adapter.localActivity
  adapter.localActivity = async minutes => {
    asked = minutes
    return local()
  }
  const i = interactive(adapter)
  const r = await go(adapter, { ...i.deps, account: { idle: { recent_activity_minutes: 7 } } })
  assert.equal(r.status, 'skipped_not_idle')
  assert.equal(r.status_detail, 'another session on this machine used the same login recently')
  assert.ok(r.flags.includes('local_activity_seen'))
  assert.equal(r.idle_check.moved, false)
  assert.equal(asked, 7)
  assert.equal(i.seen.waited, 0)
})

test('after meter movement in the idle check, two quiet waits are needed', async () => {
  // Something else moves the meter once, between the first and the second reading.
  const adapter = createSimAdapter({ foreignAtRead: { read: 2, pp: 1.2 } })
  const i = interactive(adapter)
  const r = await go(adapter, i.deps)
  assert.equal(r.status, 'ok')
  assert.equal(r.idle_check.moved, true)
  assert.equal(r.idle_check.attempts, 3)
  assert.ok(r.flags.includes('idle_gate_saw_movement'))
  // With one attempt left after the movement, the run does not start.
  const b = createSimAdapter({ foreignAtRead: { read: 2, pp: 1.2 } })
  const r2 = await go(b, { ...interactive(b).deps, account: { idle: { attempts: 2 } } })
  assert.equal(r2.status, 'skipped_not_idle')
})

test('the idle check allows the rise of the meter probe itself, and still sees outside use', async () => {
  // Each reading sends a small paid request first: 0.0123 points on the weekly window, on a
  // display with four decimals that declares a step of 0.01.
  const probed = { probePp: 0.0123, step: 0.0001, declaredStep: 0.01, sessionRatio: 4 }
  let adapter = createSimAdapter(probed)
  let i = interactive(adapter)
  let r = await go(adapter, i.deps)
  assert.equal(r.status, 'ok', r.status_detail)
  assert.equal(r.idle_check.moved, false)
  assert.equal(r.idle_check.attempts, 1)
  assert.equal(i.seen.waited, 1)
  adapter = createSimAdapter({ ...probed, foreignPerRead: 0.3 })
  i = interactive(adapter)
  r = await go(adapter, i.deps)
  assert.equal(r.status, 'skipped_not_idle')
  assert.equal(i.seen.waited, 0)
})

test('a meter probe billed to an API key: before the task the run is skipped, after it the run stops', async () => {
  // A later reading of the idle check.
  let adapter = createSimAdapter({ probePp: 0 })
  const orig = adapter.readMeter
  adapter.readMeter = async () => {
    if (adapter.state.reads === 1) adapter.state.probeBilling = 'api_key'
    return orig()
  }
  let i = interactive(adapter)
  let r = await go(adapter, i.deps)
  assert.equal(r.status, 'skipped_auth')
  assert.equal(r.status_detail, 'a meter probe was billed as api_key, not to the subscription')
  assert.equal(i.seen.waited, 0)
  // The reading after the task: flagged, and no final reading is sent.
  adapter = createSimAdapter({ probePp: 0 })
  let waited = 0
  r = await go(adapter, {
    interactive: true,
    waitForEnter: async () => {
      waited++
      appWork(adapter, 2)
      adapter.state.probeBilling = 'api_key'
    },
  })
  assert.equal(waited, 1)
  assert.equal(r.status, 'partial')
  assert.equal(r.status_detail, 'a meter probe was billed as api_key, not to the subscription')
  assert.ok(r.flags.includes('not_subscription_billing'))
  assert.equal(adapter.state.reads, 3, 'two idle readings and one after the task')
  assert.equal(desktopUnits(r).length, 1)
})

test('paid overage switched on at a later reading: skipped before the task, stopped after it, unless accepted', async () => {
  // A later reading of the idle check.
  let adapter = createSimAdapter()
  const orig = adapter.readMeter
  adapter.readMeter = async () => {
    const m = await orig()
    if (adapter.state.reads === 2) m.overage_enabled = true
    return m
  }
  let i = interactive(adapter)
  let r = await go(adapter, i.deps)
  assert.equal(r.status, 'skipped_near_limit')
  assert.match(r.status_detail, /paid overage is switched on for this account/)
  assert.ok(r.flags.includes('overage_enabled'))
  assert.equal(i.seen.waited, 0)
  // The reading after the task.
  const switchOn = a => ({
    interactive: true,
    waitForEnter: async () => {
      appWork(a, 2)
      a.state.overageEnabled = true
    },
  })
  adapter = createSimAdapter()
  r = await go(adapter, switchOn(adapter))
  assert.equal(r.status, 'partial')
  assert.match(r.status_detail, /paid overage was switched on during the run/)
  assert.ok(r.flags.includes('overage_enabled'))
  // Overage that is only switched on does not bill the probe of the final reading, so that
  // reading still runs, as in the runner.
  assert.equal(adapter.state.reads, 4)
  adapter = createSimAdapter()
  r = await go(adapter, { ...switchOn(adapter), account: { allow_overage_enabled: true } })
  assert.equal(r.status, 'ok')
  assert.ok(r.flags.includes('overage_enabled'))
  assert.equal(adapter.state.reads, 4)
})

test('paid overage in use at the reading after the task: the run stops with no final reading', async () => {
  const adapter = createSimAdapter()
  const orig = adapter.readMeter
  adapter.readMeter = async () => {
    const m = await orig()
    if (adapter.state.reads === 3) m.overage = true
    return m
  }
  const r = await go(adapter, interactive(adapter).deps)
  assert.equal(r.status, 'partial')
  assert.equal(r.status_detail, 'paid overage came into use')
  assert.ok(r.flags.includes('overage_in_use'))
  assert.equal(adapter.state.reads, 3, 'the final reading would send one more probe, billed as overage')
})

test('a first reading that fails: API key billing is skipped_auth, anything else is an error', async () => {
  let adapter = createSimAdapter()
  adapter.readMeter = async () => ({ ok: false, billing: 'api_key', error: 'the harness uses an API key' })
  let r = await go(adapter, interactive(adapter).deps)
  assert.equal(r.status, 'skipped_auth')
  adapter = createSimAdapter()
  adapter.readMeter = async () => ({ ok: false, error: 'no usage data' })
  r = await go(adapter, interactive(adapter).deps)
  assert.equal(r.status, 'error')
  assert.equal(r.status_detail, 'no usage data')
})

test('a note of the meter is scrubbed before it is stored', async () => {
  const adapter = createSimAdapter()
  const read = adapter.readMeter
  adapter.readMeter = async () => ({ ...(await read()), note: 'read from /home/someone/.tool/usage.json for someone@example.com' })
  const i = interactive(adapter)
  // The first idle reading carries the harness note only when no other note is given, so
  // the reading after the unit is the one to look at.
  const r = await go(adapter, i.deps)
  assert.equal(r.status, 'ok')
  const notes = r.events.filter(e => e.type === 'meter' && e.note).map(e => e.note)
  assert.ok(notes.some(n => n.includes('<home>') && n.includes('<email>')), notes.join(' | '))
  assert.ok(!JSON.stringify(r).includes('someone'))
})

test('flags of the adapter are copied when they are plain ids, and an unscrubbed environment is flagged', async () => {
  const adapter = createSimAdapter()
  adapter.flags = ['adapter_flag:one', 'not a flag!', 42]
  adapter.envScrubbed = false
  const r = await go(adapter, interactive(adapter).deps)
  assert.equal(r.status, 'ok')
  assert.ok(r.flags.includes('adapter_flag:one'))
  assert.ok(r.flags.includes('env_not_scrubbed'))
  assert.ok(!r.flags.includes('not a flag!'))
})

test('a result that fails the checks is handed to the caller with the error', async () => {
  const adapter = createSimAdapter({ probeOk: false })
  adapter.vendor = 'not a vendor id'
  await assert.rejects(
    runBracket(account(), { adapter, submitter: 'tester', benchVersion: '0.0.0+test', task: 'explain', surfaceAdapter: 'sim-desktop', model: 'sim-small', effort: 'low', workload: simWorkload }),
    e => /the result did not validate/.test(e.message) && e.result?.status === 'skipped_auth' && e.result.account.id === 'sim-a',
  )
})
