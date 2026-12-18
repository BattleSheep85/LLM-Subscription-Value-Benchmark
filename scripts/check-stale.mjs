#!/usr/bin/env node
// Watchdog check: has every measured series produced a recent result?
//
// usage: node scripts/check-stale.mjs [--results data/results] [--max-age-days 9]
//          [--skip-days 14] [--now <ISO time>] [--kinds scheduled]
//          [--submitter <login>[,<login>]] [--ignore <series key or account id>[,...]]
//          [--markdown <file>]
//
// A series is one submitter, one account, one adapter and one surface, the same grouping
// the site uses (shared/analyze.mjs). Only runs of the watched kinds count (default:
// "scheduled", because manual and desktop runs have no fixed rhythm).
//
// A series is reported when:
//   too_old       its newest run finished more than --max-age-days ago, or
//   no_usable     its newest runs are all skipped or failed (status other than "ok" or
//                 "partial") and no usable run has finished for more than --skip-days.
//
// Prints a JSON report on stdout. Exit code 0 when every series is fresh, 3 when at least
// one series is reported, 2 on a usage error. With --markdown, also writes an issue body
// that says which account has gone quiet and what to check.
//
// Zero dependencies. The rules are the same for every vendor: nothing here looks at the
// vendor, adapter or plan beyond printing them.

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile, readdir, writeFile } from 'node:fs/promises'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DAY_MS = 86_400_000
const USABLE = new Set(['ok', 'partial'])

export const DEFAULTS = { maxAgeDays: 9, skipDays: 14, kinds: ['scheduled'] }

async function listJson(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOENT') return []
    throw e
  }
  const out = []
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...(await listJson(full)))
    else if (e.name.endsWith('.json')) out.push(full)
  }
  return out.sort()
}

/**
 * Read every result file under a folder. Files that are not JSON or lack the fields the
 * check needs are listed in `unreadable`; the schema check in CI reports the details.
 */
export async function loadResults(resultsDir) {
  const results = []
  const unreadable = []
  for (const file of await listJson(resultsDir)) {
    const rel = path.relative(resultsDir, file).split(path.sep).join('/')
    try {
      const r = JSON.parse(await readFile(file, 'utf8'))
      const at = Date.parse(r.finished_at ?? r.started_at)
      if (!r.submitter || !r.account?.id || !r.harness?.adapter || !r.status || Number.isNaN(at)) throw new Error('missing fields')
      results.push(r)
    } catch {
      unreadable.push(rel)
    }
  }
  return { results, unreadable }
}

function seriesKey(r) {
  return [r.submitter, r.account.id, r.harness.adapter, r.harness.surface ?? 'cli'].join('/')
}

function time(r) {
  return Date.parse(r.finished_at ?? r.started_at)
}

const days = ms => Math.round((ms / DAY_MS) * 10) / 10

function listOpt(v) {
  if (v == null) return []
  const parts = Array.isArray(v) ? v : [v]
  return parts.flatMap(p => String(p).split(',')).map(s => s.trim()).filter(Boolean)
}

/**
 * Group results into series and decide which ones have gone quiet.
 * @param {object[]} results  parsed result files
 * @param {{now?: Date|number, maxAgeDays?: number, skipDays?: number, kinds?: string[],
 *          submitters?: string[], ignore?: string[]}} [opts]
 */
