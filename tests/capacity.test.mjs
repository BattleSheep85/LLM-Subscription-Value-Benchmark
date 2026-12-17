import test from 'node:test'
import assert from 'node:assert/strict'
import { edgeSpan, slopeInterval, costPerPoint } from '../shared/stats.mjs'
import { capacityByCell, PERIODS_PER_MONTH } from '../shared/analyze.mjs'

const close = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps

function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

test('edgeSpan: cost and movement between the first and the last display step', () => {
  const pts = [
    { x: 0, d: 10 },
    { x: 1, d: 10 },
    { x: 2, d: 11 },
    { x: 3, d: 11 },
    { x: 4, d: 11 },
    { x: 5, d: 12 },
  ]
  const e = edgeSpan(pts)
  assert.equal(e.steps, 1)
  assert.equal(e.nSteps, 2)
  assert.equal(e.costLo, 2) // from the reading after the first step to the reading before the last
  assert.equal(e.costHi, 4) // from the reading before the first step to the reading after the last
  assert.equal(e.cost, 3) // middle of gap to middle of gap
  assert.ok(close(e.variance, 2 / 12))
})

test('edgeSpan: fewer than two steps gives no figure', () => {
  assert.equal(edgeSpan([]), null)
  assert.equal(edgeSpan([{ x: 0, d: 5 }, { x: 1, d: 5 }, { x: 2, d: 5 }]), null)
  assert.equal(edgeSpan([{ x: 0, d: 5 }, { x: 1, d: 6 }, { x: 2, d: 6 }]), null)
})

test('edgeSpan: a step seen after a wait with no own cost belongs to the gap before it', () => {
  const pts = [
    { x: 0, d: 10 },
    { x: 1, d: 10 },
    { x: 1, d: 11 }, // a second reading after a wait, no work in between
    { x: 2, d: 11 },
    { x: 3, d: 12 },
  ]
  const e = edgeSpan(pts)
  assert.equal(e.steps, 1)
  assert.equal(e.costHi, 3) // the first step may have happened anywhere in [0, 1]
  assert.equal(e.costLo, 1)
  assert.equal(e.cost, 2)
})

test('edgeSpan: a step before any own cost is not counted', () => {
  const pts = [
    { x: 0, d: 10 },
    { x: 0, d: 11 }, // the display rose while the benchmark did nothing
    { x: 1, d: 11 },
    { x: 2, d: 12 },
  ]
  assert.equal(edgeSpan(pts), null)
})

test('edgeSpan: its bounds always contain the exact interval, and the truth', () => {
  const r = rng(7)
  for (let trial = 0; trial < 300; trial++) {
    const usdPerPp = 0.2 + r() * 5
    const offset = r()
    const pts = []
    let x = 0
    for (let i = 0; i < 60; i++) {
      pts.push({ x, d: Math.floor(10 + offset + x / usdPerPp) })
      x += 0.02 + r() * 0.4
    }
    const e = edgeSpan(pts)
    if (!e) continue
    const lo = e.costLo / e.steps
    const hi = e.costHi / e.steps
    assert.ok(lo <= usdPerPp + 1e-9 && usdPerPp <= hi + 1e-9, `truth ${usdPerPp} outside [${lo}, ${hi}]`)
    const c = costPerPoint(slopeInterval(pts, 1))
    assert.ok(c.cLo >= lo - 1e-9 && c.cHi <= hi + 1e-9, 'the pairwise interval is at least as tight')
  }
})

test('edgeSpan: the step-to-step figure is unbiased when runs stop on a display step', () => {
  const r = rng(11)
  const truth = 0.5
  let cost = 0
  let steps = 0
  for (let run = 0; run < 400; run++) {
    const offset = r()
    const pts = []
    let x = 0
    const first = Math.floor(10 + offset)
    for (let i = 0; i < 500; i++) {
      const d = Math.floor(10 + offset + x / truth)
      pts.push({ x, d })
      if (d - first >= 2) break
      x += 0.02 + r() * 0.08
    }
    const e = edgeSpan(pts)
    if (!e) continue
    cost += e.cost
    steps += e.steps
  }
  const bias = cost / steps / truth - 1
  assert.ok(Math.abs(bias) < 0.03, `bias ${(bias * 100).toFixed(1)}%`)
})

function latestWith(cells, weekly = {}) {
  return {
    windows: {
      weekly: { id: 'weekly', kind: 'weekly', scope: null, primary: true, consistent: true, usd_per_pp: { lo: 0.4, mid: 0.5, hi: 0.6 }, ...weekly },
      session: { id: 'session', kind: 'session', scope: null, primary: null, consistent: true, usd_per_pp: { lo: 0.01, mid: 0.02, hi: 0.03 } },
    },
    cells,
  }
}

const cell = (model, effort, suiteUsd, direct = null) => ({
  model,
  effort,
  suite_usd: suiteUsd,
  suite_tokens: suiteUsd == null ? null : suiteUsd * 1e6,
  suites_complete: suiteUsd == null ? 0 : 1,
  windows: { weekly: { pp_per_suite_direct: direct } },
})

