// Analysis: from raw result files to the numbers on the site.
//
// Nothing in this file branches on a vendor name. Vendor-specific facts enter only through
// data/pricing.json and data/plans.json, and each of those rows carries its source.

import { costOfUsage, addUsageByModel, totalTokens } from './cost.mjs'
import { slopeInterval, intersectIntervals, costPerPoint, segmentByWindow, ratioInterval, edgeSpan } from './stats.mjs'

// How many windows of each kind fit in an average month. A short "session" window is not
// converted: where a plan also has a longer window, the longer one caps what can be used.
export const PERIODS_PER_MONTH = { weekly: 365.25 / 7 / 12, daily: 365.25 / 12, monthly: 1 }

const KIND_RANK = { monthly: 4, weekly: 3, daily: 2, session: 1, other: 0 }

const fin = x => (typeof x === 'number' && Number.isFinite(x) ? x : null)
const cellKey = c => `${c.model}|${c.effort ?? ''}`

function unitCosts(unit, pricing, vendor, date) {
  // An empty report is not a report of zero tokens. Pricing it at $0 would make meter
  // movement look free, so it counts as unknown.
  if (!unit.usage_by_model || Object.keys(unit.usage_by_model).length === 0) return { usd: null, usdAsReported: null, tokens: null, complete: false, flags: ['no_token_report'] }
  const a = costOfUsage(unit.usage_by_model, pricing, vendor, date, { cacheWrites: 'api_default' })
  const b = costOfUsage(unit.usage_by_model, pricing, vendor, date, { cacheWrites: 'as_reported' })
  let tokens = 0
  for (const u of Object.values(unit.usage_by_model)) tokens += totalTokens(u)
  const flags = [...a.flags]
  if (a.unpriced.length) flags.push('unpriced_model')
  return { usd: a.usd, usdAsReported: b.usd, tokens, complete: a.complete, flags, unpriced: a.unpriced }
}

function intervalToJson(it) {
  const c = costPerPoint(it)
  return {
    consistent: it.consistent,
    bounded: c.bounded,
    moved_without_cost: it.movedWithoutCost,
    n_readings: it.nPoints,
    pp_per_usd: { lo: fin(it.sLo), hi: fin(it.sHi) },
    usd_per_pp: { lo: fin(c.cLo), mid: fin(c.cMid), hi: fin(c.cHi) },
    rel_half_width: fin(c.relHalfWidth),
  }
}

