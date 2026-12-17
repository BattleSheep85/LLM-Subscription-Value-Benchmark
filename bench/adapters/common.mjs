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
// "meter_probe", so its tokens count as own usage like any other.
//
// A failed readMeter may set `billing` (for example "api_key") when the failure itself shows
// that the login is not the subscription. The runner then ends the run as "skipped_auth".
// `turns` is whatever the harness counts as a turn. It is not comparable across harnesses.
//
// `overage` is true when paid overage is in use. `overage_enabled` is true when the harness
// shows that paid overage is switched on and could start. The runner then skips the run
// unless the account sets "allow_overage_enabled": true. Null means the harness does not say.

import path from 'node:path'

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

export function makeWindow({ id, kind, used_pp, step_pp, resets_at = null, scope = null, primary = null, unit = null }) {
  const w = { id, kind, used_pp: round(used_pp, 6), step_pp }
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
export function scrub(s) {
  return String(s)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/gi, '<home>')
    .replace(/\/(home|Users)\/[^/\s"']+/g, '<home>')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]+|gho_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|ya29\.[A-Za-z0-9_.-]+|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_.-]+)/g, '<secret>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
}

export function clip(s, max = 280) {
  const t = String(s).replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

export function resolveDir(p, base) {
  if (!p) return null
  return path.isAbsolute(p) ? p : path.resolve(base, p)
}
