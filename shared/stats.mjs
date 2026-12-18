// Rate estimation from a quantized cumulative meter.
//
// The problem: a plan meter shows usage in coarse steps (often whole percent), while the
// benchmark knows the size of its own work exactly. A before/after difference can be off by
// up to one full step at each end.
//
// The model: own cumulative work x (any additive measure) drives the true meter value
// p = a + s*x. The meter displays d = q*floor((p + o)/q), where q is the step and o is an
// unknown constant offset in [0, q). That one offset covers floor, round and ceil displays.
// So every reading i obeys
//
//     d_i <= a' + s*x_i < d_i + q        with a' = a + o.
//
// Hard bounds. Subtract any two readings i < j with dx = x_j - x_i > 0 and dd = d_j - d_i:
//
//     (dd - q) / dx  <  s  <  (dd + q) / dx.
//
// Each reading constrains a' to an interval of width q, and intervals on a line have a
// common point exactly when every pair overlaps (Helly's theorem in one dimension). So the
// slopes that fit the readings are exactly the open interval (sLo, sHi) over all pairs.
//
// Likelihood. For a given slope s, the values of a' that fit every reading form an interval
// of length
//
//     L(s) = max(0, min_i(d_i + q - s*x_i) - max_i(d_i - s*x_i)).
//
// The offset is unknown and nothing favors one value, so it is uniform, and L(s) is then
// the likelihood of s. Independent segments (another window instance, another run, another
// meter source) multiply. The estimate is the median of the posterior with a prior that is
// flat in log s, and the range is its central 95 percent. A stopping rule that looks only
// at the display (a budget, a precision target) does not change a likelihood, so it does
// not tilt this estimate. An earlier version pooled step-to-step spans instead. That was
// biased low when one reading gap held more than one display step.
//
// Lag. A meter can trail the work. A reading with a lag allowance g may show the meter as
// it was up to g of work earlier, so its upper constraint uses x_i - g. That only widens.
//
// Tolerance. The work axis is a model of what the meter counts, and no vendor publishes
// the real one. A reading with a tolerance t may stand for any amount of work from x_i - t
// to x_i + t. That only widens too, and it keeps a small mismatch between the model and
// the meter from making sharp readings look impossible.
//
// If no slope fits (sLo >= sHi), the meter moved for a reason other than the benchmark's
// own work: someone else used the account, the meter lagged more than allowed, or the meter
// does not weight the work the way x does. The data are flagged, not averaged.
//
// Usage from outside the benchmark can only push the meter up. It therefore never lowers
// the upper bound on s that a clean run would give: "at most this much meter per unit of
// work" can be too high on a contaminated run, never too low.
//
// All of this holds only if the meter is linear in x and does not lag more than the
// allowance. Neither is verified for any vendor.

const EPS = 1e-12
// A comparison of two meter values must not depend on float noise such as 16.1 - 16.0.
const tol = q => 1e-9 * q

/**
 * @typedef {{x:number, d:number, lag?:number, tol?:number}} Point
 *   x: cumulative own work at the reading. d: displayed meter value.
 *   lag: own work that this reading may not show yet (default 0).
 *   tol: how far the counted work may be off at this reading, either way (default 0).
 * @typedef {{points: Point[], q: number}} Segment  readings of one window instance from one source
 */

function clean(points) {
  const pts = points.filter(p => Number.isFinite(p.x) && Number.isFinite(p.d))
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].x < pts[i - 1].x - EPS) throw new RangeError('x must not decrease')
  }
  return pts
}

/**
 * Hard bounds on the slope s (meter points per unit of own work) for one segment.
 *
 * @param {Point[]} points  readings in the order taken. x must not decrease.
 * @param {number} q        display step of the meter, in the same unit as d
 * @returns {{sLo:number, sHi:number, feasible:boolean, nPoints:number, xSpan:number, dSpan:number, movedWithoutWork:boolean}}
 */
