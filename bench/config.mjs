// Local configuration: which accounts to measure, with which models, and how much of each
// plan a run may use. The file lives outside version control (bench.config.json).
//
// The loader is strict. A key it does not know is an error, at every level it knows (top,
// git, defaults, account, idle, budget, budget.max_pp, meter, desktop, cells, filler). So a
// misspelled limit cannot pass in silence and leave the default in force. Keys that start
// with "_comment" are notes and are allowed everywhere.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { ADAPTER_CONFIG_KEYS } from './adapters/index.mjs'
import { WINDOW_KINDS, accountIdProblem, submitterProblem } from '../shared/schema.mjs'
import { findPrivate } from '../shared/privacy.mjs'

export const DEFAULTS = {
  // Idle gate. The run starts only if the plan meter does not move across the wait and no
  // session transcript on this machine changed recently. `probe_allowance_pp`: the rise of a
  // window that the meter probes of two readings can explain (see bench/runner.mjs).
  idle: { wait_seconds: 300, attempts: 3, recent_activity_minutes: 10, probe_allowance_pp: 0.1 },
  budget: {
    // Most plan meter movement one run may cause, per window kind, in percentage points.
    // A window of a kind the adapter does not recognise counts as "other", so "other" has
    // a small cap too.
    max_pp: { session: 25, daily: 10, weekly: 2, monthly: 2, other: 2 },
    // Stop early once the main window's points per suite are known this tightly.
    target_rel_half_width: 0.1,
    // Never start, and stop at once, when any window shows this much used.
    stop_at_used_pp: 85,
    max_units: 150,
    // A meter can stop updating. The runner stops a run when, by the rate of earlier runs
    // of the account, the work done should have moved a window by this many times
    // (two budgets plus two display steps), and the display still shows less than one
    // budget. The rule itself is in bench/runner.mjs (staleReason).
    stale_meter_factor: 3,
    // End the run when no window has moved at all after this many tasks. On a large plan
    // that is not a fault: the run then gives an upper bound.
    max_units_without_movement: 30,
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

// Plan, model and effort ids. They never become folder names, so the character set is
// wider than for an account id (see ACCOUNT_ID_RE in shared/schema.mjs).
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,95}$/
// Git remote and branch names go to git as arguments. They must not look like an option.
const GIT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,99}$/

// The keys the loader knows, per level. Adapter keys come from ADAPTER_CONFIG_KEYS.
const TOP_KEYS = ['submitter', 'results_dir', 'work_dir', 'git', 'defaults', 'accounts']
const GIT_KEYS = ['publish', 'remote', 'branch']
const DEFAULTS_KEYS = Object.keys(DEFAULTS)
const ACCOUNT_KEYS = [
  'id', 'adapter', 'plan', 'enabled', 'unattended', 'cells', 'idle', 'budget', 'meter', 'suites_per_cell',
  'unit_timeout_seconds', 'filler', 'allow_overage_enabled', 'allow_billing_unknown', 'desktop',
]
const IDLE_KEYS = Object.keys(DEFAULTS.idle)
const BUDGET_KEYS = Object.keys(DEFAULTS.budget)
const METER_KEYS = Object.keys(DEFAULTS.meter)
const DESKTOP_KEYS = ['adapter', 'model', 'effort', 'wait_minutes']
const CELL_KEYS = ['model', 'effort']

// Text that config.example.json uses where the owner must write a real value.
const PLACEHOLDER_RE = /replace-with|your-public-handle/i

const isObj = v => v != null && typeof v === 'object' && !Array.isArray(v)

function merge(base, over) {
  if (over == null) return structuredClone(base)
  if (typeof base !== 'object' || base === null || Array.isArray(base) || typeof over !== 'object' || Array.isArray(over)) return structuredClone(over)
  const out = structuredClone(base)
  for (const [k, v] of Object.entries(over)) out[k] = k in base ? merge(base[k], v) : structuredClone(v)
  return out
}

