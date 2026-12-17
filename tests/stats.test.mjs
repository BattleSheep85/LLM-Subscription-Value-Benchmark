import test from 'node:test'
import assert from 'node:assert/strict'
import { slopeBounds, offsetLength, slopePosterior, poolPosterior, sameRateFactor, sameRateTest, splitScan, ratioQuantiles, segmentByWindow, sameReset, isRollingReset } from '../shared/stats.mjs'

const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps

// A seeded generator, so that every simulation in this file gives the same numbers.
function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

// Readings of a meter that shows q * floor((start + s * x + offset) / q).
function readings(s, q, works, start, offset) {
  let x = 0
  const show = v => q * Math.floor((v + offset) / q + 1e-12)
  const pts = [{ x: 0, d: show(start) }]
  for (const w of works) {
    x += w
    pts.push({ x, d: show(start + s * x) })
  }
  return pts
}

test('hard bounds: a gap that holds two steps keeps both steps', () => {
  // Displays 0, 1, 3 after 0, 1.5 and 3.0 of work. The pair of end points gives 2/3 to 4/3.
  const b = slopeBounds([{ x: 0, d: 0 }, { x: 1.5, d: 1 }, { x: 3, d: 3 }], 1)
  assert.ok(b.feasible)
  assert.ok(near(b.sLo, 2 / 3))
  assert.ok(near(b.sHi, 4 / 3))
  const p = slopePosterior([{ points: [{ x: 0, d: 0 }, { x: 1.5, d: 1 }, { x: 3, d: 3 }], q: 1 }])
  assert.equal(p.status, 'estimate')
  // The estimate lies inside its own hard bounds. The old pooled figure could fall below them.
  assert.ok(p.lo >= b.sLo && p.hi <= b.sHi)
  assert.ok(p.lo < p.median && p.median < p.hi)
  assert.ok(p.median > 0.85 && p.median < 1.15)
})

test('hard bounds: float noise in a one-step difference sets no lower bound', () => {
  // 16.1 - 16.0 is a hair more than 0.1 in floating point. One step proves no minimum rate.
  const b = slopeBounds([{ x: 0, d: 16.0 }, { x: 2, d: 16.1 }], 0.1)
  assert.equal(b.sLo, 0)
  assert.ok(near(b.sHi, 0.1, 1e-9))
  // Two steps do.
  const c = slopeBounds([{ x: 0, d: 16.0 }, { x: 2, d: 16.2 }], 0.1)
  assert.ok(near(c.sLo, 0.05, 1e-9))
})

test('no movement gives an upper bound and no estimate', () => {
  const p = slopePosterior([{ points: [{ x: 0, d: 7 }, { x: 1, d: 7 }, { x: 4, d: 7 }], q: 1 }])
  assert.equal(p.status, 'upper_only')
  assert.equal(p.median, null)
  assert.ok(near(p.sHi, 0.25))
})

test('a display that moves with no work between two readings fits no rate', () => {
  const b = slopeBounds([{ x: 0, d: 0 }, { x: 1, d: 1 }, { x: 1, d: 3 }], 1)
  assert.equal(b.movedWithoutWork, true)
  assert.equal(b.feasible, false)
  assert.equal(slopePosterior([{ points: [{ x: 0, d: 0 }, { x: 1, d: 1 }, { x: 1, d: 3 }], q: 1 }]).status, 'inconsistent')
})

test('readings that fit no single rate are inconsistent, and too few readings give nothing', () => {
  // Fast, then flat for a long time: no line passes within one step of all three.
  const pts = [{ x: 0, d: 0 }, { x: 1, d: 5 }, { x: 10, d: 5 }]
  assert.equal(slopeBounds(pts, 1).feasible, false)
  assert.equal(slopePosterior([{ points: pts, q: 1 }]).status, 'inconsistent')
  assert.equal(slopePosterior([{ points: [{ x: 0, d: 0 }], q: 1 }]).status, 'none')
  assert.equal(slopePosterior([]).status, 'none')
  assert.throws(() => slopeBounds([{ x: 1, d: 0 }, { x: 0, d: 0 }], 1), /must not decrease/)
  assert.throws(() => slopeBounds([], 0), /q must be/)
})

