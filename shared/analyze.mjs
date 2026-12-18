// Analysis: from raw result files to the numbers on the site.
//
// Nothing in this file branches on a vendor name. Vendor-specific facts enter only through
// data/pricing.json and data/plans.json, and each of those rows carries its source.
//
// The headline is price-free: the share of a plan window that one standard suite uses, for
// one model at one effort. It is computed the same way for every vendor, from the meter
// readings around that model's own block of work. Dollar figures are a second layer on top
// and exist only where the pricing table has a row for the model.

import { costOfUsage, addUsageByModel, totalTokens, USAGE_KEYS } from './cost.mjs'
import { slopeBounds, slopePosterior, poolPosterior, ratioQuantiles, sameRateTest, splitScan, segmentByWindow, isRollingReset, sameReset } from './stats.mjs'

// How many windows of each kind fit in an average month. A short "session" window is not
// converted: where a plan also has a longer window, the longer one caps what can be used.
export const PERIODS_PER_MONTH = { weekly: 365.25 / 7 / 12, daily: 365.25 / 12, monthly: 1 }

const KIND_RANK = { monthly: 4, weekly: 3, daily: 2, session: 1, other: 0 }

// Work units: the horizontal axis of every rate estimate. One work unit is one million
// weighted tokens. The weights are a fixed convention, the same for every vendor, and no
// price table is read. They matter only between two readings inside a suite: over a whole
// number of suites they cancel, because the figure reported is (points per work unit) times
// (work units per suite). `weight_sensitivity` on each pooled figure shows how far it moves
// under the two other weightings below.
export const WORK_WEIGHTS = { input: 1, cache_read: 0.1, cache_write_5m: 1.25, cache_write_1h: 1.25, output: 5 }
export const ALT_WEIGHTS = {
  flat: { input: 1, cache_read: 1, cache_write_5m: 1, cache_write_1h: 1, output: 1 },
  output_heavy: { input: 1, cache_read: 0.1, cache_write_5m: 1.25, cache_write_1h: 1.25, output: 10 },
  cache_low: { input: 1, cache_read: 0.05, cache_write_5m: 1.25, cache_write_1h: 1.25, output: 5 },
  cache_high: { input: 1, cache_read: 0.25, cache_write_5m: 1.25, cache_write_1h: 1.25, output: 5 },
  cache_write_high: { input: 1, cache_read: 0.1, cache_write_5m: 2, cache_write_1h: 2, output: 5 },
}

// How far the counted work of one unit may be off from what the meter counts, as a share
// of the unit (one standard deviation). The error adds up over units like a random walk,
// and a reading gets twice the standard deviation as its tolerance. On the suite axis the
// size of a suite is not measured at all, so the allowance is the spread of the work
// itself between two runs of the same suite.
export const WORK_TOLERANCE = 0.05
export const SUITE_TOLERANCE = 0.25

// How far the rate of one run may differ from the rate that pooled runs have in common: a
// factor of up to exp(RUN_SPREAD) either way, about 10 percent. A meter does not have to
// weigh every week's work exactly alike (the share of cached input differs from run to
// run, and the weights above are a convention). Without this allowance, runs that disagree
// a little pool into a range that is narrow and wrong.
export const RUN_SPREAD = 0.1

const fin = x => (typeof x === 'number' && Number.isFinite(x) ? x : null)
const cellKey = c => `${c.model}|${c.effort ?? ''}`
export const sameCell = (a, b) => a.model === b.model && (a.effort ?? null) === (b.effort ?? null)
const zeros = () => USAGE_KEYS.map(() => 0)
const work = (c, weights = WORK_WEIGHTS) => USAGE_KEYS.reduce((s, k, i) => s + c[i] * weights[k], 0) / 1e6
const mean = xs => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : null)
const TOL = 1e-9
// The equally likely points of a posterior travel with an estimate without being printed.
const hide = (obj, key, value) => Object.defineProperty(obj, key, { value, enumerable: false, writable: true })

/** Work units of one usage report (a map of model to normalized usage). */
export function workUnitsOf(usageByModel, weights = WORK_WEIGHTS) {
  return work(classes(usageByModel), weights)
}

function classes(usageByModel) {
  const c = zeros()
  for (const u of Object.values(usageByModel || {})) USAGE_KEYS.forEach((k, i) => (c[i] += u[k] || 0))
  return c
}

function unitCosts(unit, pricing, vendor, date) {
  // An empty report is not a report of zero tokens. Counting it as zero work would make
  // meter movement look free, so it counts as unknown.
  if (!unit.usage_by_model || Object.keys(unit.usage_by_model).length === 0) return { usd: null, usdAsReported: null, tokens: null, c: null, priced: false, flags: ['no_token_report'] }
  const a = costOfUsage(unit.usage_by_model, pricing, vendor, date, { cacheWrites: 'api_default' })
  const b = costOfUsage(unit.usage_by_model, pricing, vendor, date, { cacheWrites: 'as_reported' })
  let tokens = 0
  for (const u of Object.values(unit.usage_by_model)) tokens += totalTokens(u)
  const flags = [...a.flags]
  if (a.unpriced.length) flags.push('unpriced_model')
  return { usd: a.usd, usdAsReported: b.usd, tokens, c: classes(unit.usage_by_model), priced: a.complete, flags }
}

/** The task list of one suite, as the run recorded it. Older files do not carry it. */
export function suiteOf(result) {
  const s = result.workload?.suite
  if (Array.isArray(s) && s.length) return [...s]
  // Fallback: the distinct tasks of the suite units, in the order they first ran.
  const seen = []
  for (const e of result.events || []) if (e.type === 'unit' && e.role === 'suite' && !seen.includes(e.task)) seen.push(e.task)
  if (seen.length) return seen
  for (const e of result.events || []) if (e.type === 'unit' && e.role !== 'meter_probe' && !seen.includes(e.task)) seen.push(e.task)
  return seen
}

const gcd = (a, b) => {
  while (b) [a, b] = [b, a % b]
  return a
}

// Largest step S, not below `floor`, such that every value is within `tol` of a whole
// number of steps. Null when there is none.
function commonStep(rises, tol, floor) {
  const least = Math.min(...rises)
  const total = rises.reduce((t, r) => t + r, 0)
  for (let m = 1; least / m >= floor * (1 - 1e-9); m++) {
    const ns = rises.map(r => Math.max(1, Math.round((r * m) / least)))
    const S = total / ns.reduce((t, n) => t + n, 0)
    if (S >= floor * (1 - 1e-9) && rises.every((r, i) => Math.abs(r - ns[i] * S) <= tol)) return S
  }
  return null
}

// Meter values are kept to four decimals.
const VALUE_UNIT = 1e-4

/** A coarser display step than the declared one is taken at odds of this much to one. */
export const STEP_ODDS = 20

/**
 * The step a display really moves in can be coarser than its decimals suggest: a bar that
 * moves in fifths, or a count of thirty requests shown as 3.33, 6.67, 10. Such a display
 * shows only values on a grid that starts at zero. Where every value seen sits on a grid
 * coarser than the declared step, and chance does not explain it, the coarser step is used.
 *
 * Chance: on a display with the declared step, a value sits on a grid m times as coarse one
 * time in m. Values of one window instance are not separate evidence, because regular work
 * gives regular rises: the same task again moves the display by the same amount again. So
 * what counts is each distinct value above zero that a window instance started at, and each
 * distinct size of rise. The grid is read off these numbers, so the first of them proves
 * nothing, and each further one is a piece of evidence. The coarser step is taken when the
 * chance is 1 in STEP_ODDS or less.
 *
 * A step that is too coarse widens a range. A step that is too fine makes a range too
 * narrow, and nothing else in the analysis would notice. So a display with a coarse step
 * that the harness did not declare is measured too narrowly until the evidence is in: one
 * run for a step 20 times the declared one, two runs for 5 times, five runs for twice.
 *
 * @param {number[][]} instances  displayed values in time order, one list per window instance
 * @param {number} declared       the step the harness declared
 */
export function displayStep(instances, declared) {
  const lists = instances.map(vs => vs.filter(v => Number.isFinite(v))).filter(vs => vs.length)
  const values = [...new Set(lists.flat().filter(v => v > 2 * VALUE_UNIT))]
  if (!values.length) return declared
  const rises = lists.flatMap(vs => vs.slice(1).map((v, i) => v - vs[i]).filter(r => r > 2 * VALUE_UNIT))
  // Starting values that repeat (a run that always follows the same job) count once. So do
  // starting values on one grid line of the step under test: 40, 41 and 42 all sit near one
  // line of a step of 41, and that a step can be fit to values near one another proves nothing.
  const startVals = [...new Set(lists.map(vs => vs[0]).filter(v => v > 2 * VALUE_UNIT))]
  // `width`: how wide a slot around each grid line counts as on it. `tries`: how many
  // grids the search looked at.
  const enough = (S, width, tries) => {
    if (!(S >= 2 * declared * (1 - 1e-9))) return false
    // The grid was read off the values themselves, so the first of them proves nothing.
    const starts = new Set(startVals.map(v => Math.round(v / S))).size
    const evidence = starts + new Set(rises.map(r => Math.round(r / S))).size - 1
    return evidence > 0 && tries * (width / S) ** evidence <= (1 / STEP_ODDS) * (1 + 1e-9)
  }
  // Exact test: the greatest common divisor of the values, in units of the kept precision.
  let best = declared
  const exact = values.map(v => Math.round(v / VALUE_UNIT)).reduce(gcd, 0) * VALUE_UNIT
  if (enough(exact, declared, 1)) best = Math.max(best, Number(exact.toPrecision(6)))
  // Values that the harness rounded (3.33 for 3.333...) are off by up to half the declared
  // step each, so they share no exact divisor. A looser test looks for a grid far above
  // the declared step that three or more values fit.
  if (best === declared && values.length >= 3) {
    const loose = commonStep(values, declared, 20 * declared)
    // Values near one another all sit near one grid line of a step as large as themselves
    // (40, 41 and 42 near a step of 41). On such a grid a rise moves the display by a whole
    // step or more, so a rise that is not on the grid rules the step out.
    const risesFit = S => rises.every(r => Math.round(r / S) >= 1 && Math.abs(r - Math.round(r / S) * S) <= 2 * declared)
    if (loose != null && risesFit(loose) && enough(loose, 2 * declared, Math.min(...values) / loose)) best = Math.max(best, Number(loose.toPrecision(6)))
  }
  // Shifted grid test: a display that steps by S with a fixed non-zero offset (for example
  // 9.5, 10.5, 12.5 on a 0.1-declared source, or 19.718, 20.718, 22.718 on 0.001) does not
  // divide evenly from zero (or divides only a finer factor like 0.5). Check positive rises
  // for a step at least 10x the declared step; when multiple distinct starts appear, they
  // must all share the same residue modulo S.
  if (rises.length >= 2) {
    const riseStep = rises.map(r => Math.round(r / VALUE_UNIT)).reduce(gcd, 0) * VALUE_UNIT
    if (riseStep >= 10 * declared * (1 - 1e-9) && riseStep > best) {
      const riseMults = new Set(rises.map(r => Math.round(r / riseStep))).size
      const allVals = lists.flat()
      const sameResidue =
        allVals.length > 0 &&
        allVals.every(v => {
          const d = v - allVals[0]
          return Math.abs(d - Math.round(d / riseStep) * riseStep) <= 2 * VALUE_UNIT
        })
      if (sameResidue) {
        const shiftEvidence = riseMults - 1 + (startVals.length >= 2 ? startVals.length - 1 : 0)
        if (shiftEvidence > 0 && (declared / riseStep) ** shiftEvidence <= (1 / STEP_ODDS) * (1 + 1e-9)) {
          best = Math.max(best, Number(riseStep.toPrecision(6)))
        }
      }
    }
  }
  return best
}

