// Helpers shared by the adapters, and the adapter contract.
//
// An adapter drives ONE official harness in its documented non-interactive mode and
// reports back in vendor-neutral shapes. The rules every adapter follows:
//
//   1. Use the vendor's own unmodified program. No direct calls to private endpoints, no
//      reading of stored credentials, no user-interface automation.
//   2. Report tokens in the normalized shape from shared/cost.mjs. Never report dollars for
//      the published figures (a harness-reported cost is kept only as a cross-check).
//   3. Report meter windows with neutral ids ("session", "weekly", "weekly:<scope>") and the
//      display step the source really has. Never copy an account or organization id.
//   4. Fail closed: when billing cannot be shown to be the subscription, say so.
//
// Contract (all methods async):
//
//   probe()      -> { ok, version, billing, problems: string[], info: object }
//   readMeter()  -> { ok, windows: Window[], source, free, probeUnit?: UnitFields, overage?: boolean|null,
//                     overage_enabled?: boolean|null, limited?: boolean, note?: string, error?: string,
//                     billing?: string }
//   runUnit({ prompt, profile, cell, cwd, timeoutMs })
//                -> { ok, usage_by_model, turns, reported_cost_usd, billing, overage, effort_effective,
//                     cache_ttl, error, duration_ms, limited?: boolean }
//
// `probeUnit` is set when reading the meter itself used plan allowance (some harnesses show
// the meter only on a model response). The runner records it as a unit of role
// "meter_probe". Its tokens count as work only when it ran on the model of the block it
// falls in (see the probe paragraph of docs/METHODOLOGY.md). Its `billing` is checked
// on every reading, as for a unit: a value other than "subscription" or "unknown" ends the
// run as "skipped_auth" before the first unit, and stops it with the flag
// not_subscription_billing after that. The idle check allows the small rise of the meter
// that the probe itself causes (PROBE_ALLOWANCE_PP in bench/runner.mjs).
//
// A failed readMeter may set `billing` (for example "api_key") when the failure itself shows
// that the login is not the subscription. The runner then ends the run as "skipped_auth".
// `turns` is whatever the harness counts as a turn. It is not comparable across harnesses.
//
// Rules that every adapter follows in the same way:
//   - The harness runs with its default tool set. Rights are limited with the permission
//     mechanism of the harness only. A meter probe request may switch tools off.
//   - A unit fails when substitutedModel() names another model than the cell asked for.
//   - A meter value is passed on as the harness gave it (meterValue), never rounded to whole
//     percent, and its step comes from stepTracker().
//
// `overage` is true when paid overage is in use. `overage_enabled` is true when the harness
// shows that paid overage is switched on and could start. The runner checks it on every
// reading: it skips the run before the first unit, or stops it after that, unless the
// account sets "allow_overage_enabled": true. Null means the harness does not say.

import os from 'node:os'
import path from 'node:path'
import { scrub as scrubPrivate, findPrivate } from '../../shared/privacy.mjs'

/** Convert epoch seconds, epoch milliseconds or an ISO string to a UTC ISO string. */
export function toIso(x) {
  if (x == null || x === '') return null
  let ms
  if (typeof x === 'number') ms = x < 1e12 ? x * 1000 : x
  else ms = Date.parse(x)
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** Lower-case id fragment from free text ("Some Model 1.5" -> "some-model-1.5"). */
export function slug(s, max = 40) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max) || 'x'
}

/**
 * True when a name from a harness looks like private data (an e-mail address, a credential,
 * a long id). The raw text is checked before slug(), because slug() turns "@" into "-" and
 * an e-mail address would then pass every pattern. The slug is checked too, because it can
 * form a pattern that the raw text does not have. Such a name must not become part of an id.
 */
export function looksPrivate(name) {
  const s = String(name ?? '')
  return findPrivate(s).length > 0 || findPrivate(slug(s)).length > 0
}

export function makeWindow({ id, kind, used_pp, step_pp, resets_at = null, scope = null, primary = null, unit = null }) {
  const w = { id, kind, used_pp: round(used_pp, 6), step_pp: round(step_pp, 6) }
  if (resets_at) w.resets_at = resets_at
  if (scope) w.scope = scope
  if (primary != null) w.primary = primary
  if (unit) w.unit = unit
  return w
}

export function round(x, digits) {
  const f = 10 ** digits
  return Math.round(x * f) / f
}