test('the likelihood is the length of the offsets that fit', () => {
  const pts = [{ x: 0, d: 0 }, { x: 1, d: 1 }]
  // At s = 1 every offset fits. At s = 0.5 half of them do. At s = 2.5 none does.
  assert.ok(near(offsetLength(pts, 1, 1), 1))
  assert.ok(near(offsetLength(pts, 1, 0.5), 0.5))
  assert.equal(offsetLength(pts, 1, 2.5), 0)
})

test('usage from outside can only raise the estimate, never the upper bound of a clean run', () => {
  const clean = [{ x: 0, d: 10 }, { x: 5, d: 12 }]
  const dirty = [{ x: 0, d: 10 }, { x: 5, d: 15 }]
  assert.ok(slopeBounds(dirty, 1).sHi >= slopeBounds(clean, 1).sHi)
})

test('a lag allowance widens the bounds and never narrows them', () => {
  const plain = [{ x: 0, d: 0 }, { x: 2, d: 1 }, { x: 4, d: 4 }]
  const lagged = [{ x: 0, d: 0 }, { x: 2, d: 1, lag: 2 }, { x: 4, d: 4 }]
  const a = slopeBounds(plain, 1)
  const b = slopeBounds(lagged, 1)
  assert.ok(b.sLo <= a.sLo && b.sHi >= a.sHi)
  // The middle reading may still show the meter as it was at x = 0, so the pair
  // (middle, last) no longer proves a high rate.
  assert.ok(b.sLo < a.sLo)
  // A first reading with an unbounded lag sets no lower bound from its pairs.
  const open = slopeBounds([{ x: 0, d: 0, lag: Infinity }, { x: 2, d: 3 }], 1)
  assert.equal(open.sLo, 0)
  assert.ok(near(open.sHi, 2))
  // With that reading the display did not step between two readings that count.
  assert.equal(slopePosterior([{ points: [{ x: 0, d: 0, lag: Infinity }, { x: 2, d: 3 }], q: 1 }]).status, 'upper_only')
})

test('a work tolerance widens the bounds and rescues readings that a small mismatch would reject', () => {
  // The meter steps every 1.0 of true work. The counted work is 4 percent short on one unit.
  const exact = [{ x: 0, d: 0 }, { x: 0.99, d: 0 }, { x: 1.0, d: 1 }, { x: 1.99, d: 1 }, { x: 2.0, d: 2 }]
  const off = exact.map((p, i) => ({ ...p, x: i >= 3 ? p.x - 0.04 : p.x }))
  assert.equal(slopeBounds(off, 1).feasible, false)
  const tolerant = off.map(p => ({ ...p, tol: 0.03 }))
  const b = slopeBounds(tolerant, 1)
  assert.ok(b.feasible)
  assert.ok(b.sLo < 1 && b.sHi > 1)
  const a = slopeBounds(exact.map(p => ({ ...p, tol: 0.03 })), 1)
  const plain = slopeBounds(exact, 1)
  assert.ok(a.sLo <= plain.sLo && a.sHi >= plain.sHi)
})

test('segments multiply: two runs narrow the estimate and a conflict is inconsistent', () => {
  const one = slopePosterior([{ points: [{ x: 0, d: 0 }, { x: 3, d: 3 }], q: 1 }])
  const two = slopePosterior([
    { points: [{ x: 0, d: 0 }, { x: 3, d: 3 }], q: 1 },
    { points: [{ x: 0, d: 20 }, { x: 3, d: 23 }], q: 1 },
  ])
  assert.ok(two.hi - two.lo < one.hi - one.lo)
  const clash = slopePosterior([
    { points: [{ x: 0, d: 0 }, { x: 3, d: 3 }], q: 1 },
    { points: [{ x: 0, d: 0 }, { x: 3, d: 9 }], q: 1 },
  ])
  assert.equal(clash.status, 'inconsistent')
  // A segment with a finer step counts for more than a coarse one.
  const fine = slopePosterior([{ points: [{ x: 0, d: 0 }, { x: 3, d: 3 }], q: 0.1 }])
  assert.ok(fine.relHalfWidth < one.relHalfWidth / 5)
})

