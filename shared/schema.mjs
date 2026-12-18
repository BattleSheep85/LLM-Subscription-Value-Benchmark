// Result file format, version 1, and its validator.
//
// One result file records one run on one account: an ordered timeline of meter readings
// and workload units. Every published number is recomputed from this timeline plus
// data/pricing.json, so a result file holds measurements only and no conclusions.
//
// The validator is strict on purpose. Unknown keys are rejected, so nothing a harness
// prints (account ids, e-mail addresses, home directory paths) can reach a published file
// by accident. Strings are checked against patterns that look like personal data.

import { validateUsage } from './cost.mjs'
import { findPrivate } from './privacy.mjs'

export const SCHEMA_VERSION = 1
export const PROTOCOL_VERSION = '1.0.0'

export const STATUSES = ['ok', 'partial', 'skipped_not_idle', 'skipped_near_limit', 'skipped_auth', 'error']
export const RUN_KINDS = ['scheduled', 'manual', 'desktop_bracket']
export const WINDOW_KINDS = ['session', 'daily', 'weekly', 'monthly', 'other']
export const UNIT_ROLES = ['suite', 'filler', 'meter_probe', 'desktop']
export const SURFACES = ['cli', 'desktop', 'ide', 'web']
export const BILLING = ['subscription', 'api_key', 'credits', 'unknown']

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,95}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/

// Ids that become folder names: results/<submitter>/<account id>/<run id>.json. They must
// be safe as a folder name on Windows and must not be able to leave the results folder.
// So: no path separator, no ":", no "..", no dot at the end (Windows drops it), and not a
// Windows device name. bench/config.mjs applies the same rules before a run starts.
// Nobody ran this on Windows. The rules follow the documented Windows file name limits.
export const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
export const SUBMITTER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/
const WINDOWS_DEVICE_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i

function folderNameProblem(v, re) {
  if (typeof v !== 'string') return 'must be a string'
  if (!re.test(v)) return 'has an invalid format'
  if (v.includes('..')) return 'must not contain ".."'
  if (v.endsWith('.')) return 'must not end with "."'
  if (WINDOWS_DEVICE_RE.test(v)) return 'is a device name on Windows and cannot be a folder name'
  return null
}

/** Why a value cannot be an account id, or null when it can. */
export function accountIdProblem(v) {
  return folderNameProblem(v, ACCOUNT_ID_RE)
}

/** Why a value cannot be a submitter handle, or null when it can. */
export function submitterProblem(v) {
  return folderNameProblem(v, SUBMITTER_RE)
}

// The owner of an account chooses these labels, and the run id is built from the account
// id. A label shaped like an id is the owner's choice, so the id patterns do not apply to
// these three fields. The e-mail, home path and credential patterns still do.
export const OWNER_LABEL_PATHS = ['$.run_id', '$.account.id', '$.submitter']

/**
 * Strings in a result that look like private data. The patterns are the list in
 * shared/privacy.mjs, the same list the bench uses to scrub text, so the two agree.
 * Call it on a whole result (path "$") for the field rule above to apply.
 */
export function findPrivateData(value, path = '$') {
  const hits = []
  if (typeof value === 'string') {
    const skipKinds = OWNER_LABEL_PATHS.includes(path) ? ['id'] : []
    for (const why of findPrivate(value, { skipKinds })) hits.push(`${path}: ${why}`)
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => hits.push(...findPrivateData(v, `${path}[${i}]`)))
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      hits.push(...findPrivateData(k, `${path}.<key>`))
      hits.push(...findPrivateData(v, `${path}.${k}`))
    }
  }
  return hits
}

