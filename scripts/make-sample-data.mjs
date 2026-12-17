#!/usr/bin/env node
// Writes SAMPLE result files, so that the site can be looked at before real runs exist.
//
// usage: node scripts/make-sample-data.mjs [--out <dir>] [--weeks 10] [--end 2026-11-30] [--seed 7]
//
// The output folder gets pricing.json, plans.json, sample.json and results/**. Build a
// preview from it with
//   node scripts/build-site.mjs --data <dir> --out _site
// The site build sees sample.json and the note in each result, and puts a sample banner
// on every page.
//
// Every vendor, plan, model and price here is invented. No real vendor or model appears,
// so the sample shows no real product in a good or a bad light. The runs go through the
// real runner (bench/runner.mjs) and the real desktop bracket (bench/bracket.mjs), with
// the simulated adapter of the tests (tests/fakes/sim-adapter.mjs) and a clock that only
// moves when the runner waits. Nothing here contacts a vendor.
//
// The simulated meter has a known truth. Each model of each account uses a fixed number
// of points of the main window per suite (SAMPLE_ACCOUNTS below), with no relation to any
// price. So the figures on a sample page can be checked against truePpPerSuite().
//
// What the sample covers, and where:
//   two plans of one vendor with a tier claim     sample-a: Basic and Plus (claims: weekly and session)
//   a vendor with no price row                    sample-c (no model of it is in pricing.json)
//   a plan with no row in plans.json              sample-c/team
//   a change of rate                              b-standard, from week 6 on
//   a cell with an upper bound only               a-plus, model a-small (one suite a run, far below a display step)
//   a cell that is not in the latest run          b-standard, model b-large (not run after week 4)
//   a desktop series with a surface check         a-basic, desktop, against a-basic on the command line
//   windows that are scoped to a group of models  c-one
//   runs with flags, and skipped runs             the `events` of each account below
//
// This script refuses to write under data/ of this repository.

import os from 'node:os'
import path from 'node:path'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { runAccount } from '../bench/runner.mjs'
import { runBracket } from '../bench/bracket.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { validateResult, validatePlans, validatePricing } from '../shared/schema.mjs'
import { emptyUsage } from '../shared/cost.mjs'
import { workUnitsOf } from '../shared/analyze.mjs'
import { createSimAdapter, simWorkload, fakeClock } from '../tests/fakes/sim-adapter.mjs'
import { SAMPLE_NOTE, SAMPLE_MARKER_FILE } from './build-site.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SUBMITTER = 'sample'
const DAY = 86_400_000
const SRC = 'https://example.invalid/sample'

// Output tokens of each task. The simulated adapter adds 1,000 input tokens to each.
export const SAMPLE_TASK_TOKENS = { explain: 8_000, bugfix: 15_000, feature: 30_000 }
const INPUT_TOKENS = 1_000
const taskWork = task => workUnitsOf({ m: { ...emptyUsage(), input: INPUT_TOKENS, output: SAMPLE_TASK_TOKENS[task] } })
/** Work units of one suite, before the random spread of each unit. */
export const SAMPLE_SUITE_WORK = simWorkload.SUITE.reduce((s, t) => s + taskWork(t), 0)

export function samplePricing() {
  const row = (vendor, model, input, output, cache_read) => ({ vendor, model, prices: { input, output, cache_read }, source_url: SRC, retrieved: '2026-10-01', notes: 'Invented price for the sample.' })
  return {
    schema_version: 1,
    currency: 'USD',
    unit: 'per_million_tokens',
    notes: 'SAMPLE prices. Every vendor, model and price in this file is invented.',
    models: [row('sample-a', 'a-small', 1, 5, 0.1), row('sample-a', 'a-large', 5, 25, 0.5), row('sample-b', 'b-small', 0.5, 4, 0.05), row('sample-b', 'b-large', 4, 20, 0.4)],
  }
}

