import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeResult, poolRuns, summarize, primaryWindow, bindingKind, PERIODS_PER_MONTH } from '../shared/analyze.mjs'
import { validateResult, SCHEMA_VERSION, PROTOCOL_VERSION } from '../shared/schema.mjs'
import { emptyUsage } from '../shared/cost.mjs'

// Every test model costs $1 per million input tokens, so a unit of `usd` dollars is
// usd * 1e6 input tokens and the true cost is known exactly.
const PRICING = {
  schema_version: 1,
  currency: 'USD',
  unit: 'per_million_tokens',
  models: ['p1', 'p2', 'probe'].map(model => ({ vendor: 'tv', model, prices: { input: 1, output: 1 }, source_url: 'https://example.invalid/p', retrieved: '2026-01-01' })),
}

const PLANS = {
  schema_version: 1,
  plans: [
    { id: 'tv/base', vendor: 'tv', name: 'Base', price_usd_month: 20, claims: [], source_url: 'https://example.invalid/plans', retrieved: '2026-01-01' },
    {
      id: 'tv/big',
      vendor: 'tv',
      name: 'Big',
      price_usd_month: 100,
      claims: [
        { relative_to: 'tv/base', window_kind: 'weekly', multiple: 5, quote: '5x usage every week', source_url: 'https://example.invalid/plans' },
        { relative_to: 'tv/base', window_kind: 'session', multiple: 5, quote: '5x usage every session', source_url: 'https://example.invalid/plans' },
      ],
      source_url: 'https://example.invalid/plans',
      retrieved: '2026-01-01',
    },
  ],
}

function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

const tokensFor = usd => Math.round(usd * 1e6)
const usageOf = (model, usd) => ({ [model]: { ...emptyUsage(), input: tokensFor(usd) } })

/**
 * Builds a result timeline from a simulated meter. Each meter definition has a true slope
 * `s` (points per dollar of own cost), a display step `q` and a display offset.
 */
class Sim {
  constructor({ meters, start = '2026-12-20T03:00:00Z', submitter = 'tester', account = 'acct-a', plan = 'tv/base', adapter = 'sim', surface = 'cli', status = 'ok', runSuffix = '' }) {
    this.x = 0
    this.t = Date.parse(start)
    this.startIso = start
    this.events = []
    this.meters = meters.map(m => ({ q: 1, offset: 0.37, startPp: 10, resetsAt: '2026-12-27T00:00:00Z', foreign: 0, base: 0, ...m }))
    this.meta = { submitter, account, plan, adapter, surface, status, runSuffix }
  }
  stamp() {
    const at = new Date(this.t).toISOString().replace(/\.\d{3}Z$/, 'Z')
    this.t += 60_000
    return at
  }
  unit({ model = 'p1', effort = 'low', task = 't1', role = 'suite', usd = 0.1, usage, ok = true } = {}) {
    this.x += usd
    this.events.push({
      type: 'unit',
      at: this.stamp(),
      role,
      cell: { model, effort },
      task,
      duration_ms: 1000,
      ok,
      usage_by_model: usage !== undefined ? usage : usageOf(model, usd),
    })
    return this
  }
  probe(usd = 0.01) {
    return this.unit({ model: 'probe', effort: null, task: 'meter_probe', role: 'meter_probe', usd })
  }
  truePp(m) {
    return m.startPp + m.s * (this.x - m.base) + m.foreign
  }
  meter() {
    const windows = this.meters.map(m => {
      const d = Math.round(Math.floor((this.truePp(m) + m.offset) / m.q) * m.q * 1e6) / 1e6
      const w = { id: m.id, kind: m.kind ?? m.id, used_pp: d, step_pp: m.q }
      if (m.resetsAt) w.resets_at = m.resetsAt
      if (m.primary) w.primary = true
      if (m.scope) w.scope = m.scope
      return w
    })
    this.events.push({ type: 'meter', at: this.stamp(), source: 'sim', windows })
    return this
  }
  reset(id, resetsAt) {
    const m = this.meters.find(w => w.id === id)
    m.startPp = 0
    m.base = this.x
    m.foreign = 0
    m.resetsAt = resetsAt
    return this
  }
  addForeign(id, pp) {
    this.meters.find(w => w.id === id).foreign += pp
    return this
  }
  result() {
    const { submitter, account, plan, adapter, surface, status, runSuffix } = this.meta
    const r = {
      schema_version: SCHEMA_VERSION,
      protocol_version: PROTOCOL_VERSION,
      run_id: `${this.startIso.replace(/[-:]/g, '')}-${account}${runSuffix}`,
      kind: 'scheduled',
      status,
      submitter,
      account: { id: account, plan, vendor: 'tv' },
      harness: { adapter, surface, version: '1.0.0', os: 'win32', bench_version: '0.0.0' },
      started_at: this.startIso,
      finished_at: new Date(this.t).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      events: this.events.map((e, i) => ({ seq: i, ...e })),
      flags: [],
    }
    assert.deepEqual(validateResult(r), [])
    return r
  }
}