// The displayed values of one source, split where the window started again.
const instancesOf = readings => {
  const out = []
  let cur = null
  for (const r of readings) {
    if (!cur || r.d < cur[cur.length - 1] - TOL) out.push((cur = []))
    cur.push(r.d)
  }
  return out
}

const sameInstance = (a, b, q, rolling) => !(b.d < a.d - TOL * q) && (rolling || a.resetsAt == null || b.resetsAt == null || sameReset(a.resetsAt, b.resetsAt))

// Readings of one window from one source around one block of work, as raw points.
// Two readings with no task between them are one reading: the later one, which had more
// time to catch up. A display that rose between the two shows a meter that trails the work.
function collapse(block, windowId, source, q, rolling) {
  const out = []
  let late = false
  for (const r of block.readings) {
    if (r.m.source !== source) continue
    const w = r.m.windows.find(x => x.id === windowId)
    if (!w) continue
    const p = { c: r.c, k: r.k, v: r.v, d: w.used_pp, resetsAt: w.resets_at ?? null, baseline: r.baseline, settled: false, spread: w.spread_pp ?? 0 }
    const prev = out[out.length - 1]
    if (prev && prev.k === p.k && sameInstance(prev, p, q, rolling)) {
      if (p.d - prev.d >= q * (1 - TOL)) late = true
      out[out.length - 1] = { ...p, baseline: prev.baseline, settled: true }
    } else out.push(p)
  }
  return { points: out, late }
}

/**
 * Likelihood segments for one cell and one window of one run.
 * @param {object} series  raw series from analyzeResult (cell.raw.series[windowId])
 * @param {{weights?: object, lag?: boolean, q?: number}} [opts]
 *   q: a display step to use in place of the one this run showed (from pooled runs).
 *   lag: treat the meter as one that can trail the work. The first reading of a block may
 *   then still miss work of the block before it, and a reading in the middle may miss the
 *   work since the reading before it. Only a reading that followed a quiet wait is trusted.
 */
export function seriesSegments(series, opts = {}) {
  if (!series) return []
  const weights = opts.weights ?? WORK_WEIGHTS
  const out = []
  for (const seg of series.segments) {
    let pts
    if (series.axis === 'suites') pts = seg.filter(p => p.aligned).map(p => ({ ...p, x: p.k / series.suite_length, sd: SUITE_TOLERANCE * Math.sqrt(p.k / series.suite_length) }))
    else {
      // The sum of squared unit sizes was taken with the standard weights. Under other
      // weights it scales with the square of the work.
      const scale = p => (p.v > 0 ? work(p.c, weights) / work(p.c) : 1)
      pts = seg.map(p => ({ ...p, x: work(p.c, weights), sd: WORK_TOLERANCE * Math.sqrt(p.v) * scale(p) }))
    }
    if (pts.length < 2 || !(pts[pts.length - 1].x - pts[0].x > 0)) continue
    const noise = Math.max(...pts.map(p => p.spread || 0))
    const points = pts.map((p, i) => {
      let lag = 0
      if (opts.lag) {
        if (i === 0) lag = p.baseline ? 0 : Infinity
        else if (i === pts.length - 1 && p.settled) lag = 0
        else lag = p.x - pts[i - 1].x
      }
      // The error of the counted work since the first reading of the segment.
      const tol = 2 * Math.sqrt(Math.max(0, p.sd ** 2 - pts[0].sd ** 2))
      return { x: p.x, d: p.d, lag, tol }
    })
    // A display that bounces by b between reads is a display with a step of q + 2b.
    out.push({ q: (opts.q ?? series.q) + 2 * noise, points })
  }
  return out
}

function hardInterval(segments) {
  let lo = 0
  let hi = Infinity
  let feasible = true
  for (const s of segments) {
    const b = slopeBounds(s.points, s.q)
    lo = Math.max(lo, b.sLo)
    hi = Math.min(hi, b.sHi)
    feasible = feasible && b.feasible
  }
  return { lo, hi, feasible: feasible && lo < hi }
}

const QUANTILE_POINTS = 200
// Standard normal quantile (Acklam's rational approximation, relative error below 1.2e-9).
function normalQuantile(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239]
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572]
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783]
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416]
  const pl = 0.02425
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p))
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  }
  if (p > 1 - pl) return -normalQuantile(1 - p)
  const q = p - 0.5
  const r = q * q
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
}

// Equally likely points of a quantity known as mean plus or minus a standard error.
function meanQuantiles(m, se) {
  const q = new Float64Array(QUANTILE_POINTS)
  for (let k = 0; k < QUANTILE_POINTS; k++) q[k] = Math.max(m * 0.05, m + (se || 0) * normalQuantile((k + 0.5) / QUANTILE_POINTS))
  return q
}

function productQuantiles(qa, qb) {
  const inv = Float64Array.from(qb, v => 1 / v)
  return ratioQuantiles(qa, inv)
}

const band = (r, f = 1) => (r ? { lo: r.lo * f, median: r.median * f, hi: r.hi * f } : null)
const invBand = (r, f = 1) => (r ? { lo: f / r.hi, median: f / r.median, hi: f / r.lo } : null)

/**
 * Size of one suite for one cell, from the units that finished: the sum over the suite's
 * tasks of the mean per task. The standard error uses the spread between units of the same
 * task, so it is known only when a task ran more than once.
 */
export function suiteSize(samples, suite, weights = WORK_WEIGHTS) {
  const tasks = []
  let complete = suite.length > 0
  let allPriced = true
  let haveTokens = true
  for (const t of suite) {
    const us = samples.filter(s => s.task === t && s.ok)
    const withTokens = us.filter(s => s.c != null)
    if (!us.length) complete = false
    if (withTokens.length < us.length || !withTokens.length) haveTokens = false
    if (withTokens.some(s => !s.priced)) allPriced = false
    const wu = withTokens.map(s => work(s.c, weights))
    const m = mean(wu)
    const v = wu.length >= 2 ? wu.reduce((s, x) => s + (x - m) ** 2, 0) / (wu.length - 1) : null
    tasks.push({
      task: t,
      n: us.length,
      mean_work_units: m,
      var_work_units: v,
      mean_usd: mean(withTokens.filter(s => s.usd != null).map(s => s.usd)),
      mean_usd_as_reported: mean(withTokens.filter(s => s.usdAsReported != null).map(s => s.usdAsReported)),
      mean_tokens: mean(withTokens.map(s => s.tokens)),
    })
  }
  const out = { complete, n_suites: tasks.length ? Math.min(...tasks.map(t => t.n)) : 0, work_units: null, work_units_se: null, usd: null, usd_as_reported: null, tokens: null, tasks }
  if (!complete || !haveTokens) return out
  out.work_units = tasks.reduce((s, t) => s + t.mean_work_units, 0)
  out.tokens = tasks.reduce((s, t) => s + t.mean_tokens, 0)
  // Tasks that ran once borrow the relative spread of the tasks that ran more often.
  const known = tasks.filter(t => t.var_work_units != null && t.mean_work_units > 0)
  if (known.length) {
    const cv2 = known.reduce((s, t) => s + (t.var_work_units / t.mean_work_units ** 2) * t.n, 0) / known.reduce((s, t) => s + t.n, 0)
    out.work_units_se = Math.sqrt(tasks.reduce((s, t) => s + (t.var_work_units ?? cv2 * t.mean_work_units ** 2) / t.n, 0))
  }
  if (allPriced && tasks.every(t => t.mean_usd != null)) {
    out.usd = tasks.reduce((s, t) => s + t.mean_usd, 0)
    out.usd_as_reported = tasks.reduce((s, t) => s + t.mean_usd_as_reported, 0)
  }
  return out
}

/**
 * Rate estimate from likelihood segments, expressed per suite.
 * @param {object[]} segments  from seriesSegments
 * @param {'work_units'|'suites'} axis
 * @param {object|null} size   from suiteSize, for the work-unit axis
 */
export function estimateRate(segments, axis, size, pooled = null) {
  // One run: its own rate. Several runs (`pooled`: one list of segments per run): the rate
  // they have in common, where each run may sit a little off it.
  const p = pooled ? poolPosterior(pooled, { quantiles: QUANTILE_POINTS, spread: RUN_SPREAD }) : slopePosterior(segments, { quantiles: QUANTILE_POINTS })
  const out = {
    status: p.status,
    axis,
    // Points per work unit (or per suite on the suite axis): central 95 percent range.
    slope: p.status === 'estimate' ? { lo: p.lo, median: p.median, hi: p.hi } : null,
    slope_hard: { lo: fin(p.sLo), hi: fin(p.sHi) },
    rel_half_width: fin(p.relHalfWidth),
    pp_per_suite: null,
    // "One suite uses less than this": holds as soon as two readings bracket some work,
    // and usage from outside the benchmark cannot make it too low.
    pp_per_suite_max: null,
    n_segments: p.nSegments,
    n_readings: p.nPoints,
    work_spanned: p.xSpan,
    moved_pp: p.dSpan,
  }
  hide(out, 'q', p.q)
  if (p.status === 'none' || p.status === 'inconsistent') return out
  const perSuite = axis === 'suites' ? 1 : size && size.work_units != null ? size.work_units : null
  if (perSuite == null) return out
  if (p.sHi != null) out.pp_per_suite_max = p.sHi * perSuite
  if (p.status === 'estimate') {
    if (axis !== 'suites' && size.work_units_se) {
      const r = productQuantiles(p.q, meanQuantiles(size.work_units, size.work_units_se))
      out.pp_per_suite = { lo: r.lo, median: r.median, hi: r.hi }
    } else out.pp_per_suite = band(out.slope, perSuite)
  }
  return out
}

function sameModelId(wanted, reported) {
  if (wanted === reported) return true
  if (!wanted || !reported) return false
  if (!reported.startsWith(`${wanted}-`)) return false
  return /^\d{4}-?\d{2}-?\d{2}$/.test(reported.slice(wanted.length + 1))
}

// A meter probe ran on the model of a block when every model it reports is the block's model
// or the model that did most of the output of a good task unit of the same cell in the run.
// A harness can take a short name for the cell and report the full id, so that id counts
// too. A helper model that a unit also used does not: a probe on it ran on another model.
// The ids come from the whole run, so the order of units and probes does not matter.
function probeMatchesBlock(block, usageByModel, ranOn) {
  const models = Object.keys(usageByModel || {})
  const ids = ranOn.get(block.key)
  return models.length > 0 && models.every(m => sameModelId(block.model, m) || (ids != null && ids.has(m)))
}

// The model with the most output tokens in one usage report, then the most tokens of all.
function mainModelOf(usageByModel) {
  const n = v => (Number.isFinite(v) ? v : 0)
  let best = null
  for (const [m, u] of Object.entries(usageByModel || {})) {
    const out = n(u?.output)
    const all = out + n(u?.input) + n(u?.cache_read) + n(u?.cache_write_5m) + n(u?.cache_write_1h)
    if (!best || out > best.out || (out === best.out && all > best.all)) best = { m, out, all }
  }
  return best ? best.m : null
}

/**
 * Analyze one result file.
 * @param {object} result   a validated result object
 * @param {object} pricing  parsed data/pricing.json
 */