export function checkStale(results, opts = {}) {
  const now = opts.now == null ? Date.now() : new Date(opts.now).getTime()
  const maxAgeDays = opts.maxAgeDays ?? DEFAULTS.maxAgeDays
  const skipDays = opts.skipDays ?? DEFAULTS.skipDays
  const kinds = new Set(opts.kinds?.length ? opts.kinds : DEFAULTS.kinds)
  const submitters = new Set((opts.submitters ?? []).map(s => s.toLowerCase()))
  const ignore = new Set(opts.ignore ?? [])

  const groups = new Map()
  for (const r of results) {
    if (!kinds.has(r.kind)) continue
    if (submitters.size && !submitters.has(String(r.submitter).toLowerCase())) continue
    const key = seriesKey(r)
    if (ignore.has(key) || ignore.has(r.account.id)) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(r)
  }

  const series = []
  for (const [key, runs] of groups) {
    runs.sort((a, b) => time(a) - time(b) || String(a.run_id).localeCompare(String(b.run_id)))
    const latest = runs[runs.length - 1]
    const lastUsable = [...runs].reverse().find(r => USABLE.has(r.status)) ?? null
    let streak = 0
    for (let i = runs.length - 1; i >= 0 && !USABLE.has(runs[i].status); i--) streak++
    const streakRuns = runs.slice(runs.length - streak)
    const ageMs = now - time(latest)
    // Time without a usable result: since the last usable run, or since the first run of
    // the series when it never had one.
    const quietSince = lastUsable ? time(lastUsable) : time(runs[0])
    const problems = []
    if (ageMs > maxAgeDays * DAY_MS) {
      problems.push({ code: 'too_old', message: `no result for ${days(ageMs)} days (allowed: ${maxAgeDays})` })
    }
    if (streak > 0 && now - quietSince > skipDays * DAY_MS) {
      const statuses = [...new Set(streakRuns.map(r => r.status))].sort()
      problems.push({
        code: 'no_usable',
        message: `the last ${streak} run(s) ended as ${statuses.join(', ')}; no usable result for ${days(now - quietSince)} days (allowed: ${skipDays})`,
      })
    }
    series.push({
      key,
      submitter: latest.submitter,
      account_id: latest.account.id,
      vendor: latest.account.vendor ?? null,
      plan: latest.account.plan ?? null,
      adapter: latest.harness.adapter,
      surface: latest.harness.surface ?? 'cli',
      runs: runs.length,
      latest_run_id: latest.run_id ?? null,
      latest_at: new Date(time(latest)).toISOString(),
      latest_status: latest.status,
      latest_detail: typeof latest.status_detail === 'string' ? latest.status_detail.slice(0, 200) : null,
      age_days: days(ageMs),
      last_usable_at: lastUsable ? new Date(time(lastUsable)).toISOString() : null,
      unusable_streak: streak,
      stale: problems.length > 0,
      problems,
    })
  }
  series.sort((a, b) => a.key.localeCompare(b.key))
  const stale = series.filter(s => s.stale)
  return {
    now: new Date(now).toISOString(),
    max_age_days: maxAgeDays,
    skip_days: skipDays,
    kinds: [...kinds].sort(),
    n_series: series.length,
    n_stale: stale.length,
    stale: stale.length > 0,
    series,
  }
}

