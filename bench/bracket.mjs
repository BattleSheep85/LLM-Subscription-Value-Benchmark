// Desktop comparison ("bracket" mode).
//
// A desktop app cannot be driven from a script without automating its user interface, and
// this project does not do that. So the measurement brackets the app's own run:
//
//   1. Prepare the same fixture folder the command-line units use, at a fixed path.
//   2. Read the plan meter (through the command-line harness of the same account).
//   3. The app runs the task: the owner starts it, or the app's own scheduler does.
//   4. Wait until the session goes quiet, then read the meter again.
//
// The result is a run of kind "desktop_bracket" with one unit of role "desktop". Where the
// app writes session transcripts that the harness's adapter can read, the unit carries
// token counts. Where it does not, the unit records meter movement only.
//
// Before the task starts, the same gates apply as for a command-line run (bench/runner.mjs,
// steps 1 and 2): the billing rule, paid overage in use or switched on, the idle check with
// local activity, and the "stop at this much used" limit. Every reading of the idle check
// must pass them. The statuses, texts and flags are the same. A bracket has no points
// budget: it measures one task, and budget.max_pp does not apply to it.
//
// After the task, a reading whose meter probe was billed to something other than the plan,
// that shows paid overage in use, or that shows paid overage switched on where the account
// does not accept it, ends the run with no final reading.

import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { readdir, stat } from 'node:fs/promises'
import { SCHEMA_VERSION, PROTOCOL_VERSION, validateResult } from '../shared/schema.mjs'
import { sleep as realSleep } from './proc.mjs'
import { clip, scrub } from './adapters/common.mjs'
import { unitEvent, windowMoved, iso, paidProbe, readingBilling, billingDetail, PROBE_ALLOWANCE_PP } from './runner.mjs'
import * as defaultWorkload from './workload/tasks.mjs'

async function newestChange(dir) {
  let newest = 0
  const walk = async d => {
    let entries
    try {
      entries = await readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(d, e.name)
      if (e.isDirectory()) await walk(full)
      else {
        try {
          newest = Math.max(newest, (await stat(full)).mtimeMs)
        } catch {
          /* gone */
        }
      }
    }
  }
  await walk(dir)
  return newest
}

function waitForEnter() {
  return new Promise(resolve => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    rl.question('Press Enter when the desktop app has finished the task. ', () => {
      rl.close()
      resolve()
    })
  })
}