export function analyzeResult(result, pricing) {
  const vendor = result.account.vendor
  const date = result.started_at
  const flags = new Set(result.flags || [])
  const suite = suiteOf(result)

  // Pass 1: walk the timeline. Each cell gets its blocks: a run of units of that cell with
  // the readings around them. Work is counted from the start of the block.
  let usd = 0
  let usdAsReported = 0
  let tokens = 0
  let workUnits = 0
  let costComplete = true
  let nTaskUnits = 0
  let nProbeUnits = 0
  const totalUsage = {}
  const cellMap = new Map()
  const windows = new Map() // id -> { meta, bySource: Map(source -> { step, readings: [] }) }
  let block = null
  let lastReading = null
  let cum = zeros()
  let sumSq = 0 // sum of squared unit sizes in the block, for the work tolerance
  let taskSeen = false
  let tasksSinceReading = 0
  // The model ids that the good task units of each cell ran on (see probeMatchesBlock).
  const ranOn = new Map()
  for (const e of result.events) {
    if (e.type !== 'unit' || e.role === 'meter_probe' || e.ok !== true || !e.cell) continue
    const main = mainModelOf(e.usage_by_model)
    if (!main) continue
    const key = cellKey(e.cell)
    if (!ranOn.has(key)) ranOn.set(key, new Set())
    ranOn.get(key).add(main)
  }

  for (const e of result.events) {
    if (e.type === 'meter') {
      for (const w of e.windows) {
        if (!windows.has(w.id)) windows.set(w.id, { id: w.id, kind: w.kind, scope: w.scope ?? null, primary: w.primary ?? null, unit: w.unit ?? 'percent', bySource: new Map() })
        const rec = windows.get(w.id)
        if (!rec.bySource.has(e.source)) rec.bySource.set(e.source, { source: e.source, step: w.step_pp, readings: [] })
        const s = rec.bySource.get(e.source)
        // A display that showed "16" and later "16.1" has a step of 0.1 all along.
        s.step = Math.min(s.step, w.step_pp)
        s.readings.push({ d: w.used_pp, resetsAt: w.resets_at ?? null, at: Date.parse(e.at), x: 0 })
      }
      lastReading = { m: e, baseline: !taskSeen }
      tasksSinceReading = 0
      if (block) block.readings.push({ m: e, c: [...cum], k: block.tasks.length, v: sumSq, baseline: false })
      continue
    }
    if (e.type !== 'unit') continue
    const c = unitCosts(e, pricing, vendor, date)
    for (const f of c.flags) flags.add(f)
    if (c.usd == null) costComplete = false
    else {
      usd += c.usd
      usdAsReported += c.usdAsReported
      tokens += c.tokens
      workUnits += work(c.c)
      if (!c.priced) costComplete = false
      addUsageByModel(totalUsage, e.usage_by_model)
    }
    if (e.overage) flags.add('overage_in_use')
    if (e.billing && e.billing !== 'subscription' && e.billing !== 'unknown') flags.add('not_subscription_billing')
    if (e.role === 'meter_probe') {
      // A request the harness made to read the meter is own usage too. Its tokens count as
      // work of the block only when the probe ran on the model of the block. A probe on
      // another model can cost the meter more or less per token than the block's model, so
      // neither choice is exact for it: counted 1 for 1 it moves the rate down, left out it
      // leaves its meter cost on the block and moves the rate up. Its share of the work
      // sets the flag meter_requests_over_5pct_of_work.
      nProbeUnits++
      if (block && c.c) {
        if (probeMatchesBlock(block, e.usage_by_model, ranOn)) {
          USAGE_KEYS.forEach((_, i) => (cum[i] += c.c[i]))
        }
        block.probe_work += work(c.c)
      }
      continue
    }
    nTaskUnits++
    taskSeen = true
    const key = cellKey(e.cell)
    if (!cellMap.has(key)) cellMap.set(key, { cell: e.cell, blocks: [], samples: [], usage: {}, events: [] })
    const rec = cellMap.get(key)
    if (!block || block.key !== key) {
      cum = zeros()
      sumSq = 0
      // The reading before the block is its start only if no other cell worked after it.
      // Otherwise the block starts at its own first reading.
      const start = lastReading && tasksSinceReading === 0
      block = { key, model: e.cell.model, readings: start ? [{ m: lastReading.m, c: zeros(), k: 0, v: 0, baseline: lastReading.baseline }] : [], tasks: [], probe_work: 0, work: 0 }
      rec.blocks.push(block)
    }
    tasksSinceReading++
    block.tasks.push(e.task)
    if (c.c) {
      USAGE_KEYS.forEach((_, i) => (cum[i] += c.c[i]))
      block.work += work(c.c)
      sumSq += work(c.c) ** 2
    }
    rec.samples.push({ task: e.task, ok: e.ok === true, c: c.c, usd: c.usd, usdAsReported: c.usdAsReported, tokens: c.tokens, priced: c.priced })
    rec.events.push(e)
    if (e.usage_by_model) addUsageByModel(rec.usage, e.usage_by_model)
  }
  if (!costComplete) flags.add('cost_incomplete')
  for (const w of windows.values()) {
    for (const src of w.bySource.values()) {
      src.declared = src.step
      src.instances = instancesOf(src.readings)
      src.step = displayStep(src.instances, src.declared)
      if (src.step > src.declared) flags.add(`coarser_step_seen:${w.id}`)
    }
  }

  // Pass 2: facts per window over the whole run. No rate is computed here: a run mixes
  // models, and one rate for the mix would assume how the meter weighs them.
  const windowsOut = {}
  for (const w of windows.values()) {
    const sources = [...w.bySource.values()].sort((a, b) => a.step - b.step || b.readings.length - a.readings.length || (a.source < b.source ? -1 : 1))
    const main = sources[0]
    const rolling = isRollingReset(main.readings)
    const segs = segmentByWindow(main.readings, { q: main.step, ignoreResetTime: rolling })
    let delta = 0
    for (const seg of segs) for (let i = 1; i < seg.length; i++) delta += Math.max(0, seg[i].d - seg[i - 1].d)
    if (segs.length > 1) flags.add(`window_reset_midrun:${w.id}`)
    if (rolling) flags.add(`rolling_window:${w.id}`)
    if (sources.length > 1) flags.add(`mixed_sources:${w.id}`)
    windowsOut[w.id] = {
      id: w.id,
      kind: w.kind,
      scope: w.scope,
      primary: w.primary,
      unit: w.unit,
      step_pp: main.step,
      // What the harness declared. `step_pp` is coarser where every rise seen was a multiple
      // of a coarser step.
      step_declared_pp: main.declared,
      sources: sources.map(s => ({ source: s.source, step_pp: s.step, step_declared_pp: s.declared, n_readings: s.readings.length })),
      start_pp: main.readings[0].d,
      end_pp: main.readings[main.readings.length - 1].d,
      delta_pp: delta,
      segments: segs.length,
      rolling_reset: rolling,
    }
  }

  // Pass 3: per cell.
  const cellsOut = []
  for (const rec of cellMap.values()) {
    // Without a token report for every unit, work is counted in whole suites instead.
    const axis = rec.samples.every(s => s.c != null) ? 'work_units' : 'suites'
    const L = suite.length
    if (axis === 'suites') flags.add('work_counted_in_suites')
    const size = suiteSize(rec.samples, suite)
    const totalWork = rec.blocks.reduce((s, b) => s + b.work + b.probe_work, 0)
    const probeShare = totalWork > 0 ? rec.blocks.reduce((s, b) => s + b.probe_work, 0) / totalWork : 0
    if (probeShare > 0.05) flags.add('meter_requests_over_5pct_of_work')

    const series = {}
    const perWindow = {}
    const observed = {} // task -> window -> { sum, n }
    for (const w of windows.values()) {
      let best = null
      for (const s of w.bySource.values()) {
        const rolling = isRollingReset(s.readings)
        const segments = []
        let late = false
        for (const b of rec.blocks) {
          const col = collapse(b, w.id, s.source, s.step, rolling)
          late = late || col.late
          const pts = col.points.map(p => ({ ...p, aligned: L > 0 && p.k % L === 0 && b.tasks.slice(0, p.k).every((t, i) => t === suite[i % L]), task: p.k > 0 ? b.tasks[p.k - 1] : null }))
          for (const seg of segmentByWindow(pts, { q: s.step, ignoreResetTime: rolling })) segments.push(seg)
        }
        const cand = { source: s.source, q: s.step, q_declared: s.declared, instances: s.instances, axis, suite_length: L, late, segments }
        // Pick the source by how much work it brackets per display step. That does not
        // depend on what the readings say, so the choice cannot tilt the estimate.
        const info = seriesSegments(cand).reduce((t, g) => t + (g.points[g.points.length - 1].x - g.points[0].x) / g.q, 0)
        const n = segments.reduce((t, g) => t + g.length, 0)
        if (!best || info > best.info || (info === best.info && n > best.n)) best = { ...cand, info, n }
      }
      if (!best) continue
      const { info, n, ...ser } = best
      series[w.id] = ser
      if (ser.late) flags.add(`late_meter_step:${w.id}`)
      const est = estimateRate(seriesSegments(ser, { lag: ser.late }), axis, size)
      if (est.status === 'inconsistent') flags.add(`inconsistent:${w.id}`)
      perWindow[w.id] = { window_id: w.id, source: ser.source, step_pp: ser.q, late_step: ser.late, ...est }
      // Mean displayed movement per unit of each task. Coarse on one run. It is the only
      // figure a single desktop task can give.
      for (const seg of ser.segments) {
        for (let i = 1; i < seg.length; i++) {
          if (seg[i].k - seg[i - 1].k !== 1 || !seg[i].task) continue
          const o = ((observed[seg[i].task] ??= {})[w.id] ??= { sum: 0, n: 0 })
          o.sum += seg[i].d - seg[i - 1].d
          o.n += 1
        }
      }
    }

    const byTask = new Map()
    for (const e of rec.events) {
      if (!byTask.has(e.task)) byTask.set(e.task, [])
      byTask.get(e.task).push(e)
    }
    const tasks = []
    for (const [task, es] of byTask) {
      const st = size.tasks.find(t => t.task === task)
      tasks.push({
        task,
        n: es.length,
        ok: es.filter(e => e.ok).length,
        task_ok: es.filter(e => e.task_ok === true).length,
        task_checked: es.filter(e => e.task_ok != null).length,
        mean_work_units: st ? st.mean_work_units : null,
        mean_usd: st ? st.mean_usd : null,
        mean_tokens: st ? st.mean_tokens : null,
        mean_duration_ms: es.reduce((s, e) => s + e.duration_ms, 0) / es.length,
        observed_pp_per_unit: Object.fromEntries(Object.entries(observed[task] ?? {}).map(([id, o]) => [id, { mean: o.sum / o.n, n: o.n }])),
      })
    }
    const cell = {
      model: rec.cell.model,
      effort: rec.cell.effort ?? null,
      axis,
      n_units: rec.events.length,
      suites_complete: size.n_suites,
      suite_work_units: size.work_units,
      suite_usd: size.usd,
      suite_usd_as_reported: size.usd_as_reported,
      suite_tokens: size.tokens,
      usage: rec.usage,
      tasks,
      windows: perWindow,
    }
    // Raw material for pooling across runs. Not part of the published summary.
    Object.defineProperty(cell, 'raw', { value: { series, samples: rec.samples }, enumerable: false })
    cellsOut.push(cell)
  }

  return {
    run_id: result.run_id,
    kind: result.kind,
    status: result.status,
    status_detail: result.status_detail ?? null,
    submitter: result.submitter,
    account: result.account,
    harness: result.harness,
    started_at: result.started_at,
    finished_at: result.finished_at,
    protocol_version: result.protocol_version,
    suite,
    flags: [...flags].sort(),
    cost: { usd, usd_as_reported: usdAsReported, tokens, work_units: workUnits, complete: costComplete },
    usage_by_model: totalUsage,
    n_units: nTaskUnits,
    n_meter_requests: nProbeUnits,
    n_readings: result.events.filter(e => e.type === 'meter').length,
    windows: windowsOut,
    cells: cellsOut,
  }
}

/**
 * The window that caps total use: of the longest kind, unscoped where there is one. A plan
 * that reports only scoped windows still gets a main window.
 */
