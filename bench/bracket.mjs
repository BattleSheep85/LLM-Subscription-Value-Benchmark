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

import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { readdir, stat } from 'node:fs/promises'
import { SCHEMA_VERSION, PROTOCOL_VERSION, validateResult } from '../shared/schema.mjs'
import { sleep as realSleep } from './proc.mjs'
import { clip, scrub } from './adapters/common.mjs'
import { unitEvent, windowMoved, iso } from './runner.mjs'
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
    if (problems.length) throw new Error(`internal error: the result did not validate:\n  - ${problems.slice(0, 10).join('\n  - ')}`)
    return result
  }

  async function read(note) {
    const m = await adapter.readMeter()
    const at = stamp()
    if (m.probeUnit) push(unitEvent(at, 'meter_probe', m.probeUnit.cell, 'meter_probe', m.probeUnit, null))
    if (m.ok) {
      const e = { type: 'meter', at, windows: m.windows, source: m.source }
      if (m.free) e.free = true
      if (note ?? m.note) e.note = clip(note ?? m.note)
      push(e)
    }
    return m
  }

  const pr = await adapter.probe()
  if (!pr.ok) return finish('skipped_auth', pr.problems[0] ?? 'the harness is not ready')
  // Same rule as a command-line run: stop when the login is shown to bill something else.
  if (pr.billing && pr.billing !== 'subscription' && pr.billing !== 'unknown') return finish('skipped_auth', `billing mode is ${pr.billing}, not the subscription`)

  const t = workload.getTask(task)
  const dir = path.join(deps.workDir ?? path.join(os.homedir(), '.llm-sub-bench'), 'desktop', account.id, task)
  const fx = await workload.prepareFixture(task, dir)
  const preparedAt = await newestChange(dir)

  // Idle gate, as for a command-line run.
  let first = await read('idle check')
  if (!first.ok) return finish('error', first.error ?? 'could not read the plan meter')
  let idle = false
  while (idleInfo.attempts < account.idle.attempts) {
    idleInfo.attempts++
    log(`idle check ${idleInfo.attempts}: waiting ${account.idle.wait_seconds} s`)
    await sleep(account.idle.wait_seconds * 1000)
    const second = await read('idle check')
    if (!second.ok) return finish('error', second.error ?? 'could not read the plan meter')
    if (!windowMoved(first.windows, second.windows)) {
      idle = true
      break
    }
    idleInfo.moved = true
    first = second
  }
  if (!idle) return finish('skipped_not_idle', 'the plan meter moved while nothing was running')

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
    await read('final')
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
  await read()
  await sleep(account.meter.final_wait_seconds * 1000)
  await read('final')
  return finish('ok', null)
}
