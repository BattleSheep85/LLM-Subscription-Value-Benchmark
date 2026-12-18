// One benchmark run on one account.
//
// Order of work:
//   1. Check the login and the billing mode. Stop if the run would not use the plan.
//   2. Idle gate: read the plan meter, wait, read it again. Start only if it did not move
//      and nothing on this machine used the same login recently. After any movement, two
//      quiet waits in a row are needed. Every reading of the gate must pass the billing
//      rule and the paid overage rules, not only the first one.
//   3. Standard suites: every configured (model, effort) cell runs the same three tasks,
//      each in a fresh folder and a fresh session. The cell order rotates by week.
//   4. Filler: one cell repeats the tasks until the budget is used or that cell's rate on
//      the main window is known to the target precision. Its suite runs last, so that the
//      suite and the repeated tasks form one unbroken block of readings. The budget of
//      that block counts from the block's own first reading. Two display steps inside one
//      block fix the rate far better than the same two steps spread over two blocks, and
//      a stop rule that looks only at the block's own readings does not tilt its estimate.
//   5. Final meter readings, then the result file.
//
// The meter is read after every unit, and always where one cell ends and the next begins.
// The run stops as soon as a budget is reached, a window nears its limit, the harness
// reports paid overage in use or switched on, a unit or a meter probe is billed to
// something other than the plan, or the meter stops following the work.
//
// This file contains no vendor names. Everything vendor-specific is behind the adapter.

import os from 'node:os'
import path from 'node:path'
import { mkdir, rm } from 'node:fs/promises'
import { analyzeResult, mainEstimate, poolSeries, usable, sameCell, workUnitsOf } from '../shared/analyze.mjs'
import { addUsage, emptyUsage } from '../shared/cost.mjs'
import { SCHEMA_VERSION, PROTOCOL_VERSION, validateResult } from '../shared/schema.mjs'
import { listProcessNames, sleep as realSleep } from './proc.mjs'
import { HARNESS_PROCESS_NAMES } from './adapters/index.mjs'
import { DEFAULTS } from './config.mjs'
import { clip, scrub } from './adapters/common.mjs'
import * as defaultWorkload from './workload/tasks.mjs'

// Process names of known assistants and harnesses. The count is recorded with the result
// as context. It does not gate the run (a desktop app can sit idle in the background);
// the meter and the local-activity check do.

const iso = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z')
const isPercent = w => (w.unit ?? 'percent') === 'percent'

/** Week number since the Unix epoch (weeks start on Thursday, 1970-01-01). Drives rotation. */
export function weekIndex(date) {
  return Math.floor(date.getTime() / (7 * 86_400_000))
}

export function rotate(list, by) {
  if (!list.length) return []
  const k = ((by % list.length) + list.length) % list.length
  return [...list.slice(k), ...list.slice(0, k)]
}

// Some harnesses show the meter only on a model response, so a reading sends one small
// request first (a meter probe). That request is own usage, and it raises every window by
// its share. Between two readings of the idle check the rise is the probe of the later
// reading, and the probe of the earlier one when the display trails. The idle check puts a
// rise of up to this many percentage points on each window down to those probes. An account
// can set another value with `idle.probe_allowance_pp`.
//
// The value is an assumption, not a measurement. A probe is one very small request, and one
// request of another session costs many times more. If a probe uses more than this, the run
// is skipped as not idle, so a wrong value never measures the wrong thing. The rule:
//   - With a probe, a window moved when it rose by one display step or more AND by more
//     than this allowance. On a display with a step of the allowance or less, a probe moves
//     the display at almost every reading, and the allowance decides. On a coarser display
//     one step still counts, as with no probe. A probe crosses a boundary of such a display
//     only now and then, and that costs one more quiet wait, not the run.
//   - A fall is never a probe: one step down counts as movement.
//   - The allowance is in percentage points. A window that counts something else gets none.
export const PROBE_ALLOWANCE_PP = DEFAULTS.idle.probe_allowance_pp

/** Does a reading come with a meter probe, a request that used plan allowance? */
export function paidProbe(m) {
  return m?.probeUnit != null && typeof m.probeUnit === 'object'
}

/**
 * Did any window move between two readings?
 * @param {{probeAllowancePp?: number}} [opts]  the rise that meter probes can explain
 */