// Keys that start with "_comment" are notes for the person who edits the file. They are
// removed at every depth, so a note can sit next to any setting.
function stripComments(v) {
  if (Array.isArray(v)) return v.map(stripComments)
  if (v && typeof v === 'object') {
    const out = {}
    for (const [k, x] of Object.entries(v)) if (!k.startsWith('_comment')) out[k] = stripComments(x)
    return out
  }
  return v
}

// Edit distance where two swapped neighbours count as one edit ("idel" is one from "idle").
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  }
  return d[a.length][b.length]
}

// Report every key of `obj` that is not in `allowed`, with the nearest known key as a hint.
// `scope` says for what the key is unknown, `tail` adds a sentence.
function checkKeys(obj, allowed, where, problems, { scope = '', tail = '' } = {}) {
  if (!isObj(obj)) return
  for (const k of Object.keys(obj)) {
    if (allowed.includes(k)) continue
    let near = null
    let best = 3
    for (const a of allowed) {
      const dist = editDistance(k.toLowerCase(), a.toLowerCase())
      if (dist < best) {
        best = dist
        near = a
      }
    }
    problems.push(`${where ? `${where}.` : ''}${k} is not a known key${scope}${near ? ` (did you mean "${near}"?)` : ''}${tail}`)
  }
}

// A value that must be an object when it is present.
function checkObject(v, where, problems) {
  if (v === undefined || v === null || isObj(v)) return true
  problems.push(`${where} must be an object`)
  return false
}

// A label that the result file will hold. The result validator refuses text that looks
// like private data, so the same check runs here, before a run uses any allowance.
function checkLabel(v, where, problems, skipKinds = []) {
  if (typeof v !== 'string') return
  const why = findPrivate(v, { skipKinds })
  if (why.length) problems.push(`${where} ${why[0]}. Result files are public, so choose another label`)
}

