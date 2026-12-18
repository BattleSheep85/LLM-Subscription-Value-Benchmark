import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { runAccount, rotate, weekIndex, windowMoved, PROBE_ALLOWANCE_PP } from '../bench/runner.mjs'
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

const SMALL = { model: 'sim-small', effort: 'low' }
const LARGE = { model: 'sim-large', effort: 'high' }
// With the default 20,000 output tokens, one task is 0.101 work units and a suite is 0.303.
const UNIT_WORK = 0.101
const cellOf = (a, model) => a.cells.find(c => c.model === model)
const unitsOf = r => r.events.filter(e => e.type === 'unit')

test('a normal run: the repeated model runs last, and its own block of readings brackets its rate', async () => {
  // The meter charges 2 points per work unit for the small model and 4 for the large one.
  // No price table is involved.
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } })
  const r = await go(account({ filler: SMALL, budget: { max_pp: { session: 100 } } }), adapter)
  assert.equal(r.status, 'ok')
  assert.match(r.status_detail, /budget reached on window weekly|precision target/)
  assert.deepEqual(r.workload, { suite: ['explain', 'bugfix', 'feature'] })
  const units = unitsOf(r)
  assert.equal(units.filter(u => u.role === 'suite').length, 6)
  assert.ok(units.some(u => u.role === 'filler'))
  // The other model's suite runs first. The repeated model's suite and repeats are one block.
  assert.deepEqual(units.slice(0, 3).map(u => u.cell.model), ['sim-large', 'sim-large', 'sim-large'])
  assert.ok(units.slice(3).every(u => u.cell.model === 'sim-small'))
  const a = analyzeResult(r, SIM_PRICING)
  assert.deepEqual(a.flags.filter(f => f.startsWith('inconsistent')), [])
  const small = cellOf(a, 'sim-small')
  const w = small.windows.weekly
  assert.equal(w.status, 'estimate')
  assert.ok(w.slope_hard.lo <= 2 && 2 <= w.slope_hard.hi, JSON.stringify(w.slope_hard))
  assert.ok(w.slope.lo <= 2 && 2 <= w.slope.hi, JSON.stringify(w.slope))
  // The block of the repeated model moved the weekly display by its whole budget.
  assert.equal(w.moved_pp, 2)
  // The session window moves eight times faster, so its estimate is tight.
  const sw = small.windows.session
  assert.ok(sw.slope.lo <= 16 && 16 <= sw.slope.hi)
  assert.ok(sw.rel_half_width < 0.1)
  // The other model has one suite: an upper bound that holds, and its suite size.
  const large = cellOf(a, 'sim-large')
  assert.ok(large.windows.weekly.slope_hard.hi >= 4)
  assert.equal(large.suites_complete, 1)
  assert.ok(Math.abs(large.suite_work_units - 3 * UNIT_WORK) < 1e-9)
  assert.ok(Math.abs(small.suite_usd - 3 * 0.101) < 1e-9)
})

test('the budget of the repeated block counts from its own start, so a run can move the display by up to two budgets less one step', async () => {
  // The large model's suite moves the weekly display by one point. The small model then
  // gets the whole budget of two points for its own block.
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4.9 }, offsetPp: 0.37 })
  const r = await go(account({ filler: SMALL, budget: { max_pp: { session: 100 } } }), adapter)
  assert.equal(r.status, 'ok')
  assert.match(r.status_detail, /budget reached on window weekly/)
  const a = analyzeResult(r, SIM_PRICING)
  assert.equal(cellOf(a, 'sim-large').windows.weekly.moved_pp, 1)
  assert.equal(cellOf(a, 'sim-small').windows.weekly.moved_pp, 2)
  assert.equal(a.windows.weekly.delta_pp, 3)
})

test('a suite that uses the whole budget before the repeated block ends the run as partial', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 9 } })
  const r = await go(account({ filler: SMALL, budget: { max_pp: { session: 100 } } }), adapter)
  assert.equal(r.status, 'partial')
  assert.match(r.status_detail, /budget reached on window weekly/)
  assert.ok(unitsOf(r).every(u => u.cell.model === 'sim-large'), 'the repeated model never ran')
})

