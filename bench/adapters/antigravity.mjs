// Adapter: Antigravity command line (`agy`), on a Google account login with a Google AI plan.
//
// Gemini CLI stopped serving Google AI Pro and Ultra accounts on 2026-06-18. Those plans use
// this command line. The program is closed source. Every fact below comes from its public
// documents (antigravity.google/docs, read 2026-12-17) or its changelog (the latest entry on
// that date was 1.5.30) unless it is marked as unverified. Unverified facts are detected and
// reported, never assumed. No task unit ran against the live service, and nothing ran on
// Windows. The commands that docs/AUDIT.md lists under "What ran live" ran against
// agy 1.6.0 on Linux. Tests use the fake in tests/fakes.
//
// Vendor-specific choices made here (each one belongs in docs/AUDIT.md as well):
//
//   Harness version   `agy --version` is recorded. Versions older than 1.5.28 are refused:
//                     `agy usage` exists from 1.5.22, `agy login --status` and the rule that
//                     JSON leaves out a missing remaining value (instead of printing 0) from
//                     1.5.28, and before 1.5.24 print mode could resume unrelated interrupted
//                     conversations in the background and spend quota on them. A version
//                     newer than 1.6.0 (the newest checked) is used and noted.
//   Meter source      `agy usage --json`. The changelog says it reads quota "without starting
//                     a conversation" and without spending quota, so every reading is free.
//                     A Google collaborator advised against frequent polling of this
//                     meter, because each read makes the server refresh the quota (issue
//                     2053 of the CLI repository). Users also report readings that bounce by
//                     about one point and are not always monotonic (not verified). The
//                     adapter balances the two. A reading is one read (meter.reads) when it
//                     equals the reading before it. When any window differs from the reading
//                     before it, and for the first reading of a run, the adapter takes more
//                     reads (up to meter.reads_on_change in all, default 3,
//                     meter.read_gap_seconds apart, default 2). It reports the median as
//                     used_pp and the largest minus the smallest read as spread_pp. So one
//                     bounced read cannot look like a meter step, and a quiet meter costs
//                     one read. used_pp = (1 - remaining_fraction) * 100, with float noise
//                     removed (at most 4 decimals). A value is never rounded to whole percent.
//   Meter step        The true display step is not verified: one user reports one-point steps
//                     with a fixed offset, another reports values far finer than one point.
//                     So the step is not assumed. It belongs to the source for the whole run
//                     (stepTracker in common.mjs, the same rule as in every adapter): the
//                     finest decimal place the reads of this run have shown, which gives 1,
//                     0.1 or 0.01. The account can set meter.step_pp after a calibration run.
//                     That value replaces the rule. Known weak point: a display that moves in
//                     one-point steps with a fixed offset (9.5, 10.5, 11.5) shows one decimal,
//                     so the rule declares 0.1 where the true step is 1. Set meter.step_pp to
//                     1 for such an account. The median of an even number of reads can lie
//                     between two display values. The step is taken from the reads, not from
//                     the median.
//   Meter shape       Only one community sample of the nesting exists (groups[].buckets[]),
//                     and a model drafted the issue it came from. The parser does not depend
//                     on any nesting: it takes every object that carries a numeric
//                     remaining_fraction, wherever it sits, with the bucket id from its `id`
//                     field or from its key in a map (the status line payload shape).
//   Windows           Bucket ids are community names: gemini-5h -> "session", gemini-weekly
//                     -> "weekly" (primary). Other "<group>-5h" / "<group>-weekly" ids, such
//                     as 3p-5h and 3p-weekly (third-party models), become "session:<group>" /
//                     "weekly:<group>" with scope <group>. A `window` field is used when the id
//                     has no suffix. Anything else is kept as "other:<id>". A bucket with only
//                     a remaining count (remaining_amount) has no known limit, so it cannot be
//                     converted to points. Its id is named in the reading's note instead. A
//                     reset_time at or before 1970-01-02 (seen at 100 % remaining) is dropped.
//   Overage           Paid AI-credit overage exists. The documented setting is `useG1Credits`,
//                     a boolean with the default false (docs/cli/reference, read 2026-12-17).
//                     Older names seen were `UseG1Credits`, `use_ai_credits` and, in /config,
//                     "Use AI Credits". The probe reads any of these names by passing the
//                     per-run `--settings` file (`useG1Credits: false`) to
//                     `agy --settings <file> -p /config --output-format json` (verified on
//                     agy 1.6.0: zero quota, and `--settings` overrides host `useG1Credits`
//                     for the session). Billing is "subscription" when the effective session
//                     config shows AI credits off (or when `allow_overage_enabled` is true).
//                     If the setting cannot be found, billing is "unknown" and the run carries
//                     the flag ai_credit_setting_unverified. Only the documented name is
//                     written to `--settings`, because the CLI checks it against its schema.
//                     A number under a key that names credits in the usage output is followed
//                     during the run: a drop is reported as overage (field name unverified).
//                     Every reading also reports `overage_enabled` from the effective /config
//                     answer: true when credits stay on, false when off, null when not found
//                     or before probe(). When credits stay on despite `--settings`, probe()
//                     refuses the run unless `allow_overage_enabled` is true (matching the
//                     runner gate used by every adapter).
//   Slash commands    `/config` and `/permissions` are fixed, documented read-only commands
//                     and are passed as the value of -p, the documented form. They are not
//                     sent on stdin, because a slash command the CLI did not recognise there
//                     would go to the model as a prompt and spend quota.
//   Billing           "subscription" only when all of these hold: no API key, ADC or gateway
//                     variable reaches the program, `agy login --status` exits 0, `agy usage`
//                     returns at least one bucket (under a Gemini API key it exits 2), /config
//                     shows no `modelProvider` override and shows effective AI credits off
//                     (or `allow_overage_enabled` is true). "api_key"
//                     when usage exits 2, /config shows modelProvider "gemini", or an API key
//                     variable is kept. Otherwise "unknown". A Workspace or Enterprise sign-in
//                     also has account quota and cannot be told apart from a consumer plan by
//                     any documented output. The plan id in the configuration names the plan.
//   Prompt            On stdin, with `--print -` as the final arguments (verified on agy 1.6.0:
//                     bare `--print` exits with code 2 "flag needs an argument: -print",
//                     while `--print -` reads the prompt from stdin). A prompt as an inline
//                     argument would put task text in the process list, so stdin is used.
//   Rights            The documented values of `--mode` are `accept-edits`, `auto` and `plan`.
//                     The default mode is the setting `agentMode` with the value "" (docs/cli/
//                     reference). Read-only tasks pass no `--mode` and set `agentMode` to ""
//                     in the per-run settings file. In that mode edits and commands need
//                     approval, and the headless page says that a tool action that needs
//                     approval it cannot get "is soft-denied: the run continues". Edit tasks
//                     run with `--mode accept-edits` (file edits in the workspace go ahead)
//                     and one allow rule, `command(node --test)`. Every other command needs
//                     approval and is soft-denied. Auto mode (the default of `agy -p` since
//                     1.5.7 where it is available) is never used: it runs some commands with
//                     no approval. Rules saved in the user's own settings may still apply.
//                     The probe counts them and flags the run.
//                     The settings file also sets `toolPermission` to its documented default
//                     "request-review", so a preset in the user's own settings ("always-
//                     proceed" or "strict") does not change the rights of a task.
//   Tool set          Units run with the default tool set of the CLI. No flag and no setting
//                     of this adapter removes a tool, and no deny rule is set, so read and
//                     edit tasks see the same tools. Rights are limited by the mode and the
//                     allow rule above only.
//   Sandbox           Every unit passes `--sandbox`, so an approved command runs in the
//                     terminal sandbox, inside the work folder and with no unapproved
//                     network. The page on unattended runs says "Keep the sandbox on"
//                     (docs/learn/permissions-and-unattended-runs, read 2026-12-17). The
//                     reference says the flag has no effect where the machine has no
//                     sandbox. Whether `node --test` works inside it on Windows is not
//                     verified.
//   Isolation         `--disable-slash-commands`, a fresh work folder and a fresh conversation
//                     per unit, no `--agent` (a custom agent was billed at a 4x quota rate for
//                     a time), no Orchestrator unless a cell names it. The CLI has no
//                     documented switch to skip user-level rules (~/.gemini/GEMINI.md,
//                     ~/.gemini/AGENTS.md, ~/.gemini/config/, ~/.agents/skills), so the probe
//                     checks only whether such files exist and flags the run if they do.
//                     Hidden files such as .keep do not count. Of all these files only the
//                     MCP config is read, to see whether it names a server. One that names
//                     none does not count. The login sits in the OS keyring and has no
//                     documented way to move, so one OS user holds one Google account and
//                     config_dir is refused.
//   Time limit        The process is ended at the unit time limit. The page on unattended
//                     runs says to pass `--print-timeout` because there is no default
//                     timeout. The adapter passes the account's print_timeout, or else the
//                     unit time limit less one minute in whole minutes (14m for 15 minutes).
//                     The documents show values such as 15m and 10m and the default 0s.
//   Token mapping     The JSON result has one `usage` object: input_tokens, output_tokens,
//                     thinking_tokens, cache_read_tokens, total_tokens (docs/cli/headless,
//                     read 2026-12-17). The page states no meaning for each count, but its
//                     examples settle it. In the two-turn example the first step has
//                     input_tokens 30384 and no cache read, and the second step has
//                     input_tokens 278 and cache_read_tokens 30214: so cache reads are not
//                     inside input_tokens. In every example total_tokens equals input_tokens
//                     plus output_tokens, so cache reads are not inside the total either.
//                     Thinking is inside output: in a one-sentence answer output_tokens is
//                     582 and thinking_tokens 551. That documented reading is used whenever
//                     the total fits it. Otherwise each other reading is checked against
//                     total_tokens. One fit is used as is. Several fits that give the same
//                     numbers are fine. Several fits that differ use the first one in a fixed
//                     order. No fit, or no total, uses the documented reading where the
//                     numbers allow it, so nothing is counted twice. A run flag says which case
//                     applied (the result file has no per-unit field for it). No per-model split is
//                     reported, so all tokens go to the cell's model (or to a `model` field,
//                     if the result has one). The documented examples have no cache write
//                     count. A `cache_write_tokens` or `cache_creation_tokens` field, if a
//                     result has one, goes to the short-lived cache write class.
//   Model check       The documented JSON result has no model field. The `init` event of
//                     stream-json has `model` only when it is overridden. The headless page
//                     says that an unknown `--model` ends the run with an ERROR status and
//                     does not fall back to another model. When a result has
//                     a `model` field with a plain id, all tokens go to that id, and the unit
//                     fails when it is not the model of the cell (substitutedModel in
//                     common.mjs, the same code as in every adapter). The CLI gives no alias
//                     list. So a result that names the cell's model in another form, for
//                     example with the effort in the name, fails the unit, and the error
//                     names both ids. A `model` field that is not a plain id cannot be
//                     compared: the tokens go to the cell's model and the run carries the
//                     flag reported_model_unreadable. When the result names no model, a
//                     substitution cannot be seen.
//   Unit errors       Exit code 3 or an `AGY_ERROR` line (model or agent error, print
//                     timeout), a result `status` other than SUCCESS, a `finished_reason`
//                     (the field is left out when a turn ends normally), a result with no
//                     tokens at all, or a result that names another model fail the unit.
//                     Limit messages ("usage limit reached", "quota reached", "balance is too
//                     low") set `limited`.
//   Environment       GEMINI_API_KEY, GOOGLE_API_KEY, AGY_ADC_AUTH, GOOGLE_GEMINI_BASE_URL,
//                     GOOGLE_APPLICATION_CREDENTIALS and AGY_LLM_GATEWAY_MODELS are removed
//                     (each one moves a run to another billing route). GOOGLE_GENAI_USE_VERTEXAI
//                     and GOOGLE_CLOUD_PROJECT are removed as a precaution. The research did
//                     not establish that this program reads them.
//   Local activity    Modification times of files under both ~/.gemini/antigravity-cli/
//                     conversations (CLI) and ~/.gemini/antigravity/conversations (Desktop
//                     app, which shares the same account quota), ignoring the conversations
//                     this adapter started. No file contents are read.
//   Privacy           From /config, /permissions and usage output only booleans, counts,
//                     bucket ids and numbers are kept. Error text is scrubbed and clipped.
//                     The MCP config file is read only to see whether it names a server.
//                     A bucket id or map key that looks like private data (an e-mail
//                     address, a credential, a long id) is checked before it is made into an
//                     id, and is replaced by the bucket's position in the answer
//                     ("bucket-<n>", with its 5h or weekly suffix kept).