export function slopeBounds(points, q) {
  if (!(q > 0)) throw new RangeError('q must be > 0')
  const pts = clean(points)
  let sLo = 0
  let sHi = Infinity
  let movedWithoutWork = false
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const dx = pts[j].x - pts[i].x
      const dd = pts[j].d - pts[i].d
      // The later reading may trail by its lag. The earlier one is taken at face value for
      // the lower bound (it shows at most the work done) and may trail for the upper bound.
      const lagJ = pts[j].lag ?? 0
      const lagI = pts[i].lag ?? 0
      const slack = (pts[i].tol ?? 0) + (pts[j].tol ?? 0)
      if (dx <= EPS) {
        if (Math.abs(dd) >= q - tol(q)) movedWithoutWork = true
        continue
      }
      // Lower bound: d_j - d_i - q < s * ((x_j + t_j) - (x_i - t_i - lagI)).
      if (dd - q > tol(q)) sLo = Math.max(sLo, (dd - q) / (dx + slack + lagI))
      // Upper bound: s * ((x_j - t_j - lagJ) - (x_i + t_i)) < d_j - d_i + q.
      if (dx - slack - lagJ > EPS) sHi = Math.min(sHi, (dd + q) / (dx - slack - lagJ))
    }
  }
  const xSpan = pts.length ? pts[pts.length - 1].x - pts[0].x : 0
  const dSpan = pts.length ? pts[pts.length - 1].d - pts[0].d : 0
  const feasible = !movedWithoutWork && sLo < sHi
  return { sLo, sHi, feasible, nPoints: pts.length, xSpan, dSpan, movedWithoutWork }
}

/**
 * Length of the set of display offsets that fit every reading of one segment at slope s.
 * With a uniform offset this is the likelihood of s, up to a constant.
 */
export function offsetLength(points, q, s) {
  let up = Infinity
  let dn = -Infinity
  for (const p of points) {
    const lag = p.lag ?? 0
    const t = p.tol ?? 0
    if (lag !== Infinity) up = Math.min(up, p.d + q - s * (p.x - t - lag))
    dn = Math.max(dn, p.d - s * (p.x + t))
  }
  const len = up - dn
  return len > 0 ? Math.min(len, q) : 0
}

/**
 * Posterior of the slope from independent segments.
 *
 * `status` tells what the data allow:
 *   "none"         no segment has two readings with work between them
 *   "inconsistent" no slope fits all segments
 *   "upper_only"   the display never moved: only "s is below sHi" is known
 *   "estimate"     the display moved: median and central 95 percent range are given
 *
 * @param {Segment[]} segments
 * @param {{grid?: number, quantiles?: number}} [opts]
 * @returns {{status:string, sLo:number, sHi:number|null, median:number|null, lo:number|null, hi:number|null,
 *            relHalfWidth:number|null, q:Float64Array|null, nSegments:number, nPoints:number, xSpan:number, dSpan:number}}
 */