test('simulation: the median is close to the truth and the 95 percent range covers it', () => {
  const rnd = rng(20261217)
  const cases = [
    { s: 1, q: 1, units: 6, size: 0.5, runs: 8 },
    { s: 1, q: 1, units: 6, size: 2.5, runs: 1 },
    { s: 0.03, q: 0.1, units: 4, size: 10, runs: 4 },
    { s: 4, q: 1, units: 12, size: 0.1, runs: 8 },
  ]
  for (const c of cases) {
    let n = 0
    let cover = 0
    let logSum = 0
    for (let t = 0; t < 200; t++) {
      const segs = []
      for (let r = 0; r < c.runs; r++) {
        const works = Array.from({ length: c.units }, () => c.size * (0.8 + 0.4 * rnd()))
        segs.push({ points: readings(c.s, c.q, works, rnd() * 50, rnd() * c.q), q: c.q })
      }
      const p = slopePosterior(segs)
      assert.notEqual(p.status, 'inconsistent')
      if (p.status !== 'estimate') continue
      n++
      logSum += Math.log(p.median / c.s)
      if (p.lo <= c.s && c.s <= p.hi) cover++
    }
    assert.ok(n >= 190, `enough estimates: ${n}`)
    const geo = Math.exp(logSum / n)
    assert.ok(Math.abs(geo - 1) < 0.02, `geometric mean of median over truth is ${geo.toFixed(4)} for ${JSON.stringify(c)}`)
    assert.ok(cover / n >= 0.9, `coverage ${(cover / n).toFixed(3)} for ${JSON.stringify(c)}`)
  }
})

test('simulation: stopping at a display step does not tilt the estimate of one block', () => {
  // The block ends at the second step it sees, as a run that stops on its budget does.
  const rnd = rng(77)
  let above = 0
  let cover = 0
  const n = 300
  for (let t = 0; t < n; t++) {
    const offset = rnd()
    const pts = [{ x: 0, d: Math.floor(offset) }]
    let x = 0
    while (pts[pts.length - 1].d - pts[0].d < 2) {
      x += 0.04 + 0.04 * rnd()
      pts.push({ x, d: Math.floor(x + offset) })
    }
    const p = slopePosterior([{ points: pts, q: 1 }])
    assert.equal(p.status, 'estimate')
    if (p.median > 1) above++
    if (p.lo <= 1 && 1 <= p.hi) cover++
  }
  assert.ok(above / n > 0.4 && above / n < 0.6, `share of medians above the truth: ${above / n}`)
  assert.ok(cover / n >= 0.92, `coverage ${cover / n}`)
})

// One run: a block of `n` units of 0.1 work on a meter with step q and a random offset.
function runOf(s, q, n, rnd) {
  const works = Array.from({ length: n }, () => 0.07 + 0.06 * rnd())
  return [{ q, points: readings(s, q, works, Math.floor(rnd() * 50) * q, rnd() * q) }]
}