// Text from result files goes into a GitHub issue. Keep it on one line and inert.
// The text is cut first and escaped after that. A cut after the escape could leave a lone
// backslash at the end, and that backslash would escape the next table border.
// An "@" gets a zero-width space after it, so the text cannot mention a user or a team.
export function md(text) {
  return String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200)
    .replace(/[`|<>*_[\]\\]/g, c => `\\${c}`)
    .replace(/@/g, '@\u200b')
}

const STATUS_HINTS = {
  skipped_auth: 'The login is missing, expired, or is not the subscription. On the benchmark machine, as the Windows user that runs the task, run `node bench/cli.mjs doctor` and sign in again with the vendor program if it says so.',
  skipped_not_idle: 'The plan meter moved while nothing was running. Something else uses this account (another device, a desktop app, a person). Move that use away from the scheduled time.',
  skipped_near_limit: 'The account was close to its limit before the run. Other use takes most of the allowance. Move the scheduled time or reduce other use.',
  error: 'The run failed. Read the newest `logs/bench-<date>.log` on the benchmark machine.',
}

/** Issue body for a report. */
export function renderMarkdown(report) {
  const lines = []
  const stale = report.series.filter(s => s.stale)
  if (!stale.length) {
    lines.push(`All ${report.n_series} watched series have a recent result (checked ${report.now}).`)
    return `${lines.join('\n')}\n`
  }
  lines.push('This issue is opened and updated by the watchdog workflow (`.github/workflows/watchdog.yml`). It closes itself when results are fresh again.')
  lines.push('')
  lines.push(`Checked at ${report.now}. Allowed age of the newest result: ${report.max_age_days} days. Allowed time without a usable result: ${report.skip_days} days.`)
  lines.push('')
  lines.push('| Account | Submitter | Adapter | Newest result | Status | Problem |')
  lines.push('|---|---|---|---|---|---|')
  for (const s of stale) {
    lines.push(`| ${md(s.account_id)} | ${md(s.submitter)} | ${md(s.adapter)} (${md(s.surface)}) | ${s.latest_at.slice(0, 10)} (${s.age_days} days ago) | ${md(s.latest_status)} | ${s.problems.map(p => md(p.message)).join('; ')} |`)
  }
  lines.push('')
  const details = stale.filter(s => s.latest_detail)
  if (details.length) {
    lines.push('Detail recorded in the newest result:')
    lines.push('')
    for (const s of details) lines.push(`- ${md(s.account_id)}: ${md(s.latest_detail)}`)
    lines.push('')
  }
  lines.push('What to check on the benchmark machine:')
  lines.push('')
  lines.push('1. The machine (and, for a virtual machine, its host) was on and awake at the scheduled time, and its clock is right.')
  lines.push('2. Task Scheduler (or cron) shows a recent run of the benchmark task and its last result. See docs/WINDOWS_SETUP.md.')
  lines.push('3. The newest `logs/bench-<date>.log` in the repository folder on that machine.')
  lines.push('4. `node bench/cli.mjs doctor` as the user that runs the task: logins, billing mode, meter access.')
  lines.push('5. `git push` still works from that machine (an expired token or a removed deploy key stops publishing, while runs go on).')
  const statuses = new Set(stale.map(s => s.latest_status))
  const hints = Object.entries(STATUS_HINTS).filter(([status]) => statuses.has(status))
  if (hints.length) {
    lines.push('')
    lines.push('What the newest status means:')
    lines.push('')
    for (const [status, hint] of hints) lines.push(`- ${status}: ${hint}`)
  }
  lines.push('')
  lines.push('An account that was retired on purpose can be excluded with the repository variable `WATCHDOG_IGNORE` (comma-separated account ids or series keys).')
  return `${lines.join('\n')}\n`
}

export function parseArgs(argv) {
  const o = { kinds: [], submitters: [], ignore: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`)
      return argv[++i]
    }
    const num = () => {
      const v = Number(next())
      if (!Number.isFinite(v) || v <= 0) throw new Error(`${a} needs a positive number`)
      return v
    }
    if (a === '--results') o.results = next()
    else if (a === '--max-age-days') o.maxAgeDays = num()
    else if (a === '--skip-days') o.skipDays = num()
    else if (a === '--now') {
      const v = next()
      if (Number.isNaN(Date.parse(v))) throw new Error('--now needs an ISO 8601 time')
      o.now = v
    } else if (a === '--kinds') o.kinds.push(...listOpt(next()))
    else if (a === '--submitter') o.submitters.push(...listOpt(next()))
    else if (a === '--ignore') o.ignore.push(...listOpt(next()))
    else if (a === '--markdown') o.markdown = next()
    else if (a === '--help' || a === '-h') o.help = true
    else throw new Error(`unknown option: ${a}`)
  }
  return o
}

export async function main(argv) {
  let o
  try {
    o = parseArgs(argv)
  } catch (e) {
    console.error(e.message)
    return 2
  }
  if (o.help) {
    console.log('usage: node scripts/check-stale.mjs [--results data/results] [--max-age-days 9] [--skip-days 14] [--now <ISO time>] [--kinds scheduled] [--submitter <login>] [--ignore <id>] [--markdown <file>]')
    return 0
  }
  const dir = path.resolve(o.results ?? path.join(REPO, 'data', 'results'))
  const { results, unreadable } = await loadResults(dir)
  const report = checkStale(results, o)
  report.n_files = results.length
  report.unreadable = unreadable
  console.log(JSON.stringify(report, null, 1))
  if (o.markdown) await writeFile(o.markdown, renderMarkdown(report))
  return report.stale ? 3 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    code => process.exit(code),
    e => {
      console.error(e.message)
      process.exit(1)
    },
  )
}