export function samplePlans() {
  const plan = (id, vendor, name, price, claims = []) => ({ id, vendor, name, price_usd_month: price, claims, source_url: SRC, retrieved: '2026-10-01', notes: 'Invented plan for the sample.' })
  const claim = (relative_to, window_kind, multiple, quote) => ({ relative_to, window_kind, multiple, quote: `${quote} (invented quote)`, source_url: SRC })
  return {
    schema_version: 1,
    notes: 'SAMPLE plans. Every vendor, plan, price and claim in this file is invented.',
    plans: [
      plan('sample-a/basic', 'sample-a', 'Sample A Basic', 20),
      plan('sample-a/plus', 'sample-a', 'Sample A Plus', 100, [claim('sample-a/basic', 'weekly', 5, '5x the weekly usage of Basic'), claim('sample-a/basic', 'session', 5, '5x the usage of Basic in every session')]),
      plan('sample-a/max', 'sample-a', 'Sample A Max', 200, [claim('sample-a/basic', 'weekly', 20, '20x the usage of Basic')]),
      plan('sample-b/standard', 'sample-b', 'Sample B Standard', 30),
      plan('sample-c/one', 'sample-c', 'Sample C One', 25),
    ],
  }
}

/**
 * The simulated accounts.
 *
 * ppPerSuite   the truth: points of the main window that one suite uses, per model.
 * change       from this week on (0-based) every model uses `factor` times as many points.
 * cellsUntil   a model that the account stops running after this week.
 * sessionRatio how many times faster the session window moves than the weekly one.
 * events       what happens in a given week, as options for the simulated adapter.
 */
export const SAMPLE_ACCOUNTS = [
  {
    id: 'a-basic',
    vendor: 'sample-a',
    plan: 'sample-a/basic',
    cells: [{ model: 'a-small', effort: 'low' }, { model: 'a-large', effort: 'high' }],
    ppPerSuite: { 'a-small': 0.25, 'a-large': 0.8 },
    step: 1,
    sessionRatio: 8,
    // The desktop app of the same account: the same task uses this many times the tokens.
    desktop: { model: 'a-large', effort: 'high', task: 'feature', factor: 1.5 },
    events: {
      2: { foreignPerRead: 1.2 }, // the meter moves while nothing runs: skipped, not idle
      5: { foreignAtRead: { read: 2, pp: 1.2 } }, // movement in the idle check, then quiet
      7: { overageAfterUnits: 4 }, // paid overage comes into use: the run is not pooled
    },
  },
  {
    id: 'a-plus',
    vendor: 'sample-a',
    plan: 'sample-a/plus',
    cells: [{ model: 'a-small', effort: 'low' }, { model: 'a-large', effort: 'high' }],
    // Five times the weekly allowance of Basic, as the invented claim says. The session
    // window gives a third as much again as the weekly ratio would: 5 * 8 / 12, about 3.3 times.
    // So the invented session claim does not hold.
    ppPerSuite: { 'a-small': 0.05, 'a-large': 0.16 },
    step: 1,
    sessionRatio: 12,
    // The large model always repeats. The small model runs one suite a run, which stays
    // far below one step of the weekly display: an upper bound only.
    filler: { model: 'a-large', effort: 'high' },
    quietOffset: true,
    events: {
      6: { startPp: 90 }, // close to the limit: skipped
    },
  },
  {
    id: 'b-standard',
    vendor: 'sample-b',
    plan: 'sample-b/standard',
    cells: [{ model: 'b-small', effort: 'low' }, { model: 'b-large', effort: 'medium' }],
    ppPerSuite: { 'b-small': 0.5, 'b-large': 1.5 },
    step: 0.1,
    sessionRatio: 6,
    change: { fromWeek: 6, factor: 1.5 },
    cellsUntil: { 'b-large': 4 },
    events: {
      3: { probeOk: false }, // not logged in: skipped
      8: { foreignAtRead: { read: 5, pp: 0.9 } }, // usage from outside in the middle of the run
    },
  },
  {
    id: 'c-one',
    vendor: 'sample-c',
    plan: 'sample-c/one',
    cells: [{ model: 'c-mini', effort: null }, { model: 'c-max', effort: null }],
    ppPerSuite: { 'c-mini': 0.4, 'c-max': 0.9 },
    step: 1,
    windows: 'scoped',
    events: {
      4: { failUnits: true }, // every unit fails: the run stops after three failures
      6: { meterFails: true }, // the meter cannot be read: the run ends as an error
    },
  },
  {
    id: 'c-team',
    vendor: 'sample-c',
    plan: 'sample-c/team',
    cells: [{ model: 'c-max', effort: null }],
    ppPerSuite: { 'c-max': 0.4 },
    step: 1,
    windows: 'scoped',
    fromWeek: 7,
    // The harness of this account cannot say what the login bills to, and the owner lets
    // the run go ahead.
    billing: 'unknown',
    events: {},
  },
]