test('with "rotate" the repeated model changes from week to week and always runs last', async () => {
  const last = []
  for (const start of ['2026-12-17T03:00:00Z', '2026-12-24T03:00:00Z']) {
    const clock = fakeClock(start)
    const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, now: clock.now })
    const r = await go(account({ budget: { max_pp: { session: 100 } } }), adapter, { sleep: clock.sleep, now: clock.now })
    const units = unitsOf(r)
    const filler = units[units.length - 1].cell.model
    last.push(filler)
    const firstOfFiller = units.findIndex(u => u.cell.model === filler)
    assert.ok(units.slice(firstOfFiller).every(u => u.cell.model === filler))
  }
  assert.notEqual(last[0], last[1])
})

test('the meter is read at every change of model, also when it is read after every second task', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } })
  const r = await go(account({ filler: 'none', meter: { every_units: 2 } }), adapter)
  const ev = r.events
  const units = ev.filter(e => e.type === 'unit')
  assert.equal(units.length, 6)
  for (let i = 0; i < ev.length; i++) {
    if (ev[i].type !== 'unit') continue
    const next = ev.slice(i + 1).find(e => e.type === 'unit')
    if (next && next.cell.model !== ev[i].cell.model) assert.equal(ev[i + 1].type, 'meter', 'a reading sits between two models')
  }
  // Fewer readings than tasks plus the idle and final ones: the setting did take effect.
  assert.ok(ev.filter(e => e.type === 'meter').length < 2 + 6 + 1)
  const a = analyzeResult(r, SIM_PRICING)
  for (const c of a.cells) assert.ok(c.windows.weekly.slope_hard.hi >= (c.model === 'sim-small' ? 2 : 4))
})

test('a fine meter reaches the precision target well inside the budget', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, step: 0.1, offsetPp: 0.03, jitter: 0.2, seed: 5 })
  const r = await go(account({ filler: SMALL, budget: { max_pp: { session: 100 } } }), adapter)
  assert.equal(r.status, 'ok')
  assert.match(r.status_detail, /precision target reached/)
  const a = analyzeResult(r, SIM_PRICING)
  const w = cellOf(a, 'sim-small').windows.weekly
  assert.ok(w.rel_half_width <= 0.1)
  assert.ok(w.slope.lo <= 2 && 2 <= w.slope.hi)
  assert.ok(w.moved_pp < 2)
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

test('the run stops when paid overage comes into use, and takes no final reading', async () => {
  const adapter = createSimAdapter({ overageAfterUnits: 2, usdPerPp: 50 })
  const r = await go(account(), adapter)
  assert.equal(r.status, 'partial')
  assert.ok(r.flags.includes('overage_in_use'))
  assert.equal(adapter.state.units, 3)
  // Two readings of the idle check and one after each unit. A final reading would send one
  // more probe on a harness that reads its meter that way, billed as overage.
  assert.equal(adapter.state.reads, 5)
  assert.ok(!r.events.some(e => e.type === 'meter' && /final/.test(e.note ?? '')))
  // The same when a reading, not a unit, shows the overage.
  const b = createSimAdapter({ usdPerPp: 50 })
  const orig = b.readMeter
  b.readMeter = async () => {
    const m = await orig()
    if (b.state.reads === 4) m.overage = true
    return m
  }
  const r2 = await go(account(), b)
  assert.equal(r2.status, 'partial')
  assert.equal(r2.status_detail, 'paid overage came into use')
  assert.ok(r2.flags.includes('overage_in_use'))
  assert.equal(b.state.reads, 4)
})

test('billing outside the plan on a failed reading with no probe names the harness, not a probe', async () => {
  const adapter = createSimAdapter()
  const orig = adapter.readMeter
  adapter.readMeter = async () => {
    const m = await orig()
    if (adapter.state.reads === 3) return { ok: false, windows: [], free: true, billing: 'api_key', error: 'authentication required' }
    return m
  }
  const r = await go(account(), adapter)
  assert.equal(r.status_detail, 'the harness reports billing as api_key, not the subscription: authentication required')
  assert.ok(r.flags.includes('not_subscription_billing'))
  assert.equal(adapter.state.reads, 3, 'no final reading')
})

