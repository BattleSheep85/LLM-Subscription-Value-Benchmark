#!/usr/bin/env node
// Writes SIMULATED result files so the site can be previewed before real runs exist.
//
// usage: node scripts/make-sample-data.mjs [--out <dir>] [--weeks 6] [--end 2026-12-14] [--seed 7]
//
// The output folder gets pricing.json, plans.json and results/**. Build a preview with
//   node scripts/build-site.mjs --data <dir> --out _site --sample-banner
//
// Two invented vendors ("sim-alpha" and "sim-beta") with invented plans, prices and claims.
// Each plan has a known true cost per meter point, so the true tier ratios are known and
// the site's ranges can be checked against them. The runs go through the real runner
// (bench/runner.mjs) and the real desktop bracket (bench/bracket.mjs) with the simulated
// adapter from tests/fakes/sim-adapter.mjs and a fake clock. Nothing here contacts a vendor.
//
// This script refuses to write under data/results of this repository.

import os from 'node:os'
import path from 'node:path'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { runAccount } from '../bench/runner.mjs'
import { runBracket } from '../bench/bracket.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { validateResult, validatePlans, validatePricing } from '../shared/schema.mjs'
import { emptyUsage } from '../shared/cost.mjs'
import { createSimAdapter, simWorkload, fakeClock, SIM_PRICING } from '../tests/fakes/sim-adapter.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SUBMITTER = 'sample'
const DAY = 86_400_000

// Same token prices as the simulated adapter uses for its own meter, copied for each
// invented vendor. The adapter moves its meter by these prices, so the analysis prices
// the usage exactly as the meter saw it.
export function samplePricing() {
  const models = []
  for (const vendor of ['sim-alpha', 'sim-beta']) {
    for (const m of SIM_PRICING.models) models.push({ ...structuredClone(m), vendor, notes: 'Simulated price for the site preview.' })
  }
  return { schema_version: 1, currency: 'USD', unit: 'per_million_tokens', notes: 'SIMULATED prices for the site preview. Not a real vendor.', models }
}

const SRC = 'https://example.invalid/simulated'

export function samplePlans() {
  const plan = (id, vendor, name, price, claims = []) => ({ id, vendor, name, price_usd_month: price, claims, source_url: SRC, retrieved: '2026-11-01', notes: 'SIMULATED plan for the site preview.' })
  const claim = (relative_to, window_kind, multiple, quote) => ({ relative_to, window_kind, multiple, quote: `${quote} (simulated quote)`, source_url: SRC })
  return {
    schema_version: 1,
    notes: 'SIMULATED plans for the site preview. Not real vendors.',
    plans: [
      plan('sim-alpha/basic', 'sim-alpha', 'Alpha Basic', 20),
      plan('sim-alpha/plus', 'sim-alpha', 'Alpha Plus', 100, [claim('sim-alpha/basic', 'weekly', 5, '5x Basic usage every week'), claim('sim-alpha/basic', 'session', 5, '5x Basic usage every session')]),
      plan('sim-alpha/max', 'sim-alpha', 'Alpha Max', 200, [claim('sim-alpha/basic', 'weekly', 20, '20x Basic usage')]),
      plan('sim-alpha/team', 'sim-alpha', 'Alpha Team', 30, [claim('sim-alpha/basic', 'weekly', 1.5, '1.5x Basic usage')]),
      plan('sim-beta/standard', 'sim-beta', 'Beta Standard', 20),
      plan('sim-beta/pro', 'sim-beta', 'Beta Pro', 200, [claim('sim-beta/standard', 'weekly', 10, '10x the usage of Standard')]),
    ],
  }
}

/**
 * The simulated accounts. `usdPerPp` is the true API-equivalent dollars per weekly meter
 * point; `change` makes the allowance change silently from a given week on.
 */