test('poolPosterior: one run with no spread is the run\'s own posterior', () => {
  const rnd = rng(4)
  const run = runOf(12, 1, 30, rnd)
  const own = slopePosterior(run)
  const pooled = poolPosterior([run])
  assert.equal(pooled.status, 'estimate')
  for (const k of ['median', 'lo', 'hi']) assert.ok(Math.abs(pooled[k] / own[k] - 1) < 0.01, `${k}: ${pooled[k]} against ${own[k]}`)
  assert.ok(near(pooled.sLo, own.sLo) && near(pooled.sHi, own.sHi))
  assert.equal(pooled.q.length, 200)
  // Statuses match those of one run.
  assert.equal(poolPosterior([]).status, 'none')
  assert.equal(poolPosterior([[{ q: 1, points: [{ x: 0, d: 3 }, { x: 1, d: 3 }] }]]).status, 'upper_only')
  assert.equal(poolPosterior([[{ q: 1, points: [{ x: 0, d: 0 }, { x: 1, d: 1 }, { x: 2, d: 9 }, { x: 3, d: 9 }] }]]).status, 'inconsistent')
})

test('poolPosterior: runs that disagree a little pool into a range that holds them, not into a sliver', () => {
  // Two runs on a fine meter: one at 10 points per unit of work, one at 10.8.
  const rnd = rng(8)
  const a = runOf(10, 0.1, 40, rnd)
  const b = runOf(10.8, 0.1, 40, rnd)
  // Each run alone is known to a few percent, and the two ranges do not overlap.
  const pa = slopePosterior(a)
  const pb = slopePosterior(b)
  assert.ok(pa.hi < pb.lo)
  // With no allowance the two fit no common rate.
  assert.equal(poolPosterior([a, b]).status, 'inconsistent')
  // With the allowance the common rate lies between them, and its range is not narrower
  // than the disagreement.
  const p = poolPosterior([a, b], { spread: 0.1 })
  assert.equal(p.status, 'estimate')
  assert.ok(p.lo < 10.4 && 10.4 < p.hi)
  assert.ok(p.hi - p.lo > 0.5, `range ${p.lo} to ${p.hi}`)
  // The allowance has an end: runs 40 percent apart still fit no common rate.
  assert.equal(poolPosterior([a, runOf(14, 0.1, 40, rnd)], { spread: 0.1 }).status, 'inconsistent')
})

test('poolPosterior: simulation with rates that differ from run to run', () => {
  const rnd = rng(21)
  let covered = 0
  let sum = 0
  const N = 120
  for (let t = 0; t < N; t++) {
    const common = 2 + 6 * rnd()
    // Each run's own rate is within 8 percent of the common one. Whole-percent meter.
    const runs = Array.from({ length: 6 }, () => runOf(common * Math.exp((rnd() - 0.5) * 0.16), 1, 8, rnd))
    const p = poolPosterior(runs, { spread: 0.1 })
    assert.equal(p.status, 'estimate')
    if (p.lo <= common && common <= p.hi) covered++
    sum += p.median / common
  }
  assert.ok(covered / N >= 0.9, `coverage ${covered / N}`)
  assert.ok(Math.abs(sum / N - 1) < 0.03, `mean ratio ${sum / N}`)
})

test('sameRateFactor: one rate, a change, and ranges that do not meet', () => {
  const rnd = rng(15)
  const group = (s, n) => Array.from({ length: n }, () => runOf(s, 1, 8, rnd))
  // Same rate in both groups: the readings favour one rate.
  let above = 0
  for (let t = 0; t < 40; t++) if (sameRateFactor(group(5, 3), group(5, 3), { spread: 0.1 }) > 1) above++
  assert.ok(above >= 34, `one rate favoured in ${above} of 40`)
  // A rate 1.6 times as high in the newer group: the readings favour a change.
  let below = 0
  for (let t = 0; t < 40; t++) if (sameRateFactor(group(8, 3), group(5, 3), { spread: 0.1 }) < 1 / 3) below++
  assert.ok(below >= 34, `change found in ${below} of 40`)
  // Far apart: no common rate at all.
  assert.equal(sameRateFactor(group(20, 2), group(5, 2), { spread: 0.1 }), 0)
  // A group that says nothing, and an empty group.
  const quiet = [[{ q: 1, points: [{ x: 0, d: 3 }, { x: 0.01, d: 3 }] }]]
  const f = sameRateFactor(group(5, 3), quiet, { spread: 0.1 })
  assert.ok(f > 0.5 && f < 2, `a group with no information leaves the factor near 1: ${f}`)
  assert.equal(sameRateFactor([], group(5, 1)), null)
})