import os from 'node:os'
import path from 'node:path'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { runCommand, buildEnv, parseJsonLines, sleep as realSleep } from '../proc.mjs'
import { emptyUsage } from '../../shared/cost.mjs'
import { toIso, slug, makeWindow, commandParts, describeFailure, clip, scrub, stepTracker, meterValue, substitutedModel, looksPrivate } from './common.mjs'

export const ID = 'antigravity'
export const VENDOR = 'google'

// Account keys and meter keys that only this adapter reads. The configuration loader
// refuses a key it does not know. The loader reads its copy of this list from
// ADAPTER_CONFIG_KEYS in index.mjs. The two lists must be the same (a test compares them).
export const CONFIG_KEYS = {
  account: ['command', 'config_dir', 'scrub_env', 'keep_env', 'print_timeout', 'conversations_dir'],
  meter: ['reads', 'reads_on_change', 'read_gap_seconds', 'read_timeout_seconds', 'step_pp'],
}

// Name of the one meter source, as recorded with each reading.
export const SOURCE = 'agy_usage_json'

export const MIN_VERSION = '1.5.28'
// The documented default of the setting toolPermission (docs/cli/reference, read 2026-12-17).
const TOOL_PERMISSION = 'request-review'

// The CLI has no print timeout by default, and the page on unattended runs says to pass
// one. The default ends the turn one minute before the unit time limit, in the minute
// form the documents show. A limit under two minutes gets none.
export function defaultPrintTimeout(timeoutMs) {
  if (!Number.isFinite(timeoutMs)) return null
  const minutes = Math.floor(timeoutMs / 60_000) - 1
  return minutes >= 1 ? `${minutes}m` : null
}

