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

function account() {
  const { config, problems } = normalizeConfig({
    submitter: 'tester',
    accounts: [{ id: 'sim-a', adapter: 'sim', plan: 'simvendor/base', cells: [{ model: 'sim-small', effort: 'low' }] }],
  })
  assert.deepEqual(problems, [])
  return config.accounts[0]
}

async function go(adapter, extra = {}) {
  const clock = extra.clock ?? fakeClock()
  const result = await runBracket(account(), {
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

test('ok path with a transcript: the desktop unit carries token usage', async () => {
  const adapter = createSimAdapter({ usdPerPp: 0.05 })
  const clock = fakeClock()
  let calls = 0
  let since = null
  adapter.desktopSessions = async (dir, sinceMs) => {
    calls++
    since = sinceMs
    if (calls === 1) adapter.state.usd += 0.5 // the app does its work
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
      adapter.state.usd += 0.3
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