export function slopePosterior(segments, opts = {}) {
  const G = opts.grid ?? 4096
  const K = opts.quantiles ?? 200
  const segs = segments
    .map(s => ({ q: s.q, points: clean(s.points) }))
    .filter(s => s.points.length >= 2 && s.points[s.points.length - 1].x - s.points[0].x > EPS)
  const out = { status: 'none', sLo: 0, sHi: null, median: null, lo: null, hi: null, relHalfWidth: null, q: null, nSegments: segs.length, nPoints: 0, xSpan: 0, dSpan: 0 }
  if (!segs.length) return out
  let sLo = 0
  let sHi = Infinity
  let feasible = true
  for (const s of segs) {
    const b = slopeBounds(s.points, s.q)
    sLo = Math.max(sLo, b.sLo)
    sHi = Math.min(sHi, b.sHi)
    feasible = feasible && b.feasible
    out.nPoints += b.nPoints
    out.xSpan += b.xSpan
    out.dSpan += b.dSpan
  }
  out.sLo = sLo
  out.sHi = Number.isFinite(sHi) ? sHi : null
  if (!feasible || !(sLo < sHi)) {
    out.status = 'inconsistent'
    return out
  }
  if (!Number.isFinite(sHi)) return out
  // Does the likelihood fall to zero as s goes to zero? It does when some segment saw the
  // display move by a full step between two readings that count (a reading with an
  // unbounded lag sets no upper limit). If not, the likelihood stays positive down to
  // s = 0, and a prior that is flat in log s has no median.
  const moved = segs.some(s => {
    let up = Infinity
    let dn = -Infinity
    for (const p of s.points) {
      if ((p.lag ?? 0) !== Infinity) up = Math.min(up, p.d + s.q)
      dn = Math.max(dn, p.d)
    }
    return up - dn <= tol(s.q)
  })
  if (!moved) {
    out.status = 'upper_only'
    return out
  }
  // Grid over the hard interval, in s. Weight = likelihood / s (prior flat in log s).
  const width = (sHi - sLo) / G
  const logw = new Float64Array(G)
  let best = -Infinity
  for (let g = 0; g < G; g++) {
    const s = sLo + (g + 0.5) * width
    let ll = -Math.log(s)
    for (const seg of segs) {
      const len = offsetLength(seg.points, seg.q, s)
      if (!(len > 0)) {
        ll = -Infinity
        break
      }
      ll += Math.log(len / seg.q)
    }
    logw[g] = ll
    if (ll > best) best = ll
  }
  if (best === -Infinity) {
    out.status = 'inconsistent'
    return out
  }
  const cum = new Float64Array(G)
  let total = 0
  for (let g = 0; g < G; g++) {
    total += Math.exp(logw[g] - best)
    cum[g] = total
  }
  // Quantile by linear interpolation inside the grid cell.
  const quantile = t => {
    const target = t * total
    let lo = 0
    let hi = G - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (cum[mid] >= target) hi = mid
      else lo = mid + 1
    }
    const before = lo === 0 ? 0 : cum[lo - 1]
    const inCell = cum[lo] - before
    const frac = inCell > 0 ? (target - before) / inCell : 0.5
    return sLo + (lo + frac) * width
  }
  const q = new Float64Array(K)
  for (let k = 0; k < K; k++) q[k] = quantile((k + 0.5) / K)
  out.status = 'estimate'
  out.median = quantile(0.5)
  out.lo = quantile(0.025)
  out.hi = quantile(0.975)
  out.relHalfWidth = (out.hi - out.lo) / (2 * out.median)
  out.q = q
  return out
}

const prepare = segments =>
  segments.map(s => ({ q: s.q, points: clean(s.points) })).filter(s => s.points.length >= 2 && s.points[s.points.length - 1].x - s.points[0].x > EPS)

function hardRange(segs) {
  let lo = 0
  let hi = Infinity
  let ok = segs.length > 0
  for (const s of segs) {
    const bd = slopeBounds(s.points, s.q)
    lo = Math.max(lo, bd.sLo)
    hi = Math.min(hi, bd.sHi)
    ok = ok && bd.feasible
  }
  return { lo, hi, ok: ok && lo < hi }
}

// Does the likelihood of these segments fall to zero as the rate goes to zero? It does
// when some segment saw the display move by a full step between two readings that count.
const sawStep = segs =>
  segs.some(s => {
    let up = Infinity
    let dn = -Infinity
    for (const p of s.points) {
      if ((p.lag ?? 0) !== Infinity) up = Math.min(up, p.d + s.q)
      dn = Math.max(dn, p.d)
    }
    return up - dn <= tol(s.q)
  })

/**
 * Likelihood of one run on a log grid, as a function of the rate that several runs have in
 * common. The run's own rate may differ from the common rate by a factor of up to
 * exp(spread) either way, with every value in that band equally likely. So the run's
 * likelihood is averaged over the band. With spread 0 it is the run's own likelihood.
 *
 * The grid samples the likelihood at the centre of each cell. A run whose likelihood is
 * narrower than one cell can miss every centre. Given the run's hard `range`, such a run
 * gets its weight in the cells that the range overlaps, each in proportion to its part of
 * the range, so it still counts.
 *
 * @returns {Float64Array|null} values relative to the largest one, or null if all are zero
 */