// A wrong limit must fail here, before a run uses any plan allowance.
function checkLimits(acct, where, problems) {
  const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi
  const bad = (key, rule) => problems.push(`${where}.${key} must be ${rule}`)
  const b = isObj(acct.budget) ? acct.budget : {}
  if (!isObj(b.max_pp)) bad('budget.max_pp', 'an object of window kind to points')
  else for (const [k, v] of Object.entries(b.max_pp)) if (!num(v, 0, 100)) bad(`budget.max_pp.${k}`, 'a number from 0 to 100')
  if (!num(b.stop_at_used_pp, 0, 100)) bad('budget.stop_at_used_pp', 'a number from 0 to 100')
  if (!num(b.target_rel_half_width, 0, 1)) bad('budget.target_rel_half_width', 'a number from 0 to 1')
  if (!int(b.max_units, 1, 10000)) bad('budget.max_units', 'a whole number from 1 to 10000')
  if (!num(b.stale_meter_factor, 1, 100)) bad('budget.stale_meter_factor', 'a number from 1 to 100')
  if (!int(b.max_units_without_movement, 1, 10000)) bad('budget.max_units_without_movement', 'a whole number from 1 to 10000')
  if (!num(b.max_minutes, 1, 1440)) bad('budget.max_minutes', 'a number from 1 to 1440')
  if (!Array.isArray(b.ignore_windows) || b.ignore_windows.some(x => typeof x !== 'string')) bad('budget.ignore_windows', 'a list of window ids')
  const m = isObj(acct.meter) ? acct.meter : {}
  if (!int(m.every_units, 1, 1000)) bad('meter.every_units', 'a whole number, 1 or more')
  if (!num(m.settle_seconds, 0, 600)) bad('meter.settle_seconds', 'a number from 0 to 600')
  if (!num(m.final_wait_seconds, 0, 3600)) bad('meter.final_wait_seconds', 'a number from 0 to 3600')
  // Optional keys that only some adapters read. A wrong value must not pass in silence.
  const opt = (key, ok, rule) => {
    if (m[key] !== undefined && !ok(m[key])) bad(`meter.${key}`, rule)
  }
  opt('reads', v => int(v, 1, 15), 'a whole number from 1 to 15')
  opt('reads_on_change', v => int(v, 1, 15), 'a whole number from 1 to 15')
  opt('read_gap_seconds', v => num(v, 0, 600), 'a number from 0 to 600')
  opt('read_timeout_seconds', v => num(v, 1, 600), 'a number from 1 to 600')
  opt('step_pp', v => num(v, 0.0001, 100), 'a number above 0, up to 100')
  const i = isObj(acct.idle) ? acct.idle : {}
  if (!num(i.wait_seconds, 0, 3600)) bad('idle.wait_seconds', 'a number from 0 to 3600')
  if (!int(i.attempts, 1, 100)) bad('idle.attempts', 'a whole number, 1 or more')
  if (!num(i.recent_activity_minutes, 0, 1440)) bad('idle.recent_activity_minutes', 'a number from 0 to 1440')
  if (!num(i.probe_allowance_pp, 0, 5)) bad('idle.probe_allowance_pp', 'a number from 0 to 5')
  if (!int(acct.suites_per_cell, 0, 100)) bad('suites_per_cell', 'a whole number from 0 to 100')
  if (!num(acct.unit_timeout_seconds, 10, 7200)) bad('unit_timeout_seconds', 'a number from 10 to 7200')
  for (const key of ['allow_overage_enabled', 'allow_billing_unknown']) {
    if (acct[key] !== undefined && typeof acct[key] !== 'boolean') bad(key, 'true or false')
  }
  const idOk = v => typeof v === 'string' && ID_RE.test(v)
  const f = acct.filler
  const fillerOk = f === 'rotate' || f === 'none' || (isObj(f) && idOk(f.model) && (f.effort == null || idOk(f.effort)))
  if (!fillerOk) bad('filler', '"rotate", "none" or { "model": ..., "effort": ... }')
  const d = acct.desktop
  if (isObj(d)) {
    // These labels go into the result file of a desktop comparison.
    for (const key of ['adapter', 'model', 'effort']) if (d[key] != null && !idOk(d[key])) bad(`desktop.${key}`, 'a short label (letters, digits and _ . : / @ + -)')
    if (d.wait_minutes !== undefined && !num(d.wait_minutes, 1, 1440)) bad('desktop.wait_minutes', 'a number from 1 to 1440')
  }
}

/**
 * Validate a parsed configuration. Returns { config, problems }.
 *
 * @param {any} rawInput
 * @param {string} [baseDir]  relative paths in the file resolve against this folder
 * @param {object} [opts]
 * @param {boolean} [opts.requireKnownAdapter]  an adapter id that is not in the registry is
 *        a problem. loadConfig sets it. Tests that bring their own adapter object do not.
 */
