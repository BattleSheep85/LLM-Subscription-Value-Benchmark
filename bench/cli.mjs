#!/usr/bin/env node
// Command line for the benchmark.
//
//   doctor    check each configured account: login, billing mode, meter source and step
//   meter     print the current plan meter readings
//   run       run the benchmark (one account, or all) and publish the result files
//   sample    read the meter at intervals without running work (to see lag and drift)
//   bracket   measure a task that runs in a desktop app, between two meter readings
//   validate  check data files (results, pricing, plans)

import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync, rmSync } from 'node:fs'
import { readFile, readdir, writeFile, mkdir, rm, stat, rename, link, utimes } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { loadConfig, findPlaceholders } from './config.mjs'
import { loadAdapter } from './adapters/index.mjs'
import { runAccount } from './runner.mjs'
import { runBracket } from './bracket.mjs'
import { saveResult, writeUnsaved, unsavedDir, publish } from './publish.mjs'
import { validateResult, validatePricing, validatePlans } from '../shared/schema.mjs'
import { analyzeResult } from '../shared/analyze.mjs'
import { workloadFingerprint, SUITE } from './workload/tasks.mjs'
import { sleep } from './proc.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOCK = path.join(os.tmpdir(), 'llm-sub-bench.lock')
// A lock this old is taken as left behind, even when a process with its number exists. A
// run refreshes its lock at the start of each account, and one account has a time cap far
// below this.
const LOCK_STALE_MS = 36 * 3600_000