function estimate(points, step) {
  const segments = segmentByWindow(points)
  const intervals = segments.map(seg => slopeInterval(seg, step))
  const combined = intersectIntervals(intervals)
  let deltaPp = 0
  let costSpanned = 0
  let edge = null
  for (const seg of segments) {
    if (seg.length < 2) continue
    deltaPp += seg[seg.length - 1].d - seg[0].d
    costSpanned += seg[seg.length - 1].x - seg[0].x
    const e = edgeSpan(seg)
    if (e) {
      if (!edge) edge = { steps_pp: 0, cost_usd: 0, cost_lo_usd: 0, cost_hi_usd: 0, variance_usd2: 0, segments: 0 }
      edge.steps_pp += e.steps
      edge.cost_usd += e.cost
      edge.cost_lo_usd += e.costLo
      edge.cost_hi_usd += e.costHi
      edge.variance_usd2 += e.variance
      edge.segments += 1
    }
  }
  if (edge) edge.usd_per_pp = edge.steps_pp > 0 ? edge.cost_usd / edge.steps_pp : null
  return { combined, segments: segments.length, deltaPp, costSpanned, edge }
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

  // Pass 1: walk the timeline, accumulating own cost and collecting readings per window.
  let x = 0
  let xAsReported = 0
  let tokens = 0
  let costComplete = true
  const windows = new Map()
  const units = []
  const timeline = [] // { type, x, unitIndex?, meter? }
  const totalUsage = {}

  for (const e of result.events) {
    if (e.type === 'unit') {
      const c = unitCosts(e, pricing, vendor, date)
      for (const f of c.flags) flags.add(f)
      if (c.usd == null) {
        costComplete = false
      } else {
        x += c.usd
        xAsReported += c.usdAsReported
        tokens += c.tokens
        if (!c.complete) costComplete = false
        addUsageByModel(totalUsage, e.usage_by_model)
      }
      if (e.overage) flags.add('overage_in_use')
      if (e.billing && e.billing !== 'subscription' && e.billing !== 'unknown') flags.add('not_subscription_billing')
      units.push({ event: e, usd: c.usd, usdAsReported: c.usdAsReported, tokens: c.tokens, xAfter: x, meterBefore: null, meterAfter: null })
      timeline.push({ type: 'unit', unitIndex: units.length - 1 })
    } else if (e.type === 'meter') {
      for (const w of e.windows) {
        if (!windows.has(w.id)) windows.set(w.id, { id: w.id, kind: w.kind, scope: w.scope ?? null, primary: w.primary ?? null, step: w.step_pp, unit: w.unit ?? 'percent', points: [], displays: new Map() })
        const rec = windows.get(w.id)
        rec.step = Math.max(rec.step, w.step_pp)
        rec.displays.set(`${e.source}|${w.step_pp}`, w.step_pp)
        rec.points.push({ x, xAsReported, d: w.used_pp, resetsAt: w.resets_at ?? null, seq: e.seq })
      }
      timeline.push({ type: 'meter', event: e, x })
    }
  }

  // Link each unit to the readings just before and just after it.
  let lastMeter = null
  let pending = []
  for (const t of timeline) {
    if (t.type === 'meter') {
      for (const u of pending) u.meterAfter = t.event
      pending = []
      lastMeter = t.event
    } else {
      units[t.unitIndex].meterBefore = lastMeter
      pending.push(units[t.unitIndex])
    }
  }

  // Readings of one window from different sources or steps can round in different ways, so
  // they do not share one display offset. Each reading still lies within one step of the
  // truth by its own rule, and the two largest steps together cover any pair of rules.
  for (const w of windows.values()) {
    if (w.displays.size > 1) {
      const steps = [...w.displays.values()].sort((a, b) => b - a)
      w.step = steps[0] + steps[1]
      flags.add(`mixed_displays:${w.id}`)
    }
  }

  // Pass 2: per-window estimates over the whole run.
  const windowsOut = {}
  for (const w of windows.values()) {
    const est = estimate(w.points, w.step)
    const estAsReported = estimate(w.points.map(p => ({ ...p, x: p.xAsReported })), w.step)
    if (!est.combined.consistent && w.points.length >= 2) flags.add(`inconsistent:${w.id}`)
    if (est.segments > 1) flags.add(`window_reset_midrun:${w.id}`)
    const j = intervalToJson(est.combined)
    const first = w.points[0]
    const last = w.points[w.points.length - 1]
    windowsOut[w.id] = {
      id: w.id,
      kind: w.kind,
      scope: w.scope,
      primary: w.primary,
      unit: w.unit,
      step_pp: w.step,
      start_pp: first ? first.d : null,
      end_pp: last ? last.d : null,
      delta_pp: est.deltaPp,
      cost_spanned_usd: est.costSpanned,
      segments: est.segments,
      // Own cost and meter movement between the first and the last observed step of the
      // display. Null until the display has stepped twice. Pooling uses only this.
      edge: est.edge,
      ...j,
      usd_per_pp_as_reported: intervalToJson(estAsReported.combined).usd_per_pp,
      // Value of a full window at API list price: 100 points times dollars per point.
      window_value_usd: { lo: fin(j.usd_per_pp.lo * 100), mid: j.usd_per_pp.mid == null ? null : j.usd_per_pp.mid * 100, hi: j.usd_per_pp.hi == null ? null : j.usd_per_pp.hi * 100 },
    }
  }
  if (!costComplete) flags.add('cost_incomplete')

  // Pass 3: per-cell figures.
  const cellMap = new Map()
  let block = null // contiguous run of units of one cell, with the readings around them
  const closeBlock = () => {
    if (block) cellMap.get(block.key).blocks.push(block)
    block = null
  }
  let prevMeterForBlock = null
  let xBlock = 0
  for (const t of timeline) {
    if (t.type === 'meter') {
      prevMeterForBlock = t
      if (block) block.readings.push({ meter: t.event, x: xBlock })
      continue
    }
    const u = units[t.unitIndex]
    const e = u.event
    if (e.role === 'meter_probe') {
      if (block && u.usd != null) xBlock += u.usd // a probe inside a block is own usage too
      continue
    }
    const key = cellKey(e.cell)
    if (!cellMap.has(key)) cellMap.set(key, { cell: e.cell, units: [], blocks: [], usage: {} })
    if (!block || block.key !== key) {
      closeBlock()
      xBlock = 0
      block = { key, readings: prevMeterForBlock ? [{ meter: prevMeterForBlock.event, x: 0 }] : [] }
    }
    if (u.usd != null) xBlock += u.usd
    const rec = cellMap.get(key)
    rec.units.push(u)
    if (e.usage_by_model) addUsageByModel(rec.usage, e.usage_by_model)
  }
  closeBlock()

  const cellsOut = []
  for (const rec of cellMap.values()) {
    const byTask = new Map()
    for (const u of rec.units) {
      const t = u.event.task
      if (!byTask.has(t)) byTask.set(t, [])
      byTask.get(t).push(u)
    }
    let suiteCost = 0
    let suiteCostKnown = true
    let suiteTokens = 0
    const tasks = []
    for (const [task, us] of byTask) {
      const priced = us.filter(u => u.usd != null)
      const meanUsd = priced.length ? priced.reduce((s, u) => s + u.usd, 0) / priced.length : null
      const meanTokens = priced.length ? priced.reduce((s, u) => s + u.tokens, 0) / priced.length : null
      if (meanUsd == null) suiteCostKnown = false
      else {
        suiteCost += meanUsd
        suiteTokens += meanTokens
      }
      // Mean observed meter movement per unit, per window. Coarse on one run, and it
      // averages toward the truth over many runs because the display offset is random.
      const observed = {}
      for (const u of us) {
        if (!u.meterBefore || !u.meterAfter) continue
        for (const wa of u.meterAfter.windows) {
          const wb = u.meterBefore.windows.find(w => w.id === wa.id)
          if (!wb) continue
          // Skip a pair that spans a window reset, by the same rule that splits segments
          // (reset time changed, or the display went down).
          const pair = [{ x: 0, d: wb.used_pp, resetsAt: wb.resets_at ?? null }, { x: 0, d: wa.used_pp, resetsAt: wa.resets_at ?? null }]
          if (segmentByWindow(pair).length > 1) continue
          if (!observed[wa.id]) observed[wa.id] = { sum: 0, n: 0 }
          observed[wa.id].sum += wa.used_pp - wb.used_pp
          observed[wa.id].n += 1
        }
      }
      tasks.push({
        task,
        n: us.length,
        ok: us.filter(u => u.event.ok).length,
        task_ok: us.filter(u => u.event.task_ok === true).length,
        task_checked: us.filter(u => u.event.task_ok != null).length,
        mean_usd: meanUsd,
        mean_tokens: meanTokens,
        mean_duration_ms: us.reduce((s, u) => s + u.event.duration_ms, 0) / us.length,
        observed_pp_per_unit: Object.fromEntries(Object.entries(observed).map(([id, o]) => [id, { mean: o.sum / o.n, n: o.n }])),
      })
    }
    const perWindow = {}
    for (const w of windows.values()) {
      const intervals = []
      for (const b of rec.blocks) {
        const pts = b.readings
          .map(r => {
            const mw = r.meter.windows.find(m => m.id === w.id)
            return mw ? { x: r.x, d: mw.used_pp, resetsAt: mw.resets_at ?? null } : null
          })
          .filter(Boolean)
        for (const seg of segmentByWindow(pts)) intervals.push(slopeInterval(seg, w.step))
      }
      const cellInterval = intersectIntervals(intervals)
      const acct = windowsOut[w.id]
      const direct = cellInterval.consistent && cellInterval.sLo > 0 && cellInterval.sHi < Infinity && suiteCostKnown
        ? { lo: suiteCost * cellInterval.sLo, hi: suiteCost * cellInterval.sHi, mid: (suiteCost * (cellInterval.sLo + cellInterval.sHi)) / 2 }
        : null
      // Derived figure: this cell's dollar cost times the account-wide points-per-dollar.
      // It assumes the meter charges this model in proportion to its API price.
      const derived = suiteCostKnown && acct.consistent && acct.pp_per_usd.hi != null
        ? {
            lo: suiteCost * acct.pp_per_usd.lo,
            hi: suiteCost * acct.pp_per_usd.hi,
            mid: acct.bounded ? (suiteCost * (acct.pp_per_usd.lo + acct.pp_per_usd.hi)) / 2 : null,
          }
        : null
      perWindow[w.id] = { cell_interval: intervalToJson(cellInterval), pp_per_suite_direct: direct, pp_per_suite_derived: derived }
    }
    cellsOut.push({
      model: rec.cell.model,
      effort: rec.cell.effort,
      n_units: rec.units.length,
      suites_complete: tasks.length ? Math.min(...tasks.map(t => t.n)) : 0,
      suite_usd: suiteCostKnown ? suiteCost : null,
      suite_tokens: suiteCostKnown ? suiteTokens : null,
      usage: rec.usage,
      tasks,
      windows: perWindow,
    })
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
    flags: [...flags].sort(),
    cost: { usd: x, usd_as_reported: xAsReported, tokens, complete: costComplete },
    usage_by_model: totalUsage,
    n_units: units.length,
    n_readings: result.events.filter(e => e.type === 'meter').length,
    windows: windowsOut,
    cells: cellsOut,
  }
}

