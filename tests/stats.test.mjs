import { test } from 'node:test'
import assert from 'node:assert/strict'
import { slopeInterval, intersectIntervals, costPerPoint, segmentByWindow, estimateWindow, ratioInterval } from '../shared/stats.mjs'

// Small deterministic generator so the tests do not depend on Math.random.
function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

function simulate({ s, a, q, costs, offset = 0, mode = 'floor' }) {
  let x = 0
  const pts = []
  const show = p => {
    const v = (p + offset) / q
    const k = mode === 'round' ? Math.round(v) : mode === 'ceil' ? Math.ceil(v) : Math.floor(v)
    return k * q
  }
  pts.push({ x, d: show(a) })
  for (const c of costs) {
    x += c
    pts.push({ x, d: show(a + s * x) })
  }
  return pts
}

test('the true slope always lies inside the interval (floor, round and ceil displays)', () => {
  const r = rng(42)
  for (let trial = 0; trial < 400; trial++) {
    const s = 0.05 + r() * 5
    const a = r() * 60
    const q = [1, 0.1, 0.5, 5][Math.floor(r() * 4)]
    const n = 2 + Math.floor(r() * 30)
    const costs = Array.from({ length: n }, () => 0.01 + r() * 2)
    const mode = ['floor', 'round', 'ceil'][trial % 3]
    const pts = simulate({ s, a, q, costs, mode, offset: r() * q })
    const it = slopeInterval(pts, q)
    assert.ok(it.consistent, `trial ${trial} should be consistent`)
    assert.ok(it.sLo <= s + 1e-9, `trial ${trial}: sLo ${it.sLo} > s ${s}`)
    assert.ok(it.sHi >= s - 1e-9, `trial ${trial}: sHi ${it.sHi} < s ${s}`)
  }
})

test('the interval tightens as the meter spans more steps', () => {
  const few = simulate({ s: 1, a: 0.3, q: 1, costs: Array(3).fill(0.5) })
  const many = simulate({ s: 1, a: 0.3, q: 1, costs: Array(40).fill(0.5) })
  const a = costPerPoint(slopeInterval(few, 1))
  const b = costPerPoint(slopeInterval(many, 1))
  assert.equal(a.bounded, false, 'one step of movement cannot bound the plan from above')
  assert.equal(b.bounded, true)
  assert.ok(b.relHalfWidth < 0.06, `expected a tight interval, got ${b.relHalfWidth}`)
  assert.ok(b.cLo <= 1 && b.cHi >= 1)
})

test('no meter movement gives a floor on cost per point and no ceiling', () => {
  const pts = [{ x: 0, d: 10 }, { x: 2, d: 10 }, { x: 5, d: 10 }]
  const it = slopeInterval(pts, 1)
  const c = costPerPoint(it)
  assert.equal(it.sLo, 0)
  assert.equal(it.sHi, 1 / 5)
  assert.equal(c.cLo, 5)
  assert.equal(c.cHi, Infinity)
  assert.equal(c.bounded, false)
})

test('usage from outside the benchmark makes the run inconsistent, and never loosens the floor', () => {
  const clean = simulate({ s: 1, a: 0.5, q: 1, costs: Array(12).fill(0.4) })
  const dirty = clean.map((p, i) => (i >= 6 ? { ...p, d: p.d + 4 } : p)) // a foreign 4-point jump
  const itClean = slopeInterval(clean, 1)
  const itDirty = slopeInterval(dirty, 1)
  assert.equal(itClean.consistent, true)
  assert.equal(itDirty.consistent, false)
  // sHi from the dirty run is still >= the true slope: the floor 1/sHi stays valid.
  assert.ok(itDirty.sHi >= 1 - 1e-9)
})

test('a display change with no own cost in between is flagged', () => {
  const it = slopeInterval([{ x: 0, d: 3 }, { x: 0, d: 5 }, { x: 1, d: 6 }], 1)
  assert.equal(it.movedWithoutCost, true)
  assert.equal(it.consistent, false)
})