const log = msg => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`)

// A path for a message: relative to the repository when it is inside it.
function shownPath(file) {
  const rel = path.relative(REPO, file)
  return rel.startsWith('..') || path.isAbsolute(rel) ? file : rel
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

async function packageVersion() {
  return (await readJson(path.join(REPO, 'package.json'))).version
}

async function listJson(dir) {
  const out = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...(await listJson(full)))
    else if (e.name.endsWith('.json')) out.push(full)
  }
  return out.sort()
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM: the process exists and belongs to another user.
    return e.code === 'EPERM'
  }
}

// The lock holds JSON: { pid, started_at }. An older version wrote the bare process number.
function parseLock(text) {
  const t = String(text).trim()
  if (/^[0-9]{1,10}$/.test(t)) return { pid: Number(t), started_at: null }
  try {
    const o = JSON.parse(t)
    if (o && Number.isInteger(o.pid)) return { pid: o.pid, started_at: typeof o.started_at === 'string' ? o.started_at.slice(0, 40) : null }
  } catch {
    /* not a lock this program wrote, or a lock that is being written right now */
  }
  return { pid: null, started_at: null }
}

/**
 * Take the lock file. One benchmark at a time per machine: two runs on one account would
 * spoil each other's meter readings.
 *
 * The file is created with the flag "wx", so of two runs that start together exactly one
 * gets it. A lock that is left behind is removed only when its process is gone, or when
 * the file is older than 36 hours. The age alone never frees the lock of a live run before
 * that: a run with many accounts can take many hours.
 *
 * @returns {Promise<{file: string, body: string}>}
 */
export async function acquireLock(file = LOCK, opts = {}) {
  const say = opts.log ?? (() => {})
  const now = opts.now ?? (() => Date.now())
  const pid = opts.pid ?? process.pid
  const alive = opts.pidAlive ?? pidAlive
  const body = JSON.stringify({ pid, started_at: new Date(now()).toISOString() })
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await writeFile(file, body, { flag: 'wx' })
      return { file, body }
    } catch (e) {
      if (e.code !== 'EEXIST') throw new Error(`cannot create the lock file ${file}: ${e.message}`)
    }
    let text
    let age
    try {
      text = await readFile(file, 'utf8')
      age = now() - (await stat(file)).mtimeMs
    } catch (e) {
      if (e.code === 'ENOENT') continue // released between the two calls
      throw new Error(`cannot read the lock file ${file}: ${e.message}`)
    }
    const holder = parseLock(text)
    const active = `another benchmark run is active (process ${holder.pid}${holder.started_at ? `, started ${holder.started_at}` : ''}). Wait for it to end. If that is wrong, remove ${file}`
    if (holder.pid == null) {
      // No process number yet: another run may be writing the file at this moment.
      if (age < 60_000) throw new Error(`another benchmark run is starting (${file} is new and has no process number yet). Try again in a minute`)
    } else if (alive(holder.pid) && age < LOCK_STALE_MS) {
      throw new Error(active)
    }
    // Left behind. Move it aside first, and check that the moved file is the one that was
    // judged: another run can have replaced it in between.
    const aside = `${file}.stale-${pid}-${attempt}`
    try {
      await rename(file, aside)
    } catch (e) {
      if (e.code === 'ENOENT') continue
      throw new Error(`cannot remove the old lock file ${file}: ${e.message}`)
    }
    let moved = null
    try {
      moved = await readFile(aside, 'utf8')
    } catch {
      /* gone */
    }
    if (moved !== text) {
      // That was the fresh lock of another run. Put it back, unless a third run has one.
      try {
        await link(aside, file)
      } catch {
        /* a lock is in place again */
      }
      await rm(aside, { force: true })
      throw new Error(`another benchmark run started at the same moment. Try again, or remove ${file} if that is wrong`)
    }
    await rm(aside, { force: true })
    say(`removed a lock that an earlier run left behind (${holder.pid == null ? 'no process number' : `process ${holder.pid}${alive(holder.pid) ? ', older than 36 hours' : ' is gone'}`})`)
  }
  throw new Error(`cannot take the lock file ${file}: other runs keep taking it`)
}

/** Remove the lock, but only when it is still the one this process wrote. */
function releaseLock(lock) {
  try {
    if (readFileSync(lock.file, 'utf8') === lock.body) rmSync(lock.file, { force: true })
  } catch {
    /* gone already */
  }
}

async function withLock(fn) {
  const lock = await acquireLock(LOCK, { log })
  // A stop signal ends the process through process.exit (see bench/proc.mjs), which skips
  // "finally" blocks. The "exit" event still runs, and it allows only synchronous calls.
  const release = () => releaseLock(lock)
  process.on('exit', release)
  // Keep the lock young while the run is alive.
  lock.refresh = async () => {
    try {
      const t = new Date()
      await utimes(lock.file, t, t)
    } catch {
      /* the next run then judges the lock by the process number alone */
    }
  }
  try {
    return await fn(lock)
  } finally {
    process.off('exit', release)
    release()
  }
}

function pickAccounts(config, values) {
  const enabled = config.accounts.filter(a => a.enabled)
  if (values.account?.length) {
    const picked = values.account.map(id => {
      const a = config.accounts.find(x => x.id === id)
      if (!a) throw new Error(`no account "${id}" in the configuration (known: ${config.accounts.map(x => x.id).join(', ')})`)
      return a
    })
    return picked
  }
  return enabled
}

function printWindows(windows) {
  for (const w of windows) {
    const reset = w.resets_at ? `resets ${w.resets_at}` : 'no reset time'
    console.log(`    ${w.id.padEnd(28)} ${String(w.used_pp).padStart(7)}% used   step ${w.step_pp} pp   ${reset}`)
  }
}

async function adapterFor(account, config) {
  const scratchDir = path.join(os.tmpdir(), 'llm-sub-bench', 'meter', account.id)
  await mkdir(scratchDir, { recursive: true })
  return loadAdapter(account, { scratchDir, workDir: config.work_dir })
}

// The plan ids of data/plans.json, or null when the file cannot be read.
async function knownPlanIds() {
  try {
    const plans = await readJson(path.join(REPO, 'data', 'plans.json'))
    return new Set((plans.plans ?? []).map(p => p.id))
  } catch {
    return null
  }
}

const planWarning = plan => `plan "${plan}" has no row in data/plans.json: the run is recorded, and the site cannot put a plan price on it until the plan is added`
const placeholderText = p => `${p.where} is still the example value "${p.value}"`

// A value of the probe's "info" map, on one line. A nested value prints as JSON.
export function infoText(v) {
  if (v !== null && typeof v === 'object') {
    try {
      return JSON.stringify(v)
    } catch {
      return String(v)
    }
  }
  return String(v)
}

/** Check one account. Returns the number of problems that would stop a run. */
async function doctorAccount(account, config, ctx) {
  let bad = 0
  const problem = msg => {
    console.log(`  PROBLEM  ${msg}`)
    bad++
  }
  const warn = msg => console.log(`  WARNING  ${msg}`)
  for (const p of ctx.placeholders.filter(x => x.account === account.id)) problem(`${placeholderText(p)}: a run does not start this account`)
  if (ctx.planIds && !ctx.planIds.has(account.plan)) warn(planWarning(account.plan))
  const adapter = await adapterFor(account, config)
  const pr = await adapter.probe()
  console.log(`  harness version   ${pr.version ?? 'unknown'}`)
  console.log(`  billing mode      ${pr.billing}`)
  for (const [k, v] of Object.entries(pr.info ?? {})) console.log(`  ${k.padEnd(17)} ${infoText(v)}`)
  for (const p of pr.problems ?? []) console.log(`  PROBLEM  ${p}`)
  if (!pr.ok) return bad + 1
  // The same rule as at the start of a run (bench/runner.mjs, step 1).
  if (pr.billing && pr.billing !== 'subscription' && pr.billing !== 'unknown') {
    problem(`billing mode is ${pr.billing}, not the subscription: runs will be skipped`)
  } else if (pr.billing !== 'subscription') {
    if (account.allow_billing_unknown === true) warn('the harness cannot confirm that this login bills to the subscription, and "allow_billing_unknown" accepts that: results carry the flag billing_unconfirmed')
    else problem('the harness cannot confirm that this login bills to the subscription: runs will be skipped. Check the login, or set "allow_billing_unknown": true on the account')
  }
  const m = await adapter.readMeter()
  if (!m.ok) {
    console.log(`  FAIL  could not read the plan meter: ${m.error}`)
    return bad + 1
  }
  console.log(`  meter source      ${m.source}${m.free ? ' (costs nothing)' : ' (each reading costs one very small request)'}`)
  if (m.note) console.log(`  note              ${m.note}`)
  printWindows(m.windows)
  if (m.overage === true) problem('paid overage is in use: runs will be skipped until it is off or the window resets')
  if (m.overage_enabled === true) {
    if (account.allow_overage_enabled === true) warn('paid overage is switched on, and "allow_overage_enabled" accepts that: a run can bill money past a limit')
    else problem('paid overage is switched on: runs will be skipped. Turn it off in the settings of the vendor, or set "allow_overage_enabled": true on the account')
  }
  const ignored = account.budget.ignore_windows ?? []
  const near = m.windows.filter(w => !ignored.includes(w.id) && (w.unit ?? 'percent') === 'percent' && w.used_pp >= account.budget.stop_at_used_pp)
  if (near.length) warn(`${near.map(w => w.id).join(', ')} at or above ${account.budget.stop_at_used_pp}% used: runs will be skipped until the window resets`)
  if (adapter.localActivity) {
    const la = await adapter.localActivity(account.idle.recent_activity_minutes)
    const last = la.minutes_since_last == null ? 'no session found on this machine' : `last activity ${la.minutes_since_last} min ago`
    console.log(`  local sessions    ${la.active ? 'ACTIVE in the last minutes (a run would wait)' : `quiet (${last})`}`)
  }
  const coarse = m.windows.filter(w => !w.scope && w.step_pp >= 1)
  if (coarse.length) {
    console.log(`  note              ${coarse.map(w => w.id).join(', ')} read in whole percent: one run gives a wide range, and the weekly pooled figure tightens over several weeks`)
  }
  const other = m.windows.filter(w => w.kind === 'other' && !ignored.includes(w.id))
  if (other.length) {
    console.log(`  note              ${other.map(w => w.id).join(', ')} of kind "other": the budget is budget.max_pp.other (${account.budget.max_pp.other ?? 'no limit'} points)`)
  }
  return bad
}

async function cmdDoctor(config, values) {
  let bad = 0
  const ctx = { placeholders: findPlaceholders(config), planIds: await knownPlanIds() }
  for (const p of ctx.placeholders.filter(x => x.account == null)) {
    console.log(`PROBLEM  ${placeholderText(p)}: a run does not start until it is replaced`)
    bad++
  }
  for (const account of pickAccounts(config, values)) {
    console.log(`\nAccount ${account.id} (${account.adapter}, plan ${account.plan})`)
    // One account that fails must not hide the state of the accounts after it.
    try {
      bad += await doctorAccount(account, config, ctx)
    } catch (e) {
      console.log(`  FAIL  ${e.message}`)
      bad++
    }
  }
  return bad ? 1 : 0
}

async function cmdMeter(config, values) {
  let bad = 0
  for (const account of pickAccounts(config, values)) {
    try {
      const adapter = await adapterFor(account, config)
      const m = await adapter.readMeter()
      console.log(`${account.id}: ${m.ok ? m.source : `FAILED (${m.error})`}`)
      if (m.ok) printWindows(m.windows)
      else bad++
    } catch (e) {
      console.log(`${account.id}: FAILED (${e.message})`)
      bad++
    }
  }
  return bad ? 1 : 0
}

// A command-line number. Refuses text that is not a number, so "--every 1m" cannot turn
// into a loop with no pause.
function numberOption(values, name, fallback, { whole = false, min }) {
  const raw = values[name]
  if (raw === undefined) return fallback
  const n = /^[0-9]+(\.[0-9]+)?$/.test(raw.trim()) ? Number(raw) : NaN
  if (!Number.isFinite(n) || n < min || (whole && !Number.isInteger(n))) {
    throw new Error(`--${name} must be a ${whole ? 'whole ' : ''}number, ${min} or more (got "${raw}")`)
  }
  return n
}

async function cmdSample(config, values) {
  const every = numberOption(values, 'every', 60, { min: 1 })
  const count = numberOption(values, 'count', 10, { whole: true, min: 1 })
  if (!values.account?.length) throw new Error('sample needs --account <id>')
  const [account] = pickAccounts(config, values)
  const adapter = await adapterFor(account, config)
  console.log(`Reading the meter of ${account.id} ${count} times, ${every} s apart. No workload runs.`)
  for (let i = 0; i < count; i++) {
    const m = await adapter.readMeter()
    const line = m.ok ? m.windows.map(w => `${w.id}=${w.used_pp}`).join('  ') : `FAILED (${m.error})`
    console.log(`${new Date().toISOString()}  ${line}`)
    if (i < count - 1) await sleep(every * 1000)
  }
  return 0
}

// A short text summary of one run for the terminal. The figures come from the same
// analysis that the site uses (shared/analyze.mjs).
function summarizeRun(result, pricing) {
  const a = analyzeResult(result, pricing)
  const lines = []
  const num = v => (typeof v === 'number' && Number.isFinite(v) ? String(Number(v.toPrecision(3))) : '?')
  if (a.n_units) {
    // A sum of 0 from an incomplete cost means that no model of the run had a price.
    const priced = typeof a.cost?.usd === 'number' && (a.cost.complete || a.cost.usd > 0)
    const usd = priced ? `$${a.cost.usd.toFixed(4)} at API list price` : 'no price at API list price'
    lines.push(`  own usage: ${a.cost?.tokens ?? 'unknown'} tokens, ${usd}${a.cost?.complete ? '' : ' (incomplete: a model has no price entry, or a task has no token report)'}`)
  }
  for (const w of Object.values(a.windows ?? {})) {
    const unit = (w.unit ?? 'percent') === 'percent' ? '%' : ` (${w.unit})`
    lines.push(`  ${String(w.id).padEnd(24)} ${w.start_pp} -> ${w.end_pp}${unit}`)
  }
  for (const c of a.cells ?? []) {
    const name = `${c.model}${c.effort ? `/${c.effort}` : ''}`
    for (const e of Object.values(c.windows ?? {})) {
      let text = 'no bound yet'
      if (e.status === 'inconsistent') text = 'the readings fit no single rate'
      else if (e.status === 'estimate' && e.pp_per_suite) text = `one suite uses ${num(e.pp_per_suite.lo)} to ${num(e.pp_per_suite.hi)} points`
      else if (e.pp_per_suite_max != null) text = `one suite uses less than ${num(e.pp_per_suite_max)} points`
      lines.push(`  ${name.padEnd(24)} ${e.window_id}: ${text}`)
    }
  }
  if (a.flags?.length) lines.push(`  flags: ${a.flags.join(', ')}`)
  return lines
}

// The summary is for the person at the terminal. A fault in it must not lose the result,
// so the lines are built first and printed after that.
function trySummarize(result, pricing) {
  console.log(`\n${result?.account?.id}: ${result?.status}${result?.status_detail ? ` (${result.status_detail})` : ''}`)
  try {
    for (const line of summarizeRun(result, pricing)) console.log(line)
  } catch (e) {
    console.log(`  (no summary: ${e.message})`)
  }
}

// What a run would do, with no harness started and nothing spent. Returns the number of
// things that would keep a real run from starting.
function printPlan(accounts, config, values, ctx) {
  let blocked = 0
  for (const p of ctx.placeholders.filter(x => x.account == null)) {
    console.log(`PROBLEM  ${placeholderText(p)}: a run does not start until it is replaced`)
    blocked++
  }
  for (const a of accounts) {
    const suiteUnits = a.cells.length * SUITE.length * a.suites_per_cell
    const filler = a.filler === 'none' ? 'none' : a.filler === 'rotate' ? 'one cell, a different one each week' : `${a.filler.model}${a.filler.effort ? ` at ${a.filler.effort}` : ''}`
    const caps = Object.entries(a.budget.max_pp).map(([k, v]) => `${k} ${v}`).join(', ')
    console.log(`\n${a.id}  (adapter ${a.adapter}, plan ${a.plan})`)
    console.log(`  cells             ${a.cells.map(c => `${c.model}${c.effort ? `/${c.effort}` : ''}`).join(', ')}`)
    console.log(`  tasks per suite   ${SUITE.join(', ')}`)
    console.log(`  suite tasks       ${suiteUnits} (${a.cells.length} cell${a.cells.length === 1 ? '' : 's'} x ${SUITE.length} tasks x ${a.suites_per_cell})`)
    if (a.filler === 'none') console.log('  repeated tasks    none')
    else {
      console.log(`  repeated tasks    ${filler}`)
      console.log(`  they stop at      the precision target (range within ${Math.round(a.budget.target_rel_half_width * 100)}% of the estimate), a budget, a cap, readings that fit no single rate, or a meter that looks stale`)
    }
    console.log(`  budget (points)   ${caps}`)
    console.log(`                    a budget is checked after each meter reading (every ${a.meter.every_units} task${a.meter.every_units === 1 ? '' : 's'}), so a run can pass it by the work between two readings`)
    console.log(`  caps              ${a.budget.max_units} tasks, ${a.budget.max_minutes} minutes`)
    console.log(`  hard stop         any window at ${a.budget.stop_at_used_pp}% used`)
    console.log(`  stale meter       stop when the work is ${a.budget.stale_meter_factor} times what earlier runs needed to use the budget and the meter does not show it, or when no window moved after ${a.budget.max_units_without_movement} tasks`)
    console.log(`  idle check        ${a.idle.attempts} x ${a.idle.wait_seconds} s before the first task`)
    console.log(`  result file       ${path.join(shownPath(config.results_dir), config.submitter, a.id)}${path.sep}<run id>.json${config.git.publish && !values['no-publish'] ? ', then commit and push after this account' : ' (not pushed)'}`)
    if (ctx.planIds && !ctx.planIds.has(a.plan)) console.log(`  WARNING  ${planWarning(a.plan)}`)
    for (const p of ctx.placeholders.filter(x => x.account === a.id)) {
      console.log(`  PROBLEM  ${placeholderText(p)}: a run does not start this account`)
      blocked++
    }
  }
  console.log('\nDry run: no program was started and no allowance was used. `doctor` checks the logins.')
  return blocked
}

// Earlier results of one account, newest last. The runner uses them to notice a meter that
// has stopped following the work. A file that cannot be read is left out.
async function accountHistory(config, account) {
  const dir = path.join(config.results_dir, config.submitter, account.id)
  const out = []
  for (const f of (await listJson(dir)).slice(-12)) {
    try {
      const r = await readJson(f)
      if (validateResult(r).length === 0) out.push(r)
    } catch {
      /* not a result file */
    }
  }
  return out
}

// Say where a result is that could not go to the results folder.
function reportUnsaved(file, result, why) {
  console.error(`  ${why}`)
  if (file) {
    console.error(`  The run is kept in ${file}. It is outside the results folder and is not published.`)
  } else {
    // Last resort: the terminal or the log file of the scheduled task keeps the record.
    console.error('  No file could be written. The run follows as one line of JSON:')
    console.error(JSON.stringify(result))
  }
}

/**
 * Keep a result that must not go to the results folder: it did not pass the checks. The
 * run may have used plan allowance, so its record is written outside the results folder,
 * and the message says where. Returns the file, or null when no file could be written
 * (the record is then printed).
 */
export async function keepUnsaved(config, result, why) {
  const file = await writeUnsaved(unsavedDir(config.work_dir), result)
  reportUnsaved(file, result, why)
  return file
}

async function publishFiles(config, files, message) {
  const r = await publish(REPO, files, { remote: config.git.remote, branch: config.git.branch, message, resultsDir: config.results_dir })
  log(r.ok ? r.detail : `NOT PUBLISHED: ${r.detail}`)
  return r.ok
}

async function cmdRun(config, values) {
  if (!values.all && !values.account?.length) throw new Error('say which accounts to run: --all, or --account <id> (can repeat)')
  let accounts = pickAccounts(config, values)
  if (values.scheduled) {
    // An account marked "unattended": false runs only when a person starts it.
    const held = accounts.filter(a => a.unattended === false)
    for (const a of held) log(`account ${a.id}: not run by the scheduler ("unattended" is false). Start it by hand: node bench/cli.mjs run --account ${a.id}`)
    accounts = accounts.filter(a => a.unattended !== false)
  }
  const placeholders = findPlaceholders(config)
  if (values['dry-run']) return printPlan(accounts, config, values, { placeholders, planIds: await knownPlanIds() }) ? 1 : 0
  const top = placeholders.filter(p => p.account == null)
  if (top.length) throw new Error(`${top.map(placeholderText).join(', ')}. Replace it in the configuration file before a run`)

  const pricing = await readJson(path.join(REPO, 'data', 'pricing.json'))
  const pkgVersion = await packageVersion()
  const planIds = await knownPlanIds()
  const doPublish = config.git.publish && !values['no-publish'] && !values['no-save']
  let failed = 0
  let unpublished = false
  await withLock(async lock => {
    // Load every adapter before the first account runs. The run publishes after each
    // account, and a publish can pull new code into the checkout. Modules that are already
    // loaded stay as they are, so one run never mixes two versions of the harness code.
    const ready = []
    for (const account of accounts) {
      const mine = placeholders.filter(p => p.account === account.id)
      if (mine.length) {
        failed++
        console.error(`account ${account.id}: not started. ${mine.map(placeholderText).join(', ')}`)
        continue
      }
      try {
        ready.push({ account, adapter: await adapterFor(account, config) })
      } catch (e) {
        failed++
        console.error(`account ${account.id}: ${e.message}`)
      }
    }
    for (const { account, adapter } of ready) {
      await lock.refresh()
      log(`account ${account.id}: start`)
      if (planIds && !planIds.has(account.plan)) log(`account ${account.id}: ${planWarning(account.plan)}`)
      let result
      try {
        const acct = values['skip-idle-check'] ? { ...account, idle: { ...account.idle, wait_seconds: 0, attempts: 1 } } : account
        result = await runAccount(acct, {
          adapter,
          pricing,
          submitter: config.submitter,
          // The task files are read again for each account, so the version names the
          // workload that this account ran.
          benchVersion: `${pkgVersion}+${await workloadFingerprint()}`,
          kind: values.scheduled ? 'scheduled' : 'manual',
          log,
          skipIdleCheck: !!values['skip-idle-check'],
          history: await accountHistory(config, account),
        })
      } catch (e) {
        failed++
        console.error(`account ${account.id}: ${e.message}`)
        // The run may have used plan allowance. Keep what it recorded.
        if (e.result && !values['no-save']) await keepUnsaved(config, e.result, `account ${account.id}: the result did not pass the checks, so it was not written to the results folder.`)
        continue
      }
      trySummarize(result, pricing)
      if (values['no-save']) continue
      const saved = await saveResult(config.results_dir, result, { fallbackDir: unsavedDir(config.work_dir) })
      if (!saved.saved) {
        failed++
        reportUnsaved(saved.file, result, `account ${account.id}: the result file could not be written (${saved.error}).`)
        continue
      }
      log(`wrote ${shownPath(saved.file)}`)
      // Publish now. A later account can take hours, and the machine can stop in between.
      if (doPublish) unpublished = !(await publishFiles(config, [saved.file], `results: ${result.account.id} run from ${config.submitter}`))
    }
  })
  return failed || unpublished ? 1 : 0
}

async function cmdBracket(config, values) {
  if (!values.account?.length) throw new Error('bracket needs --account <id>')
  if (values.account.length > 1) throw new Error('bracket measures one account: give --account once')
  const [account] = pickAccounts(config, values)
  if (values['dry-run']) throw new Error('bracket has no dry run. Use --no-save to measure without writing a result file')
  const placeholders = findPlaceholders(config).filter(p => p.account == null || p.account === account.id)
  if (placeholders.length) throw new Error(`${placeholders.map(placeholderText).join(', ')}. Replace it in the configuration file before a run`)
  // Labels from the command line go into the result file. Check them before anything runs.
  const label = (name, v) => {
    if (v != null && !/^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,95}$/.test(v)) throw new Error(`--${name} must be a short id: letters, digits and _ . : / @ + - (got "${v}")`)
    return v
  }
  const surfaceAdapter = label('surface', values.surface) ?? account.desktop?.adapter ?? `${account.adapter}-desktop`
  const model = label('model', values.model) ?? account.desktop?.model ?? 'app-default'
  const effort = label('effort', values.effort) ?? account.desktop?.effort ?? null
  const waitMinutes = numberOption(values, 'wait-minutes', account.desktop?.wait_minutes ?? 30, { min: 1 })
  const task = values.task ?? 'bugfix'
  if (!SUITE.includes(task)) throw new Error(`--task must be one of: ${SUITE.join(', ')} (got "${task}")`)
  const pricing = await readJson(path.join(REPO, 'data', 'pricing.json'))
  const adapter = await adapterFor(account, config)
  let result
  try {
    result = await withLock(async () =>
      runBracket(account, {
        adapter,
        submitter: config.submitter,
        benchVersion: `${await packageVersion()}+${await workloadFingerprint()}`,
        workDir: config.work_dir ?? path.join(os.homedir(), '.llm-sub-bench'),
        task,
        surfaceAdapter,
        model,
        effort,
        waitMinutes,
        interactive: !!values.interactive,
        log,
      }),
    )
  } catch (e) {
    if (e.result && !values['no-save']) await keepUnsaved(config, e.result, `account ${account.id}: the result did not pass the checks, so it was not written to the results folder.`)
    throw e
  }
  trySummarize(result, pricing)
  if (values['no-save']) return 0
  const saved = await saveResult(config.results_dir, result, { fallbackDir: unsavedDir(config.work_dir) })
  if (!saved.saved) {
    reportUnsaved(saved.file, result, `account ${account.id}: the result file could not be written (${saved.error}).`)
    return 1
  }
  log(`wrote ${shownPath(saved.file)}`)
  if (config.git.publish && !values['no-publish']) {
    if (!(await publishFiles(config, [saved.file], `results: desktop run from ${config.submitter}`))) return 1
  }
  return 0
}

/**
 * Validate every data file. Used by CI and before publishing.
 *
 * @param {string} repo
 * @param {string[]|null} onlyFiles      check these result files only (no folder rule)
 * @param {object} [opts]
 * @param {string[]} [opts.resultsDirs]  result folders to check. Default: data/results of
 *                                       the repository.
 */
export async function validateAll(repo = REPO, onlyFiles = null, opts = {}) {
  const problems = []
  const pricing = await readJson(path.join(repo, 'data', 'pricing.json'))
  const plans = await readJson(path.join(repo, 'data', 'plans.json'))
  for (const p of validatePricing(pricing)) problems.push(`data/pricing.json ${p}`)
  for (const p of validatePlans(plans)) problems.push(`data/plans.json ${p}`)
  const dirs = [...new Set((opts.resultsDirs ?? [path.join(repo, 'data', 'results')]).map(d => path.resolve(d)))]
  // Each entry: the file, and the results folder it belongs to (null for a named file).
  const entries = []
  if (onlyFiles) for (const f of onlyFiles) entries.push({ file: f, dir: null })
  else for (const dir of dirs) for (const f of await listJson(dir)) entries.push({ file: f, dir })
  const label = f => {
    const rel = path.relative(repo, f)
    return rel.startsWith('..') || path.isAbsolute(rel) ? f : rel.split(path.sep).join('/')
  }
  const ids = new Map()
  for (const { file, dir } of entries) {
    const name = label(file)
    let r
    try {
      r = await readJson(file)
    } catch (e) {
      problems.push(`${name}: not valid JSON (${e.message})`)
      continue
    }
    for (const p of validateResult(r)) problems.push(`${name} ${p}`)
    if (r && r.run_id) {
      if (ids.has(r.run_id)) problems.push(`${name}: run_id is also used by ${ids.get(r.run_id)}`)
      ids.set(r.run_id, name)
      // The folder names must match the content, so nobody can file a run under another name.
      if (dir) {
        const want = `${r.submitter}/${r.account?.id}/${r.run_id}.json`
        const have = path.relative(dir, file).split(path.sep).join('/')
        if (have !== want) problems.push(`${name}: expected at ${label(path.join(dir, ...want.split('/')))}`)
      }
    }
  }
  return { problems, n: entries.length }
}

async function cmdValidate(values, positionals) {
  const only = positionals.length ? positionals.map(p => path.resolve(p)) : null
  // With --config, the results folder of that configuration is checked too. It can be
  // outside the repository.
  const resultsDirs = [path.join(REPO, 'data', 'results')]
  if (values.config) resultsDirs.push((await loadConfig(values.config)).results_dir)
  const { problems, n } = await validateAll(REPO, only, { resultsDirs })
  for (const p of problems) console.error(p)
  console.log(problems.length ? `${problems.length} problem(s) in the data files` : `OK: pricing, plans and ${n} result file(s) are valid`)
  return problems.length ? 1 : 0
}

const HELP = `Usage: node bench/cli.mjs <command> [options]