/** The main window of a given kind: the unscoped one, or the one a reading marked primary. */
export function primaryWindow(analysis, kind) {
  const ws = Object.values(analysis.windows).filter(w => w.kind === kind)
  if (!ws.length) return null
  return ws.find(w => w.primary === true) || ws.find(w => !w.scope) || ws[0]
}

/** The longest window kind present in an analysis (the one that caps total use). */
export function bindingKind(analysis) {
  let best = null
  for (const w of Object.values(analysis.windows)) {
    if (w.scope) continue
    if (!best || KIND_RANK[w.kind] > KIND_RANK[best]) best = w.kind
  }
  return best
}

function usable(a) {
  return (a.status === 'ok' || a.status === 'partial') && a.n_readings >= 2 && a.n_units >= 1
}

/**
 * Pool the trailing runs of one series for one window id.
 *
 * The point estimate is the total own cost between display steps over the total movement
 * between those steps (see edgeSpan in stats.mjs). A run in which the display stepped
 * fewer than two times adds nothing to it. Every usable run still adds its hard floor.
 *
 * This assumes the allowance did not change across the pooled runs. `runs_agree` is false
 * when the hard bounds of two runs do not overlap, which means the allowance changed or
 * one run saw usage from outside the benchmark. The site prints that next to the figure.
 */