const contains = (w, truth, label = '') => {
  assert.ok(w.usd_per_pp.lo <= truth * (1 + 1e-9), `${label} floor ${w.usd_per_pp.lo} is above the truth ${truth}`)
  assert.ok(w.usd_per_pp.hi == null || w.usd_per_pp.hi >= truth * (1 - 1e-9), `${label} ceiling ${w.usd_per_pp.hi} is below the truth ${truth}`)
}

test('random timelines: the floor is never above the truth and the interval contains it', () => {
  const r = rng(7)
  for (let trial = 0; trial < 150; trial++) {
    const s = 0.5 + r() * 20
    const q = [1, 0.1, 0.5][trial % 3]
    const sim = new Sim({ meters: [{ id: 'weekly', s, q, offset: r() * q, startPp: r() * 30, primary: true }] })
    sim.probe(r() * 0.01).meter()
    const n = 1 + Math.floor(r() * 25)
    for (let i = 0; i < n; i++) {
      sim.unit({ usd: 0.005 + r() * 0.2, model: i % 2 ? 'p1' : 'p2' })
      if (r() < 0.8) sim.probe(r() * 0.01).meter()
    }
    sim.probe(0.002).meter()
    const a = analyzeResult(sim.result(), PRICING)
    const w = a.windows.weekly
    assert.equal(w.consistent, true, `trial ${trial}`)
    contains(w, 1 / s, `trial ${trial}`)
    if (w.bounded) {
      assert.ok(w.usd_per_pp.lo <= w.usd_per_pp.mid && w.usd_per_pp.mid <= w.usd_per_pp.hi)
      assert.ok(Math.abs(w.window_value_usd.mid - w.usd_per_pp.mid * 100) < 1e-9)
    }
    assert.equal(w.window_value_usd.lo, w.usd_per_pp.lo * 100)
  }
})

test('a tight run recovers the true rate, and its numbers add up', () => {
  const s = 10 // 0.1 USD per point
  const sim = new Sim({ meters: [{ id: 'weekly', s, q: 0.1, offset: 0.03, primary: true }] })
  sim.meter()
  for (let i = 0; i < 20; i++) sim.unit({ usd: 0.1 }).meter()
  const a = analyzeResult(sim.result(), PRICING)
  const w = a.windows.weekly
  assert.ok(w.bounded)
  contains(w, 0.1)
  assert.ok(w.rel_half_width < 0.02)
  assert.ok(Math.abs(a.cost.usd - 2) < 1e-9)
  assert.equal(a.cost.complete, true)
  assert.equal(a.n_units, 20)
  assert.equal(a.n_readings, 21)
  assert.ok(Math.abs(w.cost_spanned_usd - 2) < 1e-9)
  assert.ok(Math.abs(w.delta_pp - (w.end_pp - w.start_pp)) < 1e-9)
  assert.ok(Math.abs(w.delta_pp - 20) <= 0.1 + 1e-9)
  assert.equal(w.segments, 1)
  assert.equal(w.n_readings, 21)
  assert.equal(bindingKind(a), 'weekly')
  assert.equal(primaryWindow(a, 'weekly').id, 'weekly')
})

test('outside usage mid-run never raises the floor above the truth', () => {
  const r = rng(11)
  for (let trial = 0; trial < 100; trial++) {
    const s = 2 + r() * 10
    const sim = new Sim({ meters: [{ id: 'weekly', s, q: [1, 0.1][trial % 2], offset: r(), primary: true }] })
    sim.meter()
    for (let i = 0; i < 12; i++) {
      if (r() < 0.3) sim.addForeign('weekly', r() * 3)
      sim.unit({ usd: 0.05 + r() * 0.2 }).meter()
    }
    const a = analyzeResult(sim.result(), PRICING)
    const w = a.windows.weekly
    assert.ok(w.usd_per_pp.lo <= (1 / s) * (1 + 1e-9), `trial ${trial}: floor ${w.usd_per_pp.lo} > truth ${1 / s}`)
    if (!w.consistent) assert.ok(a.flags.includes('inconsistent:weekly'))
    const p = poolRuns([a], 'weekly')
    if (p) assert.ok(p.floor_usd_per_pp <= (1 / s) * (1 + 1e-9), `trial ${trial}: pooled floor above the truth`)
  }
})