export function mainWindow(analysis) {
  const ws = Object.values(analysis.windows)
  if (!ws.length) return null
  const rank = w => [w.scope ? 0 : 1, w.unit === 'percent' ? 1 : 0, KIND_RANK[w.kind] ?? 0, w.primary === true ? 1 : 0]
  return [...ws].sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i] - ra[i]
    return a.id < b.id ? -1 : 1
  })[0]
}

// The main window for one cell. When the plan's main window is unscoped and moved during
// this cell's work, keep it. When an unscoped window stayed flat while a scoped window of
// the same kind and unit moved (e.g. a separate model-group bucket), or when the plan's
// main window is itself scoped, pick the window of that kind that this cell moved the most.
function cellMainWindow(main, windows) {
  if (!main) return null
  if (!main.scope && windows[main.id]) {
    const m = windows[main.id]
    const mSteps = m.step_pp > 0 ? (m.moved_pp ?? 0) / m.step_pp : 0
    if (mSteps > 0) return main.id
    let scopedBest = null
    for (const [id, w] of Object.entries(windows)) {
      if (id === main.id || !w.scope || w.kind !== main.kind || w.unit !== main.unit) continue
      const steps = w.step_pp > 0 ? (w.moved_pp ?? 0) / w.step_pp : 0
      if (steps > 0 && (!scopedBest || steps > scopedBest.steps || (steps === scopedBest.steps && id < scopedBest.id))) scopedBest = { id, steps }
    }
    return scopedBest ? scopedBest.id : main.id
  }
  let best = null
  for (const [id, w] of Object.entries(windows)) {
    if (w.kind !== main.kind || w.unit !== main.unit) continue
    const steps = w.step_pp > 0 ? (w.moved_pp ?? 0) / w.step_pp : 0
    if (!best || steps > best.steps || (steps === best.steps && id === main.id)) best = { id, steps }
  }
  return best ? best.id : null
}

/** The estimate of one cell on its main window, in one analyzed run. Null when there is none. */
export function mainEstimate(analysis, cell) {
  const c = analysis.cells.find(x => sameCell(x, cell))
  const main = mainWindow(analysis)
  if (!c || !main) return null
  const windows = {}
  for (const [id, e] of Object.entries(c.windows)) windows[id] = { ...e, kind: analysis.windows[id].kind, scope: analysis.windows[id].scope, unit: analysis.windows[id].unit }
  const id = cellMainWindow(main, windows)
  return id ? c.windows[id] : null
}

/** The main window of a given kind: marked primary, else unscoped, else the first by id. */
export function windowOfKind(analysis, kind) {
  const ws = Object.values(analysis.windows).filter(w => w.kind === kind).sort((a, b) => (a.id < b.id ? -1 : 1))
  if (!ws.length) return null
  return ws.find(w => w.primary === true && !w.scope) || ws.find(w => !w.scope) || ws.find(w => w.primary === true) || ws[0]
}

/** A run whose readings can enter a pooled figure. */
export function usable(a) {
  if (a.status !== 'ok' && a.status !== 'partial') return false
  if (a.n_readings < 2 || a.n_units < 1) return false
  // A run that did not draw on the plan, or that ran into paid overage, measures something else.
  return !a.flags.includes('not_subscription_billing') && !a.flags.includes('overage_in_use')
}

// The pool stops taking older runs once the central 95 percent range is within this share
// of the median. A shorter pool follows a change of allowance sooner.
export const POOL_TARGET = 0.1

// How strongly the readings must favour "the rate changed" over "one rate" before the
// pool is cut. At `possible` the older runs are left out. Only at `clear` does the summary
// say that the rate changed.
export const CHANGE_ODDS = { possible: 3, clear: 20 }

// What one cell counts for, at most, when the cells of a series place a change together:
// `single` while its evidence for a rise rests on one run on either side, `confirmed`
// otherwise. One run alone can be usage from outside the benchmark, so one cell with one
// such run cannot reach CHANGE_ODDS.clear for the series. Such usage only raises what the
// meter shows, so a fall gets `confirmed` even from one run. Usage from outside during one
// run can reach every cell of that run, so the series also needs two runs or more on each
// side of a change, and a change that still shows with any one run left out, before it
// calls the change clear.
export const JOINT_ODDS = { single: 10, confirmed: 100 }

// The prior share of runs that are odd: runs that saw usage from outside the benchmark.
// Used where the cells of a series place a change together, so that one odd run does not
// decide where the change was. A run starts only after the meter stood still, so outside
// usage during a run should be rare. Outside usage only adds to what the meter shows, so
// an odd run reads high, never low. With this share, one newest run at four times the
// earlier rate favours a change over an odd run by about 5 to 1, and one at twice the
// earlier rate by about 40 to 1 (simulated runs, `tests/stats.test.mjs`).
export const ODD_RUN_SHARE = 0.03

// The prior share of runs that read low: a meter that counted less than the work used.
// Nothing seen so far does that, so the share is a tenth of ODD_RUN_SHARE. It is there so
// that one such run cannot make a change on its own.
export const ODD_LOW_SHARE = 0.003

// Log odds closer than this count as equal when a point of change is chosen. Then the
// later point wins: a cut that is too late leaves out a run, and a cut that is too early
// pools a run at the old rate.
export const TIE_LOG_ODDS = 0.01

// The runs older than the pool that `summarize` passes on as context, at most. They never
// enter a figure. They only tell whether a run at the old end of the pool is odd.
export const CONTEXT_RUNS = 8

// After a possible change, the runs since it stand as the figure of a cell only when
// their range is this narrow or narrower (half width over the median). A wider range
// says too little, and the figure from the runs before that point is shown, marked.
export const SINCE_CHANGE_WIDTH = 0.5

// The largest group of runs whose bounds share a rate. Between groups of one size, the one
// at the lower rate: usage from outside the benchmark only adds to what the meter shows.
function largestGroup(list, box) {
  let best = []
  for (const c of [...new Set(list.map(k => box(k).lo))].sort((x, y) => x - y)) {
    const g = list.filter(k => box(k).lo <= c && c < box(k).hi)
    if (g.length > best.length) best = g
  }
  return best
}

/**
 * Pool one cell on one window over several runs of one series.
 *
 * Each run adds its likelihood segments, and the pooled figure assumes one rate for all of
 * them. Three rules keep that assumption honest:
 *
 * 1. A run whose own readings fit no rate is left out (`unfit_run_ids`).
 * 2. Runs are taken from the newest to the oldest. A run whose hard bounds do not overlap
 *    the runs already kept is left out. Where an older kept run reads lower than it, it is
 *    an odd run (`dropped_run_ids`): the rate it shows came and went, so it saw usage from
 *    outside the benchmark. Outside usage only raises a reading, so only a run that reads
 *    lower can make another run odd. A run older than the pool (`context`, or a run from
 *    before a change that the series placed) that agrees with the kept runs counts as an
 *    older kept run here. Where nothing older reads lower, the rate changed, and every run
 *    from that one back belongs to the time before the change. Where the earlier rate is
 *    higher, that needs two runs or more at it, counting agreeing runs older than the
 *    pool, and one run alone is taken as odd. Where it is lower, one run will do. A run
 *    before the change is odd when it reads above the earlier rate and not below the later
 *    one. A kept run that fits both rates (an upper bound only, or a wide range)
 *    contradicts nothing. Runs that other cells found odd (`oddRuns`) are left out too.
 *    Only odd runs that read high are passed on to the other cells (`odd_high`).
 * 3. The kept runs are split at every point into "newest m" and "the ones before", and the
 *    two groups are tested for one common rate (`sameRateTest`). This finds a change that
 *    is too small for any one run to show. Without it, runs that disagree a little would
 *    pool into a range that is narrow and wrong. Of the splits, the one that explains the
 *    readings best is taken.
 *
 * After a change only the runs since it are pooled, and the change is reported with its
 * size (`change`). `rate_changed` is set only when the change is clear: odds of
 * `CHANGE_ODDS.clear` or more, two runs or more on each side, and a change that still
 * shows with any one run left out. One run that differs can be usage from outside the
 * benchmark during that run, so a change that rests on one run is a `possible_change`.
 * The older runs are left out in both cases. Whether three runs or more carry the newer
 * side, with any two of them left out (`firm`), is kept for `poolSeries`: a change that
 * one cell shows alone is clear only then, and a rise that it shows alone is taken for
 * outside usage only when it is not firm.
 *
 * Of the runs that remain, only as many of the newest as the precision target needs are
 * used (`POOL_TARGET`). The others agree and are listed as `spare_run_ids`.
 *
 * @param {object[]} runs      analyses, oldest first, that hold the cell
 * @param {{model:string, effort:string|null}} cell
 * @param {string} windowId
 * @param {{weights?: object, runIds?: string[], notBefore?: string, before?: string, cutOdds?: number, cutClear?: boolean, probeSplits?: string[], context?: object[], oddRuns?: string[]}} [opts]
 *   `context` holds analyses older than `runs`, oldest first: they enter no figure and only
 *   tell whether a run at the old end of the pool is odd. `oddRuns` names runs that other
 *   cells of the series found odd on this window. They are left out unless no other run
 *   remains.
 *   `runIds` fixes the pool to the named runs (used to redo a figure under other token
 *   weights on the same runs). `notBefore` leaves out runs that started before that time:
 *   `cutOdds` are the odds for the change that was placed there, and `cutClear` says
 *   whether that change is clear. `before` leaves out runs that started at or after that
 *   time. With `probeSplits` (points in time) the function returns no pooled figure. It
 *   returns `{ at, confirmed, fall }`. `at` holds, per point, null for no evidence, or the
 *   log marginal likelihoods `{ logSame, logDiff }` of one rate for all runs and of
 *   another rate from that point on. A point needs two runs or more before it, context
 *   included. `confirmed` says whether the change at the best point is carried by more than
 *   one run on each side. `fall` says whether the rate there is lower after the point than
 *   before it.
 */