test('idle.probe_allowance_pp of the account replaces the default allowance', async () => {
  // Probes of 0.2 points per reading: more than the default allowance, less than 0.5.
  const probed = { ...PROBED, probePp: 0.2, sessionRatio: 1 }
  let adapter = createSimAdapter(probed)
  let r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'skipped_not_idle')
  adapter = createSimAdapter(probed)
  r = await go(account({ filler: 'none', idle: { probe_allowance_pp: 0.5 } }), adapter)
  assert.ok(['ok', 'partial'].includes(r.status), `${r.status}: ${r.status_detail}`)
  assert.equal(r.idle_check.attempts, 1)
  // A value out of range is refused.
  const { problems } = normalizeConfig({ submitter: 'tester', accounts: [{ id: 'sim-a', adapter: 'sim', plan: 'simvendor/base', cells: [SMALL], idle: { probe_allowance_pp: 9 } }] })
  assert.ok(problems.some(p => p.includes('idle.probe_allowance_pp')), problems.join('; '))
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

test('a unit cap ends the repeats on a large plan, and the run gives an upper bound', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 0.001, 'sim-large': 0.001 } })
  const r = await go(account({ filler: SMALL, budget: { max_units: 12 } }), adapter)
  assert.equal(r.status, 'ok')
  assert.match(r.status_detail, /unit cap/)
  assert.equal(adapter.state.units, 12)
  const a = analyzeResult(r, SIM_PRICING)
  // Nothing moved: only an upper bound is known, and the truth is below it.
  const w = cellOf(a, 'sim-small').windows.weekly
  assert.equal(w.status, 'upper_only')
  assert.equal(w.pp_per_suite, null)
  assert.ok(w.pp_per_suite_max >= 0.001 * 3 * UNIT_WORK)
})

test('a display that never moves ends the run after the set number of tasks, as a cap', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 0.001, 'sim-large': 0.001 } })
  const r = await go(account({ filler: SMALL, budget: { max_units_without_movement: 9 } }), adapter)
  assert.equal(r.status, 'ok', r.status_detail)
  assert.match(r.status_detail, /no window moved after 9 tasks/)
  assert.ok(r.flags.includes('no_meter_movement'))
  assert.ok(!r.flags.includes('meter_stale'))
  assert.equal(adapter.state.units, 9)
})

test('a meter that stops following the work is noticed from the rate of earlier runs', async () => {
  const rates = { 'sim-small': 2, 'sim-large': 4 }
  const acct = account({ filler: SMALL, budget: { max_pp: { session: 100 }, stale_meter_factor: 1 } })
  const history = []
  for (const start of ['2026-12-03T03:00:00Z', '2026-12-10T03:00:00Z']) {
    const clock = fakeClock(start)
    history.push(await go(acct, createSimAdapter({ rates, now: clock.now }), { sleep: clock.sleep, now: clock.now }))
  }
  // This week the display freezes after the fourth task.
  const frozen = createSimAdapter({ rates, freezeAfterUnits: 4 })
  const r = await go(acct, frozen, { history })
  assert.equal(r.status, 'partial')
  assert.ok(r.flags.includes('meter_stale'))
  assert.match(r.status_detail, /earlier runs put this work at about/)
  // It stopped long before the unit cap of 150.
  assert.ok(frozen.state.units < 80, `stopped after ${frozen.state.units} tasks`)
  // Without history the same run goes on to a cap: nothing says the meter is wrong.
  const blind = createSimAdapter({ rates, freezeAfterUnits: 4 })
  const r2 = await go(account({ filler: SMALL, budget: { max_pp: { session: 100 }, max_units: 40 } }), blind)
  assert.ok(!r2.flags.includes('meter_stale'))
  assert.match(r2.status_detail, /unit cap/)
})

test('filler "none" runs only the standard suites', async () => {
  const adapter = createSimAdapter({ usdPerPp: 500 })
  const r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'ok')
  assert.equal(adapter.state.units, 6)
})

