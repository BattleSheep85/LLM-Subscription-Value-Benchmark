import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { normalizeConfig, loadConfig, DEFAULTS } from '../bench/config.mjs'

const base = path.resolve(os.tmpdir(), 'cfg-base')
const acct = (over = {}) => ({ id: 'acct-a', adapter: 'sim', plan: 'v/base', cells: [{ model: 'm1', effort: 'low' }], ...over })
const norm = (raw, dir = base) => normalizeConfig(raw, dir)

test('defaults are applied to every account', () => {
  const { config, problems } = norm({ submitter: 'tester', accounts: [acct(), acct({ id: 'acct-b', cells: [{ model: 'm2' }] })] })
  assert.deepEqual(problems, [])
  const [a, b] = config.accounts
  assert.deepEqual(a.idle, DEFAULTS.idle)
  assert.deepEqual(a.budget, DEFAULTS.budget)
  assert.deepEqual(a.meter, DEFAULTS.meter)
  assert.equal(a.suites_per_cell, DEFAULTS.suites_per_cell)
  assert.equal(a.unit_timeout_seconds, DEFAULTS.unit_timeout_seconds)
  assert.equal(a.filler, 'rotate')
  assert.equal(a.enabled, true)
  assert.deepEqual(b.cells, [{ model: 'm2', effort: null }], 'a missing effort becomes null')
  assert.equal(config.results_dir, path.resolve(base, 'data/results'))
  assert.equal(config.work_dir, null)
  assert.deepEqual(config.git, { publish: false, remote: 'origin', branch: 'main' })
})

test('the defaults object is not shared or changed by a merge', () => {
  const { config } = norm({ submitter: 'tester', accounts: [acct({ budget: { max_pp: { weekly: 9 } } })] })
  config.accounts[0].budget.max_pp.session = 99
  assert.equal(DEFAULTS.budget.max_pp.weekly, 2)
  assert.equal(DEFAULTS.budget.max_pp.session, 25)
})

test('file-level defaults merge deeply, and per-account values override them', () => {
  const { config, problems } = norm({
    submitter: 'tester',
    defaults: { budget: { max_pp: { weekly: 4 }, max_units: 20 }, meter: { settle_seconds: 5 }, filler: 'none', suites_per_cell: 2 },
    accounts: [
      acct(),
      acct({ id: 'acct-b', budget: { max_pp: { session: 50 } }, idle: { attempts: 1 }, filler: { model: 'm1', effort: 'high' }, suites_per_cell: 3, unit_timeout_seconds: 60, enabled: false }),
    ],
  })
  assert.deepEqual(problems, [])
  const [a, b] = config.accounts
  assert.deepEqual(a.budget.max_pp, { ...DEFAULTS.budget.max_pp, weekly: 4 })
  assert.equal(a.budget.max_units, 20)
  assert.equal(a.budget.max_minutes, DEFAULTS.budget.max_minutes)
  assert.deepEqual(a.meter, { ...DEFAULTS.meter, settle_seconds: 5 })
  assert.equal(a.filler, 'none')
  assert.equal(a.suites_per_cell, 2)
  assert.deepEqual(b.budget.max_pp, { ...DEFAULTS.budget.max_pp, weekly: 4, session: 50 })
  assert.deepEqual(b.idle, { ...DEFAULTS.idle, attempts: 1 })
  assert.deepEqual(b.filler, { model: 'm1', effort: 'high' })
  assert.equal(b.suites_per_cell, 3)
  assert.equal(b.unit_timeout_seconds, 60)
  assert.equal(b.enabled, false)
})

test('paths resolve against the configuration folder', () => {
  const { config } = norm({ submitter: 'tester', results_dir: 'out', work_dir: 'work', accounts: [acct({ config_dir: 'cfg' })] })
  assert.equal(config.results_dir, path.resolve(base, 'out'))
  assert.equal(config.work_dir, path.resolve(base, 'work'))
  assert.equal(config.accounts[0].config_dir, path.resolve(base, 'cfg'))
})

test('git settings merge with their defaults', () => {
  const { config } = norm({ submitter: 'tester', git: { publish: true }, accounts: [acct()] })
  assert.deepEqual(config.git, { publish: true, remote: 'origin', branch: 'main' })
})

const problemsOf = raw => norm(raw).problems
const hasProblem = (raw, re) => {
  const p = problemsOf(raw)
  assert.ok(p.some(x => re.test(x)), `expected a problem matching ${re}, got:\n${p.join('\n')}`)
}

