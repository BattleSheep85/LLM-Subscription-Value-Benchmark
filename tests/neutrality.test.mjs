import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runAccount } from '../bench/runner.mjs'
import { runBracket } from '../bench/bracket.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { summarize, analyzeResult, displayStep, WORK_WEIGHTS } from '../shared/analyze.mjs'
import { validateResult, SCHEMA_VERSION, PROTOCOL_VERSION } from '../shared/schema.mjs'
import { emptyUsage } from '../shared/cost.mjs'
import { createSimAdapter, simWorkload, fakeClock } from './fakes/sim-adapter.mjs'

// The shared code must treat every vendor the same way. This file checks that in two ways.
//
// 1. The shared code never names a vendor, a product or a model. Vendor facts belong in
//    bench/adapters/<one file per harness>, in the adapter registry (bench/adapters/index.mjs),
//    in config.example.json, in data/*.json and in the documents.
// 2. The shared code gives the same numbers under any vendor name. The same runs, written
//    under two vendor names with the same price rows and plan rows, must give the same
//    summary. The headline must not move when the price table changes or is empty.
//
// A name scan cannot see an assumption that carries no name (a default that suits one
// product, for example). The second part and the shape tests at the end cover some of that.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const NEUTRAL_FILES = [
  'shared',
  'bench/runner.mjs',
  'bench/bracket.mjs',
  'bench/config.mjs',
  'bench/publish.mjs',
  'bench/proc.mjs',
  'bench/cli.mjs',
  'bench/workload',
  'bench/adapters/common.mjs',
  'bench/adapters/command.mjs',
  'scripts',
  'site',
  '.github',
  'package.json',
]
const EXTENSIONS = /\.(mjs|js|html|css|json|md|ps1|sh|yml|yaml)$/

// Company, product and model-family names ("cursor" is skipped on purpose: it is also a
// common programming word).
const NAMES = [
  'anthropic', 'claude', 'opus', 'sonnet', 'haiku', 'fable', 'mythos',
  'openai', 'chatgpt', 'codex', 'gpt',
  'google', 'gemini', 'antigravity', 'agy', 'jules',
  'copilot', 'grok', 'xai', 'windsurf', 'mistral', 'deepseek', 'qwen', 'kiro',
]
// Names that are short, or that sit inside ordinary words ("opusculum", "unfabled",
// "grokking"). They need a boundary. Every other name counts wherever it stands, also
// inside an identifier (isClaude, codexHome, anthropicRows).
const BOUNDED = ['opus', 'fable', 'gpt', 'agy', 'jules', 'grok', 'xai', 'kiro']
const DISTINCT = NAMES.filter(n => !BOUNDED.includes(n))

// The first rule of this file, kept as it was: a name in any letter case with no letter
// or digit before it and no letter after it.
const RE_WORD = new RegExp(`(?<![a-z0-9])(${NAMES.join('|')})(?![a-z])`, 'i')
// A distinct name anywhere.
const RE_ANYWHERE = new RegExp(`(${DISTINCT.join('|')})`, 'i')
// A bounded name as one part of an identifier in camel case: "gptOnly", "isGpt", "useGPT(".
// These expressions are case sensitive, so the three spellings are written out.
const cap = n => n[0].toUpperCase() + n.slice(1)
const RE_CAMEL = [
  new RegExp(`(?<![A-Za-z0-9])(${BOUNDED.join('|')})(?![a-z])`),
  new RegExp(`(?<![A-Z])(${BOUNDED.map(cap).join('|')})(?![a-z])`),
  new RegExp(`(?<![A-Z0-9])(${BOUNDED.map(n => n.toUpperCase()).join('|')})(?![A-Za-z])`),
]

/** The first vendor, product or model name in a line, or null. */
function nameIn(line) {
  for (const re of [RE_WORD, RE_ANYWHERE, ...RE_CAMEL]) {
    const m = re.exec(line)
    if (m) return m[1]
  }
  return null
}