export function normalizeConfig(rawInput, baseDir = process.cwd(), opts = {}) {
  const raw = stripComments(rawInput)
  const problems = []
  if (raw != null && !isObj(raw)) problems.push('the configuration must be a JSON object')
  checkKeys(raw, TOP_KEYS, '', problems)
  const gitOk = checkObject(raw?.git, 'git', problems)
  const rawGit = gitOk && isObj(raw?.git) ? raw.git : {}
  checkKeys(rawGit, GIT_KEYS, 'git', problems)
  for (const key of ['results_dir', 'work_dir']) {
    if (raw?.[key] != null && typeof raw[key] !== 'string') problems.push(`${key} must be a path (text)`)
  }
  const cfg = {
    submitter: raw?.submitter,
    results_dir: path.resolve(baseDir, typeof raw?.results_dir === 'string' ? raw.results_dir : 'data/results'),
    work_dir: typeof raw?.work_dir === 'string' && raw.work_dir ? path.resolve(baseDir, raw.work_dir) : null,
    git: { publish: false, remote: 'origin', branch: 'main', ...rawGit },
    accounts: [],
  }
  if (typeof cfg.git.publish !== 'boolean') problems.push('git.publish must be true or false')
  for (const key of ['remote', 'branch']) {
    if (typeof cfg.git[key] !== 'string' || !GIT_NAME_RE.test(cfg.git[key])) problems.push(`git.${key} must be a plain git name (letters, digits and _ . / -)`)
  }
  if (submitterProblem(cfg.submitter)) {
    problems.push('submitter must be a short public handle (letters, digits, "-" and "_"), for example your GitHub user name')
  }
  checkLabel(cfg.submitter, 'submitter', problems, ['id'])

  const defaultsOk = checkObject(raw?.defaults, 'defaults', problems)
  const rawDefaults = defaultsOk && isObj(raw?.defaults) ? raw.defaults : {}
  checkKeys(rawDefaults, DEFAULTS_KEYS, 'defaults', problems)
  for (const [key, allowed] of [['idle', IDLE_KEYS], ['budget', BUDGET_KEYS], ['meter', METER_KEYS]]) {
    if (!checkObject(rawDefaults[key], `defaults.${key}`, problems)) rawDefaults[key] = undefined
    const tail = key === 'meter' ? '. Keys that only one adapter reads go in the "meter" object of the account' : ''
    checkKeys(rawDefaults[key], allowed, `defaults.${key}`, problems, { tail })
  }
  checkKeys(rawDefaults.budget?.max_pp, WINDOW_KINDS, 'defaults.budget.max_pp', problems)
  const defaults = merge(DEFAULTS, rawDefaults)

  if (!Array.isArray(raw?.accounts) || !raw.accounts.length) problems.push('accounts must be a non-empty list')
  const seen = new Set()
  for (const [i, a] of (Array.isArray(raw?.accounts) ? raw.accounts : []).entries()) {
    const where = `accounts[${i}]`
    if (!isObj(a)) {
      problems.push(`${where} must be an object`)
      continue
    }
    // The account id becomes a folder name under results_dir and a part of the run id.
    if (typeof a.id === 'string' && findPrivate(a.id).includes('looks like an e-mail address')) problems.push(`${where}.id must not be an e-mail address`)
    else {
      const idWhy = accountIdProblem(a.id)
      if (idWhy) problems.push(`${where}.id must be a short label with no personal data, for example "plan-a": letters, digits, "_", "." and "-", at most 64 characters (it ${idWhy})`)
      else checkLabel(a.id, `${where}.id`, problems, ['id'])
    }
    if (seen.has(a.id)) problems.push(`${where}.id "${a.id}" is used twice`)
    seen.add(a.id)

    const adapterKeys = typeof a.adapter === 'string' && Object.hasOwn(ADAPTER_CONFIG_KEYS, a.adapter) ? ADAPTER_CONFIG_KEYS[a.adapter] : null
    if (typeof a.adapter !== 'string') problems.push(`${where}.adapter is missing`)
    else if (!adapterKeys && opts.requireKnownAdapter) problems.push(`${where}.adapter "${a.adapter}" is not a known adapter (known: ${Object.keys(ADAPTER_CONFIG_KEYS).join(', ')})`)
    // With an adapter the loader does not know, only the keys every adapter has can be
    // checked. A wrong adapter name is reported once, not once per key.
    if (adapterKeys || !opts.requireKnownAdapter) {
      const scope = adapterKeys ? ` for the adapter "${a.adapter}"` : ''
      checkKeys(a, [...ACCOUNT_KEYS, ...(adapterKeys?.account ?? [])], where, problems, { scope })
      if (isObj(a.meter)) checkKeys(a.meter, [...METER_KEYS, ...(adapterKeys?.meter ?? [])], `${where}.meter`, problems, { scope })
    }
    for (const key of ['idle', 'budget', 'meter', 'desktop']) checkObject(a[key], `${where}.${key}`, problems)
    checkKeys(a.idle, IDLE_KEYS, `${where}.idle`, problems)
    checkKeys(a.budget, BUDGET_KEYS, `${where}.budget`, problems)
    checkKeys(a.budget?.max_pp, WINDOW_KINDS, `${where}.budget.max_pp`, problems)
    checkKeys(a.desktop, DESKTOP_KEYS, `${where}.desktop`, problems)
    for (const key of ['enabled', 'unattended']) {
      if (a[key] !== undefined && typeof a[key] !== 'boolean') problems.push(`${where}.${key} must be true or false`)
    }

    if (typeof a.plan !== 'string' || !ID_RE.test(a.plan)) problems.push(`${where}.plan must be a plan id from data/plans.json, in the form "vendor/plan"`)
    checkLabel(a.plan, `${where}.plan`, problems)
    if (!Array.isArray(a.cells) || !a.cells.length) problems.push(`${where}.cells must list at least one { model, effort }`)
    for (const [j, c] of (Array.isArray(a.cells) ? a.cells : []).entries()) {
      if (!c || typeof c.model !== 'string' || !ID_RE.test(c.model)) problems.push(`${where}.cells[${j}].model is missing or invalid`)
      if (c && c.effort != null && (typeof c.effort !== 'string' || !ID_RE.test(c.effort))) problems.push(`${where}.cells[${j}].effort is invalid`)
      checkKeys(c, CELL_KEYS, `${where}.cells[${j}]`, problems)
      checkLabel(c?.model, `${where}.cells[${j}].model`, problems)
      checkLabel(c?.effort, `${where}.cells[${j}].effort`, problems)
    }
    if (isObj(a.filler)) {
      checkKeys(a.filler, CELL_KEYS, `${where}.filler`, problems)
      checkLabel(a.filler.model, `${where}.filler.model`, problems)
      checkLabel(a.filler.effort, `${where}.filler.effort`, problems)
    }
    if (isObj(a.desktop)) for (const key of ['adapter', 'model', 'effort']) checkLabel(a.desktop[key], `${where}.desktop.${key}`, problems)

    const acct = {
      ...a,
      enabled: a.enabled !== false,
      unattended: a.unattended !== false,
      cells: (Array.isArray(a.cells) ? a.cells : []).map(c => ({ model: c?.model, effort: c?.effort ?? null })),
      idle: merge(defaults.idle, isObj(a.idle) ? a.idle : null),
      budget: merge(defaults.budget, isObj(a.budget) ? a.budget : null),
      meter: merge(defaults.meter, isObj(a.meter) ? a.meter : null),
      suites_per_cell: a.suites_per_cell ?? defaults.suites_per_cell,
      unit_timeout_seconds: a.unit_timeout_seconds ?? defaults.unit_timeout_seconds,
      filler: a.filler ?? defaults.filler,
    }
    if (typeof acct.config_dir === 'string' && acct.config_dir) acct.config_dir = path.resolve(baseDir, acct.config_dir)
    checkLimits(acct, where, problems)
    cfg.accounts.push(acct)
  }
  return { config: cfg, problems }
}

/**
 * Placeholder values that are still in a configuration ("replace-with-...",
 * "your-public-handle"). The loader accepts them, so that the example file loads and
 * `doctor` and the dry run can point at them. A real run refuses an account that has one.
 *
 * @param {object} config  a normalized configuration
 * @returns {{account: string|null, where: string, value: string}[]}  account is null for a
 *          value outside the accounts
 */
export function findPlaceholders(config) {
  const out = []
  const walk = (v, where, account) => {
    if (typeof v === 'string') {
      if (PLACEHOLDER_RE.test(v)) out.push({ account, where, value: v.length > 60 ? `${v.slice(0, 59)}…` : v })
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`, account))
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) walk(x, where ? `${where}.${k}` : k, account)
  }
  walk(config?.submitter, 'submitter', null)
  for (const a of config?.accounts ?? []) walk(a, '', a.id)
  return out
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
  const { config, problems } = normalizeConfig(raw, path.dirname(full), { requireKnownAdapter: true })
  if (problems.length) throw new Error(`problems in ${full}:\n  - ${problems.join('\n  - ')}`)
  return config
}