class Checker {
  constructor() {
    this.errors = []
  }
  err(path, msg) {
    this.errors.push(`${path}: ${msg}`)
  }
  keys(obj, path, required, optional = []) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      this.err(path, 'must be an object')
      return false
    }
    for (const k of required) if (!(k in obj)) this.err(path, `missing "${k}"`)
    const allowed = new Set([...required, ...optional])
    for (const k of Object.keys(obj)) if (!allowed.has(k)) this.err(path, `unknown key "${k}"`)
    return true
  }
  str(v, path, { max = 200, re = null, nullable = false } = {}) {
    if (v == null && nullable) return
    if (typeof v !== 'string') return this.err(path, 'must be a string')
    if (v.length > max) this.err(path, `longer than ${max} characters`)
    if (re && !re.test(v)) this.err(path, 'has an invalid format')
  }
  oneOf(v, path, list, { nullable = false } = {}) {
    if (v == null && nullable) return
    if (!list.includes(v)) this.err(path, `must be one of ${list.join(', ')}`)
  }
  num(v, path, { min = -Infinity, max = Infinity, nullable = false, integer = false } = {}) {
    if (v == null && nullable) return
    if (typeof v !== 'number' || !Number.isFinite(v)) return this.err(path, 'must be a finite number')
    if (integer && !Number.isInteger(v)) this.err(path, 'must be an integer')
    if (v < min || v > max) this.err(path, `must be between ${min} and ${max}`)
  }
  bool(v, path, { nullable = false } = {}) {
    if (v == null && nullable) return
    if (typeof v !== 'boolean') this.err(path, 'must be true or false')
  }
  iso(v, path, { nullable = false } = {}) {
    if (v == null && nullable) return
    if (typeof v !== 'string' || !ISO_RE.test(v) || Number.isNaN(Date.parse(v))) this.err(path, 'must be a UTC ISO 8601 timestamp ending in Z')
  }
}

function checkWindow(c, w, path) {
  if (!c.keys(w, path, ['id', 'kind', 'used_pp', 'step_pp'], ['resets_at', 'scope', 'primary', 'spread_pp', 'unit'])) return
  c.str(w.id, `${path}.id`, { re: ID_RE })
  c.oneOf(w.kind, `${path}.kind`, WINDOW_KINDS)
  // A meter can legitimately read a little over 100 (vendors document this).
  c.num(w.used_pp, `${path}.used_pp`, { min: -1, max: 1000 })
  c.num(w.step_pp, `${path}.step_pp`, { min: 1e-9, max: 100 })
  c.iso(w.resets_at, `${path}.resets_at`, { nullable: true })
  c.str(w.scope, `${path}.scope`, { nullable: true, max: 80 })
  c.bool(w.primary, `${path}.primary`, { nullable: true })
  c.num(w.spread_pp, `${path}.spread_pp`, { min: 0, max: 1000, nullable: true })
  c.oneOf(w.unit, `${path}.unit`, ['percent', 'count'], { nullable: true })
}

function checkMeterEvent(c, e, path) {
  if (!c.keys(e, path, ['seq', 'type', 'at', 'windows', 'source'], ['free', 'note'])) return
  c.iso(e.at, `${path}.at`)
  c.str(e.source, `${path}.source`, { re: ID_RE })
  c.bool(e.free, `${path}.free`, { nullable: true })
  c.str(e.note, `${path}.note`, { nullable: true, max: 300 })
  if (!Array.isArray(e.windows)) return c.err(`${path}.windows`, 'must be an array')
  const seen = new Set()
  e.windows.forEach((w, i) => {
    checkWindow(c, w, `${path}.windows[${i}]`)
    if (w && seen.has(w.id)) c.err(`${path}.windows[${i}].id`, 'duplicate window id in one reading')
    if (w) seen.add(w.id)
  })
}

function checkUnitEvent(c, e, path) {
  const req = ['seq', 'type', 'at', 'role', 'cell', 'task', 'duration_ms', 'ok', 'usage_by_model']
  const opt = ['task_ok', 'turns', 'reported_cost_usd', 'billing', 'overage', 'effort_effective', 'error', 'cache_ttl', 'premium', 'files_created']
  if (!c.keys(e, path, req, opt)) return
  c.iso(e.at, `${path}.at`)
  c.oneOf(e.role, `${path}.role`, UNIT_ROLES)
  if (c.keys(e.cell, `${path}.cell`, ['model', 'effort'])) {
    c.str(e.cell.model, `${path}.cell.model`, { re: ID_RE })
    c.str(e.cell.effort, `${path}.cell.effort`, { re: ID_RE, nullable: true })
  }
  c.str(e.task, `${path}.task`, { re: ID_RE })
  c.num(e.duration_ms, `${path}.duration_ms`, { min: 0, max: 86_400_000 })
  c.bool(e.ok, `${path}.ok`)
  c.bool(e.task_ok, `${path}.task_ok`, { nullable: true })
  c.num(e.turns, `${path}.turns`, { min: 0, max: 100000, nullable: true, integer: true })
  c.num(e.files_created, `${path}.files_created`, { min: 0, max: 1000000, nullable: true, integer: true })
  c.num(e.reported_cost_usd, `${path}.reported_cost_usd`, { min: 0, max: 1e6, nullable: true })
  c.oneOf(e.billing, `${path}.billing`, BILLING, { nullable: true })
  c.bool(e.overage, `${path}.overage`, { nullable: true })
  c.str(e.effort_effective, `${path}.effort_effective`, { nullable: true, max: 40 })
  c.str(e.error, `${path}.error`, { nullable: true, max: 300 })
  c.str(e.cache_ttl, `${path}.cache_ttl`, { nullable: true, max: 20 })
  c.str(e.premium, `${path}.premium`, { nullable: true, max: 80 })
  // usage_by_model is null only when the surface cannot report tokens (some desktop apps).
  if (e.usage_by_model === null) {
    if (e.role !== 'desktop') c.err(`${path}.usage_by_model`, 'may be null only for desktop units')
  } else if (!e.usage_by_model || typeof e.usage_by_model !== 'object' || Array.isArray(e.usage_by_model)) {
    c.err(`${path}.usage_by_model`, 'must be an object or null')
  } else {
    for (const [model, u] of Object.entries(e.usage_by_model)) {
      if (!ID_RE.test(model)) c.err(`${path}.usage_by_model`, `invalid model id "${model.slice(0, 40)}"`)
      for (const msg of validateUsage(u)) c.err(`${path}.usage_by_model.${model}`, msg)
      const extra = Object.keys(u || {}).filter(k => !['input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output', 'reasoning', 'requests', 'max_prompt_tokens'].includes(k))
      if (extra.length) c.err(`${path}.usage_by_model.${model}`, `unknown keys ${extra.join(', ')}`)
    }
  }
}

