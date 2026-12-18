import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeResult,
  displayStep,
  summarize,
  poolSeries,
  poolCellWindow,
  seriesSegments,
  suiteSize,
  suiteOf,
  mainWindow,
  mainEstimate,
  windowOfKind,
  usable,
  workUnitsOf,
  PERIODS_PER_MONTH,
  POOL_TARGET,
  CHANGE_ODDS,
  RUN_SPREAD,
  WORK_WEIGHTS,
} from '../shared/analyze.mjs'
import { validateResult, SCHEMA_VERSION, PROTOCOL_VERSION } from '../shared/schema.mjs'
import { emptyUsage } from '../shared/cost.mjs'

// Vendor "tv" has price rows: p1 costs $1 and p2 costs $10 per million input tokens.
// Vendor "uv" has no price row at all. The meter in these tests never reads a price: it
// charges each model its own points per work unit, given in `rates`.
const PRICING = {
  schema_version: 1,
  currency: 'USD',
  unit: 'per_million_tokens',
  models: [
    { vendor: 'tv', model: 'p1', prices: { input: 1, output: 5 }, source_url: 'https://example.invalid/p', retrieved: '2026-01-01' },
    { vendor: 'tv', model: 'p2', prices: { input: 10, output: 50 }, source_url: 'https://example.invalid/p', retrieved: '2026-01-01' },
    { vendor: 'tv', model: 'probe', prices: { input: 1, output: 5 }, source_url: 'https://example.invalid/p', retrieved: '2026-01-01' },
  ],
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
      claims: [{ relative_to: 'tv/base', window_kind: 'weekly', multiple: 5, quote: '5x usage every week', source_url: 'https://example.invalid/plans' }],
      source_url: 'https://example.invalid/plans',
      retrieved: '2026-01-01',
    },
    { id: 'uv/one', vendor: 'uv', name: 'One', price_usd_month: 30, claims: [], source_url: 'https://example.invalid/plans', retrieved: '2026-01-01' },
  ],
}

const SUITE = ['t1', 't2', 't3']
// Work of each task in work units (one unit is a million weighted tokens).
const TASK_WORK = { t1: 0.1, t2: 0.3, t3: 0.6 }
const usageOf = (model, wu) => ({ [model]: { ...emptyUsage(), input: Math.round(wu * 1e6) } })

function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

/**
 * Builds a result timeline from a simulated plan. `rates` gives the points of the base
 * meter per work unit for each model. Each meter shows base points times `ratio`, in
 * steps of `q`, with a display offset.
 */
class Sim {
  constructor({ meters, rates = { p1: 1, p2: 10 }, start = '2026-12-20T03:00:00Z', submitter = 'tester', account = 'acct-a', plan = 'tv/base', vendor = 'tv', adapter = 'sim', surface = 'cli', status = 'ok', suite = SUITE, kind = 'scheduled' }) {
    this.pp = 0
    this.foreignPp = 0
    this.t = Date.parse(start)
    this.startIso = start
    this.events = []
    this.rates = rates
    this.meters = (meters ?? [{ id: 'weekly', kind: 'weekly', primary: true }]).map(m => ({ q: 1, offset: 0.37, startPp: 10, resetsAt: '2026-12-27T00:00:00Z', ratio: 1, base: 0, ...m }))
    this.meta = { submitter, account, plan, vendor, adapter, surface, status, suite, kind }
  }
  stamp() {
    const at = new Date(this.t).toISOString().replace(/\.\d{3}Z$/, 'Z')
    this.t += 60_000
    return at
  }
  unit({ model = 'p1', effort = 'low', task = 't1', role = 'suite', wu, usage, ok = true, pp } = {}) {
    const w = wu ?? TASK_WORK[task] ?? 0.1
    this.pp += pp ?? (this.rates[model] ?? 0) * w
    const e = { type: 'unit', at: this.stamp(), role, cell: { model, effort }, task, duration_ms: 1000, ok, usage_by_model: usage !== undefined ? usage : usageOf(model, w) }
    this.events.push(e)
    return this
  }
  suite(model = 'p1', effort = 'low', { read = true, role = 'suite', scale = 1 } = {}) {
    for (const t of this.meta.suite) {
      this.unit({ model, effort, task: t, role, wu: TASK_WORK[t] * scale })
      if (read) this.read()
    }
    return this
  }
  foreign(pp) {
    this.foreignPp += pp
    return this
  }
  show(m) {
    const v = m.startPp + (this.pp + this.foreignPp - m.base) * m.ratio
    return Math.round(m.q * Math.floor((v + m.offset) / m.q + 1e-9) * 1e6) / 1e6
  }
  read({ only, source = 'sim', q } = {}) {
    const windows = this.meters
      .filter(m => !only || only.includes(m.id))
      .map(m => {
        const w = { id: m.id, kind: m.kind, used_pp: this.show(q ? { ...m, q } : m), step_pp: q ?? m.q }
        if (m.resetsAt) w.resets_at = m.resetsAt
        if (m.scope) w.scope = m.scope
        if (m.primary != null) w.primary = m.primary
        if (m.unit) w.unit = m.unit
        return w
      })
    this.events.push({ type: 'meter', at: this.stamp(), windows, source })
    return this
  }
  reset(id, resetsAt) {
    const m = this.meters.find(x => x.id === id)
    m.base = this.pp + this.foreignPp
    m.startPp = 0
    m.resetsAt = resetsAt
    return this
  }
  wait(ms) {
    this.t += ms
    return this
  }
  result() {
    const { submitter, account, plan, vendor, adapter, surface, status, suite, kind } = this.meta
    const r = {
      schema_version: SCHEMA_VERSION,
      protocol_version: PROTOCOL_VERSION,
      run_id: `${this.startIso.replace(/[-:]/g, '')}-${account}-${surface}`,
      kind,
      status,
      submitter,
      account: { id: account, plan, vendor },
      harness: { adapter, surface, version: '1.0.0', os: 'linux', bench_version: '0.0.0+test' },
      started_at: this.startIso,
      finished_at: new Date(this.t).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      workload: { suite },
      events: this.events.map((e, i) => ({ seq: i, ...e })),
      flags: [],
    }
    assert.deepEqual(validateResult(r), [])
    return r
  }
}

const cellOf = (a, model) => a.cells.find(c => c.model === model)

// One run: a suite of p1, then a suite of p2 with repeats until the display moved `steps`.
function standardRun({ start, offset, rates, q = 1, steps = 2, account = 'acct-a', plan = 'tv/base', vendor = 'tv', last = 'p2', seed = 1 }) {
  const rnd = rng(seed)
  const first = last === 'p2' ? 'p1' : 'p2'
  const sim = new Sim({ start, rates, account, plan, vendor, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q, offset, startPp: Math.floor(rnd() * 30) }] })
  sim.read().read()
  sim.suite(first)
  const from = sim.show(sim.meters[0])
  let i = 0
  // Like the runner: the whole suite first, then repeats until the display moved enough.
  while ((i < 3 || sim.show(sim.meters[0]) - from < steps * q - 1e-9) && i < 400) {
    sim.unit({ model: last, task: SUITE[i % 3], role: i < 3 ? 'suite' : 'filler', wu: TASK_WORK[SUITE[i % 3]] * (0.85 + 0.3 * rnd()) }).read()
    i++
  }
  return sim.wait(60_000).read().result()
}

test('work units: fixed weights, the same for every vendor', () => {
  const u = { ...emptyUsage(), input: 1_000_000, cache_read: 1_000_000, cache_write_5m: 1_000_000, output: 1_000_000 }
  assert.ok(Math.abs(workUnitsOf({ any: u }) - (1 + 0.1 + 1.25 + 5)) < 1e-12)
  assert.equal(workUnitsOf({}), 0)
  assert.equal(workUnitsOf(null), 0)
  assert.deepEqual(Object.keys(WORK_WEIGHTS).sort(), ['cache_read', 'cache_write_1h', 'cache_write_5m', 'input', 'output'])
})