// Verified live (read-only checks: --version, login --status, usage --json, --settings with /config and /permissions, plugin list --json, --print -) against agy 1.6.0 on 2026-12-18.
export const NEWEST_CHECKED_VERSION = '1.6.0'

const ENV_REMOVE = [
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_APPLICATION_CREDENTIALS',
  'AGY_LLM_GATEWAY_MODELS', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT',
]
// Variables that are known to bill an API key instead of the plan.
const API_KEY_ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY']
// Variables that move the run to another billing route (ADC, gateway, Vertex).
const OTHER_ROUTE_ENV = ['AGY_ADC_AUTH', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_APPLICATION_CREDENTIALS', 'AGY_LLM_GATEWAY_MODELS', 'GOOGLE_GENAI_USE_VERTEXAI']

const TEST_COMMAND_RULE = 'command(node --test)'
// Setting names for AI-credit overage seen in the changelog. Effect under --settings unverified.
// The documented name of the AI credit setting (docs/cli/reference, read 2026-12-17).
const CREDIT_SETTING = 'useG1Credits'
const CREDIT_KEYS = new Set(['useg1credits', 'useaicredits', 'enableaicreditoverages', 'aicreditoverages', 'aicreditoverage'])

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,95}$/
const LIMIT_TEXT = /usage limit reached|quota reached|quota exhausted|weekly quota|balance is too low/i

// ---------------------------------------------------------------------------------------
// Versions

export function parseVersion(text) {
  const m = String(text ?? '').match(/(\d+)\.(\d+)\.(\d+)/)
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null
}

export function compareVersions(a, b) {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
  return 0
}

// ---------------------------------------------------------------------------------------
// JSON helpers

/** Parse one JSON value from a command's output: the whole text, or the last JSON line. */
export function parseOutputJson(text) {
  const t = String(text ?? '').trim()
  if (!t) return null
  try {
    return JSON.parse(t)
  } catch {
    /* not one JSON document */
  }
  const lines = parseJsonLines(t)
  if (lines.length) return lines[lines.length - 1]
  const a = t.indexOf('{')
  const b = t.lastIndexOf('}')
  if (a >= 0 && b > a) {
    try {
      return JSON.parse(t.slice(a, b + 1))
    } catch {
      /* give up */
    }
  }
  return null
}

const normKey = k => String(k).toLowerCase().replace(/[^a-z0-9]/g, '')

function walk(value, visit, key = null, parent = null, depth = 0) {
  if (depth > 12 || value == null) return
  visit(value, key, parent)
  if (Array.isArray(value)) value.forEach(v => walk(v, visit, key, parent, depth + 1))
  else if (typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, visit, k, value, depth + 1)
}

// ---------------------------------------------------------------------------------------
// Meter

/** Neutral id, kind, scope and primary flag for one vendor bucket. */
export function mapBucket(id, windowField = null) {
  const raw = String(id ?? '').trim()
  const lower = raw.toLowerCase()
  let kind = null
  let group = null
  const m = lower.match(/^(.+?)[-_](5h|weekly)$/)
  if (m) {
    group = m[1]
    kind = m[2] === '5h' ? 'session' : 'weekly'
  } else if (windowField != null) {
    const w = normKey(windowField)
    if (w === '5h' || w === 'fivehour' || w === '5hour' || w === '5hours') kind = 'session'
    else if (w === 'weekly' || w === 'week' || w === '7d') kind = 'weekly'
    group = lower
  }
  if (!kind || !group) return { id: `other:${slug(raw || 'bucket')}`, kind: 'other', scope: slug(raw || 'bucket') }
  if (group === 'gemini') return kind === 'weekly' ? { id: 'weekly', kind: 'weekly', primary: true } : { id: 'session', kind: 'session' }
  const s = slug(group)
  return { id: `${kind}:${s}`, kind, scope: s }
}

function resetIso(b) {
  const iso = toIso(b.reset_time ?? b.resetTime ?? null)
  // A reset time at the Unix epoch is reported for full buckets. It means "no reset known".
  if (!iso || Date.parse(iso) < 86_400_000) return null
  return iso
}

/**
 * Buckets in one `agy usage --json` answer, wherever they sit.
 * @returns {{ buckets: {vendorId: string, window: string|null, fraction: number|null, amount: number|null, resetsAt: string|null, disabled: boolean}[], credits: number|null, status: string|null }}
 */