/**
 * Validate a result object. Returns a list of problems, empty when the file is valid.
 * @param {any} r
 * @returns {string[]}
 */
export function validateResult(r) {
  const c = new Checker()
  const req = ['schema_version', 'protocol_version', 'run_id', 'kind', 'status', 'submitter', 'account', 'harness', 'started_at', 'finished_at', 'events', 'flags']
  const opt = ['status_detail', 'idle_check', 'budget', 'notes', 'workload']
  if (!c.keys(r, '$', req, opt)) return c.errors
  if (r.schema_version !== SCHEMA_VERSION) c.err('$.schema_version', `must be ${SCHEMA_VERSION}`)
  c.str(r.protocol_version, '$.protocol_version', { re: /^\d+\.\d+\.\d+$/ })
  c.str(r.run_id, '$.run_id', { re: /^[A-Za-z0-9][A-Za-z0-9_.-]{5,119}$/ })
  c.oneOf(r.kind, '$.kind', RUN_KINDS)
  c.oneOf(r.status, '$.status', STATUSES)
  c.str(r.status_detail, '$.status_detail', { nullable: true, max: 300 })
  const submitterWhy = submitterProblem(r.submitter)
  if (submitterWhy) c.err('$.submitter', submitterWhy)
  c.iso(r.started_at, '$.started_at')
  c.iso(r.finished_at, '$.finished_at')
  c.str(r.notes, '$.notes', { nullable: true, max: 500 })

  if (c.keys(r.account, '$.account', ['id', 'plan', 'vendor'])) {
    const idWhy = accountIdProblem(r.account.id)
    if (idWhy) c.err('$.account.id', idWhy)
    c.str(r.account.plan, '$.account.plan', { re: ID_RE })
    c.str(r.account.vendor, '$.account.vendor', { re: ID_RE })
  }
  if (c.keys(r.harness, '$.harness', ['adapter', 'surface', 'version', 'os', 'bench_version'])) {
    c.str(r.harness.adapter, '$.harness.adapter', { re: ID_RE })
    c.oneOf(r.harness.surface, '$.harness.surface', SURFACES)
    c.str(r.harness.version, '$.harness.version', { nullable: true, max: 60 })
    c.str(r.harness.os, '$.harness.os', { max: 20 })
    c.str(r.harness.bench_version, '$.harness.bench_version', { max: 40 })
  }
  if (r.idle_check != null && c.keys(r.idle_check, '$.idle_check', ['wait_seconds', 'moved', 'other_processes'], ['attempts'])) {
    c.num(r.idle_check.wait_seconds, '$.idle_check.wait_seconds', { min: 0, max: 86400 })
    c.bool(r.idle_check.moved, '$.idle_check.moved')
    c.num(r.idle_check.other_processes, '$.idle_check.other_processes', { min: 0, max: 10000, integer: true })
    c.num(r.idle_check.attempts, '$.idle_check.attempts', { min: 0, max: 1000, integer: true, nullable: true })
  }
  if (r.budget != null && c.keys(r.budget, '$.budget', ['max_pp', 'target_rel_half_width'], ['stop_at_used_pp', 'max_units'])) {
    if (!r.budget.max_pp || typeof r.budget.max_pp !== 'object') c.err('$.budget.max_pp', 'must be an object')
    else for (const [k, v] of Object.entries(r.budget.max_pp)) c.num(v, `$.budget.max_pp.${k}`, { min: 0, max: 100 })
    c.num(r.budget.target_rel_half_width, '$.budget.target_rel_half_width', { min: 0, max: 10 })
    c.num(r.budget.stop_at_used_pp, '$.budget.stop_at_used_pp', { min: 0, max: 100, nullable: true })
    c.num(r.budget.max_units, '$.budget.max_units', { min: 0, max: 100000, integer: true, nullable: true })
  }
  // The task list of one suite, in order. The analysis uses it to tell a whole suite from
  // a cell that a budget cut short.
  if (r.workload != null && c.keys(r.workload, '$.workload', ['suite'])) {
    if (!Array.isArray(r.workload.suite) || r.workload.suite.length < 1 || r.workload.suite.length > 50) c.err('$.workload.suite', 'must be a list of 1 to 50 task ids')
    else r.workload.suite.forEach((t, i) => c.str(t, `$.workload.suite[${i}]`, { re: ID_RE }))
  }
  if (!Array.isArray(r.flags)) c.err('$.flags', 'must be an array')
  else r.flags.forEach((f, i) => c.str(f, `$.flags[${i}]`, { re: ID_RE }))

  if (!Array.isArray(r.events)) {
    c.err('$.events', 'must be an array')
  } else {
    let prevSeq = -1
    let prevAt = null
    r.events.forEach((e, i) => {
      const path = `$.events[${i}]`
      if (!e || typeof e !== 'object') return c.err(path, 'must be an object')
      if (!Number.isInteger(e.seq) || e.seq <= prevSeq) c.err(`${path}.seq`, 'must be an increasing integer')
      prevSeq = Number.isInteger(e.seq) ? e.seq : prevSeq
      if (e.type === 'meter') checkMeterEvent(c, e, path)
      else if (e.type === 'unit') checkUnitEvent(c, e, path)
      else c.err(`${path}.type`, 'must be "meter" or "unit"')
      // Compare as times: in text, "00.5Z" sorts before "00Z".
      if (typeof e.at === 'string' && prevAt && Date.parse(e.at) < Date.parse(prevAt)) c.err(`${path}.at`, 'goes back in time')
      if (typeof e.at === 'string') prevAt = e.at
    })
    if (r.status === 'ok') {
      const meters = r.events.filter(e => e && e.type === 'meter').length
      const units = r.events.filter(e => e && e.type === 'unit').length
      if (meters < 2) c.err('$.events', 'an "ok" run needs at least two meter readings')
      if (units < 1) c.err('$.events', 'an "ok" run needs at least one unit')
    }
  }
  if (typeof r.started_at === 'string' && typeof r.finished_at === 'string' && Date.parse(r.finished_at) < Date.parse(r.started_at)) {
    c.err('$.finished_at', 'is before started_at')
  }
  for (const hit of findPrivateData(r)) c.errors.push(`private data check, ${hit}`)
  return c.errors
}