test('a window reset mid-run splits the segments and does not leak across them', () => {
  const s = 10
  const sim = new Sim({ meters: [{ id: 'weekly', s, q: 1, offset: 0.2, startPp: 40, primary: true }] })
  sim.meter()
  for (let i = 0; i < 6; i++) sim.unit({ usd: 0.15 }).meter()
  sim.unit({ usd: 0.15 })
  sim.reset('weekly', '2027-01-03T00:00:00Z')
  sim.unit({ usd: 0.15 }).meter()
  for (let i = 0; i < 6; i++) sim.unit({ usd: 0.15 }).meter()
  const a = analyzeResult(sim.result(), PRICING)
  const w = a.windows.weekly
  assert.equal(w.segments, 2)
  assert.ok(a.flags.includes('window_reset_midrun:weekly'))
  assert.ok(w.consistent, 'each segment is consistent on its own')
  contains(w, 0.1)
  // The cost between the last reading before the reset and the first after it belongs to no segment.
  assert.ok(Math.abs(w.cost_spanned_usd - 1.8) < 1e-9, String(w.cost_spanned_usd))
  assert.ok(w.delta_pp > 0)
  // Units whose before/after readings straddle the reset are left out of the observed movement.
  const t = a.cells[0].tasks[0]
  assert.equal(t.observed_pp_per_unit.weekly.n, 12)
  assert.ok(t.observed_pp_per_unit.weekly.mean > 0)
})

test('a falling display without reset times also splits, and is not counted as negative movement', () => {
  const sim = new Sim({ meters: [{ id: 'weekly', s: 10, q: 1, offset: 0.5, startPp: 50, resetsAt: null, primary: true }] })
  sim.meter()
  for (let i = 0; i < 5; i++) sim.unit({ usd: 0.2 }).meter()
  sim.reset('weekly', null)
  for (let i = 0; i < 5; i++) sim.unit({ usd: 0.2 }).meter()
  const a = analyzeResult(sim.result(), PRICING)
  const w = a.windows.weekly
  assert.equal(w.segments, 2)
  assert.ok(w.consistent)
  contains(w, 0.1)
  const obs = a.cells[0].tasks[0].observed_pp_per_unit.weekly
  assert.equal(obs.n, 9, 'the unit across the drop is left out')
  assert.ok(Math.abs(obs.mean - 2) < 0.5, `mean movement ${obs.mean} should be near 2 points`)
})

test('meter_probe units count as own usage', () => {
  // Probes cost as much as the units, so leaving them out would put the truth outside the interval.
  const s = 10
  const sim = new Sim({ meters: [{ id: 'weekly', s, q: 0.1, offset: 0.01, primary: true }] })
  sim.probe(0.1).meter()
  for (let i = 0; i < 10; i++) sim.unit({ usd: 0.1 }).probe(0.1).meter()
  const a = analyzeResult(sim.result(), PRICING)
  assert.ok(Math.abs(a.cost.usd - 2.1) < 1e-9)
  assert.equal(a.n_units, 21)
  contains(a.windows.weekly, 0.1)
  assert.ok(a.windows.weekly.bounded)
  // Probes are not a cell of their own.
  assert.deepEqual(a.cells.map(c => c.model), ['p1'])
  assert.equal(a.cells[0].n_units, 10)
  // The per-cell interval counts the probes inside the block as well.
  const ci = a.cells[0].windows.weekly.cell_interval
  assert.ok(ci.consistent)
  assert.ok(ci.usd_per_pp.lo <= 0.1 + 1e-9 && ci.usd_per_pp.hi >= 0.1 - 1e-9)
})