test('sameRateTest: runs that give only an upper bound fit one rate', () => {
  // The display never moved in any of these runs. Before a fix, the grid started at the
  // lowest lower bound of a run that moved, and with no such run it had no room below the
  // upper bounds: every split then looked like a change.
  const quiet = w => [{ q: 1, points: [{ x: 0, d: 3 }, { x: w, d: 3 }] }]
  const runs = [0.27, 0.3, 0.25, 0.31, 0.28, 0.26, 0.29].map(quiet)
  for (let m = 1; m < runs.length; m++) {
    const t = sameRateTest(runs.slice(0, m), runs.slice(m), { spread: 0.1 })
    assert.ok(t.fits)
    assert.ok(t.bf > 0.5 && t.bf < 3, `split ${m}: ${t.bf}`)
  }
})

test('sameRateTest: the split that explains the readings best is the true change point', () => {
  const rnd = rng(21)
  let hits = 0
  let compared = 0
  for (let trial = 0; trial < 20; trial++) {
    // Newest first, as poolCellWindow orders them: three runs at 6.5, then four at 5.
    const runs = [6.5, 6.5, 6.5, 5, 5, 5, 5].map(s => runOf(s, 1, 8, rnd))
    const tests = []
    for (let m = 1; m < runs.length; m++) tests.push({ m, t: sameRateTest(runs.slice(0, m), runs.slice(m), { spread: 0.1 }) })
    // One rate for all runs is the same hypothesis for every split. (It has no support
    // at all when two runs exclude each other.)
    if (tests.every(x => Number.isFinite(x.t.logSame))) {
      compared++
      for (const { t } of tests) assert.ok(Math.abs(t.logSame - tests[0].t.logSame) < 1e-6)
    }
    const best = tests.reduce((a, b) => (b.t.logDiff > a.t.logDiff ? b : a))
    if (best.m === 3) hits++
  }
  assert.ok(compared >= 10, `one rate had support in ${compared} of 20`)
  assert.ok(hits >= 18, `true split found in ${hits} of 20`)
})

test('splitScan: one odd run does not rule out the true split, and a large change is a change', () => {
  const rnd = rng(31)
  const best = sc => sc.logDiff.reduce((b, v, i) => (v > sc.logDiff[b] ? i : b), 0) + 1
  let found = 0
  let clear = 0
  for (let trial = 0; trial < 10; trial++) {
    // Newest first: two runs at twice the old rate, then five at the old rate, one of
    // which saw four times the old rate (usage from outside).
    const runs = [10, 10, 5, 5, 5, 20, 5].map(s => runOf(s, 1, 8, rnd))
    const sc = splitScan(runs, { spread: 0.1 })
    if (best(sc) === 2) found++
    if (sc.logDiff[1] - sc.logSame >= Math.log(20)) clear++
  }
  assert.ok(found >= 9, `true split found in ${found} of 10`)
  assert.ok(clear >= 9, `clear odds in ${clear} of 10`)
  // A change by a factor of 8 is a change, and its odds are clear.
  let big = 0
  for (let trial = 0; trial < 10; trial++) {
    const sc = splitScan([40, 40, 5, 5, 5, 5].map(s => runOf(s, 1, 8, rnd)), { spread: 0.1 })
    if (best(sc) === 2 && sc.logDiff[1] - sc.logSame >= Math.log(20)) big++
  }
  assert.ok(big >= 9, `large change found in ${big} of 10`)
  // Steady runs with one odd run: no split has odds of 3 for a change.
  let calm = 0
  for (let trial = 0; trial < 10; trial++) {
    const sc = splitScan([5, 5, 5, 20, 5, 5].map(s => runOf(s, 1, 8, rnd)), { spread: 0.1 })
    if (Math.max(...sc.logDiff) - sc.logSame < Math.log(3)) calm++
  }
  assert.ok(calm >= 9, `no change in ${calm} of 10`)
  // A run with no usable readings counts the same for every hypothesis.
  const base = [5, 5, 5, 5].map(s => runOf(s, 1, 8, rnd))
  const quiet = [{ q: 1, points: [{ x: 0, d: 3 }] }]
  const a = splitScan(base, { spread: 0.1 })
  const b = splitScan([base[0], quiet, ...base.slice(1)], { spread: 0.1 })
  assert.ok(Math.abs(a.logDiff[0] - a.logSame - (b.logDiff[0] - b.logSame)) < 1e-9)
  assert.equal(splitScan([base[0]]), null)
})