export function bucketsFromUsage(json) {
  const buckets = []
  let credits = null
  walk(json, (v, key) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const hasFraction = typeof v.remaining_fraction === 'number' || typeof v.remainingFraction === 'number'
      const amountRaw = v.remaining_amount ?? v.remainingAmount
      const hasAmount = amountRaw != null && Number.isFinite(Number(amountRaw))
      if (hasFraction || hasAmount) {
        let vendorId = typeof v.id === 'string' ? v.id : typeof v.bucket_id === 'string' ? v.bucket_id : key != null && !/^\d+$/.test(String(key)) ? String(key) : 'bucket'
        // A name that looks like private data never reaches an id, not even slugged. Its
        // position in the answer replaces it, which is stable inside one run, as for the
        // opaque scope ids of other adapters. A window suffix is kept for the window kind.
        if (looksPrivate(vendorId)) {
          const suffix = vendorId.toLowerCase().match(/[-_](5h|weekly)$/)
          vendorId = `bucket-${buckets.length}${suffix ? `-${suffix[1]}` : ''}`
        }
        buckets.push({
          vendorId,
          window: typeof v.window === 'string' ? v.window : null,
          fraction: hasFraction ? (v.remaining_fraction ?? v.remainingFraction) : null,
          amount: hasAmount ? Number(amountRaw) : null,
          resetsAt: resetIso(v),
          disabled: v.disabled === true,
        })
      }
    }
    if (credits == null && key != null && typeof v === 'number' && Number.isFinite(v) && /credit/i.test(String(key))) credits = v
  })
  const status = json && typeof json === 'object' && typeof json.status === 'string' ? json.status : null
  return { buckets, credits, status }
}

/**
 * Windows for one read. Count-only buckets are listed apart: they have no known limit.
 * @param {object[]} buckets
 * @param {Function} [stepFor]  the step rule of the run (stepTracker in common.mjs).
 *   Without it the step comes from this one read.
 */
export function windowsFromBuckets(buckets, stepFor = stepTracker()) {
  const rows = []
  const countOnly = []
  const used = new Set()
  for (const b of buckets) {
    if (b.fraction == null) {
      countOnly.push(b.vendorId)
      continue
    }
    const m = mapBucket(b.vendorId, b.window)
    let id = m.id
    for (let i = 2; used.has(id); i++) id = `${m.id}-${i}`
    used.add(id)
    // The value as the harness gave it. It is not rounded to whole percent.
    rows.push({ ...m, id, used_pp: meterValue((1 - b.fraction) * 100), resets_at: b.resetsAt })
  }
  // The step belongs to the source. Every value of this read is shown to the rule first,
  // so all its windows carry the same step.
  let step = null
  for (const r of rows) step = stepFor(SOURCE, r.used_pp)
  return { windows: rows.map(r => makeWindow({ ...r, step_pp: step })), countOnly }
}

// A reset time that drifts by a few seconds between reads is the same window.
function sameReset(a, b) {
  if (a == null || b == null) return (a ?? null) === (b ?? null)
  const d = Math.abs(Date.parse(a) - Date.parse(b))
  return Number.isFinite(d) ? d <= 120_000 : a === b
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b)
  const n = s.length
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2
}

/**
 * Combine several quick reads into one reading: median used_pp, spread = max - min.
 * The step is the finest one of the reads, which is the step of the source at the last
 * read, because the step of a source never gets coarser during a run.
 * @param {object[][]} reads  windows of each successful read, in order
 * @returns {{ windows: object[], notes: string[] }}
 */
export function combineReads(reads) {
  const step = Math.min(...reads.flat().map(w => w.step_pp))
  const order = []
  const byId = new Map()
  for (const ws of reads) {
    for (const w of ws) {
      if (!byId.has(w.id)) {
        byId.set(w.id, [])
        order.push(w.id)
      }
      byId.get(w.id).push(w)
    }
  }
  const windows = []
  const notes = []
  const rolled = []
  const partial = []
  for (const id of order) {
    const list = byId.get(id)
    const values = list.map(w => w.used_pp)
    const last = list[list.length - 1]
    const resets = [...new Set(list.map(w => w.resets_at).filter(Boolean))]
    const resetMs = resets.map(r => Date.parse(r))
    if (resetMs.length > 1 && Math.max(...resetMs) - Math.min(...resetMs) > 60_000) rolled.push(id)
    if (list.length < reads.length) partial.push(id)
    const w = makeWindow({
      id,
      kind: last.kind,
      used_pp: meterValue(median(values)),
      step_pp: step,
      resets_at: last.resets_at ?? resets[resets.length - 1] ?? null,
      scope: last.scope ?? null,
      primary: last.primary ?? null,
      unit: last.unit ?? null,
    })
    w.spread_pp = meterValue(Math.max(...values) - Math.min(...values))
    windows.push(w)
  }
  if (rolled.length) notes.push(`reset time changed between reads: ${rolled.join(', ')}`)
  if (partial.length) notes.push(`missing in some reads: ${partial.join(', ')}`)
  return { windows, notes }
}

// ---------------------------------------------------------------------------------------
// Settings snapshots (/config, /permissions)

/** What the /config answer says about AI credits and the model provider. Nothing else is kept. */
export function inspectConfig(json) {
  let credits = null // true = on, false = off, null = not found
  let provider = null // null = not set, otherwise the value
  let providerSeen = false
  const truthy = v => v === true || (typeof v === 'string' && /^(true|on|enabled|always|yes)$/i.test(v.trim()))
  const falsy = v => v === false || (typeof v === 'string' && /^(false|off|disabled|never|no)$/i.test(v.trim()))
  walk(json, (v, key) => {
    if (key != null && CREDIT_KEYS.has(normKey(key)) && (truthy(v) || falsy(v))) credits = credits === true ? true : truthy(v)
    if (key != null && normKey(key) === 'modelprovider' && (typeof v === 'string' || v == null)) {
      providerSeen = true
      if (typeof v === 'string' && v.trim()) provider = v.trim()
    }
    // A row shape such as { name: "Use AI Credits", value: true }.
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const label = v.name ?? v.label ?? v.key ?? v.setting
      if (typeof label === 'string' && CREDIT_KEYS.has(normKey(label))) {
        const val = v.value ?? v.enabled ?? v.state
        if (truthy(val) || falsy(val)) credits = credits === true ? true : truthy(val)
      }
      if (typeof label === 'string' && normKey(label) === 'modelprovider') {
        providerSeen = true
        if (typeof v.value === 'string' && v.value.trim()) provider = v.value.trim()
      }
    }
  })
  return { credits, provider, providerSeen }
}