test('outside usage during the repeats stops the run: more work would buy readings that fit no rate', async () => {
  // Reads: two for the idle check, three for the first suite, then the repeated block. At
  // the ninth read something else has used three points.
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, foreignAtRead: { read: 9, pp: 3 } })
  const r = await go(account({ filler: SMALL, budget: { max_pp: { weekly: 10, session: 100 } } }), adapter)
  assert.match(r.status_detail, /fit no single rate/)
  const a = analyzeResult(r, SIM_PRICING)
  assert.ok(a.flags.some(f => f.startsWith('inconsistent:')))
  // The upper bound of a block with outside usage is still above the truth.
  const w = cellOf(a, 'sim-small').windows.weekly
  assert.equal(w.status, 'inconsistent')
  assert.equal(w.pp_per_suite, null)
})

test('the idle check needs two quiet waits after the meter moved once', async () => {
  // The meter moves between the first and second reading, then stays quiet.
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, foreignAtRead: { read: 2, pp: 1.2 } })
  const r = await go(account({ filler: 'none' }), adapter)
  assert.ok(['ok', 'partial'].includes(r.status), r.status_detail)
  assert.equal(r.idle_check.attempts, 3)
  assert.equal(r.idle_check.moved, true)
  assert.ok(r.flags.includes('idle_gate_saw_movement'))
  // A quiet account passes on the first wait and carries no such flag.
  const quiet = await go(account({ filler: 'none' }), createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } }))
  assert.equal(quiet.idle_check.attempts, 1)
  assert.ok(!quiet.flags.includes('idle_gate_saw_movement'))
})

test('a login whose billing cannot be confirmed does not run, unless the account accepts that', async () => {
  let adapter = createSimAdapter({ billing: 'unknown' })
  let r = await go(account(), adapter)
  assert.equal(r.status, 'skipped_auth')
  assert.match(r.status_detail, /allow_billing_unknown/)
  assert.equal(adapter.state.units, 0)
  adapter = createSimAdapter({ billing: 'unknown', rates: { 'sim-small': 2, 'sim-large': 4 } })
  r = await go(account({ allow_billing_unknown: true, filler: 'none' }), adapter)
  assert.ok(['ok', 'partial'].includes(r.status), r.status_detail)
  assert.ok(r.flags.includes('billing_unconfirmed'))
  assert.equal(adapter.state.units, 6)
})

test('a window that counts requests has no percent budget and is still recorded', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, windows: 'count' })
  const r = await go(account({ filler: SMALL, budget: { max_units: 8 } }), adapter)
  assert.equal(r.status, 'ok')
  assert.match(r.status_detail, /unit cap/)
  assert.ok(r.flags.includes('no_percent_window'))
  const w = r.events.find(e => e.type === 'meter').windows[0]
  assert.equal(w.unit, 'count')
  const a = analyzeResult(r, SIM_PRICING)
  assert.equal(a.windows.requests.unit, 'count')
})

test('a budget below two display steps is flagged: it cannot bracket a rate from both sides', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } })
  const r = await go(account({ filler: 'none', budget: { max_pp: { weekly: 1 } } }), adapter)
  assert.ok(r.flags.includes('budget_below_two_steps'))
  const fine = await go(account({ filler: 'none', budget: { max_pp: { weekly: 1 } } }), createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, step: 0.1 }))
  assert.ok(!fine.flags.includes('budget_below_two_steps'))
})

test('a model id the result format does not allow is cleaned, and the tokens are kept', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, modelIdSuffix: ' (beta)' })
  const r = await go(account({ filler: 'none' }), adapter)
  assert.ok(r.flags.includes('model_id_cleaned'))
  const u = unitsOf(r)[0]
  assert.deepEqual(Object.keys(u.usage_by_model), [`${u.cell.model}-beta`])
  assert.equal(u.usage_by_model[`${u.cell.model}-beta`].output, 20_000)
})