/** The true points of the main window per suite, for one model of one account in one week (0-based). */
export function truePpPerSuite(acct, model, week) {
  const base = acct.ppPerSuite[model]
  if (base == null) return null
  return acct.change && week >= acct.change.fromWeek ? base * acct.change.factor : base
}

// Small deterministic generator (mulberry32).
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function cellsIn(a, week) {
  return a.cells.filter(c => a.cellsUntil?.[c.model] == null || week <= a.cellsUntil[c.model])
}

function accountConfig(a, week) {
  const account = { id: a.id, adapter: 'sim', plan: a.plan, cells: cellsIn(a, week), budget: { max_units: 60 } }
  if (a.filler) account.filler = a.filler
  if (a.billing === 'unknown') account.allow_billing_unknown = true
  const { config, problems } = normalizeConfig({ submitter: SUBMITTER, accounts: [account] })
  if (problems.length) throw new Error(`sample account ${a.id}: ${problems.join('; ')}`)
  return config.accounts[0]
}

// Meter values with at most four decimals, as an adapter reports them.
function withRoundedMeter(adapter) {
  const read = adapter.readMeter.bind(adapter)
  adapter.readMeter = async () => {
    const m = await read()
    if (m.windows) m.windows = m.windows.map(w => ({ ...w, used_pp: Math.round(w.used_pp * 1e4) / 1e4 }))
    return m
  }
  return adapter
}

function simAdapter(a, week, clock, random, extra = {}) {
  const rates = Object.fromEntries(Object.keys(a.ppPerSuite).map(m => [m, truePpPerSuite(a, m, week) / SAMPLE_SUITE_WORK]))
  // `quietOffset` keeps the display away from a step at the start of the run, so that a
  // block of work far below one step never moves it.
  const offsetPp = a.quietOffset ? 0.1 + 0.5 * random() : random() * a.step
  const { meterFails, ...event } = a.events[week] ?? {}
  const adapter = createSimAdapter({
    rates,
    offsetPp,
    startPp: 5 + Math.floor(random() * 30),
    sessionRatio: a.sessionRatio ?? 8,
    step: a.step,
    windows: a.windows ?? 'both',
    billing: a.billing ?? 'subscription',
    taskTokens: SAMPLE_TASK_TOKENS,
    jitter: 0.15,
    seed: 1 + Math.floor(random() * 1e9),
    now: clock.now,
    ...event,
    ...extra,
  })
  adapter.id = 'sample-cli'
  adapter.vendor = a.vendor
  if (meterFails && !extra.noEvents) adapter.readMeter = async () => ({ ok: false, error: 'the meter source did not answer in time' })
  return withRoundedMeter(adapter)
}

// The desktop app's session, as the bracket sees it: the same task, with `factor` times
// the tokens. The simulated meter charges it at the rate of the same model.
function withDesktopSession(adapter, a, clock, random) {
  const d = a.desktop
  let charged = false
  adapter.desktopSessions = async () => {
    const u = emptyUsage()
    u.input = Math.round(INPUT_TOKENS * d.factor)
    u.output = Math.round(SAMPLE_TASK_TOKENS[d.task] * d.factor * (0.9 + 0.2 * random()))
    u.requests = 9
    if (!charged) {
      const pp = adapter.state.rates[d.model] * workUnitsOf({ [d.model]: u })
      adapter.state.pp += pp
      adapter.state.visible.push({ at: clock.now().getTime(), pp })
      charged = true
    }
    return { found: true, usage_by_model: { [d.model]: u }, lastActivityMs: clock.now().getTime(), requests: u.requests }
  }
  return adapter
}

const isoAt = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

/**
 * Generate the sample data set into `outDir`.
 * @returns {Promise<{outDir: string, files: string[], accounts: object[], start: string, weeks: number}>}
 */