/** Number of allow rules in the /permissions answer, or null when none can be found. */
export function countAllowRules(json) {
  let n = null
  walk(json, (v, key) => {
    if (key != null && normKey(key) === 'allow' && Array.isArray(v)) n = (n ?? 0) + v.filter(x => typeof x === 'string').length
  })
  return n
}

/** Number of enabled plugins in `agy plugin list --json`, or null when unreadable. No names are kept. */
export function countEnabledPlugins(json) {
  if (!Array.isArray(json)) return null
  return json.filter(p => p && typeof p === 'object' && p.enabled !== false).length
}

// ---------------------------------------------------------------------------------------
// Headless result

// How the counts of a result can relate. `total` says whether total_tokens holds the cache
// reads when they are outside input. The first is the reading the documents show.
const DOCUMENTED = { thinking: 'inside', cache: 'outside', total: 'without_cache' }
const READINGS = [
  DOCUMENTED,
  { thinking: 'outside', cache: 'outside', total: 'without_cache' },
  { thinking: 'inside', cache: 'inside', total: 'with_cache' },
  { thinking: 'outside', cache: 'inside', total: 'with_cache' },
  { thinking: 'inside', cache: 'outside', total: 'with_cache' },
  { thinking: 'outside', cache: 'outside', total: 'with_cache' },
]

/** True when an MCP config names no server: `{}`, or only empty `mcpServers` / `servers`. */
export function noMcpServers(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false
  return Object.entries(json).every(([k, v]) => (k === 'mcpServers' || k === 'servers') && v && typeof v === 'object' && Object.keys(v).length === 0)
}

/**
 * Normalized usage from the result's `usage` object, with an arithmetic check.
 * @returns {{ usage: object, check: 'fits'|'ambiguous'|'mismatch'|'unchecked', reading: {thinking: string, cache: string} }}
 */
export function normalizeUsage(u) {
  const int = v => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null)
  const I = int(u?.input_tokens) ?? 0
  const O = int(u?.output_tokens) ?? 0
  const T = int(u?.thinking_tokens)
  const C = int(u?.cache_read_tokens) ?? 0
  const W = int(u?.cache_write_tokens ?? u?.cache_creation_tokens) ?? 0
  const total = int(u?.total_tokens)
  const t = T ?? 0
  // Readings the numbers allow at all: a part can only be inside a count that holds it.
  const allowed = READINGS.filter(r => (r.thinking === 'outside' || t <= O) && (r.cache === 'outside' || C + W <= I))
  const build = r => {
    const n = emptyUsage()
    n.input = r.cache === 'inside' ? I - C - W : I
    n.cache_read = C
    n.cache_write_5m = W
    n.output = r.thinking === 'inside' ? O : O + t
    n.reasoning = T == null ? null : t
    return n
  }
  const sum = r => I + (r.cache === 'outside' && r.total === 'with_cache' ? C + W : 0) + O + (r.thinking === 'inside' ? 0 : t)
  if (total == null) return { usage: build(allowed[0]), check: 'unchecked', reading: allowed[0] }
  // The documents settle the reading wherever it fits, even when another reading fits too.
  if (allowed[0] === DOCUMENTED && sum(DOCUMENTED) === total) return { usage: build(DOCUMENTED), check: 'fits', reading: DOCUMENTED }
  const fits = allowed.filter(r => sum(r) === total)
  if (!fits.length) return { usage: build(allowed[0]), check: 'mismatch', reading: allowed[0] }
  const shapes = new Set(fits.map(r => JSON.stringify(build(r))))
  if (shapes.size === 1) return { usage: build(fits[0]), check: 'fits', reading: fits[0] }
  // Several readings fit with different numbers: take the first in the fixed order.
  return { usage: build(fits[0]), check: 'ambiguous', reading: fits[0] }
}

/** The structured `AGY_ERROR: {...}` line on stderr, reduced to safe fields. */
export function agyErrorFrom(stderr) {
  for (const line of String(stderr ?? '').split(/\r?\n/).reverse()) {
    const i = line.indexOf('AGY_ERROR')
    if (i < 0) continue
    const rest = line.slice(i + 'AGY_ERROR'.length).replace(/^[:\s]+/, '')
    try {
      const j = JSON.parse(rest)
      const parts = [j.status, j.code, j.message].filter(x => x != null && x !== '').map(String)
      return clip(scrub(parts.join(' ') || 'agent error'), 200)
    } catch {
      return clip(scrub(rest || 'agent error'), 200)
    }
  }
  return null
}

// ---------------------------------------------------------------------------------------