test('an event that fails the checks is left out, and the rest of the run is kept as an error result', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } })
  const orig = adapter.readMeter
  let n = 0
  adapter.readMeter = async () => {
    const m = await orig()
    n++
    // One reading carries a label that looks like private data.
    if (n === 4) m.windows = m.windows.map(w => ({ ...w, scope: 'someone@example.com' }))
    return m
  }
  const r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'error')
  assert.ok(r.flags.includes('result_sanitized'))
  assert.match(r.status_detail, /did not validate and was left out/)
  assert.ok(!JSON.stringify(r).includes('someone@example.com'))
  assert.equal(unitsOf(r).length, 6, 'the tasks that ran are still in the file')
  // The sequence numbers keep their gap, so the file shows where an event was left out.
  const seqs = r.events.map(e => e.seq)
  assert.ok(seqs.every((v, i) => i === 0 || v > seqs[i - 1]))
  assert.equal(seqs[seqs.length - 1] - seqs[0] + 1, seqs.length + 1)
})

test('the notes of the runner and of the adapter are both kept on a reading', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } })
  const orig = adapter.readMeter
  adapter.readMeter = async () => ({ ...(await orig()), note: 'window length not known' })
  const r = await go(account({ filler: 'none' }), adapter)
  const meters = r.events.filter(e => e.type === 'meter')
  assert.equal(meters[0].note, 'idle check; window length not known')
  assert.equal(meters[meters.length - 1].note, 'final; window length not known')
  assert.equal(meters[3].note, 'window length not known')
})

test('files that a task left behind are counted on the task', async () => {
  const workload = { ...simWorkload, checkTask: async () => ({ task_ok: true, reason: null, files_created: 2 }) }
  const r = await go(account({ filler: 'none' }), createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } }), { workload })
  assert.ok(unitsOf(r).every(u => u.files_created === 2))
})

// ---- Meter probes: a reading that sends a paid request ----

// Every reading sends a small paid request first. It adds 0.0123 points to the weekly window
// and four times that to the session window, on a display with four decimals that declares
// a step of 0.01.
const PROBED = { rates: { 'sim-small': 2, 'sim-large': 4 }, probePp: 0.0123, step: 0.0001, declaredStep: 0.01, sessionRatio: 4 }

test('windowMoved: with a paid probe a rise counts above the allowance, a coarse display keeps its one step, and a fall always counts', () => {
  const w = (used, step = 0.01, unit = null) => [{ id: 'weekly', kind: 'weekly', used_pp: used, step_pp: step, ...(unit ? { unit } : {}) }]
  const probe = { probeAllowancePp: PROBE_ALLOWANCE_PP }
  assert.equal(windowMoved(w(10), w(10.0123)), true, 'with no probe every step counts')
  assert.equal(windowMoved(w(10), w(10.0123), probe), false)
  assert.equal(windowMoved(w(10), w(10.1), probe), false, 'a rise equal to the allowance is the probe')
  assert.equal(windowMoved(w(10.2), w(10.3), probe), false, 'also when the subtraction is a hair off')
  assert.equal(windowMoved(w(10), w(10.11), probe), true, 'one step more than the probe can explain')
  assert.equal(windowMoved(w(10.3), w(10.29), probe), true, 'a fall is never the probe')
  // On a display coarser than the allowance one step still counts, as with no probe. The
  // gate then only waits once more when a probe crosses a boundary.
  assert.equal(windowMoved(w(10, 1), w(11, 1), probe), true)
  assert.equal(windowMoved(w(10, 0.5), w(10.5, 0.5), probe), true)
  assert.equal(windowMoved(w(10, 0.05), w(10.1, 0.05), probe), false)
  assert.equal(windowMoved(w(10, 0.05), w(10.15, 0.05), probe), true)
  // A larger allowance from the account.
  assert.equal(windowMoved(w(10), w(10.3), { probeAllowancePp: 0.5 }), false)
  assert.equal(windowMoved(w(10), w(10.51), { probeAllowancePp: 0.5 }), true)
  // A window that counts something else gets no allowance in points.
  assert.equal(windowMoved(w(10, 0.01, 'count'), w(10.05, 0.01, 'count'), probe), true)
})