test('splitScan: an odd run reads high far more often than low, and the direction of a change', () => {
  const rnd = rng(77)
  const odds = (sc, m) => Math.exp(sc.logDiff[m - 1] - sc.logSame)
  for (let trial = 0; trial < 10; trial++) {
    // One run that reads low in the middle (a meter that counted less) is no change.
    const low = splitScan([5, 5, 5, 2.5, 5, 5, 5, 5].map(s => runOf(s, 1, 8, rnd)), { spread: 0.1 })
    assert.ok(Math.max(...low.logDiff) - low.logSame < Math.log(1), `trial ${trial}: low run`)
    // Newest first: five runs at the usual rate, two at twice it, and one older run at the
    // usual rate. A change after the pair needs that older run to read low, which is rarer
    // than a pair of runs with outside usage. Without the older run, the pair is a change.
    const pair = odds(splitScan([5, 5, 5, 5, 5, 10, 10, 5].map(s => runOf(s, 1, 8, rnd)), { spread: 0.1 }), 5)
    const end = odds(splitScan([5, 5, 5, 5, 5, 5, 10, 10].map(s => runOf(s, 1, 8, rnd)), { spread: 0.1 }), 6)
    assert.ok(pair < 100 && end > 1e3 && end > 30 * pair, `trial ${trial}: ${pair} ${end}`)
    // One newest run above the rest: a change or an odd run. At four times the rate the
    // odds are about 5 to 1, at twice the rate about 40 to 1 (see ODD_RUN_SHARE). One
    // newest run at half the rate is a change with far higher odds.
    const x4 = splitScan([20, 5, 5, 5, 5, 5, 5, 5].map(s => runOf(s, 1, 8, rnd)), { spread: 0.1 })
    const x2 = splitScan([10, 5, 5, 5, 5, 5, 5, 5].map(s => runOf(s, 1, 8, rnd)), { spread: 0.1 })
    const half = splitScan([2.5, 5, 5, 5, 5, 5, 5, 5].map(s => runOf(s, 1, 8, rnd)), { spread: 0.1 })
    assert.ok(odds(x4, 1) > 3 && odds(x4, 1) < 8, `x4 ${odds(x4, 1)}`)
    assert.ok(odds(x2, 1) > 20 && odds(x2, 1) < 80, `x2 ${odds(x2, 1)}`)
    assert.ok(odds(half, 1) > 100, `half ${odds(half, 1)}`)
    assert.ok(x2.up[0] > 0.95 && half.up[0] < 0.05, `${x2.up[0]} ${half.up[0]}`)
  }
})

