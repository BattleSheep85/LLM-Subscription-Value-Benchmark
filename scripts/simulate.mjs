#!/usr/bin/env node
// Checks the whole method against a simulated plan whose true rates are known.
//
// Each campaign is a row of weekly runs. Every run goes through the real runner
// (bench/runner.mjs) against a simulated harness (tests/fakes/sim-adapter.mjs) whose meter
// charges each model a known number of points per work unit and shows the total in display
// steps with a random offset. The results go through the real analysis (shared/analyze.mjs).
// The script then compares the pooled figure of each model with the truth.
//
// The simulated meter is linear in work units, and a real meter may not be. So this is a
// check of the estimator, the runner's stop rules and the pooling rules. It says nothing
// about any vendor.
//
// Usage:
//   node scripts/simulate.mjs [options]
//     --reps N          campaigns per case (default 5)
//     --weeks N         weekly runs per campaign (default 8)
//     --rates a,b       weekly points per work unit of the two models (default 0.3,1.5)
//     --step S          display step in points (default 1)
//     --session-ratio R the session window moves R times faster than the weekly one (default 8)
//     --jitter J        relative spread of the size of a task between units (default 0.15)
//     --change-at W     the allowance changes before run W, counted from 0 (default: no change)
//     --factor F        the rates are multiplied by F from that run on (default 1.5)
//     --seed N          seed of the random numbers (default 7)
//     --detail          print one line per campaign and model
//     --dump DIR        write the result files of every campaign to DIR/campaign-N.json
//     --from DIR        run no campaign. Read the campaigns that --dump wrote to DIR and
//                       analyse the first --weeks runs of each. Give the other options as
//                       they were for --dump: the truth is worked out from them.
//
// The analysis runs after every task, so a campaign takes a few seconds to a minute.
// Columns of the output, per model, from the pooled figure after the last run:
//   estimate      share of campaigns in which the figure is an estimate
//   median/truth  mean of the median over the true points per suite at the end
//   in range      share of those estimates whose 95 percent range holds that truth
//   half width    mean relative half width of the range
//   marked old    share of campaigns in which the figure is marked as one from before a
//                 change or a possible change. These figures are not in the three
//                 columns before this one.
//   old in range  share of the marked figures whose range holds the truth from before
//                 the change
//   clear change  share of campaigns in which the figure reports a clear change of rate
//   possible      share in which it reports a possible change
//   runs pooled   mean number of runs behind the figure

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { runAccount } from '../bench/runner.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { summarize, workUnitsOf } from '../shared/analyze.mjs'
import { emptyUsage } from '../shared/cost.mjs'
import { createSimAdapter, simWorkload, SIM_PRICING } from '../tests/fakes/sim-adapter.mjs'

const { values } = parseArgs({
  options: {
    reps: { type: 'string', default: '5' },
    weeks: { type: 'string', default: '8' },
    rates: { type: 'string', default: '0.3,1.5' },
    step: { type: 'string', default: '1' },
    'session-ratio': { type: 'string', default: '8' },
    jitter: { type: 'string', default: '0.15' },
    'change-at': { type: 'string' },
    factor: { type: 'string', default: '1.5' },
    seed: { type: 'string', default: '7' },
    detail: { type: 'boolean', default: false },
    dump: { type: 'string' },
    from: { type: 'string' },
  },
})
const num = (name, min) => {
  const v = Number(values[name])
  if (!Number.isFinite(v) || v < min) {
    console.error(`--${name} must be a number of at least ${min}`)
    process.exit(2)
  }
  return v
}
const reps = num('reps', 1)
const weeks = num('weeks', 1)
const step = num('step', 0.0001)
const sessionRatio = num('session-ratio', 0.0001)
const jitter = num('jitter', 0)
const factor = num('factor', 0.0001)
const changeAt = values['change-at'] == null ? null : num('change-at', 1)
const [rateSmall, rateLarge] = values.rates.split(',').map(Number)
if (!(rateSmall > 0) || !(rateLarge > 0)) {
  console.error('--rates must be two positive numbers, as in 0.3,1.5')
  process.exit(2)
}

let seed = num('seed', 0) >>> 0
const rnd = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return seed / 2 ** 32
}

const PLANS = { schema_version: 1, plans: [{ id: 'simvendor/base', vendor: 'simvendor', name: 'Base', price_usd_month: 20, claims: [], source_url: 'https://example.invalid/plans', retrieved: '2026-01-01' }] }
// Output tokens of each task of the suite. The simulated harness adds 1000 input tokens.
const taskTokens = { explain: 8000, bugfix: 25000, feature: 40000 }
const suiteWork = Object.values(taskTokens).reduce((s, out) => s + workUnitsOf({ m: { ...emptyUsage(), input: 1000, output: out } }), 0)
const base = { 'sim-small': rateSmall, 'sim-large': rateLarge }
const cells = [
  { model: 'sim-small', effort: 'low' },
  { model: 'sim-large', effort: 'high' },
]

// A folder of its own for each process, so that two simulations can run at once.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-sub-bench-simulate-'))
process.on('exit', () => fs.rmSync(workRoot, { recursive: true, force: true }))