test('the idle check allows the rise of the meter probe itself, and still sees outside use', async () => {
  const adapter = createSimAdapter(PROBED)
  const r = await go(account({ filler: 'none' }), adapter)
  assert.ok(['ok', 'partial'].includes(r.status), `${r.status}: ${r.status_detail}`)
  assert.equal(r.idle_check.moved, false)
  assert.equal(r.idle_check.attempts, 1)
  assert.equal(adapter.state.units, 6)
  assert.ok(unitsOf(r).some(u => u.role === 'meter_probe'))
  // Outside use on top of the probes still keeps the run from starting.
  const busy = createSimAdapter({ ...PROBED, foreignPerRead: 0.3 })
  const r2 = await go(account({ filler: 'none' }), busy)
  assert.equal(r2.status, 'skipped_not_idle')
  assert.equal(r2.idle_check.moved, true)
  assert.equal(busy.state.units, 0)
  // A free reading gets no allowance: the same rise from outside is movement.
  const free = createSimAdapter({ ...PROBED, probePp: null, foreignPerRead: 0.0123, sessionRatio: 1 })
  const r3 = await go(account({ filler: 'none' }), free)
  assert.equal(r3.status, 'skipped_not_idle')
  assert.equal(free.state.units, 0)
})

test('a meter probe billed to an API key on any idle reading ends the run before any unit', async () => {
  // The first reading.
  let adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, probePp: 0, probeBilling: 'api_key' })
  let r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'skipped_auth')
  assert.equal(r.status_detail, 'a meter probe was billed as api_key, not to the subscription')
  assert.equal(adapter.state.units, 0)
  assert.equal(adapter.state.reads, 1)
  // A later reading of the idle check.
  adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, probePp: 0 })
  const orig = adapter.readMeter
  adapter.readMeter = async () => {
    if (adapter.state.reads === 1) adapter.state.probeBilling = 'api_key'
    return orig()
  }
  r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'skipped_auth')
  assert.equal(adapter.state.units, 0)
  assert.equal(adapter.state.reads, 2)
  // A failed later reading that names API key billing is skipped_auth too, not an error.
  adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } })
  const ok = adapter.readMeter
  adapter.readMeter = async () => (adapter.state.reads === 0 ? ok() : { ok: false, billing: 'api_key', error: 'the harness uses an API key' })
  r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'skipped_auth')
  assert.equal(r.status_detail, 'the harness reports billing as api_key, not the subscription: the harness uses an API key')
  assert.equal(adapter.state.units, 0)
})

test('a meter probe billed to an API key during the run stops it, flags it and skips the final reading', async () => {
  const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, probePp: 0 })
  const run = adapter.runUnit
  adapter.runUnit = async a => {
    const u = await run(a)
    if (adapter.state.units === 2) adapter.state.probeBilling = 'api_key'
    return u
  }
  const r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'partial')
  assert.equal(r.status_detail, 'a meter probe was billed as api_key, not to the subscription')
  assert.ok(r.flags.includes('not_subscription_billing'))
  assert.equal(adapter.state.units, 2)
  // Two idle readings and one after each unit: no final reading.
  assert.equal(adapter.state.reads, 4)
  assert.ok(!r.events.some(e => e.type === 'meter' && e.note === 'final'))
})

test('paid overage switched on at a later idle reading keeps the run from starting, unless the account accepts it', async () => {
  const showOnSecond = (adapter, field) => {
    const orig = adapter.readMeter
    adapter.readMeter = async () => {
      const m = await orig()
      if (adapter.state.reads === 2) m[field] = true
      return m
    }
    return adapter
  }
  let adapter = showOnSecond(createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } }), 'overage_enabled')
  let r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'skipped_near_limit')
  assert.match(r.status_detail, /paid overage is switched on for this account/)
  assert.ok(r.flags.includes('overage_enabled'))
  assert.equal(adapter.state.units, 0)
  adapter = showOnSecond(createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } }), 'overage_enabled')
  r = await go(account({ filler: 'none', allow_overage_enabled: true }), adapter)
  assert.ok(['ok', 'partial'].includes(r.status), r.status_detail)
  assert.ok(r.flags.includes('overage_enabled'))
  assert.equal(adapter.state.units, 6)
  // Paid overage in use on a later idle reading stops the run the same way as on the first.
  adapter = showOnSecond(createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } }), 'overage')
  r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'skipped_near_limit')
  assert.equal(r.status_detail, 'paid overage is in use on this account')
  assert.ok(r.flags.includes('overage_in_use'))
  assert.equal(adapter.state.units, 0)
})