test('per-cell blocks: each contiguous run of one cell gets its own readings', () => {
  const s = 5
  const sim = new Sim({ meters: [{ id: 'weekly', s, q: 0.1, offset: 0.04, primary: true }] })
  sim.meter()
  for (const task of ['t1', 't2', 't3']) sim.unit({ model: 'p1', effort: 'low', task, usd: 0.2 }).meter()
  for (const task of ['t1', 't2', 't3']) sim.unit({ model: 'p2', effort: 'high', task, usd: 0.6 }).meter()
  for (const task of ['t1', 't2', 't3']) sim.unit({ model: 'p1', effort: 'low', task, usd: 0.2 }).meter()
  const a = analyzeResult(sim.result(), PRICING)
  assert.equal(a.cells.length, 2)
  const c1 = a.cells.find(c => c.model === 'p1')
  const c2 = a.cells.find(c => c.model === 'p2')
  assert.equal(c1.n_units, 6)
  assert.equal(c1.suites_complete, 2)
  assert.equal(c2.suites_complete, 1)
  assert.ok(Math.abs(c1.suite_usd - 0.6) < 1e-9)
  assert.ok(Math.abs(c2.suite_usd - 1.8) < 1e-9)
  assert.equal(c1.usage.p1.input, tokensFor(0.2) * 6)
  for (const c of [c1, c2]) {
    const trueSuitePp = c.suite_usd * s
    const d = c.windows.weekly.pp_per_suite_direct
    assert.ok(d, 'direct figure exists')
    assert.ok(d.lo <= trueSuitePp + 1e-9 && d.hi >= trueSuitePp - 1e-9, `${c.model}: ${d.lo}..${d.hi} vs ${trueSuitePp}`)
    const g = c.windows.weekly.pp_per_suite_derived
    assert.ok(g.lo <= trueSuitePp + 1e-9 && g.hi >= trueSuitePp - 1e-9)
    // Three readings per block of p1 (two blocks) give six readings; p2 has four.
    assert.equal(c.windows.weekly.cell_interval.n_readings, c === c1 ? 8 : 4)
  }
  const t = c1.tasks.find(x => x.task === 't2')
  assert.equal(t.n, 2)
  assert.ok(Math.abs(t.mean_usd - 0.2) < 1e-9)
  assert.ok(Math.abs(t.observed_pp_per_unit.weekly.mean - 1) <= 0.1 + 1e-9)
})

test('units with usage_by_model null leave the cost incomplete and are flagged', () => {
  const sim = new Sim({ meters: [{ id: 'weekly', s: 10, q: 1, primary: true }] })
  sim.meter()
  sim.unit({ role: 'desktop', usage: null, usd: 0.3 }).meter()
  sim.meter()
  const a = analyzeResult(sim.result(), PRICING)
  assert.ok(a.flags.includes('no_token_report'))
  assert.ok(a.flags.includes('cost_incomplete'))
  assert.equal(a.cost.complete, false)
  assert.equal(a.cost.usd, 0)
  assert.equal(a.cells[0].suite_usd, null)
  assert.equal(a.cells[0].tasks[0].mean_usd, null)
  assert.equal(poolRuns([a], 'weekly'), null, 'an incomplete run is never pooled')
})

test('an unpriced model sets cost_incomplete and is not priced by guesswork', () => {
  const sim = new Sim({ meters: [{ id: 'weekly', s: 10, q: 1, primary: true }] })
  sim.meter()
  sim.unit({ model: 'p1', usd: 0.2 }).meter()
  sim.unit({ model: 'mystery', usd: 0.2 }).meter()
  const a = analyzeResult(sim.result(), PRICING)
  assert.ok(a.flags.includes('cost_incomplete'))
  assert.ok(a.flags.includes('unpriced_model'))
  assert.equal(a.cost.complete, false)
  assert.ok(Math.abs(a.cost.usd - 0.2) < 1e-9, 'only the priced unit is counted')
  assert.equal(a.cells.find(c => c.model === 'mystery').suite_usd, 0, 'the priced part of the unpriced unit is zero')
  assert.equal(poolRuns([a], 'weekly'), null)
})

test('billing and overage on units are flagged', () => {
  const sim = new Sim({ meters: [{ id: 'weekly', s: 10, q: 1, primary: true }] })
  sim.meter().unit().meter()
  const r = sim.result()
  r.events[1].billing = 'api_key'
  r.events[1].overage = true
  const a = analyzeResult(r, PRICING)
  assert.ok(a.flags.includes('not_subscription_billing'))
  assert.ok(a.flags.includes('overage_in_use'))
  r.events[1].billing = 'unknown'
  r.events[1].overage = false
  const b = analyzeResult(r, PRICING)
  assert.ok(!b.flags.includes('not_subscription_billing'))
  assert.ok(!b.flags.includes('overage_in_use'))
})

function fakeAnalysis(id, w, complete = true) {
  return { run_id: id, cost: { complete }, windows: { weekly: { consistent: true, usd_per_pp: { lo: 0, mid: null, hi: null }, edge: null, ...w } } }
}