async function campaign() {
  const { config } = normalizeConfig({ submitter: 'simulation', accounts: [{ id: 'sim-a', adapter: 'sim', plan: 'simvendor/base', cells }] })
  const account = config.accounts[0]
  const results = []
  for (let w = 0; w < weeks; w++) {
    const k = changeAt != null && w >= changeAt ? factor : 1
    const rates = Object.fromEntries(Object.entries(base).map(([m, v]) => [m, v * k]))
    let t = Date.parse('2026-06-04T03:00:00Z') + w * 7 * 86_400_000
    const clock = { now: () => new Date(t), sleep: async ms => void (t += ms) }
    const adapter = createSimAdapter({ rates, step, offsetPp: rnd() * step, startPp: Math.floor(rnd() * 40), jitter, taskTokens, seed: Math.floor(rnd() * 1e9), sessionRatio, now: clock.now })
    results.push(
      await runAccount(account, {
        adapter,
        pricing: SIM_PRICING,
        submitter: 'simulation',
        benchVersion: '0',
        kind: 'scheduled',
        workRoot,
        sleep: clock.sleep,
        now: clock.now,
        workload: simWorkload,
        processNames: () => [],
        history: results,
      }),
    )
  }
  return results
}

const acc = {}
const statuses = {}
for (let i = 0; i < reps; i++) {
  let results
  if (values.from) {
    const file = path.join(values.from, `campaign-${i}.json`)
    if (!fs.existsSync(file)) break
    results = JSON.parse(fs.readFileSync(file, 'utf8')).slice(0, weeks)
  } else results = await campaign()
  for (const r of results) statuses[r.status] = (statuses[r.status] ?? 0) + 1
  if (values.dump) {
    fs.mkdirSync(values.dump, { recursive: true })
    fs.writeFileSync(path.join(values.dump, `campaign-${i}.json`), JSON.stringify(results))
  }
  const s = summarize(results, SIM_PRICING, PLANS)
  for (const c of s.series[0]?.cells ?? []) {
    const e = c.windows.weekly
    const a = (acc[c.model] ??= { n: 0, est: 0, ratio: 0, cover: 0, rel: 0, old: 0, oldCover: 0, changed: 0, possible: 0, runs: 0 })
    const changed = changeAt != null && changeAt < weeks
    const truth = base[c.model] * (changed ? factor : 1) * suiteWork
    const before = base[c.model] * suiteWork
    a.n++
    if (!e) continue
    if (e.rate_changed) a.changed++
    else if (e.possible_change) a.possible++
    a.runs += e.n_runs
    const marked = e.pending_change != null || e.predates_change != null || e.lone_change != null
    if (marked) {
      a.old++
      if (e.pp_per_suite && e.pp_per_suite.lo <= before && before <= e.pp_per_suite.hi) a.oldCover++
    } else if (e.status === 'estimate' && e.pp_per_suite) {
      a.est++
      a.ratio += e.pp_per_suite.median / truth
      a.rel += (e.pp_per_suite.hi - e.pp_per_suite.lo) / 2 / e.pp_per_suite.median
      if (e.pp_per_suite.lo <= truth && truth <= e.pp_per_suite.hi) a.cover++
    }
    if (values.detail) {
      const r = e.pp_per_suite
      const fig = r ? `${(r.lo / truth).toFixed(2)} ${(r.median / truth).toFixed(2)} ${(r.hi / truth).toFixed(2)}` : e.pp_per_suite_max != null ? `at most ${(e.pp_per_suite_max / truth).toFixed(2)}` : 'none'
      const day = t => (t ? `run ${Math.round((Date.parse(t) - Date.parse(results[0].started_at)) / (7 * 86_400_000))}` : '-')
      const flags = [e.rate_changed && 'rate_changed', e.possible_change && 'possible_change', e.cut_at && `cut ${day(e.cut_at)}`, e.pending_change && `pending ${day(e.pending_change)}`, e.predates_change && `predates ${day(e.predates_change)}`, e.lone_change && `lone ${day(e.lone_change)}`, e.change && `change since ${day(e.change.since)} odds ${e.change.odds == null ? 'n/a' : e.change.odds.toFixed(1)}`].filter(Boolean)
      console.log(`campaign ${i} ${c.model.padEnd(9)} ${e.status.padEnd(12)} ${fig.padEnd(16)} runs ${e.n_runs} spare ${e.spare_run_ids?.length ?? 0} odd ${e.dropped_run_ids?.length ?? 0} unfit ${e.unfit_run_ids?.length ?? 0}  ${flags.join(', ')}`)
    }
  }
}

const what = changeAt == null ? 'no change of allowance' : `rates times ${factor} from run ${changeAt} on`
console.log(`${reps} campaigns of ${weeks} weekly runs, display step ${step}, ${what}`)
console.log(`run statuses: ${Object.entries(statuses).map(([k, v]) => `${k} ${v}`).join(', ')}`)
console.log('model       true pp/suite  estimate  median/truth  in range  half width  marked old  old in range  clear change  possible  runs pooled')
for (const [model, a] of Object.entries(acc)) {
  const truth = base[model] * (changeAt != null && changeAt < weeks ? factor : 1) * suiteWork
  const share = (x, n) => (n ? (x / n).toFixed(2) : 'n/a')
  const cols = [
    model.padEnd(11),
    truth.toFixed(3).padStart(13),
    share(a.est, a.n).padStart(9),
    (a.est ? (a.ratio / a.est).toFixed(3) : 'n/a').padStart(13),
    share(a.cover, a.est).padStart(9),
    (a.est ? (a.rel / a.est).toFixed(3) : 'n/a').padStart(11),
    share(a.old, a.n).padStart(11),
    share(a.oldCover, a.old).padStart(13),
    share(a.changed, a.n).padStart(13),
    share(a.possible, a.n).padStart(9),
    (a.n ? (a.runs / a.n).toFixed(1) : 'n/a').padStart(12),
  ]
  console.log(cols.join(' '))
}