export function poolCellWindow(runs, cell, windowId, opts = {}) {
  const holdersOf = list => list.map(a => ({ a, c: a.cells.find(x => sameCell(x, cell)) })).filter(h => h.c && h.c.raw.series[windowId])
  const holders = holdersOf(runs)
  if (!holders.length) return null
  const axis = holders[holders.length - 1].c.axis
  const sameAxis = holders.filter(h => h.c.axis === axis)
  // A change of rate that another cell of the series showed on this window: runs from
  // before it are not pooled here either. Leaving runs out cannot bias a figure.
  const same = sameAxis.filter(h => (!opts.notBefore || h.a.started_at >= opts.notBefore) && (!opts.before || h.a.started_at < opts.before))
  const cut = opts.notBefore != null && sameAxis.some(h => h.a.started_at < opts.notBefore)
  if (!same.length) return null
  // A meter that trailed the work in one run is treated as one that can trail in every run.
  const lag = sameAxis.some(h => h.c.raw.series[windowId].late)
  const samples = same.flatMap(h => h.c.raw.samples)
  const suite = sameAxis[sameAxis.length - 1].a.suite
  const size = suiteSize(samples, suite, opts.weights)
  const sizeFor = group => (group.length ? suiteSize(group.flatMap(k => k.h.c.raw.samples), suite, opts.weights) : size)
  // One display step per source for all pooled runs, from every value seen in any of them.
  // A run in which the display never moved then gets the step the runs together showed.
  const stepOf = new Map()
  for (const src of new Set(same.map(h => h.c.raw.series[windowId].source))) {
    const group = same.map(h => h.c.raw.series[windowId]).filter(x => x.source === src)
    const declared = Math.min(...group.map(x => x.q_declared ?? x.q))
    stepOf.set(src, displayStep(group.flatMap(x => x.instances ?? []), declared))
  }
  // A figure checked against another one takes its display steps, so that both stand on the
  // same grid.
  if (opts.steps) for (const [src, s] of opts.steps) stepOf.set(src, s)
  const stepFor = h => stepOf.get(h.c.raw.series[windowId].source) ?? h.c.raw.series[windowId].q
  const segmentsOf = h => seriesSegments(h.c.raw.series[windowId], { lag, weights: opts.weights, q: stepFor(h) })
  const estimate = (group, customSize = null) => estimateRate(null, axis, customSize ?? sizeFor(group), group.map(k => k.segments))
  const widen = b => ({ lo: b.lo * Math.exp(-RUN_SPREAD), hi: b.hi * Math.exp(RUN_SPREAD) })
  const ids = group => group.map(k => k.h.a.run_id)
  // Runs older than the pool, newest first: those before a change that the series placed,
  // then the context runs. They enter no figure.
  const older = [...sameAxis.filter(h => cut && h.a.started_at < opts.notBefore).reverse(), ...holdersOf(opts.context ?? []).filter(h => h.c.axis === axis).reverse()]
    .map(h => ({ h, segments: segmentsOf(h) }))
    .filter(k => k.segments.length && hardInterval(k.segments).feasible)
  // Runs that other cells of the series found odd on this window. Outside usage during a
  // run can reach every cell of it, so they are left out here too, unless no other run
  // remains. Leaving runs out cannot bias a figure.
  const oddIds = new Set(opts.oddRuns ?? [])
  let pool = same
  if (oddIds.size && !opts.runIds) {
    const rest = same.filter(h => !oddIds.has(h.a.run_id))
    if (rest.some(h => segmentsOf(h).length)) pool = rest
  }
  const forced = same.filter(h => !pool.includes(h)).map(h => h.a.run_id)

  let kept = [] // newest first
  const dropped = []
  // The odd runs that read higher than the rate they are taken against. Only these can be
  // outside usage, so only these are passed on to the other cells of the series.
  const high = new Set()
  const unfit = []
  let change = null
  let spare = []
  let oldestKept = null
  if (opts.runIds) {
    kept = [...same].reverse().filter(h => opts.runIds.includes(h.a.run_id)).map(h => ({ h, segments: segmentsOf(h) }))
    // The spare runs of the figure that this one is checked against: they give the size of
    // a suite, so that the two figures stand on the same runs.
    spare = same.map(h => h.a.run_id).filter(id => (opts.spareIds ?? []).includes(id))
  } else {
    let lo = 0
    let hi = Infinity
    for (const h of [...pool].reverse()) {
      const segments = segmentsOf(h)
      if (!segments.length) continue
      const own = hardInterval(segments)
      if (!own.feasible) {
        unfit.push(h.a.run_id)
        continue
      }
      const b = widen(own)
      if (Math.max(lo, b.lo) < Math.min(hi, b.hi)) {
        lo = Math.max(lo, b.lo)
        hi = Math.min(hi, b.hi)
        kept.push({ h, segments })
      } else dropped.push(h.a.run_id)
    }
    // A run that was left out is an odd run if an older kept run contradicts it: then the
    // rate it shows came and went. A run older than the pool that agrees with the kept runs
    // counts as an older kept run. With no such run, the rate differs from some point on,
    // and that is a change, the same as one found by the split below. A kept run that fits
    // both rates (one that gives only an upper bound, or a wide range) contradicts nothing.
    // From the newest of these left-out runs back, every run belongs to the time before the
    // change.
    const box = k => (k.box ??= widen(hardInterval(k.segments)))
    const apart = (x, y) => !(Math.max(x.lo, y.lo) < Math.min(x.hi, y.hi))
    const meet = group => {
      let gLo = 0
      let gHi = Infinity
      for (const k of group) {
        gLo = Math.max(gLo, box(k).lo)
        gHi = Math.min(gHi, box(k).hi)
      }
      return { lo: gLo, hi: gHi, ok: gLo < gHi }
    }
    const test = (newer, older) => sameRateTest(newer.map(k => k.segments), older.map(k => k.segments), { spread: RUN_SPREAD })
    const oddsOf = t => (t.bf > 0 ? 1 / t.bf : Infinity)
    // Do two groups of runs differ, with odds of at least `need` for a change?
    const differ = (newer, older, need) => {
      const bn = meet(newer)
      const bo = meet(older)
      if (!bn.ok || !bo.ok) return false
      if (apart(bn, bo)) return true
      const t = test(newer, older)
      return t != null && t.fits && t.bf * need < 1
    }
    // Is a difference between two groups of runs carried by more than one run on each
    // side? One run that differs can be usage from outside the benchmark during that run.
    // So the change must be clear, and with any one run left out, on either side, the
    // other runs must still show a change.
    const confirmed = (newer, older) =>
      newer.length >= 2 &&
      older.length >= 2 &&
      differ(newer, older, CHANGE_ODDS.clear) &&
      newer.every((_, i) => differ(newer.filter((_, j) => j !== i), older, CHANGE_ODDS.possible)) &&
      older.every((_, i) => differ(newer, older.filter((_, j) => j !== i), CHANGE_ODDS.possible))
    // Carried by three runs or more on the newer side: with any two of them left out, the
    // others still show a change. Two runs with outside usage that both fall on the heavy
    // block of one model look like a change of that model alone. Only a change that the
    // series places (by the votes of all cells) is clear with two runs.
    const firm = (newer, older) =>
      newer.length >= 3 && newer.every((_, i) => newer.every((_, j) => j <= i || differ(newer.filter((_, k) => k !== i && k !== j), older, CHANGE_ODDS.possible)))
    // Order by position in the series (start time, then run id), so two runs that started
    // at the same second still have an order.
    const pos = new Map(same.map((h, i) => [h, i]))
    const chain = { lo, hi }
    const outside = k => apart(box(k), chain)
    const agreeing = older.filter(k => !outside(k))
    const left = pool.filter(h => dropped.includes(h.a.run_id)).map(h => ({ h, segments: segmentsOf(h) }))
    // Outside usage only raises what the meter shows. So a run is odd only where a run that
    // reads lower contradicts it. A run that reads lower than an older kept run is not odd
    // by outside usage: either the rate rose after it, or the higher runs are odd.
    const below = (x, y) => x.hi <= y.lo
    const earlier = left.filter(d => !kept.some(k => pos.get(k.h) < pos.get(d.h) && below(box(k), box(d))) && !agreeing.some(k => below(box(k), box(d))))
    const lastBefore = earlier.length ? Math.max(...earlier.map(d => pos.get(d.h))) : null
    let tail = lastBefore != null ? [...pool].reverse().filter(h => pos.get(h) <= lastBefore && !unfit.includes(h.a.run_id)).map(h => ({ h, segments: segmentsOf(h) })).filter(k => k.segments.length) : []
    // The earlier rate: the largest group of these runs that share a rate, together with
    // the runs older than the pool that agree with it. Where it reads higher than the kept
    // runs, it needs two runs or more that the kept runs rule out: one such run alone can
    // be outside usage, and it is taken as an odd run. Where it reads lower, one run will
    // do, because outside usage cannot lower a reading.
    let group = tail.length ? largestGroup(tail, box) : []
    const backing = group.length ? older.filter(k => outside(k) && !apart(box(k), meet(group))) : []
    const higher = group.length > 0 && meet(group).ok && meet(group).lo >= chain.hi
    if (group.filter(outside).length + backing.length < (higher ? 2 : 1)) tail = []
    if (tail.length) kept = kept.filter(k => pos.get(k.h) > lastBefore)
    const describe = (newer, older, olderGroup, first, odds, clear) => {
      const r = newer.status === 'estimate' && older.status === 'estimate' ? ratioQuantiles(newer.q, older.q) : null
      return {
        since_run_id: first.run_id,
        since: first.started_at,
        // Odds for a change over one rate. Null where the two groups do not overlap at all.
        odds: odds == null ? null : fin(odds),
        // Clear only when more than one run on each side carries the difference.
        clear,
        // New rate over old rate. Above 1: the same work now uses more of the window.
        ratio: r ? { lo: r.lo, median: r.median, hi: r.hi } : null,
        earlier_slope: older.slope,
        earlier_pp_per_suite: older.pp_per_suite,
        earlier_run_ids: ids(olderGroup).reverse(),
      }
    }
    if (tail.length && kept.length) {
      const shared = meet(group)
      group = [...group, ...backing]
      change = describe(estimate(kept), estimate(group), [...tail, ...backing], kept[kept.length - 1].h.a, null, confirmed(kept, group))
      if (!opts.probeSplits) hide(change, 'firm', firm(kept, group))
      // A run before the change that reads higher than the earlier rate, and not lower than
      // the later one, is an odd run. Every other run before the change is not.
      for (const k of tail) {
        const id = k.h.a.run_id
        const odd = below(shared, box(k)) && !below(box(k), chain)
        if (odd && !dropped.includes(id)) dropped.push(id)
        if (!odd && dropped.includes(id)) dropped.splice(dropped.indexOf(id), 1)
        if (odd) high.add(id)
      }
    }
    for (const d of left) if (dropped.includes(d.h.a.run_id) && below(chain, box(d))) high.add(d.h.a.run_id)
    if (opts.probeSplits) {
      // For the series-level test: how well "another rate from this point on" explains
      // this cell's runs, for each given time. Every run that fits a rate on its own takes
      // part, odd runs included, and so do the context runs older than the pool. The test
      // allows any run to be odd (splitScan), so one odd run, before or after a change,
      // cannot rule the true point out. A point needs two runs or more before it: one run
      // alone at the old end can be odd, and with nothing older there is no telling.
      const all = [...pool].reverse().filter(h => !unfit.includes(h.a.run_id)).map(h => ({ h, segments: segmentsOf(h) })).filter(k => k.segments.length)
      const scanRuns = [...all, ...older]
      const scanOf = group => splitScan(group.map(k => k.segments), { spread: RUN_SPREAD, odd: ODD_RUN_SHARE, oddLow: ODD_LOW_SHARE })
      const scan = scanOf(scanRuns)
      const at = opts.probeSplits.map(t => {
        const m = all.filter(k => k.h.a.started_at >= t).length
        if (!scan || m === 0 || scanRuns.length - m < 2) return null
        return { logSame: scan.logSame, logDiff: scan.logDiff[m - 1], m }
      })
      // The best point. Between equals the later one, as in poolSeries.
      const peak = Math.max(-Infinity, ...at.filter(Boolean).map(p => p.logDiff))
      let top = null
      for (const p of at) if (p && p.logDiff >= peak - TIE_LOG_ODDS) top = p
      // Odds of at least `need` for a change after the newest m runs of a group of runs.
      const shows = (group, m, need) => {
        const sc = scanOf(group)
        return sc != null && m > 0 && m < group.length && sc.logDiff[m - 1] - sc.logSame >= Math.log(need) * (1 - 1e-12)
      }
      // Confirmed, as in the pooled figure: two runs or more on each side, clear odds, and
      // with any one run left out, on either side, the other runs still show a change.
      const confirmedTop =
        top != null &&
        top.m >= 2 &&
        scanRuns.length - top.m >= 2 &&
        shows(scanRuns, top.m, CHANGE_ODDS.clear) &&
        scanRuns.every((_, i) => shows(scanRuns.filter((_, j) => j !== i), i < top.m ? top.m - 1 : top.m, CHANGE_ODDS.possible))
      // Usage from outside the benchmark only raises what the meter shows on a fixed,
      // cumulative, non-bouncing display. On a rolling window (where older usage expires
      // continuously) or a bouncing display (spread_pp > 0), a single low run can happen
      // without a rate change, so cap its vote at JOINT_ODDS.single.
      const unstable =
        same.some(h => h.a.windows[windowId]?.rolling_reset) ||
        same.some(h => h.c.raw.series[windowId]?.segments.some(seg => seg.some(p => (p.spread || 0) > 0)))
      const fall = !unstable && top != null && scan.up[top.m - 1] < 0.5
      return { at: at.map(p => (p ? { logSame: p.logSame, logDiff: p.logDiff } : null)), confirmed: confirmedTop, fall }
    }
    // Did the rate change inside the kept runs? Compare the newest m with the rest. Two
    // groups of runs can show a change that is too small for any one run to show. Of all
    // splits, take the one that explains the readings best. Between equals the later one.
    const splits = []
    for (let m = 1; m < kept.length; m++) {
      const t = test(kept.slice(0, m), kept.slice(m))
      if (t != null && t.fits) splits.push({ m, t })
    }
    const peak = Math.max(-Infinity, ...splits.map(x => x.t.logDiff))
    const best = splits.find(x => x.t.logDiff >= peak - TIE_LOG_ODDS) ?? null
    if (best && best.t.bf * CHANGE_ODDS.possible < 1) {
      // A change inside the kept runs is later than one at their far end, so it is the one
      // reported.
      change = describe(estimate(kept.slice(0, best.m)), estimate(kept.slice(best.m)), kept.slice(best.m), kept[best.m - 1].h.a, oddsOf(best.t), confirmed(kept.slice(0, best.m), kept.slice(best.m)))
      hide(change, 'firm', firm(kept.slice(0, best.m), kept.slice(best.m)))
      kept = kept.slice(0, best.m)
    }
    // The oldest run that counts, before the pool is cut to the precision target. A change
    // that the series placed starts with it.
    oldestKept = kept.length ? kept[kept.length - 1] : null
    // No more history than the precision target needs.
    for (let m = 1; m < kept.length; m++) {
      const e = estimate(kept.slice(0, m), size)
      if (e.status === 'estimate' && e.rel_half_width <= POOL_TARGET) {
        spare = ids(kept.slice(m)).reverse()
        kept = kept.slice(0, m)
        break
      }
    }
  }
  const agreeingForSize = [...kept, ...same.filter(h => spare.includes(h.a.run_id)).map(h => ({ h }))]
  const finalSize = agreeingForSize.length ? sizeFor(agreeingForSize) : size
  if (cut && !change && kept.length && !opts.runIds) {
    // The cells of the series together placed a change of rate here. Describe the earlier
    // rate of this cell from the largest group of its runs before that point that share a
    // rate. Runs that other cells found odd are left out, unless no other run remains.
    let before = sameAxis.filter(h => h.a.started_at < opts.notBefore).reverse().map(h => ({ h, segments: segmentsOf(h) })).filter(k => k.segments.length && hardInterval(k.segments).feasible)
    if (before.some(k => !oddIds.has(k.h.a.run_id))) before = before.filter(k => !oddIds.has(k.h.a.run_id))
    const group = largestGroup(before, k => widen(hardInterval(k.segments)))
    if (group.length) {
      const newer = estimate(kept, finalSize)
      const older = estimate(group)
      const r = newer.status === 'estimate' && older.status === 'estimate' ? ratioQuantiles(newer.q, older.q) : null
      change = {
        since_run_id: (oldestKept ?? kept[kept.length - 1]).h.a.run_id,
        since: opts.notBefore,
        // Odds from all cells of the series together.
        odds: opts.cutOdds == null ? null : fin(opts.cutOdds),
        clear: opts.cutClear !== false,
        ratio: r ? { lo: r.lo, median: r.median, hi: r.hi } : null,
        earlier_slope: older.slope,
        earlier_pp_per_suite: older.pp_per_suite,
        earlier_run_ids: ids(before).reverse(),
      }
    }
  }
  const est = estimate(kept, finalSize)
  if (!kept.length && unfit.length) est.status = 'inconsistent'
  const out = {
    window_id: windowId,
    ...est,
    step_pp: stepFor(kept.length ? kept[0].h : same[same.length - 1]),
    lag_allowed: lag,
    n_runs: kept.length,
    run_ids: ids(kept).reverse(),
    spare_run_ids: spare,
    dropped_run_ids: same.map(h => h.a.run_id).filter(id => dropped.includes(id) || forced.includes(id)),
    unfit_run_ids: same.map(h => h.a.run_id).filter(id => unfit.includes(id)),
    rate_changed: change != null && change.clear,
    possible_change: change != null && !change.clear,
    change,
    // Set when the cells of the series together placed a change of rate on this window and
    // the runs from before it were left out here.
    cut_at: cut ? opts.notBefore : null,
    // Set when the cells of the series together show a clear change and this cell has no
    // run since it: the figure is from before the change.
    predates_change: null,
    // Set when the cells of the series together show a possible change and this cell has
    // no estimate from the runs since it: the figure is from the runs before that point.
    pending_change: null,
    // Set when this cell alone shows a possible change and the cells of the series together
    // favour no change at that point: the figure is from the runs before it.
    lone_change: null,
    runs_agree: dropped.length === 0 && forced.length === 0 && change == null,
  }
  hide(out, 'odd_high', same.map(h => h.a.run_id).filter(id => high.has(id)))
  hide(out, 'suite_size', finalSize)
  hide(out, 'steps', stepOf)
  return hide(out, 'q', est.q)
}