test('poolRuns arithmetic', () => {
  const edge = (cost, steps, variance) => ({ cost_usd: cost, steps_pp: steps, variance_usd2: variance })
  const runs = [
    fakeAnalysis('r1', { usd_per_pp: { lo: 0.4, mid: 0.5, hi: 0.6 }, edge: edge(1, 2, 0.01) }),
    fakeAnalysis('r2', { usd_per_pp: { lo: 0.45, mid: null, hi: null }, edge: edge(3, 4, 0.04) }),
    fakeAnalysis('r3', { usd_per_pp: { lo: 9, mid: null, hi: null }, edge: edge(9, 1, 0), consistent: false }),
    fakeAnalysis('r4', { usd_per_pp: { lo: 9, mid: null, hi: null }, edge: edge(9, 1, 0) }, false),
    { run_id: 'r5', cost: { complete: true }, windows: {} },
    fakeAnalysis('r6', { usd_per_pp: { lo: 0.3, mid: 0.5, hi: 0.7 }, edge: null }),
  ]
  const p = poolRuns(runs, 'weekly')
  assert.deepEqual(p.run_ids, ['r1', 'r2', 'r6'], 'inconsistent and incomplete runs are left out')
  assert.equal(p.n_runs, 3)
  assert.equal(p.n_runs_with_steps, 2)
  assert.equal(p.sum_cost_usd, 4)
  assert.equal(p.sum_steps_pp, 6)
  assert.ok(Math.abs(p.usd_per_pp - 4 / 6) < 1e-12)
  assert.ok(Math.abs(p.rel_error_1sigma - Math.sqrt(0.05) / 4) < 1e-12)
  // Hard bounds intersect: the largest floor and the smallest ceiling.
  assert.equal(p.floor_usd_per_pp, 0.45)
  assert.equal(p.ceiling_usd_per_pp, 0.6)
  assert.equal(p.runs_agree, true)
  const apart = poolRuns([runs[0], fakeAnalysis('r7', { usd_per_pp: { lo: 0.7, mid: 0.75, hi: 0.8 } })], 'weekly')
  assert.equal(apart.runs_agree, false, 'bounds that do not overlap are reported')
  assert.equal(poolRuns([runs[2], runs[3]], 'weekly'), null)
  const flat = poolRuns([fakeAnalysis('r8', { usd_per_pp: { lo: 0.2, mid: null, hi: null } })], 'weekly')
  assert.equal(flat.usd_per_pp, null)
  assert.equal(flat.rel_error_1sigma, null)
  assert.equal(flat.floor_usd_per_pp, 0.2)
  assert.equal(flat.ceiling_usd_per_pp, null)
})

/** One run on one plan whose weekly window has a known cost per point. */
function planRun({ usdPerPp, plan, start, submitter = 'alice', account, adapter = 'sim', surface = 'cli', units = 20, usd = 0.1, q = 0.1, offset = 0.05, session = null, status = 'ok' }) {
  const meters = [{ id: 'weekly', kind: 'weekly', s: 1 / usdPerPp, q, offset, primary: true }]
  if (session) meters.push({ id: 'session', kind: 'session', s: 1 / session, q, offset, startPp: 0, resetsAt: '2026-12-20T08:00:00Z' })
  const sim = new Sim({ meters, start, submitter, account: account ?? `${plan.split('/')[1]}-${submitter}`, plan, adapter, surface, status })
  sim.meter()
  for (let i = 0; i < units; i++) sim.unit({ usd }).meter()
  return sim.result()
}

test('summarize: value of the plan from the binding window and PERIODS_PER_MONTH', () => {
  const runs = [
    planRun({ usdPerPp: 0.1, plan: 'tv/base', start: '2026-12-01T03:00:00Z' }),
    planRun({ usdPerPp: 0.1, plan: 'tv/base', start: '2026-12-08T03:00:00Z', offset: 0.07 }),
  ]
  const out = summarize(runs, PRICING, PLANS)
  assert.equal(out.n_results, 2)
  assert.equal(out.series.length, 1)
  const s = out.series[0]
  assert.equal(s.key, 'alice/base-alice/sim/cli')
  assert.equal(s.plan_id, 'tv/base')
  assert.equal(s.plan_known, true)
  assert.equal(s.latest_run_id, runs[1].run_id)
  const latest = analyzeResult(runs[1], PRICING).windows.weekly
  const per = PERIODS_PER_MONTH.weekly
  assert.ok(Math.abs(per - 365.25 / 7 / 12) < 1e-12)
  const v = s.value
  assert.equal(v.window_id, 'weekly')
  assert.equal(v.window_kind, 'weekly')
  assert.equal(v.periods_per_month, per)
  assert.equal(v.price_usd_month, 20)
  for (const k of ['lo', 'mid', 'hi']) {
    assert.ok(Math.abs(v.latest_monthly_usd[k] - latest.usd_per_pp[k] * 100 * per) < 1e-9, k)
    assert.ok(Math.abs(v.latest_multiple[k] - (latest.usd_per_pp[k] * 100 * per) / 20) < 1e-9, k)
  }
  // The true value: 0.1 USD per point, 100 points a week.
  const trueMonthly = 0.1 * 100 * per
  assert.ok(v.latest_monthly_usd.lo <= trueMonthly && v.latest_monthly_usd.hi >= trueMonthly)
  const p = s.pooled.weekly
  assert.equal(p.n_runs, 2)
  assert.ok(Math.abs(v.pooled_monthly_usd - p.usd_per_pp * 100 * per) < 1e-9)
  assert.ok(Math.abs(v.pooled_multiple - (p.usd_per_pp * 100 * per) / 20) < 1e-9)
  assert.ok(Math.abs(v.pooled_monthly_usd - trueMonthly) / trueMonthly < 0.02)
})