/**
 * Display step of each meter source, kept for one run. Same rule for every vendor.
 *
 * The step is a property of the source, not of one value. A source that showed 13.2 once
 * is a one-decimal source, also when a later value is exactly 13. So the tracker keeps the
 * finest decimal place it has seen per source: whole numbers only give 1, one decimal gives
 * 0.1, two or more give 0.01. A step that the vendor documents, or that the account sets,
 * replaces the rule. The analysis uses the smallest step a source declared in a run.
 *
 * @param {{documented?: number|null, configured?: number|null}} [fixed]
 * @returns {(source: string, value: number) => number}  the step to declare for this reading
 */
export function stepTracker({ documented = null, configured = null } = {}) {
  const finest = new Map()
  const usable = x => typeof x === 'number' && Number.isFinite(x) && x > 0
  return function stepFor(source, value) {
    if (usable(configured)) return configured
    if (usable(documented)) return documented
    const v = round(Number(value), 4)
    let step = 0.01
    if (Number.isInteger(v)) step = 1
    else if (Number.isInteger(round(v * 10, 3))) step = 0.1
    const prev = finest.get(source)
    const next = prev == null ? step : Math.min(prev, step)
    finest.set(source, next)
    return next
  }
}

/** A meter value as the harness gave it, with float noise removed (at most 4 decimals). */
export function meterValue(x) {
  return round(Number(x), 4)
}

// A reported model id may carry a date stamp, a version tag or a bracket suffix that the
// requested id does not have ("name-20260101", "name-2026-01-01", "name@3", "name[1m]").
// Nothing else counts as the same model: "name-mini" is another model.
const MODEL_SUFFIX = /^(-\d{4}-\d{2}-\d{2}|-\d{6,8}|@[A-Za-z0-9._-]+|\[[^\]]*\])+$/

export function sameModel(a, b) {
  const x = String(a ?? '').toLowerCase()
  const y = String(b ?? '').toLowerCase()
  if (!x || !y) return false
  if (x === y) return true
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  return long.startsWith(short) && MODEL_SUFFIX.test(long.slice(short.length))
}

/** The model that produced most of the output tokens of a unit, or null. */
export function mainModel(usageByModel) {
  let best = null
  let most = -1
  for (const [model, u] of Object.entries(usageByModel ?? {})) {
    const out = Number(u?.output) || 0
    if (out > most) {
      most = out
      best = model
    }
  }
  return best
}

/**
 * Model substitution check, the same for every adapter. A unit must fail when the model
 * that did most of the work is not the model the cell asked for.
 *
 * @param {string} requested  the model id of the cell
 * @param {object} usageByModel  normalized usage of the unit
 * @param {string[]} [aliases]  other names the harness itself gave for the requested model
 *                              (for example the resolved id in its start-up event)
 * @returns {string|null}  the id of the other model, or null when the unit ran as asked
 *                         or reports no model at all
 */
export function substitutedModel(requested, usageByModel, aliases = []) {
  const main = mainModel(usageByModel)
  if (!main) return null
  const names = [requested, ...aliases].filter(n => typeof n === 'string' && n)
  return names.some(n => sameModel(n, main)) ? null : main
}

/**
 * The command for a harness: a string ("some-cli") or an array (["node", "fake.mjs"]).
 * Returns the program and the arguments that come before the adapter's own.
 */
export function commandParts(configured, fallback) {
  const c = configured ?? fallback
  if (Array.isArray(c)) {
    if (!c.length || c.some(p => typeof p !== 'string')) throw new Error('command must be a string or an array of strings')
    return { cmd: c[0], pre: c.slice(1) }
  }
  if (typeof c !== 'string' || !c) throw new Error('command must be a string or an array of strings')
  return { cmd: c, pre: [] }
}

/** Short, private-data-free description of a failed process for the `error` field. */
export function describeFailure(r, extra = '') {
  if (r.spawnError) return clip(`could not start the harness: ${scrub(r.spawnError)}`)
  if (r.timedOut) return 'timed out'
  const tail = scrub((r.stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | '))
  return clip(`exit ${r.code}${extra ? ` ${extra}` : ''}${tail ? `: ${tail}` : ''}`)
}

/** Remove things that must not reach a published file from free text. */
// The patterns live in shared/privacy.mjs, in one list that the result validator uses too.
// The home folder of the user who runs the benchmark is removed first and as a whole, so a
// home outside the usual places leaves no name behind.
export function scrub(s) {
  let home = null
  try {
    home = os.homedir()
  } catch {
    /* no home folder is known: the patterns still apply */
  }
  return scrubPrivate(s, { homes: home ? [home] : [] })
}

export function clip(s, max = 280) {
  const t = String(s).replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

export function resolveDir(p, base) {
  if (!p) return null
  return path.isAbsolute(p) ? p : path.resolve(base, p)
}
