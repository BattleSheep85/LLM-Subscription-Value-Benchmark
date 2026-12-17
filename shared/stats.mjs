// Rate estimation from a quantized cumulative meter.
//
// The problem: a plan meter shows usage in coarse steps (often whole percent), while the
// benchmark knows its own cumulative cost exactly. A before/after difference can be off by
// up to one full step at each end.
//
// The model: own cumulative cost x (any additive measure, here API-equivalent USD) drives
// the true meter value p = a + s*x. The meter displays d = q*floor((p + o)/q), where q is
// the step and o is an unknown constant offset in [0, q). That one offset covers floor,
// round and ceil displays. So every reading i obeys
//
//     d_i <= a' + s*x_i < d_i + q        with a' = a + o.
//
// Subtract any two readings i < j with dx = x_j - x_i > 0 and dd = d_j - d_i:
//
//     (dd - q) / dx  <  s  <  (dd + q) / dx.
//
// Each reading constrains a' to an interval of width q, and intervals on a line have a
// common point exactly when every pair overlaps (Helly's theorem in one dimension). So the
// pairwise bounds are also sufficient: the slopes consistent with the readings are exactly
// the open interval (sLo, sHi), with sLo the largest lower bound and sHi the smallest upper
// bound over all pairs. No distribution is assumed and no reading is thrown away.
//
// If sLo >= sHi, no straight line fits. That means the meter moved for a reason other than
// the benchmark's own work (someone else used the account, the meter lagged, or the meter
// does not weight tokens the way the cost measure does). The run is flagged, not averaged.
//
// Usage from outside the benchmark can only push the meter up. It therefore never loosens
// sHi: the lower bound on cost per meter point (1 / sHi) stays valid on a contaminated run.
// Contamination can only make a plan look smaller than it is.

const EPS = 1e-12

/**
 * @typedef {{x:number, d:number}} Point  x: cumulative own cost at the reading. d: displayed meter value.
 * @typedef {Object} SlopeInterval
 * @property {number} sLo        largest lower bound on meter points per unit cost (>= 0)
 * @property {number} sHi        smallest upper bound (Infinity when cost never increased)
 * @property {boolean} consistent  false when no line fits the readings
 * @property {number} nPoints
 * @property {number} xSpan      total own cost between first and last reading
 * @property {number} dSpan      displayed meter movement between first and last reading
 * @property {boolean} movedWithoutCost  the display changed between two readings with no own cost in between
 */

/**
 * Bounds on the slope s (meter points per unit of own cost) from quantized readings.
 *
 * @param {Point[]} points  readings in the order taken; x must not decrease
 * @param {number} q        display step of the meter, in the same unit as d (1 for whole percent)
 * @param {{lagX?: number}} [opts]  lagX: a reading may miss up to this much of the most recent own cost
 * @returns {SlopeInterval}
 */
export function slopeInterval(points, q, opts = {}) {
  if (!(q > 0)) throw new RangeError('q must be > 0')
  const lagX = opts.lagX ?? 0
  if (!(lagX >= 0)) throw new RangeError('lagX must be >= 0')
  const pts = points.filter(p => Number.isFinite(p.x) && Number.isFinite(p.d))
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].x < pts[i - 1].x - EPS) throw new RangeError('x must not decrease')
  }
  let sLo = 0
  let sHi = Infinity
  let movedWithoutCost = false
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const dx = pts[j].x - pts[i].x
      const dd = pts[j].d - pts[i].d
      if (dx <= EPS) {
        if (Math.abs(dd) >= q - EPS) movedWithoutCost = true
        continue
      }
      // Lower bound. With lag, the later reading may reflect less cost than dx, and the
      // earlier one may reflect less too, so the cost the display responded to lies in
      // [dx - lagX, dx + lagX]. The weakest lower bound uses the largest cost.
      if (dd - q > 0) sLo = Math.max(sLo, (dd - q) / (dx + lagX))
      // Upper bound. The weakest upper bound uses the smallest cost.
      if (dx - lagX > EPS) sHi = Math.min(sHi, (dd + q) / (dx - lagX))
    }
  }
  const xSpan = pts.length ? pts[pts.length - 1].x - pts[0].x : 0
  const dSpan = pts.length ? pts[pts.length - 1].d - pts[0].d : 0
  const consistent = !movedWithoutCost && sLo < sHi - EPS * Math.max(1, sHi === Infinity ? 1 : sHi)
  return { sLo, sHi, consistent, nPoints: pts.length, xSpan, dSpan, movedWithoutCost }
}

/**
 * Intersect slope intervals from independent segments of the same meter window type
 * (for example two consecutive five-hour windows inside one run).
 * @param {SlopeInterval[]} intervals
 * @returns {SlopeInterval}
 */
export function intersectIntervals(intervals) {
  const xs = intervals.filter(Boolean)
  let sLo = 0
  let sHi = Infinity
  let consistent = true
  let movedWithoutCost = false
  let nPoints = 0
  let xSpan = 0
  let dSpan = 0
  for (const it of xs) {
    sLo = Math.max(sLo, it.sLo)
    sHi = Math.min(sHi, it.sHi)
    consistent = consistent && it.consistent
    movedWithoutCost = movedWithoutCost || it.movedWithoutCost
    nPoints += it.nPoints
    xSpan += it.xSpan
    dSpan += it.dSpan
  }
  if (!(sLo < sHi)) consistent = false
  return { sLo, sHi, consistent, nPoints, xSpan, dSpan, movedWithoutCost }
}