export const SAMPLE_ACCOUNTS = [
  { id: 'alpha-basic', vendor: 'sim-alpha', plan: 'sim-alpha/basic', usdPerPp: 1.0, desktop: true },
  { id: 'alpha-plus', vendor: 'sim-alpha', plan: 'sim-alpha/plus', usdPerPp: 4.0 },
  { id: 'alpha-max', vendor: 'sim-alpha', plan: 'sim-alpha/max', usdPerPp: 20.0 },
  { id: 'beta-standard', vendor: 'sim-beta', plan: 'sim-beta/standard', usdPerPp: 0.6 },
  { id: 'beta-pro', vendor: 'sim-beta', plan: 'sim-beta/pro', usdPerPp: 4.2, change: { fromWeek: 4, usdPerPp: 3.6 } },
  // A plan with no entry in plans.json and a model with no price entry, so the site's
  // "say so instead of a number" paths are visible in the preview.
  { id: 'beta-legacy', vendor: 'sim-beta', plan: 'sim-beta/legacy', usdPerPp: 1.5, unpricedModel: 'sim-mystery' },
]

/** The true cost per weekly point of an account in a given week (0-based). */
export function trueUsdPerPp(acct, week) {
  return acct.change && week >= acct.change.fromWeek ? acct.change.usdPerPp : acct.usdPerPp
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

function accountConfig(a) {
  const cells = a.unpricedModel ? [{ model: 'sim-small', effort: 'low' }, { model: a.unpricedModel, effort: 'medium' }] : [{ model: 'sim-small', effort: 'low' }, { model: 'sim-large', effort: 'high' }]
  const { config, problems } = normalizeConfig({
    submitter: SUBMITTER,
    accounts: [{ id: a.id, adapter: 'sim', plan: a.plan, cells, budget: { max_pp: { weekly: 6, session: 100 }, max_units: 40 } }],
  })
  if (problems.length) throw new Error(`sample account ${a.id}: ${problems.join('; ')}`)
  return config.accounts[0]
}

// A model the pricing table does not know runs like sim-small on the simulated meter, and
// is reported under its own name.
function withUnpricedModel(adapter, name) {
  const orig = adapter.runUnit.bind(adapter)
  adapter.runUnit = async args => {
    if (args.cell.model !== name) return orig(args)
    const r = await orig({ ...args, cell: { ...args.cell, model: 'sim-small' } })
    const usage = r.usage_by_model?.['sim-small']
    return { ...r, usage_by_model: usage ? { [name]: usage } : {}, reported_cost_usd: undefined }
  }
  return adapter
}

// The desktop app's session, as the bracket sees it: one larger task on the large model.
function withDesktopSession(adapter, clock) {
  adapter.desktopSessions = async () => {
    const u = emptyUsage()
    u.input = 4000
    u.cache_read = 20000
    u.output = 60000
    u.requests = 9
    const p = SIM_PRICING.models.find(m => m.model === 'sim-large').prices
    if (!adapter._desktopCharged) {
      adapter.state.usd += (u.input * p.input + u.cache_read * p.cache_read + u.output * p.output) / 1e6
      adapter._desktopCharged = true
    }
    return { found: true, usage_by_model: { 'sim-large': u }, lastActivityMs: clock.now().getTime(), requests: 9 }
  }
  return adapter
}

/**
 * Generate the simulated data set into `outDir`.
 * @returns {Promise<{outDir: string, files: string[], accounts: object[], start: string}>}
 */
export async function generateSampleData({ outDir, weeks = 6, end = '2026-12-14', seed = 7 } = {}) {
  if (!outDir) outDir = await mkdtemp(path.join(os.tmpdir(), 'llm-sub-bench-sample-'))
  const resolved = path.resolve(outDir)
  const forbidden = path.join(REPO_ROOT, 'data')
  if (resolved === forbidden || resolved.startsWith(forbidden + path.sep)) {
    throw new Error('simulated data must not be written under data/ of this repository')
  }
  const pricing = samplePricing()
  const plans = samplePlans()
  const pp = [...validatePricing(pricing), ...validatePlans(plans)]
  if (pp.length) throw new Error(`sample data files do not validate: ${pp.join('; ')}`)
  await mkdir(path.join(resolved, 'results'), { recursive: true })
  await writeFile(path.join(resolved, 'pricing.json'), `${JSON.stringify(pricing, null, 1)}\n`)
  await writeFile(path.join(resolved, 'plans.json'), `${JSON.stringify(plans, null, 1)}\n`)

  const random = rng(seed)
  const endDay = Date.parse(`${end}T00:00:00Z`)
  if (Number.isNaN(endDay)) throw new Error(`bad --end date: ${end}`)
  // Week 0 starts `weeks - 1` weeks before the end date.
  const start = endDay - (weeks - 1) * 7 * DAY
  const files = []
  const workRoot = path.join(os.tmpdir(), `llm-sub-bench-sample-work-${process.pid}`)

  const save = async result => {
    const problems = validateResult(result)
    if (problems.length) throw new Error(`simulated result ${result.run_id} does not validate: ${problems.slice(0, 3).join('; ')}`)
    const rel = path.join('results', result.submitter, result.account.id, `${result.run_id}.json`)
    const file = path.join(resolved, rel)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(result, null, 1)}\n`)
    files.push(file)
  }

  for (let w = 0; w < weeks; w++) {
    for (const [ai, a] of SAMPLE_ACCOUNTS.entries()) {
      const acct = accountConfig(a)
      // Two scheduled runs a week (day 0 and day 3), at an hour that differs by account.
      for (const day of [0, 3]) {
        const at = new Date(start + w * 7 * DAY + day * DAY + (3 + ai) * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
        const opts = { usdPerPp: trueUsdPerPp(a, w), offsetPp: random(), startPp: 5 + Math.floor(random() * 30), sessionRatio: 8 }
        // A few skipped runs, as a live schedule produces them.
        if (a.id === 'alpha-basic' && w === 1 && day === 3) opts.foreignPerRead = 1.2
        if (a.id === 'beta-standard' && w === 2 && day === 0) opts.probeOk = false
        if (a.id === 'alpha-plus' && w === weeks - 2 && day === 3) opts.startPp = 90
        let adapter = createSimAdapter(opts)
        adapter.vendor = a.vendor
        if (a.unpricedModel) adapter = withUnpricedModel(adapter, a.unpricedModel)
        const clock = fakeClock(at)
        const result = await runAccount(acct, {
          adapter,
          pricing,
          submitter: SUBMITTER,
          benchVersion: '0.0.0+simulated',
          kind: 'scheduled',
          workRoot,
          sleep: clock.sleep,
          now: clock.now,
          workload: simWorkload,
          processNames: () => [],
        })
        result.notes = 'SIMULATED run for the site preview. Not a measurement.'
        await save(result)
      }
      // One desktop-app bracket a week on the account that has one.
      if (a.desktop) {
        const at = new Date(start + w * 7 * DAY + 1 * DAY + 14 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
        const clock = fakeClock(at)
        const adapter = withDesktopSession(createSimAdapter({ usdPerPp: trueUsdPerPp(a, w), offsetPp: random(), startPp: 5 + Math.floor(random() * 30), sessionRatio: 8 }), clock)
        adapter.vendor = a.vendor
        const result = await runBracket(acct, {
          adapter,
          submitter: SUBMITTER,
          benchVersion: '0.0.0+simulated',
          task: 'feature',
          surfaceAdapter: 'sim-desktop',
          model: 'sim-large',
          effort: 'high',
          interactive: true,
          waitForEnter: async () => {},
          workDir: workRoot,
          sleep: clock.sleep,
          now: clock.now,
          workload: simWorkload,
        })
        result.notes = 'SIMULATED desktop bracket for the site preview. Not a measurement.'
        await save(result)
      }
    }
  }
  return { outDir: resolved, files, accounts: SAMPLE_ACCOUNTS, start: new Date(start).toISOString() }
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
    console.log(`Wrote ${r.files.length} SIMULATED result files to ${r.outDir}`)
    console.log(`Preview: node scripts/build-site.mjs --data "${r.outDir}" --out _site --sample-banner`)
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
}
