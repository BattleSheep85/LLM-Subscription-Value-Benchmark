// Local configuration: which accounts to measure, with which models, and how much of each
// plan a run may use. The file lives outside version control (bench.config.json).

import { readFile } from 'node:fs/promises'
import path from 'node:path'

export const DEFAULTS = {
  // Idle gate. The run starts only if the plan meter does not move across the wait and no
  // session transcript on this machine changed recently.
  idle: { wait_seconds: 300, attempts: 3, recent_activity_minutes: 10 },
  budget: {
    // Most plan meter movement one run may cause, per window kind, in percentage points.
    max_pp: { session: 25, daily: 10, weekly: 2, monthly: 1, other: 100 },
    // Stop early once the main window's cost per point is known this tightly.
    target_rel_half_width: 0.1,
    // Never start, and stop at once, when any window shows this much used.
    stop_at_used_pp: 85,
    max_units: 150,
    max_minutes: 120,
    // Window ids that neither stop a run nor count against a budget (for example a scoped
    // sub-limit for a model the run does not use). They are still recorded.
    ignore_windows: [],
  },
  // every_units: read the meter after every N units (1 = after each). A larger number
  // means fewer meter requests, for vendors that ask clients not to poll often.
  meter: { settle_seconds: 15, final_wait_seconds: 60, every_units: 1 },
  suites_per_cell: 1,
  unit_timeout_seconds: 900,
  // Which cell repeats after the standard suites until the budget or the precision target
  // is reached: "rotate" (a different cell each week), "none", or { model, effort }.
  filler: 'rotate',
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,95}$/

function merge(base, over) {
  if (over == null) return structuredClone(base)
  if (typeof base !== 'object' || base === null || Array.isArray(base) || typeof over !== 'object' || Array.isArray(over)) return structuredClone(over)
  const out = structuredClone(base)
  for (const [k, v] of Object.entries(over)) out[k] = k in base ? merge(base[k], v) : structuredClone(v)
  return out
}

/** Validate a parsed configuration. Returns { config, problems }. */
export function normalizeConfig(raw, baseDir = process.cwd()) {
  const problems = []
  const cfg = {
    submitter: raw?.submitter,
    results_dir: path.resolve(baseDir, raw?.results_dir ?? 'data/results'),
    work_dir: raw?.work_dir ? path.resolve(baseDir, raw.work_dir) : null,
    git: { publish: false, remote: 'origin', branch: 'main', ...(raw?.git ?? {}) },
    accounts: [],
  }
  if (typeof cfg.submitter !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/.test(cfg.submitter)) {
    problems.push('submitter must be a short public handle (letters, digits, "-" and "_"), for example your GitHub user name')
  }
  const defaults = merge(DEFAULTS, raw?.defaults)
  if (!Array.isArray(raw?.accounts) || !raw.accounts.length) problems.push('accounts must be a non-empty list')
  const seen = new Set()
  for (const [i, a] of (raw?.accounts ?? []).entries()) {
    const where = `accounts[${i}]`
    if (!a || typeof a !== 'object') {
      problems.push(`${where} must be an object`)
      continue
    }
    if (typeof a.id !== 'string' || !ID_RE.test(a.id)) problems.push(`${where}.id must be a short label with no personal data, for example "plan-a"`)
    if (/@/.test(a.id ?? '')) problems.push(`${where}.id must not be an e-mail address`)
    if (seen.has(a.id)) problems.push(`${where}.id "${a.id}" is used twice`)
    seen.add(a.id)
    if (typeof a.adapter !== 'string') problems.push(`${where}.adapter is missing`)
    if (typeof a.plan !== 'string' || !ID_RE.test(a.plan)) problems.push(`${where}.plan must be a plan id from data/plans.json, in the form "vendor/plan"`)
    if (!Array.isArray(a.cells) || !a.cells.length) problems.push(`${where}.cells must list at least one { model, effort }`)
    for (const [j, c] of (Array.isArray(a.cells) ? a.cells : []).entries()) {
      if (!c || typeof c.model !== 'string' || !ID_RE.test(c.model)) problems.push(`${where}.cells[${j}].model is missing or invalid`)
      if (c && c.effort != null && (typeof c.effort !== 'string' || !ID_RE.test(c.effort))) problems.push(`${where}.cells[${j}].effort is invalid`)
    }
    const acct = {
      ...a,
      enabled: a.enabled !== false,
      unattended: a.unattended !== false,
      cells: (Array.isArray(a.cells) ? a.cells : []).map(c => ({ model: c?.model, effort: c?.effort ?? null })),
      idle: merge(defaults.idle, a.idle),
      budget: merge(defaults.budget, a.budget),
      meter: merge(defaults.meter, a.meter),
      suites_per_cell: a.suites_per_cell ?? defaults.suites_per_cell,
      unit_timeout_seconds: a.unit_timeout_seconds ?? defaults.unit_timeout_seconds,
      filler: a.filler ?? defaults.filler,
    }
    if (acct.config_dir) acct.config_dir = path.resolve(baseDir, acct.config_dir)
    cfg.accounts.push(acct)
  }
  return { config: cfg, problems }
}

export async function loadConfig(file) {
  const full = path.resolve(file)
  let text
  try {
    text = await readFile(full, 'utf8')
  } catch {
    throw new Error(`no configuration file at ${full}. Copy config.example.json to bench.config.json and edit it.`)
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (e) {
    throw new Error(`${full} is not valid JSON: ${e.message}`)
  }
  const { config, problems } = normalizeConfig(raw, path.dirname(full))
  if (problems.length) throw new Error(`problems in ${full}:\n  - ${problems.join('\n  - ')}`)
  return config
}