test('summarize: an unknown plan has no value, and only usable runs are latest', () => {
  const ok = planRun({ usdPerPp: 0.1, plan: 'tv/none', start: '2026-12-01T03:00:00Z' })
  const out = summarize([ok], PRICING, PLANS)
  assert.equal(out.series[0].plan_known, false)
  assert.equal(out.series[0].value, null)
  const bad = planRun({ usdPerPp: 0.1, plan: 'tv/base', start: '2026-12-09T03:00:00Z', status: 'error' })
  const good = planRun({ usdPerPp: 0.1, plan: 'tv/base', start: '2026-12-02T03:00:00Z' })
  const s2 = summarize([bad, good], PRICING, PLANS).series[0]
  assert.equal(s2.latest_run_id, good.run_id)
  assert.equal(s2.runs.length, 2)
})

test('summarize: series are keyed by submitter, account, adapter and surface', () => {
  const base = { usdPerPp: 0.1, plan: 'tv/base', start: '2026-12-01T03:00:00Z', units: 3 }
  const runs = [
    planRun({ ...base, submitter: 'alice', account: 'a1' }),
    planRun({ ...base, submitter: 'bob', account: 'a1' }),
    planRun({ ...base, submitter: 'alice', account: 'a2' }),
    planRun({ ...base, submitter: 'alice', account: 'a1', adapter: 'other' }),
    planRun({ ...base, submitter: 'alice', account: 'a1', surface: 'ide' }),
    planRun({ ...base, submitter: 'alice', account: 'a1', start: '2026-12-08T03:00:00Z' }),
  ]
  const keys = summarize(runs, PRICING, PLANS).series.map(s => s.key).sort()
  assert.deepEqual(keys, ['alice/a1/other/cli', 'alice/a1/sim/cli', 'alice/a1/sim/ide', 'alice/a2/sim/cli', 'bob/a1/sim/cli'])
  const s = summarize(runs, PRICING, PLANS).series.find(x => x.key === 'alice/a1/sim/cli')
  assert.equal(s.runs.length, 2)
})

test('summarize: pooling uses only the trailing runs on the latest plan', () => {
  const runs = []
  for (let i = 0; i < 4; i++) runs.push(planRun({ usdPerPp: 0.1, plan: 'tv/base', account: 'a1', start: `2026-11-0${i + 1}T03:00:00Z` }))
  runs.push(planRun({ usdPerPp: 0.5, plan: 'tv/big', account: 'a1', start: '2026-12-01T03:00:00Z' }))
  runs.push(planRun({ usdPerPp: 0.5, plan: 'tv/big', account: 'a1', start: '2026-12-02T03:00:00Z' }))
  runs.push(planRun({ usdPerPp: 0.5, plan: 'tv/big', account: 'a1', start: '2026-12-03T03:00:00Z' }))
  const s = summarize(runs, PRICING, PLANS, { poolSize: 2 }).series[0]
  assert.equal(s.plan_id, 'tv/big')
  assert.deepEqual(s.pooled.weekly.run_ids, [runs[5].run_id, runs[6].run_id])
})

function tierCase(trueRatio, opts = {}) {
  const baseUsdPerPp = 0.1
  const runs = [
    planRun({ usdPerPp: baseUsdPerPp, plan: 'tv/base', start: '2026-12-01T03:00:00Z', ...opts.base }),
    planRun({ usdPerPp: baseUsdPerPp * trueRatio, plan: 'tv/big', start: '2026-12-02T03:00:00Z', ...opts.big }),
  ]
  const out = summarize(runs, PRICING, PLANS)
  return out.tier_checks.filter(t => t.window_kind === 'weekly')
}