test('every validation message', () => {
  hasProblem({ accounts: [acct()] }, /^submitter must be a short public handle/)
  hasProblem({ submitter: 'a b', accounts: [acct()] }, /^submitter must be a short public handle/)
  hasProblem({ submitter: 'x'.repeat(40), accounts: [acct()] }, /^submitter must be a short public handle/)
  hasProblem({ submitter: 'tester' }, /^accounts must be a non-empty list$/)
  hasProblem({ submitter: 'tester', accounts: [] }, /^accounts must be a non-empty list$/)
  hasProblem({ submitter: 'tester', accounts: [null] }, /^accounts\[0\] must be an object$/)
  hasProblem({ submitter: 'tester', accounts: [acct({ id: 'has space' })] }, /^accounts\[0\]\.id must be a short label with no personal data/)
  hasProblem({ submitter: 'tester', accounts: [acct({ id: 42 })] }, /^accounts\[0\]\.id must be a short label/)
  hasProblem({ submitter: 'tester', accounts: [acct({ id: 'me@example.com' })] }, /^accounts\[0\]\.id must not be an e-mail address$/)
  hasProblem({ submitter: 'tester', accounts: [acct(), acct()] }, /^accounts\[1\]\.id "acct-a" is used twice$/)
  hasProblem({ submitter: 'tester', accounts: [acct({ adapter: undefined })] }, /^accounts\[0\]\.adapter is missing$/)
  hasProblem({ submitter: 'tester', accounts: [acct({ plan: undefined })] }, /^accounts\[0\]\.plan must be a plan id/)
  hasProblem({ submitter: 'tester', accounts: [acct({ plan: 'bad plan' })] }, /^accounts\[0\]\.plan must be a plan id/)
  hasProblem({ submitter: 'tester', accounts: [acct({ cells: [] })] }, /^accounts\[0\]\.cells must list at least one/)
  hasProblem({ submitter: 'tester', accounts: [acct({ cells: undefined })] }, /^accounts\[0\]\.cells must list at least one/)
  hasProblem({ submitter: 'tester', accounts: [acct({ cells: { model: 'm' } })] }, /^accounts\[0\]\.cells must list at least one/)
  hasProblem({ submitter: 'tester', accounts: [acct({ cells: 'm' })] }, /^accounts\[0\]\.cells must list at least one/)
  hasProblem({ submitter: 'tester', accounts: [acct({ cells: [{ effort: 'low' }] })] }, /^accounts\[0\]\.cells\[0\]\.model is missing or invalid$/)
  hasProblem({ submitter: 'tester', accounts: [acct({ cells: [{ model: 'bad model' }] })] }, /^accounts\[0\]\.cells\[0\]\.model is missing or invalid$/)
  hasProblem({ submitter: 'tester', accounts: [acct({ cells: [{ model: 'm', effort: 3 }] })] }, /^accounts\[0\]\.cells\[0\]\.effort is invalid$/)
  hasProblem({ submitter: 'tester', accounts: [acct({ cells: [null] })] }, /^accounts\[0\]\.cells\[0\]\.model is missing or invalid$/)
  assert.deepEqual(problemsOf({ submitter: 'tester', accounts: [acct()] }), [])
})

test('normalizeConfig does not throw on a missing or empty file body', () => {
  assert.ok(problemsOf(null).length >= 2)
  assert.ok(problemsOf({}).length >= 2)
})

test('loadConfig reads a file, and reports a missing file, bad JSON and problems', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cfg-test-'))
  try {
    const good = path.join(dir, 'bench.config.json')
    await writeFile(good, JSON.stringify({ submitter: 'tester', accounts: [acct({ config_dir: 'c' })] }))
    const cfg = await loadConfig(good)
    assert.equal(cfg.accounts[0].config_dir, path.join(dir, 'c'))
    await assert.rejects(loadConfig(path.join(dir, 'none.json')), /no configuration file/)
    const bad = path.join(dir, 'bad.json')
    await writeFile(bad, '{ not json')
    await assert.rejects(loadConfig(bad), /is not valid JSON/)
    const wrong = path.join(dir, 'wrong.json')
    await writeFile(wrong, JSON.stringify({ submitter: 'tester', accounts: [] }))
    await assert.rejects(loadConfig(wrong), /accounts must be a non-empty list/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
