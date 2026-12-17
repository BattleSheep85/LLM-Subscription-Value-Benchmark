// One benchmark run on one account.
//
// Order of work:
//   1. Check the login and the billing mode. Stop if the run would not use the plan.
//   2. Idle gate: read the plan meter, wait, read it again. Start only if it did not move
//      and nothing on this machine used the same login recently.
//   3. Standard suites: every configured (model, effort) cell runs the same three tasks,
//      each in a fresh folder and a fresh session. The cell order rotates by week.
//   4. Filler: one cell repeats the tasks until the budget is used or the main window's
//      cost per point is known to the target precision.
//   5. Final meter readings, then the result file.
//
// The meter is read after every unit. The run stops as soon as a budget is reached, a
// window nears its limit, or the harness reports paid overage.
//
// This file contains no vendor names. Everything vendor-specific is behind the adapter.

import os from 'node:os'
import path from 'node:path'
import { mkdir, rm } from 'node:fs/promises'
import { analyzeResult, bindingKind, primaryWindow } from '../shared/analyze.mjs'
import { SCHEMA_VERSION, PROTOCOL_VERSION, validateResult } from '../shared/schema.mjs'
import { listProcessNames, sleep as realSleep } from './proc.mjs'
import { HARNESS_PROCESS_NAMES } from './adapters/index.mjs'
import { clip, scrub } from './adapters/common.mjs'
import * as defaultWorkload from './workload/tasks.mjs'

// Process names of known assistants and harnesses. The count is recorded with the result
// as context. It does not gate the run (a desktop app can sit idle in the background);
// the meter and the local-activity check do.

const iso = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z')

/** Week number since the Unix epoch (weeks start on Thursday, 1970-01-01). Drives rotation. */
export function weekIndex(date) {
  return Math.floor(date.getTime() / (7 * 86_400_000))
}

export function rotate(list, by) {
  if (!list.length) return []
  const k = ((by % list.length) + list.length) % list.length
  return [...list.slice(k), ...list.slice(0, k)]
}

function windowMoved(a, b) {
  for (const wb of b) {
    const wa = a.find(w => w.id === wb.id)
    if (!wa) continue
    const step = Math.max(wa.step_pp, wb.step_pp)
    if (Math.abs(wb.used_pp - wa.used_pp) >= step * 0.999) return true
  }
  return false
}

function unitEvent(at, role, cell, task, r, taskOk) {
  const e = {
    type: 'unit',
    at,
    role,
    cell: { model: cell.model, effort: cell.effort ?? null },
    task,
    duration_ms: Math.max(0, Math.round(r.duration_ms ?? 0)),
    ok: r.ok === true,
    usage_by_model: r.usage_by_model ?? (role === 'desktop' ? null : {}),
  }
  if (taskOk != null) e.task_ok = taskOk
  if (Number.isInteger(r.turns)) e.turns = r.turns
  if (Number.isFinite(r.reported_cost_usd)) e.reported_cost_usd = r.reported_cost_usd
  if (r.billing) e.billing = r.billing
  if (typeof r.overage === 'boolean') e.overage = r.overage
  if (r.effort_effective) e.effort_effective = String(r.effort_effective).slice(0, 40)
  if (r.error) e.error = clip(scrub(r.error))
  if (r.cache_ttl) e.cache_ttl = r.cache_ttl
  if (r.premium) e.premium = String(r.premium).slice(0, 80)
  return e
}

/**
 * @param {object} account   one normalized account from the configuration
 * @param {object} deps
 * @param {object} deps.adapter
 * @param {object} deps.pricing        parsed data/pricing.json (used for the precision target)
 * @param {string} deps.submitter
 * @param {string} deps.benchVersion
 * @param {'scheduled'|'manual'} [deps.kind]
 * @param {string} [deps.workRoot]     parent of the temporary work folders
 * @param {(ms:number)=>Promise<void>} [deps.sleep]
 * @param {()=>Date} [deps.now]
 * @param {(msg:string)=>void} [deps.log]
 * @param {object} [deps.workload]     { SUITE, getTask, prepareFixture, checkTask }
 * @param {()=>string[]|null} [deps.processNames]
 * @returns {Promise<object>} a result object (already validated)
 */