test('tier checks: verdicts from simulated plans whose true ratio is known', () => {
  const cases = [
    [5, 'consistent_with_claim'],
    [2, 'below_claim'],
    [10, 'above_claim'],
  ]
  for (const [ratio, verdict] of cases) {
    const rows = tierCase(ratio)
    assert.equal(rows.length, 1)
    const row = rows[0]
    assert.equal(row.verdict, verdict, `true ratio ${ratio}`)
    assert.equal(row.claimed_multiple, 5)
    assert.equal(row.plan_id, 'tv/big')
    assert.equal(row.base_plan_id, 'tv/base')
    assert.ok(row.latest.lo <= ratio * (1 + 1e-9) && row.latest.hi >= ratio * (1 - 1e-9), `ratio ${ratio} in ${row.latest.lo}..${row.latest.hi}`)
    assert.ok(Math.abs(row.pooled.ratio - ratio) / ratio < 0.1)
    assert.deepEqual(row.pooled.n_runs, [1, 1])
    assert.equal(row.days_apart, 1)
  }
})

test('tier checks: a big plan whose meter barely moved is not yet bounded', () => {
  const rows = tierCase(5, { big: { units: 2, usd: 0.01 } })
  assert.equal(rows[0].verdict, 'not_yet_bounded')
  assert.equal(rows[0].latest.hi, null)
})

test('tier checks: a missing window kind and an inconsistent run are reported as such', () => {
  const all = summarize(
    [planRun({ usdPerPp: 0.1, plan: 'tv/base', start: '2026-12-01T03:00:00Z' }), planRun({ usdPerPp: 0.5, plan: 'tv/big', start: '2026-12-02T03:00:00Z' })],
    PRICING,
    PLANS,
  ).tier_checks
  assert.equal(all.find(t => t.window_kind === 'session').verdict, 'plan_has_no_such_window')
  const withSession = summarize(
    [planRun({ usdPerPp: 0.1, plan: 'tv/base', start: '2026-12-01T03:00:00Z' }), planRun({ usdPerPp: 0.5, session: 0.05, plan: 'tv/big', start: '2026-12-02T03:00:00Z' })],
    PRICING,
    PLANS,
  ).tier_checks
  assert.equal(withSession.find(t => t.window_kind === 'session').verdict, 'base_has_no_such_window')

  const base = planRun({ usdPerPp: 0.1, plan: 'tv/base', start: '2026-12-01T03:00:00Z' })
  const big = planRun({ usdPerPp: 0.5, plan: 'tv/big', start: '2026-12-02T03:00:00Z' })
  // The meter moves with no own cost in between: no straight line fits.
  const last = big.events[big.events.length - 1]
  big.events.push({ ...structuredClone(last), seq: last.seq + 1 })
  big.events[big.events.length - 1].windows[0].used_pp += 3
  const rows = summarize([base, big], PRICING, PLANS).tier_checks.filter(t => t.window_kind === 'weekly')
  assert.equal(rows[0].verdict, 'inconsistent_run')
})

test('tier checks compare only like with like (same submitter, adapter and surface)', () => {
  const runs = [
    planRun({ usdPerPp: 0.1, plan: 'tv/base', start: '2026-12-01T03:00:00Z', submitter: 'alice' }),
    planRun({ usdPerPp: 0.5, plan: 'tv/big', start: '2026-12-02T03:00:00Z', submitter: 'bob' }),
    planRun({ usdPerPp: 0.5, plan: 'tv/big', start: '2026-12-02T03:00:00Z', submitter: 'alice', surface: 'ide' }),
  ]
  assert.deepEqual(summarize(runs, PRICING, PLANS).tier_checks, [])
})

// The runner stops a run as soon as the displayed weekly movement reaches its budget. The
// last reading is then just past a display step while the first one is at a random place
// between steps, so first-to-last displayed movement overstates the true movement by about
// half a step (25% at a 2-point budget). Pooling therefore counts only step to step.
test('poolRuns is close to unbiased when every run stops at its displayed budget', () => {
  const r = rng(99)
  const truth = 0.5 // USD per point
  const analyses = []
  for (let i = 0; i < 300; i++) {
    const sim = new Sim({ meters: [{ id: 'weekly', s: 1 / truth, q: 1, offset: r(), startPp: 10, primary: true }], start: '2026-12-01T00:00:00Z', runSuffix: `-${i}` })
    sim.meter()
    const first = sim.events[0].windows[0].used_pp
    for (let n = 0; n < 200; n++) {
      sim.unit({ usd: 0.05 }).meter()
      if (sim.events[sim.events.length - 1].windows[0].used_pp - first >= 2) break
    }
    analyses.push(analyzeResult(sim.result(), PRICING))
  }
  const p = poolRuns(analyses, 'weekly')
  const bias = p.usd_per_pp / truth - 1
  assert.ok(Math.abs(bias) < 0.05, `pooled ${p.usd_per_pp} vs truth ${truth}: bias ${(bias * 100).toFixed(1)}%`)
})