export function poolRuns(analyses, windowId) {
  let cost = 0
  let steps = 0
  let variance = 0
  let floor = 0
  let ceiling = Infinity
  const runIds = []
  const stepRunIds = []
  for (const a of analyses) {
    const w = a.windows[windowId]
    if (!w || !w.consistent || !a.cost.complete) continue
    runIds.push(a.run_id)
    if (w.usd_per_pp.lo != null) floor = Math.max(floor, w.usd_per_pp.lo)
    if (w.usd_per_pp.hi != null) ceiling = Math.min(ceiling, w.usd_per_pp.hi)
    if (w.edge && w.edge.steps_pp > 0) {
      cost += w.edge.cost_usd
      steps += w.edge.steps_pp
      variance += w.edge.variance_usd2
      stepRunIds.push(a.run_id)
    }
  }
  if (!runIds.length) return null
  const usdPerPp = steps > 0 && cost > 0 ? cost / steps : null
  return {
    n_runs: runIds.length,
    run_ids: runIds,
    n_runs_with_steps: stepRunIds.length,
    sum_cost_usd: cost,
    sum_steps_pp: steps,
    usd_per_pp: usdPerPp,
    rel_error_1sigma: usdPerPp != null ? Math.sqrt(variance) / cost : null,
    floor_usd_per_pp: floor > 0 ? floor : null,
    ceiling_usd_per_pp: Number.isFinite(ceiling) ? ceiling : null,
    runs_agree: floor <= ceiling,
  }
}

const mean = xs => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : null)

/**
 * Work-based figures per model and effort: how much of the plan one suite uses, and how many
 * suites fit in a window, a month and a plan dollar.
 *
 * points per suite = (API list cost of one suite) / (dollars per point of the account)
 *
 * This assumes the meter charges each model in proportion to its API list price. Where one
 * run bounds a cell by itself, `direct_pp_per_suite` carries that independent figure, and the
 * two can be compared.
 */