export { unitEvent, windowMoved, iso }

export async function runAccount(account, deps) {
  const { adapter, pricing, submitter, benchVersion, kind = 'scheduled' } = deps
  const sleep = deps.sleep ?? realSleep
  const now = deps.now ?? (() => new Date())
  const log = deps.log ?? (() => {})
  const workload = deps.workload ?? defaultWorkload
  const processNames = deps.processNames ?? listProcessNames

  const started = now()
  const runId = `${iso(started).replace(/[-:]/g, '')}-${account.id}`.replace(/[^A-Za-z0-9_.-]/g, '-')
  const workDir = path.join(deps.workRoot ?? path.join(os.tmpdir(), 'llm-sub-bench'), runId)
  const events = []
  const flags = new Set()
  let seq = 0
  let lastAt = iso(started)
  const stamp = () => {
    // Timestamps in the file never go backwards, even if the system clock is adjusted.
    const t = iso(now())
    lastAt = t > lastAt ? t : lastAt
    return lastAt
  }
  const push = e => events.push({ seq: seq++, ...e })

  const idleInfo = { wait_seconds: account.idle.wait_seconds, moved: false, other_processes: 0, attempts: 0 }
  let harnessVersion = null
  let lastWindows = null
  const moved = new Map() // window id -> upward movement seen during this run
  let baseline = null

  const build = (status, detail) => {
    const result = {
      schema_version: SCHEMA_VERSION,
      protocol_version: PROTOCOL_VERSION,
      run_id: runId,
      kind,
      status,
      submitter,
      account: { id: account.id, plan: account.plan, vendor: adapter.vendor },
      harness: { adapter: adapter.id, surface: adapter.surface, version: harnessVersion, os: process.platform, bench_version: benchVersion },
      started_at: iso(started),
      finished_at: stamp(),
      idle_check: idleInfo,
      budget: {
        max_pp: account.budget.max_pp,
        target_rel_half_width: account.budget.target_rel_half_width,
        stop_at_used_pp: account.budget.stop_at_used_pp,
        max_units: account.budget.max_units,
      },
      events,
      flags: [...flags].sort(),
    }
    if (detail) result.status_detail = clip(scrub(detail))
    return result
  }

  const finish = async (status, detail) => {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
    // Flags an adapter set for the whole run (for example that billing was assumed, or
    // that the harness reports no tokens). Names that are not plain ids are dropped.
    for (const f of adapter.flags ?? []) if (typeof f === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(f)) flags.add(f)
    const result = build(status, detail)
    const problems = validateResult(result)
    if (problems.length) {
      // Never write a file that fails validation. Report what was wrong instead.
      const err = new Error(`internal error: the result did not validate:\n  - ${problems.slice(0, 10).join('\n  - ')}`)
      err.result = result
      throw err
    }
    log(`finished: ${status}${detail ? ` (${detail})` : ''}`)
    return result
  }

  async function read(note) {
    const m = await adapter.readMeter()
    const at = stamp()
    if (m.probeUnit) {
      const p = m.probeUnit
      push(unitEvent(at, 'meter_probe', p.cell, p.task ?? 'meter_probe', p, null))
    }
    if (m.ok) {
      const e = { type: 'meter', at, windows: m.windows, source: m.source }
      if (m.free) e.free = true
      const n = note ?? m.note
      if (n) e.note = clip(n)
      push(e)
      if (lastWindows && baseline) {
        for (const w of m.windows) {
          const prev = lastWindows.find(x => x.id === w.id)
          if (prev && w.used_pp > prev.used_pp) moved.set(w.id, (moved.get(w.id) ?? 0) + (w.used_pp - prev.used_pp))
        }
      }
      lastWindows = m.windows
    }
    return m
  }

  // Why the run must stop now, or null.
  function stopReason() {
    if (!lastWindows) return null
    const ignored = account.budget.ignore_windows ?? []
    for (const w of lastWindows) {
      if (ignored.includes(w.id)) continue
      if (w.used_pp >= account.budget.stop_at_used_pp) return { status: 'near_limit', detail: `window ${w.id} shows ${w.used_pp}% used` }
      const cap = account.budget.max_pp[w.kind]
      if (cap != null && (moved.get(w.id) ?? 0) >= cap - 1e-9) return { status: 'budget', detail: `budget reached on window ${w.id}` }
    }
    return null
  }

  await mkdir(path.join(workDir, 'meter'), { recursive: true })

  // 1. Login and billing.
  const pr = await adapter.probe()
  harnessVersion = pr.version ?? null
  if (adapter.envScrubbed === false) flags.add('env_not_scrubbed')
  // Flags an adapter sets for the whole run (for example that billing was assumed).
  const copyAdapterFlags = () => {
    for (const f of adapter.flags ?? []) if (typeof f === 'string') flags.add(f)
  }
  copyAdapterFlags()
  if (!pr.ok) return finish('skipped_auth', pr.problems[0] ?? 'the harness is not ready')
  if (pr.billing && pr.billing !== 'subscription' && pr.billing !== 'unknown') return finish('skipped_auth', `billing mode is ${pr.billing}, not the subscription`)

  // 2. Idle gate.
  const names = processNames()
  idleInfo.other_processes = names ? names.filter(n => HARNESS_PROCESS_NAMES.includes(n)).length : 0
  let first = await read('idle check')
  if (!first.ok) {
    const apiKey = first.billing === 'api_key' || first.probeUnit?.billing === 'api_key'
    return finish(apiKey ? 'skipped_auth' : 'error', first.error ?? 'could not read the plan meter')
  }
  if (first.overage === true) {
    flags.add('overage_in_use')
    return finish('skipped_near_limit', 'paid overage is in use on this account')
  }
  // Paid overage that is switched on can bill money the moment a limit is reached, and a
  // harness in a non-interactive mode may not ask first. The run starts only if the owner
  // of the account accepts that in the configuration.
  if (first.overage_enabled === true) {
    flags.add('overage_enabled')
    if (account.allow_overage_enabled !== true) {
      return finish('skipped_near_limit', 'paid overage is switched on for this account: turn it off in the settings of the vendor, or set "allow_overage_enabled": true on the account')
    }
  }
  let idle = false
  if (deps.skipIdleCheck) {
    // Manual override for tests of the set-up. The result says so.
    flags.add('idle_check_skipped')
    idle = true
  }
  while (!idle && idleInfo.attempts < account.idle.attempts) {
    idleInfo.attempts++
    log(`idle check ${idleInfo.attempts}: waiting ${account.idle.wait_seconds} s`)
    await sleep(account.idle.wait_seconds * 1000)
    const second = await read('idle check')
    if (!second.ok) return finish('error', second.error ?? 'could not read the plan meter')
    const meterMoved = windowMoved(first.windows, second.windows)
    const local = adapter.localActivity ? await adapter.localActivity(account.idle.recent_activity_minutes) : null
    if (!meterMoved && !(local && local.active)) {
      idle = true
      break
    }
    idleInfo.moved = idleInfo.moved || meterMoved
    if (local && local.active) flags.add('local_activity_seen')
    first = second
  }
  if (!idle) return finish('skipped_not_idle', idleInfo.moved ? 'the plan meter moved while nothing was running' : 'another session on this machine used the same login recently')
  baseline = lastWindows
  const early = stopReason()
  if (early) return finish('skipped_near_limit', early.detail)

  // 3 and 4. Units.
  const week = weekIndex(started)
  const cells = rotate(account.cells, week)
  const planned = []
  for (let s = 0; s < account.suites_per_cell; s++) for (const cell of cells) for (const task of workload.SUITE) planned.push({ role: 'suite', cell, task })
  let fillerCell = null
  if (account.filler === 'rotate') fillerCell = cells[0]
  else if (account.filler && typeof account.filler === 'object') fillerCell = { model: account.filler.model, effort: account.filler.effort ?? null }

  const deadline = started.getTime() + account.budget.max_minutes * 60_000
  let unitsRun = 0
  let failuresInARow = 0
  let stop = null
  let suiteUnitsDone = 0

  async function runOne({ role, cell, task }) {
    const t = workload.getTask(task)
    const dir = path.join(workDir, `u${unitsRun}`)
    let fx
    try {
      fx = await workload.prepareFixture(task, dir)
    } catch (e) {
      stop = { status: 'error', detail: `could not prepare the work folder: ${e.message}` }
      return
    }
    log(`unit ${unitsRun + 1}: ${cell.model}/${cell.effort ?? 'default'} ${task} (${role})`)
    const r = await adapter.runUnit({ prompt: t.prompt, profile: t.profile, cell, cwd: fx.dir, timeoutMs: account.unit_timeout_seconds * 1000 })
    let taskOk = null
    if (r.ok) taskOk = (await workload.checkTask(task, fx.dir, fx.before)).task_ok
    push(unitEvent(stamp(), role, cell, task, r, taskOk))
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    unitsRun++
    failuresInARow = r.ok ? 0 : failuresInARow + 1
    if (r.billing && r.billing !== 'subscription' && r.billing !== 'unknown') {
      flags.add('not_subscription_billing')
      stop = { status: 'error', detail: `a unit was billed as ${r.billing}, not to the subscription` }
    } else if (r.overage === true) {
      flags.add('overage_in_use')
      stop = { status: 'near_limit', detail: 'paid overage came into use' }
    } else if (r.limited) {
      stop = { status: 'near_limit', detail: 'the harness reported that a limit was reached' }
    } else if (failuresInARow >= 3) {
      stop = { status: 'error', detail: `three units failed in a row: ${r.error ?? 'unknown error'}` }
    }
    // Read the meter after this unit, or after every Nth unit where the account asks for
    // fewer meter requests. A unit that raised a stop condition is always followed by a reading.
    const every = Math.max(1, account.meter.every_units ?? 1)
    if (stop || unitsRun % every === 0) {
      await sleep(account.meter.settle_seconds * 1000)
      const m = await read()
      if (!m.ok && !stop) stop = { status: 'error', detail: m.error ?? 'could not read the plan meter' }
      if (m.overage === true && !stop) {
        flags.add('overage_in_use')
        stop = { status: 'near_limit', detail: 'paid overage came into use' }
      }
    }
    if (!stop) stop = stopReason()
    if (!stop && unitsRun >= account.budget.max_units) stop = { status: 'cap', detail: 'unit cap reached' }
    if (!stop && now().getTime() >= deadline) stop = { status: 'cap', detail: 'time cap reached' }
  }

  for (const u of planned) {
    const before = unitsRun
    await runOne(u)
    suiteUnitsDone += unitsRun - before
    if (stop) break
  }
  // "ok" means every planned suite unit ran. A run cut short by a budget is "partial".
  const suitesComplete = suiteUnitsDone >= planned.length

  if (!stop && fillerCell) {
    let i = 0
    while (!stop) {
      const a = analyzeResult(build('partial'), pricing)
      const kindNow = bindingKind(a)
      const w = kindNow ? primaryWindow(a, kindNow) : null
      if (w && w.bounded && w.rel_half_width != null && w.rel_half_width <= account.budget.target_rel_half_width) {
        stop = { status: 'target', detail: 'precision target reached' }
        break
      }
      await runOne({ role: 'filler', cell: fillerCell, task: workload.SUITE[i % workload.SUITE.length] })
      i++
    }
  }

  // 5. One more reading after a longer wait, so that a meter that trails the usage has
  //    time to show all of this run's work.
  if (!stop || stop.status !== 'error') {
    await sleep(account.meter.final_wait_seconds * 1000)
    await read('final')
  }

  const meters = events.filter(e => e.type === 'meter').length
  const units = events.filter(e => e.type === 'unit' && e.role !== 'meter_probe').length
  if (events.some(e => e.type === 'unit' && e.role !== 'meter_probe' && !e.ok)) flags.add('unit_failed')
  if (events.some(e => e.type === 'unit' && e.task_ok === false)) flags.add('task_not_completed')
  const detail = stop ? stop.detail : 'all planned units ran'
  if (stop && stop.status === 'error') return finish(meters >= 2 && units >= 1 ? 'partial' : 'error', detail)
  if (meters < 2 || units < 1) return finish('error', detail)
  return finish(suitesComplete ? 'ok' : 'partial', detail)
}
