#!/usr/bin/env node
// Builds the static results site.
//
// usage: node scripts/build-site.mjs [--out _site] [--data data] [--repo owner/name]
//                                     [--docs docs] [--strict] [--sample-banner]
//
// Reads <data>/pricing.json, <data>/plans.json and every <data>/results/**/*.json, checks
// each file with shared/schema.mjs, and takes every figure from summarize() in
// shared/analyze.mjs. This file computes no estimate of its own. It sorts, formats and
// lays out.
//
// The pages are complete HTML. Every table and every chart is written here, so the pages
// work without JavaScript. site/app.js adds the theme switch and the chart tooltips.
// Nothing is loaded from another host, and the pages hold no inline script and no inline
// style.
//
// Every string that comes from a data file goes through esc() on its way into a page.
// Links are built from checked parts only (safeUrl, fileHref).
//
// An invalid result file is skipped and listed on the page. With --strict it fails the
// build. Invalid pricing or plans files always fail the build.
//
// Sample data (scripts/make-sample-data.mjs) is found by its marker file or by the note
// in a result. Every page then carries a sample banner. --sample-banner forces the banner.
//
// This file contains no vendor names and no vendor-specific branches.

import path from 'node:path'
import { readFile, writeFile, mkdir, readdir, rm, copyFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { validateResult, validatePricing, validatePlans } from '../shared/schema.mjs'
import { summarize, usable, sameCell, POOL_TARGET, CHANGE_ODDS, JOINT_ODDS, PERIODS_PER_MONTH } from '../shared/analyze.mjs'
import { findPrice } from '../shared/cost.mjs'
import { scrub } from '../shared/privacy.mjs'
import { FLAGS, flagInfo, flagPrefix } from '../shared/flags.mjs'
import { SUITE } from '../bench/workload/tasks.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SITE_DIR = path.join(REPO_ROOT, 'site')
const BUILD_MARKER = '.site-build'
const SITE_NAME = 'LLM subscription value benchmark'

// Every sample result starts its notes with this text, and the sample folder holds this
// file. The build looks for both.
export const SAMPLE_NOTE = 'SAMPLE DATA from a simulated plan. Not a measurement.'
export const SAMPLE_MARKER_FILE = 'sample.json'

// A range whose half width is above this share of its median is shown as a range with no
// point value: the median of such a range sits low (docs/METHODOLOGY.md).
export const WIDE_RANGE = 0.5

// The weight sensitivity of a figure is shown from this share on.
const WEIGHT_NOTE_FROM = 0.03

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

/** True when the data folder holds sample data: the marker file, or the note in a result. */
export async function isSampleData(dataDir, results) {
  if (await exists(path.join(dataDir, SAMPLE_MARKER_FILE))) return true
  return results.some(r => typeof r.result.notes === 'string' && r.result.notes.startsWith(SAMPLE_NOTE))
}

// ---------------------------------------------------------------------------------------
// Escaping and links

/** Escape text for HTML content and for a quoted attribute value. */
export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * An https link from a data file, parsed and written out again. Null for anything else.
 * The parser encodes quotes, angle brackets and spaces. It leaves a single quote as it is in
 * a path and in a fragment, so that one is encoded here.
 */
export function safeUrl(u) {
  if (typeof u !== 'string') return null
  let url
  try {
    url = new URL(u)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null
  return url.href.replace(/'/g, '%27')
}

/** A relative link to a result file: every part of the path is encoded on its own. */
const fileHref = file => `data/results/${String(file).split('/').map(encodeURIComponent).join('/')}`

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

// ---------------------------------------------------------------------------------------
// Formatting. Every number and every date on the pages goes through `fmt`.

const isNum = x => typeof x === 'number' && Number.isFinite(x)

// Three significant digits, with separators for thousands. Whole numbers above 999 keep
// all their digits.
function sig(x, digits = 3) {
  if (!isNum(x)) return null
  if (x === 0) return '0'
  const abs = Math.abs(x)
  const decimals = Math.min(6, Math.max(0, digits - 1 - Math.floor(Math.log10(abs))))
  return x.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
}

export const fmt = {
  num: x => sig(x, 3),
  pct: x => (isNum(x) ? `${sig(x, 3)}%` : null),
  ratio: x => (isNum(x) ? `${sig(x, 3)}x` : null),
  // Dollars: cents from one dollar on, whole dollars from one hundred on.
  usd: x => {
    if (!isNum(x)) return null
    const abs = Math.abs(x)
    if (abs >= 100) return `$${Math.round(x).toLocaleString('en-US')}`
    if (abs >= 1) return `$${x.toFixed(2)}`
    return `$${sig(x, 3)}`
  },
  // A plan price as the vendor writes it: $20, $12.50.
  price: x => (isNum(x) ? `$${x.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(x) ? 0 : 2, maximumFractionDigits: 2 })}` : null),
  int: x => (isNum(x) ? Math.round(x).toLocaleString('en-US') : null),
  // A stated multiple, as written: 5x, 1.25x.
  claim: x => (isNum(x) ? `${Number(x.toFixed(4))}x` : null),
  // Dates are UTC: 2026-12-14, and 2026-12-14 02:00 UTC.
  date: s => (typeof s === 'string' && s.length >= 10 ? s.slice(0, 10) : null),
  time: s => (typeof s === 'string' && s.length >= 16 ? `${s.slice(0, 10)} ${s.slice(11, 16)} UTC` : null),
  // An axis value: no trailing zeros.
  tick: x => (isNum(x) ? Number(x.toPrecision(6)).toLocaleString('en-US', { maximumFractionDigits: 6 }) : null),
}

/** True for a range {lo, median, hi} that is too wide for a point value. */
export function isWideRange(r) {
  return !!r && isNum(r.lo) && isNum(r.hi) && isNum(r.median) && r.median > 0 && (r.hi - r.lo) / (2 * r.median) > WIDE_RANGE
}

/**
 * A figure with its range: "2.31% (1.98% to 2.70%)". A wide range has no point value:
 * "1.20% to 4.90%". A range with one known end: "at least 12.0" or "at most 3.00%".
 * @param {{lo?: number|null, median?: number|null, hi?: number|null}|null} r
 * @param {(x: number) => string} f
 * @param {{wide?: boolean}} [opts]  `wide` forces or forbids the form with no point value
 * @returns {string|null}
 */
export function fmtRange(r, f, opts = {}) {
  if (!r) return null
  const lo = isNum(r.lo)
  const hi = isNum(r.hi)
  if (lo && hi && isNum(r.median)) {
    const wide = opts.wide ?? isWideRange(r)
    return wide ? `${f(r.lo)} to ${f(r.hi)}` : `${f(r.median)} (${f(r.lo)} to ${f(r.hi)})`
  }
  if (lo && hi) return `${f(r.lo)} to ${f(r.hi)}`
  if (lo) return `at least ${f(r.lo)}`
  if (hi) return `at most ${f(r.hi)}`
  return null
}

const plural = (n, one, many = `${one}s`) => `${fmt.int(n)} ${n === 1 ? one : many}`

function daysApart(d) {
  if (!isNum(d)) return null
  return d < 1 ? 'on the same day' : `${plural(Math.round(d), 'day')} apart`
}

const SURFACE_ORDER = { cli: 0, desktop: 1, ide: 2, web: 3 }
const SURFACE_WORDS = { cli: 'command line', desktop: 'desktop app', ide: 'editor extension', web: 'web app' }
const surfaceWord = s => SURFACE_WORDS[s] ?? s

const STATUS_WORDS = {
  ok: ['good', 'Completed'],
  partial: ['warning', 'Partial'],
  skipped_not_idle: ['info', 'Skipped: the account was in use'],
  skipped_near_limit: ['info', 'Skipped: close to a limit'],
  skipped_auth: ['info', 'Skipped: login or billing check failed'],
  error: ['critical', 'Error'],
}

const KIND_WORDS = { scheduled: 'scheduled', manual: 'manual', desktop_bracket: 'desktop bracket' }

// Each verdict of a tier check: a mark, a short label and one plain sentence.
export const TIER_VERDICTS = {
  below_claim: ['↓', 'Below the claim', 'The 99% range of the measured ratio lies under the claimed multiple.'],
  above_claim: ['↑', 'Above the claim', 'The 99% range of the measured ratio lies over the claimed multiple.'],
  consistent_with_claim: ['=', 'Consistent with the claim', 'The 95% range holds the claimed multiple, and its upper end is at most 1.5 times its lower end.'],
  not_yet_resolved: ['?', 'Not resolved yet', 'The range is too wide to say whether the claim holds.'],
  not_yet_bounded: ['?', 'Not bounded yet', 'One of the two plans has no estimate for this model on this window.'],
  inconsistent_run: ['-', 'Not judged', 'The readings of one of the two plans fit no single rate.'],
  no_common_cell: ['-', 'Not judged', 'The two plans ran no model at the same effort setting.'],
  base_has_no_such_window: ['-', 'Not judged', 'The runs of the base plan show no window of this kind.'],
  plan_has_no_such_window: ['-', 'Not judged', 'The runs of the plan show no window of this kind.'],
  no_unscoped_window: ['-', 'Not judged', 'The claim names no window, and the runs of the plan or of the base plan show only windows of one group of models.'],
}

// Each verdict of a surface check.
export const SURFACE_VERDICTS = {
  uses_more: ['↑', 'Uses more', 'The 99% range of the ratio lies above 1.'],
  uses_less: ['↓', 'Uses less', 'The 99% range of the ratio lies below 1.'],
  about_the_same: ['=', 'About the same', 'The 95% range holds 1, and its upper end is at most 1.5 times its lower end.'],
  not_yet_resolved: ['?', 'Not resolved yet', 'The range is too wide to say which surface uses more.'],
  not_yet_bounded: ['?', 'Not bounded yet', 'One of the two surfaces has no estimate for this model on this window.'],
  inconsistent_run: ['-', 'Not judged', 'The readings of one of the two surfaces fit no single rate.'],
  no_common_cell: ['-', 'Not judged', 'The two surfaces ran no model at the same effort setting.'],
  tasks_not_comparable: ['-', 'Not judged', 'The command-line runs give no figure for the same set of tasks.'],
}

// What became of a run in the pooled figure of one model on one window.
const ROLE_WORDS = {
  pooled: 'in the pooled figure',
  spare: 'agrees with the pooled figure and is not needed for it',
  odd: 'left out: it does not fit the runs around it',
  unfit: 'left out: its own readings fit no single rate',
  earlier: 'before the change',
  after: 'since a possible change: not in this figure',
  excluded: 'not pooled: see the flags of the run',
  outside: 'not in the pool',
}

const LEVEL_WORDS = { info: 'note', caution: 'read with care', excludes: 'run not pooled' }
const LEVEL_ICON = { info: 'i', caution: '!', excludes: '×' }

// ---------------------------------------------------------------------------------------
// Summary: the data behind every page. It is written to data/summary.json.

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
// A plain copy: what JSON keeps. It drops the working data that summarize() hides.
const plain = x => JSON.parse(JSON.stringify(x))

function slugify(s) {
  return String(s).toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section'
}

// The order of the series on every page: by vendor name, then by plan price, then by
// account label. It is the same rule for every vendor, and it is not a ranking.
function seriesOrder(a, b) {
  return (
    cmp(a.vendor, b.vendor) ||
    cmp(a.price_usd_month ?? Infinity, b.price_usd_month ?? Infinity) ||
    cmp(a.account_id, b.account_id) ||
    cmp(a.plan_id, b.plan_id) ||
    cmp(SURFACE_ORDER[a.surface] ?? 9, SURFACE_ORDER[b.surface] ?? 9) ||
    cmp(a.adapter, b.adapter) ||
    cmp(a.submitter, b.submitter)
  )
}

const cellOrder = (a, b) => cmp(a.model ?? '', b.model ?? '') || cmp(a.effort ?? '', b.effort ?? '')

// The runs of one series that hold a cell, each with its own estimate on the cell's main
// window and with what became of it in the pooled figure.
export function historyOf(rawSeries, cell) {
  const id = cell.main_window_id
  const out = { model: cell.model, effort: cell.effort, window_id: id, points: [] }
  if (!id) return out
  const w = cell.windows[id]
  const since = w.change?.since ?? w.cut_at ?? null
  // The figure is from the runs before a possible change: the runs since are not in it.
  const later = w.pending_change ?? w.lone_change ?? null
  for (const a of rawSeries.runs) {
    const c = a.cells.find(k => sameCell(k, cell))
    const e = c ? c.windows[id] : null
    if (!e) continue
    let role = 'outside'
    if (w.run_ids.includes(a.run_id)) role = 'pooled'
    else if (w.spare_run_ids.includes(a.run_id)) role = 'spare'
    else if (w.unfit_run_ids.includes(a.run_id)) role = 'unfit'
    else if (!usable(a)) role = 'excluded'
    else if (since && a.started_at < since) role = 'earlier'
    else if (w.dropped_run_ids.includes(a.run_id)) role = 'odd'
    else if (later && a.started_at >= later) role = 'after'
    out.points.push({
      run_id: a.run_id,
      at: a.started_at,
      status: e.status,
      pp_per_suite: e.pp_per_suite ?? null,
      pp_per_suite_max: e.pp_per_suite_max ?? null,
      rel_half_width: e.rel_half_width ?? null,
      role,
    })
  }
  return out
}

/**
 * Build the summary from loaded data.
 * @param {{pricing: object, plans: object, results: object[], invalid: object[]}} data
 * @param {{repo?: string|null, sample?: boolean, now?: Date, disclosure?: string}} [opts]
 */
export function buildSummary(data, opts = {}) {
  const now = opts.now ?? new Date()
  const sample = !!opts.sample
  const repo = opts.repo ?? null
  const s = summarize(data.results.map(r => r.result), data.pricing, data.plans)
  const fileOf = new Map(data.results.map(r => [r.result.run_id, r.file]))
  const notesOf = new Map(data.results.map(r => [r.result.run_id, r.result.notes ?? null]))
  const planById = new Map(data.plans.plans.map(p => [p.id, p]))
  const planName = id => planById.get(id)?.name ?? null
  const planPrice = id => planById.get(id)?.price_usd_month ?? Infinity

  const series = s.series
    .map(x => {
      const plan = planById.get(x.plan_id) ?? null
      const latest = x.runs.find(r => r.run_id === x.latest_run_id) ?? null
      const cells = [...x.cells].sort(cellOrder)
      return {
        id: '',
        key: x.key,
        submitter: x.submitter,
        account_id: x.account_id,
        vendor: x.vendor,
        adapter: x.adapter,
        surface: x.surface,
        plan_id: x.plan_id,
        plan_known: x.plan_known,
        plan_name: plan ? plan.name : null,
        plan_source_url: plan ? plan.source_url : null,
        price_usd_month: x.price_usd_month,
        n_runs: x.runs.length,
        n_usable: x.runs.filter(usable).length,
        run_ids: x.runs.map(r => r.run_id),
        latest_run_id: x.latest_run_id,
        latest_run_at: latest ? latest.started_at : null,
        // The tasks that one suite of this series holds. A desktop series runs fewer.
        suite_tasks: latest ? latest.suite : [],
        pool_run_ids: x.pool_run_ids,
        main_window: x.main_window,
        cells: plain(cells),
        multiple_range: x.multiple_range,
        history: cells.map(c => historyOf(x, c)),
      }
    })
    .sort(seriesOrder)
  const used = new Set()
  for (const x of series) {
    let id = slugify([x.vendor, x.plan_id, x.account_id, x.surface].join('-'))
    while (used.has(id)) id += '-x'
    used.add(id)
    x.id = id
  }

  const inPool = new Set(s.series.flatMap(x => x.pool_run_ids))
  const runs = s.series
    .flatMap(x => x.runs)
    .map(a => {
      const file = fileOf.get(a.run_id)
      return {
        run_id: a.run_id,
        file,
        kind: a.kind,
        status: a.status,
        status_detail: a.status_detail,
        started_at: a.started_at,
        finished_at: a.finished_at,
        submitter: a.submitter,
        account_id: a.account.id,
        vendor: a.account.vendor,
        plan_id: a.account.plan,
        plan_name: planName(a.account.plan),
        adapter: a.harness.adapter,
        surface: a.harness.surface,
        harness_version: a.harness.version ?? null,
        os: a.harness.os,
        bench_version: a.harness.bench_version,
        protocol_version: a.protocol_version,
        suite: a.suite,
        flags: a.flags,
        n_units: a.n_units,
        n_meter_requests: a.n_meter_requests,
        n_readings: a.n_readings,
        usable: usable(a),
        in_pool: inPool.has(a.run_id),
        cells: a.cells.map(c => ({ model: c.model, effort: c.effort, n_units: c.n_units })),
        // API list price of all tokens of the run. Null when a model has no price row.
        api_list_usd: a.cost.complete ? a.cost.usd : null,
        tokens: a.cost.tokens,
        notes: notesOf.get(a.run_id) ?? null,
        links: {
          local: fileHref(file),
          // The file in the repository. Sample files are not in it.
          repo: repo && !sample ? `https://github.com/${repo}/blob/HEAD/${fileHref(file)}` : null,
        },
      }
    })
    .sort((a, b) => cmp(b.started_at, a.started_at) || cmp(a.run_id, b.run_id))

  const tierOrder = (a, b) =>
    cmp(a.vendor, b.vendor) ||
    cmp(planPrice(a.plan_id), planPrice(b.plan_id)) ||
    cmp(a.plan_id, b.plan_id) ||
    cmp(a.base_plan_id, b.base_plan_id) ||
    cmp(a.claimed_multiple, b.claimed_multiple) ||
    cmp(a.submitter, b.submitter) ||
    cmp(a.account_id, b.account_id) ||
    cmp(a.base_account_id, b.base_account_id) ||
    cmp(a.adapter, b.adapter) ||
    cmp(SURFACE_ORDER[a.surface] ?? 9, SURFACE_ORDER[b.surface] ?? 9) ||
    cmp(a.window_kind, b.window_kind) ||
    cellOrder(a, b)
  // The window kind that the claim itself names. A claim that names none is checked on
  // every kind of window that the runs show.
  const claimKind = t => {
    const claims = planById.get(t.plan_id)?.claims ?? []
    const c = claims.find(k => k.relative_to === t.base_plan_id && k.multiple === t.claimed_multiple && k.quote === t.claim_quote && (k.window_kind === t.window_kind || k.window_kind === 'unspecified'))
    return c ? c.window_kind : t.window_kind
  }
  const tierChecks = s.tier_checks.map(t => ({ ...t, claim_window_kind: claimKind(t), plan_name: planName(t.plan_id), base_plan_name: planName(t.base_plan_id) })).sort(tierOrder)

  // Claims in plans.json that no pair of series can check yet.
  const claimsNotMeasured = []
  for (const plan of data.plans.plans) {
    for (const claim of plan.claims || []) {
      if (claim.relative_to === plan.id) continue
      const checked = tierChecks.some(t => t.plan_id === plan.id && t.base_plan_id === claim.relative_to && t.claimed_multiple === claim.multiple && t.claim_quote === claim.quote && (claim.window_kind === 'unspecified' || t.window_kind === claim.window_kind))
      if (checked) continue
      const mine = series.filter(x => x.plan_id === plan.id && x.latest_run_id)
      const base = series.filter(x => x.plan_id === claim.relative_to && x.latest_run_id)
      let reason = 'no usable run on these two plans from one submitter through the same harness and surface'
      if (!mine.length && !base.length) reason = 'no usable run on either plan'
      else if (!mine.length) reason = 'no usable run on this plan'
      else if (!base.length) reason = 'no usable run on the base plan'
      claimsNotMeasured.push({
        vendor: plan.vendor,
        plan_id: plan.id,
        plan_name: plan.name,
        base_plan_id: claim.relative_to,
        base_plan_name: planName(claim.relative_to),
        window_kind: claim.window_kind,
        claimed_multiple: claim.multiple,
        claim_quote: claim.quote,
        claim_source_url: claim.source_url,
        reason,
      })
    }
  }
  claimsNotMeasured.sort((a, b) => cmp(a.vendor, b.vendor) || cmp(planPrice(a.plan_id), planPrice(b.plan_id)) || cmp(a.plan_id, b.plan_id) || cmp(a.window_kind, b.window_kind))

  const surfaceChecks = s.surface_checks
    .map(c => ({ ...c, plan_name: planName(c.plan_id) }))
    .sort(
      (a, b) =>
        cmp(a.vendor, b.vendor) ||
        cmp(planPrice(a.plan_id), planPrice(b.plan_id)) ||
        cmp(a.account_id, b.account_id) ||
        cmp(a.submitter, b.submitter) ||
        cmp(a.surface, b.surface) ||
        cmp(a.adapter, b.adapter) ||
        cellOrder(a, b) ||
        cmp(a.window_id ?? '', b.window_id ?? ''),
    )

  // What the data files cover. A vendor with no row has none because nobody has entered
  // one. The page says so, so that a gap in these files does not look like a fault of a
  // vendor or of a run.
  const uniq = list => [...new Set(list)].sort()
  const priceVendors = uniq(data.pricing.models.map(m => m.vendor))
  const planVendors = uniq(data.plans.plans.map(p => p.vendor))
  const claimVendors = uniq(data.plans.plans.filter(p => (p.claims || []).length).map(p => p.vendor))
  const measuredVendors = uniq(runs.map(r => r.vendor))
  const unpriced = new Map()
  for (const x of s.series) {
    for (const a of x.runs) {
      for (const model of Object.keys(a.usage_by_model)) {
        if (!findPrice(data.pricing, a.account.vendor, model, a.started_at)) unpriced.set(`${a.account.vendor}\u0000${model}`, { vendor: a.account.vendor, model })
      }
    }
  }
  const coverage = {
    price_vendors: priceVendors,
    n_price_rows: data.pricing.models.length,
    plan_vendors: planVendors,
    n_plan_rows: data.plans.plans.length,
    claim_vendors: claimVendors,
    n_claims: data.plans.plans.reduce((n, p) => n + (p.claims || []).length, 0),
    measured_vendors: measuredVendors,
    measured_without_price_rows: measuredVendors.filter(v => !priceVendors.includes(v)),
    measured_without_plan_rows: measuredVendors.filter(v => !planVendors.includes(v)),
    unpriced_models: [...unpriced.values()].sort((a, b) => cmp(a.vendor, b.vendor) || cmp(a.model, b.model)),
    plans_without_row: uniq(series.filter(x => !x.plan_known).map(x => x.plan_id)),
  }

  const flagCount = id => runs.filter(r => r.flags.some(f => flagPrefix(f) === id)).length
  const known = new Set(FLAGS.map(f => f.id))

  return {
    site_summary_version: 2,
    generated_at: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    sample,
    repository: repo,
    disclosure: opts.disclosure ?? DISCLOSURE_FALLBACK,
    suite_tasks: SUITE,
    protocol_versions: uniq(runs.map(r => r.protocol_version)),
    first_run_at: runs.length ? runs[runs.length - 1].started_at : null,
    last_run_at: runs.length ? runs[0].started_at : null,
    n_results: s.n_results,
    n_usable: runs.filter(r => r.usable).length,
    n_invalid: data.invalid.length,
    // The problem text can quote a value of the file, so it is scrubbed like any free text.
    invalid_files: data.invalid.map(f => ({ file: f.file, problems: f.problems.map(p => scrub(p)) })),
    n_series: series.length,
    coverage,
    series,
    tier_checks: tierChecks,
    claims_not_measured: claimsNotMeasured,
    surface_checks: surfaceChecks,
    runs,
    flags: FLAGS.map(f => ({ ...f, n_runs: flagCount(f.id) })),
    unknown_flags: uniq(runs.flatMap(r => r.flags.map(flagPrefix)).filter(id => !known.has(id))),
  }
}

// ---------------------------------------------------------------------------------------
// Markdown (a small subset: headings, paragraphs, lists, code, tables, quotes, links)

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
// Page parts

const muted = text => `<span class="muted">${esc(text)}</span>`
const code = text => `<code>${esc(text)}</code>`

/**
 * A table. `head` holds plain text. Each row is a list of HTML strings, and its first
 * cell is the row header. Every cell carries its column name, so that a narrow screen can
 * show each row as a list.
 */
function table(head, rows, { caption = '', cls = '' } = {}) {
  const th = head.map(h => `<th scope="col">${esc(h)}</th>`).join('')
  const body = rows
    .map(r => `<tr>${r.map((c, i) => (i === 0 ? `<th scope="row" data-label="${esc(head[i])}"><div class="cell">${c}</div></th>` : `<td data-label="${esc(head[i])}"><div class="cell">${c}</div></td>`)).join('')}</tr>`)
    .join('\n')
  return `<div class="table-wrap"><table class="stack${cls ? ` ${cls}` : ''}">${caption ? `<caption>${caption}</caption>` : ''}<thead><tr>${th}</tr></thead><tbody>\n${body}\n</tbody></table></div>`
}

function cellLabel(c) {
  if (!c.model) return muted('none')
  return `<span class="model">${esc(c.model)}</span> <span class="sub">${c.effort ? `effort ${esc(c.effort)}` : 'effort not set'}</span>`
}

const cellText = c => (c.effort ? `${c.model}, effort ${c.effort}` : `${c.model}`)

/** "weekly window" or "weekly window, scope <scope>". */
function windowText(w) {
  if (!w) return 'no window'
  const kind = w.kind === 'other' ? 'other' : w.kind
  return `${kind} window${w.scope ? `, scope ${w.scope}` : ''}`
}

const planLabel = x => x.plan_name ?? x.plan_id

/** The heading of one series and the line that says which account and harness it is. */
function seriesHead(x, prefix) {
  const price = x.plan_known ? (x.price_usd_month > 0 ? `${fmt.price(x.price_usd_month)} a month` : 'no price') : 'no plan row'
  const bits = [
    `account ${code(x.account_id)}`,
    esc(surfaceWord(x.surface)),
    `harness ${code(x.adapter)}`,
    `submitter ${code(x.submitter)}`,
    `plan price: ${esc(price)}`,
  ]
  return `<h3 id="${prefix}-${x.id}">${esc(planLabel(x))} <span class="tag">${esc(x.vendor)}</span></h3>\n<p class="meta">${bits.join(', ')}</p>`
}

/** One line of plain text that names a series. */
const seriesText = x => `${planLabel(x)} (${x.vendor}), account ${x.account_id}, ${surfaceWord(x.surface)}`

const isWide = e => !!e && isNum(e.rel_half_width) && e.rel_half_width > WIDE_RANGE

/**
 * The share of a window that one suite uses, as text, from a pooled figure or from the
 * figure of one run. `kind` says which form the text has.
 */
function useFigure(e, unit = 'percent') {
  const f = unit === 'percent' ? fmt.pct : x => `${fmt.num(x)} units`
  if (!e) return { kind: 'none', text: 'no estimate yet' }
  if (e.status === 'inconsistent') return { kind: 'inconsistent', text: 'no estimate: the readings fit no single rate' }
  if (e.status === 'estimate' && e.pp_per_suite) {
    const wide = isWide(e)
    return { kind: wide ? 'wide' : 'estimate', text: fmtRange(e.pp_per_suite, f, { wide }) }
  }
  if (e.status !== 'none' && isNum(e.pp_per_suite_max) && e.pp_per_suite_max > 0) return { kind: 'upper', text: `at most ${f(e.pp_per_suite_max)}` }
  return { kind: 'none', text: 'no estimate yet' }
}

// Why a cell has no dollar figure. Null when it has one.
function priceGap(c) {
  if (c.suite.usd != null) return null
  if (!c.suite.complete) return 'not every task of the suite has finished'
  if (c.suite.tokens == null) return 'no token report'
  return 'no price row'
}

// Why a figure that follows from the rate is missing, in the words of the page.
function whyMissing(x, c, w, need) {
  const price = need === 'usd' || need === 'multiple'
  if (price && priceGap(c)) return priceGap(c)
  if (!w) return 'no estimate yet'
  if (w.status === 'inconsistent') return 'no estimate: the readings fit no single rate'
  if (w.unit !== 'percent') return 'not converted: the window does not count in percent'
  if (!w.pp_per_suite && !(w.pp_per_suite_max > 0)) return 'no estimate yet'
  if (need === 'window') return 'no estimate yet'
  if (!w.value || w.value.periods_per_month == null) return `not converted: a ${w.kind} window has no fixed number in a month`
  if (need === 'plan' || need === 'multiple') {
    if (!x.plan_known) return 'no plan row'
    if (!(x.price_usd_month > 0)) return 'the plan has no price'
  }
  return 'no estimate yet'
}

function figureCell(x, c, w, key, f, need) {
  const r = w && w.value ? w.value[key] : null
  const text = fmtRange(r, f, { wide: isWide(w) })
  return text ? esc(text) : muted(whyMissing(x, c, w, need))
}

function mark(level, label, text = '') {
  return `<li><span class="mark mark-${level}"><span class="mark-icon" aria-hidden="true">${LEVEL_ICON[level]}</span>${esc(label)}</span>${text ? ` ${esc(text)}` : ''}</li>`
}

// Said wherever the page shows a possible change.
const possibleChangeNote = (which = 'this') => `A run that differs can also be usage from outside the benchmark during that run. The next run with a narrow range for ${which} model settles it.`
const POSSIBLE_CHANGE_NOTE = possibleChangeNote()

// The notes of one pooled figure: what a reader must know before using it.
function windowMarks(x, c, w, { main = false, runAt = {}, runFlags = {} } = {}) {
  const out = []
  if (main && !c.in_latest_run) out.push(mark('info', 'Not in the latest run', `The last run with this model started on ${fmt.date(c.last_run_at)}.`))
  if (main && c.axis === 'suites') out.push(mark('info', 'Work counted in whole suites', 'A unit had no token report.'))
  if (main && !c.suite.complete) out.push(mark('info', 'Suite not complete', 'Not every task of the suite has finished for this model.'))
  if (!w) return out
  const unit = w.unit === 'percent' ? fmt.pct : fmt.num
  const fig = useFigure(w, w.unit)
  if (fig.kind === 'upper') out.push(mark('info', 'Upper bound only', 'The display did not move by a full step during this work, so only "at most" is known.'))
  if (fig.kind === 'wide') out.push(mark('info', 'Wide range', 'No point value is shown: the median of a wide range sits low.'))
  if (fig.kind === 'inconsistent') out.push(mark('caution', 'Readings fit no rate', 'Usage from outside the benchmark during the run is the usual cause.'))
  if (w.lag_allowed) out.push(mark('info', 'Display trails the work', 'In a run of this series the display rose with no task between two readings, so the range allows for a late display.'))
  const ch = w.change
  if (ch) {
    const size = ch.ratio ? `The new rate is ${fmtRange(ch.ratio, fmt.num)} times the earlier one.` : 'The runs do not bound the size of the change.'
    const earlier = ch.earlier_pp_per_suite ? ` Earlier figure: ${fmtRange(ch.earlier_pp_per_suite, unit)}.` : ''
    const odds = !w.rate_changed && isNum(ch.odds) ? ` The odds for a change are about ${fmt.num(ch.odds)} to 1.` : ''
    // A change is "possible" until it meets the clear rule of the reading guide.
    // The page says what else it can be wherever it shows one.
    const note = w.rate_changed ? (w.n_runs + w.spare_run_ids.length <= 1 ? ' This model has one run since the change.' : '') : ` ${POSSIBLE_CHANGE_NOTE}`
    const label = w.rate_changed ? `Rate changed since ${fmt.date(ch.since)}` : `Possible change since ${fmt.date(ch.since)}`
    out.push(mark('caution', label, `${size}${earlier}${odds} Runs from before are left out.${note}`))
  }
  if (w.cut_at && !(ch && ch.since >= w.cut_at)) out.push(mark('caution', `Runs before ${fmt.date(w.cut_at)} left out`, 'The models of this plan together show a change of rate on this window from that time.'))
  if (w.predates_change) out.push(mark('caution', `Figure predates a rate change of ${fmt.date(w.predates_change)}`, 'The models of this plan together show the change, and this model has no run since.'))
  // A possible change that the models of the series show together, where the runs since
  // it give this model no useful range. The figure is from the runs before that date.
  if (w.pending_change && w.pending_change !== w.predates_change) {
    out.push(mark('caution', `Figure from before a possible change of ${fmt.date(w.pending_change)}`, `The models of this plan together show a possible change of rate on this window from that date. The runs since then give this model no useful range, so this figure is from the runs before it. ${POSSIBLE_CHANGE_NOTE}`))
  }
  // A possible rise of this model that the series did not place, where the models of the
  // series together favour no change. The figure is from the runs before that date.
  if (w.lone_change) {
    out.push(mark('caution', `Figure from before ${fmt.date(w.lone_change)}`, 'The runs of this model since then show a higher rate, and the models of this plan together favour no change at that time or later. A change of the allowance of a plan moves every model, so usage from outside the benchmark during a run is the likely cause. This figure is from the runs before that date. A vendor can also change the rate of one model: when three runs or more of this model carry the new rate, the page reports the change.'))
  }
  // A run that was left out and is older than the change belongs to the earlier rate. It
  // is not an odd run.
  const since = ch ? ch.since : w.cut_at
  const odd = w.dropped_run_ids.filter(id => !since || (runAt[id] ?? '') >= since).length
  const before = w.dropped_run_ids.length - odd
  const parts = []
  const unfit = w.unfit_run_ids.length
  if (odd) parts.push(`${plural(odd, 'odd run')}: ${odd === 1 ? 'it does' : 'they do'} not fit the runs around ${odd === 1 ? 'it' : 'them'}.`)
  if (before) parts.push(`${plural(before, 'run')} from before the change: ${before === 1 ? 'it is' : 'they are'} in neither figure.`)
  if (unfit) parts.push(`${plural(unfit, 'unfit run')}: ${unfit === 1 ? 'its own readings fit' : 'the readings of each fit'} no single rate.`)
  if (parts.length) out.push(mark('caution', 'Runs left out', parts.join(' ')))
  if (main && c.weight_sensitivity_unfit) {
    out.push(mark('caution', 'Token weights do not all fit', 'Under another token weighting, the readings fit no single rate, so this figure may depend on how the meter weighs token classes.'))
  }
  if (main && isNum(c.weight_sensitivity) && c.weight_sensitivity > WEIGHT_NOTE_FROM) out.push(mark('info', 'Depends on the token weights', `Other token weights move this figure by up to ${fmt.pct(c.weight_sensitivity * 100)}.`))
  // Surface caution-level run flags carried by the runs actually pooled into this figure,
  // so environment or isolation cautions are visible next to the headline numbers.
  if (main && Array.isArray(w.run_ids) && w.run_ids.length) {
    const seen = new Set()
    for (const id of w.run_ids) {
      for (const f of runFlags[id] ?? []) {
        const info = flagInfo(f)
        if (info.level !== 'caution' || info.id === 'inconsistent' || seen.has(info.id)) continue
        seen.add(info.id)
        out.push(mark('caution', info.label, info.text))
      }
    }
  }
  return out
}

const marksList = marks => (marks.length ? `<ul class="marks">${marks.join('')}</ul>` : muted('none'))

const pooledCount = (c, w) => (w ? `${fmt.int(w.n_runs)} of ${fmt.int(c.n_runs)}` : muted('none'))

function nav(active) {
  const items = [
    ['index.html', 'Results'],
    ['methodology.html', 'Methodology'],
    ['audit.html', 'Audit guide'],
  ]
  return items.map(([href, label]) => `<a href="${href}"${href === active ? ' aria-current="page"' : ''}>${label}</a>`).join('')
}

const SECTIONS = [
  ['method', 'Method in brief'],
  ['usage', 'Plan usage'],
  ['tiers', 'Plan multipliers'],
  ['surfaces', 'Desktop app against the command line'],
  ['value', 'Value at API list prices'],
  ['history', 'History'],
  ['runs', 'Runs'],
  ['guide', 'Reading guide'],
  ['flags', 'Flags'],
]
const sectionTitle = id => SECTIONS.find(s => s[0] === id)[1]
const sectionOpen = id => `<section id="${id}" aria-labelledby="${id}-h">\n<h2 id="${id}-h">${sectionTitle(id)}</h2>`

// ---------------------------------------------------------------------------------------
// Sections of the results page

function sectionAbout(S) {
  const facts = [
    ['Built', fmt.time(S.generated_at)],
    ['Result files', `${fmt.int(S.n_results)}${S.n_invalid ? `, and ${fmt.int(S.n_invalid)} that failed validation` : ''}`],
    ['Usable runs', fmt.int(S.n_usable)],
    ['Plan series', fmt.int(S.n_series)],
    ['First and last run', S.n_results ? `${fmt.date(S.first_run_at)} to ${fmt.date(S.last_run_at)}` : 'none'],
  ]
  const cov = S.coverage
  const vendors = (list, none) => (list.length ? list.map(v => code(v)).join(', ') : none)
  const coverage = [
    `The file ${code('data/pricing.json')} holds API list prices for ${plural(cov.n_price_rows, 'model')} of these vendors: ${vendors(cov.price_vendors, 'none')}.`,
    `The file ${code('data/plans.json')} holds ${plural(cov.n_plan_rows, 'plan')} of these vendors: ${vendors(cov.plan_vendors, 'none')}.`,
    `It holds ${plural(cov.n_claims, 'claim')} about plan multiples, of these vendors: ${vendors(cov.claim_vendors, 'none')}.`,
  ]
  if (cov.measured_without_price_rows.length) coverage.push(`Measured with no price row: ${vendors(cov.measured_without_price_rows)}.`)
  if (cov.plans_without_row.length) coverage.push(`Measured with no plan row: ${vendors(cov.plans_without_row)}.`)
  coverage.push('A vendor that is not in a list has no row there because nobody has entered one yet. That is a gap in the data files of this benchmark. It is not a fault of a vendor or of a run.')

  const links = [
    '<a href="methodology.html">Methodology</a>',
    '<a href="audit.html">Audit guide</a>',
    S.n_results ? '<a href="#runs">Raw result files, one link for each run</a>' : null,
    S.repository && !S.sample ? `<a href="https://github.com/${esc(S.repository)}/tree/HEAD/data/results">Result files in the repository</a>` : null,
    '<a href="data/summary.json">All figures of this page as JSON</a>',
    '<a href="data/pricing.json">Price rows</a>',
    '<a href="data/plans.json">Plan rows</a>',
  ].filter(Boolean)

  const empty = S.n_results
    ? ''
    : '<p class="empty">No published run exists yet. The sections below fill when the first result file is merged. The method, the reading guide and the list of flags are complete.</p>\n'
  return `<section id="about" aria-labelledby="about-h">
<h1 id="about-h">${SITE_NAME}</h1>
<p class="lede">This benchmark runs a fixed set of coding tasks on a subscription plan and reads the usage meter of the plan between the tasks. It reports the share of a usage window that one set of tasks uses, with a 95% range.</p>
${empty}<dl class="facts">
${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('\n')}
</dl>
<ul class="links">
${links.map(l => `<li>${l}</li>`).join('\n')}
</ul>
<h2 id="coverage-h" class="minor">Data coverage</h2>
<p>${coverage.join(' ')}</p>
<p class="note">${esc(S.disclosure)}</p>
<nav class="toc" aria-label="Sections of this page">
<ul>
${SECTIONS.map(([id, title]) => `<li><a href="#${id}">${title}</a></li>`).join('\n')}
</ul>
</nav>
</section>`
}

function sectionMethod(S) {
  const tasks = S.suite_tasks
  return `${sectionOpen('method')}
<p>One suite is the ${plural(tasks.length, 'task')} of the benchmark: ${tasks.map(t => code(t)).join(', ')}. A run repeats the suite with one model at one effort setting and reads the usage meter between the tasks. The meter is the one that the vendor's own tool shows for the plan.</p>
<p>A meter display moves in steps. One run can therefore only bound the rate, and several runs of one series give a narrower range. A series is one account on one plan through one harness and one surface, from one submitter. No figure mixes two submitters.</p>
<p>Each result file holds every reading and every token count. Anyone can compute the figures of this page again from those files. The <a href="methodology.html">methodology</a> has the details, and the <a href="audit.html">audit guide</a> says how to check them.</p>
</section>`
}

function usageRows(x, other, runAt, runFlags) {
  const rows = []
  for (const c of x.cells) {
    const ids = Object.keys(c.windows).filter(id => (other ? id !== c.main_window_id : id === c.main_window_id)).sort()
    if (!other && !ids.length) ids.push(null)
    for (const id of ids) {
      const w = id ? c.windows[id] : null
      const fig = useFigure(w, w ? w.unit : 'percent')
      const use = w ? `${fig.kind === 'none' || fig.kind === 'inconsistent' ? muted(fig.text) : esc(fig.text)}<span class="sub">of the ${esc(windowText(w))}${other ? ` (${code(id)})` : ''}</span>` : muted('no estimate yet')
      rows.push([
        cellLabel(c),
        use,
        figureCell(x, c, w, 'suites_per_window', fmt.num, 'window'),
        figureCell(x, c, w, 'suites_per_month', fmt.num, 'month'),
        figureCell(x, c, w, 'suites_per_plan_usd', fmt.num, 'plan'),
        pooledCount(c, w),
        other ? null : esc(fmt.date(c.last_run_at)),
        marksList(windowMarks(x, c, w, { main: !other, runAt, runFlags })),
      ].filter(v => v !== null))
    }
  }
  return rows
}

// A series whose suite is not the standard suite says so: its figures are for fewer tasks.
function suiteNote(x, S) {
  const std = S.suite_tasks
  const same = x.suite_tasks.length === std.length && x.suite_tasks.every((t, i) => t === std[i])
  if (same || !x.suite_tasks.length) return ''
  return `<p class="note">One suite of this series holds ${plural(x.suite_tasks.length, 'task')}: ${x.suite_tasks.map(t => code(t)).join(', ')}. Its figures are for that work, and they do not compare with a series that runs the full suite. The section on the desktop app compares the same tasks on both surfaces.</p>`
}

function sectionUsage(S) {
  const head = ['Model and effort', 'One suite uses', 'Suites in one window', 'Suites in one month', 'Suites for one plan dollar', 'Runs pooled', 'Last run', 'Notes']
  // The start time and flags of each run, for the notes of a pooled figure.
  const runAt = Object.fromEntries(S.runs.map(r => [r.run_id, r.started_at]))
  const runFlags = Object.fromEntries(S.runs.map(r => [r.run_id, r.flags ?? []]))
  const blocks = S.series.map(x => {
    const top = `<article class="series">\n${seriesHead(x, 'usage')}`
    if (!x.latest_run_id) {
      return `${top}\n<p class="empty">No usable run yet. ${plural(x.n_runs, 'run')} of this series ${x.n_runs === 1 ? 'was' : 'were'} skipped, failed or not billed to the plan. The <a href="#runs">run list</a> says why.</p>\n</article>`
    }
    const mw = x.main_window
    const main = mw
      ? `Main window: ${esc(windowText(mw))}, display step ${esc(mw.unit === 'percent' ? `${fmt.tick(mw.step_pp)}%` : fmt.tick(mw.step_pp))}.`
      : 'The runs show no usage window.'
    const counts = `${plural(x.n_runs, 'run')}, ${fmt.int(x.n_usable)} usable. Last usable run: ${esc(fmt.date(x.latest_run_at))}.`
    const others = usageRows(x, true, runAt, runFlags)
    const more = others.length
      ? `<details class="more"><summary>Other windows of this series (${fmt.int(others.length)})</summary>\n${table(head.filter(h => h !== 'Last run'), others)}\n</details>`
      : ''
    return `${top}\n<p class="meta">${main} ${counts}</p>\n${suiteNote(x, S)}${table(head, usageRows(x, false, runAt, runFlags), { cls: 'usage' })}\n${more}\n</article>`
  })
  const body = S.series.length
    ? blocks.join('\n')
    : '<p class="empty">No run yet. Each plan series gets a table here: one row for each model and effort setting.</p>'
  return `${sectionOpen('usage')}
<p>Each row is one model at one effort setting on one plan. The first figure is the share of the main usage window that one suite uses. The value in brackets is its 95% range. The next three figures follow from it: the number of suites that fit in one window, in one month and in one dollar of the plan price. Those three use no API price.</p>
<p>The series are in order of vendor name, then plan price, then account label. The order is not a ranking.</p>
<p>The page reports a rate change only when the difference is clear, by the rule under "A rate change" in the reading guide. A weaker sign is a possible change. ${esc(possibleChangeNote('that'))}</p>
${body}
</section>`
}

function verdictCell(words, row) {
  const [icon, label, text] = words[row.verdict] ?? ['?', row.verdict, '']
  const agree = row.runs_agree === false ? ' On one side, a run was left out of the pooled figure or the runs show a change of rate.' : ''
  return `<span class="verdict"><span class="verdict-icon" aria-hidden="true">${icon}</span>${esc(label)}</span> ${esc(text)}${esc(agree)}`
}

const ratioCell = r => {
  const text = fmtRange(r, fmt.ratio)
  return text ? esc(text) : muted('no ratio yet')
}

function sourceLink(url, text = 'source') {
  const href = safeUrl(url)
  return href ? `<a href="${esc(href)}" rel="noopener noreferrer">${esc(text)}</a>` : muted('no valid source link')
}

function claimLine(c) {
  const kind = c.window_kind === 'unspecified' ? 'no window named' : `${c.window_kind} window`
  return `Claim: ${esc(fmt.claim(c.claimed_multiple))} the usage of ${esc(c.base_plan_name ?? c.base_plan_id)} (${esc(kind)}). The vendor's words: <q>${esc(c.claim_quote)}</q> (${sourceLink(c.claim_source_url)}).`
}

function sectionTiers(S) {
  // One block for each claim and pair of series.
  const groups = new Map()
  for (const t of S.tier_checks) {
    const key = [t.plan_id, t.base_plan_id, t.claimed_multiple, t.claim_window_kind, t.claim_quote, t.submitter, t.account_id, t.base_account_id, t.adapter, t.surface].join('\u0000')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(t)
  }
  const head = ['Window', 'Model and effort', 'Measured ratio', 'Runs pooled (plan, base plan)', 'Verdict']
  const blocks = [...groups.values()].map(rows => {
    const t = rows[0]
    const body = rows.map(r => [
      esc(`${r.window_kind} window`),
      r.model ? cellLabel(r) : muted('none'),
      ratioCell(r.ratio),
      r.n_runs ? esc(`${fmt.int(r.n_runs[0])}, ${fmt.int(r.n_runs[1])}`) : muted('none'),
      verdictCell(TIER_VERDICTS, r),
    ])
    return `<article class="series">
<h3>${esc(t.plan_name ?? t.plan_id)} against ${esc(t.base_plan_name ?? t.base_plan_id)} <span class="tag">${esc(t.vendor)}</span></h3>
<p class="claim">${claimLine({ ...t, window_kind: t.claim_window_kind })}</p>
<p class="meta">Compared: submitter ${code(t.submitter)}, account ${code(t.account_id)} against account ${code(t.base_account_id)}, harness ${code(t.adapter)}, ${esc(surfaceWord(t.surface))}. The latest runs of the two plans are ${esc(daysApart(t.days_apart) ?? 'an unknown time apart')}.</p>
${table(head, body)}
</article>`
  })
  const cov = S.coverage
  const coverage = cov.claim_vendors.length
    ? `The file ${code('data/plans.json')} holds claims of these vendors: ${cov.claim_vendors.map(v => code(v)).join(', ')}. A vendor with no claim row there is not checked in this section. That is a gap in the data file.`
    : `The file ${code('data/plans.json')} holds no claim yet.`
  const open = S.claims_not_measured.length
    ? `<h3>Claims with no measurement yet</h3>
<ul class="claims">
${S.claims_not_measured.map(c => `<li>${esc(c.plan_name ?? c.plan_id)} <span class="tag">${esc(c.vendor)}</span> ${claimLine(c)} Not measured: ${esc(c.reason)}.</li>`).join('\n')}
</ul>`
    : ''
  const body = blocks.length ? blocks.join('\n') : '<p class="empty">No claim can be checked yet. A check needs usable runs on both plans from one submitter, through the same harness and surface.</p>'
  return `${sectionOpen('tiers')}
<p>A vendor can state that one plan gives a multiple of the usage of another plan. Each row compares the two plans on one model at one effort setting and on one kind of window. The measured ratio is the share of the base plan's window that one suite uses, over the share of the plan's window. A plan that gives 5 times the usage has a ratio of 5.</p>
<p>${coverage}</p>
${body}
${open}
</section>`
}

function sectionSurfaces(S) {
  const groups = new Map()
  for (const c of S.surface_checks) {
    const key = [c.submitter, c.account_id, c.plan_id, c.surface, c.adapter, c.base_adapter].join('\u0000')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(c)
  }
  const head = ['Model and effort', 'Window', 'Tasks compared', 'Ratio to the command line', 'Runs pooled (surface, command line)', 'Verdict']
  const blocks = [...groups.values()].map(rows => {
    const c = rows[0]
    const body = rows.map(r => [
      r.model ? cellLabel(r) : muted('none'),
      r.window_id ? `${esc(windowText({ kind: r.window_kind, scope: r.scope }))}` : muted('none'),
      r.tasks ? r.tasks.map(t => code(t)).join(', ') : muted('none'),
      ratioCell(r.ratio),
      r.n_runs ? esc(`${fmt.int(r.n_runs[0])}, ${fmt.int(r.n_runs[1])}`) : muted('none'),
      verdictCell(SURFACE_VERDICTS, r),
    ])
    return `<article class="series">
<h3>${esc(c.plan_name ?? c.plan_id)}: ${esc(surfaceWord(c.surface))} against the command line <span class="tag">${esc(c.vendor)}</span></h3>
<p class="meta">Account ${code(c.account_id)}, submitter ${code(c.submitter)}, harness ${code(c.adapter)} against ${code(c.base_adapter)}. The latest runs of the two surfaces are ${esc(daysApart(c.days_apart) ?? 'an unknown time apart')}.</p>
${table(head, body)}
</article>`
  })
  const body = blocks.length ? blocks.join('\n') : '<p class="empty">No surface check yet. A check needs usable runs of one account on one plan through the command line and through another surface.</p>'
  return `${sectionOpen('surfaces')}
<p>The same account on the same plan through another surface, a desktop app for example. The ratio is the share of a window that the tasks use through the other surface, over the share that the same tasks use through the command line. A ratio above 1 means that the other surface uses more.</p>
<p>Without a token report from the other surface, only large differences resolve: about a factor of two or more.</p>
${body}
</section>`
}

function sectionValue(S) {
  const head = ['Model and effort', 'API list price of one suite', 'One month of the plan at API list prices', 'Multiple: that month over the plan price', 'Suites for one plan dollar']
  const blocks = S.series
    .filter(x => x.latest_run_id)
    .map(x => {
      const rows = x.cells.map(c => {
        const w = c.main_window_id ? c.windows[c.main_window_id] : null
        const gap = priceGap(c)
        let suite = muted(gap ?? 'no price row')
        if (!gap) {
          suite = `${esc(fmt.usd(c.suite.usd))}<span class="sub">mean of ${esc(plural(c.suite.n_suites, 'suite'))}</span>`
          // The same tokens with cache writes priced as the harness reported them.
          const other = c.suite.usd_as_reported
          if (isNum(other) && Math.abs(other / c.suite.usd - 1) > 0.005) suite += `<span class="sub">${esc(fmt.usd(other))} with cache writes priced as reported</span>`
        }
        return [
          cellLabel(c),
          suite,
          figureCell(x, c, w, 'monthly_usd', fmt.usd, 'usd'),
          figureCell(x, c, w, 'multiple', fmt.ratio, 'multiple'),
          figureCell(x, c, w, 'suites_per_plan_usd', fmt.num, 'plan'),
        ]
      })
      const m = x.multiple_range
      let level = 'This series has no multiple yet. The table gives the reason for each model.'
      if (m && m.n_cells === 1) level = `One model of this series has a multiple. Its median is ${esc(fmt.ratio(m.min))}.`
      else if (m) level = `Over the ${esc(fmt.int(m.n_cells))} models of this series that have a multiple, its median runs from ${esc(fmt.ratio(m.min))} to ${esc(fmt.ratio(m.max))}. The multiple depends on the model that the plan is spent on.`
      // The reason a series has no dollar figure comes from its cells, as in the table. Only
      // a missing price row is a matter of the price file.
      const priced = x.cells.some(c => c.suite.usd != null)
      const gaps = new Set(x.cells.map(priceGap).filter(Boolean))
      const relative = priced
        ? `Relative to the API list prices of ${code(x.vendor)} in ${code('data/pricing.json')}.`
        : gaps.size === 1 && gaps.has('no price row')
          ? `The file ${code('data/pricing.json')} holds no price row for the models of this series.`
          : 'No model of this series has a dollar figure yet. The table gives the reason for each model.'
      return `<article class="series">
${seriesHead(x, 'value')}
<p class="meta">${relative} ${level}</p>
${suiteNote(x, S)}${table(head, rows)}
</article>`
    })
  const body = blocks.length ? blocks.join('\n') : '<p class="empty">No run yet. A model needs a price row in <code>data/pricing.json</code> to get a dollar figure here.</p>'
  return `${sectionOpen('value')}
<p>The tokens of one suite, priced at the API list prices of the same vendor. The month figure is the suites that fit in one month of the plan, at that price. The multiple is the month figure over the plan price. A model with no price row gets no dollar figure.</p>
<p class="callout">The multiple is relative to each vendor's own API list prices. A vendor with high API prices looks better by it. The column of suites for one plan dollar uses no API price and does not have that property. The multiple does not rank vendors.</p>
${body}
</section>`
}

// ---------------------------------------------------------------------------------------
// History charts. Static SVG: one small chart for each model of each series. The styles
// are classes from site/styles.css, so that light and dark mode follow the page.

const CH = { w: 380, h: 222, l: 50, r: 12, t: 22, b: 30 }
const r1 = v => Math.round(v * 10) / 10

function niceStep(max, count = 4) {
  const raw = max / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const f = raw / mag
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag
}

const svgLine = (cls, x1, y1, x2, y2) => `<line class="${cls}" x1="${r1(x1)}" y1="${r1(y1)}" x2="${r1(x2)}" y2="${r1(y2)}"/>`
const svgText = (cls, x, y, anchor, text) => `<text class="${cls}" x="${r1(x)}" y="${r1(y)}" text-anchor="${anchor}">${esc(text)}</text>`

function historyChart(x, c, h, domain) {
  const w = c.windows[h.window_id]
  const unit = w.unit === 'percent' ? v => `${fmt.tick(v)}%` : v => fmt.tick(v)
  const pts = h.points
  // The scale of the value axis. Figures with a narrow range set it. An upper bound or a
  // wide range far above them runs off the top, with an arrow.
  const firm = []
  const all = []
  for (const p of pts) {
    if (p.status === 'estimate' && p.pp_per_suite) {
      all.push(p.pp_per_suite.hi)
      firm.push(isWide(p) ? p.pp_per_suite.median : p.pp_per_suite.hi)
    } else if (p.status !== 'none' && p.status !== 'inconsistent' && isNum(p.pp_per_suite_max)) all.push(p.pp_per_suite_max)
  }
  if (w.pp_per_suite) {
    all.push(w.pp_per_suite.hi)
    firm.push(w.pp_per_suite.hi)
  } else if (isNum(w.pp_per_suite_max)) all.push(w.pp_per_suite_max)
  const earlier = w.change?.earlier_pp_per_suite ?? null
  if (earlier) {
    all.push(earlier.hi)
    firm.push(earlier.hi)
  }
  const most = all.length ? Math.max(...all) : 0
  const top = firm.length ? Math.min(most, 2 * Math.max(...firm)) : most
  if (!(top > 0)) return null
  const step = niceStep(top * 1.05)
  const yMax = Math.ceil((top * 1.05) / step - 1e-9) * step

  const X0 = CH.l
  const X1 = CH.w - CH.r
  const Y0 = CH.h - CH.b
  const Y1 = CH.t
  const xOf = iso => (domain.t1 === domain.t0 ? (X0 + X1) / 2 : X0 + 16 + ((Date.parse(iso) - domain.t0) / (domain.t1 - domain.t0)) * (X1 - X0 - 32))
  const yOf = v => Y0 - (Math.min(v, yMax) / yMax) * (Y0 - Y1)
  const out = []

  // Grid and axes.
  for (let v = 0; v <= yMax + step / 2; v += step) {
    out.push(svgLine(v === 0 ? 'axis' : 'grid', X0, yOf(v), X1, yOf(v)))
    out.push(svgText('tick', X0 - 6, yOf(v) + 4, 'end', unit(v)))
  }
  const xs = pts.map(p => xOf(p.at))
  for (const px of xs) out.push(svgLine('axis', px, Y0, px, Y0 + 4))
  if (pts.length) {
    const first = pts[0]
    const last = pts[pts.length - 1]
    out.push(svgText('tick', Math.max(X0, xs[0] - 28), Y0 + 18, 'start', fmt.date(first.at)))
    if (xs[xs.length - 1] - xs[0] > 130) out.push(svgText('tick', Math.min(X1, xs[xs.length - 1] + 28), Y0 + 18, 'end', fmt.date(last.at)))
  }

  // The pooled range, over the runs it rests on.
  const span = role => {
    const px = pts.map((p, i) => (role(p) ? xs[i] : null)).filter(v => v != null)
    return px.length ? [Math.max(X0, Math.min(...px) - 9), Math.min(X1, Math.max(...px) + 9)] : null
  }
  const pooledSpan = span(p => p.role === 'pooled')
  if (pooledSpan) {
    const [a, b] = pooledSpan
    if (w.pp_per_suite) {
      out.push(`<rect class="band" x="${r1(a)}" y="${r1(yOf(w.pp_per_suite.hi))}" width="${r1(b - a)}" height="${r1(Math.max(1, yOf(w.pp_per_suite.lo) - yOf(w.pp_per_suite.hi)))}"/>`)
      if (!isWide(w)) out.push(svgLine('band-mid', a, yOf(w.pp_per_suite.median), b, yOf(w.pp_per_suite.median)))
    } else if (isNum(w.pp_per_suite_max) && w.pp_per_suite_max > 0) {
      out.push(`<rect class="band" x="${r1(a)}" y="${r1(yOf(w.pp_per_suite_max))}" width="${r1(b - a)}" height="${r1(Y0 - yOf(w.pp_per_suite_max))}"/>`)
      out.push(svgLine('band-top', a, yOf(w.pp_per_suite_max), b, yOf(w.pp_per_suite_max)))
    }
  }
  // The earlier figure, over the runs before the change.
  if (earlier) {
    const s = span(p => (w.change.earlier_run_ids ?? []).includes(p.run_id))
    if (s) out.push(`<rect class="band-earlier" x="${r1(s[0])}" y="${r1(yOf(earlier.hi))}" width="${r1(s[1] - s[0])}" height="${r1(Math.max(1, yOf(earlier.lo) - yOf(earlier.hi)))}"/>`)
  }
  // The rate change: a dashed line between the last run before it and the first run since.
  const changeAt = w.change?.since ?? w.cut_at ?? w.predates_change ?? w.pending_change ?? w.lone_change ?? null
  if (changeAt) {
    const i = pts.findIndex(p => p.at >= changeAt)
    let cx
    if (i > 0) cx = (xs[i - 1] + xs[i]) / 2
    else if (i === 0) cx = Math.max(X0 + 2, xs[0] - 12)
    else cx = Math.min(X1 - 2, Math.max(xs.length ? xs[xs.length - 1] + 12 : X0, xOf(changeAt) - 8))
    // "rate change" only where the analysis calls the change clear.
    const label = w.rate_changed || (!w.change && !w.cut_at && w.predates_change) ? 'rate change' : 'possible change'
    out.push(svgLine('ref', cx, Y1 - 4, cx, Y0))
    out.push(svgText('ref-label', cx < (X0 + X1) / 2 ? cx + 5 : cx - 5, Y1 - 9, cx < (X0 + X1) / 2 ? 'start' : 'end', label))
  }

  // One mark for each run.
  const arrow = (px, cls) => `<path class="${cls}" d="M${r1(px - 4)} ${r1(Y1 + 5)}L${r1(px)} ${r1(Y1 - 1)}L${r1(px + 4)} ${r1(Y1 + 5)}"/>`
  const tips = []
  pts.forEach((p, i) => {
    const px = xs[i]
    const inside = p.role === 'pooled'
    const fig = useFigure(p, w.unit)
    const g = []
    let cls = inside ? 'in' : 'out'
    if (fig.kind === 'estimate' || fig.kind === 'wide') {
      const r = p.pp_per_suite
      if (r.lo < yMax) g.push(svgLine('whisker', px, yOf(r.lo), px, yOf(r.hi)))
      if (r.hi > yMax) g.push(arrow(px, 'whisker'))
      if (r.lo >= yMax) {
        // The whole range is above the plot: the arrow alone.
      } else if (fig.kind === 'wide') {
        // A wide range has no point value: a bar with end caps and no dot.
        g.push(svgLine('cap', px - 4, yOf(r.lo), px + 4, yOf(r.lo)))
        if (r.hi <= yMax) g.push(svgLine('cap', px - 4, yOf(r.hi), px + 4, yOf(r.hi)))
      } else if (r.median <= yMax) g.push(`<circle class="dot" cx="${r1(px)}" cy="${r1(yOf(r.median))}" r="4"/>`)
    } else if (fig.kind === 'upper') {
      cls += ' upper'
      g.push(svgLine('whisker', px, Y0, px, yOf(p.pp_per_suite_max)))
      if (p.pp_per_suite_max > yMax) g.push(arrow(px, 'cap'))
      else g.push(svgLine('cap', px - 5, yOf(p.pp_per_suite_max), px + 5, yOf(p.pp_per_suite_max)))
    } else {
      cls += ' none'
      g.push(svgLine('none-mark', px - 4, Y0 - 10, px + 4, Y0 - 2), svgLine('none-mark', px - 4, Y0 - 2, px + 4, Y0 - 10))
    }
    out.push(`<g class="pt ${cls}" data-i="${i}">${g.join('')}</g>`)
    tips.push({ title: `${fmt.date(p.at)}, ${ROLE_WORDS[p.role]}`, lines: [`${fig.text}${fig.kind === 'none' || fig.kind === 'inconsistent' ? '' : ` of the ${windowText(w)} for one suite`}`, `Run ${p.run_id}`] })
  })
  // Hit areas: the whole height of the plot, from midway to each neighbour.
  pts.forEach((p, i) => {
    const a = i === 0 ? X0 : (xs[i - 1] + xs[i]) / 2
    const b = i === pts.length - 1 ? X1 : (xs[i] + xs[i + 1]) / 2
    const t = tips[i]
    out.push(`<rect class="hit" data-i="${i}" data-x="${r1(xs[i])}" x="${r1(a)}" y="${Y1}" width="${r1(Math.max(1, b - a))}" height="${Y0 - Y1}" data-tip="${esc(JSON.stringify([t.title, ...t.lines]))}"><title>${esc([t.title, ...t.lines].join('. '))}</title></rect>`)
  })

  const pooled = useFigure(w, w.unit)
  const title = `${cellText(c)}: share of the ${windowText(w)} that one suite uses, by run`
  const rows = pts.map(p => [esc(fmt.date(p.at)), code(p.run_id), esc(useFigure(p, w.unit).text), esc(ROLE_WORDS[p.role])])
  return `<figure class="chart-card">
<figcaption>${cellLabel(c)}<span class="sub">${esc(windowText(w))}. Pooled: ${esc(pooled.text)}, from ${esc(plural(w.n_runs, 'run'))}.</span></figcaption>
<div class="chart"><svg class="history" viewBox="0 0 ${CH.w} ${CH.h}" role="img" aria-label="${esc(title)}">
${out.join('\n')}
</svg></div>
<details class="table-view"><summary>Table view</summary>
${table(['Run started', 'Run', 'One suite uses', 'In the pooled figure'], rows)}
</details>
</figure>`
}

// The key of the history charts: every kind of mark, drawn as in the charts.
const CHART_KEY = [
  ['<line class="whisker" x1="14" y1="2" x2="14" y2="16"/><circle class="dot" cx="14" cy="9" r="4"/>', 'in', 'a run in the pooled figure: median and 95% range'],
  ['<line class="whisker" x1="14" y1="2" x2="14" y2="16"/><circle class="dot" cx="14" cy="9" r="4"/>', 'out', 'a run that is not in the pooled figure'],
  ['<line class="whisker" x1="14" y1="2" x2="14" y2="16"/><line class="cap" x1="10" y1="2" x2="18" y2="2"/><line class="cap" x1="10" y1="16" x2="18" y2="16"/>', 'in', 'a wide range: no point value'],
  ['<line class="whisker" x1="14" y1="4" x2="14" y2="17"/><line class="cap" x1="9" y1="4" x2="19" y2="4"/>', 'in upper', 'an upper bound only: "at most"'],
  ['<line class="none-mark" x1="10" y1="5" x2="18" y2="13"/><line class="none-mark" x1="10" y1="13" x2="18" y2="5"/>', 'none', 'a run with no estimate'],
  ['<rect class="band" x="2" y="3" width="24" height="12"/><line class="band-mid" x1="2" y1="9" x2="26" y2="9"/>', '', 'the pooled range and its median'],
  ['<rect class="band-earlier" x="2.5" y="3.5" width="23" height="11"/>', '', 'the range before a change'],
  ['<line class="ref" x1="14" y1="0" x2="14" y2="18"/>', '', 'a rate change or a possible change, named in the chart'],
]

function sectionHistory(S) {
  const blocks = []
  for (const x of S.series) {
    const withPoints = x.history.filter(h => h.window_id && h.points.length)
    if (!withPoints.length) continue
    const times = withPoints.flatMap(h => h.points.map(p => Date.parse(p.at)))
    const domain = { t0: Math.min(...times), t1: Math.max(...times) }
    const charts = []
    for (const h of withPoints) {
      const c = x.cells.find(k => sameCell(k, h))
      const svg = c ? historyChart(x, c, h, domain) : null
      charts.push(svg ?? `<figure class="chart-card"><figcaption>${cellLabel(h)}</figcaption><p class="empty">No run of this model has a figure yet.</p></figure>`)
    }
    blocks.push(`<article class="series">\n${seriesHead(x, 'history')}\n<div class="chart-grid">\n${charts.join('\n')}\n</div>\n</article>`)
  }
  const key = `<ul class="chart-key" aria-label="Key of the charts">
${CHART_KEY.map(([glyph, cls, text]) => `<li><svg class="history key-glyph" viewBox="0 0 28 18" aria-hidden="true"><g class="pt ${cls}">${glyph}</g></svg>${esc(text)}</li>`).join('\n')}
</ul>`
  const body = blocks.length ? `${key}\n${blocks.join('\n')}` : '<p class="empty">No run yet. Each model of each series gets a chart of its runs here.</p>'
  return `${sectionOpen('history')}
<p>One chart for each model of each series. Each mark is one run: the share of the main window that one suite uses, with its 95% range. The band is the pooled range of the usage table. Each chart has a table with the same values. The value axis of each chart has its own scale.</p>
${body}
</section>`
}

// ---------------------------------------------------------------------------------------

function flagBadge(flag) {
  const f = flagInfo(flag)
  const label = f.suffix ? `${f.label} (${f.suffix})` : f.label
  const inner = `<span class="mark-icon" aria-hidden="true">${LEVEL_ICON[f.level]}</span>${esc(label)}`
  return f.known ? `<a class="mark mark-${f.level}" href="#flag-${esc(f.id)}" title="${esc(f.text)}">${inner}</a>` : `<span class="mark mark-${f.level}" title="${esc(f.text)}">${inner}</span>`
}

function statusBadge(status) {
  const [tone, label] = STATUS_WORDS[status] ?? ['info', status]
  const icon = { good: '✓', warning: '!', critical: '×', info: 'i' }[tone]
  return `<span class="status status-${tone}"><span class="status-icon" aria-hidden="true">${icon}</span>${esc(label)}</span>`
}

function sectionRuns(S) {
  const head = ['Started', 'Series', 'Kind', 'Status', 'Flags', 'Units', 'Readings', 'Result file']
  const rows = S.runs.map(r => {
    const series = `${esc(r.plan_name ?? r.plan_id)} <span class="tag">${esc(r.vendor)}</span><span class="sub">account ${code(r.account_id)}, ${esc(surfaceWord(r.surface))}, submitter ${code(r.submitter)}</span>`
    const harness = [r.adapter, r.harness_version, r.os, `bench ${r.bench_version}`].filter(Boolean).join(', ')
    const status = [
      statusBadge(r.status),
      r.usable ? '' : '<span class="sub">not pooled</span>',
      r.status_detail ? `<span class="sub">${esc(r.status_detail)}</span>` : '',
      r.notes ? `<span class="sub">Note: ${esc(r.notes)}</span>` : '',
    ].join('')
    const links = [`<a href="${esc(r.links.local)}">JSON</a>`, r.links.repo ? `<a href="${esc(r.links.repo)}">in the repository</a>` : ''].filter(Boolean).join(', ')
    return [
      `${esc(fmt.time(r.started_at))}`,
      series,
      `${esc(KIND_WORDS[r.kind] ?? r.kind)}<span class="sub">${esc(harness)}</span>`,
      status,
      r.flags.length ? `<span class="badges">${r.flags.map(flagBadge).join(' ')}</span>` : muted('none'),
      esc(fmt.int(r.n_units)),
      esc(fmt.int(r.n_readings)),
      `${links}<span class="sub">${code(r.run_id)}</span>`,
    ]
  })
  const invalid = S.invalid_files.length
    ? `<h3 id="invalid-h">Files that failed validation</h3>
<p>These files are in the results folder and are not part of any figure.</p>
<ul class="invalid">
${S.invalid_files.map(f => `<li>${code(f.file)}<ul>${f.problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul></li>`).join('\n')}
</ul>`
    : ''
  const body = rows.length ? table(head, rows, { cls: 'runs' }) : '<p class="empty">No run yet.</p>'
  return `${sectionOpen('runs')}
<p>Every run, the newest first. A run that was skipped or that failed stays in the list. Each flag links to its entry in the list of flags.</p>
${body}
${invalid}
</section>`
}

function sectionGuide() {
  const target = `${fmt.tick(POOL_TARGET * 100)}%`
  const wide = `${fmt.tick(WIDE_RANGE * 100)}%`
  const items = [
    ['A range', 'A figure such as "0.745% (0.618% to 0.869%)" is a median with its central 95% range. Given the readings and the method, the true value lies in the range with a probability of 95%. A meter display moves in steps, so a figure from few readings has a wide range.'],
    ['A pooled figure', `A pooled figure rests on several runs of one series on the same plan, with the same protocol and the same suite. It takes runs from the newest back until the range is within ${target} of the median. A run that does not fit the others is left out and counted in the notes.`],
    ['"At most" and "at least"', 'Until the display has moved by a full step during a block of work, the readings give only an upper bound for the share that one suite uses. The page then says "at most". The number of suites that fit in a window then has only a lower bound, and the page says "at least".'],
    ['A wide range', `When half the width of a range is above ${wide} of its median, the page shows the range with no point value. The median of such a range sits low.`],
    ['A rate change', `When the runs before some point and the runs after it fit two different rates, the pooled figure uses only the runs after it. The page reports a rate change only when the difference is clear: odds of ${fmt.int(CHANGE_ODDS.clear)} to 1 or more, two runs or more on each side, and a difference that stays when any one run is left out. The models of a plan place a change together and their odds multiply, but the evidence of one model that rests on one run counts for at most ${fmt.int(JOINT_ODDS.single)} to 1 when the rate rises there. Usage outside the benchmark only raises what a meter shows, so a fall counts for up to ${fmt.int(JOINT_ODDS.confirmed)} to 1. A weaker sign is a possible change. A change of one model that the models of the plan do not place together is clear only with three runs or more after it. Those runs must still show it with any two of them left out, because outside usage in two runs on the work of one model looks the same. A rise of one model, where the models together favour no change at that point or later, is taken as usage outside the benchmark: the figure of that model is from the runs before it, marked. That figure can be a bound. This does not apply when three runs carry the rise in that way. When the newest run alone differs from the runs before it, the data cannot tell a change of allowance from usage outside the benchmark during that run. Later runs in which that model does much work settle it. A run at the old rate makes that run an odd run, and further runs at the new rate show the change.`],
    ['A month', `A weekly window counts ${fmt.num(PERIODS_PER_MONTH.weekly)} times in a month, and a daily window ${fmt.num(PERIODS_PER_MONTH.daily)} times. A session window has no fixed number in a month, so the page converts no session figure to a month.`],
    ['The multiple at API list prices', 'This figure divides the API list price of one month of plan usage by the plan price. Both prices are of the same vendor. It says how the plan compares with that vendor\'s own API. It does not compare two vendors, because a vendor with high API prices gets a high multiple for the same work.'],
    ['Effort settings', 'The name of an effort setting belongs to one harness. The same name at two vendors does not mean the same thing, so the page puts no two vendors on one effort scale.'],
  ]
  return `${sectionOpen('guide')}
<dl class="guide">
${items.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('\n')}
</dl>
</section>`
}

function sectionFlags(S) {
  const rows = S.flags.map(f => [
    `<span id="flag-${esc(f.id)}" class="mark mark-${f.level}"><span class="mark-icon" aria-hidden="true">${LEVEL_ICON[f.level]}</span>${esc(f.label)}</span>`,
    code(f.id),
    esc(LEVEL_WORDS[f.level]),
    esc(f.text),
    esc(fmt.int(f.n_runs)),
  ])
  const unknown = S.unknown_flags.length ? `<p>Flags in the result files with no entry in the list: ${S.unknown_flags.map(f => code(f)).join(', ')}.</p>` : ''
  return `${sectionOpen('flags')}
<p>A flag is a short id that a run carries when something about it needs a note. The list comes from one file of the code, <code>shared/flags.mjs</code>. A flag of the level "run not pooled" keeps the run out of every pooled figure. A part after a colon in a flag names the window or the token class that the flag is about.</p>
${table(['Flag', 'Id', 'Level', 'Meaning', 'Runs with it'], rows, { cls: 'flags' })}
${unknown}
</section>`
}

// ---------------------------------------------------------------------------------------
// Pages

const SAMPLE_BANNER =
  '<div class="sample-banner" role="note"><span class="mark mark-caution"><span class="mark-icon" aria-hidden="true">!</span>Sample data</span> Every vendor, plan, model, price and result on this page is invented. A simulator made the results. The page shows the layout and is not a measurement.</div>'

function page(template, { title, active, main, summary }) {
  const invalid = summary.n_invalid ? `, and ${fmt.int(summary.n_invalid)} more failed validation` : ''
  const source = summary.repository ? ` Source: <a href="https://github.com/${esc(summary.repository)}">${esc(summary.repository)}</a>.` : ''
  const footer = `<p>Built ${esc(fmt.time(summary.generated_at))} from ${esc(plural(summary.n_results, 'result file'))}${esc(invalid)}.${source} ${esc(summary.disclosure)}</p>`
  const values = { title: esc(title), banner: summary.sample ? SAMPLE_BANNER : '', nav: nav(active), main, footer }
  return template.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in values ? values[k] : m))
}

export function renderIndex(summary, template) {
  // The share of a plan that the fixed tasks use is the headline, so it comes first.
  const main = [
    sectionAbout(summary),
    sectionMethod(summary),
    sectionUsage(summary),
    sectionTiers(summary),
    sectionSurfaces(summary),
    sectionValue(summary),
    sectionHistory(summary),
    sectionRuns(summary),
    sectionGuide(),
    sectionFlags(summary),
  ].join('\n')
  return page(template, { title: SITE_NAME, active: 'index.html', main, summary })
}

export function renderDocPage(summary, template, { title, active, markdown, sourceName, repo }) {
  const body = markdown != null ? renderMarkdown(markdown, { repo, docDir: 'docs' }) : `<h1>${esc(title)}</h1><p class="empty">This document (${esc(sourceName)}) does not exist yet.</p>`
  return page(template, { title: `${title}, ${SITE_NAME}`, active, main: `<article class="doc">${body}</article>`, summary })
}

// ---------------------------------------------------------------------------------------
// Build

// The site builder names no vendor (tests/neutrality.test.mjs checks that). The statement
// of who wrote the benchmark program is therefore quoted from the documents, where it is
// written in full: one sentence that says who "wrote the benchmark program" or what "the
// benchmark program was written with". On the site the word harness means the program
// of a vendor, so the sentence does not use it. The fallback says where to find it.
export const DISCLOSURE_FALLBACK = 'The benchmark program was written with an AI model from one of the vendors this site measures. The audit guide and the README name it.'
const DISCLOSURE_FORMS = [/The benchmark program was written with [^.\n]+\./, /[A-Z][^.\n]*\bwrote the benchmark program\b[^.\n]*\./]

export function findDisclosure(...docs) {
  for (const d of docs) {
    if (!d) continue
    for (const re of DISCLOSURE_FORMS) {
      const m = String(d).match(re)
      if (m) return m[0]
    }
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
  if (repo != null && !REPO_RE.test(repo)) throw new Error(`--repo must look like owner/name, got "${repo}"`)

  const data = await loadData(dataDir)
  if (opts.strict && data.invalid.length) {
    throw new Error(`${data.invalid.length} result file(s) failed validation:\n${data.invalid.map(f => `  - ${f.file}: ${f.problems[0]}`).join('\n')}`)
  }
  const found = await isSampleData(dataDir, data.results)
  // Sample data in the data folder of this repository would be published as results.
  if (opts.strict && found && dataDir === path.join(REPO_ROOT, 'data')) {
    throw new Error('the data folder of this repository holds sample data: remove it, sample results must not be published')
  }
  const sample = found || !!opts.sampleBanner
  const doc = async name => {
    const f = path.join(docsDir, name)
    return (await exists(f)) ? readFile(f, 'utf8') : null
  }
  const methodology = await doc('METHODOLOGY.md')
  const audit = await doc('AUDIT.md')
  // The README sits next to the documents folder.
  const readme = await doc(path.join('..', 'README.md'))
  const summary = buildSummary(data, { repo, sample, now: opts.now, disclosure: findDisclosure(methodology, audit, readme) })
  const template = await readFile(path.join(SITE_DIR, 'template.html'), 'utf8')

  await prepareOut(outDir)
  await writeFile(path.join(outDir, 'index.html'), renderIndex(summary, template))
  await writeFile(path.join(outDir, 'methodology.html'), renderDocPage(summary, template, { title: 'Methodology', active: 'methodology.html', markdown: methodology, sourceName: 'docs/METHODOLOGY.md', repo }))
  await writeFile(path.join(outDir, 'audit.html'), renderDocPage(summary, template, { title: 'Audit guide', active: 'audit.html', markdown: audit, sourceName: 'docs/AUDIT.md', repo }))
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
      console.log(`Built ${r.outDir} from ${r.summary.n_results} result file(s).${r.summary.sample ? ' The pages carry the sample banner.' : ''}`)
      for (const f of r.invalid) console.log(`  skipped ${f.file}: ${f.problems[0]}`)
    }
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
}