function runLikelihood(segs, from, h, G, spread, range) {
  const W = spread > 0 ? Math.max(1, Math.round(spread / h)) : 0
  const N = G + 2 * W
  const raw = new Float64Array(N)
  let best = -Infinity
  for (let g = 0; g < N; g++) {
    const sv = Math.exp(from + (g - W + 0.5) * h)
    let ll = 0
    for (const seg of segs) {
      const len = offsetLength(seg.points, seg.q, sv)
      if (!(len > 0)) {
        ll = -Infinity
        break
      }
      ll += Math.log(len / seg.q)
    }
    raw[g] = ll
    if (ll > best) best = ll
  }
  if (best === -Infinity && range && range.ok && range.lo > 0 && Number.isFinite(range.hi)) {
    // Each cell gets the share of the hard range that it holds, so that runs whose ranges
    // share a rate also share cells, wherever the cell edges fall.
    const u0 = (Math.log(range.lo) - from) / h + W
    const u1 = (Math.log(range.hi) - from) / h + W
    for (let g = Math.max(0, Math.floor(u0)); g < Math.min(N, Math.ceil(u1)); g++) {
      const part = Math.min(g + 1, u1) - Math.max(g, u0)
      if (part > 0) {
        raw[g] = Math.log(part)
        if (raw[g] > best) best = raw[g]
      }
    }
  }
  if (best === -Infinity) return null
  const prefix = new Float64Array(N + 1)
  for (let g = 0; g < N; g++) prefix[g + 1] = prefix[g] + Math.exp(raw[g] - best)
  const out = new Float64Array(G)
  for (let g = 0; g < G; g++) out[g] = (prefix[g + 2 * W + 1] - prefix[g]) / (2 * W + 1)
  return out
}

/**
 * Posterior of the rate that several runs have in common.
 *
 * Each run is a list of segments. Within a run the rate is one number. Between runs it may
 * differ by a factor of up to exp(spread) either way (see runLikelihood): a meter does not
 * have to weigh every week's work exactly alike, and without this allowance runs that
 * disagree a little pool into a range that is narrow and wrong. The prior is flat in the
 * log of the rate.
 *
 * @param {{q:number, points:object[]}[][]} runs
 * @param {{spread?: number, grid?: number, quantiles?: number}} [opts]
 * @returns same shape as slopePosterior
 */
export function poolPosterior(runs, opts = {}) {
  const G = opts.grid ?? 2048
  const K = opts.quantiles ?? 200
  const spread = opts.spread ?? 0
  const sets = runs.map(prepare).filter(r => r.length)
  const out = { status: 'none', sLo: 0, sHi: null, median: null, lo: null, hi: null, relHalfWidth: null, q: null, nSegments: 0, nPoints: 0, xSpan: 0, dSpan: 0 }
  if (!sets.length) return out
  let sLo = 0
  let sHi = Infinity
  let feasible = true
  for (const segs of sets) {
    out.nSegments += segs.length
    for (const s of segs) {
      const b = slopeBounds(s.points, s.q)
      out.nPoints += b.nPoints
      out.xSpan += b.xSpan
      out.dSpan += b.dSpan
    }
    const r = hardRange(segs)
    feasible = feasible && r.ok
    sLo = Math.max(sLo, r.lo * Math.exp(-spread))
    sHi = Math.min(sHi, r.hi * Math.exp(spread))
  }
  out.sLo = sLo
  out.sHi = Number.isFinite(sHi) ? sHi : null
  if (!feasible || !(sLo < sHi)) {
    out.status = 'inconsistent'
    return out
  }
  if (!Number.isFinite(sHi)) return out
  if (!sets.some(sawStep)) {
    out.status = 'upper_only'
    return out
  }
  const bottom = Math.max(sLo, sHi * 1e-5)
  const from = Math.log(bottom)
  const h = (Math.log(sHi) - from) / G
  const logw = new Float64Array(G)
  for (const segs of sets) {
    const like = runLikelihood(segs, from, h, G, spread)
    if (!like) {
      out.status = 'inconsistent'
      return out
    }
    for (let g = 0; g < G; g++) logw[g] += like[g] > 0 ? Math.log(like[g]) : -Infinity
  }
  let best = -Infinity
  for (let g = 0; g < G; g++) if (logw[g] > best) best = logw[g]
  if (best === -Infinity) {
    out.status = 'inconsistent'
    return out
  }
  // Prior flat in log s: on a log grid the weight of a cell is its likelihood.
  const cum = new Float64Array(G)
  let total = 0
  for (let g = 0; g < G; g++) {
    total += Math.exp(logw[g] - best)
    cum[g] = total
  }
  const quantile = t => {
    const target = t * total
    let lo = 0
    let hi = G - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (cum[mid] >= target) hi = mid
      else lo = mid + 1
    }
    const before = lo === 0 ? 0 : cum[lo - 1]
    const inCell = cum[lo] - before
    const frac = inCell > 0 ? (target - before) / inCell : 0.5
    return Math.exp(from + (lo + frac) * h)
  }
  const q = new Float64Array(K)
  for (let k = 0; k < K; k++) q[k] = quantile((k + 0.5) / K)
  out.status = 'estimate'
  out.median = quantile(0.5)
  out.lo = quantile(0.025)
  out.hi = quantile(0.975)
  out.relHalfWidth = (out.hi - out.lo) / (2 * out.median)
  out.q = q
  return out
}