test('splitScan: runs that say little do not move the odds, and the edges of the input', () => {
  const rnd = rng(78)
  const odds = (sc, m) => Math.exp(sc.logDiff[m - 1] - sc.logSame)
  const base = [5, 5, 5, 5, 5].map(s => runOf(s, 1, 8, rnd))
  // An empty newest run favours no change a little (the part of the band beyond the grid
  // is lost), never a change.
  assert.ok(odds(splitScan([[], ...base], { spread: 0.1 }), 1) <= 1)
  // A run whose display did not move over almost no work bounds the rate only from above,
  // far above every other run. It does not change the odds of the others.
  const newest = runOf(10, 1, 8, rnd)
  const a = splitScan([newest, ...base], { spread: 0.1 })
  const b = splitScan([newest, ...base, [{ q: 1, points: [{ x: 0, d: 7 }, { x: 1e-6, d: 7 }] }]], { spread: 0.1 })
  assert.ok(Math.abs(Math.log(odds(a, 1) / odds(b, 1))) < 0.01, `${odds(a, 1)} ${odds(b, 1)}`)
  // Runs that give only a lower bound, above every other run, take part.
  const old = [1, 1, 1, 1, 1].map(s => runOf(s, 0.1, 8, rnd))
  const lower = () => [{ q: 0.1, points: [{ x: 0, d: 2, lag: 0 }, { x: 0.1, d: 2.8, lag: Infinity }] }]
  const l = splitScan([lower(), lower(), lower(), ...old], { spread: 0.1 })
  assert.ok(odds(l, 3) > 1e3, `lower bounds only: ${odds(l, 3)}`)
  // Runs narrower than one cell of the grid still count.
  const narrow = s => [{ q: 0.1, points: readings(s, 0.1, Array.from({ length: 200 }, () => 0.1), 5, rnd() * 0.1) }]
  assert.ok(odds(splitScan([60, 60, 60, 30, 30, 30, 30, 30].map(narrow), { spread: 0.1 }), 3) > 1e3)
  // With no odd runs allowed, a split that fits is finite, and one rate for runs that
  // disagree has no support.
  const z = splitScan([10, 5, 5].map(s => runOf(s, 1, 8, rnd)), { odd: 0 })
  assert.equal(z.logSame, -Infinity)
  assert.ok(Number.isFinite(z.logDiff[0]))
  assert.equal(z.logDiff[1], -Infinity)
})

test('splitScan: a run far off the rate is odd, and a run with a very wide range or a narrow one says nothing', () => {
  const odds = (sc, m) => Math.exp(sc.logDiff[m - 1] - sc.logSame)
  const best = sc => Math.max(...sc.logDiff) - sc.logSame
  // A run that reads 50 or 1000 times high, in the middle or at the old end, is an odd run
  // like one that reads 4 times high. Outside usage during a cell that did little work can
  // do that.
  for (const K of [4, 50, 1000]) {
    for (let t = 0; t < 5; t++) {
      const rnd = rng(500 + t)
      for (const at of [3, 6]) {
        const rates = [5, 5, 5, 5, 5, 5, 5, 5]
        rates[at] = 5 * K
        const sc = splitScan(rates.map(s => runOf(s, 1, 8, rnd)), { spread: 0.1 })
        assert.ok(best(sc) < 0, `x${K} at ${at}, trial ${t}: ${best(sc)}`)
      }
    }
    // A run that reads far low (a display that did not move over much work) too.
    const rnd = rng(700 + K)
    const lowRun = [{ q: 1, points: [{ x: 0, d: 30 }, { x: K / 5, d: 30 }] }]
    const sc = splitScan([5, 5, 5, null, 5, 5, 5, 5].map(s => (s == null ? lowRun : runOf(s, 1, 8, rnd))), { spread: 0.1 })
    assert.ok(best(sc) < 0, `low x${K}: ${best(sc)}`)
  }
  // A run whose range holds both rates, from 0.5 to 1e6, does not hide a clear change.
  const rnd = rng(201)
  const base = [10, 10, 5, 5, 5, 5].map(s => runOf(s, 1, 8, rnd))
  const ref = odds(splitScan(base, { spread: 0.1 }), 2)
  const wide = [{ q: 1, points: [{ x: 0, d: 10 }, { x: 1, d: 12, tol: 1 - 3 / 1e6 }] }]
  const w = odds(splitScan([...base, wide], { spread: 0.1 }), 2)
  assert.ok(ref > 1e3 && Math.abs(Math.log(w / ref)) < 0.1, `${ref} ${w}`)
  // Runs at one rate whose ranges are far narrower than one cell of the grid, with no
  // spread between runs, favour one rate wherever the edges of the cells fall.
  for (let t = 0; t < 10; t++) {
    const r = rng(1000 + t)
    const sc = splitScan(Array.from({ length: 4 }, () => runOf(5, 0.001, 8, r)))
    assert.ok(best(sc) < Math.log(3), `trial ${t}: ${best(sc)}`)
  }
})