test('each cell is measured on its own block of readings, with no price involved', () => {
  // p2 costs ten times p1 per token at list price, and this meter charges it only twice
  // as much. An analysis that spread the movement by list price would be wrong for both.
  const rates = { p1: 2.3, p2: 4.1 }
  const sim = new Sim({ rates, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
  sim.read().read()
  for (let i = 0; i < 3; i++) sim.suite('p1')
  for (let i = 0; i < 3; i++) sim.suite('p2')
  const a = analyzeResult(sim.wait(60_000).read().result(), PRICING)
  const p1 = cellOf(a, 'p1')
  const p2 = cellOf(a, 'p2')
  assert.equal(p1.axis, 'work_units')
  assert.equal(p1.suites_complete, 3)
  assert.ok(Math.abs(p1.suite_work_units - 1.0) < 1e-9)
  assert.ok(Math.abs(p1.suite_usd - 1.0) < 1e-9)
  assert.ok(Math.abs(p2.suite_usd - 10.0) < 1e-9)
  // True points per suite: 2.3 for p1 and 4.1 for p2.
  for (const [c, truth] of [[p1, 2.3], [p2, 4.1]]) {
    const w = c.windows.weekly
    assert.equal(w.status, 'estimate')
    assert.ok(w.pp_per_suite.lo <= truth && truth <= w.pp_per_suite.hi, `${c.model}: ${JSON.stringify(w.pp_per_suite)}`)
    assert.ok(Math.abs(w.pp_per_suite.median / truth - 1) < 0.05)
    assert.ok(w.pp_per_suite_max >= truth)
  }
  assert.deepEqual(a.flags.filter(f => f.startsWith('inconsistent')), [])
  // The run-level window record holds facts only: no rate for the mix of models.
  assert.deepEqual(Object.keys(a.windows.weekly).sort(), ['delta_pp', 'end_pp', 'id', 'kind', 'primary', 'rolling_reset', 'scope', 'segments', 'sources', 'start_pp', 'step_declared_pp', 'step_pp', 'unit'])
  assert.ok(Math.abs(a.windows.weekly.delta_pp - 19.2) <= 0.2)
  assert.equal(a.windows.weekly.step_pp, 0.1)
})

test('a vendor with no price row gets the same headline, no dollar figure and no false alarm', () => {
  const build = vendor => {
    const sim = new Sim({ vendor, account: `acct-${vendor}`, plan: vendor === 'tv' ? 'tv/base' : 'uv/one', rates: { p1: 2 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
    sim.read().read()
    for (let i = 0; i < 4; i++) sim.suite('p1')
    return sim.wait(60_000).read().result()
  }
  const priced = analyzeResult(build('tv'), PRICING)
  const unpriced = analyzeResult(build('uv'), PRICING)
  assert.deepEqual(cellOf(unpriced, 'p1').windows.weekly.pp_per_suite, cellOf(priced, 'p1').windows.weekly.pp_per_suite)
  assert.equal(cellOf(unpriced, 'p1').suite_usd, null)
  assert.ok(unpriced.flags.includes('unpriced_model') && unpriced.flags.includes('cost_incomplete'))
  assert.deepEqual(unpriced.flags.filter(f => f.startsWith('inconsistent')), [])
  // In the summary: the same points per suite and suites per month, null for every dollar field.
  const s = summarize([build('tv'), build('uv')], PRICING, PLANS)
  const a = s.series.find(x => x.vendor === 'tv').cells[0].windows.weekly
  const b = s.series.find(x => x.vendor === 'uv').cells[0].windows.weekly
  assert.deepEqual(b.pp_per_suite, a.pp_per_suite)
  assert.deepEqual(b.value.suites_per_month, a.value.suites_per_month)
  assert.ok(a.value.usd_per_pp.lo > 0 && a.value.multiple.median > 0)
  assert.equal(b.value.usd_per_pp, null)
  assert.equal(b.value.monthly_usd, null)
  assert.equal(b.value.multiple, null)
  assert.ok(b.value.suites_per_plan_usd.median > 0, 'the plan price is known, so suites per plan dollar are too')
  assert.equal(s.series.find(x => x.vendor === 'uv').multiple_range, null)
})

test('a cell that a budget cut short is not a whole suite', () => {
  const sim = new Sim({ rates: { p1: 2, p2: 4 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
  sim.read().read().suite('p1')
  // The run stops after the second task of p2.
  sim.unit({ model: 'p2', task: 't1' }).read().unit({ model: 'p2', task: 't2' }).read()
  const a = analyzeResult(sim.wait(60_000).read().result(), PRICING)
  const p2 = cellOf(a, 'p2')
  assert.equal(p2.suites_complete, 0)
  assert.equal(p2.suite_work_units, null)
  assert.equal(p2.suite_usd, null)
  // The rate per work unit is still measured. Points per suite are not claimed.
  assert.equal(p2.windows.weekly.status, 'estimate')
  assert.ok(p2.windows.weekly.slope.lo <= 4 && 4 <= p2.windows.weekly.slope.hi)
  assert.equal(p2.windows.weekly.pp_per_suite, null)
  assert.equal(cellOf(a, 'p1').suites_complete, 1)
})

test('suiteSize: failed units do not count, and one run of each task gives no spread', () => {
  const s = (task, wu, ok = true) => ({ task, ok, c: [wu * 1e6, 0, 0, 0, 0], usd: wu, usdAsReported: wu, tokens: wu * 1e6, priced: true })
  const once = suiteSize([s('t1', 0.1), s('t2', 0.3), s('t3', 0.6)], SUITE)
  assert.equal(once.complete, true)
  assert.equal(once.n_suites, 1)
  assert.ok(Math.abs(once.work_units - 1) < 1e-12)
  assert.equal(once.work_units_se, null)
  const twice = suiteSize([s('t1', 0.1), s('t2', 0.3), s('t3', 0.6), s('t1', 0.12), s('t2', 0.3), s('t3', 0.66)], SUITE)
  assert.equal(twice.n_suites, 2)
  assert.ok(twice.work_units_se > 0 && twice.work_units_se < 0.1)
  const failed = suiteSize([s('t1', 0.1), s('t2', 0.3), s('t3', 0.6, false)], SUITE)
  assert.equal(failed.complete, false)
  assert.equal(failed.work_units, null)
  assert.equal(suiteSize([], SUITE).complete, false)
  // A unit of an unpriced model leaves the suite without a dollar figure, and with its size.
  const unpriced = suiteSize([s('t1', 0.1), s('t2', 0.3), { ...s('t3', 0.6), priced: false }], SUITE)
  assert.equal(unpriced.usd, null)
  assert.ok(unpriced.work_units > 0)
})

test('suiteOf: the recorded task list, or the tasks of the suite units in an older file', () => {
  const r = new Sim({}).read().suite('p1').read().result()
  assert.deepEqual(suiteOf(r), SUITE)
  const { workload, ...old } = r
  assert.deepEqual(suiteOf(old), SUITE)
  assert.deepEqual(suiteOf({ events: [] }), [])
})

test('usage from outside mid-run is flagged, and the cells before it are not touched', () => {
  const sim = new Sim({ rates: { p1: 2, p2: 4 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
  sim.read().read()
  for (let i = 0; i < 3; i++) sim.suite('p1')
  sim.suite('p2')
  sim.foreign(3) // someone else used three points while p2 was running
  sim.suite('p2').suite('p2')
  const a = analyzeResult(sim.wait(60_000).read().result(), PRICING)
  assert.ok(a.flags.includes('inconsistent:weekly'))
  assert.equal(cellOf(a, 'p2').windows.weekly.status, 'inconsistent')
  assert.equal(cellOf(a, 'p2').windows.weekly.pp_per_suite, null)
  const p1 = cellOf(a, 'p1').windows.weekly
  assert.equal(p1.status, 'estimate')
  assert.ok(p1.pp_per_suite.lo <= 2 && 2 <= p1.pp_per_suite.hi)
})

test('a display step during the last wait marks a meter that trails, and the bounds widen', () => {
  const build = late => {
    const sim = new Sim({ rates: { p1: 2 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: 0.5 }] })
    sim.read().read()
    sim.suite('p1').suite('p1')
    // The last unit's two points reach the display only during the final wait.
    sim.unit({ model: 'p1', task: 't1', wu: 1, pp: late ? 0 : 2 }).read()
    if (late) sim.pp += 2
    return analyzeResult(sim.wait(60_000).read().result(), PRICING)
  }
  const late = build(true)
  const onTime = build(false)
  assert.ok(late.flags.includes('late_meter_step:weekly'))
  assert.ok(!onTime.flags.includes('late_meter_step:weekly'))
  const w = cellOf(late, 'p1').windows.weekly
  assert.equal(w.late_step, true)
  assert.notEqual(w.status, 'inconsistent')
  assert.ok(w.slope_hard.lo <= 2 && (w.slope_hard.hi == null || w.slope_hard.hi >= 2))
  // The same readings with no allowance for lag give tighter bounds.
  const series = cellOf(late, 'p1').raw.series.weekly
  const strict = seriesSegments(series, { lag: false })
  const loose = seriesSegments(series, { lag: true })
  assert.ok(loose[0].points.slice(1, -1).every(p => p.lag > 0))
  assert.equal(loose[0].points[loose[0].points.length - 1].lag, 0, 'the reading after the wait is trusted')
  assert.equal(loose[0].points[0].lag, 0, 'the first reading of the run follows the idle wait')
  assert.ok(strict[0].points.every(p => p.lag === 0))
})

test('two readings with no task between them are one reading: the later one', () => {
  const sim = new Sim({ rates: { p1: 2 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: 0.5 }] })
  sim.read().read().read() // three idle readings before any task
  sim.suite('p1')
  sim.read().read()
  const a = analyzeResult(sim.result(), PRICING)
  const seg = cellOf(a, 'p1').raw.series.weekly.segments[0]
  assert.deepEqual(seg.map(p => p.k), [0, 1, 2, 3])
  assert.equal(seg[3].settled, true)
  assert.equal(seg[0].baseline, true)
  assert.equal(a.n_readings, 8)
})

test('the source with the finer step is used, each source keeps its own series', () => {
  const sim = new Sim({ rates: { p1: 2.3 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
  sim.read({ source: 'coarse', q: 1 }).read({ source: 'fine' })
  for (let i = 0; i < 3; i++) {
    for (const t of SUITE) {
      sim.unit({ model: 'p1', task: t })
      sim.read({ source: 'coarse', q: 1 }).read({ source: 'fine' })
    }
  }
  const a = analyzeResult(sim.result(), PRICING)
  assert.ok(a.flags.includes('mixed_sources:weekly'))
  assert.equal(a.windows.weekly.step_pp, 0.1)
  assert.deepEqual(a.windows.weekly.sources.map(s => s.source), ['fine', 'coarse'])
  const w = cellOf(a, 'p1').windows.weekly
  assert.equal(w.source, 'fine')
  assert.equal(w.step_pp, 0.1)
  assert.ok(w.pp_per_suite.lo <= 2.3 && 2.3 <= w.pp_per_suite.hi)
  assert.ok(w.rel_half_width < 0.1)
  // The two sources were read one after the other with no task between. That is not a
  // late step: a reading of one source never stands in for a reading of the other.
  assert.ok(!a.flags.some(f => f.startsWith('late_meter_step')))
})

test('a source that shows a whole number once keeps its finest step for the whole run', () => {
  const sim = new Sim({ rates: { p1: 2.3 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0, startPp: 16 }] })
  // The first reading shows 16 and declares a step of 1. Later readings show 16.2 and so on.
  sim.read({ q: 1 })
  for (let i = 0; i < 2; i++) sim.suite('p1')
  const a = analyzeResult(sim.result(), PRICING)
  assert.equal(a.windows.weekly.step_pp, 0.1)
  const w = cellOf(a, 'p1').windows.weekly
  assert.equal(w.step_pp, 0.1)
  assert.ok(w.rel_half_width < 0.2)
})

test('displayStep: a coarser grid that every displayed value sits on, when chance does not explain it', () => {
  // Nothing seen, or nothing above zero: the declared step stands.
  assert.equal(displayStep([], 1), 1)
  assert.equal(displayStep([[0, 0]], 1), 1)
  // A bar that moves in fifths, read as whole percent. One run that started above zero is
  // enough: a whole-percent display sits on a grid of twenty one time in twenty.
  assert.equal(displayStep([[20, 40, 40, 60]], 1), 20)
  // One value alone says nothing: every number sits on its own grid.
  assert.equal(displayStep([[25, 25]], 1), 1)
  // From zero, with equal rises, the same values are what regular work gives on a fine display.
  assert.equal(displayStep([[0, 20, 40]], 1), 1)
  assert.equal(displayStep([[0, 20, 40], [40, 60]], 1), 20)
  // The same starting value every time is one piece of evidence, not several.
  assert.equal(displayStep([[10, 15], [10, 15], [10, 15]], 1), 1)
  assert.equal(displayStep([[10, 15], [15, 20]], 1), 5)
  // Whole points on a display that declares tenths: two runs, or one run with two sizes of rise.
  assert.equal(displayStep([[12, 13, 14]], 0.1), 0.1)
  assert.equal(displayStep([[12, 13, 14], [20, 21]], 0.1), 1)
  assert.equal(displayStep([[12, 13, 15]], 0.1), 1)
  // Steps of two on a whole-percent display need five pieces of evidence.
  assert.equal(displayStep([[12, 14], [20, 22], [30, 32], [40, 42]], 1), 1)
  assert.equal(displayStep([[12, 14], [20, 22], [30, 32], [40, 42], [50, 52]], 1), 2)
  // One large rise of a fine display is not a coarse step.
  assert.equal(displayStep([[12.3, 15.9]], 0.1), 0.1)
  assert.equal(displayStep([[12.3, 15.9], [20.4, 24], [31.1, 34.7]], 0.1), 0.1)
  // A fine display: the values share no coarser grid.
  assert.equal(displayStep([[10.3, 10.5, 11.2, 12.6]], 0.1), 0.1)
  // Thirty requests shown as rounded percent: 3.33, 6.67, 10.
  assert.ok(Math.abs(displayStep([[3.33, 6.67, 10, 13.33]], 0.01) - 3.3333) < 0.01)
  assert.ok(Math.abs(displayStep([[3.3333, 6.6667, 13.3333]], 0.01) - 3.3333) < 0.001)
  // Rounded values of a fine display do not look coarse.
  assert.equal(displayStep([[12.31, 15.92, 19.53]], 0.01), 0.01)
  assert.equal(displayStep([[0.37, 1.49, 2.3, 4.35]], 0.01), 0.01)
  // A step the owner stated is never made finer.
  assert.equal(displayStep([[10.5, 11, 11.5], [20.5, 21]], 1), 1)
  // Float noise is not a value above zero.
  assert.equal(displayStep([[1.4e-14, 60, 120]], 1), 1)
  assert.equal(displayStep([[20 + 1.4e-14, 60, 80]], 1), 20)
  // Equal rises alone on a shifted start, or runs whose values disagree in residue (including zero), do not promote to 1.
  assert.equal(displayStep([[9.5, 10.5, 11.5]], 0.1), 0.1)
  assert.equal(displayStep([[0, 1, 2], [9.3, 10.3, 12.3]], 0.1), 0.1)
  assert.equal(displayStep([[0, 1, 2], [9.5, 10.5, 12.5]], 0.1), 0.5)
})

test('a display that moves in coarser steps than it declares is measured with the steps it shows', () => {
  // The harness declares whole percent. The display moves in coarser steps.
  const build = (start, offset, suites, { q = 5, rate = 4, startPp = 10 } = {}) => {
    const sim = new Sim({ start, rates: { p1: rate }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q, offset, startPp }] })
    sim.read = function () {
      const m = this.meters[0]
      this.events.push({ type: 'meter', at: this.stamp(), source: 'sim', windows: [{ id: m.id, kind: m.kind, used_pp: this.show(m), step_pp: 1, resets_at: m.resetsAt, primary: true }] })
      return this
    }
    sim.read().read()
    for (let i = 0; i < suites; i++) sim.suite('p1')
    return sim.wait(60_000).read().result()
  }
  // Steps of twenty: one run shows it.
  const fifths = analyzeResult(build('2026-06-04T03:00:00Z', 1.3, 3, { q: 20, rate: 15, startPp: 30 }), PRICING)
  assert.ok(fifths.flags.includes('coarser_step_seen:weekly'))
  assert.equal(fifths.windows.weekly.step_pp, 20)
  assert.equal(fifths.windows.weekly.step_declared_pp, 1)
  const f = cellOf(fifths, 'p1').windows.weekly
  assert.equal(f.step_pp, 20)
  // Forty-five points of true movement on a twenty-point display: the range must hold the truth.
  assert.ok(f.slope_hard.lo <= 15 && (f.slope_hard.hi == null || 15 <= f.slope_hard.hi), JSON.stringify(f.slope_hard))
  // Steps of five: one run with equal rises is not enough evidence, and the declared step stands.
  const moved = build('2026-06-04T03:00:00Z', 1.3, 3)
  const one = analyzeResult(moved, PRICING)
  assert.ok(!one.flags.includes('coarser_step_seen:weekly'))
  assert.equal(one.windows.weekly.step_pp, 1)
  // A second run, in which the display did not move, adds its starting value as evidence.
  // Alone it keeps the declared step. Pooled, both runs are measured in steps of five.
  const still = build('2026-06-11T03:00:00Z', 0.2, 1, { startPp: 25 })
  const alone = cellOf(analyzeResult(still, PRICING), 'p1').windows.weekly
  assert.equal(alone.step_pp, 1)
  assert.equal(alone.status, 'upper_only')
  assert.ok(alone.pp_per_suite_max < 4, 'alone, the step of one point gives a bound that is too tight')
  const s = summarize([moved, still], PRICING, PLANS).series[0]
  const pooled = s.cells[0].windows.weekly
  assert.equal(pooled.step_pp, 5)
  assert.ok(pooled.pp_per_suite_max >= 4, JSON.stringify(pooled))
})

test('a window reset mid-run splits the readings and nothing leaks across it', () => {
  const sim = new Sim({ rates: { p1: 3 }, meters: [{ id: 'session', kind: 'session', q: 1, offset: 0.2, startPp: 60, resetsAt: '2026-12-20T05:00:00Z' }] })
  sim.read().read()
  sim.suite('p1').suite('p1')
  sim.reset('session', '2026-12-20T10:00:00Z')
  sim.read()
  sim.suite('p1').suite('p1')
  const a = analyzeResult(sim.result(), PRICING)
  assert.ok(a.flags.includes('window_reset_midrun:session'))
  assert.equal(a.windows.session.segments, 2)
  // Six points before the reset and six after it. The drop is not negative movement.
  assert.ok(Math.abs(a.windows.session.delta_pp - 12) <= 2)
  const w = cellOf(a, 'p1').windows.session
  assert.equal(w.n_segments, 2)
  assert.equal(w.status, 'estimate')
  assert.ok(w.pp_per_suite.lo <= 3 && 3 <= w.pp_per_suite.hi)
})

test('a reset time that moves with the clock is flagged and does not split the readings', () => {
  const sim = new Sim({ rates: { p1: 3 }, meters: [{ id: 'session', kind: 'session', q: 1, offset: 0.2 }] })
  const roll = () => {
    sim.meters[0].resetsAt = new Date(sim.t + 5 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    sim.read()
    sim.wait(240_000)
  }
  roll()
  for (let i = 0; i < 2; i++) {
    for (const t of SUITE) {
      sim.unit({ model: 'p1', task: t })
      roll()
    }
  }
  const a = analyzeResult(sim.result(), PRICING)
  assert.ok(a.flags.includes('rolling_window:session'))
  assert.equal(a.windows.session.rolling_reset, true)
  assert.equal(a.windows.session.segments, 1)
  assert.equal(cellOf(a, 'p1').windows.session.n_segments, 1)
})

test('a meter probe counts in the block work axis only when it ran on the same model as the block', () => {
  // Same-model probe: tokens add into work_spanned accurately.
  const simSame = new Sim({ rates: { p1: 2 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
  const sameProbe = () => simSame.unit({ model: 'p1', effort: null, task: 'meter_probe', role: 'meter_probe', wu: 0.002 }).read()
  sameProbe()
  sameProbe()
  for (let i = 0; i < 2; i++) {
    for (const t of SUITE) {
      simSame.unit({ model: 'p1', task: t })
      sameProbe()
    }
  }
  const aSame = analyzeResult(simSame.result(), PRICING)
  assert.equal(aSame.n_units, 6)
  assert.equal(aSame.n_meter_requests, 8)
  assert.equal(aSame.cells.length, 1, 'a meter request is not a cell')
  const wSame = cellOf(aSame, 'p1').windows.weekly
  assert.ok(Math.abs(wSame.work_spanned - (2 + 6 * 0.002)) < 1e-9)
  assert.ok(wSame.pp_per_suite.lo <= 2 && 2 <= wSame.pp_per_suite.hi)
  assert.ok(!aSame.flags.includes('meter_requests_over_5pct_of_work'))

  // Cross-model cheap probe: tokens do NOT inflate the heavier model's work_spanned denominator.
  const simCross = new Sim({ rates: { p2: 20, probe: 0.1 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
  const crossProbe = () => simCross.unit({ model: 'probe', effort: null, task: 'meter_probe', role: 'meter_probe', wu: 0.05 }).read()
  crossProbe()
  crossProbe()
  for (let i = 0; i < 2; i++) {
    for (const t of SUITE) {
      simCross.unit({ model: 'p2', task: t })
      crossProbe()
    }
  }
  const aCross = analyzeResult(simCross.result(), PRICING)
  const wCross = cellOf(aCross, 'p2').windows.weekly
  assert.ok(Math.abs(wCross.work_spanned - 2) < 1e-9, `cross-model probe must not enter work_spanned: ${wCross.work_spanned}`)
  assert.ok(wCross.pp_per_suite.lo <= 20.3 && 19.7 <= wCross.pp_per_suite.hi, JSON.stringify(wCross.pp_per_suite))
  assert.ok(aCross.flags.includes('meter_requests_over_5pct_of_work'))
})

test('a reading that follows work of two cells does not start the second cell', () => {
  // An older file: the meter was read after every second unit, with none at the cell
  // boundary. The p2 block must start at its own first reading, or p1's last unit would be
  // charged to p2. Here p1 is ten times as heavy on the meter, so the error would be large.
  const sim = new Sim({ rates: { p1: 10, p2: 1 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
  sim.read().read()
  const order = [...SUITE.map(t => ['p1', t]), ...[0, 1, 2].flatMap(() => SUITE.map(t => ['p2', t]))]
  order.forEach(([model, task], i) => {
    sim.unit({ model, task })
    if (i % 2 === 1) sim.read()
  })
  const a = analyzeResult(sim.result(), PRICING)
  const p2 = cellOf(a, 'p2')
  assert.equal(p2.raw.series.weekly.segments[0][0].k, 1, 'the block starts at its own first reading')
  assert.equal(p2.windows.weekly.status, 'estimate')
  assert.ok(p2.windows.weekly.pp_per_suite.lo <= 1 && 1 <= p2.windows.weekly.pp_per_suite.hi, JSON.stringify(p2.windows.weekly.pp_per_suite))
  assert.deepEqual(a.flags.filter(f => f.startsWith('inconsistent')), [])
})

test('with no token report, work is counted in whole suites', () => {
  const sim = new Sim({ rates: { p1: 2 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
  sim.read().read()
  for (let i = 0; i < 4; i++) {
    for (const t of SUITE) sim.unit({ model: 'p1', task: t, usage: {}, pp: 2 * TASK_WORK[t] }).read()
  }
  const a = analyzeResult(sim.result(), PRICING)
  const c = cellOf(a, 'p1')
  assert.equal(c.axis, 'suites')
  assert.ok(a.flags.includes('no_token_report') && a.flags.includes('work_counted_in_suites') && a.flags.includes('cost_incomplete'))
  assert.equal(c.suites_complete, 4)
  assert.equal(c.suite_work_units, null)
  assert.equal(c.suite_usd, null)
  const w = c.windows.weekly
  assert.equal(w.status, 'estimate')
  // Only the readings at suite boundaries are used: the first one and one per suite.
  assert.equal(w.n_readings, 5)
  assert.ok(w.pp_per_suite.lo <= 2 && 2 <= w.pp_per_suite.hi)
  assert.deepEqual(a.flags.filter(f => f.startsWith('inconsistent')), [])
})

test('a single desktop task records the display movement of that task', () => {
  const sim = new Sim({ kind: 'desktop_bracket', surface: 'desktop', rates: { p1: 30 }, meters: [{ id: 'session', kind: 'session', q: 1, offset: 0.2 }] })
  sim.read().read()
  sim.events.push({ type: 'unit', at: sim.stamp(), role: 'desktop', cell: { model: 'p1', effort: null }, task: 't2', duration_ms: 90_000, ok: true, usage_by_model: null })
  sim.pp += 9
  sim.read()
  const a = analyzeResult(sim.result(), PRICING)
  const c = cellOf(a, 'p1')
  assert.equal(c.axis, 'suites')
  assert.equal(c.suites_complete, 0)
  assert.deepEqual(c.tasks[0].observed_pp_per_unit.session, { mean: 9, n: 1 })
  assert.equal(c.windows.session.pp_per_suite, null)
})

test('billing and overage on units are flagged, and such a run is never pooled', () => {
  const sim = new Sim({})
  sim.read().read().suite('p1')
  sim.events.find(e => e.type === 'unit').overage = true
  const a = analyzeResult(sim.result(), PRICING)
  assert.ok(a.flags.includes('overage_in_use'))
  assert.equal(usable(a), false)
  const sim2 = new Sim({})
  sim2.read().read().suite('p1')
  sim2.events.find(e => e.type === 'unit').billing = 'api_key'
  const b = analyzeResult(sim2.result(), PRICING)
  assert.ok(b.flags.includes('not_subscription_billing'))
  assert.equal(usable(b), false)
  const ok = analyzeResult(new Sim({}).read().read().suite('p1').result(), PRICING)
  assert.equal(usable(ok), true)
  assert.equal(usable({ ...ok, status: 'error' }), false)
  assert.equal(usable({ ...ok, n_readings: 1 }), false)
})

test('the main window: longest kind, unscoped first, and scoped windows when there is nothing else', () => {
  const meters = [
    { id: 'session', kind: 'session', q: 1 },
    { id: 'weekly', kind: 'weekly', q: 1, primary: true },
    { id: 'weekly-group-x', kind: 'weekly', q: 1, scope: 'group x' },
    { id: 'requests', kind: 'monthly', q: 1, unit: 'count' },
  ]
  const a = analyzeResult(new Sim({ meters }).read().read().suite('p1').result(), PRICING)
  assert.equal(mainWindow(a).id, 'weekly')
  assert.equal(windowOfKind(a, 'weekly').id, 'weekly')
  assert.equal(windowOfKind(a, 'session').id, 'session')
  assert.equal(windowOfKind(a, 'daily'), null)
  assert.equal(mainEstimate(a, { model: 'p1', effort: 'low' }).window_id, 'weekly')
  assert.equal(mainEstimate(a, { model: 'nope', effort: null }), null)
  // Only scoped windows: each cell's main window is the one its own work moved.
  const scoped = [
    { id: 'weekly-a', kind: 'weekly', q: 1, scope: 'models a' },
    { id: 'weekly-b', kind: 'weekly', q: 1, scope: 'models b', ratio: 0 },
  ]
  const sim = new Sim({ meters: scoped, rates: { p1: 4 } })
  sim.read().read().suite('p1').suite('p1')
  const r = sim.result()
  const b = analyzeResult(r, PRICING)
  assert.ok(mainWindow(b).scope)
  assert.equal(mainEstimate(b, { model: 'p1', effort: 'low' }).window_id, 'weekly-a')
  const s = summarize([r], PRICING, PLANS)
  assert.equal(s.series[0].cells[0].main_window_id, 'weekly-a')
  assert.ok(s.series[0].main_window.scope)
  assert.equal(mainWindow({ windows: {} }), null)
})

test('pooling: runs multiply, and the pooled figure is close to the truth for both cells', () => {
  const rates = { p1: 0.3, p2: 3 }
  const rnd = rng(5)
  const runs = []
  for (let w = 0; w < 8; w++) {
    const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    runs.push(standardRun({ start, offset: rnd(), rates, last: w % 2 ? 'p1' : 'p2', seed: 100 + w }))
  }
  const s = summarize(runs, PRICING, PLANS)
  assert.equal(s.series.length, 1)
  const ser = s.series[0]
  assert.equal(ser.pool_run_ids.length, 8)
  assert.equal(ser.main_window.id, 'weekly')
  for (const [model, truth] of [['p1', 0.3], ['p2', 3]]) {
    const c = ser.cells.find(x => x.model === model)
    const w = c.windows[c.main_window_id]
    assert.equal(w.status, 'estimate')
    assert.equal(w.runs_agree, true)
    assert.equal(w.rate_changed, false)
    // Every run is either pooled or spare: none disagrees.
    assert.equal(w.n_runs + w.spare_run_ids.length, 8)
    assert.deepEqual([...w.spare_run_ids, ...w.run_ids], runs.map(r => r.run_id))
    // The pool stops at the precision target, or takes all eight runs.
    assert.ok(w.rel_half_width <= POOL_TARGET || w.n_runs === 8)
    assert.ok(w.pp_per_suite.lo <= truth && truth <= w.pp_per_suite.hi, `${model}: ${JSON.stringify(w.pp_per_suite)}`)
    assert.ok(Math.abs(w.pp_per_suite.median / truth - 1) < 0.12, `${model}: median ${w.pp_per_suite.median}`)
    assert.ok(w.pp_per_suite_max >= truth)
    // The latest run alone is carried next to the pooled figure.
    assert.ok(w.latest && w.latest.window_id === 'weekly')
    // Suites per window and month follow from the points per suite.
    assert.ok(Math.abs(w.value.suites_per_window.median - 100 / w.pp_per_suite.median) < 1e-9)
    assert.ok(Math.abs(w.value.suites_per_month.median - (100 / w.pp_per_suite.median) * PERIODS_PER_MONTH.weekly) < 1e-9)
    assert.ok(Math.abs(w.value.suites_per_plan_usd.median - w.value.suites_per_month.median / 20) < 1e-9)
    // A low points-per-suite bound is a high suites bound.
    assert.ok(w.value.suites_per_window.lo < w.value.suites_per_window.median && w.value.suites_per_window.median < w.value.suites_per_window.hi)
    assert.equal(c.suite.complete, true)
    assert.ok(c.suite.work_units_se > 0)
    assert.equal(c.weight_sensitivity, 0, 'input-only usage weighs the same under every weighting')
  }
  // Dollar value per cell: list price of a suite over the points it uses.
  const p1 = ser.cells.find(x => x.model === 'p1')
  const p2 = ser.cells.find(x => x.model === 'p2')
  const v1 = p1.windows.weekly.value
  const v2 = p2.windows.weekly.value
  assert.ok(Math.abs(v1.usd_per_pp.median - p1.suite.usd / p1.windows.weekly.pp_per_suite.median) < 1e-9)
  assert.ok(Math.abs(v1.multiple.median - (v1.monthly_usd.median / 20)) < 1e-9)
  // This meter charges p2 ten times p1 per work unit, and p2 costs ten times as much at
  // list price, so both cells give about the same dollars per point: 1 / 0.3.
  assert.ok(Math.abs(v1.usd_per_pp.median / (1 / 0.3) - 1) < 0.12)
  assert.ok(Math.abs(v2.usd_per_pp.median / (10 / 3) - 1) < 0.12)
  assert.equal(ser.multiple_range.n_cells, 2)
  assert.ok(ser.multiple_range.min <= ser.multiple_range.max)
})

test('pooling: a run that disagrees with the others is left out and listed', () => {
  const rates = { p1: 0.3, p2: 3 }
  const rnd = rng(9)
  const mk = (w, over = {}) => standardRun({ start: new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), offset: rnd(), rates, last: 'p2', seed: 300 + w, ...over })
  const good = [0, 1, 2, 4, 5].map(w => mk(w))
  // Week 3: the same work used four times as much (someone else used the account).
  const odd = mk(3, { rates: { p1: 0.3, p2: 12 } })
  const s = summarize([...good, odd], PRICING, PLANS)
  const w = s.series[0].cells.find(c => c.model === 'p2').windows.weekly
  assert.equal(w.runs_agree, false)
  assert.equal(w.rate_changed, false, 'one odd run in the middle is not a change of rate')
  assert.deepEqual(w.dropped_run_ids, [odd.run_id])
  assert.equal(w.n_runs + w.spare_run_ids.length, 5)
  assert.ok(w.pp_per_suite.lo <= 3 && 3 <= w.pp_per_suite.hi)
  // When the latest run is the odd one, it stands alone. The data cannot tell a new
  // allowance from outside usage during that run, so it is a possible change, not a clear
  // one, and the next run settles it.
  const odd6 = mk(6, { rates: { p1: 0.3, p2: 12 } })
  const s2 = summarize([...good, odd6], PRICING, PLANS)
  const w2 = s2.series[0].cells.find(c => c.model === 'p2').windows.weekly
  assert.deepEqual(w2.run_ids, [odd6.run_id])
  assert.equal(w2.rate_changed, false)
  assert.equal(w2.possible_change, true)
  assert.equal(w2.change.clear, false)
  assert.equal(w2.change.since_run_id, odd6.run_id)
  assert.deepEqual(w2.change.earlier_run_ids, good.map(r => r.run_id))
  assert.deepEqual(w2.dropped_run_ids, [])
  assert.ok(w2.change.ratio.lo <= 4 && 4 <= w2.change.ratio.hi, JSON.stringify(w2.change.ratio))
  assert.ok(w2.pp_per_suite.lo <= 12 && 12 <= w2.pp_per_suite.hi)
  // A second run at the new rate. Only p2 shows the change, and p1 does not. Outside usage
  // in two runs that both fall on the work of p2 looks the same, so the change stays
  // possible, with the figure from the two runs. A third run makes it clear.
  const high = w => mk(w, { rates: { p1: 0.3, p2: 12 } })
  const s3 = summarize([...good, odd6, high(7)], PRICING, PLANS)
  const w3 = s3.series[0].cells.find(c => c.model === 'p2').windows.weekly
  assert.equal(w3.rate_changed, false)
  assert.equal(w3.possible_change, true)
  assert.equal(w3.change.since_run_id, odd6.run_id)
  assert.equal(w3.n_runs + w3.spare_run_ids.length, 2)
  assert.ok(w3.pp_per_suite.lo <= 12 && 12 <= w3.pp_per_suite.hi)
  const s5 = summarize([...good, odd6, high(7), high(8)], PRICING, PLANS)
  const w5 = s5.series[0].cells.find(c => c.model === 'p2').windows.weekly
  assert.equal(w5.rate_changed, true)
  assert.equal(w5.change.since_run_id, odd6.run_id)
  // A next run back at the old rate makes week 6 an odd run, and nothing changed.
  const s4 = summarize([...good, odd6, mk(7)], PRICING, PLANS)
  const w4 = s4.series[0].cells.find(c => c.model === 'p2').windows.weekly
  assert.equal(w4.rate_changed, false)
  assert.equal(w4.possible_change, false)
  assert.deepEqual(w4.dropped_run_ids, [odd6.run_id])
  assert.ok(w4.pp_per_suite.lo <= 3 && 3 <= w4.pp_per_suite.hi)
})

test('pooling: a change of rate too small for one run to show is found by groups of runs', () => {
  // Six weeks at one rate, then the same work uses 1.4 times as much.
  const rnd = rng(77)
  const mk = (w, k) => {
    const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const sim = new Sim({ start, rates: { p1: 1 * k, p2: 2.2 * k }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: rnd() }] })
    sim.read().read()
    // One run of p2 moves the display by four to six steps: its own range is wider than
    // the change. p1 has one small suite and shows nothing on its own.
    sim.suite('p1', 'low', { scale: 0.3 })
    for (let i = 0; i < 2; i++) sim.suite('p2', 'low', { scale: 0.9 + 0.2 * rnd() })
    return sim.wait(60_000).read().result()
  }
  const before = [0, 1, 2, 3, 4, 5].map(w => mk(w, 1))
  const after = [6, 7, 8, 9].map(w => mk(w, 1.4))
  {
    // The hard bounds of the runs at the new rate still hold the old rate, or come close:
    // no rule that looks at one run at a time would call this a change.
    const hard = r => cellOf(analyzeResult(r, PRICING), 'p2').windows.weekly.slope_hard
    assert.ok(after.some(r => hard(r).lo < 2.2 * Math.exp(RUN_SPREAD)))
  }
  const steady = summarize(before, PRICING, PLANS).series[0]
  for (const c of steady.cells) {
    assert.equal(c.windows.weekly.rate_changed, false)
    assert.equal(c.windows.weekly.possible_change, false)
  }
  const s = summarize([...before, ...after], PRICING, PLANS).series[0]
  const p2 = s.cells.find(c => c.model === 'p2').windows.weekly
  assert.equal(p2.rate_changed, true, JSON.stringify(p2.change))
  assert.equal(p2.runs_agree, false)
  assert.equal(p2.change.since_run_id, after[0].run_id)
  assert.ok(p2.change.odds >= CHANGE_ODDS.clear)
  assert.ok(p2.change.ratio.lo <= 1.4 && 1.4 <= p2.change.ratio.hi, JSON.stringify(p2.change.ratio))
  assert.ok(p2.change.ratio.lo > 1, 'the range of the change excludes "no change"')
  assert.ok(p2.change.earlier_pp_per_suite.lo <= 2.2 && 2.2 <= p2.change.earlier_pp_per_suite.hi)
  assert.ok(p2.run_ids.every(id => after.some(r => r.run_id === id)), 'only runs since the change are pooled')
  assert.ok(p2.pp_per_suite.lo <= 3.08 && 3.08 <= p2.pp_per_suite.hi)
  // p1 cannot show the change on its own. It takes the cut from p2, because a change of
  // allowance moves every model of the plan.
  const p1 = s.cells.find(c => c.model === 'p1').windows.weekly
  assert.equal(p1.cut_at, after[0].started_at)
  assert.equal(p1.pending_change, null)
  if (p1.change) assert.equal(p1.change.since, after[0].started_at)
  assert.ok([...p1.run_ids, ...p1.spare_run_ids].every(id => after.some(r => r.run_id === id)))
  assert.ok(p1.pp_per_suite_max >= 0.42)
  if (p1.pp_per_suite) assert.ok(p1.pp_per_suite.lo <= 0.42 && 0.42 <= p1.pp_per_suite.hi)
  // A cell that has not run since the change keeps its old figure, marked as such.
  const noP1 = after.map(r => ({ ...r, events: r.events.filter(e => e.type !== 'unit' || e.cell.model !== 'p1') }))
  const s2 = summarize([...before, ...noP1], PRICING, PLANS).series[0]
  const old = s2.cells.find(c => c.model === 'p1')
  assert.equal(old.in_latest_run, false)
  assert.equal(old.windows.weekly.predates_change, after[0].started_at)
})

// Like the runner: each week one model is the repeated one and gets a sharp figure. The
// other runs one small suite, which fits almost any rate.
function rotatingRuns({ weeks, factorFrom = Infinity, factor = 1, outside = null, rates = { p1: 2.3, p2: 4.1 }, seed = 5 }) {
  const rnd = rng(seed)
  const out = []
  for (let w = 0; w < weeks; w++) {
    const k = w >= factorFrom ? factor : 1
    const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const sharp = w % 2 ? 'p1' : 'p2'
    // Steady usage from somewhere else while the repeated model works: its block moves the
    // meter `outside.factor` times as fast, and nothing else differs.
    const extra = m => (outside && outside.week === w && m === sharp ? outside.factor : 1)
    const sim = new Sim({ start, rates: Object.fromEntries(Object.entries(rates).map(([m, v]) => [m, v * k * extra(m)])), meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: rnd(), startPp: 5 + Math.floor(rnd() * 40) }] })
    sim.read().read()
    sim.suite(sharp === 'p1' ? 'p2' : 'p1', 'low', { scale: 0.15 })
    for (let i = 0; i < 4; i++) sim.suite(sharp, 'low', { scale: 0.9 + 0.2 * rnd() })
    out.push(sim.wait(60_000).read().result())
  }
  return out
}

test('pooling: sharp runs at the old rate between runs that say little are a change, not odd runs', () => {
  // The rate rises 1.5 times from week 6 on. Week 6 is sharp for p2, week 7 for p1.
  const runs = rotatingRuns({ weeks: 8, factorFrom: 6, factor: 1.5 })
  const s = summarize(runs, PRICING, PLANS).series[0]
  for (const model of ['p1', 'p2']) {
    const w = s.cells.find(c => c.model === model).windows.weekly
    assert.deepEqual(w.dropped_run_ids, [], `${model}: the sharp runs before the change are not odd runs`)
    assert.ok(w.rate_changed, `${model}: ${JSON.stringify(w.change)}`)
    assert.equal(w.change.since, runs[6].started_at, `${model}: the models place the change together`)
    assert.ok(w.run_ids.every(id => id === runs[6].run_id || id === runs[7].run_id))
    // Points per work unit: the suites of this test differ in size, so the rate is compared.
    const truth = (model === 'p1' ? 2.3 : 4.1) * 1.5
    assert.ok(w.slope.lo <= truth && truth <= w.slope.hi, `${model}: ${JSON.stringify(w.slope)}`)
  }
  // No change: nothing is reported, and every run is in the pool or spare.
  const steady = summarize(rotatingRuns({ weeks: 8 }), PRICING, PLANS).series[0]
  for (const c of steady.cells) {
    const w = c.windows.weekly
    assert.equal(w.rate_changed, false)
    assert.equal(w.possible_change, false)
    assert.equal(w.cut_at, null)
    assert.equal(w.pending_change, null)
    assert.deepEqual(w.dropped_run_ids, [])
  }
})

test('pooling: one run with usage from outside does not move the figures of the other models', () => {
  // Week 7 is sharp for p1, and someone else uses the account during that block.
  const runs = rotatingRuns({ weeks: 8, outside: { week: 7, factor: 2 } })
  const s = summarize(runs, PRICING, PLANS).series[0]
  const p1 = s.cells.find(c => c.model === 'p1').windows.weekly
  const p2 = s.cells.find(c => c.model === 'p2').windows.weekly
  // p1 cannot tell this from a new allowance: a possible change, never a clear one.
  assert.equal(p1.rate_changed, false)
  assert.equal(p1.possible_change, true)
  assert.ok(p1.run_ids.includes(runs[7].run_id))
  assert.ok(p1.run_ids.every(id => id === runs[6].run_id || id === runs[7].run_id), 'the run before it said little and fits both rates')
  // p2 keeps its figure from the earlier runs and is marked.
  assert.equal(p2.rate_changed, false)
  assert.equal(p2.cut_at, null)
  assert.equal(p2.pending_change, p1.change.since)
  assert.ok(p2.n_runs + p2.spare_run_ids.length >= 4)
  assert.ok(p2.slope.lo <= 4.1 && 4.1 <= p2.slope.hi, JSON.stringify(p2.slope))
  // Two weeks later p1 was sharp again at the old rate. Week 7 is then an odd run.
  const later = rotatingRuns({ weeks: 10, outside: { week: 7, factor: 2 } })
  const s2 = summarize(later, PRICING, PLANS).series[0]
  const q1 = s2.cells.find(c => c.model === 'p1').windows.weekly
  assert.equal(q1.possible_change, false)
  assert.equal(q1.rate_changed, false)
  assert.deepEqual(q1.dropped_run_ids, [later[7].run_id])
  assert.ok(q1.slope.lo <= 2.3 && 2.3 <= q1.slope.hi, JSON.stringify(q1.slope))
  assert.equal(s2.cells.find(c => c.model === 'p2').windows.weekly.pending_change, null)
  // A figure is marked as from before a clear change or as from before a possible one,
  // never both.
  for (const c of [...s.cells, ...s2.cells]) assert.ok(c.windows.weekly.pending_change == null || c.windows.weekly.predates_change == null)
})

test('pooling: a display that never moved for one model shows no change', () => {
  // p1 does too little work to move the display in any run, p2 moves it every run. Runs
  // that give only an upper bound fit one rate, so nothing may report a change.
  const rnd = rng(31)
  const runs = []
  for (let w = 0; w < 7; w++) {
    const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const sim = new Sim({ start, rates: { p1: 0.002, p2: 4 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: rnd(), startPp: 5 + Math.floor(rnd() * 40) }] })
    sim.read().read()
    sim.suite('p1', 'low')
    for (let i = 0; i < 3; i++) sim.suite('p2', 'low', { scale: 0.9 + 0.2 * rnd() })
    runs.push(sim.wait(60_000).read().result())
  }
  const s = summarize(runs, PRICING, PLANS).series[0]
  const p1 = s.cells.find(c => c.model === 'p1').windows.weekly
  const p2 = s.cells.find(c => c.model === 'p2').windows.weekly
  assert.equal(p1.status, 'upper_only')
  for (const w of [p1, p2]) {
    assert.equal(w.rate_changed, false)
    assert.equal(w.possible_change, false)
    assert.equal(w.cut_at, null)
    assert.equal(w.pending_change, null)
    assert.equal(w.predates_change, null)
  }
  assert.equal(p1.n_runs + p1.spare_run_ids.length, 7, 'every run counts toward the bound')
})

test('pooling: a fine meter needs few runs, and the older ones are spare', () => {
  const rnd = rng(12)
  const runs = [0, 1, 2, 3, 4, 5].map(w => {
    const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const sim = new Sim({ start, rates: { p1: 2 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: rnd() * 0.1 }] })
    sim.read().read()
    for (let i = 0; i < 3; i++) sim.suite('p1')
    return sim.wait(60_000).read().result()
  })
  const w = summarize(runs, PRICING, PLANS).series[0].cells[0].windows.weekly
  assert.ok(w.rel_half_width <= POOL_TARGET)
  assert.ok(w.n_runs < 6, `pooled ${w.n_runs} runs`)
  assert.deepEqual(w.run_ids, runs.slice(-w.n_runs).map(r => r.run_id), 'the newest runs are the ones pooled')
  assert.deepEqual(w.spare_run_ids, runs.slice(0, 6 - w.n_runs).map(r => r.run_id))
  assert.equal(w.runs_agree, true)
  assert.ok(w.pp_per_suite.lo <= 2 && 2 <= w.pp_per_suite.hi)
})

test('pooling: a run whose own readings fit no rate is left out, and unusable runs never enter', () => {
  const rates = { p1: 0.3, p2: 3 }
  const good = [0, 1].map(w => standardRun({ start: `2026-06-${String(4 + 7 * w).padStart(2, '0')}T03:00:00Z`, offset: 0.2 + 0.3 * w, rates, seed: 40 + w }))
  const sim = new Sim({ start: '2026-06-18T03:00:00Z', rates, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: 0.4 }] })
  sim.read().read().suite('p1').suite('p2')
  sim.foreign(5)
  sim.suite('p2').suite('p2')
  const bad = sim.result()
  const errored = { ...standardRun({ start: '2026-06-25T03:00:00Z', offset: 0.1, rates, seed: 50 }), status: 'error' }
  const s = summarize([...good, bad, errored], PRICING, PLANS)
  const ser = s.series[0]
  assert.equal(ser.runs.length, 4)
  assert.equal(ser.latest_run_id, bad.run_id, 'the errored run is not the latest usable one')
  assert.equal(ser.pool_run_ids.length, 3)
  const w = ser.cells.find(c => c.model === 'p2').windows.weekly
  assert.deepEqual(w.unfit_run_ids, [bad.run_id])
  assert.equal(w.n_runs, 2)
  assert.equal(w.latest.status, 'inconsistent')
})

test('pooling: only runs on the latest plan, protocol and suite are pooled, and only the last eight', () => {
  const rates = { p1: 0.3, p2: 3 }
  const mk = (w, over = {}) => standardRun({ start: new Date(Date.parse('2026-03-05T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), offset: (w * 0.37) % 1, rates, seed: 60 + w, ...over })
  const runs = Array.from({ length: 11 }, (_, w) => mk(w))
  runs[0] = mk(0, { plan: 'tv/big' })
  assert.equal(summarize(runs, PRICING, PLANS).series[0].pool_run_ids.length, 8)
  assert.equal(summarize(runs, PRICING, PLANS, { poolSize: 3 }).series[0].pool_run_ids.length, 3)
  // The plan changed on the latest run: the earlier runs measured another allowance.
  const moved = [...runs.slice(1, 5), mk(11, { plan: 'tv/big' })]
  const s = summarize(moved, PRICING, PLANS).series[0]
  assert.equal(s.plan_id, 'tv/big')
  assert.equal(s.pool_run_ids.length, 1)
  // A run under another protocol version or another task list is not pooled.
  const other = { ...mk(12), protocol_version: '9.9.9' }
  assert.equal(summarize([...runs.slice(1, 5), other], PRICING, PLANS).series[0].pool_run_ids.length, 1)
  const otherSuite = { ...mk(13), workload: { suite: ['t1', 't2'] } }
  assert.equal(summarize([...runs.slice(1, 5), otherSuite], PRICING, PLANS).series[0].pool_run_ids.length, 1)
})

test('summarize: series are keyed by submitter, account, adapter and surface, and an unknown plan has no price', () => {
  const rates = { p1: 0.3, p2: 3 }
  const a = standardRun({ start: '2026-06-04T03:00:00Z', offset: 0.2, rates })
  const b = standardRun({ start: '2026-06-04T05:00:00Z', offset: 0.6, rates, account: 'acct-b', plan: 'tv/unknown' })
  const s = summarize([a, b], PRICING, PLANS)
  assert.equal(s.n_results, 2)
  assert.equal(s.series.length, 2)
  const known = s.series.find(x => x.account_id === 'acct-a')
  const unknown = s.series.find(x => x.account_id === 'acct-b')
  assert.equal(known.key, 'tester/acct-a/sim/cli')
  assert.equal(known.plan_known, true)
  assert.equal(known.price_usd_month, 20)
  assert.equal(unknown.plan_known, false)
  assert.equal(unknown.price_usd_month, null)
  const v = unknown.cells.find(c => c.model === 'p2').windows.weekly.value
  assert.ok(v.suites_per_month.median > 0)
  assert.equal(v.suites_per_plan_usd, null)
  assert.equal(v.multiple, null)
  assert.ok(v.usd_per_pp.median > 0, 'dollars per point need a price for the model, not for the plan')
  // A series whose only run is unusable has no cells and no latest run.
  const dead = { ...standardRun({ start: '2026-06-04T07:00:00Z', offset: 0.6, rates, account: 'acct-c' }), status: 'skipped_not_idle' }
  const d = summarize([dead], PRICING, PLANS).series[0]
  assert.equal(d.latest_run_id, null)
  assert.deepEqual(d.cells, [])
  assert.equal(d.main_window, null)
})

test('a display that never moved gives a floor on what the plan holds, never an estimate', () => {
  const sim = new Sim({ rates: { p1: 0.05 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: 0.1 }] })
  sim.read().read().suite('p1').suite('p1')
  const s = summarize([sim.wait(60_000).read().result()], PRICING, PLANS)
  const w = s.series[0].cells[0].windows.weekly
  assert.equal(w.status, 'upper_only')
  assert.equal(w.pp_per_suite, null)
  // Two suites moved the display by less than one step: one suite uses less than half a point.
  // (The pooled bound carries the allowance for run-to-run variation, about 10 percent.)
  assert.ok(w.pp_per_suite_max >= 0.5 && w.pp_per_suite_max < 0.5 * 1.2, String(w.pp_per_suite_max))
  assert.ok(w.pp_per_suite_max >= 0.05)
  assert.deepEqual([w.value.suites_per_window.median, w.value.suites_per_window.hi], [null, null])
  assert.ok(Math.abs(w.value.suites_per_window.lo - 100 / w.pp_per_suite_max) < 1e-9)
  assert.ok(w.value.usd_per_pp.lo > 0)
  assert.deepEqual([w.value.usd_per_pp.median, w.value.usd_per_pp.hi], [null, null])
  assert.equal(w.value.multiple.median, null)
  assert.equal(s.series[0].multiple_range, null)
})

test('a window that counts something other than percent gets no share-of-window figures', () => {
  const sim = new Sim({ rates: { p1: 20 }, meters: [{ id: 'requests', kind: 'other', q: 1, offset: 0, unit: 'count', resetsAt: null }] })
  sim.read().read().suite('p1').suite('p1')
  const s = summarize([sim.result()], PRICING, PLANS)
  const w = s.series[0].cells[0].windows.requests
  assert.equal(w.unit, 'count')
  assert.equal(w.status, 'estimate')
  assert.equal(w.value, null)
})

test('weight sensitivity: how far the figure moves under other token weightings', () => {
  // Units with a very uneven token mix: t1 is nearly all cached input, t3 nearly all output.
  const mix = { t1: { input: 20_000, cache_read: 900_000, output: 2_000 }, t2: { input: 60_000, cache_read: 300_000, output: 30_000 }, t3: { input: 50_000, cache_read: 50_000, output: 90_000 } }
  const sim = new Sim({ rates: { p1: 3 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
  sim.read().read()
  for (let i = 0; i < 4; i++) {
    for (const t of SUITE) {
      const usage = { p1: { ...emptyUsage(), ...mix[t] } }
      sim.unit({ model: 'p1', task: t, usage, wu: workUnitsOf(usage) }).read()
    }
  }
  const s = summarize([sim.result()], PRICING, PLANS)
  const c = s.series[0].cells[0]
  const truth = 3 * SUITE.reduce((t, k) => t + workUnitsOf({ p1: { ...emptyUsage(), ...mix[k] } }), 0)
  assert.ok(c.windows.weekly.pp_per_suite.lo <= truth && truth <= c.windows.weekly.pp_per_suite.hi)
  // Over whole suites the weights cancel, so even this mix moves the figure only a little.
  assert.ok(c.weight_sensitivity >= 0 && c.weight_sensitivity < 0.1, `sensitivity ${c.weight_sensitivity}`)
})

// Two accounts of one vendor. The big plan's meter moves `ratio` times slower.
function tierRuns({ ratio, weeks = 4, baseRates = { p1: 1.5, p2: 6 }, bigCells = ['p1', 'p2'], q = 0.1 }) {
  const rnd = rng(31)
  const out = []
  for (let w = 0; w < weeks; w++) {
    const start = h => new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000 + h * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const one = (account, plan, rates, cells, hour) => {
      const sim = new Sim({ start: start(hour), account, plan, rates, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q, offset: rnd() * q }] })
      sim.read().read()
      for (const model of cells) for (let i = 0; i < 3; i++) sim.suite(model)
      return sim.wait(60_000).read().result()
    }
    out.push(one('acct-base', 'tv/base', baseRates, ['p1', 'p2'], 0))
    out.push(one('acct-big', 'tv/big', Object.fromEntries(Object.entries(baseRates).map(([k, v]) => [k, v / ratio])), bigCells, 2))
  }
  return out
}

test('tier checks: one row per model and effort that both plans ran, with a verdict from the ratio', () => {
  const rows = ratio => summarize(tierRuns({ ratio }), PRICING, PLANS).tier_checks
  const five = rows(5)
  assert.equal(five.length, 2)
  for (const r of five) {
    assert.equal(r.plan_id, 'tv/big')
    assert.equal(r.base_plan_id, 'tv/base')
    assert.equal(r.window_kind, 'weekly')
    assert.equal(r.claimed_multiple, 5)
    assert.ok(r.ratio.lo <= 5 && 5 <= r.ratio.hi, JSON.stringify(r.ratio))
    assert.equal(r.verdict, 'consistent_with_claim')
    assert.ok(r.n_runs.every(n => n >= 1 && n <= 4))
    assert.equal(r.runs_agree, true)
  }
  assert.deepEqual(five.map(r => r.model).sort(), ['p1', 'p2'])
  for (const r of rows(2)) {
    assert.ok(r.ratio.hi < 5)
    assert.equal(r.verdict, 'below_claim')
  }
  for (const r of rows(12)) assert.equal(r.verdict, 'above_claim')
})

test('tier checks: plans that ran different models are not compared across models', () => {
  // The big plan ran only p2. A comparison of the whole accounts would mix p1 into the base.
  const s = summarize(tierRuns({ ratio: 5, bigCells: ['p2'] }), PRICING, PLANS)
  assert.deepEqual(s.tier_checks.map(r => r.model), ['p2'])
  assert.equal(s.tier_checks[0].verdict, 'consistent_with_claim')
  // No model in common at all.
  const runs = tierRuns({ ratio: 5, bigCells: ['p2'] }).map(r => (r.account.id === 'acct-base' ? { ...r, events: r.events.filter(e => e.type !== 'unit' || e.cell.model === 'p1') } : r))
  const t = summarize(runs, PRICING, PLANS).tier_checks
  assert.equal(t.length, 1)
  assert.equal(t[0].verdict, 'no_common_cell')
  assert.equal(t[0].ratio, null)
})

test('tier checks: too little movement is not yet bounded, and wide ranges are not yet resolved', () => {
  // Whole-percent meters and a big plan that barely moves: no estimate on the big plan.
  const faint = summarize(tierRuns({ ratio: 40, weeks: 1, q: 1 }), PRICING, PLANS).tier_checks
  assert.ok(faint.every(r => r.verdict === 'not_yet_bounded' && r.ratio === null))
  // One week on a whole-percent meter: an estimate on both sides, and a wide range.
  const wide = summarize(tierRuns({ ratio: 5, weeks: 1, q: 1, baseRates: { p1: 3, p2: 6 } }), PRICING, PLANS).tier_checks
  assert.ok(wide.some(r => r.verdict === 'not_yet_resolved'))
  assert.ok(wide.every(r => r.verdict !== 'below_claim' && r.verdict !== 'above_claim'))
})

test('tier checks: two accounts on one plan get rows that name them, and a plan with only model-group windows gets its own verdict', () => {
  const runsOf = ({ account, plan, rate, seed, meter = { id: 'weekly', kind: 'weekly', primary: true } }) => {
    const rnd = rng(seed)
    return Array.from({ length: 4 }, (_, w) => {
      const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000 + seed * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
      const sim = new Sim({ start, account, plan, rates: { p1: rate }, meters: [{ ...meter, q: 0.1, offset: rnd() * 0.1, startPp: 5 + Math.floor(rnd() * 40) }] })
      sim.read().read()
      for (let i = 0; i < 3; i++) sim.suite('p1', 'low', { scale: 0.9 + 0.2 * rnd() })
      return sim.wait(60_000).read().result()
    })
  }
  const all = [...runsOf({ account: 'base1', plan: 'tv/base', rate: 2, seed: 1 }), ...runsOf({ account: 'bigA', plan: 'tv/big', rate: 0.4, seed: 2 }), ...runsOf({ account: 'bigB', plan: 'tv/big', rate: 0.2, seed: 3 })]
  const rows = summarize(all, PRICING, PLANS).tier_checks
  assert.deepEqual(rows.map(t => [t.account_id, t.base_account_id]).sort(), [['bigA', 'base1'], ['bigB', 'base1']])
  // A claim that names no window, on plans whose runs show only a window of one group of
  // models.
  const plans = structuredClone(PLANS)
  for (const p of plans.plans) for (const c of p.claims ?? []) c.window_kind = 'unspecified'
  const scoped = { id: 'weekly:grp', kind: 'weekly', scope: 'grp' }
  const t = summarize([...runsOf({ account: 'a1', plan: 'tv/base', rate: 2, seed: 1, meter: scoped }), ...runsOf({ account: 'a2', plan: 'tv/big', rate: 0.4, seed: 2, meter: scoped })], PRICING, plans).tier_checks
  assert.ok(t.length >= 1)
  assert.ok(t.every(r => r.verdict === 'no_unscoped_window' && r.model === null), JSON.stringify(t.map(r => r.verdict)))
  // The same when only the base plan shows windows of one group of models.
  const u = summarize([...runsOf({ account: 'a1', plan: 'tv/base', rate: 2, seed: 1, meter: scoped }), ...runsOf({ account: 'a2', plan: 'tv/big', rate: 0.4, seed: 2 })], PRICING, plans).tier_checks
  assert.ok(u.length >= 1)
  assert.ok(u.every(r => r.verdict === 'no_unscoped_window' && r.model === null), JSON.stringify(u.map(r => r.verdict)))
})

test('tier checks: a missing window kind and unlike harnesses', () => {
  const runs = tierRuns({ ratio: 5, weeks: 1 })
  const noWeekly = runs.map(r => (r.account.id === 'acct-base' ? { ...r, events: r.events.map(e => (e.type === 'meter' ? { ...e, windows: e.windows.map(w => ({ ...w, id: 'session', kind: 'session' })) } : e)) } : r))
  const t = summarize(noWeekly, PRICING, PLANS).tier_checks
  assert.equal(t.length, 1)
  assert.equal(t[0].verdict, 'base_has_no_such_window')
  // Another surface on the base plan: nothing to compare with.
  const other = runs.map(r => (r.account.id === 'acct-base' ? { ...r, harness: { ...r.harness, surface: 'desktop' } } : r))
  assert.deepEqual(summarize(other, PRICING, PLANS).tier_checks, [])
})

// A desktop app on the base account: single tasks with no token report, each between two
// readings. `factor` is how many times more of the window a task uses there.
function desktopRuns({ factor, n = 3, task = 't2', model = 'p2', effort = 'low', q = 0.1, rate = 6, tokens = false }) {
  const rnd = rng(77)
  const out = []
  for (let i = 0; i < n; i++) {
    const start = new Date(Date.parse('2026-06-05T03:00:00Z') + i * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const sim = new Sim({ start, account: 'acct-base', plan: 'tv/base', kind: 'desktop_bracket', surface: 'desktop', adapter: 'sim-desktop', suite: [task], meters: [{ id: 'weekly', kind: 'weekly', primary: true, q, offset: rnd() * q }] })
    sim.read().read()
    sim.unit({ model, effort, task, role: 'desktop', usage: tokens ? undefined : null, pp: rate * TASK_WORK[task] * factor })
    out.push(sim.wait(60_000).read().result())
  }
  return out
}

test('surface checks: the same tasks through a desktop app against the command line', () => {
  const cli = tierRuns({ ratio: 5 }).filter(r => r.account.id === 'acct-base')
  const rows = factor => summarize([...cli, ...desktopRuns({ factor })], PRICING, PLANS).surface_checks
  const twice = rows(2)
  assert.equal(twice.length, 1)
  const r = twice[0]
  assert.equal(r.surface, 'desktop')
  assert.equal(r.base_surface, 'cli')
  assert.equal(r.adapter, 'sim-desktop')
  assert.equal(r.model, 'p2')
  assert.deepEqual(r.tasks, ['t2'])
  assert.equal(r.window_id, 'weekly')
  assert.ok(r.ratio.lo <= 2 && 2 <= r.ratio.hi, JSON.stringify(r.ratio))
  assert.equal(r.verdict, 'uses_more')
  assert.equal(rows(0.4)[0].verdict, 'uses_less')
  // With no token report the size of a task is known only roughly, so a ratio near one
  // stays open however many tasks ran.
  const open = rows(1)[0]
  assert.ok(open.ratio.lo <= 1 && 1 <= open.ratio.hi, JSON.stringify(open.ratio))
  assert.equal(open.verdict, 'not_yet_resolved')
  // With a token report it closes.
  const same = summarize([...cli, ...desktopRuns({ factor: 1, tokens: true })], PRICING, PLANS).surface_checks[0]
  assert.ok(same.ratio.lo <= 1 && 1 <= same.ratio.hi, JSON.stringify(same.ratio))
  assert.equal(same.verdict, 'about_the_same')
})

test('surface checks: nothing is compared across models, efforts, accounts or plans', () => {
  const cli = tierRuns({ ratio: 5 }).filter(r => r.account.id === 'acct-base')
  // Another effort on the desktop: no cell in common.
  const other = summarize([...cli, ...desktopRuns({ factor: 2, effort: 'high' })], PRICING, PLANS).surface_checks
  assert.equal(other.length, 1)
  assert.equal(other[0].verdict, 'no_common_cell')
  assert.equal(other[0].ratio, null)
  // A desktop series with no command-line series of the same account: no row.
  assert.deepEqual(summarize(desktopRuns({ factor: 2 }), PRICING, PLANS).surface_checks, [])
  const big = tierRuns({ ratio: 5 }).filter(r => r.account.id === 'acct-big')
  assert.deepEqual(summarize([...big, ...desktopRuns({ factor: 2 })], PRICING, PLANS).surface_checks, [])
  // One desktop task on a whole-percent display that did not move: not yet bounded.
  const faint = summarize([...cli, ...desktopRuns({ factor: 1, n: 1, q: 5 })], PRICING, PLANS).surface_checks
  assert.equal(faint[0].verdict, 'not_yet_bounded')
  assert.equal(faint[0].ratio, null)
})

// p1 and p2 take turns as the repeated model, and p3 runs one suite a week until week
// `p3Until`. Every rate changes by `factor` from week `factorFrom` on. `outside` adds usage
// from elsewhere during the block of the repeated model in one week.
function threeModelRuns({ weeks = 8, factorFrom = Infinity, factor = 1, outside = null, p3Scale = 0.15, p3Until = Infinity, q = 1, seed = 1 }) {
  const rnd = rng(seed)
  const rates = { p1: 2.3, p2: 4.1, p3: 3 }
  const out = []
  for (let w = 0; w < weeks; w++) {
    const k = w >= factorFrom ? factor : 1
    const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const sharp = w % 2 ? 'p1' : 'p2'
    const extra = m => (outside && outside.week === w && m === sharp ? outside.factor : 1)
    const sim = new Sim({ start, rates: Object.fromEntries(Object.entries(rates).map(([m, v]) => [m, v * k * extra(m)])), meters: [{ id: 'weekly', kind: 'weekly', primary: true, q, offset: rnd() * q, startPp: 5 + Math.floor(rnd() * 40) }] })
    sim.read().read()
    if (w < p3Until) sim.suite('p3', 'low', { scale: p3Scale })
    sim.suite(sharp === 'p1' ? 'p2' : 'p1', 'low', { scale: 0.15 })
    for (let i = 0; i < 4; i++) sim.suite(sharp, 'low', { scale: 0.9 + 0.2 * rnd() })
    out.push(sim.wait(60_000).read().result())
  }
  return out
}

test('series: usage from outside during one whole run is a possible change, never a clear one', () => {
  // Both models see the same outside usage in the newest run. Their odds multiply, but one
  // run cannot make a clear change: the series needs two runs or more on each side.
  const runsOf = weeks => {
    const rnd = rng(3)
    return Array.from({ length: weeks }, (_, w) => {
      const k = w === 7 ? 2 : 1
      const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
      const sim = new Sim({ start, rates: { p1: 2.3 * k, p2: 4.1 * k }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: rnd(), startPp: 5 + Math.floor(rnd() * 40) }] })
      sim.read().read()
      for (const m of ['p1', 'p2']) for (let i = 0; i < 4; i++) sim.suite(m, 'low', { scale: 0.9 + 0.2 * rnd() })
      return sim.wait(60_000).read().result()
    })
  }
  const rs = runsOf(8)
  for (const c of summarize(rs, PRICING, PLANS).series[0].cells) {
    const w = c.windows.weekly
    assert.equal(w.rate_changed, false, c.model)
    assert.equal(w.possible_change, true, c.model)
    assert.equal(w.change.clear, false, c.model)
  }
  // The next run is back at the usual rate: week 7 was an odd run.
  for (const c of summarize(runsOf(9), PRICING, PLANS).series[0].cells) {
    const w = c.windows.weekly
    assert.equal(w.rate_changed, false, c.model)
    assert.equal(w.possible_change, false, c.model)
    assert.deepEqual(w.dropped_run_ids, [rs[7].run_id], c.model)
  }
})

test('series: an odd run long before a change does not hide the change', () => {
  for (const seed of [1, 2, 3]) {
    const rs = threeModelRuns({ factorFrom: 6, factor: 2, outside: { week: 1, factor: 4 }, seed })
    const s = summarize(rs, PRICING, PLANS).series[0]
    const w3 = s.cells.find(c => c.model === 'p3').windows.weekly
    assert.equal(w3.cut_at, rs[6].started_at, `seed ${seed}`)
    assert.ok(w3.slope.lo <= 6 && 6 <= w3.slope.hi, `seed ${seed}: ${JSON.stringify(w3.slope)}`)
    for (const m of ['p1', 'p2']) assert.equal(s.cells.find(c => c.model === m).windows.weekly.rate_changed, true, `${m} seed ${seed}`)
  }
})

test('series: a change larger than three times is placed, and a model with no run since is marked', () => {
  for (const factor of [8, 1 / 8]) {
    const rs = threeModelRuns({ factorFrom: 6, factor, p3Scale: 1, p3Until: 6, seed: 2 })
    const s = summarize(rs, PRICING, PLANS).series[0]
    const w1 = s.cells.find(c => c.model === 'p1').windows.weekly
    assert.equal(w1.rate_changed, true, `factor ${factor}`)
    assert.equal(w1.cut_at, rs[6].started_at, `factor ${factor}`)
    assert.equal(s.cells.find(c => c.model === 'p3').windows.weekly.predates_change, rs[6].started_at, `factor ${factor}`)
  }
})

test('series: a change placed by the series names its first run since, and runs that share a start time are fine', () => {
  const rs = threeModelRuns({ factorFrom: 3, factor: 1.5, p3Scale: 1, q: 0.1, seed: 4 })
  for (const c of summarize(rs, PRICING, PLANS).series[0].cells) {
    const w = c.windows.weekly
    assert.equal(w.change.since, rs[3].started_at, c.model)
    assert.equal(w.change.since_run_id, rs[3].run_id, c.model)
  }
  // A manual and a scheduled run that started in the same second. The later one by run id
  // differs from the other.
  const rnd = rng(9)
  const rates = { p1: 0.3, p2: 3 }
  const week = w => new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const runs = [0, 1, 2, 3].map(w => standardRun({ start: week(w), offset: rnd(), rates, seed: 300 + w }))
  const a = standardRun({ start: week(4), offset: rnd(), rates, seed: 400 })
  const b = standardRun({ start: week(4), offset: rnd(), rates: { p1: 0.3, p2: 12 }, seed: 401 })
  a.run_id += '-a'
  b.run_id += '-b'
  const w = summarize([...runs, a, b], PRICING, PLANS).series[0].cells.find(c => c.model === 'p2').windows.weekly
  assert.ok(w.run_ids.length >= 1)
})

// Weekly runs of three models. `allOdd` maps a week to a factor by which outside usage
// raises every block of that run, `sharpOdd` the same for the block of the model that
// works most that week. In week `short` the run failed after two small units of p3.
// modelFactor { model: [from, factor] } changes the rate of one model only.
function oddSeriesRuns({ weeks = 8, factorFrom = Infinity, factor = 1, modelFactor = {}, allOdd = {}, sharpOdd = {}, short = null, q = 1, seed = 1 }) {
  const rnd = rng(seed)
  const rates = { p1: 2.3, p2: 4.1, p3: 3 }
  const out = []
  for (let w = 0; w < weeks; w++) {
    const k = (w >= factorFrom ? factor : 1) * (allOdd[w] ?? 1)
    const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const sharp = w % 2 ? 'p1' : 'p2'
    const extra = m => (m === sharp ? (sharpOdd[w] ?? 1) : 1) * (modelFactor[m] && w >= modelFactor[m][0] ? modelFactor[m][1] : 1)
    const sim = new Sim({ start, rates: Object.fromEntries(Object.entries(rates).map(([m, v]) => [m, v * k * extra(m)])), meters: [{ id: 'weekly', kind: 'weekly', primary: true, q, offset: rnd() * q, startPp: 5 + Math.floor(rnd() * 40) }] })
    sim.read().read()
    if (w === short) {
      sim.meta.status = 'partial'
      sim.unit({ model: 'p3', task: 't1', wu: 0.015 }).read().unit({ model: 'p3', task: 't2', wu: 0.045 }).read()
    } else {
      sim.suite('p3', 'low', { scale: 0.15 })
      sim.suite(sharp === 'p1' ? 'p2' : 'p1', 'low', { scale: 0.15 })
      for (let i = 0; i < 4; i++) sim.suite(sharp, 'low', { scale: 0.9 + 0.2 * rnd() })
    }
    out.push(sim.wait(60_000).read().result())
  }
  return out
}
const weeklyOf = (rs, opts) => summarize(rs, PRICING, PLANS, opts).series[0].cells.map(c => ({ model: c.model, ...c.windows.weekly }))

test('series: one odd run and a short newest run are never a clear change', () => {
  // The newest run holds two small units of one model. It says almost nothing, so the
  // change that the odd run suggests rests on one run, and stays possible.
  for (let seed = 1; seed <= 8; seed++) {
    for (const w of weeklyOf(oddSeriesRuns({ allOdd: { 6: 3 }, short: 7, seed }))) assert.equal(w.rate_changed, false, `seed ${seed} ${w.model}`)
  }
})

test('series: two odd runs in a row and a normal newest run are rarely a clear change', () => {
  let clear = 0
  for (let seed = 1; seed <= 10; seed++) if (weeklyOf(oddSeriesRuns({ allOdd: { 5: 3, 6: 3 }, seed })).some(w => w.rate_changed)) clear++
  assert.ok(clear <= 1, `clear in ${clear} of 10`)
})

test('series: a change that one model alone shows, where the others show none, keeps the earlier figure', () => {
  // Every model reads three times too high in run 6, and run 7 is normal again. In run 7
  // the model with the repeated block shows the old rate, so the series favours no change.
  // A model that did little work in run 7 cannot tell alone: its figure is from before.
  const rates = { p1: 2.3, p2: 4.1, p3: 3 }
  let lone = 0
  let high = 0
  for (let seed = 1; seed <= 10; seed++) {
    const rs = oddSeriesRuns({ allOdd: { 6: 3 }, seed })
    for (const w of weeklyOf(rs)) {
      assert.equal(w.rate_changed, false, `seed ${seed} ${w.model}`)
      if (w.lone_change) {
        lone++
        // From run 6, or from run 5 for a model that did little work in run 5.
        assert.ok([rs[5].started_at, rs[6].started_at].includes(w.lone_change), `seed ${seed} ${w.model}: ${w.lone_change}`)
        assert.equal(w.possible_change, false)
        assert.equal(w.runs_agree, false)
        assert.ok(w.run_ids.every(id => rs.find(r => r.run_id === id).started_at < w.lone_change), `seed ${seed} ${w.model}`)
        assert.ok(w.slope.lo <= rates[w.model] && rates[w.model] <= w.slope.hi, `seed ${seed} ${w.model}: ${JSON.stringify(w.slope)}`)
      }
      if (w.possible_change && w.slope && w.slope.lo > rates[w.model]) high++
    }
  }
  // Where the series cannot tell, a possible change with a high figure remains.
  assert.ok(lone >= 4, `lone in ${lone} cells`)
  assert.ok(high <= 3, `possible and too high in ${high} of 30 cells`)
})

test('series: runs that the other models show as odd are left out of a model with little work', () => {
  // p3 does little work in every run, so alone it cannot tell odd runs from a change.
  for (let seed = 1; seed <= 10; seed++) {
    const rs = oddSeriesRuns({ allOdd: { 3: 5, 5: 5 }, seed })
    for (const w of weeklyOf(rs)) assert.equal(w.rate_changed, false, `seed ${seed} ${w.model}`)
    const p3 = weeklyOf(rs).find(w => w.model === 'p3')
    assert.ok(p3.slope.lo <= 3 && 3 <= p3.slope.hi, `seed ${seed}: ${JSON.stringify(p3.slope)}`)
  }
})

test('series: odd runs at the old end of the pool are told apart by older runs', () => {
  for (const seed of [1, 2, 3]) {
    // One odd run that becomes the oldest pooled run. The two runs before it are context.
    const ten = oddSeriesRuns({ weeks: 10, allOdd: { 2: 2 }, seed })
    const s = summarize(ten, PRICING, PLANS).series[0]
    assert.deepEqual(s.pool_run_ids, ten.slice(2).map(r => r.run_id))
    for (const w of weeklyOf(ten)) {
      assert.equal(w.rate_changed, false, `seed ${seed} ${w.model}`)
      assert.equal(w.possible_change, false, `seed ${seed} ${w.model}`)
    }
    assert.ok(weeklyOf(ten).find(w => w.model === 'p2').dropped_run_ids.includes(ten[2].run_id))
    // An odd pair after one normal run, as the pool slides over it.
    const nine = oddSeriesRuns({ weeks: 9, allOdd: { 2: 2, 3: 2 }, seed })
    for (const w of weeklyOf(nine)) assert.equal(w.rate_changed, false, `pair, seed ${seed} ${w.model}`)
    // The first run of a series was odd. Nothing is older, and one run is not a change.
    for (const w of weeklyOf(oddSeriesRuns({ allOdd: { 0: 2 }, seed }))) {
      assert.equal(w.rate_changed, false, `first, seed ${seed} ${w.model}`)
      assert.equal(w.possible_change, false, `first, seed ${seed} ${w.model}`)
    }
  }
})

test('series: an odd run just before a change does not move the cut, nor the earlier figure', () => {
  for (const seed of [1, 2, 3]) {
    const rs = oddSeriesRuns({ weeks: 9, factorFrom: 6, factor: 2, allOdd: { 5: 4 }, seed })
    for (const w of weeklyOf(rs).filter(x => x.model !== 'p3')) {
      assert.equal(w.rate_changed, true, `seed ${seed} ${w.model}`)
      assert.equal(w.cut_at, rs[6].started_at, `seed ${seed} ${w.model}`)
      assert.ok(w.change.ratio.lo <= 2 && 2 <= w.change.ratio.hi, `seed ${seed} ${w.model}: ${JSON.stringify(w.change.ratio)}`)
    }
  }
})

// The true rates of oddSeriesRuns, and two checks on a published figure.
const ODD_BASE = { p1: 2.3, p2: 4.1, p3: 3 }
const isMarked = w => !!(w.rate_changed || w.possible_change || w.pending_change || w.predates_change || w.lone_change)
// The truth lies outside the range by more than 10 percent.
const missesBy10 = (w, t) => !!w.slope && (t < w.slope.lo / 1.1 || t > w.slope.hi * 1.1)

test('series: a run that reads lower than an odd run is not odd', () => {
  // Outside usage only raises a reading. p1 reads three times high on its repeated block in
  // runs 3 and 7. The runs between them read lower, and they are normal.
  for (let seed = 1; seed <= 6; seed++) {
    for (const w of weeklyOf(oddSeriesRuns({ sharpOdd: { 3: 3, 7: 3 }, seed }))) {
      if (w.model !== 'p3' && !isMarked(w)) assert.ok(!missesBy10(w, ODD_BASE[w.model]), `seed ${seed} ${w.model}: ${JSON.stringify(w.slope)}`)
    }
  }
  // A true fall to 0.67 from run 4, with outside usage on the repeated block of p2 in run 6.
  // The run before the fall reads higher than the runs after it, and it is not odd either.
  for (let seed = 1; seed <= 6; seed++) {
    const rs = oddSeriesRuns({ factorFrom: 4, factor: 0.67, sharpOdd: { 6: 1.5 }, seed })
    const ws = weeklyOf(rs)
    for (const w of ws) if (w.model !== 'p3' && !isMarked(w)) assert.ok(!missesBy10(w, ODD_BASE[w.model] * 0.67), `fall, seed ${seed} ${w.model}: ${JSON.stringify(w.slope)}`)
    assert.ok(ws.some(w => w.rate_changed || w.possible_change || w.pending_change), `fall, seed ${seed}: no change shown`)
    for (const w of ws) if (w.cut_at) assert.equal(w.cut_at, rs[4].started_at, `fall, seed ${seed} ${w.model}`)
  }
})

test('series: a fall that one model shows is never replaced by the figure from before', () => {
  // One run 1.3 or 1.4 times high near the old end of the pool. The newer runs read lower:
  // a fall, which outside usage cannot cause, so the figure of the newer runs stands.
  for (let seed = 1; seed <= 6; seed++) {
    for (const [weeks, allOdd] of [[10, { 3: 1.4 }], [9, { 2: 1.3 }]]) {
      for (const w of weeklyOf(oddSeriesRuns({ weeks, allOdd, seed }))) {
        assert.equal(w.lone_change, null, `weeks ${weeks}, seed ${seed} ${w.model}`)
        if (w.model !== 'p3') assert.ok(!missesBy10(w, ODD_BASE[w.model]), `weeks ${weeks}, seed ${seed} ${w.model}: ${JSON.stringify(w.slope)}`)
      }
    }
  }
})

test('series: two odd runs on the repeated block of one model are not a clear change', () => {
  // The other models work most in the runs between and after them, and show the old rate.
  for (let seed = 1; seed <= 5; seed++) {
    for (const o of [{ sharpOdd: { 4: 1.5, 6: 1.5 } }, { sharpOdd: { 5: 2, 7: 2 } }, { sharpOdd: { 1: 2, 3: 2 } }, { allOdd: { 4: 1.5, 6: 1.5 } }]) {
      for (const w of weeklyOf(oddSeriesRuns({ ...o, seed }))) assert.equal(w.rate_changed, false, `${JSON.stringify(o)}, seed ${seed} ${w.model}`)
    }
  }
})

test('series: in a young series, a newest run that reads high is marked', () => {
  for (let seed = 1; seed <= 5; seed++) {
    for (const [weeks, at, f] of [[3, 2, 3], [3, 2, 2], [4, 3, 3]]) {
      const ws = weeklyOf(oddSeriesRuns({ weeks, allOdd: { [at]: f }, seed }))
      for (const w of ws) if (w.model !== 'p3' && !isMarked(w)) assert.ok(!missesBy10(w, ODD_BASE[w.model]), `weeks ${weeks}, seed ${seed} ${w.model}: ${JSON.stringify(w.slope)}`)
      assert.ok(ws.some(isMarked), `weeks ${weeks}, seed ${seed}: no mark`)
    }
  }
})

test('series: a figure from before a possible rise never carries a change of its own', () => {
  for (let seed = 1; seed <= 5; seed++) {
    for (const o of [{ allOdd: { 6: 2 } }, { sharpOdd: { 6: 2 } }, { allOdd: { 5: 1.5 } }, { weeks: 9, allOdd: { 6: 3, 7: 3 } }]) {
      for (const w of weeklyOf(oddSeriesRuns({ ...o, seed }))) {
        if (!w.lone_change) continue
        assert.equal(w.possible_change, false, `${JSON.stringify(o)}, seed ${seed} ${w.model}`)
        assert.ok(!missesBy10(w, ODD_BASE[w.model]), `${JSON.stringify(o)}, seed ${seed} ${w.model}: ${JSON.stringify(w.slope)}`)
      }
    }
  }
})

test('series: a rise that a model with little work shows alone keeps the bound from before', () => {
  // p3 does so little work that its runs give only an upper bound. In the newest run p3
  // alone reads 400 times high: outside usage during its block. p1 and p2 are normal.
  for (let seed = 1; seed <= 3; seed++) {
    const rnd = rng(seed)
    const rs = []
    for (let w = 0; w < 8; w++) {
      const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
      const sharp = w % 2 ? 'p1' : 'p2'
      const rates = { ...ODD_BASE, p3: ODD_BASE.p3 * (w === 7 ? 400 : 1) }
      const sim = new Sim({ start, rates, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: rnd(), startPp: 5 + Math.floor(rnd() * 40) }] })
      sim.read().read()
      sim.suite('p3', 'low', { scale: 0.003 })
      sim.suite(sharp === 'p1' ? 'p2' : 'p1', 'low', { scale: 0.15 })
      for (let i = 0; i < 4; i++) sim.suite(sharp, 'low', { scale: 0.9 + 0.2 * rnd() })
      rs.push(sim.wait(60_000).read().result())
    }
    const p3 = weeklyOf(rs).find(w => w.model === 'p3')
    assert.equal(p3.lone_change, rs[7].started_at, `seed ${seed}`)
    assert.equal(p3.possible_change, false, `seed ${seed}`)
    assert.equal(p3.status, 'upper_only', `seed ${seed}`)
    assert.ok(!p3.run_ids.includes(rs[7].run_id), `seed ${seed}`)
    assert.ok(p3.slope_hard.hi >= ODD_BASE.p3, `seed ${seed}: ${JSON.stringify(p3.slope_hard)}`)
  }
})

test('series: a real change in the newest run is not taken for outside usage', () => {
  // The model that works most in the newest run shows the change. Its own pool can place
  // the change one run earlier, at a run where it did little work. The votes at the newest
  // run favour a change, so the change stands, with a figure at the new rate.
  for (const [weeks, from, factor, seeds] of [[8, 7, 1.5, [1, 3, 8]], [7, 6, 1.5, [2, 3]], [8, 7, 2, [1]]]) {
    for (const seed of seeds) {
      const ws = weeklyOf(oddSeriesRuns({ weeks, factorFrom: from, factor, seed }))
      for (const w of ws) assert.equal(w.lone_change, null, `x${factor} from ${from}, seed ${seed} ${w.model}`)
      const shown = ws.filter(w => w.possible_change || w.rate_changed)
      assert.ok(shown.length > 0, `x${factor} from ${from}, seed ${seed}`)
      for (const w of shown) assert.ok(!missesBy10(w, ODD_BASE[w.model] * factor), `x${factor} from ${from}, seed ${seed} ${w.model}: ${JSON.stringify(w.slope)}`)
    }
  }
})

test('series: a figure from before a change says that the runs do not agree', () => {
  let pending = 0
  for (let seed = 1; seed <= 5; seed++) {
    for (const w of weeklyOf(oddSeriesRuns({ factorFrom: 7, factor: 2, seed }))) {
      if (w.pending_change || w.predates_change || w.lone_change) {
        assert.equal(w.runs_agree, false, `seed ${seed} ${w.model}`)
        if (w.pending_change) pending++
      }
    }
  }
  assert.ok(pending > 0)
})

test('series: a rise of one model that three of its runs carry is not taken for outside usage', () => {
  // p1 works most in the odd runs. Its rate doubles from run 3. From 8 runs on, runs 3, 5
  // and 7 carry the rise, so the figure of p1 is at the new rate, not from before it.
  for (const weeks of [8, 9]) {
    for (let seed = 1; seed <= 3; seed++) {
      const p1 = weeklyOf(oddSeriesRuns({ weeks, modelFactor: { p1: [3, 2] }, seed })).find(w => w.model === 'p1')
      assert.equal(p1.lone_change, null, `weeks ${weeks}, seed ${seed}`)
      assert.ok(p1.possible_change || p1.rate_changed, `weeks ${weeks}, seed ${seed}: no change shown`)
      assert.ok(!missesBy10(p1, ODD_BASE.p1 * 2), `weeks ${weeks}, seed ${seed}: ${JSON.stringify(p1.slope)}`)
    }
  }
})

test('series: a change right after the first run is shown once three runs carry it', () => {
  // Every model changes from run 1, before any model has two runs with much work. With 8
  // runs, three runs of each model with much work carry the new rate.
  for (const factor of [1.5, 2]) {
    for (let seed = 1; seed <= 3; seed++) {
      const ws = weeklyOf(oddSeriesRuns({ weeks: 8, factorFrom: 1, factor, seed }))
      assert.ok(ws.some(w => w.possible_change || w.rate_changed), `x${factor}, seed ${seed}: no change shown`)
      for (const w of ws) {
        assert.equal(w.lone_change, null, `x${factor}, seed ${seed} ${w.model}`)
        if (w.model !== 'p3') assert.ok(!missesBy10(w, ODD_BASE[w.model] * factor), `x${factor}, seed ${seed} ${w.model}: ${JSON.stringify(w.slope)}`)
      }
    }
  }
})

test('series: outside usage in the second run of a model with much work is not taken for its rate', () => {
  // p1 works most in runs 1 and 3. Run 3 saw outside usage on the work of p1. Run 1 is not
  // odd: outside usage only raises a reading. The figure of p1 is from before run 3, marked.
  for (let seed = 1; seed <= 4; seed++) {
    const rs = oddSeriesRuns({ weeks: 5, sharpOdd: { 3: 1.6 }, seed })
    const p1 = weeklyOf(rs).find(w => w.model === 'p1')
    assert.ok(!p1.dropped_run_ids.includes(rs[1].run_id), `seed ${seed}: ${JSON.stringify(p1.dropped_run_ids)}`)
    assert.ok(isMarked(p1), `seed ${seed}: no mark`)
    if (p1.lone_change) assert.ok(!missesBy10(p1, ODD_BASE.p1), `seed ${seed}: ${JSON.stringify(p1.slope)}`)
  }
})

test('series: outside usage in one run of a young series places no change', () => {
  // Four runs. Run 2 saw outside usage on the work of p2. The first point has one run
  // before it, and there the other models cannot show that their rate held.
  for (let seed = 1; seed <= 4; seed++) {
    const ws = weeklyOf(oddSeriesRuns({ weeks: 4, sharpOdd: { 2: 1.3 }, seed }))
    for (const w of ws) assert.equal(w.cut_at, null, `seed ${seed} ${w.model}`)
    const p2 = ws.find(w => w.model === 'p2')
    assert.ok(!missesBy10(p2, ODD_BASE.p2) || isMarked(p2), `seed ${seed}: ${JSON.stringify(p2.slope)}`)
    if (p2.lone_change) assert.ok(!missesBy10(p2, ODD_BASE.p2), `seed ${seed}: ${JSON.stringify(p2.slope)}`)
  }
})

test('poolCellWindow and poolSeries: empty input', () => {
  assert.deepEqual(poolSeries([], null), [])
  assert.equal(poolCellWindow([], { model: 'p1', effort: 'low' }, 'weekly'), null)
})

test('the published summary holds no raw series', () => {
  const s = summarize([standardRun({ start: '2026-06-04T03:00:00Z', offset: 0.2, rates: { p1: 0.3, p2: 3 } })], PRICING, PLANS)
  const text = JSON.stringify(s)
  assert.ok(!text.includes('"raw"'))
  assert.ok(!text.includes('"segments":['))
  // And it survives a round trip through JSON with every number finite or null.
  const walk = v => {
    if (typeof v === 'number') assert.ok(Number.isFinite(v))
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(JSON.parse(text))
})

test('scoped bucket fallback: when unscoped weekly stays flat and a scoped weekly moves, cell selects the scoped bucket', () => {
  const meters = [
    { id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.01, ratio: 0 },
    { id: 'weekly:3p', kind: 'weekly', scope: '3p', q: 0.1, offset: 0.02, ratio: 1 },
  ]
  const sim = new Sim({ meters, rates: { p2: 4 } })
  sim.read().read().suite('p2').suite('p2')
  const r = sim.result()
  const a = analyzeResult(r, PRICING)
  assert.equal(mainWindow(a).id, 'weekly')
  assert.equal(mainEstimate(a, { model: 'p2', effort: 'low' }).window_id, 'weekly:3p')
  const s = summarize([r], PRICING, PLANS)
  assert.equal(s.series[0].cells[0].main_window_id, 'weekly:3p')
  assert.equal(s.series[0].cells[0].windows['weekly:3p'].status, 'estimate')
})

test('suiteSize invariance: an excluded odd run with huge token count does not distort the pooled suite size', () => {
  const mk = (w, { rate = 3, scale = 1 } = {}) => {
    const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const sim = new Sim({ start, rates: { p1: rate }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.1, offset: 0.03 }] })
    sim.read().read()
    for (let i = 0; i < 3; i++) sim.suite('p1', 'low', { scale })
    return sim.wait(60_000).read().result()
  }
  const clean = [0, 1, 2, 4, 5].map(w => mk(w))
  const oddHuge = mk(3, { rate: 15, scale: 8 }) // 5x rate (dropped) + 8x tokens
  const sClean = summarize(clean, PRICING, PLANS).series[0].cells[0]
  const sWithOdd = summarize([...clean, oddHuge], PRICING, PLANS).series[0].cells[0]
  assert.deepEqual(sWithOdd.windows.weekly.dropped_run_ids, [oddHuge.run_id])
  assert.ok(Math.abs(sWithOdd.suite.work_units - sClean.suite.work_units) < 1e-9, `suiteSize leaked dropped run: ${sWithOdd.suite.work_units} vs ${sClean.suite.work_units}`)
  assert.ok(Math.abs(sWithOdd.windows.weekly.pp_per_suite.median - sClean.windows.weekly.pp_per_suite.median) < 1e-9)
})

// ---------------------------------------------------------------------------------------
// Review of the change that added per-run suite sizes, probe matching and the shifted grid

test('weight_sensitivity: the other weightings use the same runs, spare runs included', () => {
  // Input tokens only, so every weighting counts the same work and the figure cannot move.
  const run = (w, { scale = 1, tasks = SUITE, suites = 3 } = {}) => {
    const rnd = rng(w + 1)
    const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const sim = new Sim({ start, rates: { p1: 3 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.01, offset: 0.003, startPp: 10 + 20 * rnd() }] })
    sim.read().read()
    for (let i = 0; i < suites; i++) for (const t of tasks) sim.unit({ model: 'p1', task: t, wu: TASK_WORK[t] * scale * (0.85 + 0.3 * rnd()) }).read()
    return sim.wait(60_000).read().result()
  }
  // The tasks used twice the tokens in the three older runs.
  const fell = summarize([run(0, { scale: 2 }), run(1, { scale: 2 }), run(2, { scale: 2 }), run(3), run(4)], PRICING, PLANS).series[0].cells[0]
  assert.ok(fell.windows.weekly.spare_run_ids.length > 0, 'the precision target left spare runs')
  assert.ok(fell.weight_sensitivity < 1e-9, String(fell.weight_sensitivity))
  assert.equal(fell.weight_sensitivity_unfit, false)
  // The newest run has no unit of t3: only the spare runs complete the suite.
  const partial = summarize([run(0), run(1), run(2), run(3, { tasks: ['t1', 't2'], suites: 30 })], PRICING, PLANS).series[0].cells[0]
  assert.ok(partial.windows.weekly.spare_run_ids.length > 0)
  assert.ok(partial.weight_sensitivity < 1e-9, String(partial.weight_sensitivity))
  assert.equal(partial.weight_sensitivity_unfit, false)
})

test('weight_sensitivity: the other weightings use the display step of the main figure', () => {
  // Input tokens only, so every weighting counts the same work and the true sensitivity is 0.
  // The display moves in whole points but declares 0.5. The rate rises four times after the
  // fifth run, and the figure since that change has a step of 0.5 from its own runs. Over all
  // seven runs the step is 1.
  const run = (w, rate, seed) => {
    const rnd = rng(seed)
    const start = new Date(Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const sim = new Sim({ start, rates: { p1: rate }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: 0.37, startPp: 5 + Math.floor(60 * rnd()) + 0.2 }] })
    sim.read().read()
    for (let i = 0; i < 3; i++) for (const t of SUITE) sim.unit({ model: 'p1', task: t, wu: TASK_WORK[t] * (0.85 + 0.3 * rnd()) }).read()
    const r = sim.wait(60_000).read().result()
    for (const e of r.events) if (e.type === 'meter') for (const x of e.windows) x.step_pp = 0.5
    return r
  }
  const runs = Array.from({ length: 7 }, (_, w) => run(w, w < 5 ? 1.5 : 6, 2400 + w))
  const c = summarize(runs, PRICING, PLANS).series[0].cells[0]
  assert.ok(c.windows.weekly.cut_at, 'the figure is cut at the change')
  assert.equal(c.windows.weekly.step_pp, 0.5)
  assert.equal(c.weight_sensitivity, 0)
  assert.equal(c.weight_sensitivity_unfit, false)
})

test('meter probes: a probe on the model of the block counts as its work under a short cell name', () => {
  // The harness takes the short name "small" for the cell and reports the full id for the
  // task units and for the probe. Every probe costs the meter at the rate of the cell.
  const figure = (cellName, probeId) => {
    const sim = new Sim({ rates: {}, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.001, offset: 0.0003, startPp: 10 }] })
    const probe = () => sim.unit({ model: 'small', task: 'meter_probe', role: 'meter_probe', wu: 0.02, pp: 0.02, usage: { [probeId]: { ...emptyUsage(), input: 20_000 } } }).read()
    probe()
    probe()
    for (let s = 0; s < 3; s++) for (const t of SUITE) {
      sim.unit({ model: cellName, task: t, pp: TASK_WORK[t], usage: { 'vendor-small-5': { ...emptyUsage(), input: Math.round(TASK_WORK[t] * 1e6) } } })
      probe()
    }
    return analyzeResult(sim.wait(60_000).read().result(), PRICING).cells.find(c => c.model === cellName).windows.weekly
  }
  const short = figure('small', 'vendor-small-5')
  const full = figure('vendor-small-5', 'vendor-small-5')
  assert.ok(Math.abs(short.pp_per_suite.median - 1) < 0.005, String(short.pp_per_suite.median))
  assert.equal(short.work_spanned, full.work_spanned)
  // A probe on another model stays out of the work of the block.
  const other = figure('small', 'vendor-other-1')
  assert.ok(other.work_spanned < short.work_spanned)
})

test('meter probes: a probe on a helper model that the task units also used is not work of the block', () => {
  // The units of a large model also report a little use of a small helper model. The probe
  // runs on that small model. It did not run on the model of the block, so its tokens stay
  // out of the work, with the helper or without it.
  const figure = helper => {
    const sim = new Sim({ rates: {}, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 0.001, offset: 0.0003, startPp: 10 }] })
    const probe = () => sim.unit({ model: 'vendor-large-5', task: 'meter_probe', role: 'meter_probe', wu: 0.02, pp: 0.004, usage: { 'vendor-small-5': { ...emptyUsage(), input: 20_000 } } }).read()
    probe()
    probe()
    for (let s = 0; s < 4; s++) for (const t of SUITE) {
      const usage = { 'vendor-large-5': { ...emptyUsage(), input: Math.round(TASK_WORK[t] * 1e6), output: 1000 } }
      if (helper) usage['vendor-small-5'] = { ...emptyUsage(), input: 1000, output: 10 }
      sim.unit({ model: 'vendor-large-5', task: t, pp: TASK_WORK[t], usage })
      probe()
    }
    return analyzeResult(sim.wait(60_000).read().result(), PRICING).cells.find(c => c.model === 'vendor-large-5').windows.weekly
  }
  const plain = figure(false)
  const withHelper = figure(true)
  // The helper adds a little work of its own (1,050 units of weight per unit), the probes none.
  assert.ok(withHelper.work_spanned - plain.work_spanned < 0.02, `${plain.work_spanned} ${withHelper.work_spanned}`)
  assert.ok(Math.abs(withHelper.pp_per_suite.median / plain.pp_per_suite.median - 1) < 0.02, `${plain.pp_per_suite.median} ${withHelper.pp_per_suite.median}`)
})

test('displayStep: values near one another are no grid when a rise is off it', () => {
  // A whole-percent display that moved from 40 to 42 in steps of 1. Before the fix the
  // three values fitted a "step" of 41.
  assert.equal(displayStep([[40, 41, 42]], 1), 1)
  assert.equal(displayStep([[60, 61, 62, 63]], 1), 1)
  // The same values from runs in which the window did not move: no rise to rule the step out,
  // but values on one grid line are one piece of evidence, not three.
  assert.equal(displayStep([[40], [41], [42]], 1), 1)
  assert.equal(displayStep([[40, 40], [41, 41], [42, 42]], 1), 1)
  assert.equal(displayStep([[60, 60, 60], [61, 61], [62]], 1), 1)
  const sim = new Sim({ rates: { p1: 0.4 }, meters: [{ id: 'weekly', kind: 'weekly', primary: true, q: 1, offset: 0.37, startPp: 40 }] })
  sim.read().read()
  for (let i = 0; i < 5; i++) sim.suite('p1')
  const a = analyzeResult(sim.wait(60_000).read().result(), PRICING)
  assert.equal(a.windows.weekly.step_pp, 1)
  assert.ok(!a.flags.some(f => f.startsWith('coarser_step_seen')), a.flags.join(','))
  assert.equal(cellOf(a, 'p1').windows.weekly.status, 'estimate')
})