function windowMoved(a, b, { probeAllowancePp = 0 } = {}) {
  for (const wb of b) {
    const wa = a.find(w => w.id === wb.id)
    if (!wa) continue
    const step = Math.max(wa.step_pp, wb.step_pp)
    const rise = wb.used_pp - wa.used_pp
    if (-rise >= step * 0.999) return true
    const allow = isPercent(wa) && isPercent(wb) ? probeAllowancePp : 0
    // The small margin keeps a rise equal to the allowance on the probe side of the line
    // when the subtraction is a hair off.
    if (rise >= step * 0.999 && rise > allow + step * 0.001) return true
  }
  return false
}

/**
 * The billing mode that a reading shows when it is not the plan, or null. A meter probe is a
 * model request like a unit, so its billing is held to the same rule as a unit. A failed
 * reading may name the billing of the login itself.
 */
export function readingBilling(m) {
  for (const b of [m?.billing, m?.probeUnit?.billing]) {
    if (typeof b === 'string' && b && b !== 'subscription' && b !== 'unknown') return b
  }
  return null
}

/** The text for a reading whose billing is not the plan. Only a probe's billing names the probe. */
export function billingDetail(m, billing) {
  if (m?.probeUnit?.billing === billing) return `a meter probe was billed as ${billing}, not to the subscription`
  return `the harness reports billing as ${billing}, not the subscription${m?.error ? `: ${m.error}` : ''}`
}

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,95}$/
const FLAG_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/

/**
 * Make every model id in a usage report fit the result format. A harness can print an id
 * the format does not allow (a bracketed suffix, a space). The tokens are kept under a
 * cleaned id, so that a finished run never fails validation over a name.
 */