test('ratioQuantiles: the ratio of two estimates', () => {
  const a = slopePosterior([{ points: readings(5, 1, Array(10).fill(1), 3, 0.3), q: 1 }])
  const b = slopePosterior([{ points: readings(1, 1, Array(10).fill(1), 3, 0.7), q: 1 }])
  const r = ratioQuantiles(a.q, b.q)
  assert.ok(r.lo < 5 && 5 < r.hi)
  assert.ok(r.lo < r.median && r.median < r.hi)
  assert.equal(ratioQuantiles(null, b.q), null)
})

test('segmentByWindow splits on a new reset time and on a display that went down', () => {
  const r = t => ({ x: t, d: t, resetsAt: '2030-01-07T00:00:00Z' })
  assert.equal(segmentByWindow([r(0), r(1), r(2)]).length, 1)
  const reset = [r(0), r(1), { x: 2, d: 0, resetsAt: '2030-01-14T00:00:00Z' }, { x: 3, d: 1, resetsAt: '2030-01-14T00:00:00Z' }]
  assert.deepEqual(segmentByWindow(reset).map(s => s.length), [2, 2])
  // No reset time: only a drop splits.
  assert.deepEqual(segmentByWindow([{ x: 0, d: 5 }, { x: 1, d: 6 }, { x: 2, d: 1 }]).map(s => s.length), [2, 1])
  // Float noise is not a drop.
  assert.equal(segmentByWindow([{ x: 0, d: 0.30000000000000004 }, { x: 1, d: 0.3 }], { q: 0.1 }).length, 1)
  // A reset time that appears later does not split.
  assert.equal(segmentByWindow([{ x: 0, d: 0 }, { x: 1, d: 1, resetsAt: '2030-01-07T00:00:00Z' }]).length, 1)
})

test('segmentByWindow compares with the first reading, so a slow drift is seen', () => {
  // Each reading is 100 s later than the one before: inside the tolerance pair by pair,
  // and 300 s away from the first reading by the fourth.
  const at = n => ({ x: n, d: n, resetsAt: new Date(Date.parse('2030-01-07T00:00:00Z') + n * 100_000).toISOString() })
  const segs = segmentByWindow([at(0), at(1), at(2), at(3)])
  assert.ok(segs.length > 1)
  assert.equal(sameReset('2030-01-07T00:00:00Z', '2030-01-07T00:01:30Z'), true)
  assert.equal(sameReset('2030-01-07T00:00:00Z', '2030-01-07T00:03:00Z'), false)
  assert.equal(sameReset(1_900_000_000, 1_900_000_060), true)
  // With the reset time ignored (a rolling window) only a drop splits.
  assert.equal(segmentByWindow([at(0), at(1), at(2), at(3)], { ignoreResetTime: true }).length, 1)
})

test('isRollingReset: a reset time that moves with the clock', () => {
  const t0 = Date.parse('2026-12-20T03:00:00Z')
  const rolling = [0, 5, 10, 15, 20].map(m => ({ at: t0 + m * 60_000, resetsAt: new Date(t0 + m * 60_000 + 5 * 3_600_000).toISOString() }))
  const fixed = [0, 5, 10, 15, 20].map(m => ({ at: t0 + m * 60_000, resetsAt: '2026-12-20T08:00:00Z' }))
  assert.equal(isRollingReset(rolling), true)
  assert.equal(isRollingReset(fixed), false)
  assert.equal(isRollingReset(rolling.slice(0, 2)), false)
})