test('capacityByCell: pp per suite and suites per window, month and plan dollar', () => {
  const latest = latestWith([cell('m1', 'high', 0.25), cell('m2', null, 0.05, { lo: 0.08, mid: 0.1, hi: 0.12 })])
  const older = latestWith([cell('m1', 'high', 0.35)])
  const pooled = { weekly: { usd_per_pp: 0.5, rel_error_1sigma: 0.04, n_runs: 2 } }
  const rows = capacityByCell(latest, [older, latest], pooled, { price_usd_month: 20 })
  assert.equal(rows.length, 2)

  const a = rows[0]
  assert.equal(a.window_id, 'weekly') // the longest window, not the session window
  assert.equal(a.window_kind, 'weekly')
  assert.equal(a.n_runs, 2)
  assert.ok(close(a.suite_usd, 0.3)) // mean of 0.25 and 0.35
  // A low dollars-per-point bound is a high points-per-suite bound.
  assert.ok(close(a.latest.pp_per_suite.lo, 0.3 / 0.6))
  assert.ok(close(a.latest.pp_per_suite.mid, 0.3 / 0.5))
  assert.ok(close(a.latest.pp_per_suite.hi, 0.3 / 0.4))
  assert.ok(a.latest.pp_per_suite.lo < a.latest.pp_per_suite.hi)
  assert.ok(close(a.latest.suites_per_window.mid, (100 * 0.5) / 0.3))
  assert.ok(close(a.latest.suites_per_month.mid, ((100 * 0.5) / 0.3) * PERIODS_PER_MONTH.weekly))
  assert.ok(close(a.latest.suites_per_plan_usd.mid, (((100 * 0.5) / 0.3) * PERIODS_PER_MONTH.weekly) / 20))
  assert.ok(close(a.pooled.pp_per_suite, 0.6))
  assert.equal(a.pooled.rel_error_1sigma, 0.04)
  assert.equal(a.direct_pp_per_suite, null)

  const b = rows[1]
  assert.equal(b.effort, null)
  assert.equal(b.n_runs, 1) // the older run has no such cell
  assert.deepEqual(b.direct_pp_per_suite, { lo: 0.08, mid: 0.1, hi: 0.12 })
  assert.ok(close(b.pooled.pp_per_suite, 0.1))
})

test('capacityByCell: missing pieces give nulls, never guesses', () => {
  // No complete suite for the cell.
  const noSuite = latestWith([cell('m1', 'low', null)])
  const r1 = capacityByCell(noSuite, [noSuite], { weekly: null }, { price_usd_month: 20 })[0]
  assert.equal(r1.suite_usd, null)
  assert.equal(r1.latest, null)
  assert.equal(r1.pooled, null)

  // A floor only (the display has not stepped twice): no middle and no upper bound on dollars per point.
  const floorOnly = latestWith([cell('m1', 'low', 0.2)], { usd_per_pp: { lo: 0.4, mid: null, hi: null } })
  const r2 = capacityByCell(floorOnly, [floorOnly], { weekly: { usd_per_pp: null } }, null)[0]
  assert.equal(r2.latest.pp_per_suite.mid, null)
  assert.equal(r2.latest.pp_per_suite.lo, null)
  assert.ok(close(r2.latest.pp_per_suite.hi, 0.5)) // at most this many points per suite
  assert.ok(close(r2.latest.suites_per_window.lo, 200)) // at least this many suites per window
  assert.equal(r2.latest.suites_per_plan_usd.lo, null) // no plan price known
  assert.equal(r2.pooled, null)

  // An inconsistent window gives no latest figure.
  const bad = latestWith([cell('m1', 'low', 0.2)], { consistent: false })
  assert.equal(capacityByCell(bad, [bad], { weekly: null }, null)[0].latest, null)

  // No window at all.
  assert.deepEqual(capacityByCell({ windows: {}, cells: [cell('m1', 'low', 0.2)] }, [], {}, null), [])
})

test('an empty token report is unknown cost, never a cost of zero', async () => {
  const { analyzeResult } = await import('../shared/analyze.mjs')
  const meter = (seq, at, pp) => ({ type: 'meter', seq, at, source: 'x', free: true, windows: [{ id: 'weekly', kind: 'weekly', used_pp: pp, step_pp: 1 }] })
  const result = {
    run_id: 'r',
    kind: 'manual',
    status: 'ok',
    submitter: 's',
    account: { id: 'a', plan: 'v/p', vendor: 'v' },
    harness: { adapter: 'x', surface: 'cli', version: null },
    started_at: '2026-12-01T00:00:00Z',
    finished_at: '2026-12-01T00:10:00Z',
    protocol_version: '1.0.0',
    flags: [],
    events: [
      meter(0, '2026-12-01T00:00:00Z', 10),
      { type: 'unit', seq: 1, at: '2026-12-01T00:05:00Z', role: 'suite', cell: { model: 'm', effort: null }, task: 't', duration_ms: 1, ok: true, usage_by_model: {} },
      meter(2, '2026-12-01T00:06:00Z', 12),
    ],
  }
  const a = analyzeResult(result, { schema_version: 1, currency: 'USD', unit: 'per_million_tokens', models: [] })
  assert.ok(a.flags.includes('no_token_report'))
  assert.ok(a.flags.includes('cost_incomplete'))
  assert.equal(a.cost.complete, false)
})