const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])

function valueOf(est, size, w, plan) {
  if (!w || w.unit !== 'percent' || !est) return null
  const per = PERIODS_PER_MONTH[w.kind] ?? null
  const price = plan && plan.price_usd_month > 0 ? plan.price_usd_month : null
  const times = (v, f) => (v == null ? null : fin(v * f))
  const scale = (r, f) => (r && f != null ? { lo: times(r.lo, f), median: times(r.median, f), hi: times(r.hi, f) } : null)
  let suites = null
  if (est.pp_per_suite) suites = scale(invBand(est.pp_per_suite, 100), 1)
  else if (est.pp_per_suite_max > 0) suites = { lo: 100 / est.pp_per_suite_max, median: null, hi: null } // at least this many
  const perMonth = scale(suites, per)
  const usd = size && size.usd != null ? size.usd : null
  // Dollars of API list price per meter point. Null, never zero, when the model has no
  // price row or the rate has no estimate.
  let usdPerPp = null
  if (usd != null && est.pp_per_suite) usdPerPp = scale(invBand(est.pp_per_suite, usd), 1)
  else if (usd != null && est.pp_per_suite_max > 0) usdPerPp = { lo: usd / est.pp_per_suite_max, median: null, hi: null }
  return {
    window_id: w.id,
    window_kind: w.kind,
    periods_per_month: per,
    price_usd_month: price,
    suites_per_window: suites,
    suites_per_month: perMonth,
    suites_per_plan_usd: scale(perMonth, price ? 1 / price : null),
    usd_per_pp: usdPerPp,
    // API list price of the work a full month of windows holds, and that over the plan price.
    monthly_usd: scale(perMonth, usd),
    multiple: scale(perMonth, usd != null && price ? usd / price : null),
  }
}

/**
 * Pooled figures for every cell of one series.
 * @param {object[]} poolable  usable analyses of one series on one plan, oldest first
 * @param {object|null} plan
 * @param {{context?: object[]}} [opts]  `context`: older analyses of the same series, oldest
 *   first. They enter no figure. They only tell whether a run at the old end is odd.
 */