/**
 * Do two groups of runs share one rate? Compares "one common rate for both groups" with
 * "the second group has another common rate, anywhere within a factor `factor` of the
 * first". Both hypotheses use a prior that is flat in log s for the rate they have in
 * common, so the width of that prior cancels.
 *
 * `bf` is the Bayes factor of one rate over two. Above 1 the readings favour one rate,
 * below 1 a change. Two groups whose ranges do not overlap at all give 0.
 *
 * `logSame` and `logDiff` are the logs of the two marginal likelihoods, on one scale for
 * every way of splitting the same runs into two groups. So `logDiff` of two splits can be
 * compared: the split with the larger value explains the readings better. `logDiff` is
 * -Infinity where the runs of one group fit no common rate, and then `fits` is false.
 *
 * The full shape of each likelihood enters, so this notices a change that the ranges of
 * the two groups, compared as intervals, would still let pass.
 *
 * @param {{q:number, points:object[]}[][]} a   runs of the first group
 * @param {{q:number, points:object[]}[][]} b   runs of the second group
 * @param {{factor?: number, spread?: number, grid?: number}} [opts]
 * @returns {{bf:number, logSame:number, logDiff:number, fits:boolean}|null} null when a
 *   group has no usable readings
 */
export function sameRateTest(a, b, opts = {}) {
  const F = opts.factor ?? 3
  const G = opts.grid ?? 1024
  const spread = opts.spread ?? 0
  const A = a.map(prepare).filter(r => r.length)
  const B = b.map(prepare).filter(r => r.length)
  if (!A.length || !B.length) return null
  let top = 0
  let low = Infinity
  for (const segs of [...A, ...B]) {
    const r = hardRange(segs)
    if (!r.ok || !Number.isFinite(r.hi)) return null
    top = Math.max(top, r.hi)
    // The grid must reach below the lowest upper bound, or a run that only gives an
    // upper bound has no support on it and would count as a run that fits nothing.
    low = Math.min(low, r.lo > 0 ? r.lo : r.hi)
  }
  // The grid depends on all runs together, never on the split.
  const bottom = Math.max(top / 1e4, Math.min(low, top))
  const from = Math.log(bottom / F) - spread
  const h = (Math.log(top * F) + spread - from) / G
  const group = sets => {
    const w = new Float64Array(G)
    for (const segs of sets) {
      const like = runLikelihood(segs, from, h, G, spread, hardRange(segs))
      if (!like) return null
      for (let g = 0; g < G; g++) w[g] += like[g] > 0 ? Math.log(like[g]) : -Infinity
    }
    let scale = -Infinity
    for (let g = 0; g < G; g++) if (w[g] > scale) scale = w[g]
    if (scale === -Infinity) return null
    for (let g = 0; g < G; g++) w[g] = Math.exp(w[g] - scale)
    return { w, scale }
  }
  const ga = group(A)
  const gb = group(B)
  if (!ga || !gb) return { bf: 0, logSame: -Infinity, logDiff: -Infinity, fits: false }
  const la = ga.w
  const lb = gb.w
  const prefix = new Float64Array(G + 1)
  for (let g = 0; g < G; g++) prefix[g + 1] = prefix[g] + lb[g]
  const W = Math.max(1, Math.round(Math.log(F) / h))
  let same = 0
  let diff = 0
  for (let g = 0; g < G; g++) {
    if (!(la[g] > 0)) continue
    same += la[g] * lb[g]
    const i = Math.max(0, g - W)
    const j = Math.min(G - 1, g + W)
    diff += (la[g] * (prefix[j + 1] - prefix[i])) / (j - i + 1)
  }
  const scale = ga.scale + gb.scale
  return {
    bf: same > 0 && diff > 0 ? same / diff : 0,
    logSame: same > 0 ? Math.log(same) + scale : -Infinity,
    logDiff: diff > 0 ? Math.log(diff) + scale : -Infinity,
    fits: true,
  }
}