/**
 * Turn a slope interval into cost per meter point.
 *
 * cLo is a hard floor: the plan gives at least this much cost per meter point, and the
 * floor survives outside usage on the account. cHi is Infinity until the meter has moved
 * by more than one step, because until then the readings cannot rule out a plan of any size.
 *
 * @param {SlopeInterval} it
 * @returns {{cLo:number, cHi:number, cMid:number|null, relHalfWidth:number|null, bounded:boolean}}
 */
export function costPerPoint(it) {
  const cLo = it.sHi === Infinity ? 0 : 1 / it.sHi
  const cHi = it.sLo > 0 ? 1 / it.sLo : Infinity
  const bounded = it.consistent && it.sLo > 0 && it.sHi < Infinity
  if (!bounded) return { cLo, cHi, cMid: null, relHalfWidth: null, bounded: false }
  const sMid = (it.sLo + it.sHi) / 2
  const cMid = 1 / sMid
  // Half-width relative to the midpoint, in slope space (symmetric there by construction).
  const relHalfWidth = (it.sHi - it.sLo) / (it.sHi + it.sLo)
  return { cLo, cHi, cMid, relHalfWidth, bounded: true }
}

/**
 * Split meter readings into segments that belong to one window instance.
 * A new segment starts when the window's reset time changes or the display goes down.
 *
 * @param {{x:number, d:number, resetsAt?: number|string|null}[]} readings
 * @returns {{x:number, d:number, resetsAt?: number|string|null}[][]}
 */
export function segmentByWindow(readings) {
  const segs = []
  let cur = []
  for (const r of readings) {
    if (cur.length) {
      const prev = cur[cur.length - 1]
      const resetChanged = r.resetsAt != null && prev.resetsAt != null && !sameReset(r.resetsAt, prev.resetsAt)
      const wentDown = r.d < prev.d - EPS
      if (resetChanged || wentDown) {
        segs.push(cur)
        cur = []
      }
    }
    cur.push(r)
  }
  if (cur.length) segs.push(cur)
  return segs
}

// Reset times are compared with a tolerance: some meters report a reset time that drifts
// by a few seconds between readings of the same window.
function sameReset(a, b) {
  const ta = typeof a === 'number' ? a * (a < 1e12 ? 1000 : 1) : Date.parse(a)
  const tb = typeof b === 'number' ? b * (b < 1e12 ? 1000 : 1) : Date.parse(b)
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return String(a) === String(b)
  return Math.abs(ta - tb) <= 120_000
}

/**
 * Step-to-step span of one segment: the own cost between the first and the last observed
 * step of the display, and the meter movement between those two steps.
 *
 * Why this exists: a run often stops because the display just stepped (the budget rule).
 * The last reading then sits right after a step, while the first reading sits at a random
 * place between two steps. First-to-last displayed movement overstates the true movement
 * by about half a step in that case. Between two steps the true movement is exact (a whole
 * number of steps), and both ends are found the same way, so the stopping rule cannot tilt
 * the figure.
 *
 * Each step happened somewhere between the reading before it and the reading after it.
 * The middle of that gap is the estimate. The gap ends give hard bounds, and they are the
 * same bounds slopeInterval finds from the same readings.
 *
 * @param {Point[]} points  readings of one window instance, in order; d must not fall
 * @returns {null | {steps:number, cost:number, costLo:number, costHi:number, variance:number, nSteps:number}}
 *   null when fewer than two steps were seen. variance is the variance of `cost`, taking
 *   each step as equally likely anywhere in its gap.
 */
export function edgeSpan(points) {
  const pts = points.filter(p => Number.isFinite(p.x) && Number.isFinite(p.d))
  const ticks = []
  for (let i = 1; i < pts.length; i++) {
    if (!(pts[i].d - pts[i - 1].d > EPS)) continue
    // A display that rose across a gap with no own cost (a late meter) belongs to the
    // nearest earlier gap that has cost in it.
    let k = i - 1
    while (k > 0 && pts[i].x - pts[k].x <= EPS) k--
    if (pts[i].x - pts[k].x <= EPS) continue // it rose before any own cost: not ours to place
    ticks.push({ lo: pts[k].x, hi: pts[i].x, level: pts[i].d })
  }
  if (ticks.length < 2) return null
  const a = ticks[0]
  const b = ticks[ticks.length - 1]
  const steps = b.level - a.level
  if (!(steps > EPS)) return null
  const costLo = Math.max(0, b.lo - a.hi)
  const costHi = b.hi - a.lo
  const cost = Math.max(0, (b.lo + b.hi) / 2 - (a.lo + a.hi) / 2)
  const variance = ((a.hi - a.lo) ** 2 + (b.hi - b.lo) ** 2) / 12
  return { steps, cost, costLo, costHi, variance, nSteps: ticks.length }
}

/**
 * Full estimate for one meter window across a run.
 * @param {{x:number, d:number, resetsAt?: number|string|null}[]} readings
 * @param {number} q
 * @param {{lagX?: number}} [opts]
 */
export function estimateWindow(readings, q, opts = {}) {
  const segments = segmentByWindow(readings)
  const intervals = segments.map(seg => slopeInterval(seg, q, opts))
  const combined = intersectIntervals(intervals)
  return { ...combined, ...costPerPoint(combined), segments: segments.length }
}

/**
 * Ratio of two positive quantities known only as intervals: [aLo, aHi] / [bLo, bHi].
 * Used for tier-to-tier comparisons (for example cost per point on tier A over tier B).
 */
export function ratioInterval(a, b) {
  const lo = b.cHi === Infinity ? 0 : a.cLo / b.cHi
  const hi = b.cLo > 0 ? a.cHi / b.cLo : Infinity
  const mid = a.cMid != null && b.cMid != null ? a.cMid / b.cMid : null
  return { lo, hi, mid }
}