export function poolSeries(poolable, plan, opts = {}) {
  if (!poolable.length) return []
  const context = opts.context ?? []
  const latest = poolable[poolable.length - 1]
  const main = mainWindow(latest)
  const cells = []
  for (const a of [...poolable].reverse()) for (const c of a.cells) if (!cells.some(x => sameCell(x, c))) cells.push({ model: c.model, effort: c.effort ?? null })
  const holds = cell => a => a.cells.some(x => sameCell(x, cell))
  // A change of allowance moves every model of the plan. So when the cells together show
  // a change of rate on a window, no cell pools runs from before it on that window.
  const cutAt = {}
  const cutOdds = {}
  const cutClear = {}
  const beforeAt = {}
  // One cell alone often cannot say when the rate changed, because a run in which it did
  // little work fits both rates. Together the cells place the change. For each point in
  // time between two runs, each cell says how well "another rate from here on" explains
  // its runs, and the cells' odds multiply.
  //
  // A cell's vote has two parts. The first is its odds for a change at its own best point
  // over no change at all. That part is capped (JOINT_ODDS). While the cell's evidence
  // rests on one run on either side, the cap is below CHANGE_ODDS.clear: usage from
  // outside during one block of one run looks like a change in that cell, and it must not
  // count as a clear change for the other cells. The second part is uncapped: every other
  // point loses by as much as it explains the cell's runs worse than the best point does.
  // So a cell that is certain of a change still says where it was. The test behind the
  // votes allows any run to be odd, so an odd run moves a vote a little and rules no
  // point out.
  const times = [...new Set(poolable.map(a => a.started_at))].sort().slice(1)
  const floor = -Math.log(JOINT_ODDS.confirmed)
  const info = cells.map(cell => {
    const holders = poolable.filter(holds(cell))
    const last = holders[holders.length - 1]
    const lastCell = last.cells.find(x => sameCell(x, cell))
    const axis = lastCell.axis
    const sameAxis = holders.filter(a => a.cells.find(x => sameCell(x, cell)).axis === axis)
    const samples = sameAxis.flatMap(a => a.cells.find(x => sameCell(x, cell)).raw.samples)
    const ids = [...new Set(sameAxis.flatMap(a => Object.keys(a.cells.find(x => sameCell(x, cell)).raw.series)))]
    return { cell, last, lastCell, axis, sameAxis, size: suiteSize(samples, latest.suite), ids, ctx: context.filter(holds(cell)), windows: {} }
  })
  // The runs each cell found odd on each window. Outside usage during a run can reach
  // every cell of that run, so the other cells leave those runs out too, both when they
  // place a change and in their figures.
  const oddBy = {}
  for (const ci of info) {
    for (const id of ci.ids) {
      const p = poolCellWindow(ci.sameAxis, ci.cell, id, { context: ci.ctx })
      if (p) (oddBy[id] ??= []).push({ cell: ci.cell, ids: p.odd_high })
    }
  }
  const oddFor = (cell, id) => [...new Set((oddBy[id] ?? []).filter(x => x.cell !== cell).flatMap(x => x.ids))]
  // When the cells place a change, a cell also leaves out the runs that it found odd
  // itself. Most of those it found odd because older runs contradict them. One run at the
  // old end with nothing older is also taken as odd, and must not place a change alone.
  const oddAll = id => [...new Set((oddBy[id] ?? []).flatMap(x => x.ids))]
  // The summed votes per window and point, with the run `skip` left out (or none).
  const vote = (skip, only) => {
    const score = {} // window id -> one { sum, n } per point in time
    const loss = new Map() // cell -> window id -> per point, how much worse than the cell's best point
    for (const cell of cells) {
      const holders = poolable.filter(a => a.run_id !== skip && holds(cell)(a))
      if (!holders.length) continue
      const ctx = context.filter(a => a.run_id !== skip && holds(cell)(a))
      const ids = only ? [only] : [...new Set(holders.flatMap(a => Object.keys(a.cells.find(x => sameCell(x, cell)).raw.series)))]
      for (const id of ids) {
        const probes = poolCellWindow(holders, cell, id, { probeSplits: times, context: ctx, oddRuns: oddAll(id) })
        if (!probes) continue
        const acc = (score[id] ??= times.map(() => ({ sum: 0, n: 0 })))
        let top = -Infinity
        let logSame = -Infinity
        for (const r of probes.at) {
          if (r == null) continue
          if (r.logDiff > top) top = r.logDiff
          logSame = r.logSame
        }
        if (top === -Infinity) continue
        const cap = Math.log(probes.confirmed || probes.fall ? JOINT_ODDS.confirmed : JOINT_ODDS.single)
        const base = Math.max(floor, Math.min(cap, top - logSame))
        probes.at.forEach((r, i) => {
          if (r == null) return
          acc[i].sum += Math.max(floor, base - (top - r.logDiff))
          acc[i].n++
        })
        if (!loss.has(cell)) loss.set(cell, {})
        loss.get(cell)[id] = probes.at.map(r => (r == null ? 0 : top - r.logDiff))
      }
    }
    return { score, loss }
  }
  const { score, loss: lossOf } = vote(null, null)
  for (const [id, acc] of Object.entries(score)) {
    if (!acc.some(x => x.n)) continue
    // The point the readings support best. Between equals the later one: a cut that is
    // too late leaves out a run, and a cut that is too early pools a run at the old rate.
    const peak = Math.max(...acc.filter(x => x.n).map(x => x.sum))
    let best = -1
    acc.forEach((x, i) => {
      if (x.n && x.sum >= peak - TIE_LOG_ODDS) best = i
    })
    const top = acc[best]
    const reaches = (sum, odds) => sum >= Math.log(odds) * (1 - 1e-12)
    if (!reaches(top.sum, CHANGE_ODDS.possible)) continue
    cutAt[id] = times[best]
    cutOdds[id] = Math.exp(top.sum)
    // Points almost as good as the best one, just before it: the runs between them could
    // be on either side, so a figure from before the change leaves them out.
    let first = best
    while (first > 0 && acc[first - 1].n && top.sum - acc[first - 1].sum < Math.log(CHANGE_ODDS.possible)) first--
    beforeAt[id] = times[first]
    // Clear only with two runs or more on each side, and only when the change still shows
    // with any one run left out. The odds of the cells multiply, but usage from outside
    // during one run can reach every cell of that run.
    const holding = [...poolable, ...context].filter(a => a.cells.some(c => c.raw.series[id]))
    const after = holding.filter(a => a.started_at >= times[best]).length
    cutClear[id] =
      reaches(top.sum, CHANGE_ODDS.clear) &&
      after >= 2 &&
      holding.length - after >= 2 &&
      holding.every(a => {
        const acc2 = vote(a.run_id, id).score[id]
        return acc2 != null && acc2[best].n > 0 && reaches(acc2[best].sum, CHANGE_ODDS.possible)
      })
  }
  for (const id of [...new Set(info.flatMap(ci => ci.ids))]) {
    const at = cutAt[id]
    // The best summed votes of all cells at a point from time t on, or null where no cell
    // voted there. A cell can place a change at a run in which it did little work, one run
    // before the run that carries its evidence, so every later point counts too.
    const votesFrom = t => {
      let best = null
      for (let i = 0; i < times.length; i++) {
        const v = times[i] >= t ? score[id]?.[i] : null
        if (v && v.n > 0 && (best == null || v.sum > best)) best = v.sum
      }
      return best
    }
    // A clear change that a cell shows on its own, and not the series, needs three runs to
    // carry it (`firm`). Otherwise it counts as possible.
    const ownFirm = (q, seriesAt) => {
      if (q && q.change && q.change.clear && q.change.since !== seriesAt && !q.change.firm) {
        q.change.clear = false
        q.rate_changed = false
        q.possible_change = true
      }
    }
    const entries = []
    for (const ci of info) {
      if (!ci.ids.includes(id)) continue
      const base = { context: ci.ctx, oddRuns: oddFor(ci.cell, id) }
      const p = poolCellWindow(ci.sameAxis, ci.cell, id, base)
      // The change the cells placed together applies to this cell. There are two
      // exceptions. One is a change of its own that is later and that explains its runs
      // clearly better than the common point does: then the cell's rate changed again, or
      // alone. The other is a clear change of its own where the common change is only
      // possible: the other cells may not have moved, but this one did. (A sign of a
      // change in this cell alone, earlier than the common one and not clear, is dropped
      // with the runs it was about.)
      const loss = at ? (lossOf.get(ci.cell)?.[id]?.[times.indexOf(at)] ?? 0) : 0
      const ownLater = p && p.change && at && p.change.since > at && loss >= Math.log(CHANGE_ODDS.possible)
      ownFirm(p, null)
      const ownClear = p && p.change && p.change.clear && !cutClear[id]
      const apply = !!(p && at && !ownLater && !ownClear)
      const after = apply ? poolCellWindow(ci.sameAxis, ci.cell, id, { ...base, notBefore: at, cutOdds: cutOdds[id], cutClear: cutClear[id] }) : null
      entries.push({ ci, base, p, apply, after })
    }
    // After a clear change, every cell should show about the same change. Usage from
    // outside the benchmark only raises a figure, so a cell whose change lies wholly above
    // that of another cell may rest on such usage. Its change counts as possible.
    const ratioOf = e => (e.apply && e.after && e.after.change && e.after.change.since === at && e.after.change.clear ? e.after.change.ratio : null)
    for (const e of entries) {
      const r = ratioOf(e)
      e.outlier = !!(cutClear[id] && r && entries.some(o => o !== e && ratioOf(o) && ratioOf(o).hi < r.lo))
    }
    for (const e of entries) {
      let p = e.p
      if (e.apply) {
        if (cutClear[id] && !e.outlier) {
          // A clear change: only the runs since it count. A cell with no run since it
          // keeps its old figure, marked as such.
          if (e.after) p = e.after
          else {
            p.predates_change = at
            p.runs_agree = false
          }
        } else {
          const after = e.outlier ? poolCellWindow(e.ci.sameAxis, e.ci.cell, id, { ...e.base, notBefore: at, cutOdds: cutOdds[id], cutClear: false }) : e.after
          if (after && after.status === 'estimate' && after.rel_half_width <= SINCE_CHANGE_WIDTH) {
            // A possible change, and the runs since it give a figure: that figure holds
            // whether the change is real or not.
            p = after
          } else {
            // A possible change, and no figure from the runs since it. The figure from the
            // runs before that point is shown and marked. Runs from both sides are never
            // pooled together. With only a bound from before, the bound from the runs
            // since is shown: a bound from before a change may no longer hold.
            const before = poolCellWindow(e.ci.sameAxis, e.ci.cell, id, { ...e.base, before: beforeAt[id] })
            if (before && before.status === 'estimate') {
              p = before
              p.pending_change = at
              p.runs_agree = false
            } else if (after) p = after
            else {
              p.pending_change = at
              p.runs_agree = false
            }
          }
        }
      } else if (p && !at) {
        // A possible rise that this cell alone shows. Where the votes of all cells multiply
        // to less than 1 at that point and at every later one, the series favours no change
        // there: a change of allowance would show in the other cells too. Usage from outside
        // the benchmark during a run is then the likely cause, so the figure from the runs
        // before that point is shown, marked. That can be a bound: a bound from before holds
        // when outside usage raised the runs since. Where the figure from before shows such
        // a rise of its own, the same rule applies to it. A fall cannot come from outside
        // usage, so it stands. So does a rise that three runs carry with any two of them left
        // out (`firm`): a vendor can change the rate of one model, and outside usage in three
        // runs on the work of that model is unlikely.
        const favoursNone = q => q && q.change && !q.change.clear && !q.change.firm && (votesFrom(q.change.since) ?? 0) < 0
        let since = null
        for (let q = p, n = 0; favoursNone(q) && n < 8; n++) {
          const before = poolCellWindow(e.ci.sameAxis, e.ci.cell, id, { context: e.ci.ctx, oddRuns: oddAll(id), before: q.change.since })
          if (!before || (before.status !== 'estimate' && before.status !== 'upper_only')) break
          // A rise: the median ratio is above 1, or, with no ratio, the figure since the
          // point lies wholly above the bound from before.
          const rise = q.change.ratio ? q.change.ratio.median > 1 : q.status === 'estimate' && before.slope_hard?.hi != null && before.slope_hard.hi < q.slope.lo
          if (!rise) break
          since = q.change.since
          p = q = before
        }
        if (since) {
          p.lone_change = since
          p.runs_agree = false
        }
      }
      if (!p) continue
      ownFirm(p, cutClear[id] ? at : null)
      const meta = [...e.ci.sameAxis].reverse().map(a => a.windows[id]).find(Boolean)
      const winSize = p.suite_size ?? e.ci.size
      e.ci.windows[id] = hide(hide(hide({ kind: meta.kind, scope: meta.scope, unit: meta.unit, ...p, latest: e.ci.lastCell.windows[id] ?? null, value: valueOf(p, winSize, meta, plan) }, 'q', p.q), 'suite_size', winSize), 'steps', p.steps)
    }
  }
  const out = []
  for (const ci of info) {
    const { cell, axis, sameAxis, last } = ci
    // Windows in the order the cell's runs name them.
    const windows = {}
    for (const id of ci.ids) if (ci.windows[id]) windows[id] = ci.windows[id]
    const mainWinId = cellMainWindow(main, windows)
    // Use the suite size of the agreeing runs on the main window (excluding pre-change,
    // odd, and unfit runs), falling back to all same-axis runs when no run was kept.
    const size = (mainWinId && windows[mainWinId]?.suite_size) || ci.size
    const row = {
      model: cell.model,
      effort: cell.effort,
      axis,
      in_latest_run: latest.cells.some(x => sameCell(x, cell)),
      n_runs: sameAxis.length,
      last_run_id: last.run_id,
      last_run_at: last.started_at,
      suite: {
        complete: size.complete,
        n_suites: size.n_suites,
        work_units: size.work_units,
        work_units_se: size.work_units_se,
        usd: size.usd,
        usd_as_reported: size.usd_as_reported,
        tokens: size.tokens,
        tasks: size.tasks.map(({ var_work_units, ...t }) => t),
      },
      main_window_id: mainWinId,
      weight_sensitivity: null,
      weight_sensitivity_unfit: false,
      windows,
    }
    // How far the main figure moves under the other token weightings. When an alternate
    // weighting makes the readings unfit (inconsistent), mark weight_sensitivity_unfit
    // explicitly instead of collapsing Infinity to null.
    const m = row.main_window_id ? windows[row.main_window_id] : null
    if (m && axis === 'work_units' && m.pp_per_suite) {
      let worst = null
      let unfit = false
      for (const weights of Object.values(ALT_WEIGHTS)) {
        // The same runs and the same display steps, so that only the weighting differs. The
        // spare runs give the size of a suite in both figures.
        const alt = poolCellWindow(sameAxis, cell, m.window_id, { weights, runIds: m.run_ids, spareIds: m.spare_run_ids, steps: m.steps })
        if (alt && alt.pp_per_suite) {
          const delta = Math.abs(alt.pp_per_suite.median / m.pp_per_suite.median - 1)
          worst = worst == null ? delta : Math.max(worst, delta)
        } else {
          unfit = true
        }
      }
      row.weight_sensitivity = fin(worst)
      row.weight_sensitivity_unfit = unfit
    }
    out.push(row)
  }
  return out
}

/**
 * Ratio of two pooled figures for the same cell: how many times more of the base plan's
 * window one suite uses than of the plan's window. A plan that gives m times the usage of
 * the base gives a ratio of m.
 */
function tierRatio(mine, base) {
  if (!mine || !base) return null
  if (mine.status !== 'estimate' || base.status !== 'estimate') return null
  // On the work-unit axis the two rates are compared directly, so that a difference in
  // suite size between the two accounts (the same work, measured twice) adds no noise.
  const useSlope = mine.axis === 'work_units' && base.axis === 'work_units'
  if (!useSlope && (!mine.pp_per_suite || !base.pp_per_suite)) return null
  const scaled = (e, f) => Float64Array.from(e.q, v => v * f)
  const qa = useSlope ? base.q : scaled(base, base.pp_per_suite.median / base.slope.median)
  const qb = useSlope ? mine.q : scaled(mine, mine.pp_per_suite.median / mine.slope.median)
  return ratioRange(qa, qb)
}