export function createAdapter(account, ctx = {}) {
  const { cmd, pre } = commandParts(account.command, 'agy')
  const scrubEnv = account.scrub_env !== false
  const keep = new Set((account.keep_env ?? []).map(k => String(k).toUpperCase()))
  const base = ctx.env ?? process.env
  const built = scrubEnv ? buildEnv(base, { remove: ENV_REMOVE.filter(k => !keep.has(k)) }) : buildEnv(base, {})
  const env = built.env
  const has = name => Object.keys(env).some(k => k.toUpperCase() === name && env[k] !== '')
  const homeDir = ctx.homeDir ?? os.homedir()
  const sleep = ctx.sleep ?? realSleep
  const meterCfg = account.meter ?? {}
  const reads = Number.isInteger(meterCfg.reads) && meterCfg.reads >= 1 ? Math.min(meterCfg.reads, 15) : 1
  const readsOnChange = Number.isInteger(meterCfg.reads_on_change) && meterCfg.reads_on_change >= 1 ? Math.min(meterCfg.reads_on_change, 15) : 3
  // The last reading returned, per window id, to notice a display that changed. Null
  // until the first reading of the run.
  let lastReading = null
  const gapMs = Number.isFinite(meterCfg.read_gap_seconds) && meterCfg.read_gap_seconds >= 0 ? meterCfg.read_gap_seconds * 1000 : 2000
  // One step rule for the whole run. See "Meter step" in the header.
  const stepFor = stepTracker({ configured: meterCfg.step_pp ?? null })
  const readTimeoutMs = (Number.isFinite(meterCfg.read_timeout_seconds) ? meterCfg.read_timeout_seconds : 60) * 1000
  const printTimeout = typeof account.print_timeout === 'string' && /^[0-9][0-9a-z.]{0,15}$/i.test(account.print_timeout) ? account.print_timeout : null
  const settingsDir = ctx.scratchDir ?? path.join(os.tmpdir(), 'llm-sub-bench', 'agy')
  const defaultConversationsDirs = [
    path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations'),
    path.join(homeDir, '.gemini', 'antigravity', 'conversations'),
  ]
  const conversationsDirs = account.conversations_dir
    ? (Array.isArray(account.conversations_dir) ? account.conversations_dir : [account.conversations_dir])
    : defaultConversationsDirs

  const flags = []
  const addFlag = f => {
    if (!flags.includes(f)) flags.push(f)
  }
  let probed = null // { billing, creditsOff, credits }
  let firstCredits = null
  const ownConversations = new Set()
  const settingsFiles = {}
  const is3pModel = m => typeof m === 'string' && !/^gemini/i.test(m)
  let lastCellIs3p = null

  const run = (args, opts) => runCommand(cmd, [...pre, ...args], { env, ...opts })

  async function settingsFile(profile) {
    if (settingsFiles[profile]) return settingsFiles[profile]
    const content = {
      permissions: profile === 'edit' ? { allow: [TEST_COMMAND_RULE], deny: [] } : { allow: [], deny: [] },
      [CREDIT_SETTING]: false,
      // The documented default preset. A preset in the user's own settings would change
      // the rights of a task: "always-proceed" runs commands with no approval, and
      // "strict" asks before every file read.
      toolPermission: TOOL_PERMISSION,
    }
    // Read tasks run in the default mode, which the documents name as agentMode "".
    if (profile !== 'edit') content.agentMode = ''
    await mkdir(settingsDir, { recursive: true })
    const file = path.join(settingsDir, `agy-settings-${profile}.json`)
    await writeFile(file, `${JSON.stringify(content, null, 2)}\n`)
    settingsFiles[profile] = file
    return file
  }

  async function userRuleFiles() {
    const candidates = [
      ['.gemini', 'GEMINI.md'], ['.gemini', 'AGENTS.md'], ['.gemini', 'config', 'GEMINI.md'], ['.gemini', 'config', 'AGENTS.md'],
    ]
    let n = 0
    for (const parts of candidates) {
      try {
        if ((await stat(path.join(homeDir, ...parts))).isFile()) n++
      } catch {
        /* absent */
      }
    }
    // An MCP config counts unless it names no server at all ({} or {"mcpServers": {}}).
    // Only that answer is kept. A file that does not parse counts.
    try {
      const file = path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json')
      if ((await stat(file)).isFile()) {
        let empty = false
        try {
          empty = noMcpServers(JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')))
        } catch {
          /* unreadable: counts */
        }
        if (!empty) n++
      }
    } catch {
      /* absent */
    }
    // A folder counts when it holds anything but hidden files (.keep, .DS_Store). A hidden
    // folder counts: nothing documents that the harness skips one.
    for (const parts of [['.gemini', 'config', 'rules'], ['.agents', 'skills'], ['.gemini', 'config', 'plugins'], ['.gemini', 'antigravity-cli', 'mcp']]) {
      try {
        if ((await readdir(path.join(homeDir, ...parts), { withFileTypes: true })).some(d => !d.name.startsWith('.') || !d.isFile())) n++
      } catch {
        /* absent */
      }
    }
    return n
  }

  /** One `agy usage --json` read. */
  async function readOnce() {
    const r = await run(['usage', '--json'], { cwd: ctx.scratchDir, timeoutMs: readTimeoutMs })
    if (r.spawnError) return { ok: false, error: describeFailure(r) }
    if (r.code === 2) return { ok: false, apiKey: true, error: 'the usage command exited with code 2 (an API key login has no plan quota)' }
    // The command is reported to linger after printing its JSON. Output that parses is used
    // even when the process had to be stopped.
    const json = parseOutputJson(r.stdout)
    if (!json) return { ok: false, error: r.timedOut ? 'timed out' : describeFailure(r, 'no JSON from the usage command') }
    const { buckets, credits, status } = bucketsFromUsage(json)
    if (status && status.toUpperCase() !== 'SUCCESS') return { ok: false, error: clip(`the usage command reported status ${scrub(status)}`) }
    if (!r.timedOut && r.code !== 0) return { ok: false, error: describeFailure(r) }
    const { windows, countOnly } = windowsFromBuckets(buckets, stepFor)
    if (!windows.length && !countOnly.length) return { ok: false, error: 'the usage command returned no quota buckets' }
    return { ok: true, windows, countOnly, credits }
  }

  async function probe() {
    const problems = []
    const info = { env_scrubbed: scrubEnv, env_removed: built.removed.length }
    const v = await run(['--version'], { timeoutMs: 30_000 })
    if (v.spawnError || v.code !== 0) {
      return { ok: false, version: null, billing: 'unknown', problems: [`cannot run the agy command (${describeFailure(v)})`], info }
    }
    const version = parseVersion(v.stdout)
    if (!version) problems.push('could not read a version number from `agy --version`')
    else if (compareVersions(version, MIN_VERSION) < 0) problems.push(`agy ${version} is older than ${MIN_VERSION}, the oldest version this adapter accepts (update with \`agy update\`)`)
    else if (compareVersions(version, NEWEST_CHECKED_VERSION) > 0) info.note = `agy ${version} is newer than the newest version checked (${NEWEST_CHECKED_VERSION})`
    if (account.config_dir) problems.push('config_dir is not supported: the CLI keeps its login in the OS keyring with no documented way to move it; use one OS user per Google account')
    if (problems.length) return { ok: false, version, billing: 'unknown', problems, info }

    let billing = 'unknown'
    let apiKey = API_KEY_ENV.some(has)
    const otherRoute = OTHER_ROUTE_ENV.some(has)
    if (apiKey) problems.push('an API key variable reaches the CLI (scrub_env is off or keep_env keeps it)')
    if (otherRoute) problems.push('an ADC, gateway or Vertex variable reaches the CLI')

    const l = await run(['login', '--status'], { timeoutMs: 30_000 })
    if (l.code === 0) info.login = 'signed_in'
    else if (l.code === 1) {
      info.login = 'signed_out'
      problems.push('not signed in: run `agy login` once as this OS user')
    } else {
      info.login = 'unknown'
      problems.push(`\`agy login --status\` failed (${describeFailure(l)})`)
    }

    const u = await readOnce()
    if (u.apiKey) apiKey = true
    if (!u.ok) problems.push(`cannot read the plan meter: ${u.error}`)
    else {
      info.meter_windows = u.windows.map(w => w.id)
      if (u.countOnly.length) info.count_only_buckets = u.countOnly.map(x => slug(x))
    }

    // Settings snapshot with the benchmark's --settings file applied (no agent turn, no
    // quota). That checks the effective config and surviving permission rules of the session.
    const readSettings = await settingsFile('read')
    const c = await run(['--settings', readSettings, '-p', '/config', '--output-format', 'json'], { cwd: ctx.scratchDir, timeoutMs: 60_000 })
    const cj = c.code === 0 ? parseOutputJson(c.stdout) : null
    const cfg = cj ? inspectConfig(cj) : { credits: null, provider: null, providerSeen: false }
    info.ai_credits_setting = cfg.credits === true ? 'on' : cfg.credits === false ? 'off' : 'unknown'
    info.model_provider = cfg.provider == null ? (cj ? 'default' : 'unknown') : cfg.provider.toLowerCase() === 'gemini' ? 'api_key' : 'other'
    if (cfg.credits === true && account.allow_overage_enabled !== true) {
      problems.push('AI credit overage is on: turn off "Use AI Credits" in agy /config, or set "allow_overage_enabled": true on the account')
    }
    if (cfg.credits == null) addFlag('ai_credit_setting_unverified')
    if (info.model_provider === 'api_key') {
      apiKey = true
      problems.push('settings select modelProvider "gemini" (the API key route)')
    } else if (info.model_provider === 'other') problems.push('settings select a model provider other than the Google sign-in')

    const p = await run(['--settings', readSettings, '-p', '/permissions', '--output-format', 'json'], { cwd: ctx.scratchDir, timeoutMs: 60_000 })
    const allowRules = p.code === 0 ? countAllowRules(parseOutputJson(p.stdout)) : null
    info.user_allow_rules = allowRules
    if (allowRules) addFlag('user_permission_rules_present')

    const pl = await run(['plugin', 'list', '--json'], { cwd: ctx.scratchDir, timeoutMs: 15_000 })
    const enabledPlugins = pl.code === 0 ? countEnabledPlugins(parseOutputJson(pl.stdout)) : null
    info.enabled_plugins = enabledPlugins

    info.user_rule_files = await userRuleFiles()
    if (info.user_rule_files || enabledPlugins) addFlag('user_rules_present')

    const creditsSafe = cfg.credits === false || (cfg.credits === true && account.allow_overage_enabled === true)
    if (apiKey) billing = 'api_key'
    else if (!otherRoute && info.login === 'signed_in' && u.ok && info.model_provider === 'default' && creditsSafe) billing = 'subscription'
    if (!scrubEnv) problems.push('scrub_env is false: API key and route variables are passed through (results are flagged)')
    // `credits` is the effective AI credit setting /config showed with --settings: true, false, or null.
    probed = { billing, creditsOff: cfg.credits === false, credits: cfg.credits }
    const blocking = problems.filter(x => !x.startsWith('scrub_env'))
    return { ok: blocking.length === 0, version, billing, problems, info }
  }

  async function readMeter() {
    const good = []
    const errors = []
    const countOnly = new Set()
    let credits = null
    let apiKey = false
    // A read that differs from the reading before it is either a real step or a bounce.
    // More reads tell the two apart. The first reading of a run has nothing to compare
    // with, and the idle check rests on it, so it gets the same number of reads.
    const changed = ws => {
      if (!lastReading) return true
      if (ws.length !== lastReading.size) return true
      return ws.some(w => {
        const prev = lastReading.get(w.id)
        return !prev || Math.abs(w.used_pp - prev.used_pp) > 1e-9 || !sameReset(prev.resets_at, w.resets_at)
      })
    }
    let wanted = reads
    let attempts = 0
    for (let i = 0; i < wanted; i++) {
      if (i > 0 && gapMs > 0) await sleep(gapMs)
      attempts++
      const r = await readOnce()
      if (r.ok) {
        good.push(r.windows)
        r.countOnly.forEach(x => countOnly.add(slug(x)))
        if (r.credits != null) credits = r.credits
        if (r.windows.length && changed(r.windows)) wanted = Math.max(wanted, readsOnChange)
      } else {
        errors.push(r.error)
        if (r.apiKey) apiKey = true
        // An API key login will not change between reads.
        if (r.apiKey) break
      }
    }
    // Can paid AI credits start to pay for usage? From the setting the login check read.
    const overageEnabled = probed ? probed.credits : null
    const goodReads = good.filter(ws => ws.length)
    if (!goodReads.length) {
      const out = { ok: false, windows: [], source: SOURCE, free: true, overage_enabled: overageEnabled, error: errors[0] ?? (countOnly.size ? 'only count buckets with no known limit' : 'no reading') }
      if (apiKey) out.billing = 'api_key'
      return out
    }
    const { windows, notes } = combineReads(goodReads)
    if (goodReads.length > 1) notes.unshift(`median of ${goodReads.length} reads`)
    if (errors.length) notes.push(`${errors.length} of ${attempts} reads failed`)
    lastReading = new Map(windows.map(w => [w.id, { used_pp: w.used_pp, resets_at: w.resets_at ?? null }]))
    if (countOnly.size) notes.push(`count buckets not converted: ${[...countOnly].join(', ')}`)
    let overage = probed?.creditsOff ? false : null
    if (credits != null) {
      if (firstCredits == null) firstCredits = credits
      else if (credits < firstCredits) {
        overage = true
        notes.push('the AI credit figure fell during the run')
      }
    }
    const cells = Array.isArray(account.cells) ? account.cells : []
    const checkGemini = lastCellIs3p === null ? (!cells.length || cells.some(c => !is3pModel(c?.model))) : !lastCellIs3p
    const check3p = lastCellIs3p === null ? cells.some(c => is3pModel(c?.model)) : lastCellIs3p
    const limited = windows.some(w => {
      if (w.kind === 'other' || w.used_pp < 100) return false
      if (!w.scope) return checkGemini
      if (w.scope === '3p') return check3p
      return false
    })
    return { ok: true, windows, source: SOURCE, free: true, overage, overage_enabled: overageEnabled, limited, note: notes.length ? clip(notes.join('; '), 280) : undefined }
  }

  async function runUnit({ prompt, profile, cell, cwd, timeoutMs }) {
    const started = Date.now()
    const editing = profile === 'edit'
    const fail = error => ({ ok: false, usage_by_model: {}, turns: null, reported_cost_usd: null, billing: probed?.billing ?? 'unknown', overage: null, effort_effective: null, cache_ttl: null, error, duration_ms: Date.now() - started })
    if (typeof cell?.model !== 'string' || !SAFE_NAME.test(cell.model)) return fail('the model name has characters this adapter does not pass to the CLI')
    if (cell.effort != null && (typeof cell.effort !== 'string' || !SAFE_NAME.test(cell.effort))) return fail('the effort name has characters this adapter does not pass to the CLI')
    const settings = await settingsFile(editing ? 'edit' : 'read')
    lastCellIs3p = is3pModel(cell.model)
    const args = ['--output-format', 'json', '--model', cell.model]
    if (cell.effort) args.push('--effort', cell.effort)
    if (editing) args.push('--mode', 'accept-edits')
    args.push('--settings', settings, '--disable-slash-commands', '--sandbox')
    const timeout = printTimeout ?? defaultPrintTimeout(timeoutMs)
    if (timeout) args.push('--print-timeout', timeout)
    args.push('--print', '-')
    const r = await run(args, { cwd, input: prompt, timeoutMs })
    const env0 = parseOutputJson(r.stdout)
    const envelope = env0 && typeof env0 === 'object' && !Array.isArray(env0) ? env0 : null
    if (envelope && typeof envelope.conversation_id === 'string') ownConversations.add(envelope.conversation_id)

    const byModel = {}
    let check = null
    let tokens = 0
    if (envelope?.usage && typeof envelope.usage === 'object') {
      const n = normalizeUsage(envelope.usage)
      check = n.check
      // All tokens go to the model the result names, when it names one with a plain id.
      const named = typeof envelope.model === 'string' && envelope.model.trim() ? envelope.model.trim() : null
      if (named && !SAFE_NAME.test(named)) addFlag('reported_model_unreadable')
      const model = named && SAFE_NAME.test(named) ? named : cell.model
      byModel[model] = n.usage
      tokens = n.usage.input + n.usage.cache_read + n.usage.output
      if (check === 'mismatch') addFlag('token_arithmetic_mismatch')
      else if (check === 'ambiguous') addFlag('token_arithmetic_ambiguous')
      else if (check === 'unchecked') addFlag('token_arithmetic_unchecked')
    }

    const agyError = agyErrorFrom(r.stderr)
    const status = typeof envelope?.status === 'string' ? envelope.status : null
    const finished = typeof envelope?.finished_reason === 'string' ? envelope.finished_reason : null
    const envError = typeof envelope?.error === 'string' ? envelope.error : envelope?.error ? JSON.stringify(envelope.error) : ''
    let error = null
    if (r.spawnError || r.timedOut) error = describeFailure(r)
    else if (r.code !== 0) error = agyError ? clip(`exit ${r.code}: ${agyError}`) : describeFailure(r)
    else if (!envelope) error = 'no JSON result in the output'
    else if (status && status.toUpperCase() !== 'SUCCESS') error = clip(`harness reported status ${scrub(status)}${envError ? `: ${scrub(envError)}` : ''}`)
    else if (finished) error = clip(`turn ended early: ${scrub(finished)}`)
    else if (!envelope.usage || typeof envelope.usage !== 'object') error = 'the harness reported no token usage (the result has no usage object)'
    else if (tokens === 0) error = 'the harness reported no token usage (the result reports zero tokens)'
    else {
      // The same rule as in every adapter: the unit fails when it ran on another model.
      const other = substitutedModel(cell.model, byModel)
      if (other) error = clip(`the unit ran on ${scrub(other)}, not on ${cell.model}`)
    }
    const limited = LIMIT_TEXT.test(`${r.stderr ?? ''} ${envError}`)

    let billing = probed?.billing ?? 'unknown'
    if (!scrubEnv && API_KEY_ENV.some(has)) billing = 'api_key'
    return {
      ok: !error,
      usage_by_model: byModel,
      turns: Number.isInteger(envelope?.num_turns) ? envelope.num_turns : null,
      reported_cost_usd: null,
      billing,
      overage: probed?.creditsOff ? false : null,
      limited,
      effort_effective: null,
      cache_ttl: null,
      error,
      duration_ms: r.durationMs,
      // Not part of the unit event yet (see the adapter notes): which token reading was used.
      token_check: check,
    }
  }

  // Has anything on this machine written a CLI conversation lately? Only modification times
  // are read, and the conversations this adapter started are skipped.
  async function localActivity(withinMinutes) {
    const cutoff = Date.now() - withinMinutes * 60_000
    let newest = 0
    let scanned = 0
    const own = p => [...ownConversations].some(id => id && p.includes(id))
    const walkDir = async (dir, depth) => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        if (scanned > 20_000) return
        const full = path.join(dir, ent.name)
        if (own(full)) continue
        if (ent.isDirectory()) {
          if (depth < 3) await walkDir(full, depth + 1)
        } else {
          scanned++
          try {
            const st = await stat(full)
            if (st.mtimeMs > newest) newest = st.mtimeMs
          } catch {
            /* file went away */
          }
        }
      }
    }
    const seenDirs = new Set()
    for (const dir of conversationsDirs) {
      const resolved = path.resolve(dir)
      if (seenDirs.has(resolved)) continue
      seenDirs.add(resolved)
      await walkDir(resolved, 0)
    }
    return { active: newest > cutoff, minutes_since_last: newest ? Math.round((Date.now() - newest) / 60_000) : null }
  }

  return { id: ID, vendor: VENDOR, surface: 'cli', probe, readMeter, runUnit, localActivity, envScrubbed: scrubEnv, flags }
}
