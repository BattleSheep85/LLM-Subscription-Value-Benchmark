import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { normalizeConfig, loadConfig, findPlaceholders, DEFAULTS } from '../bench/config.mjs'
import { ADAPTER_CONFIG_KEYS, ADAPTER_IDS } from '../bench/adapters/index.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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
  assert.equal(problemsOf({ submitter: 'tester', accounts: [acct({ id: 'me@example.com' })] }).length, 1, 'one message for one fault')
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
    await writeFile(good, JSON.stringify({ submitter: 'tester', accounts: [acct({ adapter: 'claude-code', config_dir: 'c' })] }))
    const cfg = await loadConfig(good)
    assert.equal(cfg.accounts[0].config_dir, path.join(dir, 'c'))
    // A file names its adapters by id. An adapter that does not exist is reported once.
    const unknown = path.join(dir, 'unknown.json')
    await writeFile(unknown, JSON.stringify({ submitter: 'tester', accounts: [acct({ adapter: 'sim', config_dir: 'c' })] }))
    await assert.rejects(loadConfig(unknown), e => /accounts\[0\]\.adapter "sim" is not a known adapter \(known: /.test(e.message) && !/config_dir/.test(e.message))
    // A misspelled key stops the load. The default must not stay in force in silence.
    const typo = path.join(dir, 'typo.json')
    await writeFile(typo, JSON.stringify({ submitter: 'tester', accounts: [acct({ adapter: 'claude-code', budget: { max_unit: 5 } })] }))
    await assert.rejects(loadConfig(typo), /accounts\[0\]\.budget\.max_unit is not a known key \(did you mean "max_units"\?\)/)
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

test('limits are checked before a run can start', () => {
  // The adapter of this account is the one that reads the meter options checked below.
  const base = { submitter: 'tester', accounts: [{ id: 'a', adapter: 'antigravity', plan: 'tv/base', cells: [{ model: 'm' }] }] }
  assert.deepEqual(normalizeConfig(base).problems, [])
  const withAcct = over => normalizeConfig({ ...base, accounts: [{ ...base.accounts[0], ...over }] }).problems.join('\n')
  assert.match(withAcct({ budget: { max_pp: { weekly: 250 } } }), /budget\.max_pp\.weekly must be a number from 0 to 100/)
  assert.match(withAcct({ budget: { stop_at_used_pp: 120 } }), /stop_at_used_pp/)
  assert.match(withAcct({ budget: { max_units: 2.5 } }), /max_units/)
  assert.match(withAcct({ budget: { max_minutes: 'ten' } }), /max_minutes/)
  assert.match(withAcct({ budget: { ignore_windows: 'weekly' } }), /ignore_windows/)
  assert.match(withAcct({ meter: { every_units: 0 } }), /meter\.every_units/)
  assert.match(withAcct({ meter: { reads: 0 } }), /meter\.reads must be a whole number from 1 to 15/)
  assert.match(withAcct({ meter: { reads_on_change: 'three' } }), /meter\.reads_on_change/)
  assert.match(withAcct({ meter: { read_gap_seconds: -1 } }), /meter\.read_gap_seconds/)
  assert.match(withAcct({ meter: { read_timeout_seconds: 0 } }), /meter\.read_timeout_seconds/)
  assert.match(withAcct({ meter: { step_pp: 0 } }), /meter\.step_pp/)
  assert.equal(withAcct({ meter: { reads: 1, reads_on_change: 3, read_gap_seconds: 2, read_timeout_seconds: 60, step_pp: 0.01 } }), '')
  assert.match(withAcct({ idle: { attempts: 0 } }), /idle\.attempts/)
  assert.match(withAcct({ unit_timeout_seconds: 1 }), /unit_timeout_seconds/)
  assert.match(withAcct({ filler: 'always' }), /filler/)
  assert.equal(withAcct({ filler: { model: 'm', effort: 'high' } }), '')
  assert.equal(withAcct({ filler: 'none', budget: { max_pp: { weekly: 0.5 } } }), '')
  // Defaults given at the top level are checked through each account too.
  assert.match(normalizeConfig({ ...base, defaults: { budget: { max_pp: { session: -1 } } } }).problems.join('\n'), /max_pp\.session/)
})

// ---- the built-in limits ----

test('the built-in budget: a small cap for every window kind, and the stale meter limits', () => {
  assert.deepEqual(DEFAULTS.budget.max_pp, { session: 25, daily: 10, weekly: 2, monthly: 2, other: 2 })
  assert.equal(DEFAULTS.budget.stale_meter_factor, 3)
  assert.equal(DEFAULTS.budget.max_units_without_movement, 30)
  const { config, problems } = norm({ submitter: 'tester', accounts: [acct()] })
  assert.deepEqual(problems, [])
  assert.equal(config.accounts[0].budget.max_pp.other, 2, 'a window of an unknown kind has a small budget too')
  assert.equal(config.accounts[0].budget.stale_meter_factor, 3)
  const bad = over => problemsOf({ submitter: 'tester', accounts: [acct({ budget: over })] }).join('\n')
  assert.match(bad({ stale_meter_factor: 0.5 }), /budget\.stale_meter_factor must be a number from 1 to 100/)
  assert.match(bad({ stale_meter_factor: 101 }), /budget\.stale_meter_factor/)
  assert.match(bad({ stale_meter_factor: '3' }), /budget\.stale_meter_factor/)
  assert.equal(bad({ stale_meter_factor: 5 }), '')
  assert.match(bad({ max_units_without_movement: 0 }), /budget\.max_units_without_movement must be a whole number/)
  assert.equal(bad({ max_units_without_movement: 12 }), '')
})

// ---- unknown keys ----

test('a key the loader does not know is an error at every level, with a hint', () => {
  const one = (raw, re) => {
    const p = problemsOf(raw)
    assert.ok(p.some(x => re.test(x)), `expected a problem matching ${re}, got:\n${p.join('\n')}`)
  }
  const ok = { submitter: 'tester', accounts: [acct()] }
  one({ ...ok, submiter: 'x' }, /^submiter is not a known key \(did you mean "submitter"\?\)$/)
  one({ ...ok, git: { publsh: true } }, /^git\.publsh is not a known key \(did you mean "publish"\?\)$/)
  one({ ...ok, defaults: { budgets: {} } }, /^defaults\.budgets is not a known key \(did you mean "budget"\?\)$/)
  one({ ...ok, defaults: { budget: { max_unit: 3 } } }, /^defaults\.budget\.max_unit is not a known key \(did you mean "max_units"\?\)$/)
  one({ ...ok, defaults: { budget: { max_pp: { weeky: 3 } } } }, /^defaults\.budget\.max_pp\.weeky is not a known key \(did you mean "weekly"\?\)$/)
  one({ ...ok, defaults: { idle: { wait_second: 3 } } }, /^defaults\.idle\.wait_second is not a known key/)
  one({ ...ok, defaults: { meter: { reads: 3 } } }, /^defaults\.meter\.reads is not a known key.*go in the "meter" object of the account/)
  const withAcct = over => ({ submitter: 'tester', accounts: [acct(over)] })
  one(withAcct({ allow_overage_enable: true }), /^accounts\[0\]\.allow_overage_enable is not a known key \(did you mean "allow_overage_enabled"\?\)$/)
  one(withAcct({ idle: { idel: 1 } }), /^accounts\[0\]\.idle\.idel is not a known key$/)
  one(withAcct({ idle: { atempts: 1 } }), /^accounts\[0\]\.idle\.atempts is not a known key \(did you mean "attempts"\?\)$/)
  one(withAcct({ budget: { stop_at_use_pp: 50 } }), /^accounts\[0\]\.budget\.stop_at_use_pp is not a known key \(did you mean "stop_at_used_pp"\?\)$/)
  one(withAcct({ budget: { max_pp: { week: 1 } } }), /^accounts\[0\]\.budget\.max_pp\.week is not a known key \(did you mean "weekly"\?\)$/)
  one(withAcct({ meter: { setle_seconds: 1 } }), /^accounts\[0\]\.meter\.setle_seconds is not a known key \(did you mean "settle_seconds"\?\)$/)
  one(withAcct({ desktop: { modle: 'm' } }), /^accounts\[0\]\.desktop\.modle is not a known key \(did you mean "model"\?\)$/)
  one(withAcct({ cells: [{ model: 'm', efort: 'low' }] }), /^accounts\[0\]\.cells\[0\]\.efort is not a known key \(did you mean "effort"\?\)$/)
  one(withAcct({ filler: { model: 'm', efort: 'low' } }), /^accounts\[0\]\.filler\.efort is not a known key \(did you mean "effort"\?\)$/)
  // The limit that the misspelled key was meant to set is still the default. That is why
  // the load must fail.
  const { config } = norm(withAcct({ budget: { stop_at_used: 50 } }))
  assert.equal(config.accounts[0].budget.stop_at_used_pp, DEFAULTS.budget.stop_at_used_pp)
})

test('notes are allowed everywhere: a key that starts with "_comment" is no error', () => {
  const raw = {
    _comment: 'top',
    submitter: 'tester',
    git: { _comment: 'x' },
    defaults: { _comment_1: 'x', budget: { _comment: 'x', max_pp: { _comment: 'x' } } },
    accounts: [acct({ _comment: 'x', _comment_plan: 'y', idle: { _comment: 'x' }, cells: [{ model: 'm1', _comment: 'x' }] })],
  }
  assert.deepEqual(problemsOf(raw), [])
})

test('keys of one adapter are known for that adapter only', () => {
  const withAcct = over => problemsOf({ submitter: 'tester', accounts: [{ id: 'a', plan: 'tv/base', cells: [{ model: 'm' }], ...over }] }).join('\n')
  assert.equal(withAcct({ adapter: 'claude-code', config_dir: 'c', scrub_env: true, keep_env: ['X'], command: ['x'], meter: { probe_model: 'm' } }), '')
  assert.equal(withAcct({ adapter: 'codex', use_user_config: false, expect_plan_type: 'plus', meter: { sources: ['a'], probe_effort: 'low' } }), '')
  assert.equal(withAcct({ adapter: 'antigravity', print_timeout: '10m', meter: { reads: 2 } }), '')
  // The same keys under another adapter are errors, and the message names the adapter.
  assert.match(withAcct({ adapter: 'claude-code', meter: { reads: 2 } }), /^accounts\[0\]\.meter\.reads is not a known key for the adapter "claude-code"$/m)
  assert.match(withAcct({ adapter: 'claude-code', use_user_config: true }), /accounts\[0\]\.use_user_config is not a known key for the adapter "claude-code"/)
  assert.match(withAcct({ adapter: 'codex', print_timeout: '10m' }), /accounts\[0\]\.print_timeout is not a known key for the adapter "codex"/)
  assert.match(withAcct({ adapter: 'antigravity', meter: { probe_model: 'm' } }), /accounts\[0\]\.meter\.probe_model is not a known key for the adapter "antigravity"/)
  assert.match(withAcct({ adapter: 'command', config_dir: 'c' }), /accounts\[0\]\.config_dir is not a known key for the adapter "command"/)
  // A typo in an adapter key gets the same hint as any other key.
  assert.match(withAcct({ adapter: 'claude-code', scrub_envs: true }), /scrub_envs is not a known key for the adapter "claude-code" \(did you mean "scrub_env"\?\)/)
})

test('the table of adapter keys covers every adapter and every key an adapter reads', async () => {
  assert.deepEqual(Object.keys(ADAPTER_CONFIG_KEYS).sort(), [...ADAPTER_IDS].sort())
  const core = new Set(['id', 'adapter', 'plan', 'enabled', 'unattended', 'cells', 'idle', 'budget', 'meter', 'suites_per_cell', 'unit_timeout_seconds', 'filler', 'allow_overage_enabled', 'allow_billing_unknown', 'desktop'])
  const coreMeter = new Set(['settle_seconds', 'final_wait_seconds', 'every_units'])
  for (const [id, keys] of Object.entries(ADAPTER_CONFIG_KEYS)) {
    for (const k of [...keys.account, ...keys.meter]) assert.match(k, /^[a-z][a-z_]*$/)
    assert.ok(!keys.account.some(k => core.has(k)), `${id}: an adapter key has the name of a key that every account has`)
    // An adapter that exports its own list must export the same list.
    const mod = await import(`../bench/adapters/${id}.mjs`)
    if (mod.CONFIG_KEYS) {
      assert.deepEqual([...mod.CONFIG_KEYS.account].sort(), [...keys.account].sort(), `${id}: CONFIG_KEYS.account differs from ADAPTER_CONFIG_KEYS`)
      assert.deepEqual([...mod.CONFIG_KEYS.meter].sort(), [...keys.meter].sort(), `${id}: CONFIG_KEYS.meter differs from ADAPTER_CONFIG_KEYS`)
    }
    // Each adapter reads its options as account.<key>, account.meter.<key> or through the
    // local name meterCfg. Every such key in the source must be in the table, or the loader
    // would refuse an option that the adapter documents.
    const src = await readFile(path.join(ROOT, 'bench', 'adapters', `${id}.mjs`), 'utf8')
    const code = src.split('\n').filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n')
    for (const [, k] of code.matchAll(/\baccount\.([a-z_]+)\b/g)) {
      if (!core.has(k)) assert.ok(keys.account.includes(k), `bench/adapters/${id}.mjs reads account.${k}, which ADAPTER_CONFIG_KEYS does not list`)
    }
    for (const [, k] of code.matchAll(/\b(?:account\.meter\??|meterCfg)\.([a-z_]+)\b/g)) {
      if (!coreMeter.has(k)) assert.ok(keys.meter.includes(k), `bench/adapters/${id}.mjs reads meter.${k}, which ADAPTER_CONFIG_KEYS does not list`)
    }
  }
})

// ---- switches ----

test('the two "accept the risk" switches are booleans', () => {
  const withAcct = over => problemsOf({ submitter: 'tester', accounts: [acct(over)] }).join('\n')
  assert.equal(withAcct({ allow_billing_unknown: true, allow_overage_enabled: false }), '')
  assert.match(withAcct({ allow_billing_unknown: 'yes' }), /accounts\[0\]\.allow_billing_unknown must be true or false/)
  assert.match(withAcct({ allow_overage_enabled: 1 }), /accounts\[0\]\.allow_overage_enabled must be true or false/)
  const { config } = norm({ submitter: 'tester', accounts: [acct({ allow_billing_unknown: true })] })
  assert.equal(config.accounts[0].allow_billing_unknown, true)
})

// ---- names that become folders ----

test('an account id is a safe folder name: no separator, no "..", no "@" or ":"', () => {
  const idProblems = id => problemsOf({ submitter: 'tester', accounts: [acct({ id })] })
  for (const id of ['plan-a', 'Plan_A.2', 'x'.repeat(64), '7']) assert.deepEqual(idProblems(id), [], id)
  for (const id of ['a/../../etc', '../x', 'a/b', 'a\\b', 'a..b', 'a:b', 'plan@home', 'a+b', '.hidden', 'x'.repeat(65), 'nul', 'trailing.']) {
    const p = idProblems(id)
    assert.ok(p.some(x => /^accounts\[0\]\.id must be a short label with no personal data/.test(x)), `${id}: ${p.join(' | ')}`)
  }
  // The message says which characters are allowed.
  assert.match(idProblems('plan@home')[0], /letters, digits, "_", "\." and "-", at most 64 characters/)
  assert.match(idProblems('a..b')[0], /must not contain "\.\."/)
})

test('labels that go into public result files are checked for private data before a run', () => {
  const p = over => problemsOf({ submitter: 'tester', accounts: [acct(over)] }).join('\n')
  assert.match(p({ cells: [{ model: 'sk-abcdefgh12345678' }] }), /accounts\[0\]\.cells\[0\]\.model looks like a credential\. Result files are public/)
  assert.match(p({ plan: 'v/123e4567-e89b-12d3-a456-426614174000' }), /accounts\[0\]\.plan looks like an account or session id/)
  assert.match(p({ desktop: { model: 'someone@example.com' } }), /accounts\[0\]\.desktop\.model looks like an e-mail address/)
  // An account id can have the shape of an id: the owner chose it as a label.
  assert.equal(p({ id: '123e4567-e89b-12d3-a456-426614174000' }), '')
})

test('other values are checked for their type', () => {
  const top = over => problemsOf({ submitter: 'tester', accounts: [acct()], ...over }).join('\n')
  assert.match(top({ git: { publish: 'yes' } }), /git\.publish must be true or false/)
  assert.match(top({ git: { remote: '--upload-pack=x' } }), /git\.remote must be a plain git name/)
  assert.match(top({ git: { branch: 'a b' } }), /git\.branch must be a plain git name/)
  assert.match(top({ git: 'origin' }), /git must be an object/)
  assert.match(top({ results_dir: 7 }), /results_dir must be a path/)
  assert.match(top({ defaults: [] }), /defaults must be an object/)
  const a = over => problemsOf({ submitter: 'tester', accounts: [acct(over)] }).join('\n')
  assert.match(a({ enabled: 'no' }), /accounts\[0\]\.enabled must be true or false/)
  assert.match(a({ unattended: 0 }), /accounts\[0\]\.unattended must be true or false/)
  assert.match(a({ budget: 5 }), /accounts\[0\]\.budget must be an object/)
  assert.match(a({ desktop: { wait_minutes: 0 } }), /desktop\.wait_minutes/)
  assert.equal(a({ desktop: { adapter: 'sim-desktop', model: 'm', effort: 'low', wait_minutes: 20 } }), '')
})

// ---- placeholders ----

test('findPlaceholders lists example values that were not replaced, per account', async () => {
  const { config, problems } = norm({
    submitter: 'your-public-handle',
    accounts: [
      acct({ cells: [{ model: 'replace-with-model-id', effort: 'low' }] }),
      acct({ id: 'acct-b', filler: { model: 'REPLACE-WITH-a-model' } }),
      acct({ id: 'acct-c' }),
    ],
  })
  assert.deepEqual(problems, [], 'the loader accepts them, so doctor and the dry run can point at them')
  const found = findPlaceholders(config)
  assert.deepEqual(found.map(f => [f.account, f.where]), [[null, 'submitter'], ['acct-a', 'cells[0].model'], ['acct-b', 'filler.model']])
  assert.equal(found[0].value, 'your-public-handle')
  assert.deepEqual(findPlaceholders(norm({ submitter: 'tester', accounts: [acct()] }).config), [])
  // The example file has them, and it still loads.
  const example = JSON.parse(await readFile(path.join(ROOT, 'config.example.json'), 'utf8'))
  const ex = normalizeConfig(example, ROOT, { requireKnownAdapter: true })
  assert.deepEqual(ex.problems, [])
  assert.ok(findPlaceholders(ex.config).some(f => f.account === null && f.where === 'submitter'))
})