// Range of a / b for two independent quantities, each given as equally likely points.
function ratioRange(qa, qb) {
  const all = new Float64Array(qa.length * qb.length)
  let n = 0
  for (const a of qa) for (const b of qb) all[n++] = a / b
  all.sort()
  const at = t => all[Math.min(all.length - 1, Math.max(0, Math.round(t * all.length - 0.5)))]
  return { lo: at(0.025), median: at(0.5), hi: at(0.975), lo99: at(0.005), hi99: at(0.995) }
}

/**
 * Equally likely points of the meter points that one set of tasks uses, for one pooled
 * cell on one window. Null when the cell cannot say (no estimate, a task it never ran, or
 * work counted in whole suites of other tasks).
 */
function taskSetPoints(est, row, tasks) {
  if (!est || est.status !== 'estimate' || !est.q) return null
  if (est.axis === 'suites') {
    const own = row.suite.tasks.map(t => t.task)
    return own.length === tasks.length && tasks.every(t => own.includes(t)) ? est.q : null
  }
  let work = 0
  for (const t of tasks) {
    const st = row.suite.tasks.find(x => x.task === t)
    if (!st || st.mean_work_units == null) return null
    work += st.mean_work_units
  }
  if (!(work > 0)) return null
  // A part of the suite is known less well than the whole. Its relative error is taken
  // from that of the whole suite, scaled as for a sum of independent parts.
  const whole = row.suite.work_units
  const rel = row.suite.work_units_se && whole > 0 ? (row.suite.work_units_se / whole) * Math.sqrt(whole / work) : 0
  if (!(rel > 0)) return Float64Array.from(est.q, v => v * work)
  // Pair each rate point with a size point in a fixed scrambled order.
  const size = meanQuantiles(work, work * rel)
  return Float64Array.from(est.q, (v, i) => v * size[(i * 73 + 31) % size.length])
}

/**
 * Build the site summary from every result.
 * @param {object[]} results  validated result objects
 * @param {object} pricing
 * @param {object} plans
 * @param {{poolSize?: number}} [opts]
 */
export function summarize(results, pricing, plans, opts = {}) {
  const poolSize = opts.poolSize ?? 8
  const planById = new Map(plans.plans.map(p => [p.id, p]))
  // Two runs with one start time are ordered by run id, so the summary never depends on file order.
  const analyses = results.map(r => analyzeResult(r, pricing)).sort((a, b) => (a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : 0))

  const seriesMap = new Map()
  for (const a of analyses) {
    const key = [a.submitter, a.account.id, a.harness.adapter, a.harness.surface].join('/')
    if (!seriesMap.has(key)) seriesMap.set(key, { key, submitter: a.submitter, account_id: a.account.id, vendor: a.account.vendor, adapter: a.harness.adapter, surface: a.harness.surface, runs: [] })
    seriesMap.get(key).runs.push(a)
  }

  const series = []
  for (const s of seriesMap.values()) {
    const good = s.runs.filter(usable)
    const latest = good[good.length - 1] || null
    const planId = (latest || s.runs[s.runs.length - 1]).account.plan
    const plan = planById.get(planId) || null
    // Pool only runs on the same plan, the same protocol and the same suite as the latest.
    const eligible = latest ? good.filter(a => a.account.plan === planId && a.protocol_version === latest.protocol_version && sameList(a.suite, latest.suite)) : []
    const poolable = eligible.slice(-poolSize)
    // Older runs only tell whether a run at the old end of the pool is odd.
    const context = eligible.slice(0, Math.max(0, eligible.length - poolSize)).slice(-CONTEXT_RUNS)
    const cells = poolSeries(poolable, plan, { context })
    const main = latest ? mainWindow(latest) : null
    // The plan's value depends on the model it is spent on, so it is a range over cells.
    const multiples = cells.map(c => (c.main_window_id ? c.windows[c.main_window_id].value?.multiple?.median : null)).filter(v => v != null)
    series.push({
      ...s,
      plan_id: planId,
      plan_known: !!plan,
      price_usd_month: plan ? plan.price_usd_month : null,
      latest_run_id: latest ? latest.run_id : null,
      pool_run_ids: poolable.map(a => a.run_id),
      main_window: main ? { id: main.id, kind: main.kind, scope: main.scope, unit: main.unit, step_pp: main.step_pp, periods_per_month: PERIODS_PER_MONTH[main.kind] ?? null } : null,
      cells,
      multiple_range: multiples.length ? { min: Math.min(...multiples), max: Math.max(...multiples), n_cells: multiples.length } : null,
    })
  }

  // Tier checks: a plan's claim against a base plan, for one model at one effort on one
  // window kind. Two plans are compared only on work both of them ran.
  const tierChecks = []
  for (const plan of plans.plans) {
    for (const claim of plan.claims || []) {
      if (claim.relative_to === plan.id) continue
      const mine = series.filter(s => s.plan_id === plan.id && s.latest_run_id)
      const base = series.filter(s => s.plan_id === claim.relative_to && s.latest_run_id)
      // Compare like with like: same submitter, same harness and surface. Each pair of
      // accounts gets its own rows, which name both accounts.
      const pairs = mine.flatMap(a => base.filter(x => x.submitter === a.submitter && x.adapter === a.adapter && x.surface === a.surface).map(b => [a, b]))
      for (const [a, b] of pairs) {
        const la = a.runs.find(r => r.run_id === a.latest_run_id)
        const lb = b.runs.find(r => r.run_id === b.latest_run_id)
        const kinds = claim.window_kind === 'unspecified' ? [...new Set(Object.values(la.windows).filter(w => !w.scope).map(w => w.kind))] : [claim.window_kind]
        const head = {
          vendor: plan.vendor,
          plan_id: plan.id,
          base_plan_id: claim.relative_to,
          claimed_multiple: claim.multiple,
          claim_quote: claim.quote,
          claim_source_url: claim.source_url,
          submitter: a.submitter,
          account_id: a.account_id,
          base_account_id: b.account_id,
          adapter: a.adapter,
          surface: a.surface,
          days_apart: Math.abs(Date.parse(la.started_at) - Date.parse(lb.started_at)) / 86_400_000,
        }
        // A claim that names no window is checked on the windows of the whole plan. Runs
        // that show only windows of one group of models have none.
        if (!kinds.length) {
          tierChecks.push({ ...head, window_kind: 'unspecified', model: null, effort: null, ratio: null, n_runs: null, runs_agree: null, verdict: 'no_unscoped_window' })
          continue
        }
        for (const kind of kinds) {
          const wa = windowOfKind(la, kind)
          const wb = windowOfKind(lb, kind)
          // Both sides of such a claim need a window for the whole plan. windowOfKind gives
          // a scoped window only where the kind has no other.
          if (claim.window_kind === 'unspecified' && wb && wb.scope) {
            tierChecks.push({ ...head, window_kind: kind, model: null, effort: null, ratio: null, n_runs: null, runs_agree: null, verdict: 'no_unscoped_window' })
            continue
          }
          if (!wa || !wb) {
            tierChecks.push({ ...head, window_kind: kind, model: null, effort: null, ratio: null, n_runs: null, runs_agree: null, verdict: wa ? 'base_has_no_such_window' : 'plan_has_no_such_window' })
            continue
          }
          const common = a.cells.filter(c => b.cells.some(x => sameCell(x, c)))
          if (!common.length) {
            tierChecks.push({ ...head, window_kind: kind, model: null, effort: null, ratio: null, n_runs: null, runs_agree: null, verdict: 'no_common_cell' })
            continue
          }
          for (const ca of common) {
            const cb = b.cells.find(x => sameCell(x, ca))
            const ea = ca.windows[wa.id] ?? null
            const eb = cb.windows[wb.id] ?? null
            const row = { ...head, window_kind: kind, model: ca.model, effort: ca.effort, ratio: null, n_runs: [ea ? ea.n_runs : 0, eb ? eb.n_runs : 0], runs_agree: (!ea || ea.runs_agree) && (!eb || eb.runs_agree), verdict: 'not_yet_bounded' }
            if ((ea && ea.status === 'inconsistent') || (eb && eb.status === 'inconsistent')) row.verdict = 'inconsistent_run'
            const r = tierRatio(ea, eb)
            if (r) {
              row.ratio = { lo: r.lo, median: r.median, hi: r.hi }
              // A verdict against the claim needs the 99 percent range to exclude it: the
              // table holds many rows, and each one is a separate chance of a false alarm.
              if (r.hi99 < claim.multiple) row.verdict = 'below_claim'
              else if (r.lo99 > claim.multiple) row.verdict = 'above_claim'
              else if (r.lo <= claim.multiple && claim.multiple <= r.hi && r.hi / r.lo <= 1.5) row.verdict = 'consistent_with_claim'
              else row.verdict = 'not_yet_resolved'
            }
            tierChecks.push(row)
          }
        }
      }
    }
  }

  // Surface checks: the same account on the same plan through another surface than the
  // command line (a desktop app, for one). The comparison is on the tasks the other surface
  // ran: how many times more of a window they use there than through the command line.
  // More tokens for the same task and a higher charge per token both show up in it.
  const surfaceChecks = []
  for (const a of series) {
    if (a.surface === 'cli' || !a.latest_run_id) continue
    for (const b of series) {
      if (b.surface !== 'cli' || !b.latest_run_id || b.submitter !== a.submitter || b.account_id !== a.account_id || b.plan_id !== a.plan_id) continue
      const la = a.runs.find(r => r.run_id === a.latest_run_id)
      const lb = b.runs.find(r => r.run_id === b.latest_run_id)
      const head = {
        vendor: a.vendor,
        plan_id: a.plan_id,
        submitter: a.submitter,
        account_id: a.account_id,
        surface: a.surface,
        adapter: a.adapter,
        base_surface: b.surface,
        base_adapter: b.adapter,
        days_apart: Math.abs(Date.parse(la.started_at) - Date.parse(lb.started_at)) / 86_400_000,
      }
      const common = a.cells.filter(c => b.cells.some(x => sameCell(x, c)))
      if (!common.length) {
        surfaceChecks.push({ ...head, model: null, effort: null, tasks: null, window_id: null, window_kind: null, scope: null, ratio: null, n_runs: null, runs_agree: null, verdict: 'no_common_cell' })
        continue
      }
      for (const ca of common) {
        const cb = b.cells.find(x => sameCell(x, ca))
        const tasks = ca.suite.tasks.map(t => t.task)
        for (const [id, ea] of Object.entries(ca.windows)) {
          const eb = cb.windows[id] ?? null
          if (!eb || ea.unit !== 'percent' || eb.unit !== 'percent') continue
          const row = { ...head, model: ca.model, effort: ca.effort, tasks, window_id: id, window_kind: ea.kind, scope: ea.scope, ratio: null, n_runs: [ea.n_runs, eb.n_runs], runs_agree: ea.runs_agree && eb.runs_agree, verdict: 'not_yet_bounded' }
          if (ea.status === 'inconsistent' || eb.status === 'inconsistent') row.verdict = 'inconsistent_run'
          const qa = taskSetPoints(ea, ca, tasks)
          const qb = taskSetPoints(eb, cb, tasks)
          if (qa && qb) {
            const r = ratioRange(qa, qb)
            row.ratio = { lo: r.lo, median: r.median, hi: r.hi }
            // As for the tier checks: a verdict of "more" or "less" needs the 99 percent range.
            if (r.lo99 > 1) row.verdict = 'uses_more'
            else if (r.hi99 < 1) row.verdict = 'uses_less'
            else if (r.lo <= 1 && 1 <= r.hi && r.hi / r.lo <= 1.5) row.verdict = 'about_the_same'
            else row.verdict = 'not_yet_resolved'
          } else if (ea.status === 'estimate' && eb.status === 'estimate') row.verdict = 'tasks_not_comparable'
          surfaceChecks.push(row)
        }
      }
    }
  }

  return { series, tier_checks: tierChecks, surface_checks: surfaceChecks, n_results: results.length }
}