/**
 * Where did the rate change? For runs in time order, newest first, the marginal likelihood
 * of "one rate for all runs" (`logSame`) and, for each split, of "one rate for the newest
 * m runs and another for the rest" (`logDiff[m - 1]`). All values are on one scale, so
 * any two of them can be compared.
 *
 * Unlike `sameRateTest`, this allows odd runs. A run saw usage from outside the benchmark
 * with prior `odd`. Such usage can only raise what the meter shows, so such a run is at a
 * rate at or above the rate of its group, up to a factor `wideFactor` higher, with every
 * value in that band equally likely (on a log scale). Beyond the band the prior falls by a
 * factor e for each further factor of sqrt(`wideFactor`). This tail adds half as much
 * again as the band holds, so a run far above every other run is odd under every
 * hypothesis and makes no change on its own. A run that reads low needs a meter that
 * counted less than it should. That has prior `oddLow`, with the same band and tail below
 * the rate of the group. Otherwise the run is at the rate of its group. So one odd run in
 * the middle of the runs costs every hypothesis about the same. At the ends of the runs it
 * does not: a split right after the oldest run, or right before the newest one, explains
 * that one run with a rate of its own. The caller decides how much a split with one run on
 * a side may count.
 *
 * The second rate lies within a factor `factor` of the first with prior 1 - `wideShare`,
 * and within a factor `wideFactor` with prior `wideShare`, uniform on a log scale. So a
 * change larger than `factor` still counts as a change and is not read as a set of odd
 * runs. Both priors have a fixed width. Where the grid ends inside a band, the part of the
 * band beyond the grid is lost, which favours one rate a little.
 *
 * The grid reaches from a factor `factor` below the lowest bound of any run to a factor
 * `factor` above the highest upper bound of the runs that also bound the rate from below.
 * A run that gives only an upper bound (the display did not move) does not stretch the
 * grid upwards. A run that gives only a lower bound sets the top by that lower bound. The
 * top is at most a factor 1e4 above the lowest bound, so one run with a very wide range
 * does not lift the grid off the runs that say more, and a run that says little does not
 * change the odds of the others.
 *
 * A run whose readings fit no rate at all, or that has no usable readings, says nothing
 * about where the rate changed. It counts the same for every hypothesis.
 *
 * @param {{q:number, points:object[]}[][]} runs   newest first
 * @param {{odd?: number, oddLow?: number, factor?: number, wideFactor?: number, wideShare?: number, spread?: number, grid?: number}} [opts]
 * @returns {{logSame:number, logDiff:number[], up:number[]}|null} `up[m - 1]` is the
 *   probability, given the split, that the newer rate is the higher one. Null with fewer
 *   than two runs that fit a rate, or when no run bounds the rate at all.
 */
