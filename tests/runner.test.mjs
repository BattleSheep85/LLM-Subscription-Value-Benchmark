import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { runAccount, rotate, weekIndex } from '../bench/runner.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { validateResult } from '../shared/schema.mjs'
import { analyzeResult } from '../shared/analyze.mjs'
import { createSimAdapter, simWorkload, fakeClock, SIM_PRICING } from './fakes/sim-adapter.mjs'

function account(over = {}) {
  const { config, problems } = normalizeConfig({
    submitter: 'tester',
    accounts: [{ id: 'sim-a', adapter: 'sim', plan: 'simvendor/base', cells: [{ model: 'sim-small', effort: 'low' }, { model: 'sim-large', effort: 'high' }], ...over }],
  })
  assert.deepEqual(problems, [])
  return config.accounts[0]
}

async function go(acct, adapter, extra = {}) {
  const clock = fakeClock()
  const result = await runAccount(acct, {
    adapter,
    pricing: SIM_PRICING,
    submitter: 'tester',
    benchVersion: '0.0.0+test',
    kind: 'manual',
    workRoot: path.join(os.tmpdir(), `runner-test-${process.pid}`),
    sleep: clock.sleep,
    now: clock.now,
    workload: simWorkload,
    processNames: () => [],
    ...extra,
  })
  assert.deepEqual(validateResult(result), [])
  return result
}

test('a normal run records suites, stops at the weekly budget and brackets the true rate', async () => {
  const adapter = createSimAdapter({ usdPerPp: 5 })
  const r = await go(account({ budget: { max_pp: { session: 100 } } }), adapter)
  assert.equal(r.status, 'ok')
  assert.match(r.status_detail, /budget reached on window weekly|precision target/)
  const units = r.events.filter(e => e.type === 'unit')
  // Two cells times three tasks, then filler units.
  assert.equal(units.filter(u => u.role === 'suite').length, 6)
  assert.ok(units.some(u => u.role === 'filler'))
  const a = analyzeResult(r, SIM_PRICING)
  const w = a.windows.weekly
  assert.ok(w.consistent)
  assert.ok(w.usd_per_pp.lo <= 5 + 1e-9, `floor ${w.usd_per_pp.lo} must not exceed the truth`)
  assert.ok(w.usd_per_pp.hi == null || w.usd_per_pp.hi >= 5 - 1e-9)
  // The session window moves eight times faster, so its estimate is tight.
  const s = a.windows.session
  assert.ok(s.bounded)
  assert.ok(s.usd_per_pp.lo <= 0.625 + 1e-9 && s.usd_per_pp.hi >= 0.625 - 1e-9)
  assert.ok(s.rel_half_width < 0.2)
  // Displayed weekly movement stays near the budget of 2 points.
  assert.ok(w.delta_pp <= 3)
  // Per-cell figures exist for both cells, and the suite cost is the sum of the three tasks.
  assert.equal(a.cells.length, 2)
  const small = a.cells.find(c => c.model === 'sim-small')
  assert.ok(Math.abs(small.suite_usd - 3 * 0.101) < 1e-9)
  assert.ok(small.windows.weekly.pp_per_suite_derived)
})

test('a run cut short by the budget before the suites finish is partial', async () => {
  const adapter = createSimAdapter({ usdPerPp: 0.5 })
  const r = await go(account(), adapter)
  assert.equal(r.status, 'partial')
  assert.match(r.status_detail, /budget reached/)
})

test('the run is skipped when the meter moves during the idle check', async () => {
  const adapter = createSimAdapter({ foreignPerRead: 1.2 })
  const r = await go(account(), adapter)
  assert.equal(r.status, 'skipped_not_idle')
  assert.equal(r.idle_check.moved, true)
  assert.equal(r.idle_check.attempts, 3)
  assert.equal(adapter.state.units, 0, 'no workload ran')
})

test('the run is skipped when another local session used the login recently', async () => {
  const adapter = createSimAdapter({ localActive: true })
  const r = await go(account(), adapter)
  assert.equal(r.status, 'skipped_not_idle')
  assert.ok(r.flags.includes('local_activity_seen'))
  assert.equal(adapter.state.units, 0)
})