async function listFiles(rel) {
  const abs = path.join(ROOT, rel)
  let entries
  try {
    entries = await readdir(abs, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOTDIR') return [rel]
    if (e.code === 'ENOENT') return []
    throw e
  }
  const out = []
  for (const e of entries) {
    const child = path.join(rel, e.name)
    if (e.isDirectory()) out.push(...(await listFiles(child)))
    else if (EXTENSIONS.test(e.name)) out.push(child)
  }
  return out
}

test('shared code, the workload, the scripts, the workflows and the site name no vendor, product or model', async () => {
  const hits = []
  const scanned = []
  for (const rel of NEUTRAL_FILES) {
    for (const file of await listFiles(rel)) {
      scanned.push(file.split(path.sep).join('/'))
      const lines = (await readFile(path.join(ROOT, file), 'utf8')).split('\n')
      lines.forEach((line, i) => {
        const name = nameIn(line)
        if (name) hits.push(`${file}:${i + 1}: "${name}"`)
      })
    }
  }
  assert.ok(scanned.length >= 10, `expected to scan the shared code, scanned ${scanned.length} files`)
  // The list reaches the files that hold rules: the analysis, the runner, the scheduler
  // scripts of both systems, the workflows and the package file.
  for (const must of ['shared/analyze.mjs', 'shared/stats.mjs', 'bench/runner.mjs', 'bench/adapters/command.mjs', 'scripts/build-site.mjs', 'scripts/check-stale.mjs', 'scripts/check-pr-results.mjs', 'scripts/make-sample-data.mjs', 'scripts/unix/run-bench.sh', 'scripts/unix/install-cron.sh', 'scripts/windows/Run-Bench.ps1', 'scripts/windows/Install-BenchTask.ps1', '.github/workflows/ci.yml', '.github/workflows/pages.yml', '.github/workflows/watchdog.yml', 'package.json']) {
    assert.ok(scanned.includes(must), `${must} is not in the scan`)
  }
  assert.deepEqual(hits, [], `vendor names in vendor-neutral files:\n${hits.join('\n')}`)
})

test('the name check itself catches a vendor name and ignores ordinary words', () => {
  assert.ok(nameIn('if (vendor === "openai") {'))
  assert.ok(nameIn('claude-code'))
  assert.ok(nameIn('GPT-6'))
  assert.ok(!nameIn('const magpie = legacy(storage)'))
  assert.ok(!nameIn('opusculum and unfabled text'))
  // The first rule alone gives the same answers as before this file grew.
  assert.ok(RE_WORD.test('if (vendor === "openai") {'))
  assert.ok(RE_WORD.test('claude-code'))
  assert.ok(RE_WORD.test('GPT-6'))
  assert.ok(!RE_WORD.test('const magpie = legacy(storage)'))
  assert.ok(!RE_WORD.test('opusculum and unfabled text'))
})

test('the name check catches a name inside an identifier', () => {
  for (const line of [
    'if (isClaude) budget *= 2',
    'const claudeOnly = accounts.filter(special)',
    'if (account.codexHome) skip()',
    'const anthropicRows = rows.filter(pick)',
    'if (vendorIsOpenAI(a)) return 1',
    'const GEMINI_LIMIT = 5',
    'function antigravityStep() {}',
    'const useChatgptPlan = true',
    'if (isGpt(model)) weight = 2',
    'const gptOnly = true',
    'if (vendorIsXAI(a)) return 1',
    'const xaiRows = []',
    'const OPUS_BONUS = 2',
    'let fableWeight = 1',
    'const isKiro = false',
    'x = grokShare * 2',
    '$agyHome = Join-Path $root "home"',
    'if [ "$IS_CODEX" = 1 ]; then',
    'run: echo "${{ vars.OPENAI_PLAN }}"',
  ]) {
    assert.ok(nameIn(line), `missed: ${line}`)
  }
  // Ordinary words that hold a short name stay clean.
  for (const line of [
    'the magnum opusculum of the author',
    'an unfabled story, confabulated',
    'a foxairport and an egypt trip',
    'stagy and baggy code',
    'the user is grokking the manual',
    'the lexical scope of the kirographic table',
    'const cursor = rows[Symbol.iterator]()',
  ]) {
    assert.equal(nameIn(line), null, `false alarm: ${line}`)
  }
})

// ---------------------------------------------------------------------------------------
// The same runs under two vendor names
//
// Each data set is made by the real runner (bench/runner.mjs) and the real desktop
// comparison (bench/bracket.mjs) against the simulated harness in tests/fakes. The
// simulated meter charges each model a fixed number of points per work unit. Nothing in
// it reads a price. The only difference between the two data sets is the label: the vendor
// id, the plan ids, the adapter id and the price rows carry another name.

const CELLS = [
  { model: 'sim-small', effort: 'low' },
  { model: 'sim-large', effort: 'high' },
]
// Weekly points per work unit of the base plan. The larger plan gives five times the usage.
const RATES = { 'sim-small': 0.3, 'sim-large': 1.5 }
const TASK_TOKENS = { explain: 8000, bugfix: 25000, feature: 40000 }
const WORK_ROOT = path.join(os.tmpdir(), `llm-sub-bench-neutrality-${process.pid}`)
const DAY = 86_400_000

const priceRows = (vendor, factor = 1) => [
  { vendor, model: 'sim-small', prices: { input: 1 * factor, output: 5 * factor, cache_read: 0.1 * factor }, source_url: 'https://example.invalid/pricing', retrieved: '2026-01-01' },
  { vendor, model: 'sim-large', prices: { input: 10 * factor, output: 50 * factor, cache_read: 1 * factor }, source_url: 'https://example.invalid/pricing', retrieved: '2026-01-01' },
]
const pricingOf = rows => ({ schema_version: 1, currency: 'USD', unit: 'per_million_tokens', models: rows })
const planRows = vendor => [
  { id: `${vendor}/base`, vendor, name: 'Base', price_usd_month: 20, claims: [], source_url: 'https://example.invalid/plans', retrieved: '2026-01-01' },
  {
    id: `${vendor}/big`,
    vendor,
    name: 'Big',
    price_usd_month: 100,
    claims: [{ relative_to: `${vendor}/base`, window_kind: 'weekly', multiple: 5, quote: '5x the usage of Base every week', source_url: 'https://example.invalid/plans' }],
    source_url: 'https://example.invalid/plans',
    retrieved: '2026-01-01',
  },
]
const plansOf = rows => ({ schema_version: 1, plans: rows })

function accountOf(id, plan, over = {}) {
  const { config, problems } = normalizeConfig({ submitter: 'tester', accounts: [{ id, adapter: 'sim', plan, cells: CELLS, budget: { max_units: 30 }, ...over }] })
  assert.deepEqual(problems, [])
  return config.accounts[0]
}

async function oneRun(account, { vendor, adapterId, at, rates, seed, step = 0.1, history = [], pricing, shape }) {
  const clock = fakeClock(at)
  const adapter = createSimAdapter({ rates, step, offsetPp: (seed % 7) * 0.013, startPp: 5 + (seed % 11), jitter: 0.15, taskTokens: TASK_TOKENS, seed, sessionRatio: 8, now: clock.now })
  adapter.vendor = vendor
  adapter.id = adapterId
  if (shape) {
    const read = adapter.readMeter.bind(adapter)
    adapter.readMeter = async () => {
      const m = await read()
      return { ...m, windows: shape(m.windows) }
    }
  }
  const result = await runAccount(account, { adapter, pricing, submitter: 'tester', benchVersion: '0.0.0+test', kind: 'scheduled', workRoot: WORK_ROOT, sleep: clock.sleep, now: clock.now, workload: simWorkload, processNames: () => [], history })
  assert.deepEqual(validateResult(result), [])
  return result
}

async function oneBracket(account, { vendor, adapterId, at, rates, seed }) {
  const clock = fakeClock(at)
  const adapter = createSimAdapter({ rates, step: 0.1, offsetPp: 0.02, startPp: 7, taskTokens: TASK_TOKENS, seed, sessionRatio: 8, now: clock.now })
  adapter.vendor = vendor
  adapter.id = adapterId
  let charged = false
  // The session of the desktop app, as the comparison reads it: one task on the large model.
  adapter.desktopSessions = async () => {
    const u = { ...emptyUsage(), input: 1000, output: TASK_TOKENS.feature, requests: 4 }
    if (!charged) {
      adapter.state.visible.push({ at: clock.now().getTime(), pp: rates['sim-large'] * ((u.input + 5 * u.output) / 1e6) })
      charged = true
    }
    return { found: true, usage_by_model: { 'sim-large': u }, lastActivityMs: clock.now().getTime(), requests: 4 }
  }
  const result = await runBracket(account, { adapter, submitter: 'tester', benchVersion: '0.0.0+test', task: 'feature', surfaceAdapter: `${adapterId}-desktop`, model: 'sim-large', effort: 'high', interactive: true, waitForEnter: async () => {}, workDir: WORK_ROOT, sleep: clock.sleep, now: clock.now, workload: simWorkload })
  assert.deepEqual(validateResult(result), [])
  return result
}

/** Three weekly runs of two plans and one desktop comparison, under one vendor label. */
async function dataSet(vendor, adapterId) {
  const pricing = pricingOf(priceRows(vendor))
  const base = accountOf('plan-base', `${vendor}/base`)
  const big = accountOf('plan-big', `${vendor}/big`)
  const bigRates = Object.fromEntries(Object.entries(RATES).map(([m, v]) => [m, v / 5]))
  const start = Date.parse('2026-06-07T03:00:00Z')
  const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const results = []
  const baseRuns = []
  const bigRuns = []
  for (let w = 0; w < 3; w++) {
    baseRuns.push(await oneRun(base, { vendor, adapterId, at: iso(start + w * 7 * DAY), rates: RATES, seed: 11 + w, history: [...baseRuns], pricing }))
    bigRuns.push(await oneRun(big, { vendor, adapterId, at: iso(start + w * 7 * DAY + 4 * 3_600_000), rates: bigRates, seed: 31 + w, history: [...bigRuns], pricing }))
  }
  results.push(...baseRuns, ...bigRuns)
  results.push(await oneBracket(base, { vendor, adapterId, at: iso(start + 15 * DAY), rates: RATES, seed: 51 }))
  return { results, pricing, plans: plansOf(planRows(vendor)) }
}

const A = { vendor: 'vendor-aaa', adapterId: 'harness-aaa' }
const Z = { vendor: 'vendor-zzz', adapterId: 'harness-zzz' }
const relabel = (value, who) => JSON.parse(JSON.stringify(value).replaceAll(who.vendor, 'VENDOR').replaceAll(who.adapterId, 'HARNESS'))

let sets = null
async function bothSets() {
  sets ??= { a: await dataSet(A.vendor, A.adapterId), z: await dataSet(Z.vendor, Z.adapterId) }
  return sets
}

test.after(async () => {
  await rm(WORK_ROOT, { recursive: true, force: true })
})

test('blind test: the same runs under two vendor names give the same result files and the same summary', async () => {
  const { a, z } = await bothSets()
  // The runner and the desktop comparison wrote the same files, apart from the label.
  assert.deepEqual(relabel(a.results, A), relabel(z.results, Z))
  const sa = summarize(a.results, a.pricing, a.plans)
  const sz = summarize(z.results, z.pricing, z.plans)
  assert.deepEqual(relabel(sa, A), relabel(sz, Z))
  // The data set is not empty: both plans have a figure for both cells, the tier check has
  // a ratio and the desktop comparison has a row.
  assert.equal(sa.series.length, 3)
  for (const s of sa.series.filter(x => x.surface === 'cli')) {
    assert.equal(s.cells.length, 2)
    for (const c of s.cells) assert.equal(c.windows[c.main_window_id].status, 'estimate', `${s.key} ${c.model}`)
    assert.ok(s.multiple_range && s.multiple_range.n_cells === 2)
  }
  assert.ok(sa.tier_checks.length >= 2)
  assert.ok(sa.tier_checks.every(t => t.ratio && t.verdict !== 'no_common_cell'))
  assert.ok(sa.surface_checks.length >= 1)
})

test('blind test: two vendors in one summary do not change each other, in either order of the files', async () => {
  const { a, z } = await bothSets()
  const pricing = pricingOf([...a.pricing.models, ...z.pricing.models])
  const plans = plansOf([...a.plans.plans, ...z.plans.plans])
  const alone = summarize(a.results, a.pricing, a.plans)
  const byKey = s => Object.fromEntries(s.series.map(x => [x.key, x]))
  const rows = (list, vendor) => list.filter(t => t.vendor === vendor)
  for (const results of [[...a.results, ...z.results], [...z.results, ...a.results]]) {
    for (const p of [plans, plansOf([...plans.plans].reverse())]) {
      const mixed = summarize(results, pricing, p)
      assert.equal(mixed.series.length, 6)
      const m = byKey(mixed)
      for (const s of alone.series) assert.deepEqual(m[s.key], s, s.key)
      // The other vendor has the same series under its own name.
      const theirs = mixed.series.filter(x => x.vendor === Z.vendor)
      assert.equal(theirs.length, alone.series.length)
      assert.deepEqual(relabel(theirs, Z), relabel(alone.series, A))
      assert.deepEqual(rows(mixed.tier_checks, A.vendor), alone.tier_checks)
      assert.deepEqual(rows(mixed.surface_checks, A.vendor), alone.surface_checks)
      // The other vendor has the same rows under its own name.
      assert.deepEqual(relabel(rows(mixed.tier_checks, Z.vendor), Z), relabel(alone.tier_checks, A))
      assert.deepEqual(relabel(rows(mixed.surface_checks, Z.vendor), Z), relabel(alone.surface_checks, A))
      // No tier check and no desktop comparison crosses from one vendor to the other.
      for (const t of mixed.tier_checks) assert.equal(t.plan_id.split('/')[0], t.base_plan_id.split('/')[0])
    }
  }
})

// The parts of a pooled figure that must not depend on any price.
function headline(summary) {
  const out = []
  for (const s of summary.series) {
    for (const c of s.cells) {
      for (const [id, w] of Object.entries(c.windows)) {
        out.push({
          series: s.key,
          model: c.model,
          effort: c.effort,
          window: id,
          main: c.main_window_id === id,
          axis: c.axis,
          status: w.status,
          slope: w.slope ?? null,
          pp_per_suite: w.pp_per_suite ?? null,
          run_ids: w.run_ids ?? null,
          work_units: c.suite.work_units,
          suites_per_window: w.value?.suites_per_window ?? null,
          suites_per_month: w.value?.suites_per_month ?? null,
          suites_per_plan_usd: w.value?.suites_per_plan_usd ?? null,
          weight_sensitivity: c.weight_sensitivity,
        })
      }
    }
  }
  return out
}

const DOLLAR_FIELDS = ['usd_per_pp', 'monthly_usd', 'multiple']

test('the headline does not read the price table: other prices or no prices leave it as it is', async () => {
  const { a } = await bothSets()
  const priced = summarize(a.results, a.pricing, a.plans)
  const tenfold = summarize(a.results, pricingOf(priceRows(A.vendor, 10)), a.plans)
  const none = summarize(a.results, pricingOf([]), a.plans)
  const otherVendorOnly = summarize(a.results, pricingOf(priceRows('vendor-other')), a.plans)
  assert.ok(headline(priced).length >= 8)
  assert.deepEqual(headline(tenfold), headline(priced))
  assert.deepEqual(headline(none), headline(priced))
  assert.deepEqual(headline(otherVendorOnly), headline(priced))
  assert.deepEqual(none.tier_checks, priced.tier_checks)
  assert.deepEqual(none.surface_checks, priced.surface_checks)
  // Ten times the price gives ten times the dollar figures and nothing else.
  const cellsOf = s => s.series.flatMap(x => x.cells.map(c => ({ key: `${x.key} ${c.model}`, c })))
  const ten = Object.fromEntries(cellsOf(tenfold).map(x => [x.key, x.c]))
  for (const { key, c } of cellsOf(priced)) {
    assert.ok(c.suite.usd > 0, key)
    assert.ok(Math.abs(ten[key].suite.usd / c.suite.usd - 10) < 1e-9, key)
    const v = c.windows[c.main_window_id].value
    const v10 = ten[key].windows[c.main_window_id].value
    if (v.multiple) assert.ok(Math.abs(v10.multiple.median / v.multiple.median - 10) < 1e-9, key)
  }
  // With no price row, every dollar figure is null. None is zero.
  for (const s of [none, otherVendorOnly]) {
    for (const x of s.series) {
      assert.equal(x.multiple_range, null, x.key)
      for (const c of x.cells) {
        assert.equal(c.suite.usd, null)
        assert.equal(c.suite.usd_as_reported, null)
        for (const w of Object.values(c.windows)) for (const f of DOLLAR_FIELDS) assert.equal(w.value?.[f] ?? null, null, `${x.key} ${c.model} ${f}`)
      }
    }
  }
})

// ---------------------------------------------------------------------------------------
// Meters of other shapes
//
// A plan can have only a session window, only a monthly window, only windows for a group of
// models, a window of an unknown length, or a meter that counts requests. Each shape goes
// through the same runner and the same analysis, and each gets a figure or a plain "no
// figure". The dollar fields are null where no price row exists. They are never zero.

const SHAPES = {
  'session only': { shape: ws => ws.filter(w => w.kind === 'session'), main: 'session', kind: 'session', perMonth: false },
  'monthly only': { shape: ws => ws.filter(w => w.kind === 'weekly').map(w => ({ ...w, id: 'monthly', kind: 'monthly' })), main: 'monthly', kind: 'monthly', perMonth: true },
  'weekly only': { shape: ws => ws.filter(w => w.kind === 'weekly'), main: 'weekly', kind: 'weekly', perMonth: true },
  'daily only': { shape: ws => ws.filter(w => w.kind === 'weekly').map(w => ({ ...w, id: 'daily', kind: 'daily' })), main: 'daily', kind: 'daily', perMonth: true },
  'a window of another length': { shape: ws => ws.filter(w => w.kind === 'weekly').map(w => ({ ...w, id: 'other:72h', kind: 'other', primary: null })), main: 'other:72h', kind: 'other', perMonth: false },
  'scoped windows only': { shape: ws => ws.filter(w => w.kind === 'weekly').map(w => ({ ...w, id: 'weekly:group-a', scope: 'group a', primary: null })), main: 'weekly:group-a', kind: 'weekly', perMonth: true },
  'a meter that counts requests': { shape: ws => ws.filter(w => w.kind === 'weekly').map(w => ({ id: 'requests', kind: 'monthly', unit: 'count', used_pp: Math.round(w.used_pp * 10), step_pp: 1 })), main: 'requests', kind: 'monthly', count: true },
}

for (const [name, spec] of Object.entries(SHAPES)) {
  test(`meter shape: ${name}, with and without price rows`, async () => {
    const vendor = 'vendor-shape'
    const budget = { max_units: 24, max_pp: { session: 25, daily: 10, weekly: 2, monthly: 2, other: 2 } }
    const account = accountOf('plan-shape', `${vendor}/base`, { budget })
    const pricing = pricingOf(priceRows(vendor))
    const runs = []
    for (let w = 0; w < 2; w++) {
      const at = new Date(Date.parse('2026-06-07T03:00:00Z') + w * 7 * DAY).toISOString().replace(/\.\d{3}Z$/, 'Z')
      runs.push(await oneRun(account, { vendor, adapterId: 'harness-shape', at, rates: RATES, seed: 71 + w, history: [...runs], pricing, shape: spec.shape }))
    }
    for (const r of runs) assert.ok(['ok', 'partial'].includes(r.status), `${r.status}: ${r.status_detail}`)
    const plans = plansOf(planRows(vendor))
    const priced = summarize(runs, pricing, plans)
    const unpriced = summarize(runs, pricingOf([]), plans)
    const unknownPlan = summarize(runs, pricing, plansOf([]))
    assert.deepEqual(headline(unpriced), headline(priced))
    for (const s of [priced, unpriced, unknownPlan]) {
      assert.equal(s.series.length, 1)
      const x = s.series[0]
      assert.equal(x.main_window.id, spec.main)
      assert.equal(x.main_window.kind, spec.kind)
      assert.equal(x.cells.length, 2)
      for (const c of x.cells) {
        assert.equal(c.main_window_id, spec.main, c.model)
        const w = c.windows[spec.main]
        assert.ok(['estimate', 'upper_only', 'none', 'inconsistent'].includes(w.status), w.status)
        if (spec.count) {
          // Counts are not a share of a window, so there is no figure per window or month.
          assert.equal(w.value, null)
          continue
        }
        assert.equal(w.status, 'estimate', `${name} ${c.model}`)
        assert.ok(w.pp_per_suite.lo > 0 && w.pp_per_suite.lo <= w.pp_per_suite.median && w.pp_per_suite.median <= w.pp_per_suite.hi)
        assert.ok(w.value.suites_per_window.median > 0)
        if (spec.perMonth) assert.ok(w.value.suites_per_month.median > 0)
        else assert.equal(w.value.suites_per_month, null, 'a window with no fixed length is not converted to a month')
        // Every number in the value block is positive or null. Zero would read as "free".
        for (const [field, range] of Object.entries(w.value)) {
          if (range && typeof range === 'object') for (const v of Object.values(range)) assert.ok(v === null || v > 0, `${name} ${c.model} ${field}`)
        }
      }
    }
    for (const c of unpriced.series[0].cells) {
      assert.equal(c.suite.usd, null)
      for (const w of Object.values(c.windows)) for (const f of DOLLAR_FIELDS) assert.equal(w.value?.[f] ?? null, null, `${c.model} ${f}`)
    }
    assert.equal(unpriced.series[0].multiple_range, null)
    // A plan with no row has no price. The figures that need no price stay.
    assert.equal(unknownPlan.series[0].plan_known, false)
    assert.equal(unknownPlan.series[0].price_usd_month, null)
    assert.equal(unknownPlan.series[0].multiple_range, null)
    for (const c of unknownPlan.series[0].cells) {
      for (const w of Object.values(c.windows)) {
        assert.equal(w.value?.suites_per_plan_usd ?? null, null)
        assert.equal(w.value?.multiple ?? null, null)
      }
    }
  })
}

// ---------------------------------------------------------------------------------------
// Adversarial neutrality & parity checks

test('adversarial: cross-model cheap meter_probe tokens do not deflate workload pp_per_suite even at 10x scale', () => {
  // Simulate a heavy model (rate 20 pp/wu) bracketed by a cheap probe model (rate 0.05 pp/wu)
  // vs the exact same workload on a free-meter harness. Increasing probe tokens 10x must
  // not inflate the heavy model's work denominator or bias its pp_per_suite downward.
  const makeRun = ({ vendor, probeWu }) => {
    const events = []
    let seq = 0
    let pp = 10
    let t = Date.parse('2026-12-20T03:00:00Z')
    const iso = () => {
      const s = new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')
      t += 60_000
      return s
    }
    const read = () => {
      if (probeWu > 0) {
        pp += 0.05 * probeWu
        events.push({
          seq: seq++,
          type: 'unit',
          at: iso(),
          role: 'meter_probe',
          cell: { model: 'cheap-probe', effort: null },
          task: 'meter_probe',
          duration_ms: 500,
          ok: true,
          usage_by_model: { 'cheap-probe': { ...emptyUsage(), input: Math.round(probeWu * 1e6) } },
        })
      }
      events.push({
        seq: seq++,
        type: 'meter',
        at: iso(),
        source: probeWu > 0 ? 'probed' : 'free',
        free: probeWu === 0,
        windows: [{ id: 'weekly', kind: 'weekly', primary: true, used_pp: Math.floor(pp * 10) / 10, step_pp: 0.1, resets_at: '2026-12-27T00:00:00Z' }],
      })
    }
    read()
    read()
    const tasks = [['t1', 0.05], ['t2', 0.1], ['t3', 0.15]]
    for (let s = 0; s < 3; s++) {
      for (const [task, wu] of tasks) {
        pp += 20 * wu
        events.push({
          seq: seq++,
          type: 'unit',
          at: iso(),
          role: 'suite',
          cell: { model: 'heavy-model', effort: 'high' },
          task,
          duration_ms: 1000,
          ok: true,
          usage_by_model: { 'heavy-model': { ...emptyUsage(), input: Math.round(wu * 1e6) } },
        })
        read()
      }
    }
    return {
      schema_version: SCHEMA_VERSION,
      protocol_version: PROTOCOL_VERSION,
      run_id: `20261220T030000Z-${vendor}-cli`,
      kind: 'scheduled',
      status: 'ok',
      submitter: 'tester',
      account: { id: `acct-${vendor}`, plan: `${vendor}/base`, vendor },
      harness: { adapter: 'sim', surface: 'cli', version: '1.0.0', os: 'linux', bench_version: '0.0.0+test' },
      started_at: '2026-12-20T03:00:00Z',
      finished_at: iso(),
      workload: { suite: ['t1', 't2', 't3'] },
      events,
      flags: [],
    }
  }
  const freeRun = analyzeResult(makeRun({ vendor: 'v-free', probeWu: 0 }), pricingOf([]))
  const smallProbe = analyzeResult(makeRun({ vendor: 'v-p1', probeWu: 0.02 }), pricingOf([]))
  const bigProbe = analyzeResult(makeRun({ vendor: 'v-p10', probeWu: 0.2 }), pricingOf([]))
  const truth = 20 * (0.05 + 0.1 + 0.15) // 6.0 pp per suite
  for (const a of [freeRun, smallProbe, bigProbe]) {
    const w = a.cells[0].windows.weekly
    assert.equal(w.status, 'estimate')
    assert.ok(Math.abs(w.work_spanned - 0.9) < 1e-9, `cross-model probe must not inflate work_spanned: ${w.work_spanned}`)
    assert.ok(w.pp_per_suite.lo <= truth + 0.1 && w.pp_per_suite.hi >= truth - 0.1, JSON.stringify(w.pp_per_suite))
    // Must not underestimate workload rate due to probe tokens in denominator.
    assert.ok(w.pp_per_suite.median >= truth * 0.95, `median ${w.pp_per_suite.median} vs truth ${truth}`)
  }
  assert.ok(bigProbe.flags.includes('meter_requests_over_5pct_of_work'))
})

test('adversarial: fixed-offset coarse grids are detected by displayStep without false positives', () => {
  assert.equal(displayStep([[9.5, 10.5, 12.5], [21.5, 22.5]], 0.1), 1)
  assert.equal(displayStep([[19.718, 20.718, 22.718]], 0.001), 1)
  // Equal rises in one run stay at declared step (regular work on a fine meter).
  assert.equal(displayStep([[10.5, 11.5, 12.5]], 0.1), 0.1)
})

test('adversarial: weight_sensitivity_unfit exposes inconsistent alternate weightings instead of hiding them as null', () => {
  // Construct a fine-meter run where the true meter weighs cache_read at 0.05 (WORK_WEIGHTS
  // fits within tolerance), while flat weights (cache_read = 1.0) make the readings unfit.
  const events = []
  let seq = 0
  let pp = 10
  let t = Date.parse('2026-12-20T03:00:00Z')
  const iso = () => {
    const s = new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')
    t += 60_000
    return s
  }
  const read = () => events.push({ seq: seq++, type: 'meter', at: iso(), source: 'sim', windows: [{ id: 'weekly', kind: 'weekly', primary: true, used_pp: Math.round(pp * 100) / 100, step_pp: 0.01, resets_at: '2026-12-27T00:00:00Z' }] })
  read()
  read()
  const units = [
    ['t1', { input: 50_000, cache_read: 950_000, output: 1_000 }],
    ['t2', { input: 50_000, cache_read: 0, output: 100_000 }],
    ['t3', { input: 10_000, cache_read: 900_000, output: 2_000 }],
  ]
  for (let s = 0; s < 2; s++) {
    for (const [task, u] of units) {
      const full = { ...emptyUsage(), ...u }
      const wu = (full.input * WORK_WEIGHTS.input + full.cache_read * WORK_WEIGHTS.cache_read + full.output * WORK_WEIGHTS.output) / 1e6
      pp += 10 * wu
      events.push({ seq: seq++, type: 'unit', at: iso(), role: 'suite', cell: { model: 'm1', effort: 'high' }, task, duration_ms: 1000, ok: true, usage_by_model: { m1: full } })
      read()
    }
  }
  const r = {
    schema_version: SCHEMA_VERSION,
    protocol_version: PROTOCOL_VERSION,
    run_id: '20261220T030000Z-ws-cli',
    kind: 'scheduled',
    status: 'ok',
    submitter: 'tester',
    account: { id: 'acct-ws', plan: 'vw/base', vendor: 'vw' },
    harness: { adapter: 'sim', surface: 'cli', version: '1.0.0', os: 'linux', bench_version: '0.0.0+test' },
    started_at: '2026-12-20T03:00:00Z',
    finished_at: iso(),
    workload: { suite: ['t1', 't2', 't3'] },
    events,
    flags: [],
  }
  const s = summarize([r], pricingOf([]), plansOf(planRows('vw')))
  const cell = s.series[0].cells[0]
  assert.equal(cell.windows.weekly.status, 'estimate')
  assert.equal(cell.weight_sensitivity_unfit, true, 'inconsistent alternate weights must be surfaced, not hidden as null')
})

test('adversarial: data/pricing.json and data/plans.json cover all built-in adapter vendors with verified primary rows', async () => {
  const pricing = JSON.parse(await readFile(path.join(ROOT, 'data', 'pricing.json'), 'utf8'))
  const plans = JSON.parse(await readFile(path.join(ROOT, 'data', 'plans.json'), 'utf8'))
  const requiredVendors = ['anthropic', 'google', 'openai']
  for (const v of requiredVendors) {
    const pRows = pricing.models.filter(m => m.vendor === v)
    const plRows = plans.plans.filter(p => p.vendor === v)
    assert.ok(pRows.length >= 3, `pricing.json missing rows for ${v}`)
    assert.ok(plRows.length >= 3, `plans.json missing rows for ${v}`)
    assert.ok(pRows.every(m => m.verified === 'primary_page' && /^https:\/\//.test(m.source_url)), `pricing.json ${v} must be primary_page verified`)
    assert.ok(plRows.every(p => p.verified === 'primary_page' && /^https:\/\//.test(p.source_url)), `plans.json ${v} must be primary_page verified`)
  }
})