export async function generateSampleData({ outDir, weeks = 10, end = '2026-11-30', seed = 7 } = {}) {
  if (!outDir) outDir = await mkdtemp(path.join(os.tmpdir(), 'llm-sub-bench-sample-'))
  const resolved = path.resolve(outDir)
  const forbidden = path.join(REPO_ROOT, 'data')
  if (resolved === forbidden || resolved.startsWith(forbidden + path.sep)) {
    throw new Error('sample data must not be written under data/ of this repository')
  }
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 52) throw new Error('--weeks must be a whole number from 1 to 52')
  const pricing = samplePricing()
  const plans = samplePlans()
  const pp = [...validatePricing(pricing), ...validatePlans(plans)]
  if (pp.length) throw new Error(`sample data files do not validate: ${pp.join('; ')}`)
  const endDay = Date.parse(`${end}T00:00:00Z`)
  if (Number.isNaN(endDay)) throw new Error(`bad --end date: ${end}`)
  // Week 0 starts `weeks - 1` weeks before the end date.
  const start = endDay - (weeks - 1) * 7 * DAY

  await mkdir(path.join(resolved, 'results'), { recursive: true })
  await writeFile(path.join(resolved, 'pricing.json'), `${JSON.stringify(pricing, null, 1)}\n`)
  await writeFile(path.join(resolved, 'plans.json'), `${JSON.stringify(plans, null, 1)}\n`)
  // The marker the site build looks for, with the truth behind the simulated meters.
  const marker = {
    sample: true,
    note: 'Every file in this folder is sample data from a simulated plan. No vendor, plan, model, price or result in it is real.',
    seed,
    weeks,
    first_week_starts: isoAt(start),
    truth: SAMPLE_ACCOUNTS.map(a => ({ account_id: a.id, plan_id: a.plan, pp_of_main_window_per_suite: a.ppPerSuite, change: a.change ?? null })),
  }
  await writeFile(path.join(resolved, SAMPLE_MARKER_FILE), `${JSON.stringify(marker, null, 1)}\n`)

  const random = rng(seed)
  const files = []
  const workRoot = path.join(os.tmpdir(), `llm-sub-bench-sample-work-${process.pid}`)

  const save = async result => {
    // Every sample result says what it is, in the file itself.
    result.notes = result.notes ? `${SAMPLE_NOTE} ${result.notes}` : SAMPLE_NOTE
    const problems = validateResult(result)
    if (problems.length) throw new Error(`sample result ${result.run_id} does not validate: ${problems.slice(0, 3).join('; ')}`)
    const file = path.join(resolved, 'results', result.submitter, result.account.id, `${result.run_id}.json`)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(result, null, 1)}\n`)
    files.push(file)
  }

  for (let w = 0; w < weeks; w++) {
    for (const [ai, a] of SAMPLE_ACCOUNTS.entries()) {
      if (a.fromWeek != null && w < a.fromWeek) continue
      const acct = accountConfig(a, w)
      // One scheduled run a week, on a day and at an hour that differ by account.
      const at = isoAt(start + w * 7 * DAY + (ai % 3) * DAY + (2 + ai) * 3_600_000)
      const clock = fakeClock(at)
      const result = await runAccount(acct, {
        adapter: simAdapter(a, w, clock, random),
        pricing,
        submitter: SUBMITTER,
        benchVersion: '0.0.0+sample',
        kind: 'scheduled',
        workRoot,
        sleep: clock.sleep,
        now: clock.now,
        workload: simWorkload,
        processNames: () => [],
      })
      await save(result)

      // One desktop bracket a week on the account that has a desktop app, from week 2 on.
      if (a.desktop && w >= 2) {
        const dAt = isoAt(start + w * 7 * DAY + 4 * DAY + 14 * 3_600_000)
        const dClock = fakeClock(dAt)
        const adapter = withDesktopSession(simAdapter(a, w, dClock, random, { foreignPerRead: 0, foreignAtRead: null, overageAfterUnits: Infinity, noEvents: true }), a, dClock, random)
        const bracket = await runBracket(acct, {
          adapter,
          submitter: SUBMITTER,
          benchVersion: '0.0.0+sample',
          task: a.desktop.task,
          surfaceAdapter: 'sample-desktop',
          model: a.desktop.model,
          effort: a.desktop.effort,
          interactive: true,
          waitForEnter: async () => {},
          workDir: workRoot,
          sleep: dClock.sleep,
          now: dClock.now,
          workload: simWorkload,
        })
        await save(bracket)
      }
    }
  }
  return { outDir: resolved, files, accounts: SAMPLE_ACCOUNTS, start: isoAt(start), weeks }
}

function parseArgs(argv) {
  const o = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`)
      return argv[++i]
    }
    if (a === '--out') o.outDir = next()
    else if (a === '--weeks') o.weeks = Number(next())
    else if (a === '--end') o.end = next()
    else if (a === '--seed') o.seed = Number(next())
    else throw new Error(`unknown option: ${a}`)
  }
  return o
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const r = await generateSampleData(parseArgs(process.argv.slice(2)))
    console.log(`Wrote ${r.files.length} SAMPLE result files to ${r.outDir}`)
    console.log(`Preview: node scripts/build-site.mjs --data "${r.outDir}" --out _site`)
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
}