/** Validate data/pricing.json. */
export function validatePricing(p) {
  const c = new Checker()
  if (!c.keys(p, '$', ['schema_version', 'currency', 'unit', 'models'], ['notes'])) return c.errors
  if (p.currency !== 'USD') c.err('$.currency', 'must be USD')
  if (p.unit !== 'per_million_tokens') c.err('$.unit', 'must be per_million_tokens')
  if (!Array.isArray(p.models)) return [...c.errors, '$.models: must be an array']
  p.models.forEach((m, i) => {
    const path = `$.models[${i}]`
    const req = ['vendor', 'model', 'prices', 'source_url', 'retrieved']
    const opt = ['match', 'effective_from', 'tiers', 'api_default_cache_write', 'verified', 'notes']
    if (!c.keys(m, path, req, opt)) return
    c.str(m.vendor, `${path}.vendor`, { re: ID_RE })
    c.str(m.model, `${path}.model`, { re: ID_RE })
    c.str(m.source_url, `${path}.source_url`, { re: /^https:\/\//, max: 400 })
    c.str(m.retrieved, `${path}.retrieved`, { re: /^\d{4}-\d{2}-\d{2}$/ })
    c.str(m.effective_from, `${path}.effective_from`, { re: /^\d{4}-\d{2}-\d{2}$/, nullable: true })
    c.oneOf(m.verified, `${path}.verified`, ['primary_page', 'search_excerpt', 'community', 'harness_cross_check'], { nullable: true })
    const priceKeys = ['input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output']
    const checkPrices = (pr, pp, requireBase) => {
      if (!pr || typeof pr !== 'object') return c.err(pp, 'must be an object')
      for (const k of Object.keys(pr)) if (!priceKeys.includes(k)) c.err(pp, `unknown price key "${k}"`)
      for (const k of priceKeys) if (pr[k] != null) c.num(pr[k], `${pp}.${k}`, { min: 0, max: 100000 })
      if (requireBase) for (const k of ['input', 'output']) if (pr[k] == null) c.err(pp, `missing "${k}"`)
    }
    checkPrices(m.prices, `${path}.prices`, true)
    if (m.api_default_cache_write != null) {
      c.oneOf(m.api_default_cache_write, `${path}.api_default_cache_write`, ['cache_write_5m', 'cache_write_1h'])
      // Otherwise cost.mjs would price those writes at the plain input price without a flag.
      if (m.prices && typeof m.prices === 'object' && m.prices[m.api_default_cache_write] == null) {
        c.err(`${path}.api_default_cache_write`, `names "${m.api_default_cache_write}", which has no price in this row`)
      }
    }
    if (m.tiers != null) {
      if (!Array.isArray(m.tiers)) c.err(`${path}.tiers`, 'must be an array')
      else
        m.tiers.forEach((t, j) => {
          if (!c.keys(t, `${path}.tiers[${j}]`, ['when', 'prices'])) return
          c.num(t.when?.max_prompt_tokens_over, `${path}.tiers[${j}].when.max_prompt_tokens_over`, { min: 1, integer: true })
          checkPrices(t.prices, `${path}.tiers[${j}].prices`, false)
        })
    }
  })
  return c.errors
}

/** Validate data/plans.json. */
export function validatePlans(p) {
  const c = new Checker()
  if (!c.keys(p, '$', ['schema_version', 'plans'], ['notes'])) return c.errors
  if (!Array.isArray(p.plans)) return [...c.errors, '$.plans: must be an array']
  const ids = new Set()
  p.plans.forEach((pl, i) => {
    const path = `$.plans[${i}]`
    const req = ['id', 'vendor', 'name', 'price_usd_month', 'claims', 'source_url', 'retrieved']
    const opt = ['notes', 'verified', 'former_names']
    if (!c.keys(pl, path, req, opt)) return
    c.str(pl.id, `${path}.id`, { re: ID_RE })
    if (ids.has(pl.id)) c.err(`${path}.id`, 'duplicate plan id')
    ids.add(pl.id)
    c.str(pl.vendor, `${path}.vendor`, { re: ID_RE })
    c.str(pl.name, `${path}.name`, { max: 80 })
    c.num(pl.price_usd_month, `${path}.price_usd_month`, { min: 0, max: 100000 })
    c.str(pl.source_url, `${path}.source_url`, { re: /^https:\/\//, max: 400 })
    c.str(pl.retrieved, `${path}.retrieved`, { re: /^\d{4}-\d{2}-\d{2}$/ })
    c.oneOf(pl.verified, `${path}.verified`, ['primary_page', 'search_excerpt', 'community'], { nullable: true })
    if (!Array.isArray(pl.claims)) return c.err(`${path}.claims`, 'must be an array')
    pl.claims.forEach((cl, j) => {
      const cp = `${path}.claims[${j}]`
      if (!c.keys(cl, cp, ['relative_to', 'window_kind', 'multiple', 'quote', 'source_url'], ['notes'])) return
      c.str(cl.relative_to, `${cp}.relative_to`, { re: ID_RE })
      c.oneOf(cl.window_kind, `${cp}.window_kind`, [...WINDOW_KINDS, 'unspecified'])
      c.num(cl.multiple, `${cp}.multiple`, { min: 0, max: 100000 })
      c.str(cl.quote, `${cp}.quote`, { max: 400 })
      c.str(cl.source_url, `${cp}.source_url`, { re: /^https:\/\//, max: 400 })
    })
  })
  for (const pl of p.plans) {
    for (const cl of pl.claims || []) if (cl && !ids.has(cl.relative_to)) c.err(`$.plans(${pl.id}).claims`, `relative_to "${cl.relative_to}" is not a known plan id`)
  }
  return c.errors
}