test('paid overage switched on during the run stops it, unless the account accepts it', async () => {
  const switchOnAfterTwo = adapter => {
    const run = adapter.runUnit
    adapter.runUnit = async a => {
      const u = await run(a)
      if (adapter.state.units === 2) adapter.state.overageEnabled = true
      return u
    }
    return adapter
  }
  let adapter = switchOnAfterTwo(createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } }))
  let r = await go(account({ filler: 'none' }), adapter)
  assert.equal(r.status, 'partial')
  assert.match(r.status_detail, /paid overage was switched on during the run/)
  assert.ok(r.flags.includes('overage_enabled'))
  assert.equal(adapter.state.units, 2)
  adapter = switchOnAfterTwo(createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 } }))
  r = await go(account({ filler: 'none', allow_overage_enabled: true }), adapter)
  assert.equal(r.status, 'ok', r.status_detail)
  assert.ok(r.flags.includes('overage_enabled'))
  assert.equal(adapter.state.units, 6)
})

test('rotation helpers', () => {
  assert.deepEqual(rotate([1, 2, 3], 1), [2, 3, 1])
  assert.deepEqual(rotate([1, 2, 3], 4), [2, 3, 1])
  assert.deepEqual(rotate([], 4), [])
  assert.equal(weekIndex(new Date('1970-01-08T00:00:00Z')), 1)
})

test('a task of the repeated model that keeps failing does not keep the run from stopping at the precision target', async () => {
  // Every "feature" unit of the small model fails with its tokens reported, so the model
  // never completes a suite. Two tries of every task are enough to stop.
  for (const step of [0.01, 0.1]) {
    const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, step, offsetPp: 0.03, jitter: 0.2, seed: 3 })
    const runUnit = adapter.runUnit.bind(adapter)
    adapter.runUnit = async a => {
      const r = await runUnit(a)
      return a.cell.model === 'sim-small' && /feature/.test(a.prompt) ? { ...r, ok: false, error: 'simulated task failure' } : r
    }
    const r = await go(account({ filler: SMALL, budget: { max_pp: { session: 100 } } }), adapter)
    assert.equal(r.status_detail, 'precision target reached', `step ${step}`)
    const small = r.events.filter(e => e.type === 'unit' && e.cell.model === 'sim-small')
    assert.equal(small.length, 2 * simWorkload.SUITE.length, `step ${step}`)
  }
})

test('one failed try of a task does not let the run stop before two good tries of it', async () => {
  // Only the first "feature" unit of the small model fails (a time-out). One more try gives
  // the second complete suite, so the run must not stop at one.
  for (const step of [0.01, 0.1]) {
    const adapter = createSimAdapter({ rates: { 'sim-small': 2, 'sim-large': 4 }, step, offsetPp: 0.03, jitter: 0.2, seed: 3 })
    const runUnit = adapter.runUnit.bind(adapter)
    let failed = false
    adapter.runUnit = async a => {
      const r = await runUnit(a)
      if (!failed && a.cell.model === 'sim-small' && /feature/.test(a.prompt)) {
        failed = true
        return { ...r, ok: false, error: 'timed out' }
      }
      return r
    }
    const r = await go(account({ filler: SMALL, budget: { max_pp: { session: 100 } } }), adapter)
    const good = r.events.filter(e => e.type === 'unit' && e.role !== 'meter_probe' && e.cell.model === 'sim-small' && e.ok)
    for (const t of simWorkload.SUITE) assert.ok(good.filter(e => e.task === t).length >= 2, `step ${step} task ${t}: ${r.status_detail}`)
  }
})