export function splitScan(runs, opts = {}) {
  const odd = opts.odd ?? 0.03
  const oddLow = opts.oddLow ?? odd / 10
  const F = opts.factor ?? 3
  const WF = Math.max(F, opts.wideFactor ?? 30)
  const wide = opts.wideShare ?? 0.25
  const G = opts.grid ?? 1024
  const spread = opts.spread ?? 0
  if (!(odd >= 0 && oddLow >= 0 && odd + oddLow < 1)) throw new RangeError('odd and oddLow must be at least 0, and below 1 together')
  const R = runs.map(prepare)
  const range = R.map(segs => hardRange(segs))
  const fit = range.map(r => r.ok)
  if (fit.filter(Boolean).length < 2) return null
  // The grid depends on all runs together, never on the split.
  let top = 0
  let anyTop = 0
  let low = Infinity
  for (let i = 0; i < R.length; i++) {
    if (!fit[i]) continue
    const r = range[i]
    if (r.lo > 0) top = Math.max(top, Number.isFinite(r.hi) ? r.hi : r.lo)
    if (Number.isFinite(r.hi)) anyTop = Math.max(anyTop, r.hi)
    // The grid must reach below the lowest upper bound, or a run that only gives an upper
    // bound has no support on it.
    const floorOf = r.lo > 0 ? r.lo : r.hi
    if (Number.isFinite(floorOf)) low = Math.min(low, floorOf)
  }
  if (!(top > 0)) top = anyTop
  if (!(top > 0)) return null
  // At most a factor 1e4 from the lowest bound up. A run with a very wide range then does
  // not lift the grid above the runs that say more. A run wholly above the grid says
  // nothing.
  if (Number.isFinite(low)) top = Math.min(top, low * 1e4)
  const bottom = Math.max(top / 1e4, Math.min(low, top))
  const from = Math.log(bottom / F) - spread
  const h = (Math.log(top * F) + spread - from) / G
  const W1 = Math.max(1, Math.round(Math.log(F) / h))
  const W2 = Math.max(W1, Math.round(Math.log(WF) / h))
  // Beyond the band of a factor `wideFactor`, the prior of an odd run falls by a factor e
  // for each further factor of sqrt(wideFactor). The tail holds half as much as the band.
  const r = Math.exp((-2 * h) / Math.log(WF))
  const n = R.length
  // Per run and grid cell, the log of its prior mixture: at the rate of the group, or odd
  // at a rate up to a factor `wideFactor` above it (or, rarer, below it). Null for a run
  // that says nothing.
  const terms = R.map((segs, i) => {
    const like = fit[i] ? runLikelihood(segs, from, h, G, spread, range[i]) : null
    if (!like) return null
    const pre = new Float64Array(G + 1)
    for (let g = 0; g < G; g++) pre[g + 1] = pre[g] + like[g]
    // tailUp[g]: like[g] + r like[g + 1] + r^2 like[g + 2] + ..., and tailDown the same
    // downwards.
    const tailUp = new Float64Array(G + 1)
    for (let g = G - 1; g >= 0; g--) tailUp[g] = like[g] + r * tailUp[g + 1]
    const tailDown = new Float64Array(G)
    for (let g = 0; g < G; g++) tailDown[g] = like[g] + (g > 0 ? r * tailDown[g - 1] : 0)
    const t = new Float64Array(G)
    for (let g = 0; g < G; g++) {
      const hiEnd = g + W2 + 1
      const loEnd = g - W2 - 1
      const above = (pre[Math.min(G, hiEnd)] - pre[g] + (hiEnd < G ? r * tailUp[hiEnd] : 0)) / (W2 + 1)
      const below = (pre[g + 1] - pre[Math.max(0, g - W2)] + (loEnd >= 0 ? r * tailDown[loEnd] : 0)) / (W2 + 1)
      t[g] = Math.log((1 - odd - oddLow) * like[g] + odd * above + oddLow * below)
    }
    return t
  })
  // cum[k]: the sum over the newest k runs. suf[k]: the sum over runs k to n - 1.
  const sums = order => {
    const out = [new Float64Array(G)]
    for (const i of order) {
      const prev = out[out.length - 1]
      const next = new Float64Array(G)
      if (terms[i]) for (let g = 0; g < G; g++) next[g] = prev[g] + terms[i][g]
      else next.set(prev)
      out.push(next)
    }
    return out
  }
  const cum = sums([...Array(n).keys()])
  const sufRev = sums([...Array(n).keys()].reverse())
  const suf = k => sufRev[n - k]
  const norm = v => {
    let s = -Infinity
    for (let g = 0; g < G; g++) if (v[g] > s) s = v[g]
    const w = new Float64Array(G)
    if (s === -Infinity) return { w, s }
    for (let g = 0; g < G; g++) w[g] = Math.exp(v[g] - s)
    return { w, s }
  }
  const all = norm(cum[n])
  let same = 0
  for (let g = 0; g < G; g++) same += all.w[g]
  const logSame = same > 0 ? Math.log(same) + all.s : -Infinity
  const logDiff = []
  const up = []
  for (let m = 1; m < n; m++) {
    const newer = norm(cum[m])
    const older = norm(suf(m))
    if (newer.s === -Infinity || older.s === -Infinity) {
      logDiff.push(-Infinity)
      up.push(0.5)
      continue
    }
    const prefix = new Float64Array(G + 1)
    for (let g = 0; g < G; g++) prefix[g + 1] = prefix[g] + older.w[g]
    // The older group over a band of fixed width around g: the part below g (the newer
    // rate is higher) and the whole band. Cells beyond the grid count as zero.
    const below = (g, W) => (prefix[g] - prefix[Math.max(0, g - W)] + older.w[g] / 2) / (2 * W + 1)
    const mean = (g, W) => (prefix[Math.min(G, g + W + 1)] - prefix[Math.max(0, g - W)]) / (2 * W + 1)
    let diff = 0
    let rise = 0
    for (let g = 0; g < G; g++) {
      if (!(newer.w[g] > 0)) continue
      diff += newer.w[g] * ((1 - wide) * mean(g, W1) + wide * mean(g, W2))
      rise += newer.w[g] * ((1 - wide) * below(g, W1) + wide * below(g, W2))
    }
    logDiff.push(diff > 0 ? Math.log(diff) + newer.s + older.s : -Infinity)
    up.push(diff > 0 ? rise / diff : 0.5)
  }
  return { logSame, logDiff, up }
}