export function capacityByCell(latest, poolable, pooled, plan) {
  const kind = bindingKind(latest)
  const w = kind ? primaryWindow(latest, kind) : null
  if (!w) return []
  const per = PERIODS_PER_MONTH[kind] ?? null
  const price = plan && plan.price_usd_month > 0 ? plan.price_usd_month : null
  const p = pooled[w.id] && pooled[w.id].usd_per_pp != null ? pooled[w.id] : null
  const figures = (usdPerPp, suiteUsd) => {
    if (usdPerPp == null || !(usdPerPp > 0) || !Number.isFinite(usdPerPp) || !(suiteUsd > 0)) return null
    const perWindow = (100 * usdPerPp) / suiteUsd
    return {
      pp_per_suite: suiteUsd / usdPerPp,
      suites_per_window: perWindow,
      suites_per_month: per ? perWindow * per : null,
      suites_per_plan_usd: per && price ? (perWindow * per) / price : null,
    }
  }
  const out = []
  for (const c of latest.cells) {
    // Mean suite cost over the pooled runs that hold a whole suite for this cell.
    const costs = []
    const tokens = []
    for (const a of poolable) {
      const m = a.cells.find(x => x.model === c.model && (x.effort ?? null) === (c.effort ?? null))
      if (m && m.suite_usd != null && m.suites_complete >= 1) {
        costs.push(m.suite_usd)
        tokens.push(m.suite_tokens)
      }
    }
    const suiteUsd = mean(costs)
    const row = {
      model: c.model,
      effort: c.effort ?? null,
      window_id: w.id,
      window_kind: kind,
      periods_per_month: per,
      n_runs: costs.length,
      suite_usd: suiteUsd,
      suite_tokens: mean(tokens),
      latest: null,
      pooled: null,
      direct_pp_per_suite: c.windows[w.id]?.pp_per_suite_direct ?? null,
      assumes: 'meter_proportional_to_api_list_price',
    }
    if (suiteUsd != null) {
      // A low dollars-per-point bound is a high points-per-suite bound, and the reverse.
      const lo = figures(w.usd_per_pp.lo, suiteUsd)
      const mid = figures(w.usd_per_pp.mid, suiteUsd)
      const hi = figures(w.usd_per_pp.hi, suiteUsd)
      const pick = k => ({ lo: lo ? lo[k] : null, mid: mid ? mid[k] : null, hi: hi ? hi[k] : null })
      if (w.consistent) {
        row.latest = {
          pp_per_suite: { lo: hi ? hi.pp_per_suite : null, mid: mid ? mid.pp_per_suite : null, hi: lo ? lo.pp_per_suite : null },
          suites_per_window: pick('suites_per_window'),
          suites_per_month: pick('suites_per_month'),
          suites_per_plan_usd: pick('suites_per_plan_usd'),
        }
      }
      const f = p ? figures(p.usd_per_pp, suiteUsd) : null
      if (f) row.pooled = { ...f, rel_error_1sigma: p.rel_error_1sigma, n_runs: p.n_runs }
    }
    out.push(row)
  }
  return out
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
  const analyses = results.map(r => analyzeResult(r, pricing)).sort((a, b) => (a.started_at < b.started_at ? -1 : 1))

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
    // Pool only runs on the same plan as the latest one.
    const poolable = good.filter(a => a.account.plan === planId).slice(-poolSize)
    const pooled = {}
    if (latest) for (const id of Object.keys(latest.windows)) pooled[id] = poolRuns(poolable, id)

    let value = null
    if (latest && plan) {
      const kind = bindingKind(latest)
      const w = kind ? primaryWindow(latest, kind) : null
      const per = kind ? PERIODS_PER_MONTH[kind] : null
      if (w && per) {
        const p = pooled[w.id]
        const monthly = c => (c == null ? null : c * 100 * per)
        value = {
          window_id: w.id,
          window_kind: kind,
          periods_per_month: per,
          latest_monthly_usd: { lo: monthly(w.usd_per_pp.lo), mid: monthly(w.usd_per_pp.mid), hi: monthly(w.usd_per_pp.hi) },
          pooled_monthly_usd: p && p.usd_per_pp != null ? monthly(p.usd_per_pp) : null,
          pooled_rel_error_1sigma: p ? p.rel_error_1sigma : null,
          price_usd_month: plan.price_usd_month,
          latest_multiple: plan.price_usd_month > 0
            ? { lo: fin(monthly(w.usd_per_pp.lo) / plan.price_usd_month), mid: w.usd_per_pp.mid == null ? null : monthly(w.usd_per_pp.mid) / plan.price_usd_month, hi: w.usd_per_pp.hi == null ? null : monthly(w.usd_per_pp.hi) / plan.price_usd_month }
            : null,
          pooled_multiple: p && p.usd_per_pp != null && plan.price_usd_month > 0 ? monthly(p.usd_per_pp) / plan.price_usd_month : null,
        }
      }
    }
    const capacity = latest ? capacityByCell(latest, poolable, pooled, plan) : []
    series.push({ ...s, plan_id: planId, plan_known: !!plan, latest_run_id: latest ? latest.run_id : null, pooled, value, capacity, runs: s.runs })
  }

  // Tier checks: a plan's claim against a base plan, per window kind.
  const tierChecks = []
  for (const plan of plans.plans) {
    for (const claim of plan.claims || []) {
      if (claim.relative_to === plan.id) continue
      const mine = series.filter(s => s.plan_id === plan.id && s.latest_run_id)
      const base = series.filter(s => s.plan_id === claim.relative_to && s.latest_run_id)
      for (const a of mine) {
        // Compare like with like: same submitter, same harness and surface.
        const b = base.find(x => x.submitter === a.submitter && x.adapter === a.adapter && x.surface === a.surface)
        if (!b) continue
        const la = a.runs.find(r => r.run_id === a.latest_run_id)
        const lb = b.runs.find(r => r.run_id === b.latest_run_id)
        const kinds = claim.window_kind === 'unspecified' ? [...new Set(Object.values(la.windows).filter(w => !w.scope).map(w => w.kind))] : [claim.window_kind]
        for (const kind of kinds) {
          const wa = primaryWindow(la, kind)
          const wb = primaryWindow(lb, kind)
          const row = {
            vendor: plan.vendor,
            plan_id: plan.id,
            base_plan_id: claim.relative_to,
            window_kind: kind,
            claimed_multiple: claim.multiple,
            claim_quote: claim.quote,
            claim_source_url: claim.source_url,
            submitter: a.submitter,
            adapter: a.adapter,
            surface: a.surface,
            run_ids: [la.run_id, lb.run_id],
            days_apart: Math.abs(Date.parse(la.started_at) - Date.parse(lb.started_at)) / 86_400_000,
            latest: null,
            pooled: null,
            verdict: 'no_data',
          }
          if (!wa || !wb) {
            row.verdict = wa ? 'base_has_no_such_window' : 'plan_has_no_such_window'
            tierChecks.push(row)
            continue
          }
          const toC = w => ({ cLo: w.usd_per_pp.lo ?? 0, cHi: w.usd_per_pp.hi ?? Infinity, cMid: w.usd_per_pp.mid })
          if (wa.consistent && wb.consistent) {
            const r = ratioInterval(toC(wa), toC(wb))
            row.latest = { lo: fin(r.lo), mid: fin(r.mid), hi: fin(r.hi) }
            if (r.hi < claim.multiple) row.verdict = 'below_claim'
            else if (r.lo > claim.multiple) row.verdict = 'above_claim'
            else if (Number.isFinite(r.hi) && r.lo > 0) row.verdict = 'consistent_with_claim'
            else row.verdict = 'not_yet_bounded'
          } else {
            row.verdict = 'inconsistent_run'
          }
          const pa = a.pooled[wa.id]
          const pb = b.pooled[wb.id]
          if (pa && pb && pa.usd_per_pp != null && pb.usd_per_pp != null) {
            const rel = Math.sqrt((pa.rel_error_1sigma ?? 0) ** 2 + (pb.rel_error_1sigma ?? 0) ** 2)
            const ratio = pa.usd_per_pp / pb.usd_per_pp
            // Two-sigma band. One run with outside usage can flip a single-run verdict, so
            // the pooled verdict is the one to read once several runs exist.
            let verdict = 'consistent_with_claim'
            if (ratio * (1 + 2 * rel) < claim.multiple) verdict = 'below_claim'
            else if (ratio * (1 - 2 * rel) > claim.multiple) verdict = 'above_claim'
            row.pooled = { ratio, rel_error_1sigma: rel, n_runs: [pa.n_runs_with_steps ?? pa.n_runs, pb.n_runs_with_steps ?? pb.n_runs], runs_agree: pa.runs_agree !== false && pb.runs_agree !== false, verdict }
          }
          tierChecks.push(row)
        }
      }
    }
  }

  return { series, tier_checks: tierChecks, n_results: results.length }
}