Commands
  doctor   [--account <id>]              check logins, billing mode and meter access
  meter    [--account <id>]              print the current plan meter
  run      --all | --account <id>        run the benchmark, and publish after each account
           [--scheduled] [--no-publish] [--no-save] [--skip-idle-check]
           --dry-run                     print what a run would do; start nothing, use no allowance
  sample   --account <id> [--every 60] [--count 10]
  bracket  --account <id> [--task bugfix] [--wait-minutes 30] [--interactive] [--no-save]
           [--surface <adapter id>] [--model <label>] [--effort <label>]
  validate [--config <file>] [files...]  check data/pricing.json, data/plans.json and results
                                         (with --config: its results_dir too)

Options
  --config <file>   configuration file (default: bench.config.json in the repository)
  --no-publish      write the result file, do not commit or push it
  --no-save         do the work and print the summary, write no result file (uses allowance)

A result file that cannot be written goes to the folder llm-sub-bench-unsaved, under
work_dir or the temporary folder of the system. The message names the file.
`

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      account: { type: 'string', multiple: true },
      all: { type: 'boolean' },
      scheduled: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'no-save': { type: 'boolean' },
      'no-publish': { type: 'boolean' },
      'skip-idle-check': { type: 'boolean' },
      every: { type: 'string' },
      count: { type: 'string' },
      task: { type: 'string' },
      surface: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      'wait-minutes': { type: 'string' },
      interactive: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const [command, ...rest] = positionals
  if (!command || values.help) {
    console.log(HELP)
    return 0
  }
  if (command === 'validate') return cmdValidate(values, rest)
  const config = await loadConfig(values.config ?? path.join(REPO, 'bench.config.json'))
  if (command === 'doctor') return cmdDoctor(config, values)
  if (command === 'meter') return cmdMeter(config, values)
  if (command === 'run') return cmdRun(config, values)
  if (command === 'sample') return cmdSample(config, values)
  if (command === 'bracket') return cmdBracket(config, values)
  console.error(`unknown command "${command}"\n`)
  console.log(HELP)
  return 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    code => process.exit(code),
    e => {
      console.error(`error: ${e.message}`)
      process.exit(1)
    },
  )
}