test('lag allowance widens the interval and keeps the true slope inside', () => {
  // Readings that each miss the last 0.3 of own cost.
  const s = 2
  const q = 1
  const lag = 0.3
  let x = 0
  const pts = [{ x: 0, d: Math.floor(0.2) }]
  for (let i = 0; i < 20; i++) {
    x += 0.5
    pts.push({ x, d: Math.floor(0.2 + s * Math.max(0, x - lag)) })
  }
  const withLag = slopeInterval(pts, q, { lagX: lag })
  assert.ok(withLag.consistent)
  assert.ok(withLag.sLo <= s && withLag.sHi >= s)
  const noLag = slopeInterval(pts, q)
  assert.ok(withLag.sHi - withLag.sLo >= noLag.sHi - noLag.sLo - 1e-12)
})

test('segments split on reset time change and on a falling display', () => {
  const readings = [
    { x: 0, d: 90, resetsAt: 1000 },
    { x: 1, d: 95, resetsAt: 1000 },
    { x: 2, d: 2, resetsAt: 19000 },
    { x: 3, d: 7, resetsAt: 19000 },
    { x: 4, d: 1 },
  ]
  const segs = segmentByWindow(readings)
  assert.deepEqual(segs.map(s => s.length), [2, 2, 1])
})

test('reset times that drift by seconds stay in one segment', () => {
  const readings = [
    { x: 0, d: 10, resetsAt: '2026-12-20T10:00:00Z' },
    { x: 1, d: 12, resetsAt: '2026-12-20T10:00:07Z' },
  ]
  assert.equal(segmentByWindow(readings).length, 1)
})

test('estimateWindow intersects segments of the same window type', () => {
  const s = 1.5
  const segA = simulate({ s, a: 80.4, q: 1, costs: Array(10).fill(0.7) }).map(p => ({ ...p, resetsAt: 100 }))
  const lastX = segA[segA.length - 1].x
  const segB = simulate({ s, a: 0.1, q: 1, costs: Array(10).fill(0.7) }).map(p => ({ x: p.x + lastX, d: p.d, resetsAt: 20000 }))
  const est = estimateWindow([...segA, ...segB], 1)
  assert.equal(est.segments, 2)
  assert.ok(est.consistent)
  assert.ok(est.sLo <= s && est.sHi >= s)
  const single = slopeInterval(segA, 1)
  assert.ok(est.sHi - est.sLo <= single.sHi - single.sLo + 1e-12)
})

test('intersectIntervals reports inconsistency when segments disagree', () => {
  const a = slopeInterval(simulate({ s: 1, a: 0, q: 1, costs: Array(20).fill(1) }), 1)
  const b = slopeInterval(simulate({ s: 3, a: 0, q: 1, costs: Array(20).fill(1) }), 1)
  assert.equal(intersectIntervals([a, b]).consistent, false)
})

test('ratioInterval propagates bounds', () => {
  const r = ratioInterval({ cLo: 18, cHi: 22, cMid: 20 }, { cLo: 0.9, cHi: 1.1, cMid: 1 })
  assert.ok(Math.abs(r.lo - 18 / 1.1) < 1e-12)
  assert.ok(Math.abs(r.hi - 22 / 0.9) < 1e-12)
  assert.equal(r.mid, 20)
  const open = ratioInterval({ cLo: 5, cHi: Infinity, cMid: null }, { cLo: 1, cHi: 2, cMid: 1.5 })
  assert.equal(open.hi, Infinity)
  assert.equal(open.mid, null)
})

test('bad arguments throw', () => {
  assert.throws(() => slopeInterval([], 0), RangeError)
  assert.throws(() => slopeInterval([{ x: 1, d: 0 }, { x: 0, d: 0 }], 1), RangeError)
})