// When one window mixes a one-decimal reading (rounded) with a whole-percent reading (cut
// down), the two displays do not share one offset. With the larger step alone, the true
// slope could fall outside the interval and the floor could exceed the truth.
test('a window that mixes 0.1 and 1 point readings keeps the floor at or below the truth', () => {
  // True cost: 1 USD per point. Reading 1 is one-decimal at 10.96 (shows 11.0); reading 2
  // is whole-percent at 11.99 (shows 11) after 1.03 USD of own work.
  const r = {
    schema_version: SCHEMA_VERSION,
    protocol_version: PROTOCOL_VERSION,
    run_id: '20261220T030000Z-mixed',
    kind: 'scheduled',
    status: 'ok',
    submitter: 'tester',
    account: { id: 'mixed', plan: 'tv/base', vendor: 'tv' },
    harness: { adapter: 'sim', surface: 'cli', version: '1.0.0', os: 'win32', bench_version: '0.0.0' },
    started_at: '2026-12-20T03:00:00Z',
    finished_at: '2026-12-20T03:03:00Z',
    events: [
      { seq: 0, type: 'meter', at: '2026-12-20T03:00:00Z', source: 'fine', windows: [{ id: 'weekly', kind: 'weekly', used_pp: 11, step_pp: 0.1 }] },
      { seq: 1, type: 'unit', at: '2026-12-20T03:01:00Z', role: 'suite', cell: { model: 'p1', effort: null }, task: 't', duration_ms: 1, ok: true, usage_by_model: usageOf('p1', 1.03) },
      { seq: 2, type: 'meter', at: '2026-12-20T03:02:00Z', source: 'coarse', windows: [{ id: 'weekly', kind: 'weekly', used_pp: 11, step_pp: 1 }] },
    ],
    flags: [],
  }
  assert.deepEqual(validateResult(r), [])
  const w = analyzeResult(r, PRICING).windows.weekly
  assert.ok(w.usd_per_pp.lo <= 1, `floor ${w.usd_per_pp.lo} is above the true 1 USD per point`)
  assert.ok(analyzeResult(r, PRICING).flags.includes('mixed_displays:weekly'))
})

test('random timelines with two display sources: the interval still contains the truth', () => {
  const g = rng(5)
  const show = (p, q, mode) => {
    const k = mode === 'round' ? Math.round(p / q) : mode === 'ceil' ? Math.ceil(p / q) : Math.floor(p / q)
    return Math.round(k * q * 1e6) / 1e6
  }
  for (let trial = 0; trial < 300; trial++) {
    const s = 1 + g() * 10
    const modes = [['floor', 'round', 'ceil'][trial % 3], ['round', 'ceil', 'floor'][(trial >> 1) % 3]]
    const sources = [{ name: 'coarse', q: 1, mode: modes[0] }, { name: 'fine', q: 0.1, mode: modes[1] }]
    const sim = new Sim({ meters: [{ id: 'weekly', s, primary: true }] })
    const p0 = 10 + g() * 20
    const events = []
    let x = 0
    const read = () => {
      const src = sources[g() < 0.5 ? 0 : 1]
      events.push({ type: 'meter', at: sim.stamp(), source: src.name, windows: [{ id: 'weekly', kind: 'weekly', used_pp: show(p0 + s * x, src.q, src.mode), step_pp: src.q }] })
    }
    read()
    for (let i = 0; i < 2 + Math.floor(g() * 15); i++) {
      const usd = 0.01 + g() * 0.3
      x += usd
      events.push({ type: 'unit', at: sim.stamp(), role: 'suite', cell: { model: 'p1', effort: null }, task: 't', duration_ms: 1, ok: true, usage_by_model: usageOf('p1', usd) })
      read()
    }
    sim.events = events
    const w = analyzeResult(sim.result(), PRICING).windows.weekly
    assert.ok(w.consistent, `trial ${trial}`)
    contains(w, 1 / s, `trial ${trial}`)
  }
})