export function cleanUsage(usageByModel) {
  if (!usageByModel || typeof usageByModel !== 'object') return { usage: usageByModel, changed: false }
  const out = {}
  let changed = false
  for (const [model, u] of Object.entries(usageByModel)) {
    let id = model
    if (!MODEL_ID_RE.test(id)) {
      id = String(model).replace(/[^A-Za-z0-9_.:/@+-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').replace(/-+$/, '').slice(0, 96) || 'unnamed-model'
      changed = true
    }
    if (out[id]) addUsage(out[id], u)
    else out[id] = addUsage(emptyUsage(), u)
  }
  return { usage: changed ? out : usageByModel, changed }
}

function unitEvent(at, role, cell, task, r, taskOk, extra = {}) {
  const e = {
    type: 'unit',
    at,
    role,
    cell: { model: cell.model, effort: cell.effort ?? null },
    task,
    duration_ms: Math.max(0, Math.round(r.duration_ms ?? 0)),
    ok: r.ok === true,
    usage_by_model: r.usage_by_model == null ? (role === 'desktop' ? null : {}) : cleanUsage(r.usage_by_model).usage,
  }
  if (taskOk != null) e.task_ok = taskOk
  // Files that were not in the work folder before the task. Some harnesses keep their own
  // state there, so the count is recorded and does not fail a task.
  if (Number.isInteger(extra.files_created)) e.files_created = extra.files_created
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
 * @param {object} deps.pricing        parsed data/pricing.json, passed to the analysis. The precision
 *                                     target and the stale-meter check use no price.
 * @param {string} deps.submitter
 * @param {string} deps.benchVersion
 * @param {'scheduled'|'manual'} [deps.kind]
 * @param {string} [deps.workRoot]     parent of the temporary work folders
 * @param {(ms:number)=>Promise<void>} [deps.sleep]
 * @param {()=>Date} [deps.now]
 * @param {(msg:string)=>void} [deps.log]
 * @param {object} [deps.workload]     { SUITE, getTask, prepareFixture, checkTask }
 * @param {()=>string[]|null} [deps.processNames]
 * @param {object[]} [deps.history]    earlier results of this account, for the stale-meter check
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
  // Set when a further reading could be billed to something other than the plan.
  let noFinal = false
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
  let movedBefore = new Map() // the same, as it stood when the budget count last restarted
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
      // The task list of one suite. The analysis needs it to tell a whole suite from a
      // cell that was cut short.
      workload: { suite: [...workload.SUITE] },
      events,
      flags: [...flags].sort(),
    }
    if (detail) result.status_detail = clip(scrub(detail))
    return result
  }

  // Flags an adapter set for the whole run (for example that billing was assumed, or that
  // the harness reports no tokens). Names that are not plain ids are dropped.
  const copyAdapterFlags = () => {
    for (const f of adapter.flags ?? []) if (typeof f === 'string' && FLAG_RE.test(f)) flags.add(f)
  }

  const finish = async (status, detail) => {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
    copyAdapterFlags()
    let result = build(status, detail)
    let problems = validateResult(result)
    if (problems.length) {
      // Never write a file that fails validation. The allowance is already spent, so keep
      // what does validate: drop the events that fail on their own, and say so.
      const first = problems[0]
      const keep = events.filter(e => validateResult({ ...result, status: 'error', events: [{ ...e, seq: 0 }] }).length === 0)
      if (keep.length < events.length) {
        events.length = 0
        events.push(...keep)
        flags.add('result_sanitized')
        result = build('error', `internal error: part of the result did not validate and was left out (${first})`)
        problems = validateResult(result)
      }
    }
    if (problems.length) {
      const err = new Error(`internal error: the result did not validate:\n  - ${problems.slice(0, 10).join('\n  - ')}`)
      err.result = result
      throw err
    }
    log(`finished: ${result.status}${result.status_detail ? ` (${result.status_detail})` : ''}`)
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
      // The runner's own note and the adapter's note are both kept.
      const n = [note, m.note].filter(Boolean).join('; ')
      if (n) e.note = clip(scrub(n))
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

  // The gates that every reading of the idle check must pass, not only the first one: the
  // billing rule, paid overage in use, and paid overage switched on. Returns the status and
  // the text that end the run before any unit, or null.
  function idleGate(m) {
    const billing = readingBilling(m)
    if (billing) return ['skipped_auth', billingDetail(m, billing)]
    if (!m.ok) return ['error', m.error ?? 'could not read the plan meter']
    if (m.overage === true) {
      flags.add('overage_in_use')
      return ['skipped_near_limit', 'paid overage is in use on this account']
    }
    // Paid overage that is switched on can bill money the moment a limit is reached, and a
    // harness in a non-interactive mode may not ask first. The run starts only if the owner
    // of the account accepts that in the configuration.
    if (m.overage_enabled === true) {
      flags.add('overage_enabled')
      if (account.allow_overage_enabled !== true) {
        return ['skipped_near_limit', 'paid overage is switched on for this account: turn it off in the settings of the vendor, or set "allow_overage_enabled": true on the account']
      }
    }
    return null
  }

  // The same gates for a reading during the run. Every flag a reading shows is kept. Returns
  // the stop the reading asks for, or null. After billing that is not the plan, or paid
  // overage in use, the run takes no final reading: its probe would be billed the same way.
  function runGate(m) {
    let stop = null
    const billing = readingBilling(m)
    if (billing) {
      flags.add('not_subscription_billing')
      noFinal = true
      stop = { status: 'error', detail: billingDetail(m, billing) }
    }
    if (m.overage === true) {
      flags.add('overage_in_use')
      noFinal = true
      stop ??= { status: 'near_limit', detail: 'paid overage came into use' }
    }
    if (m.overage_enabled === true) {
      flags.add('overage_enabled')
      if (account.allow_overage_enabled !== true) {
        stop ??= { status: 'near_limit', detail: 'paid overage was switched on during the run: turn it off in the settings of the vendor, or set "allow_overage_enabled": true on the account' }
      }
    }
    return stop
  }

  // Why the run must stop now, or null.
  function stopReason() {
    if (!lastWindows) return null
    const ignored = account.budget.ignore_windows ?? []
    for (const w of lastWindows) {
      // The limits are in percentage points. A window that counts something else (requests
      // left, for example) is recorded and has no percent budget.
      if (ignored.includes(w.id) || !isPercent(w)) continue
      if (w.used_pp >= account.budget.stop_at_used_pp) return { status: 'near_limit', detail: `window ${w.id} shows ${w.used_pp}% used` }
      const cap = account.budget.max_pp[w.kind]
      if (cap != null && (moved.get(w.id) ?? 0) - (movedBefore.get(w.id) ?? 0) >= cap - 1e-9) return { status: 'budget', detail: `budget reached on window ${w.id}` }
    }
    return null
  }

  // What earlier runs say one unit of work costs on each window, per cell. Used only to
  // notice a meter that has stopped following the work.
  let past = null
  try {
    const hs = (deps.history ?? [])
      .map(r => analyzeResult(r, pricing))
      .filter(a => usable(a) && a.account.plan === account.plan)
      .sort((a, b) => (a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : 0))
      .slice(-8)
    if (hs.length) past = poolSeries(hs, null)
  } catch {
    past = null
  }
  const workByCell = new Map() // cell key -> { cell, work, units }
  const suiteLength = Math.max(1, workload.SUITE.length)

  // The meter has stopped following the work when, by the rate of earlier runs, this run
  // has done several times the work that should have used the budget, and the display
  // still says the budget is not used.
  function staleReason() {
    if (!lastWindows || !baseline) return null
    const factor = account.budget.stale_meter_factor ?? 3
    const ignored = account.budget.ignore_windows ?? []
    if (past && factor > 0) {
      for (const w of lastWindows) {
        if (ignored.includes(w.id) || !isPercent(w)) continue
        const cap = account.budget.max_pp[w.kind]
        if (cap == null) continue
        let expected = 0
        for (const rec of workByCell.values()) {
          const row = past.find(x => sameCell(x, rec.cell))
          const e = row ? row.windows[w.id] : null
          if (!e || !e.slope) continue
          expected += e.slope.median * (e.axis === 'suites' ? rec.units / suiteLength : rec.work)
        }
        // The budget counts twice at most: once before the filler block and once inside it.
        if (expected >= factor * (2 * cap + 2 * w.step_pp) && (moved.get(w.id) ?? 0) < cap) {
          return { status: 'stale', detail: `window ${w.id} moved ${moved.get(w.id) ?? 0} points where earlier runs put this work at about ${expected.toFixed(1)}` }
        }
      }
    }
    // A display that has not moved on any window after many tasks ends the run.
    const limit = account.budget.max_units_without_movement ?? 30
    // That is a cap, not a fault: on a large plan a cheap model can run that many tasks
    // below one display step. What the run learned is an upper bound.
    if (unitsRun >= limit && ![...moved.values()].some(v => v > 0)) return { status: 'cap', flag: 'no_meter_movement', detail: `no window moved after ${unitsRun} tasks` }
    return null
  }

  await mkdir(path.join(workDir, 'meter'), { recursive: true })

  // 1. Login and billing.
  const pr = await adapter.probe()
  harnessVersion = pr.version ?? null
  if (adapter.envScrubbed === false) flags.add('env_not_scrubbed')
  copyAdapterFlags()
  if (!pr.ok) return finish('skipped_auth', pr.problems[0] ?? 'the harness is not ready')
  if (pr.billing && pr.billing !== 'subscription' && pr.billing !== 'unknown') return finish('skipped_auth', `billing mode is ${pr.billing}, not the subscription`)
  if (pr.billing !== 'subscription') {
    // The harness could not say what this login bills to. A run on an API key would spend
    // money and measure nothing, so the owner of the account has to accept the unknown.
    if (account.allow_billing_unknown !== true) {
      return finish('skipped_auth', 'the harness could not confirm that this login bills to the subscription: check the login, or set "allow_billing_unknown": true on the account')
    }
    flags.add('billing_unconfirmed')
  }

  // 2. Idle gate.
  const names = processNames()
  idleInfo.other_processes = names ? names.filter(n => HARNESS_PROCESS_NAMES.includes(n)).length : 0
  let first = await read('idle check')
  const firstGate = idleGate(first)
  if (firstGate) return finish(...firstGate)
  let idle = false
  if (deps.skipIdleCheck) {
    // Manual override for tests of the set-up. The result says so.
    flags.add('idle_check_skipped')
    idle = true
  }
  // One quiet wait is enough when nothing moved. After any movement, something used the
  // account a moment ago, and one quiet wait can be a pause in that use: two are needed.
  let quiet = 0
  let quietNeeded = 1
  while (!idle && idleInfo.attempts < account.idle.attempts) {
    idleInfo.attempts++
    log(`idle check ${idleInfo.attempts}: waiting ${account.idle.wait_seconds} s`)
    await sleep(account.idle.wait_seconds * 1000)
    const second = await read('idle check')
    const gate = idleGate(second)
    if (gate) return finish(...gate)
    // The rise that the meter probes of the two readings can explain is not outside use.
    const probed = paidProbe(first) || paidProbe(second)
    const meterMoved = windowMoved(first.windows, second.windows, { probeAllowancePp: probed ? (account.idle.probe_allowance_pp ?? PROBE_ALLOWANCE_PP) : 0 })
    const local = adapter.localActivity ? await adapter.localActivity(account.idle.recent_activity_minutes) : null
    if (!meterMoved && !(local && local.active)) {
      quiet++
      if (quiet >= quietNeeded) idle = true
    } else {
      quiet = 0
      quietNeeded = 2
      idleInfo.moved = idleInfo.moved || meterMoved
      if (local && local.active) flags.add('local_activity_seen')
    }
    first = second
  }
  if (!idle) return finish('skipped_not_idle', idleInfo.moved ? 'the plan meter moved while nothing was running' : 'another session on this machine used the same login recently')
  if (quietNeeded > 1) flags.add('idle_gate_saw_movement')
  baseline = lastWindows
  const early = stopReason()
  if (early) return finish('skipped_near_limit', early.detail)
  {
    const ignored = account.budget.ignore_windows ?? []
    const counted = baseline.filter(w => !ignored.includes(w.id) && isPercent(w))
    // Without a percent window the only limits left are the task count and the clock.
    if (!counted.length) flags.add('no_percent_window')
    // A budget below two display steps cannot bracket the rate from both sides.
    if (counted.some(w => account.budget.max_pp[w.kind] != null && account.budget.max_pp[w.kind] < 2 * w.step_pp - 1e-9)) flags.add('budget_below_two_steps')
  }

  // 3 and 4. Units.
  const week = weekIndex(started)
  const rotated = rotate(account.cells, week)
  let fillerCell = null
  if (account.filler === 'rotate') fillerCell = rotated[rotated.length - 1]
  else if (account.filler && typeof account.filler === 'object') fillerCell = { model: account.filler.model, effort: account.filler.effort ?? null }
  // The filler cell runs its suite last: its suite and the repeated tasks are then one block.
  const cells = fillerCell ? [...rotated.filter(c => !sameCell(c, fillerCell)), ...rotated.filter(c => sameCell(c, fillerCell))] : rotated
  const planned = []
  for (const cell of cells) for (let s = 0; s < account.suites_per_cell; s++) for (const task of workload.SUITE) planned.push({ role: 'suite', cell, task })

  const deadline = started.getTime() + account.budget.max_minutes * 60_000
  let unitsRun = 0
  let failuresInARow = 0
  let stop = null
  let suiteUnitsDone = 0

  async function runOne({ role, cell, task, boundary = false }) {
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
    let filesCreated = null
    if (r.ok) {
      const chk = await workload.checkTask(task, fx.dir, fx.before)
      taskOk = chk.task_ok
      filesCreated = chk.files_created
    }
    if (cleanUsage(r.usage_by_model).changed) flags.add('model_id_cleaned')
    push(unitEvent(stamp(), role, cell, task, r, taskOk, { files_created: filesCreated }))
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    unitsRun++
    {
      const key = `${cell.model}|${cell.effort ?? ''}`
      const rec = workByCell.get(key) ?? { cell, work: 0, units: 0 }
      rec.work += workUnitsOf(r.usage_by_model)
      rec.units += 1
      workByCell.set(key, rec)
    }
    failuresInARow = r.ok ? 0 : failuresInARow + 1
    if (r.billing && r.billing !== 'subscription' && r.billing !== 'unknown') {
      flags.add('not_subscription_billing')
      stop = { status: 'error', detail: `a unit was billed as ${r.billing}, not to the subscription` }
    } else if (r.overage === true) {
      flags.add('overage_in_use')
      noFinal = true
      stop = { status: 'near_limit', detail: 'paid overage came into use' }
    } else if (r.limited) {
      stop = { status: 'near_limit', detail: 'the harness reported that a limit was reached' }
    } else if (failuresInARow >= 3) {
      stop = { status: 'error', detail: `three units failed in a row: ${r.error ?? 'unknown error'}` }
    }
    // Read the meter after this unit, or after every Nth unit where the account asks for
    // fewer meter requests. A unit that raised a stop condition is always followed by a
    // reading, and so is the last unit of a cell: without a reading there, the work of two
    // cells could not be told apart.
    const every = Math.max(1, account.meter.every_units ?? 1)
    if (stop || boundary || unitsRun % every === 0) {
      await sleep(account.meter.settle_seconds * 1000)
      const m = await read()
      const gate = runGate(m)
      // A billing stop replaces any stop that is not an error.
      if (gate?.status === 'error' && stop?.status !== 'error') stop = gate
      if (!m.ok && !stop) stop = { status: 'error', detail: m.error ?? 'could not read the plan meter' }
      if (gate && !stop) stop = gate
    }
    if (!stop) stop = stopReason()
    if (!stop) stop = staleReason()
    if (stop && stop.status === 'stale') flags.add('meter_stale')
    if (stop && stop.flag) flags.add(stop.flag)
    if (!stop && unitsRun >= account.budget.max_units) stop = { status: 'cap', detail: 'unit cap reached' }
    if (!stop && now().getTime() >= deadline) stop = { status: 'cap', detail: 'time cap reached' }
  }

  for (const [i, u] of planned.entries()) {
    const next = planned[i + 1] ?? (fillerCell ? { cell: fillerCell } : null)
    // The filler cell's block starts here: its budget counts from this point.
    if (fillerCell && sameCell(u.cell, fillerCell) && (i === 0 || !sameCell(planned[i - 1].cell, fillerCell))) movedBefore = new Map(moved)
    const before = unitsRun
    await runOne({ ...u, boundary: !next || !sameCell(next.cell, u.cell) })
    suiteUnitsDone += unitsRun - before
    if (stop) break
  }
  // "ok" means every planned suite unit ran. A run cut short by a budget is "partial".
  const suitesComplete = suiteUnitsDone >= planned.length

  if (!stop && fillerCell) {
    // With no suite of its own before it, the filler block starts here.
    if (!planned.some(u => sameCell(u.cell, fillerCell))) movedBefore = new Map(moved)
    let i = 0
    while (!stop) {
      // The rate of the filler cell on the main window, from this run alone. No price is
      // read, so the rule is the same for every vendor. On the work-unit axis, the run
      // stops on the precision target only after two complete suites, so that the spread
      // between suites is measured. A task that keeps failing never completes a suite. So a
      // task with two good tries or two failed ones counts as done: more tries of a task
      // that failed twice would not measure that spread either.
      const analyzed = analyzeResult(build('partial'), pricing)
      const e = mainEstimate(analyzed, fillerCell)
      const fillerState = analyzed.cells.find(x => sameCell(x, fillerCell))
      const tries = (t, ok) => events.filter(x => x.type === 'unit' && x.role !== 'meter_probe' && x.task === t && x.ok === ok && sameCell(x.cell, fillerCell)).length
      const hasSuiteVariance =
        !fillerState ||
        fillerState.axis !== 'work_units' ||
        fillerState.suites_complete >= 2 ||
        workload.SUITE.every(t => tries(t, true) >= 2 || tries(t, false) >= 2)
      if (e && e.status === 'estimate' && hasSuiteVariance && e.rel_half_width <= account.budget.target_rel_half_width) {
        stop = { status: 'target', detail: 'precision target reached' }
        break
      }
      if (e && e.status === 'inconsistent') {
        // Something other than this run moved the meter, or the meter trails by more than
        // the waits allow. More work would spend allowance on readings that fit no rate.
        stop = { status: 'inconsistent', detail: `the readings of window ${e.window_id} fit no single rate` }
        break
      }
      await runOne({ role: 'filler', cell: fillerCell, task: workload.SUITE[i % workload.SUITE.length] })
      i++
    }
  }

  // 5. One more reading after a longer wait, so that a meter that trails the usage has
  //    time to show all of this run's work. Not after an error, and not when the probe of
  //    that reading could be billed as paid overage or outside the plan.
  if ((!stop || stop.status !== 'error') && !noFinal) {
    await sleep(account.meter.final_wait_seconds * 1000)
    // Nothing is left to stop, but the flags of this reading are kept.
    runGate(await read('final'))
  }

  const meters = events.filter(e => e.type === 'meter').length
  const units = events.filter(e => e.type === 'unit' && e.role !== 'meter_probe').length
  if (events.some(e => e.type === 'unit' && e.role !== 'meter_probe' && !e.ok)) flags.add('unit_failed')
  if (events.some(e => e.type === 'unit' && e.task_ok === false)) flags.add('task_not_completed')
  const detail = stop ? stop.detail : 'all planned units ran'
  if (stop && stop.status === 'error') return finish(meters >= 2 && units >= 1 ? 'partial' : 'error', detail)
  if (meters < 2 || units < 1) return finish('error', detail)
  return finish(suitesComplete && !(stop && stop.status === 'stale') ? 'ok' : 'partial', detail)
}
