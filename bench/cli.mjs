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
import { readFile, readdir, writeFile, mkdir, rm, stat } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { loadConfig } from './config.mjs'
import { loadAdapter } from './adapters/index.mjs'
import { runAccount } from './runner.mjs'
import { runBracket } from './bracket.mjs'
import { writeResult, publish } from './publish.mjs'
import { validateResult, validatePricing, validatePlans } from '../shared/schema.mjs'
import { analyzeResult } from '../shared/analyze.mjs'
import { workloadFingerprint, SUITE } from './workload/tasks.mjs'
import { sleep } from './proc.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOCK = path.join(os.tmpdir(), 'llm-sub-bench.lock')

const log = msg => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`)

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

async function benchVersion() {
  const pkg = await readJson(path.join(REPO, 'package.json'))
  return `${pkg.version}+${await workloadFingerprint()}`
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

// One benchmark at a time per machine: two runs on one account would spoil each other.
async function withLock(fn) {
  try {
    const pid = Number((await readFile(LOCK, 'utf8')).trim())
    let alive = false
    try {
      process.kill(pid, 0)
      alive = true
    } catch (e) {
      alive = e.code === 'EPERM'
    }
    const age = Date.now() - (await stat(LOCK)).mtimeMs
    if (alive && age < 12 * 3600_000) throw new Error(`another benchmark run is active (process ${pid}). Remove ${LOCK} if that is wrong.`)
  } catch (e) {
    if (e.code !== 'ENOENT' && !/ENOENT/.test(String(e.message)) && /another benchmark/.test(e.message)) throw e
  }
  await writeFile(LOCK, String(process.pid))
  try {
    return await fn()
  } finally {
    await rm(LOCK, { force: true })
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

async function cmdDoctor(config, values) {
  let bad = 0
  for (const account of pickAccounts(config, values)) {
    console.log(`\nAccount ${account.id} (${account.adapter}, plan ${account.plan})`)
    let adapter
    try {
      adapter = await adapterFor(account, config)
    } catch (e) {
      console.log(`  FAIL  ${e.message}`)
      bad++
      continue
    }
    const pr = await adapter.probe()
    console.log(`  harness version   ${pr.version ?? 'unknown'}`)
    console.log(`  billing mode      ${pr.billing}`)
    for (const [k, v] of Object.entries(pr.info ?? {})) console.log(`  ${k.padEnd(17)} ${v}`)
    for (const p of pr.problems) console.log(`  PROBLEM  ${p}`)
    if (!pr.ok) {
      bad++
      continue
    }
    const m = await adapter.readMeter()
    if (!m.ok) {
      console.log(`  FAIL  could not read the plan meter: ${m.error}`)
      bad++
      continue
    }
    console.log(`  meter source      ${m.source}${m.free ? ' (costs nothing)' : ' (each reading costs one very small request)'}`)
    if (m.note) console.log(`  note              ${m.note}`)
    printWindows(m.windows)
    if (m.overage === true) console.log('  PROBLEM  paid overage is in use: runs will be skipped until it is off or the window resets')
    if (m.overage_enabled === true) {
      if (a.allow_overage_enabled === true) console.log('  WARNING  paid overage is switched on, and "allow_overage_enabled" accepts that: a run can bill money past a limit')
      else {
        console.log('  PROBLEM  paid overage is switched on: runs will be skipped. Turn it off in the settings of the vendor, or set "allow_overage_enabled": true on the account')
        bad++
      }
    }
    if (adapter.localActivity) {
      const la = await adapter.localActivity(account.idle.recent_activity_minutes)
      console.log(`  local sessions    ${la.active ? 'ACTIVE in the last minutes (a run would wait)' : `quiet (last activity ${la.minutes_since_last ?? 'never'} min ago)`}`)
    }
    const coarse = m.windows.filter(w => !w.scope && w.step_pp >= 1)
    if (coarse.length) {
      console.log(`  note              ${coarse.map(w => w.id).join(', ')} read in whole percent: one run gives a wide range, and the weekly pooled figure tightens over several weeks`)
    }
  }
  return bad ? 1 : 0
}

async function cmdMeter(config, values) {
  for (const account of pickAccounts(config, values)) {
    const adapter = await adapterFor(account, config)
    const m = await adapter.readMeter()
    console.log(`${account.id}: ${m.ok ? m.source : `FAILED (${m.error})`}`)
    if (m.ok) printWindows(m.windows)
  }
  return 0
}

async function cmdSample(config, values) {
  const [account] = pickAccounts(config, values)
  const adapter = await adapterFor(account, config)
  const every = Number(values.every ?? 60)
  const count = Number(values.count ?? 10)
  console.log(`Reading the meter of ${account.id} ${count} times, ${every} s apart. No workload runs.`)
  for (let i = 0; i < count; i++) {
    const m = await adapter.readMeter()
    const line = m.ok ? m.windows.map(w => `${w.id}=${w.used_pp}`).join('  ') : `FAILED (${m.error})`
    console.log(`${new Date().toISOString()}  ${line}`)
    if (i < count - 1) await sleep(every * 1000)
  }
  return 0
}

function summarizeRun(result, pricing) {
  const a = analyzeResult(result, pricing)
  console.log(`\n${result.account.id}: ${result.status}${result.status_detail ? ` (${result.status_detail})` : ''}`)
  if (a.n_units) console.log(`  own usage: ${a.cost.tokens} tokens, $${a.cost.usd.toFixed(4)} at API list price${a.cost.complete ? '' : ' (incomplete: a model has no price entry)'}`)
  for (const w of Object.values(a.windows)) {
    const c = w.usd_per_pp
    const range = w.bounded ? `$${c.lo.toFixed(4)} to $${c.hi.toFixed(4)} per point` : c.lo ? `at least $${c.lo.toFixed(4)} per point` : 'no bound yet'
    console.log(`  ${w.id.padEnd(24)} ${w.start_pp} -> ${w.end_pp}%   ${range}${w.consistent ? '' : '   INCONSISTENT'}`)
  }
  if (a.flags.length) console.log(`  flags: ${a.flags.join(', ')}`)
}

// What a run would do, with no harness started and nothing spent.
function printPlan(accounts, config, values) {
  for (const a of accounts) {
    const suiteUnits = a.cells.length * SUITE.length * a.suites_per_cell
    const filler = a.filler === 'none' ? 'none' : a.filler === 'rotate' ? 'one cell, a different one each week' : `${a.filler.model}${a.filler.effort ? ` at ${a.filler.effort}` : ''}`
    const caps = Object.entries(a.budget.max_pp).map(([k, v]) => `${k} ${v}`).join(', ')
    console.log(`\n${a.id}  (adapter ${a.adapter}, plan ${a.plan})`)
    console.log(`  cells             ${a.cells.map(c => `${c.model}${c.effort ? `/${c.effort}` : ''}`).join(', ')}`)
    console.log(`  tasks per suite   ${SUITE.join(', ')}`)
    console.log(`  suite tasks       ${suiteUnits} (${a.cells.length} cell${a.cells.length === 1 ? '' : 's'} x ${SUITE.length} tasks x ${a.suites_per_cell})`)
    console.log(`  repeated tasks    ${filler}; until the meter steps twice, the precision target or a budget`)
    console.log(`  budget (points)   ${caps}`)
    console.log(`  hard stops        any window at ${a.budget.stop_at_used_pp}% used, ${a.budget.max_units} tasks, ${a.budget.max_minutes} minutes`)
    console.log(`  idle check        ${a.idle.attempts} x ${a.idle.wait_seconds} s before the first task`)
    const rel = path.relative(REPO, config.results_dir)
    const where = rel.startsWith('..') || path.isAbsolute(rel) ? config.results_dir : rel
    console.log(`  result file       ${path.join(where, config.submitter)}${path.sep}...${config.git.publish && !values['no-publish'] ? ', then commit and push' : ' (not pushed)'}`)
  }
  console.log('\nDry run: no program was started and no allowance was used. `doctor` checks the logins.')
}

async function cmdRun(config, values) {
  const pricing = await readJson(path.join(REPO, 'data', 'pricing.json'))
  const version = await benchVersion()
  if (!values.all && !values.account?.length) throw new Error('say which accounts to run: --all, or --account <id> (can repeat)')
  let accounts = pickAccounts(config, values)
  if (values.scheduled) {
    // An account marked "unattended": false runs only when a person starts it.
    const held = accounts.filter(a => a.unattended === false)
    for (const a of held) log(`account ${a.id}: not run by the scheduler ("unattended" is false). Start it by hand: node bench/cli.mjs run --account ${a.id}`)
    accounts = accounts.filter(a => a.unattended !== false)
  }
  if (values['dry-run']) {
    printPlan(accounts, config, values)
    return 0
  }
  const files = []
  let failed = 0
  await withLock(async () => {
    for (const account of accounts) {
      log(`account ${account.id}: start`)
      let result
      try {
        const adapter = await adapterFor(account, config)
        const acct = values['skip-idle-check'] ? { ...account, idle: { ...account.idle, wait_seconds: 0, attempts: 1 } } : account
        result = await runAccount(acct, {
          adapter,
          pricing,
          submitter: config.submitter,
          benchVersion: version,
          kind: values.scheduled ? 'scheduled' : 'manual',
          log,
          skipIdleCheck: !!values['skip-idle-check'],
        })
      } catch (e) {
        failed++
        console.error(`account ${account.id}: ${e.message}`)
        continue
      }
      summarizeRun(result, pricing)
      if (values['no-save']) continue
      files.push(await writeResult(config.results_dir, result))
      log(`wrote ${path.relative(REPO, files[files.length - 1])}`)
    }
  })
  if (files.length && config.git.publish && !values['no-publish']) {
    const r = await publish(REPO, files, { remote: config.git.remote, branch: config.git.branch, message: `results: ${files.length} run${files.length > 1 ? 's' : ''} from ${config.submitter}` })
    log(r.ok ? r.detail : `NOT PUBLISHED: ${r.detail}`)
    if (!r.ok) failed++
  }
  return failed ? 1 : 0
}

async function cmdBracket(config, values) {
  const [account] = pickAccounts(config, values)
  if (!values.account?.length) throw new Error('bracket needs --account <id>')
  if (values['dry-run']) throw new Error('bracket has no dry run. Use --no-save to measure without writing a result file')
  const pricing = await readJson(path.join(REPO, 'data', 'pricing.json'))
  const adapter = await adapterFor(account, config)
  const result = await withLock(async () =>
    runBracket(account, {
      adapter,
      submitter: config.submitter,
      benchVersion: await benchVersion(),
      workDir: config.work_dir ?? path.join(os.homedir(), '.llm-sub-bench'),
      task: values.task ?? 'bugfix',
      surfaceAdapter: values.surface ?? account.desktop?.adapter ?? `${account.adapter}-desktop`,
      model: values.model ?? account.desktop?.model ?? 'app-default',
      effort: values.effort ?? account.desktop?.effort ?? null,
      waitMinutes: Number(values['wait-minutes'] ?? account.desktop?.wait_minutes ?? 30),
      interactive: !!values.interactive,
      log,
    }),
  )
  summarizeRun(result, pricing)
  if (values['no-save']) return 0
  const file = await writeResult(config.results_dir, result)
  log(`wrote ${path.relative(REPO, file)}`)
  if (config.git.publish && !values['no-publish']) {
    const r = await publish(REPO, [file], { remote: config.git.remote, branch: config.git.branch, message: `results: desktop run from ${config.submitter}` })
    log(r.ok ? r.detail : `NOT PUBLISHED: ${r.detail}`)
  }
  return 0
}

/** Validate every data file. Used by CI and before publishing. */
export async function validateAll(repo = REPO, onlyFiles = null) {
  const problems = []
  const pricing = await readJson(path.join(repo, 'data', 'pricing.json'))
  const plans = await readJson(path.join(repo, 'data', 'plans.json'))
  for (const p of validatePricing(pricing)) problems.push(`data/pricing.json ${p}`)
  for (const p of validatePlans(plans)) problems.push(`data/plans.json ${p}`)
  const files = onlyFiles ?? (await listJson(path.join(repo, 'data', 'results')))
  const ids = new Map()
  for (const f of files) {
    const rel = path.relative(repo, f).split(path.sep).join('/')
    let r
    try {
      r = await readJson(f)
    } catch (e) {
      problems.push(`${rel}: not valid JSON (${e.message})`)
      continue
    }
    for (const p of validateResult(r)) problems.push(`${rel} ${p}`)
    if (r && r.run_id) {
      if (ids.has(r.run_id)) problems.push(`${rel}: run_id is also used by ${ids.get(r.run_id)}`)
      ids.set(r.run_id, rel)
      // The folder names must match the content, so nobody can file a run under another name.
      const want = `data/results/${r.submitter}/${r.account?.id}/${r.run_id}.json`
      if (!onlyFiles && rel !== want) problems.push(`${rel}: expected at ${want}`)
    }
  }
  return { problems, n: files.length }
}

async function cmdValidate(values, positionals) {
  const only = positionals.length ? positionals.map(p => path.resolve(p)) : null
  const { problems, n } = await validateAll(REPO, only)
  for (const p of problems) console.error(p)
  console.log(problems.length ? `${problems.length} problem(s) in the data files` : `OK: pricing, plans and ${n} result file(s) are valid`)
  return problems.length ? 1 : 0
}

const HELP = `Usage: node bench/cli.mjs <command> [options]

Commands
  doctor   [--account <id>]              check logins, billing mode and meter access
  meter    [--account <id>]              print the current plan meter
  run      --all | --account <id>        run the benchmark and publish result files
           [--scheduled] [--no-publish] [--no-save] [--skip-idle-check]
           --dry-run                     print what a run would do; start nothing, use no allowance
  sample   --account <id> [--every 60] [--count 10]
  bracket  --account <id> [--task bugfix] [--wait-minutes 30] [--interactive] [--no-save]
           [--surface <adapter id>] [--model <label>] [--effort <label>]
  validate [files...]                    check data/pricing.json, data/plans.json and results

Options
  --config <file>   configuration file (default: bench.config.json in the repository)
  --no-publish      write the result file, do not commit or push it
  --no-save         do the work and print the summary, write no result file (uses allowance)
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