export async function runBracket(account, deps) {
  const { adapter, submitter, benchVersion, task, surfaceAdapter, model, effort } = deps
  const sleep = deps.sleep ?? realSleep
  const now = deps.now ?? (() => new Date())
  const log = deps.log ?? (() => {})
  const workload = deps.workload ?? defaultWorkload
  const quietMs = (deps.quietSeconds ?? 90) * 1000
  const pollMs = (deps.pollSeconds ?? 10) * 1000

  const started = now()
  const runId = `${iso(started).replace(/[-:]/g, '')}-${account.id}-desktop`.replace(/[^A-Za-z0-9_.-]/g, '-')
  const events = []
  const flags = new Set()
  let seq = 0
  let lastAt = iso(started)
  const stamp = () => {
    const t = iso(now())
    lastAt = t > lastAt ? t : lastAt
    return lastAt
  }
  const push = e => events.push({ seq: seq++, ...e })
  const idleInfo = { wait_seconds: account.idle.wait_seconds, moved: false, other_processes: 0, attempts: 0 }
  let version = null
  const isPercent = w => (w.unit ?? 'percent') === 'percent'

  const finish = (status, detail) => {
    const result = {
      schema_version: SCHEMA_VERSION,
      protocol_version: PROTOCOL_VERSION,
      run_id: runId,
      kind: 'desktop_bracket',
      status,
      submitter,
      account: { id: account.id, plan: account.plan, vendor: adapter.vendor },
      harness: { adapter: surfaceAdapter, surface: 'desktop', version, os: process.platform, bench_version: benchVersion },
      started_at: iso(started),
      finished_at: stamp(),
      idle_check: idleInfo,
      events,
      flags: [...flags].sort(),
      notes: `Meter read through the ${adapter.id} command-line harness of the same account.`,
    }
    if (detail) result.status_detail = clip(scrub(detail))
    const problems = validateResult(result)
    if (problems.length) {
      // Never hand out a result that fails validation. The caller keeps it outside the
      // results folder, because the measurement may have used plan allowance.
      const err = new Error(`internal error: the result did not validate:\n  - ${problems.slice(0, 10).join('\n  - ')}`)
      err.result = result
      throw err
    }
    return result
  }

  async function read(note) {
    const m = await adapter.readMeter()
    const at = stamp()
    if (m.probeUnit) push(unitEvent(at, 'meter_probe', m.probeUnit.cell, 'meter_probe', m.probeUnit, null))
    if (m.ok) {
      const e = { type: 'meter', at, windows: m.windows, source: m.source }
      if (m.free) e.free = true
      const text = [note, m.note].filter(Boolean).join('; ')
      if (text) e.note = clip(scrub(text))
      push(e)
    }
    // Paid overage that comes into use is recorded whenever a reading shows it.
    if (m.overage === true) flags.add('overage_in_use')
    return m
  }

  // 1. Login and billing, as for a command-line run.
  const pr = await adapter.probe()
  version = pr.version ?? null
  if (adapter.envScrubbed === false) flags.add('env_not_scrubbed')
  // Flags an adapter set for the whole run. Names that are not plain ids are dropped.
  for (const f of adapter.flags ?? []) if (typeof f === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(f)) flags.add(f)
  if (!pr.ok) return finish('skipped_auth', pr.problems[0] ?? 'the harness is not ready')
  if (pr.billing && pr.billing !== 'subscription' && pr.billing !== 'unknown') return finish('skipped_auth', `billing mode is ${pr.billing}, not the subscription`)
  if (pr.billing !== 'subscription') {
    // The harness could not say what this login bills to. The owner of the account has to
    // accept the unknown, as for a command-line run.
    if (account.allow_billing_unknown !== true) {
      return finish('skipped_auth', 'the harness could not confirm that this login bills to the subscription: check the login, or set "allow_billing_unknown": true on the account')
    }
    flags.add('billing_unconfirmed')
  }

  const t = workload.getTask(task)
  const dir = path.join(deps.workDir ?? path.join(os.homedir(), '.llm-sub-bench'), 'desktop', account.id, task)
  const fx = await workload.prepareFixture(task, dir)
  const preparedAt = await newestChange(dir)

  // The gates that every reading of the idle check must pass, as in the runner. Returns the
  // status and the text that end the run before the task, or null.
  const idleGate = m => {
    const billing = readingBilling(m)
    if (billing) return ['skipped_auth', billingDetail(m, billing)]
    if (!m.ok) return ['error', m.error ?? 'could not read the plan meter']
    if (m.overage === true) return ['skipped_near_limit', 'paid overage is in use on this account']
    // Paid overage that is switched on can bill money the moment a limit is reached. The
    // desktop task starts only if the owner of the account accepts that in the configuration.
    if (m.overage_enabled === true) {
      flags.add('overage_enabled')
      if (account.allow_overage_enabled !== true) {
        return ['skipped_near_limit', 'paid overage is switched on for this account: turn it off in the settings of the vendor, or set "allow_overage_enabled": true on the account']
      }
    }
    return null
  }

  // The same gates for a reading after the task starts, as in the runner. Every flag the
  // reading shows is kept. Returns the text that makes the run partial, or null. After
  // billing that is not the plan, or paid overage in use, `noFinal` is set: a further reading
  // would send one more probe, billed the same way.
  let noFinal = false
  const afterGate = m => {
    let detail = null
    const billing = readingBilling(m)
    if (billing) {
      flags.add('not_subscription_billing')
      noFinal = true
      detail = billingDetail(m, billing)
    }
    if (m.overage === true) {
      flags.add('overage_in_use')
      noFinal = true
      detail ??= 'paid overage came into use'
    }
    if (m.overage_enabled === true) {
      flags.add('overage_enabled')
      if (account.allow_overage_enabled !== true) {
        detail ??= 'paid overage was switched on during the run: turn it off in the settings of the vendor, or set "allow_overage_enabled": true on the account'
      }
    }
    return detail
  }

  // 2. Idle gate, as for a command-line run.
  let first = await read('idle check')
  const firstGate = idleGate(first)
  if (firstGate) return finish(...firstGate)
  // One quiet wait is enough when nothing moved. After any movement two are needed.
  let idle = false
  let quiet = 0
  let quietNeeded = 1
  let last = first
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
    last = second
  }
  if (!idle) return finish('skipped_not_idle', idleInfo.moved ? 'the plan meter moved while nothing was running' : 'another session on this machine used the same login recently')
  if (quietNeeded > 1) flags.add('idle_gate_saw_movement')
  // Never start when a window is close to its limit. Windows that count something other
  // than percent, and windows the account ignores, are left out, as in the runner.
  {
    const ignored = account.budget.ignore_windows ?? []
    const near = last.windows.find(w => !ignored.includes(w.id) && isPercent(w) && w.used_pp >= account.budget.stop_at_used_pp)
    if (near) return finish('skipped_near_limit', `window ${near.id} shows ${near.used_pp}% used`)
  }

  const t0 = now().getTime()
  log(`Ready. Run this task in the desktop app's agent mode, in the folder:\n    ${dir}\n  Prompt:\n    ${t.prompt}`)

  // Wait for the app's session to appear and then to go quiet.
  const deadline = t0 + (deps.waitMinutes ?? 30) * 60_000
  let seen = false
  let lastActivity = null
  let session = null
  if (deps.interactive) {
    await (deps.waitForEnter ?? waitForEnter)()
    seen = true
    lastActivity = now().getTime()
    if (adapter.desktopSessions) session = await adapter.desktopSessions(dir, t0)
  } else {
    while (now().getTime() < deadline) {
      await sleep(pollMs)
      if (adapter.desktopSessions) {
        session = await adapter.desktopSessions(dir, t0)
        if (session.found) {
          seen = true
          lastActivity = session.lastActivityMs
        }
      }
      const changed = await newestChange(dir)
      if (changed > preparedAt + 500) {
        seen = true
        lastActivity = Math.max(lastActivity ?? 0, changed)
      }
      if (seen && now().getTime() - lastActivity >= quietMs) break
    }
  }
  if (!seen) {
    // No task ran, so the last reading of the idle check passed every gate.
    afterGate(await read('final'))
    return finish('error', 'no desktop session ran in the work folder before the wait ended')
  }

  const check = await workload.checkTask(task, dir, fx.before)
  const usage = session && session.found ? session.usage_by_model : null
  if (!usage) flags.add('no_token_report')
  push(
    unitEvent(stamp(), 'desktop', { model, effort }, task, {
      ok: true,
      duration_ms: Math.max(0, (lastActivity ?? now().getTime()) - t0),
      usage_by_model: usage,
      turns: session && session.found ? session.requests : null,
      // Fail closed: the meter reading goes through the command-line harness, and nothing
      // here shows how the desktop app itself was billed.
      billing: 'unknown',
    }, check.task_ok),
  )
  await sleep(account.meter.settle_seconds * 1000)
  const stopped = afterGate(await read())
  if (stopped && noFinal) return finish('partial', stopped)
  await sleep(account.meter.final_wait_seconds * 1000)
  // Nothing is left to stop, but the flags of this reading are kept, as in the runner.
  afterGate(await read('final'))
  if (stopped) return finish('partial', stopped)
  return finish('ok', null)
}
