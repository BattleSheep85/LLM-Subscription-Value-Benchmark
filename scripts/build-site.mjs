#!/usr/bin/env node
// Builds the static results site.
//
// usage: node scripts/build-site.mjs [--out _site] [--data data] [--repo owner/name]
//                                     [--docs docs] [--strict] [--sample-banner]
//
// Reads <data>/pricing.json, <data>/plans.json and every <data>/results/**/*.json, checks
// each file with shared/schema.mjs, and computes every number with shared/analyze.mjs.
// The pages are complete HTML: every table is rendered here, so they work without
// JavaScript. site/app.js only adds charts, sorting and tooltips, from numbers and labels
// computed here. Nothing is loaded from another host.
//
// An invalid result file is skipped and listed on the page. With --strict it fails the
// build. Invalid pricing or plans files always fail the build.
//
// This file contains no vendor names and no vendor-specific branches.

import path from 'node:path'
import { readFile, writeFile, mkdir, readdir, rm, copyFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { validateResult, validatePricing, validatePlans, PROTOCOL_VERSION } from '../shared/schema.mjs'
import { summarize, poolRuns, bindingKind, primaryWindow } from '../shared/analyze.mjs'
import { costOfUsage } from '../shared/cost.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SITE_DIR = path.join(REPO_ROOT, 'site')
const BUILD_MARKER = '.site-build'
const DAY = 86_400_000

// ---------------------------------------------------------------------------------------
// Loading

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

async function exists(p) {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

const toPosix = p => p.split(path.sep).join('/')

/**
 * Load and validate the data folder.
 * @returns {Promise<{pricing, plans, results: {file: string, abs: string, result: object}[], invalid: {file: string, problems: string[]}[]}>}
 */
export async function loadData(dataDir) {
  const pricingFile = path.join(dataDir, 'pricing.json')
  const plansFile = path.join(dataDir, 'plans.json')
  if (!(await exists(pricingFile))) throw new Error(`missing ${pricingFile}`)
  if (!(await exists(plansFile))) throw new Error(`missing ${plansFile}`)
  const pricing = await readJson(pricingFile)
  const plans = await readJson(plansFile)
  const pp = validatePricing(pricing)
  if (pp.length) throw new Error(`pricing.json is invalid:\n  - ${pp.slice(0, 10).join('\n  - ')}`)
  const pl = validatePlans(plans)
  if (pl.length) throw new Error(`plans.json is invalid:\n  - ${pl.slice(0, 10).join('\n  - ')}`)

  const resultsDir = path.join(dataDir, 'results')
  const results = []
  const invalid = []
  let files = []
  if (await exists(resultsDir)) {
    files = (await readdir(resultsDir, { recursive: true, withFileTypes: true }))
      .filter(d => d.isFile() && d.name.endsWith('.json'))
      .map(d => path.join(d.parentPath ?? d.path, d.name))
      .sort()
  }
  const seen = new Map()
  for (const abs of files) {
    const file = toPosix(path.relative(resultsDir, abs))
    let r
    try {
      r = await readJson(abs)
    } catch (e) {
      invalid.push({ file, problems: [`not valid JSON: ${String(e.message).slice(0, 120)}`] })
      continue
    }
    const problems = validateResult(r)
    if (problems.length) {
      invalid.push({ file, problems: problems.slice(0, 8) })
      continue
    }
    if (seen.has(r.run_id)) {
      invalid.push({ file, problems: [`run_id ${r.run_id} is already used by ${seen.get(r.run_id)}`] })
      continue
    }
    seen.set(r.run_id, file)
    results.push({ file, abs, result: r })
  }
  return { pricing, plans, results, invalid }
}

// ---------------------------------------------------------------------------------------
// Formatting (all text the pages and charts show is made here)

export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const isNum = x => typeof x === 'number' && Number.isFinite(x)

function sig(x, digits = 3) {
  if (!isNum(x)) return null
  if (x === 0) return '0'
  const abs = Math.abs(x)
  const decimals = Math.max(0, digits - 1 - Math.floor(Math.log10(abs)))
  return x.toLocaleString('en-US', { minimumFractionDigits: Math.min(decimals, 6), maximumFractionDigits: Math.min(decimals, 6) })
}

export const fmt = {
  usd: x => (isNum(x) ? `$${sig(x, 3)}` : null),
  price: x => (isNum(x) ? `$${x.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(x) ? 0 : 2, maximumFractionDigits: 2 })}` : null),
  ratio: x => (isNum(x) ? `${sig(x, 3)}x` : null),
  pct: x => (isNum(x) ? `${sig(x, 3)}%` : null),
  int: x => (isNum(x) ? Math.round(x).toLocaleString('en-US') : null),
  date: s => (typeof s === 'string' ? s.slice(0, 10) : null),
  // A vendor's stated multiple, as written: 5x, 1.25x.
  claim: x => (isNum(x) ? `${Number(x.toFixed(4))}x` : null),
  relErr: x => (isNum(x) ? `${sig(x * 100, 2)}%` : null),
}

/** "X to Y", "at least X", "at most Y" or the fallback. */
export function fmtRange(lo, hi, f, none = 'not measured') {
  const a = isNum(lo) && lo > 0 ? f(lo) : null
  const b = isNum(hi) ? f(hi) : null
  if (a && b) return a === b ? a : `${a} to ${b}`
  if (a) return `at least ${a}`
  if (b) return `at most ${b}`
  return none
}

/** "X ± Y" from a value and a relative error (one standard error). */
function fmtPlusMinus(x, rel, f) {
  if (!isNum(x)) return null
  if (!isNum(rel)) return f(x)
  const err = x * rel
  const prefix = f === fmt.usd ? '$' : ''
  const suffix = f === fmt.ratio ? 'x' : f === fmt.pct ? '%' : ''
  return `${f(x)} ± ${prefix}${sig(err, 2)}${suffix}`
}

function fmtDaysApart(d) {
  if (!isNum(d)) return ''
  if (d < 1) return 'same day'
  const n = Math.round(d)
  return `${n} day${n === 1 ? '' : 's'} apart`
}

const STATUS_WORDS = {
  ok: 'Completed',
  partial: 'Partial',
  skipped_not_idle: 'Skipped: account not idle',
  skipped_near_limit: 'Skipped: near a limit',
  skipped_auth: 'Skipped: login or billing problem',
  error: 'Error',
}

const STATUS_TONE = { ok: 'good', partial: 'info', skipped_not_idle: 'info', skipped_near_limit: 'info', skipped_auth: 'warn', error: 'bad' }

// A pooled verdict rests on a band of two standard errors, not on exact bounds.
const POOLED_VERDICT_WORDS = {
  below_claim: 'below the claim by more than two standard errors',
  above_claim: 'above the claim by more than two standard errors',
  consistent_with_claim: 'within two standard errors of the claim',
}
const VERDICT_WORDS = {
  below_claim: 'Below the claim: the whole measured range is under the claimed multiple',
  above_claim: 'Above the claim: the whole measured range is over the claimed multiple',
  consistent_with_claim: 'Consistent with the claim',
  not_yet_bounded: 'Not bounded yet: the range is still open',
  inconsistent_run: 'Not judged: a run had readings that do not fit one line',
  plan_has_no_such_window: 'Not judged: the plan run shows no such window',
  base_has_no_such_window: 'Not judged: the base plan run shows no such window',
  no_data: 'No data',
}
const VERDICT_SHORT = {
  below_claim: 'Below claim',
  above_claim: 'Above claim',
  consistent_with_claim: 'Consistent',
  not_yet_bounded: 'Not bounded yet',
  inconsistent_run: 'Not judged',
  plan_has_no_such_window: 'Not judged',
  base_has_no_such_window: 'Not judged',
  no_data: 'No data',
}
const VERDICT_TONE = { below_claim: 'bad', above_claim: 'good', consistent_with_claim: 'good', not_yet_bounded: 'info', inconsistent_run: 'warn', plan_has_no_such_window: 'info', base_has_no_such_window: 'info', no_data: 'info' }

// Flag id (or prefix before ":") -> [tone, label, explanation].
const FLAG_INFO = {
  cost_incomplete: ['warn', 'Cost incomplete', 'A model in this run has no price entry, so its dollar figures would be too low.'],
  unpriced_model: ['warn', 'Unpriced model', 'A model in this run has no row in pricing.json.'],
  overage_in_use: ['bad', 'Paid overage', 'The harness reported paid usage beyond the plan.'],
  not_subscription_billing: ['bad', 'Not billed to the plan', 'A unit was billed to something other than the subscription.'],
  price_tier_assumed: ['info', 'Price tier assumed', 'The harness did not report prompt sizes, so the base price tier was used.'],
  local_activity_seen: ['info', 'Other local use seen', 'Another session on the same machine used the login recently.'],
  idle_check_skipped: ['warn', 'Idle check skipped', 'The run started without the idle check.'],
  env_not_scrubbed: ['warn', 'Environment not cleaned', 'The adapter could not remove API-key variables before the run.'],
  unit_failed: ['warn', 'A unit failed', 'At least one unit of work ended with an error.'],
  task_not_completed: ['info', 'A task not completed', 'The benchmark check failed for at least one task.'],
  no_token_report: ['info', 'No token report', 'The surface reported no token counts for a unit.'],
  inconsistent: ['warn', 'Readings do not fit', 'No single straight line fits the readings of this window.'],
  window_reset_midrun: ['info', 'Window reset during run', 'The window reset during the run, so the readings were split.'],
  mixed_displays: ['info', 'Mixed meter displays', 'The window was read from displays with different rounding.'],
  missing_price: ['warn', 'Missing price', 'A token class has no price in the matching row.'],
  // Series-level flags added by this build.
  runs_disagree: ['warn', 'Runs disagree', 'The exact ranges of two pooled runs do not overlap: the allowance changed, or a run saw outside usage.'],
  floor_only: ['info', 'Floor only', 'The meter did not step twice, so only a lower bound is known.'],
  no_price_entry: ['warn', 'No price entry', 'This plan id has no entry in plans.json.'],
  billing_unconfirmed: ['info', 'Billing not confirmed', 'The harness did not show that every unit was billed to the subscription.'],
  desktop_app: ['info', 'Desktop app', 'Bracketed desktop-app run, compare with the command-line row of the same account.'],
  no_usable_run: ['info', 'No usable run yet', 'Every run of this series was skipped or failed.'],
}

export function flagInfo(flag) {
  const [id, arg] = String(flag).split(':')
  const f = FLAG_INFO[id]
  if (!f) return { tone: 'info', label: flag, title: '' }
  return { tone: f[0], label: arg ? `${f[1]} (${arg})` : f[1], title: f[2] }
}

const ICON = { good: '✓', warn: '!', bad: '×', info: 'i' }

function badge(tone, label, title = '') {
  return `<span class="badge badge-${tone}"${title ? ` title="${esc(title)}"` : ''}><span class="badge-icon" aria-hidden="true">${ICON[tone]}</span>${esc(label)}</span>`
}

function flagBadges(flags) {
  if (!flags || !flags.length) return '<span class="muted">none</span>'
  return `<span class="badges">${flags.map(f => flagInfo(f)).map(i => badge(i.tone, i.label, i.title)).join(' ')}</span>`
}

// ---------------------------------------------------------------------------------------
// Summary (the data behind every page; written to data/summary.json)

function mondayOf(iso) {
  const d = new Date(Date.parse(iso))
  const day = (d.getUTCDay() + 6) % 7
  const m = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - day * DAY
  return new Date(m).toISOString().slice(0, 10)
}

function usable(a) {
  return (a.status === 'ok' || a.status === 'partial') && a.n_readings >= 2 && a.n_units >= 1
}

function mainWindow(analysis) {
  if (!analysis) return null
  const kind = bindingKind(analysis)
  return kind ? primaryWindow(analysis, kind) : null
}

function unitBillings(result) {
  return result.events.filter(e => e.type === 'unit' && e.role !== 'meter_probe').map(e => e.billing ?? null)
}

const SURFACE_ORDER = { cli: 0, ide: 1, web: 2, desktop: 3 }

/**
 * Build the summary object from loaded data.
 * @param {{pricing, plans, results, invalid}} data  from loadData
 * @param {{repo?: string|null, dataDir?: string, sample?: boolean, now?: Date}} opts
 */
export function buildSummary(data, opts = {}) {
  const { pricing, plans, results, invalid } = data
  const planById = new Map(plans.plans.map(p => [p.id, p]))
  const rawById = new Map(results.map(r => [r.result.run_id, r]))
  const analysis = summarize(results.map(r => r.result), pricing, plans)
  const repo = opts.repo || null
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : null
  // Links to the raw files in the repository, when the data folder is inside it.
  const repoDataPrefix = repo && dataDir && (dataDir === REPO_ROOT || dataDir.startsWith(REPO_ROOT + path.sep)) ? toPosix(path.relative(REPO_ROOT, dataDir)) : null
  const fileLinks = rel => ({
    local: `data/results/${rel}`,
    repository: repoDataPrefix != null ? `https://github.com/${repo}/blob/HEAD/${repoDataPrefix ? `${repoDataPrefix}/` : ''}results/${rel}` : null,
  })

  const series = [...analysis.series].sort((a, b) => {
    const k = s => [s.vendor, s.submitter, s.account_id, String(SURFACE_ORDER[s.surface] ?? 9), s.adapter].join('\u0000')
    return k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0
  })

  const allAnalyses = series.flatMap(s => s.runs)
  const times = allAnalyses.map(a => a.finished_at).sort()
  const protocolVersions = [...new Set(allAnalyses.map(a => a.protocol_version))].sort()

  // Section 2: plans measured.
  const planRows = series.map(s => {
    const plan = planById.get(s.plan_id) || null
    const latest = s.latest_run_id ? s.runs.find(r => r.run_id === s.latest_run_id) : null
    const last = s.runs[s.runs.length - 1]
    const w = mainWindow(latest)
    const pooled = w ? s.pooled[w.id] ?? null : null
    const flags = new Set(latest ? latest.flags : [])
    let unpriced = []
    if (latest) unpriced = costOfUsage(latest.usage_by_model, pricing, latest.account.vendor, latest.started_at).unpriced
    if (!plan) flags.add('no_price_entry')
    if (!latest) flags.add('no_usable_run')
    if (pooled && pooled.runs_agree === false) flags.add('runs_disagree')
    if (w && w.consistent && w.usd_per_pp.hi == null) flags.add('floor_only')
    if (latest) {
      const raw = rawById.get(latest.run_id)
      if (raw && unitBillings(raw.result).some(b => b !== 'subscription')) flags.add('billing_unconfirmed')
    }
    if (s.surface === 'desktop') flags.add('desktop_app')
    const poolRunDates = pooled ? pooled.run_ids.map(id => s.runs.find(r => r.run_id === id)?.started_at).filter(Boolean).sort() : []
    return {
      series_key: s.key,
      vendor: s.vendor,
      submitter: s.submitter,
      account_id: s.account_id,
      plan_id: s.plan_id,
      plan_name: plan ? plan.name : null,
      plan_known: !!plan,
      plan_source_url: plan ? plan.source_url : null,
      price_usd_month: plan ? plan.price_usd_month : null,
      adapter: s.adapter,
      surface: s.surface,
      harness_version: (latest || last).harness.version ?? null,
      last_run: { run_id: last.run_id, started_at: last.started_at, status: last.status },
      latest_usable: latest ? { run_id: latest.run_id, started_at: latest.started_at } : null,
      cost_complete: latest ? latest.cost.complete : null,
      unpriced_models: unpriced,
      window: w ? { id: w.id, kind: w.kind, consistent: w.consistent, step_pp: w.step_pp } : null,
      usd_per_pp: w ? w.usd_per_pp : null,
      usd_per_pp_as_reported: w ? w.usd_per_pp_as_reported : null,
      pooled: pooled ? { ...pooled, first_at: poolRunDates[0] ?? null, last_at: poolRunDates[poolRunDates.length - 1] ?? null } : null,
      value: s.value,
      n_runs_total: s.runs.length,
      flags: [...flags].sort(),
    }
  })

  // Section 3: tier claims.
  const tierRows = analysis.tier_checks.map(t => {
    const runDate = id => allAnalyses.find(a => a.run_id === id)?.started_at ?? null
    return {
      ...t,
      plan_name: planById.get(t.plan_id)?.name ?? t.plan_id,
      base_plan_name: planById.get(t.base_plan_id)?.name ?? t.base_plan_id,
      run_dates: t.run_ids.map(runDate),
    }
  })
  const notMeasured = []
  for (const plan of plans.plans) {
    for (const claim of plan.claims || []) {
      const has = tierRows.some(t => t.plan_id === plan.id && t.base_plan_id === claim.relative_to && (claim.window_kind === 'unspecified' || t.window_kind === claim.window_kind))
      if (has) continue
      const onPlan = series.some(s => s.plan_id === plan.id && s.latest_run_id)
      const onBase = series.some(s => s.plan_id === claim.relative_to && s.latest_run_id)
      let reason = 'no pair of runs from the same submitter, harness and surface'
      if (!onPlan && !onBase) reason = 'no usable runs on either plan'
      else if (!onPlan) reason = `no usable runs on ${plan.name}`
      else if (!onBase) reason = `no usable runs on ${planById.get(claim.relative_to)?.name ?? claim.relative_to}`
      notMeasured.push({
        vendor: plan.vendor,
        plan_id: plan.id,
        plan_name: plan.name,
        base_plan_id: claim.relative_to,
        base_plan_name: planById.get(claim.relative_to)?.name ?? claim.relative_to,
        window_kind: claim.window_kind,
        claimed_multiple: claim.multiple,
        claim_quote: claim.quote,
        claim_source_url: claim.source_url,
        reason,
      })
    }
  }

  // Section 4: what the fixed tasks cost.
  const suiteRows = []
  for (const s of series) {
    const latest = s.latest_run_id ? s.runs.find(r => r.run_id === s.latest_run_id) : null
    if (!latest) continue
    const good = s.runs.filter(a => usable(a) && a.account.plan === s.plan_id)
    for (const c of latest.cells) {
      const unpriced = costOfUsage(c.usage, pricing, latest.account.vendor, latest.started_at).unpriced
      const cap = s.capacity.find(x => x.model === c.model && (x.effort ?? null) === (c.effort ?? null)) || null
      let tasksOk = 0
      let tasksChecked = 0
      let tasksRun = 0
      for (const a of good) {
        const m = a.cells.find(x => x.model === c.model && (x.effort ?? null) === (c.effort ?? null))
        if (!m) continue
        for (const t of m.tasks) {
          tasksOk += t.task_ok
          tasksChecked += t.task_checked
          tasksRun += t.n
        }
      }
      const windows = Object.values(latest.windows).map(w => {
        const cw = c.windows[w.id] || {}
        const isMain = cap && cap.window_id === w.id
        return {
          id: w.id,
          kind: w.kind,
          scope: w.scope,
          direct: unpriced.length ? null : cw.pp_per_suite_direct ?? null,
          // The derived share uses the whole run's points per dollar, which is wrong when
          // any model in the run had no price.
          derived: latest.cost.complete ? cw.pp_per_suite_derived ?? null : null,
          pooled: latest.cost.complete && isMain && cap.pooled ? { pp_per_suite: cap.pooled.pp_per_suite, rel_error_1sigma: cap.pooled.rel_error_1sigma, n_runs: cap.pooled.n_runs } : null,
        }
      })
      suiteRows.push({
        series_key: s.key,
        vendor: s.vendor,
        account_id: s.account_id,
        plan_id: s.plan_id,
        plan_name: planById.get(s.plan_id)?.name ?? null,
        adapter: s.adapter,
        surface: s.surface,
        as_of: latest.started_at,
        harness_version: latest.harness.version ?? null,
        model: c.model,
        effort: c.effort ?? null,
        tasks: c.tasks.map(t => t.task),
        unpriced_models: unpriced,
        run_cost_complete: latest.cost.complete,
        suite_usd: unpriced.length ? null : cap ? cap.suite_usd : c.suite_usd,
        suite_tokens: cap ? cap.suite_tokens : c.suite_tokens,
        suite_runs: cap ? cap.n_runs : 1,
        latest_suite_usd: c.suite_usd,
        tasks_ok: tasksOk,
        tasks_checked: tasksChecked,
        tasks_run: tasksRun,
        windows,
      })
    }
  }

  // Section 5: cost per point by week, per series, on the main window of the latest run.
  const weekly = []
  for (const s of series) {
    const latest = s.latest_run_id ? s.runs.find(r => r.run_id === s.latest_run_id) : null
    const w = mainWindow(latest)
    if (!w) continue
    const byWeek = new Map()
    for (const a of s.runs) {
      if (!usable(a) || a.account.plan !== s.plan_id) continue
      const k = mondayOf(a.started_at)
      if (!byWeek.has(k)) byWeek.set(k, [])
      byWeek.get(k).push(a)
    }
    const points = [...byWeek.keys()].sort().map(week => {
      const runs = byWeek.get(week)
      const p = poolRuns(runs, w.id)
      return {
        week_start: week,
        n_runs: runs.length,
        n_priced_runs: p ? p.n_runs : 0,
        floor_usd_per_pp: p ? p.floor_usd_per_pp : null,
        ceiling_usd_per_pp: p ? p.ceiling_usd_per_pp : null,
        usd_per_pp: p ? p.usd_per_pp : null,
        rel_error_1sigma: p ? p.rel_error_1sigma : null,
        runs_agree: p ? p.runs_agree : null,
      }
    })
    weekly.push({ series_key: s.key, vendor: s.vendor, account_id: s.account_id, plan_id: s.plan_id, plan_name: planById.get(s.plan_id)?.name ?? null, adapter: s.adapter, surface: s.surface, window_id: w.id, window_kind: w.kind, points })
  }

  // Section 6: run log, newest first.
  const runs = allAnalyses
    .map(a => {
      const raw = rawById.get(a.run_id)
      const w = mainWindow(a)
      return {
        run_id: a.run_id,
        file: raw ? raw.file : null,
        links: raw ? fileLinks(raw.file) : null,
        kind: a.kind,
        status: a.status,
        status_detail: a.status_detail,
        started_at: a.started_at,
        finished_at: a.finished_at,
        submitter: a.submitter,
        vendor: a.account.vendor,
        account_id: a.account.id,
        plan_id: a.account.plan,
        adapter: a.harness.adapter,
        surface: a.harness.surface,
        harness_version: a.harness.version ?? null,
        protocol_version: a.protocol_version,
        n_units: a.n_units,
        n_readings: a.n_readings,
        cost_usd: a.cost.usd,
        cost_complete: a.cost.complete,
        main_window: w ? { id: w.id, kind: w.kind, usd_per_pp: w.usd_per_pp, consistent: w.consistent } : null,
        flags: a.flags,
      }
    })
    .sort((a, b) => (a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : 0))

  return {
    site_summary_version: 1,
    generated_at: (opts.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    simulated: !!opts.sample,
    disclosure: opts.disclosure ?? DISCLOSURE_FALLBACK,
    repository: repo,
    protocol_version_current: PROTOCOL_VERSION,
    protocol_versions: protocolVersions,
    first_run_at: times[0] ?? null,
    last_run_at: times[times.length - 1] ?? null,
    n_results: results.length,
    n_invalid: invalid.length,
    invalid_files: invalid,
    n_series: series.length,
    plans: planRows,
    tier_checks: tierRows,
    claims_not_measured: notMeasured,
    suite_costs: suiteRows,
    weekly,
    runs,
    // The shared analysis output, with each run reduced to its id. The full per-run
    // analysis can be recomputed from the raw files.
    analysis: {
      series: analysis.series.map(s => ({ ...s, runs: s.runs.map(r => r.run_id) })),
      tier_checks: analysis.tier_checks,
      n_results: analysis.n_results,
    },
  }
}

// ---------------------------------------------------------------------------------------
// Markdown (a small subset: headings, paragraphs, lists, code, tables, quotes, links)

function slugify(s) {
  return String(s).toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section'
}

function mdLink(url, ctx) {
  const u = url.trim()
  if (/^https:\/\//i.test(u) || /^http:\/\//i.test(u) || /^mailto:/i.test(u)) return u
  if (u.startsWith('#')) return u
  if (/^[a-z]+:/i.test(u)) return null // no other schemes
  const [p, hash] = u.split('#')
  const base = path.posix.basename(p).toUpperCase()
  const anchor = hash ? `#${hash}` : ''
  if (base === 'METHODOLOGY.MD') return `methodology.html${anchor}`
  if (base === 'AUDIT.MD') return `audit.html${anchor}`
  if (ctx.repo) {
    const target = path.posix.normalize(path.posix.join(ctx.docDir, p))
    if (!target.startsWith('..')) return `https://github.com/${ctx.repo}/blob/HEAD/${target}${anchor}`
  }
  return null
}

function mdInline(text, ctx) {
  const codes = []
  let s = text.replace(/`([^`]+)`/g, (_, c) => {
    codes.push(`<code>${esc(c)}</code>`)
    return `\u0000${codes.length - 1}\u0000`
  })
  const links = []
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => {
    const href = mdLink(u, ctx)
    links.push(href ? `<a href="${esc(href)}">${mdEmph(esc(t))}</a>` : mdEmph(esc(t)))
    return `\u0001${links.length - 1}\u0001`
  })
  s = s.replace(/<(https:\/\/[^>\s]+)>/g, (_, u) => {
    links.push(`<a href="${esc(u)}">${esc(u)}</a>`)
    return `\u0001${links.length - 1}\u0001`
  })
  s = mdEmph(esc(s))
  s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => links[Number(i)])
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)])
  return s
}

function mdEmph(s) {
  return s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, '$1<em>$2</em>')
}

/**
 * Render Markdown to HTML. Input is treated as text: raw HTML in it is escaped.
 * @param {string} md
 * @param {{repo?: string|null, docDir?: string}} [opts]
 */
export function renderMarkdown(md, opts = {}) {
  const ctx = { repo: opts.repo ?? null, docDir: opts.docDir ?? 'docs' }
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n')
  const out = []
  const used = new Set()
  let para = []
  const flushPara = () => {
    if (para.length) out.push(`<p>${mdInline(para.join(' '), ctx)}</p>`)
    para = []
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (/^\s*$/.test(line)) {
      flushPara()
      i++
      continue
    }
    const fence = line.match(/^\s*(```|~~~)/)
    if (fence) {
      flushPara()
      const body = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++])
      i++
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`)
      continue
    }
    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/)
    if (h) {
      flushPara()
      const level = h[1].length
      let id = slugify(h[2])
      while (used.has(id)) id += '-x'
      used.add(id)
      out.push(`<h${level} id="${id}">${mdInline(h[2], ctx)}</h${level}>`)
      i++
      continue
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushPara()
      out.push('<hr>')
      i++
      continue
    }
    if (/^ {4,}\S/.test(line) && para.length === 0) {
      const body = []
      while (i < lines.length && (/^ {4,}/.test(lines[i]) || (/^\s*$/.test(lines[i]) && i + 1 < lines.length && /^ {4,}/.test(lines[i + 1])))) body.push(lines[i++].slice(4))
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`)
      continue
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      flushPara()
      const cells = l => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
      const head = cells(line)
      i += 2
      const rows = []
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]))
      out.push(
        `<div class="table-wrap"><table><thead><tr>${head.map(c => `<th scope="col">${mdInline(c, ctx)}</th>`).join('')}</tr></thead><tbody>${rows
          .map(r => `<tr>${r.map(c => `<td>${mdInline(c, ctx)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      )
      continue
    }
    if (/^\s*>/.test(line)) {
      flushPara()
      const body = []
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''))
      out.push(`<blockquote>${renderMarkdown(body.join('\n'), opts)}</blockquote>`)
      continue
    }
    const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
    if (li) {
      flushPara()
      // Collect the list block: items and their continuation lines.
      const items = []
      const baseIndent = li[1].length
      const baseOrdered = /\d/.test(li[2])
      // A new list starts when a top-level item changes between numbered and bulleted.
      const sameList = m => m[1].length > baseIndent || /\d/.test(m[2]) === baseOrdered
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
        if (m) {
          if (!sameList(m)) break
          items.push({ indent: m[1].length, ordered: /\d/.test(m[2]), text: [m[3]] })
          i++
          continue
        }
        if (/^\s*$/.test(lines[i])) {
          const nm = (lines[i + 1] ?? '').match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
          if (nm && sameList(nm)) {
            i++
            continue
          }
          break
        }
        if (/^\s+\S/.test(lines[i]) && items.length) {
          items[items.length - 1].text.push(lines[i].trim())
          i++
          continue
        }
        break
      }
      // Nest by indentation.
      const html = []
      const stack = []
      for (const it of items) {
        while (stack.length && it.indent < stack[stack.length - 1].indent) {
          html.push(`</li></${stack.pop().tag}>`)
        }
        const top = stack[stack.length - 1]
        if (!top || it.indent > top.indent) {
          const tag = it.ordered ? 'ol' : 'ul'
          stack.push({ indent: it.indent, tag })
          html.push(`<${tag}><li>`)
        } else {
          html.push('</li><li>')
        }
        html.push(mdInline(it.text.join(' '), ctx))
      }
      while (stack.length) html.push(`</li></${stack.pop().tag}>`)
      out.push(html.join(''))
      continue
    }
    para.push(line.trim())
    i++
  }
  flushPara()
  return out.join('\n')
}

// ---------------------------------------------------------------------------------------
// Page rendering

function table(id, caption, head, rows, { sortable = true, cls = '' } = {}) {
  const th = head.map(h => `<th scope="col"${h.type ? ` data-type="${h.type}"` : ''}>${esc(h.label)}</th>`).join('')
  return `<div class="table-wrap" tabindex="0" role="region" aria-labelledby="${id}-caption"><table id="${id}" class="${sortable ? 'sortable ' : ''}${cls}"><caption id="${id}-caption">${esc(caption)}</caption><thead><tr>${th}</tr></thead><tbody>${rows.join('\n')}</tbody></table></div>`
}

function td(html, sortValue = null, cls = '') {
  const sv = sortValue == null ? '' : ` data-sort="${esc(sortValue)}"`
  return `<td${sv}${cls ? ` class="${cls}"` : ''}>${html}</td>`
}

function seriesLabel(r) {
  const plan = r.plan_name ? esc(r.plan_name) : `<code>${esc(r.plan_id)}</code>`
  const version = r.harness_version ? ` ${esc(r.harness_version)}` : ''
  return `${plan}<br><span class="muted small">${esc(r.account_id)}, ${esc(r.adapter)}${version} (${esc(r.surface)})</span>`
}

function runLink(run) {
  if (!run || !run.links) return ''
  const a = `<a href="${esc(run.links.local)}">JSON</a>`
  return run.links.repository ? `${a} <a href="${esc(run.links.repository)}" class="small">history</a>` : a
}

function sectionIntro(s) {
  const last = s.last_run_at ? `<time datetime="${esc(s.last_run_at)}">${esc(fmt.date(s.last_run_at))}</time>` : 'no runs yet'
  const proto = s.protocol_versions.length ? s.protocol_versions.join(', ') : s.protocol_version_current
  const repoLink = s.repository ? `<a href="https://github.com/${esc(s.repository)}">the repository</a>` : 'the repository'
  const tiles = [
    ['Last run', s.last_run_at ? fmt.date(s.last_run_at) : 'none yet'],
    ['Runs recorded', fmt.int(s.runs.length)],
    ['Account series', fmt.int(s.n_series)],
    ['Protocol version', proto],
  ]
  return `<section id="about" aria-labelledby="about-h">
<h1 id="about-h">How much of a subscription plan does the same work use?</h1>
<p class="lede">This site runs the same three small coding tasks on several subscription plans and records how many percentage points of the usage meter of each plan they use, per model and effort setting. It also prices the same tokens at the API list price of the vendor. That gives the dollars of API use that one percent of the plan covers. From that it compares each plan with its price, and with the "5x" and "10x" style claims that vendors make between plans.</p>
<p class="meta">Last run: ${last}. Protocol version ${esc(proto)}. Read the <a href="methodology.html">methodology</a>, the <a href="audit.html">audit list</a> and ${repoLink}. Raw data: <a href="data/summary.json">summary.json</a>.</p>
<div class="tiles">${tiles.map(([l, v]) => `<div class="tile"><div class="tile-label">${esc(l)}</div><div class="tile-value">${esc(v)}</div></div>`).join('')}</div>
${s.runs.length ? '' : '<p class="empty" id="no-runs">No runs exist yet. The tables below fill in after the first result file is published.</p>'}
</section>`
}

function sectionPlans(s) {
  const head = [
    { label: 'Vendor' },
    { label: 'Plan and series' },
    { label: 'Price per month', type: 'num' },
    { label: 'Last run', type: 'text' },
    { label: 'API dollars per 1% of the main window', type: 'num' },
    { label: 'Implied monthly value', type: 'num' },
    { label: 'Value against price', type: 'num' },
    { label: 'Runs pooled', type: 'num' },
    { label: 'Flags' },
  ]
  const rows = s.plans.map(r => {
    const price = r.plan_known ? fmt.price(r.price_usd_month) : '<span class="muted">no price entry</span>'
    const last = `<time datetime="${esc(r.last_run.started_at)}">${esc(fmt.date(r.last_run.started_at))}</time><br>${badge(STATUS_TONE[r.last_run.status], STATUS_WORDS[r.last_run.status])}`
    let perPp
    let monthly
    let multiple
    if (!r.latest_usable) {
      perPp = monthly = multiple = '<span class="muted">no usable run yet</span>'
    } else if (r.cost_complete === false) {
      const which = r.unpriced_models.length ? `: ${r.unpriced_models.map(m => `<code>${esc(m)}</code>`).join(', ')}` : ''
      perPp = monthly = multiple = `<span class="muted">not priced, a model has no price entry${which}</span>`
    } else {
      const asOf = `<span class="muted small">${esc(r.window.kind)} window, run of ${esc(fmt.date(r.latest_usable.started_at))}</span>`
      perPp = `${esc(fmtRange(r.usd_per_pp?.lo, r.usd_per_pp?.hi, fmt.usd))}<br>${asOf}`
      if (r.pooled && r.pooled.usd_per_pp != null) perPp += `<br><span class="small">pooled ${esc(fmtPlusMinus(r.pooled.usd_per_pp, r.pooled.rel_error_1sigma, fmt.usd))}</span>`
      if (!r.plan_known) {
        monthly = multiple = '<span class="muted">no price entry for this plan</span>'
      } else if (!r.value) {
        monthly = multiple = `<span class="muted">not converted: the main window is a ${esc(r.window.kind)} window</span>`
      } else {
        const v = r.value
        monthly = `${esc(fmtRange(v.latest_monthly_usd.lo, v.latest_monthly_usd.hi, fmt.usd))}<br><span class="muted small">latest run</span>`
        if (v.pooled_monthly_usd != null) monthly += `<br><span class="small">pooled ${esc(fmtPlusMinus(v.pooled_monthly_usd, v.pooled_rel_error_1sigma, fmt.usd))}</span>`
        multiple = v.latest_multiple ? `${esc(fmtRange(v.latest_multiple.lo, v.latest_multiple.hi, fmt.ratio))}<br><span class="muted small">latest run</span>` : '<span class="muted">price is zero</span>'
        if (v.pooled_multiple != null) multiple += `<br><span class="small">pooled ${esc(fmtPlusMinus(v.pooled_multiple, v.pooled_rel_error_1sigma, fmt.ratio))}</span>`
      }
    }
    const pooledN = r.pooled
      ? `${r.pooled.n_runs}<br><span class="muted small">${r.pooled.n_runs_with_steps} with two steps${r.pooled.first_at ? `, ${esc(fmt.date(r.pooled.first_at))} to ${esc(fmt.date(r.pooled.last_at))}` : ''}</span>`
      : '0'
    const sortPp = r.cost_complete !== false ? r.pooled?.usd_per_pp ?? r.usd_per_pp?.lo ?? '' : ''
    return `<tr data-series="${esc(r.series_key)}"${r.surface === 'desktop' ? ' class="desktop-row"' : ''}>${[
      td(esc(r.vendor), r.vendor, 'nowrap'),
      td(seriesLabel(r), `${r.plan_name ?? r.plan_id} ${r.account_id} ${SURFACE_ORDER[r.surface] ?? 9}`, 'series-cell'),
      td(price ?? '', r.price_usd_month ?? ''),
      td(last, r.last_run.started_at),
      td(perPp, sortPp),
      td(monthly, r.value?.pooled_monthly_usd ?? r.value?.latest_monthly_usd?.lo ?? ''),
      td(multiple, r.value?.pooled_multiple ?? r.value?.latest_multiple?.lo ?? ''),
      td(pooledN, r.pooled ? r.pooled.n_runs : 0),
      td(flagBadges(r.flags)),
    ].join('')}</tr>`
  })
  const body = s.plans.length
    ? table('plans-table', 'One row per account series: one account on one harness and surface. Ranges are exact bounds from the latest usable run; pooled figures are plus or minus one standard error.', head, rows)
    : '<p class="empty">No runs exist yet, so no plan has been measured.</p>'
  return `<section id="plans" aria-labelledby="plans-h">
<h2 id="plans-h">Plans measured</h2>
<p>Each row is one account measured on one harness. A desktop-app row sits next to the command-line row of the same account. "At least" means the meter did not step twice, so only a lower bound is known. Monthly value assumes the whole main window is used every period on this kind of work.</p>
${body}
<figure class="chart-slot" id="multiple-chart" hidden><figcaption>Value against price, latest run range and pooled figure. The dashed line is the plan price (1x).</figcaption><div class="chart"></div></figure>
</section>`
}

function sectionTiers(s) {
  const head = [
    { label: 'Vendor' },
    { label: 'Claim' },
    { label: 'Vendor quote' },
    { label: 'Claimed', type: 'num' },
    { label: 'Measured ratio, latest pair', type: 'num' },
    { label: 'Pooled ratio', type: 'num' },
    { label: 'Verdict' },
  ]
  const rows = s.tier_checks.map(t => {
    const claim = `${esc(t.plan_name)} against ${esc(t.base_plan_name)}<br><span class="muted small">${esc(t.window_kind)} window, ${esc(t.adapter)} (${esc(t.surface)})</span>`
    const quote = `<q>${esc(t.claim_quote)}</q> <a href="${esc(t.claim_source_url)}" class="small">source</a>`
    const dates = t.run_dates.filter(Boolean).map(fmt.date)
    const latest = t.latest
      ? `${esc(fmtRange(t.latest.lo, t.latest.hi, fmt.ratio))}<br><span class="muted small">runs of ${esc(dates.join(' and '))}, ${esc(fmtDaysApart(t.days_apart))}</span>`
      : '<span class="muted">no range</span>'
    const pooled = t.pooled
      ? `${esc(fmtPlusMinus(t.pooled.ratio, t.pooled.rel_error_1sigma, fmt.ratio))}<br><span class="muted small">${esc(t.pooled.n_runs.join(' and '))} runs${t.pooled.runs_agree === false ? ', runs disagree' : ''}</span>`
      : '<span class="muted">not enough steps yet</span>'
    const main = t.pooled && t.pooled.verdict ? t.pooled.verdict : t.verdict
    const verdict = `${badge(VERDICT_TONE[main] ?? 'info', VERDICT_SHORT[main] ?? main)}<br><span class="small">${esc(t.pooled && t.pooled.verdict ? `Pooled: ${POOLED_VERDICT_WORDS[t.pooled.verdict] ?? t.pooled.verdict}.` : `${VERDICT_WORDS[t.verdict] ?? t.verdict}.`)}${t.pooled && t.pooled.verdict ? ` Latest pair: ${esc((VERDICT_WORDS[t.verdict] ?? t.verdict).toLowerCase())}.` : ''}</span>`
    return `<tr>${[
      td(esc(t.vendor), t.vendor, 'nowrap'),
      td(claim, `${t.plan_name} ${t.window_kind}`),
      td(quote),
      td(esc(fmt.claim(t.claimed_multiple)), t.claimed_multiple),
      td(latest, t.latest?.lo ?? ''),
      td(pooled, t.pooled?.ratio ?? ''),
      td(verdict, main),
    ].join('')}</tr>`
  })
  const body = s.tier_checks.length
    ? table('tiers-table', 'Ratio of API dollars per meter point on the higher plan to the base plan, on the window the claim names. Pooled ratios are plus or minus one standard error; the pooled verdict uses two.', head, rows)
    : '<p class="empty">No claim has data on both plans yet.</p>'
  const nm = s.claims_not_measured.length
    ? `<h3 id="not-measured-h">Not measured yet</h3><ul class="not-measured">${s.claims_not_measured
        .map(c => `<li>${esc(c.vendor)}: ${esc(c.plan_name)} against ${esc(c.base_plan_name)}, ${esc(fmt.claim(c.claimed_multiple))} (${esc(c.window_kind)} window). <q>${esc(c.claim_quote)}</q> <a href="${esc(c.claim_source_url)}">source</a>. Not measured yet: ${esc(c.reason)}.</li>`)
        .join('')}</ul>`
    : ''
  return `<section id="tiers" aria-labelledby="tiers-h">
<h2 id="tiers-h">Do the tier multipliers hold?</h2>
<p>A vendor claim such as "5x the usage" is a claim about the ratio of plan allowances. The ratio here is the API dollars per meter point on the higher plan over the same figure on the base plan, from runs by the same submitter on the same harness. Both plans are separate accounts, measured at different times.</p>
${body}
<figure class="chart-slot" id="tier-chart" hidden><figcaption>Measured ratio against the claim. The bar is the exact range from the latest pair of runs, the dot is the pooled ratio with one standard error, and the dashed line is the claimed multiple.</figcaption><div class="chart"></div></figure>
${nm}
</section>`
}

function windowCell(w, row) {
  const name = `${esc(w.id)}${w.scope ? ` (${esc(w.scope)})` : ''}`
  let txt
  if (row.unpriced_models.length) txt = '<span class="muted">not priced</span>'
  else if (w.direct) txt = `${esc(fmtRange(w.direct.lo, w.direct.hi, fmt.pct))} <span class="tag">direct</span>`
  else if (w.derived) txt = `${esc(fmtRange(w.derived.lo, w.derived.hi, fmt.pct))} <span class="tag tag-derived">derived</span>`
  else if (!row.run_cost_complete) txt = '<span class="muted">derived share not shown: the run cost is incomplete</span>'
  else txt = '<span class="muted">not measured</span>'
  const pooled = w.pooled && isNum(w.pooled.pp_per_suite) ? `<br><span class="small">pooled ${esc(fmtPlusMinus(w.pooled.pp_per_suite, w.pooled.rel_error_1sigma, fmt.pct))} (derived, ${w.pooled.n_runs} runs)</span>` : ''
  return `<div class="win"><span class="win-name">${name}:</span> ${txt}${pooled}</div>`
}

function sectionSuites(s) {
  const head = [
    { label: 'Plan and series' },
    { label: 'Model' },
    { label: 'Effort' },
    { label: 'Tokens per suite', type: 'num' },
    { label: 'API cost per suite', type: 'num' },
    { label: 'Share of each plan window per suite' },
    { label: 'Tasks completed, all runs', type: 'num' },
  ]
  const fullSuite = 3
  const rows = s.suite_costs.map(r => {
    const tasks = r.tasks.length < fullSuite ? `<br><span class="muted small">${r.tasks.length} of ${fullSuite} tasks: ${esc(r.tasks.join(', '))}</span>` : ''
    const unpricedNote = r.unpriced_models.length ? `<span class="muted">not priced: no price entry for ${r.unpriced_models.map(m => `<code>${esc(m)}</code>`).join(', ')}</span>${tasks}` : null
    const cost = unpricedNote ?? (r.suite_usd != null ? `${esc(fmt.usd(r.suite_usd))}<br><span class="muted small">mean of ${r.suite_runs} run${r.suite_runs === 1 ? '' : 's'}, to ${esc(fmt.date(r.as_of))}</span>${tasks}` : `<span class="muted">no token report</span>${tasks}`)
    const tokens = r.suite_tokens != null ? esc(fmt.int(r.suite_tokens)) : '<span class="muted">not reported</span>'
    const done = r.tasks_checked ? `${r.tasks_ok} of ${r.tasks_run}` : `<span class="muted">not checked (${r.tasks_run} run)</span>`
    return `<tr${r.surface === 'desktop' ? ' class="desktop-row"' : ''}>${[
      td(seriesLabel(r), `${r.plan_name ?? r.plan_id} ${r.account_id} ${SURFACE_ORDER[r.surface] ?? 9}`, 'series-cell'),
      td(`<code>${esc(r.model)}</code>`, r.model),
      td(r.effort ? esc(r.effort) : '<span class="muted">default</span>', r.effort ?? ''),
      td(tokens, r.suite_tokens ?? ''),
      td(cost, r.suite_usd ?? ''),
      td(r.windows.map(w => windowCell(w, r)).join('')),
      td(done, r.tasks_run ? r.tasks_ok / r.tasks_run : ''),
    ].join('')}</tr>`
  })
  const body = s.suite_costs.length
    ? table('suites-table', 'Per account, model and effort. Shares are percentage points of each window for one pass through the three tasks.', head, rows)
    : '<p class="empty">No runs exist yet, so no suite has been measured.</p>'
  return `<section id="suites" aria-labelledby="suites-h">
<h2 id="suites-h">Percent of plan per suite, by model and effort</h2>
<p>A suite is one pass through the three fixed tasks. A "direct" share comes only from meter steps seen while that model ran. A "derived" share is the suite's API cost times the account's points per dollar from the whole run, and assumes the meter charges each model in proportion to its API price. Effort names mean different things on different models, so cells are not matched across vendors.</p>
${body}
</section>`
}

function sectionWeekly(s) {
  if (!s.weekly.length) {
    return `<section id="weekly" aria-labelledby="weekly-h"><h2 id="weekly-h">Over time</h2><p class="empty">No runs exist yet.</p></section>`
  }
  const blocks = s.weekly.map((w, i) => {
    const head = [{ label: 'Week starting', type: 'text' }, { label: 'Runs', type: 'num' }, { label: 'Exact range, API dollars per 1%', type: 'num' }, { label: 'Pooled', type: 'num' }, { label: 'Note' }]
    const rows = w.points.map(p => {
      const range = p.n_priced_runs ? fmtRange(p.floor_usd_per_pp, p.ceiling_usd_per_pp, fmt.usd) : 'not priced'
      const pooled = fmtPlusMinus(p.usd_per_pp, p.rel_error_1sigma, fmt.usd) ?? 'not enough steps'
      const note = p.runs_agree === false ? badge('warn', 'Runs disagree', FLAG_INFO.runs_disagree[2]) : ''
      return `<tr>${[td(esc(p.week_start), p.week_start), td(String(p.n_runs), p.n_runs), td(esc(range), p.floor_usd_per_pp ?? ''), td(esc(pooled), p.usd_per_pp ?? ''), td(note)].join('')}</tr>`
    })
    const title = `${w.vendor}, ${w.plan_name ?? w.plan_id}, ${w.account_id}, ${w.adapter} (${w.surface}), ${w.window_id} window`
    return `<figure class="weekly" data-index="${i}" aria-labelledby="weekly-${i}-t">
<figcaption id="weekly-${i}-t">${esc(title)}</figcaption>
<div class="chart" data-chart="weekly" data-index="${i}"></div>
<details class="table-view" open><summary>Table view</summary>${table(`weekly-${i}`, `API dollars per 1% of the ${w.window_id} window, by week`, head, rows, { sortable: false })}</details>
</figure>`
  })
  return `<section id="weekly" aria-labelledby="weekly-h">
<h2 id="weekly-h">Over time</h2>
<p>API dollars per 1% of each series' main window, week by week. The bar is the exact range from the runs of that week. The dot is the pooled figure with one standard error. If a vendor changes a plan allowance without notice, the bars move.</p>
${blocks.join('\n')}
</section>`
}

function sectionRuns(s) {
  const head = [
    { label: 'Started', type: 'text' },
    { label: 'Series' },
    { label: 'Kind' },
    { label: 'Status' },
    { label: 'Units and readings', type: 'num' },
    { label: 'API cost', type: 'num' },
    { label: 'Main window, API dollars per 1%', type: 'num' },
    { label: 'Flags' },
    { label: 'Raw file' },
  ]
  const rows = s.runs.map(r => {
    const series = `${esc(r.vendor)}, <code>${esc(r.plan_id)}</code><br><span class="muted small">${esc(r.account_id)}, ${esc(r.adapter)} (${esc(r.surface)})${r.harness_version ? ` ${esc(r.harness_version)}` : ''}</span>`
    const status = `${badge(STATUS_TONE[r.status], STATUS_WORDS[r.status])}${r.status_detail ? `<br><span class="muted small">${esc(r.status_detail)}</span>` : ''}`
    const cost = r.n_units ? `${esc(fmt.usd(r.cost_usd) ?? '$0')}${r.cost_complete ? '' : ' <span class="muted small">(incomplete)</span>'}` : '<span class="muted">none</span>'
    const w = r.main_window
    const per = w && r.cost_complete ? `${esc(fmtRange(w.usd_per_pp.lo, w.usd_per_pp.hi, fmt.usd))}<br><span class="muted small">${esc(w.id)}</span>` : w ? '<span class="muted">not priced</span>' : '<span class="muted">none</span>'
    return `<tr>${[
      td(`<time datetime="${esc(r.started_at)}">${esc(fmt.date(r.started_at))}<br>${esc(r.started_at.slice(11, 16))} UTC</time>`, r.started_at, 'nowrap'),
      td(series, `${r.vendor} ${r.account_id}`, 'series-cell'),
      td(esc(r.kind.replace('_', ' '))),
      td(status, r.status),
      td(`${r.n_units} units, ${r.n_readings} readings`, r.n_units),
      td(cost, r.cost_usd),
      td(per, w && r.cost_complete ? w.usd_per_pp.lo ?? '' : ''),
      td(flagBadges(r.flags)),
      td(runLink(r)),
    ].join('')}</tr>`
  })
  const body = s.runs.length ? table('runs-table', 'Every run, newest first, with a link to its raw result file.', head, rows) : '<p class="empty">No runs exist yet.</p>'
  const inv = s.invalid_files.length
    ? `<h3 id="invalid-h">Files that failed validation</h3><p>These files were skipped. No number on this site uses them.</p><ul class="invalid">${s.invalid_files
        .map(f => `<li><code>${esc(f.file)}</code><ul>${f.problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul></li>`)
        .join('')}</ul>`
    : ''
  return `<section id="runs" aria-labelledby="runs-h">
<h2 id="runs-h">Run log</h2>
<p>Every run, including skipped ones. A skipped run (account not idle, near a limit, a login problem) uses no workload, and it shows that the schedule is running.</p>
${body}
${inv}
</section>`
}

function sectionReading(disclosure) {
  return `<section id="reading" aria-labelledby="reading-h">
<h2 id="reading-h">How to read this and what it cannot tell you</h2>
<ul>
<li>Every number comes from public raw files and public price lists. A range is an exact bound from one run. A pooled figure is an estimate over several runs, shown with one standard error.</li>
<li>The value multiple compares a plan with the same vendor's API prices. A vendor with high API prices gets a high multiple for the same tokens. It does not rank vendors.</li>
<li>The workload is three small coding tasks. Other work, other models and other effort settings use a plan at other rates.</li>
<li>Monthly value assumes that the whole main window is used every period. Few people do that, and a short session window can limit how fast it can be used.</li>
<li>The benchmark does not measure answer quality or speed. It shows how many tasks passed their check.</li>
<li>${esc(disclosure)} It is published for audit, and every vendor-specific choice is listed in the <a href="audit.html">audit list</a>.</li>
</ul>
<p>The <a href="methodology.html">methodology</a> has the details.</p>
</section>`
}

function nav(active) {
  const items = [
    ['index.html', 'Results'],
    ['methodology.html', 'Methodology'],
    ['audit.html', 'Audit list'],
  ]
  return items.map(([href, label]) => `<a href="${href}"${href === active ? ' aria-current="page"' : ''}>${label}</a>`).join('')
}

const SAMPLE_BANNER = '<div class="sample-banner" role="note"><strong>Simulated data.</strong> Every number on this page comes from a simulator with invented vendors, plans and prices. It is a preview of the layout, not a measurement.</div>'

function page(template, { title, active, main, summary, sample, chartData = null }) {
  const footer = `<p>Built ${esc(summary.generated_at.replace('T', ' ').replace('Z', ' UTC'))} from ${summary.n_results} result file${summary.n_results === 1 ? '' : 's'}${summary.n_invalid ? ` (${summary.n_invalid} skipped as invalid)` : ''}. ${summary.repository ? `Source: <a href="https://github.com/${esc(summary.repository)}">${esc(summary.repository)}</a>.` : ''} ${esc(summary.disclosure)} It is published for audit.</p>`
  const data = chartData ? `<script type="application/json" id="chart-data">${JSON.stringify(chartData).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')}</script>` : ''
  const values = { title: esc(title), banner: sample ? SAMPLE_BANNER : '', nav: nav(active), main: main + data, footer }
  return template.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in values ? values[k] : m))
}

/** Labels and numbers for the charts. All text is made here; app.js only draws. */
function chartData(s) {
  const weekly = s.weekly.map(w => ({
    title: `${w.plan_name ?? w.plan_id}, ${w.account_id} (${w.surface})`,
    unit: `API dollars per 1% of the ${w.window_id} window`,
    points: w.points.map(p => ({
      x: p.week_start,
      lo: p.floor_usd_per_pp,
      hi: p.ceiling_usd_per_pp,
      est: p.usd_per_pp,
      err: isNum(p.usd_per_pp) && isNum(p.rel_error_1sigma) ? p.usd_per_pp * p.rel_error_1sigma : null,
      label: `Week of ${p.week_start}`,
      lines: [
        p.usd_per_pp != null ? `Pooled ${fmtPlusMinus(p.usd_per_pp, p.rel_error_1sigma, fmt.usd)}` : 'Pooled: not enough steps',
        p.n_priced_runs ? `Range ${fmtRange(p.floor_usd_per_pp, p.ceiling_usd_per_pp, fmt.usd)}` : 'Range: not priced',
        `${p.n_runs} run${p.n_runs === 1 ? '' : 's'}${p.runs_agree === false ? ', runs disagree' : ''}`,
      ],
    })),
  }))
  const tiers = s.tier_checks.map(t => ({
    label: `${t.plan_name} / ${t.base_plan_name} (${t.window_kind})`,
    lo: t.latest?.lo ?? null,
    hi: t.latest?.hi ?? null,
    est: t.pooled?.ratio ?? null,
    err: t.pooled && isNum(t.pooled.rel_error_1sigma) ? t.pooled.ratio * t.pooled.rel_error_1sigma : null,
    ref: t.claimed_multiple,
    ref_label: `claim ${fmt.claim(t.claimed_multiple)}`,
    lines: [
      `Claimed ${fmt.claim(t.claimed_multiple)}`,
      `Latest pair ${t.latest ? fmtRange(t.latest.lo, t.latest.hi, fmt.ratio) : 'no range'}`,
      t.pooled ? `Pooled ${fmtPlusMinus(t.pooled.ratio, t.pooled.rel_error_1sigma, fmt.ratio)}` : 'Pooled: not enough steps',
      VERDICT_SHORT[t.pooled?.verdict ?? t.verdict] ?? '',
    ],
  }))
  const multiples = s.plans
    .filter(r => r.value && r.cost_complete !== false && r.value.latest_multiple)
    .map(r => ({
      label: `${r.plan_name}, ${r.account_id} (${r.surface})`,
      lo: r.value.latest_multiple.lo,
      hi: r.value.latest_multiple.hi,
      est: r.value.pooled_multiple,
      err: isNum(r.value.pooled_multiple) && isNum(r.value.pooled_rel_error_1sigma) ? r.value.pooled_multiple * r.value.pooled_rel_error_1sigma : null,
      ref: 1,
      ref_label: 'price',
      lines: [
        `Latest run ${fmtRange(r.value.latest_multiple.lo, r.value.latest_multiple.hi, fmt.ratio)} (${fmt.date(r.latest_usable.started_at)})`,
        r.value.pooled_multiple != null ? `Pooled ${fmtPlusMinus(r.value.pooled_multiple, r.value.pooled_rel_error_1sigma, fmt.ratio)}` : 'Pooled: not enough steps',
        `Price ${fmt.price(r.price_usd_month)} a month`,
      ],
    }))
  return { weekly, tiers, multiples }
}

export function renderIndex(summary, template, { sample = false } = {}) {
  // The share of a plan that the fixed tasks use is the headline, so it comes first.
  const main = [sectionIntro(summary), sectionSuites(summary), sectionPlans(summary), sectionTiers(summary), sectionWeekly(summary), sectionRuns(summary), sectionReading(summary.disclosure)].join('\n')
  return page(template, { title: 'LLM subscription value benchmark', active: 'index.html', main, summary, sample, chartData: chartData(summary) })
}

export function renderDocPage(summary, template, { title, active, markdown, sourceName, repo, sample = false }) {
  const body = markdown != null ? renderMarkdown(markdown, { repo, docDir: 'docs' }) : `<h1>${esc(title)}</h1><p class="empty">This document (${esc(sourceName)}) does not exist yet.</p>`
  return page(template, { title: `${title}, LLM subscription value benchmark`, active, main: `<article class="doc">${body}</article>`, summary, sample })
}

// ---------------------------------------------------------------------------------------
// Build

// The site builder names no vendor (tests/neutrality.test.mjs checks that). The statement of
// who wrote the harness is therefore taken from the methodology document, where it is
// written in full, and the fallback says where to find it.
export const DISCLOSURE_FALLBACK = 'The harness was written with an AI model from one of the vendors this site measures. The audit list names it.'

export function findDisclosure(...docs) {
  for (const d of docs) {
    if (!d) continue
    const m = String(d).match(/The harness was written with [^.\n]+\./)
    if (m) return m[0]
  }
  return DISCLOSURE_FALLBACK
}

async function prepareOut(outDir) {
  if (await exists(outDir)) {
    const entries = await readdir(outDir)
    if (entries.length && !entries.includes(BUILD_MARKER)) {
      throw new Error(`${outDir} is not empty and was not made by this script; choose another --out`)
    }
    await rm(outDir, { recursive: true, force: true })
  }
  await mkdir(path.join(outDir, 'data', 'results'), { recursive: true })
  await writeFile(path.join(outDir, BUILD_MARKER), 'Made by scripts/build-site.mjs. The whole folder is replaced on the next build.\n')
  await writeFile(path.join(outDir, '.nojekyll'), '')
}

/**
 * Build the site.
 * @param {{out?: string, data?: string, repo?: string|null, docs?: string, strict?: boolean, sampleBanner?: boolean, now?: Date}} opts
 */
export async function buildSite(opts = {}) {
  const outDir = path.resolve(opts.out ?? path.join(REPO_ROOT, '_site'))
  const dataDir = path.resolve(opts.data ?? path.join(REPO_ROOT, 'data'))
  const docsDir = path.resolve(opts.docs ?? path.join(REPO_ROOT, 'docs'))
  const repo = opts.repo ?? process.env.GITHUB_REPOSITORY ?? null
  if (repo != null && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`--repo must look like owner/name, got "${repo}"`)

  const data = await loadData(dataDir)
  if (opts.strict && data.invalid.length) {
    throw new Error(`${data.invalid.length} result file(s) failed validation:\n${data.invalid.map(f => `  - ${f.file}: ${f.problems[0]}`).join('\n')}`)
  }
  const doc = async name => {
    const f = path.join(docsDir, name)
    return (await exists(f)) ? readFile(f, 'utf8') : null
  }
  const methodology = await doc('METHODOLOGY.md')
  const audit = await doc('AUDIT.md')
  const summary = buildSummary(data, { repo, dataDir, sample: opts.sampleBanner, now: opts.now, disclosure: findDisclosure(methodology, audit) })
  const template = await readFile(path.join(SITE_DIR, 'template.html'), 'utf8')

  await prepareOut(outDir)
  await writeFile(path.join(outDir, 'index.html'), renderIndex(summary, template, { sample: opts.sampleBanner }))
  await writeFile(path.join(outDir, 'methodology.html'), renderDocPage(summary, template, { title: 'Methodology', active: 'methodology.html', markdown: methodology, sourceName: 'docs/METHODOLOGY.md', repo, sample: opts.sampleBanner }))
  await writeFile(path.join(outDir, 'audit.html'), renderDocPage(summary, template, { title: 'Audit list', active: 'audit.html', markdown: audit, sourceName: 'docs/AUDIT.md', repo, sample: opts.sampleBanner }))
  for (const f of ['styles.css', 'app.js']) await copyFile(path.join(SITE_DIR, f), path.join(outDir, f))

  await writeFile(path.join(outDir, 'data', 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`)
  await copyFile(path.join(dataDir, 'pricing.json'), path.join(outDir, 'data', 'pricing.json'))
  await copyFile(path.join(dataDir, 'plans.json'), path.join(outDir, 'data', 'plans.json'))
  for (const r of data.results) {
    const dest = path.join(outDir, 'data', 'results', ...r.file.split('/'))
    await mkdir(path.dirname(dest), { recursive: true })
    await copyFile(r.abs, dest)
  }
  return { outDir, summary, invalid: data.invalid }
}

export function parseArgs(argv) {
  const o = { strict: false, sampleBanner: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`)
      return argv[++i]
    }
    if (a === '--out') o.out = next()
    else if (a === '--data') o.data = next()
    else if (a === '--repo') o.repo = next()
    else if (a === '--docs') o.docs = next()
    else if (a === '--strict') o.strict = true
    else if (a === '--sample-banner') o.sampleBanner = true
    else if (a === '--help' || a === '-h') o.help = true
    else throw new Error(`unknown option: ${a}`)
  }
  return o
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const o = parseArgs(process.argv.slice(2))
    if (o.help) {
      console.log('usage: node scripts/build-site.mjs [--out _site] [--data data] [--repo owner/name] [--docs docs] [--strict] [--sample-banner]')
    } else {
      const r = await buildSite(o)
      console.log(`Built ${r.outDir} from ${r.summary.n_results} result file(s).`)
      for (const f of r.invalid) console.log(`  skipped ${f.file}: ${f.problems[0]}`)
    }
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
}