/**
 * The Bayes factor of `sameRateTest` alone: one common rate over two. 0 where the two
 * groups do not overlap at all, and also where the runs of one group fit no common rate.
 * Null when a group has no usable readings.
 */
export function sameRateFactor(a, b, opts = {}) {
  const t = sameRateTest(a, b, opts)
  return t == null ? null : t.bf
}

/**
 * Distribution of the ratio a / b of two independent quantities, each given as equally
 * likely quantile points (the `q` of slopePosterior).
 * @returns {{median:number, lo:number, hi:number}|null}
 */
export function ratioQuantiles(qa, qb) {
  if (!qa || !qb || !qa.length || !qb.length) return null
  const r = new Float64Array(qa.length * qb.length)
  let n = 0
  for (const a of qa) for (const b of qb) r[n++] = a / b
  r.sort()
  const at = t => r[Math.min(r.length - 1, Math.max(0, Math.round(t * r.length - 0.5)))]
  return { median: at(0.5), lo: at(0.025), hi: at(0.975) }
}

/**
 * Split meter readings into segments that belong to one window instance.
 * A new segment starts when the display goes down, or when the reset time differs from the
 * reset time of the first reading of the segment that has one. Comparing with the first
 * reading, not the previous one, means a slow drift cannot pass unnoticed.
 *
 * @param {{x:number, d:number, resetsAt?: number|string|null}[]} readings
 * @param {{q?: number, ignoreResetTime?: boolean}} [opts]  q: the display step, for the float tolerance
 */
export function segmentByWindow(readings, opts = {}) {
  const t = tol(opts.q ?? 1)
  const segs = []
  let cur = []
  let anchor = null
  for (const r of readings) {
    if (cur.length) {
      const prev = cur[cur.length - 1]
      const resetChanged = !opts.ignoreResetTime && r.resetsAt != null && anchor != null && !sameReset(r.resetsAt, anchor)
      const wentDown = r.d < prev.d - t
      if (resetChanged || wentDown) {
        segs.push(cur)
        cur = []
        anchor = null
      }
    }
    if (anchor == null && r.resetsAt != null) anchor = r.resetsAt
    cur.push(r)
  }
  if (cur.length) segs.push(cur)
  return segs
}

const resetMs = a => (typeof a === 'number' ? a * (a < 1e12 ? 1000 : 1) : Date.parse(a))

// Reset times are compared with a tolerance: some meters report a reset time that drifts
// by a few seconds between readings of the same window.
export function sameReset(a, b) {
  const ta = resetMs(a)
  const tb = resetMs(b)
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return String(a) === String(b)
  return Math.abs(ta - tb) <= 120_000
}

/**
 * Whether a reset time moves along with the clock (reset = now + window length). Such a
 * window drops old usage all the time and has no fixed instance.
 * @param {{at:number, resetsAt:number|string|null}[]} readings  at: reading time in ms
 */
export function isRollingReset(readings) {
  const rs = readings.filter(r => r.resetsAt != null && Number.isFinite(r.at) && Number.isFinite(resetMs(r.resetsAt)))
  if (rs.length < 3) return false
  const dt = rs[rs.length - 1].at - rs[0].at
  if (dt < 600_000) return false
  let along = 0
  for (let i = 1; i < rs.length; i++) {
    const stepT = rs[i].at - rs[i - 1].at
    const stepR = resetMs(rs[i].resetsAt) - resetMs(rs[i - 1].resetsAt)
    if (stepT > 0 && Math.abs(stepR - stepT) <= Math.max(5_000, 0.05 * stepT)) along++
  }
  return along >= Math.ceil((rs.length - 1) * 0.8)
}