test('the run is skipped when the login is not ready or is an API key', async () => {
  let r = await go(account(), createSimAdapter({ probeOk: false }))
  assert.equal(r.status, 'skipped_auth')
  r = await go(account(), createSimAdapter({ billing: 'api_key' }))
  assert.equal(r.status, 'skipped_auth')
  assert.equal(r.events.length, 0)
})

test('the run is skipped when a window is already near its limit', async () => {
  const adapter = createSimAdapter({ startPp: 90 })
  const r = await go(account(), adapter)
  assert.equal(r.status, 'skipped_near_limit')
  assert.equal(adapter.state.units, 0)
})

test('the run stops when paid overage comes into use', async () => {
  const adapter = createSimAdapter({ overageAfterUnits: 2, usdPerPp: 50 })
  const r = await go(account(), adapter)
  assert.equal(r.status, 'partial')
  assert.ok(r.flags.includes('overage_in_use'))
  assert.equal(adapter.state.units, 3)
})

test('a run does not start while paid overage is switched on, unless the account accepts it', async () => {
  let adapter = createSimAdapter({ overageEnabled: true })
  let r = await go(account(), adapter)
  assert.equal(r.status, 'skipped_near_limit')
  assert.match(r.status_detail, /paid overage is switched on/)
  assert.ok(r.flags.includes('overage_enabled'))
  assert.equal(adapter.state.units, 0)
  // The owner accepts the risk: the run goes ahead and the result still carries the flag.
  adapter = createSimAdapter({ overageEnabled: true })
  r = await go(account({ allow_overage_enabled: true }), adapter)
  assert.ok(['ok', 'partial'].includes(r.status), r.status_detail)
  assert.ok(r.flags.includes('overage_enabled'))
  assert.ok(adapter.state.units > 0)
  // Overage that is off, or not reported, changes nothing.
  for (const overageEnabled of [false, null]) {
    adapter = createSimAdapter({ overageEnabled })
    r = await go(account(), adapter)
    assert.ok(!r.flags.includes('overage_enabled'))
    assert.ok(adapter.state.units > 0)
  }
})

test('three failed units in a row end the run', async () => {
  const adapter = createSimAdapter({ failUnits: true })
  const r = await go(account(), adapter)
  assert.equal(r.status, 'partial')
  assert.ok(r.flags.includes('unit_failed'))
  assert.equal(adapter.state.units, 3)
})

test('unit and time caps end the filler phase on a large plan', async () => {
  const adapter = createSimAdapter({ usdPerPp: 500 })
  const r = await go(account({ budget: { max_units: 12 } }), adapter)
  assert.equal(r.status, 'ok')
  assert.match(r.status_detail, /unit cap/)
  assert.equal(adapter.state.units, 12)
  const a = analyzeResult(r, SIM_PRICING)
  // Nothing moved: only a floor is known, and it is below the truth.
  assert.equal(a.windows.weekly.bounded, false)
  assert.ok(a.windows.weekly.usd_per_pp.lo <= 500)
})

test('filler "none" runs only the standard suites', async () => {
  const adapter = createSimAdapter({ usdPerPp: 500 })
  const r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'ok')
  assert.equal(adapter.state.units, 6)
})

test('outside usage during the run is flagged and never raises the floor above the truth', async () => {
  const adapter = createSimAdapter({ usdPerPp: 0.5 })
  let n = 0
  const orig = adapter.readMeter
  adapter.readMeter = async () => {
    n++
    if (n === 7) adapter.state.foreign += 3 // someone else used three points mid-run
    return orig()
  }
  const r = await go(account({ budget: { max_pp: { weekly: 6, session: 100 } } }), adapter)
  const a = analyzeResult(r, SIM_PRICING)
  assert.ok(a.windows.weekly.usd_per_pp.lo <= 0.5 + 1e-9)
  assert.ok(a.flags.some(f => f.startsWith('inconsistent:')) || a.windows.weekly.usd_per_pp.hi == null || a.windows.weekly.usd_per_pp.hi >= 0.25)
})

test('rotation helpers', () => {
  assert.deepEqual(rotate([1, 2, 3], 1), [2, 3, 1])
  assert.deepEqual(rotate([1, 2, 3], 4), [2, 3, 1])
  assert.deepEqual(rotate([], 4), [])
  assert.equal(weekIndex(new Date('1970-01-08T00:00:00Z')), 1)
})
