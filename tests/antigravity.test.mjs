import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import {
  createAdapter,
  parseVersion,
  compareVersions,
  mapBucket,
  bucketsFromUsage,
  windowsFromBuckets,
  combineReads,
  normalizeUsage,
  inspectConfig,
  countAllowRules,
  noMcpServers,
  agyErrorFrom,
  parseOutputJson,
  MIN_VERSION,
  CONFIG_KEYS,
  SOURCE,
  defaultPrintTimeout,
} from '../bench/adapters/antigravity.mjs'
import { ADAPTER_CONFIG_KEYS } from '../bench/adapters/index.mjs'
import { stepTracker } from '../bench/adapters/common.mjs'
import { runAccount, unitEvent } from '../bench/runner.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { validateResult, findPrivateData, SCHEMA_VERSION, PROTOCOL_VERSION } from '../shared/schema.mjs'
import { validateUsage } from '../shared/cost.mjs'
import { fakeClock } from './fakes/sim-adapter.mjs'

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fakes', 'fake-agy.mjs')
const CELL = { model: 'gemini-4-carbon', effort: 'high' }

async function setup({ scenario = '', version = '1.5.30', extraEnv = {}, account = {}, meter = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-test-'))
  const home = path.join(root, 'home')
  const scratch = path.join(root, 'scratch')
  const work = path.join(root, 'work')
  const state = path.join(root, 'state')
  await mkdir(home, { recursive: true })
  await mkdir(scratch, { recursive: true })
  await mkdir(work, { recursive: true })
  const logFile = path.join(root, 'calls.jsonl')
  const env = { ...process.env, FAKE_AGY_SCENARIO: scenario, FAKE_AGY_VERSION: version, FAKE_AGY_LOG: logFile, FAKE_AGY_STATE: state, ...extraEnv }
  const acct = {
    id: 'agy-a',
    adapter: 'antigravity',
    plan: 'google/test',
    command: ['node', FAKE],
    cells: [CELL],
    meter: { read_gap_seconds: 0, ...meter },
    ...account,
  }
  const adapter = createAdapter(acct, { env, scratchDir: scratch, homeDir: home })
  const calls = async () => {
    try {
      return (await readFile(logFile, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l))
    } catch {
      return []
    }
  }
  const cleanup = () => rm(root, { recursive: true, force: true })
  return { adapter, home, scratch, work, calls, cleanup, root, acct, env }
}

/** Wrap adapter outputs in a minimal result file and validate it. */
function validateEvents(parts) {
  let seq = 0
  const at = '2026-12-17T10:00:00Z'
  const events = []
  for (const p of parts) {
    if (p.kind === 'meter') {
      const e = { seq: seq++, type: 'meter', at, windows: p.m.windows, source: p.m.source }
      if (p.m.free) e.free = true
      if (p.m.note) e.note = p.m.note
      events.push(e)
    } else {
      events.push({ seq: seq++, ...unitEvent(at, 'suite', p.cell ?? CELL, 'explain', p.r, null) })
    }
  }
  const result = {
    schema_version: SCHEMA_VERSION,
    protocol_version: PROTOCOL_VERSION,
    run_id: 'test-run-agy',
    kind: 'manual',
    status: 'partial',
    submitter: 'tester',
    account: { id: 'agy-a', plan: 'google/test', vendor: 'google' },
    harness: { adapter: 'antigravity', surface: 'cli', version: '1.5.30', os: process.platform, bench_version: '0.0.0' },
    started_at: at,
    finished_at: at,
    events,
    flags: [],
  }
  return validateResult(result)
}

// ---------------------------------------------------------------------------------------
// Pure helpers

test('version parsing and the minimum version', () => {
  assert.equal(parseVersion('agy 1.5.30\n'), '1.5.30')
  assert.equal(parseVersion('Antigravity CLI version 1.10.2 (abc)'), '1.10.2')
  assert.equal(parseVersion('no version'), null)
  assert.equal(compareVersions('1.5.27', MIN_VERSION), -1)
  assert.equal(compareVersions('1.5.28', MIN_VERSION), 0)
  assert.equal(compareVersions('1.10.0', '1.5.30'), 1)
})

test('bucket ids map to neutral ids; own-model weekly is primary; others are scoped or kept', () => {
  assert.deepEqual(mapBucket('gemini-5h'), { id: 'session', kind: 'session' })
  assert.deepEqual(mapBucket('gemini-weekly'), { id: 'weekly', kind: 'weekly', primary: true })
  assert.deepEqual(mapBucket('3p-5h'), { id: 'session:3p', kind: 'session', scope: '3p' })
  assert.deepEqual(mapBucket('3p-weekly'), { id: 'weekly:3p', kind: 'weekly', scope: '3p' })
  assert.deepEqual(mapBucket('gemini-argon-wtu-weekly'), { id: 'weekly:gemini-argon-wtu', kind: 'weekly', scope: 'gemini-argon-wtu' })
  // No suffix: the window field decides. No window either: kept under a generic id.
  assert.deepEqual(mapBucket('flash-pool', 'weekly'), { id: 'weekly:flash-pool', kind: 'weekly', scope: 'flash-pool' })
  assert.deepEqual(mapBucket('mystery-pool'), { id: 'other:mystery-pool', kind: 'other', scope: 'mystery-pool' })
})

test('usage parsing does not depend on the nesting: groups, a quota map and camelCase', () => {
  const nested = {
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.92, reset_time: '2026-12-05T11:36:33Z' }] }] } },
  }
  const a = bucketsFromUsage(nested)
  assert.equal(a.status, 'SUCCESS')
  assert.deepEqual(a.buckets, [{ vendorId: 'gemini-weekly', window: 'weekly', fraction: 0.92, amount: null, resetsAt: '2026-12-05T11:36:33Z', disabled: false }])
  const flat = { quota: { 'gemini-weekly': { remaining_fraction: 0.9378, reset_time: '2026-12-20T00:00:00Z', reset_in_seconds: 560580 } } }
  assert.equal(bucketsFromUsage(flat).buckets[0].vendorId, 'gemini-weekly')
  const camel = { buckets: [{ id: 'gemini-5h', remainingFraction: 0.5, resetTime: '2026-12-17T15:00:00Z' }] }
  assert.equal(bucketsFromUsage(camel).buckets[0].fraction, 0.5)
})

test('a bucket id or key that looks like private data is replaced by its position before it is slugged', () => {
  const json = {
    quota: {
      'gemini-weekly': { remaining_fraction: 0.9 },
      'jane.doe@example.com': { remaining_fraction: 0.5 },
      'jane.doe@example.com-weekly': { remaining_fraction: 0.8 },
      'sk-abcdefgh12345678': { remaining_amount: 3 },
    },
    buckets: [{ id: 'jane.doe@example.com', remaining_fraction: 0.7 }, { id: 'org_ABCDEF123456789', remaining_fraction: 0.6 }],
  }
  const { buckets } = bucketsFromUsage(json)
  assert.deepEqual(buckets.map(b => b.vendorId), ['gemini-weekly', 'bucket-1', 'bucket-2-weekly', 'bucket-3', 'bucket-4', 'bucket-5'])
  const { windows, countOnly } = windowsFromBuckets(buckets)
  assert.deepEqual(windows.map(w => w.id), ['weekly', 'other:bucket-1', 'weekly:bucket-2', 'other:bucket-4', 'other:bucket-5'])
  assert.deepEqual(countOnly, ['bucket-3'])
  const text = JSON.stringify({ windows, countOnly })
  assert.ok(!/jane|doe|example|abcdefgh|abcdef1/i.test(text), text)
  assert.deepEqual(findPrivateData({ windows, countOnly }), [])
  // Plain bucket names are kept as they are.
  assert.equal(bucketsFromUsage({ quota: { 'flash-pool': { remaining_fraction: 1 } } }).buckets[0].vendorId, 'flash-pool')
})

test('windows: remaining becomes used, an epoch reset is dropped, count buckets are set apart', () => {
  const { buckets } = bucketsFromUsage({
    groups: [
      { buckets: [{ id: 'gemini-5h', remaining_fraction: 0.996936, reset_time: '2026-12-17T15:00:00Z' }, { id: 'gemini-weekly', remaining_fraction: 0.999234 }] },
      { buckets: [{ id: '3p-5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }, { id: 'img-count', remaining_amount: '40' }] },
    ],
  })
  const { windows, countOnly } = windowsFromBuckets(buckets)
  assert.deepEqual(countOnly, ['img-count'])
  const s = windows.find(w => w.id === 'session')
  assert.equal(s.used_pp, 0.3064, 'the value is kept, not rounded to whole percent')
  assert.equal(s.resets_at, '2026-12-17T15:00:00Z')
  assert.equal(windows.find(w => w.id === 'weekly').used_pp, 0.0766)
  const p3 = windows.find(w => w.id === 'session:3p')
  assert.equal(p3.used_pp, 0)
  assert.equal(p3.resets_at, undefined)
  // The step is not assumed to be 1. It is what the values of the source show.
  assert.ok(windows.every(w => w.step_pp === 0.01), JSON.stringify(windows.map(w => w.step_pp)))
})

test('windows: the step belongs to the source for the whole run, unless the account sets it', () => {
  const b = f => [{ vendorId: 'gemini-5h', window: null, fraction: f, amount: null, resetsAt: null, disabled: false }, { vendorId: 'gemini-weekly', window: null, fraction: 0.98, amount: null, resetsAt: null, disabled: false }]
  const rule = stepTracker()
  const steps = f => windowsFromBuckets(b(f), rule).windows.map(w => w.step_pp)
  assert.deepEqual(steps(0.9), [1, 1], 'whole numbers only: 1')
  // Float noise is not taken for a finer step: (1 - 0.89) * 100 is 10.999999999999996.
  assert.deepEqual(steps(0.89), [1, 1])
  assert.equal(windowsFromBuckets(b(0.89), rule).windows[0].used_pp, 11)
  assert.deepEqual(steps(0.905), [0.1, 0.1], 'one decimal seen: 0.1, for every window of the source')
  assert.deepEqual(steps(0.9), [0.1, 0.1], 'a later whole value does not bring the step back to 1')
  assert.deepEqual(steps(0.90123), [0.01, 0.01])
  // meter.step_pp of the account replaces the rule.
  const set = stepTracker({ configured: 1 })
  assert.deepEqual(windowsFromBuckets(b(0.905), set).windows.map(w => w.step_pp), [1, 1])
  assert.equal(windowsFromBuckets(b(0.905), set).windows[0].used_pp, 9.5, 'the value is still not rounded')
  assert.equal(SOURCE, 'agy_usage_json')
})

test('the key list of the adapter is the one the configuration loader uses', () => {
  assert.deepEqual(CONFIG_KEYS, ADAPTER_CONFIG_KEYS.antigravity)
})

test('combineReads: median and spread; a reset that moves and a missing window are noted', () => {
  const w = (id, used, resets = '2026-12-17T15:00:00Z') => ({ id, kind: 'session', used_pp: used, step_pp: 1, resets_at: resets })
  const { windows, notes } = combineReads([[w('session', 10)], [w('session', 11)], [w('session', 10.2)]])
  assert.equal(windows[0].used_pp, 10.2)
  assert.equal(windows[0].spread_pp, 1)
  assert.deepEqual(notes, [])
  // Non-monotonic: a reading that goes back down does not pull the median with it.
  const b = combineReads([[w('session', 30)], [w('session', 29)], [w('session', 30)]])
  assert.equal(b.windows[0].used_pp, 30)
  assert.equal(b.windows[0].spread_pp, 1)
  // Even count: mean of the middle two.
  assert.equal(combineReads([[w('session', 1)], [w('session', 2)]]).windows[0].used_pp, 1.5)
  // The step of a reading is the finest one of its reads, for every window.
  const fine = (id, used, step) => ({ id, kind: 'session', used_pp: used, step_pp: step })
  const mixed = combineReads([[fine('session', 10, 1), fine('weekly', 2, 1)], [fine('session', 9.5, 0.1), fine('weekly', 2, 0.1)], [fine('session', 10, 0.1), fine('weekly', 2, 0.1)]])
  assert.deepEqual(mixed.windows.map(x => x.step_pp), [0.1, 0.1])
  assert.equal(mixed.windows[0].used_pp, 10)
  assert.equal(mixed.windows[0].spread_pp, 0.5)
  // Float noise is removed from the median and the spread.
  const noisy = combineReads([[fine('session', 10.1, 0.1)], [fine('session', 10.3, 0.1)]])
  assert.equal(noisy.windows[0].used_pp, 10.2)
  assert.equal(noisy.windows[0].spread_pp, 0.2)
  const c = combineReads([[w('session', 5, '2026-12-17T15:00:00Z'), w('weekly', 2)], [w('session', 5, '2026-12-17T18:00:00Z')]])
  assert.match(c.notes.join(' '), /reset time changed between reads: session/)
  assert.match(c.notes.join(' '), /missing in some reads: weekly/)
})

test('token mapping: the documented examples read cache reads apart from input and outside the total', () => {
  // docs/cli/headless, read 2026-12-17. Single turn: total = input + output.
  const docs = normalizeUsage({ input_tokens: 10415, output_tokens: 657, thinking_tokens: 616, cache_read_tokens: 8113, total_tokens: 11072 })
  assert.equal(docs.check, 'fits')
  assert.deepEqual(docs.reading, { thinking: 'inside', cache: 'outside', total: 'without_cache' })
  assert.deepEqual(
    { input: docs.usage.input, cache_read: docs.usage.cache_read, output: docs.usage.output, reasoning: docs.usage.reasoning },
    { input: 10415, cache_read: 8113, output: 657, reasoning: 616 },
  )
  // Two turns. The second step reads 30214 tokens from the cache and has 278 new input
  // tokens, so cache reads cannot be inside input. The result sums the steps.
  const step1 = normalizeUsage({ input_tokens: 30384, output_tokens: 4, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 30388 })
  const step2 = normalizeUsage({ input_tokens: 278, output_tokens: 4, thinking_tokens: 0, cache_read_tokens: 30214, total_tokens: 282 })
  const both = normalizeUsage({ input_tokens: 30662, output_tokens: 8, thinking_tokens: 0, cache_read_tokens: 30214, total_tokens: 30670 })
  for (const r of [step1, step2, both]) assert.equal(r.check, 'fits')
  assert.equal(both.usage.input, step1.usage.input + step2.usage.input)
  assert.equal(both.usage.input, 30662, 'before the fix this read 448: cache reads taken out of input')
  assert.equal(both.usage.cache_read, 30214)
  // Thinking reported apart from output, with the documented cache reading: two readings
  // fit with different numbers, so the result is flagged and keeps cache reads apart.
  const sdk = normalizeUsage({ input_tokens: 10415, output_tokens: 41, thinking_tokens: 616, cache_read_tokens: 8113, total_tokens: 11072 })
  assert.equal(sdk.check, 'ambiguous')
  assert.deepEqual(sdk.reading, { thinking: 'outside', cache: 'outside', total: 'without_cache' })
  assert.deepEqual(sdk.usage, docs.usage)
  // A total that holds the cache reads: one reading fits.
  const withCache = normalizeUsage({ input_tokens: 2302, output_tokens: 657, thinking_tokens: 616, cache_read_tokens: 8113, total_tokens: 11072 })
  assert.equal(withCache.check, 'fits')
  assert.deepEqual(withCache.reading, { thinking: 'inside', cache: 'outside', total: 'with_cache' })
  // Cache-write tokens reported outside input and included in total fit without mismatch.
  const withWrite = normalizeUsage({ input_tokens: 300, output_tokens: 100, cache_read_tokens: 500, cache_creation_tokens: 200, total_tokens: 1100 })
  assert.equal(withWrite.check, 'fits')
  assert.equal(withWrite.usage.input, 300)
  assert.equal(withWrite.usage.cache_read, 500)
  assert.equal(withWrite.usage.cache_write_5m, 200)
  for (const r of [docs, step1, step2, both, sdk, withCache, withWrite]) assert.deepEqual(validateUsage(r.usage), [])
})

test('token mapping: no fit and no total are flagged and use the documented reading', () => {
  const bad = normalizeUsage({ input_tokens: 10415, output_tokens: 657, thinking_tokens: 616, cache_read_tokens: 8113, total_tokens: 99999 })
  assert.equal(bad.check, 'mismatch')
  assert.deepEqual(bad.reading, { thinking: 'inside', cache: 'outside', total: 'without_cache' })
  assert.equal(bad.usage.input, 10415)
  const none = normalizeUsage({ input_tokens: 10415, output_tokens: 657, thinking_tokens: 616, cache_read_tokens: 8113 })
  assert.equal(none.check, 'unchecked')
  assert.equal(none.usage.output, 657)
  assert.equal(none.usage.input, 10415)
  // Thinking larger than output cannot be inside it.
  const big = normalizeUsage({ input_tokens: 100, output_tokens: 10, thinking_tokens: 50, cache_read_tokens: 500 })
  assert.deepEqual(big.reading, { thinking: 'outside', cache: 'outside', total: 'without_cache' })
  assert.equal(big.usage.output, 60)
  assert.equal(big.usage.input, 100)
  // Zero parts: every reading gives the same numbers.
  const plain = normalizeUsage({ input_tokens: 100, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 110 })
  assert.equal(plain.check, 'fits')
  // No thinking field: reasoning stays unknown.
  assert.equal(normalizeUsage({ input_tokens: 5, output_tokens: 5, total_tokens: 10 }).usage.reasoning, null)
  for (const r of [bad, none, big, plain]) assert.deepEqual(validateUsage(r.usage), [])
})

test('settings snapshots: only the credit setting, the provider and an allow count are read', () => {
  assert.deepEqual(inspectConfig({ settings: { UseG1Credits: false, account: { email: 'x@y.com' } } }), { credits: false, provider: null, providerSeen: false })
  assert.equal(inspectConfig({ settings: { use_ai_credits: true } }).credits, true)
  assert.equal(inspectConfig({ rows: [{ name: 'Use AI Credits', value: 'off' }] }).credits, false)
  assert.equal(inspectConfig({ rows: [{ name: 'Enable AI credit overages', value: 'on' }] }).credits, true)
  // On anywhere wins over off elsewhere.
  assert.equal(inspectConfig({ a: { UseG1Credits: true }, b: { use_ai_credits: false } }).credits, true)
  assert.equal(inspectConfig({ theme: 'dark' }).credits, null)
  assert.equal(inspectConfig({ modelProvider: 'gemini' }).provider, 'gemini')
  assert.equal(countAllowRules({ permissions: { allow: ['command(ls)'], deny: [] } }), 1)
  assert.equal(countAllowRules({ x: 1 }), null)
})

test('AGY_ERROR lines are reduced and scrubbed; output JSON is found in noisy text', () => {
  const e = agyErrorFrom('warn\nAGY_ERROR: {"status":"UNAVAILABLE","code":503,"message":"overloaded for a@b.com"}\n')
  assert.match(e, /UNAVAILABLE 503/)
  assert.ok(!e.includes('a@b.com'))
  assert.equal(agyErrorFrom('nothing here'), null)
  assert.deepEqual(parseOutputJson('Loading…\n{"a":1}\n'), { a: 1 })
  assert.deepEqual(parseOutputJson('{\n  "a": 2\n}\n'), { a: 2 })
  assert.equal(parseOutputJson('quota info unavailable'), null)
})

// ---------------------------------------------------------------------------------------
// probe

test('probe: signed-in plan login with credits off is the subscription; nothing private is returned', async () => {
  const t = await setup({ extraEnv: { GEMINI_API_KEY: 'AIzaSyFAKEFAKEFAKEFAKEFAKEFAKE', AGY_ADC_AUTH: 'true' } })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, true, p.problems.join('; '))
    assert.equal(p.version, '1.5.30')
    assert.equal(p.billing, 'subscription')
    assert.equal(p.info.ai_credits_setting, 'off')
    assert.equal(p.info.model_provider, 'default')
    assert.equal(p.info.login, 'signed_in')
    assert.deepEqual(p.info.meter_windows, ['session', 'weekly', 'session:3p', 'weekly:3p'])
    assert.equal(p.info.env_removed, 2)
    const text = JSON.stringify(p)
    assert.ok(!text.includes('person@example.com'))
    assert.ok(!text.includes('/home/someone'))
    const calls = await t.calls()
    assert.ok(calls.every(c => !c.env.GEMINI_API_KEY && !c.env.AGY_ADC_AUTH), 'API key and ADC variables are removed')
    // The documented form for the read-only slash commands, with --settings applied so
    // probe checks the effective session config and surviving permission rules.
    assert.ok(calls.some(c => c.argv.includes('--settings') && c.argv.includes('-p') && c.argv[c.argv.indexOf('-p') + 1] === '/config' && c.argv.includes('--output-format')))
    assert.ok(calls.some(c => c.argv.join(' ') === 'usage --json'))
    assert.deepEqual(t.adapter.flags, [])
  } finally {
    await t.cleanup()
  }
})

test('probe: credits on, credits not shown, and modelProvider gemini fail closed', async () => {
  let t = await setup({ scenario: 'credits_on' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.notEqual(p.billing, 'subscription')
    assert.match(p.problems.join(' '), /AI credit overage is on/)
  } finally {
    await t.cleanup()
  }
  t = await setup({ scenario: 'credits_missing' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, true)
    assert.equal(p.billing, 'unknown')
    assert.equal(p.info.ai_credits_setting, 'unknown')
    assert.ok(t.adapter.flags.includes('ai_credit_setting_unverified'))
  } finally {
    await t.cleanup()
  }
  t = await setup({ scenario: 'credits_rows' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.billing, 'subscription')
  } finally {
    await t.cleanup()
  }
  // When host settings have AI credits on but --settings disables them for the session,
  // probe sees the effective session setting (off) and lets the run proceed cleanly.
  t = await setup({ scenario: 'credits_on_overridable' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, true, p.problems.join('; '))
    assert.equal(p.billing, 'subscription')
    assert.equal(p.info.ai_credits_setting, 'off')
    const m = await t.adapter.readMeter()
    assert.equal(m.overage_enabled, false)
  } finally {
    await t.cleanup()
  }
  // When credits stay on despite --settings, allow_overage_enabled lets probe proceed
  // while readMeter reports overage_enabled: true so the runner flags the run.
  t = await setup({ scenario: 'credits_on', account: { allow_overage_enabled: true } })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, true, p.problems.join('; '))
    assert.equal(p.billing, 'subscription')
    assert.equal(p.info.ai_credits_setting, 'on')
    const m = await t.adapter.readMeter()
    assert.equal(m.overage_enabled, true)
  } finally {
    await t.cleanup()
  }
  t = await setup({ scenario: 'provider_gemini' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.equal(p.billing, 'api_key')
  } finally {
    await t.cleanup()
  }
})

test('probe: logged out, API-key usage exit 2, an old version and config_dir fail closed', async () => {
  let t = await setup({ scenario: 'logged_out' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.equal(p.billing, 'unknown')
    assert.match(p.problems[0], /not signed in/)
  } finally {
    await t.cleanup()
  }
  t = await setup({ scenario: 'api_key_usage' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.equal(p.billing, 'api_key')
  } finally {
    await t.cleanup()
  }
  t = await setup({ version: '1.5.27' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.match(p.problems[0], /older than 1\.5\.28/)
    assert.equal((await t.calls()).length, 1, 'nothing else runs on an old version')
  } finally {
    await t.cleanup()
  }
  t = await setup({ account: { config_dir: '/tmp/somewhere' } })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.match(p.problems[0], /config_dir is not supported/)
  } finally {
    await t.cleanup()
  }
  t = await setup({ account: { command: ['node', path.join(os.tmpdir(), 'no-such-agy-fake.mjs')] } })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.equal(p.version, null)
  } finally {
    await t.cleanup()
  }
})

test('probe: an API key kept on purpose is reported as api_key; a newer version is noted', async () => {
  let t = await setup({ extraEnv: { GEMINI_API_KEY: 'x' }, account: { scrub_env: false } })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, false)
    assert.equal(p.billing, 'api_key')
    assert.equal(t.adapter.envScrubbed, false)
  } finally {
    await t.cleanup()
  }
  t = await setup({ version: '1.7.0' })
  try {
    const p = await t.adapter.probe()
    assert.equal(p.ok, true)
    assert.match(p.info.note, /newer than the newest version checked/)
  } finally {
    await t.cleanup()
  }
})

test('probe: user rule files, enabled plugins, MCP configs and saved allow rules are counted and flagged, not read', async () => {
  const t = await setup({ scenario: 'allow_rules,plugins' })
  try {
    await mkdir(path.join(t.home, '.gemini', 'config'), { recursive: true })
    await mkdir(path.join(t.home, '.gemini', 'antigravity'), { recursive: true })
    await writeFile(path.join(t.home, '.gemini', 'GEMINI.md'), 'secret rule text')
    await writeFile(path.join(t.home, '.gemini', 'antigravity', 'mcp_config.json'), '{"secret":"token"}')
    const p = await t.adapter.probe()
    assert.equal(p.ok, true)
    assert.equal(p.info.user_rule_files, 2)
    assert.equal(p.info.enabled_plugins, 1)
    assert.equal(p.info.user_allow_rules, 2)
    assert.ok(t.adapter.flags.includes('user_rules_present'))
    assert.ok(t.adapter.flags.includes('user_permission_rules_present'))
    assert.ok(!JSON.stringify(p).includes('secret rule text'))
    assert.ok(!JSON.stringify(p).includes('example-plugin'), 'plugin names are never kept')
  } finally {
    await t.cleanup()
  }
  // Enabled plugins alone (with no GEMINI.md) still trigger user_rules_present.
  const pOnly = await setup({ scenario: 'plugins' })
  try {
    const p = await pOnly.adapter.probe()
    assert.equal(p.info.user_rule_files, 0)
    assert.equal(p.info.enabled_plugins, 1)
    assert.ok(pOnly.adapter.flags.includes('user_rules_present'))
  } finally {
    await pOnly.cleanup()
  }
})

// ---------------------------------------------------------------------------------------
// readMeter

test('readMeter: three free reads, median and spread, neutral ids, valid against the schema', async () => {
  const t = await setup({ extraEnv: { FAKE_AGY_5H: '0.90,0.89,0.905' } })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.ok, true, m.error)
    assert.equal(m.free, true)
    assert.equal(m.source, 'agy_usage_json')
    assert.equal(m.probeUnit, undefined)
    const s = m.windows.find(w => w.id === 'session')
    assert.equal(s.used_pp, 10)
    assert.equal(s.spread_pp, 1.5)
    // One read showed 9.5, so this source has a one-decimal display.
    assert.ok(m.windows.every(w => w.step_pp === 0.1), JSON.stringify(m.windows.map(w => w.step_pp)))
    const wk = m.windows.find(w => w.id === 'weekly')
    assert.equal(wk.primary, true)
    assert.equal(wk.spread_pp, 0)
    assert.equal(m.windows.find(w => w.id === 'weekly:3p').scope, '3p')
    assert.match(m.note, /median of 3 reads/)
    assert.equal((await t.calls()).filter(c => c.argv[0] === 'usage').length, 3)
    assert.deepEqual(validateEvents([{ kind: 'meter', m }]), [])
  } finally {
    await t.cleanup()
  }
})

test('readMeter: non-monotonic single reads do not move the median', async () => {
  const t = await setup({ scenario: 'bounce' })
  try {
    const a = await t.adapter.readMeter()
    const b = await t.adapter.readMeter()
    const sa = a.windows.find(w => w.id === 'session')
    const sb = b.windows.find(w => w.id === 'session')
    assert.equal(sa.used_pp, 10)
    assert.equal(sb.used_pp, 10)
    assert.equal(sa.spread_pp, 1)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: a quiet meter costs one read after the first reading of a run', async () => {
  const t = await setup({})
  try {
    const usageCalls = async () => (await t.calls()).filter(c => c.argv[0] === 'usage').length
    const a = await t.adapter.readMeter()
    assert.equal(await usageCalls(), 3)
    assert.match(a.note, /median of 3 reads/)
    const b = await t.adapter.readMeter()
    const c = await t.adapter.readMeter()
    assert.equal(await usageCalls(), 5)
    assert.equal(b.note, undefined)
    assert.equal(c.windows.find(w => w.id === 'session').used_pp, 10)
    assert.equal(c.windows.find(w => w.id === 'session').spread_pp, 0)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: a changed read is read again; a bounce is rejected and a real step is kept', async () => {
  // Reads 1 to 3 are the first reading. Read 4 bounces up one point, reads 5 and 6 do not.
  let t = await setup({ extraEnv: { FAKE_AGY_5H: '0.90,0.90,0.90,0.89,0.90,0.90' } })
  try {
    await t.adapter.readMeter()
    const b = await t.adapter.readMeter()
    const s = b.windows.find(w => w.id === 'session')
    assert.equal(s.used_pp, 10)
    assert.equal(s.spread_pp, 1)
    assert.match(b.note, /median of 3 reads/)
    assert.equal((await t.calls()).filter(c => c.argv[0] === 'usage').length, 6)
  } finally {
    await t.cleanup()
  }
  // The same, but the meter really stepped by two points.
  t = await setup({ extraEnv: { FAKE_AGY_5H: '0.90,0.90,0.90,0.88,0.88,0.88' } })
  try {
    await t.adapter.readMeter()
    const b = await t.adapter.readMeter()
    const s = b.windows.find(w => w.id === 'session')
    assert.equal(s.used_pp, 12)
    assert.equal(s.spread_pp, 0)
  } finally {
    await t.cleanup()
  }
  // reads_on_change 1 turns the extra reads off: every reading is one read.
  t = await setup({ meter: { reads_on_change: 1 }, extraEnv: { FAKE_AGY_5H: '0.90,0.89' } })
  try {
    const a = await t.adapter.readMeter()
    const b = await t.adapter.readMeter()
    assert.equal(a.windows.find(w => w.id === 'session').used_pp, 10)
    assert.equal(b.windows.find(w => w.id === 'session').used_pp, 11)
    assert.equal((await t.calls()).filter(c => c.argv[0] === 'usage').length, 2)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: the step is tracked over the readings of a run and never gets coarser', async () => {
  // First reading (three reads): whole numbers. Second reading: one read shows 10.5.
  // Third reading: whole numbers again.
  const t = await setup({ extraEnv: { FAKE_AGY_5H: '0.90,0.90,0.90,0.895,0.89,0.89,0.89' } })
  try {
    const a = await t.adapter.readMeter()
    assert.ok(a.windows.every(w => w.step_pp === 1), 'whole numbers only so far')
    const b = await t.adapter.readMeter()
    assert.equal(b.windows.find(w => w.id === 'session').used_pp, 11)
    assert.ok(b.windows.every(w => w.step_pp === 0.1), 'a read showed one decimal')
    const c = await t.adapter.readMeter()
    assert.equal(c.windows.find(w => w.id === 'session').used_pp, 11)
    assert.ok(c.windows.every(w => w.step_pp === 0.1), 'the step stays')
    assert.deepEqual(validateEvents([{ kind: 'meter', m: a }, { kind: 'meter', m: b }, { kind: 'meter', m: c }]), [])
  } finally {
    await t.cleanup()
  }
  // An account that knows its display steps by one point says so.
  const set = await setup({ meter: { step_pp: 1 }, extraEnv: { FAKE_AGY_5H: '0.905,0.905,0.905' } })
  try {
    const m = await set.adapter.readMeter()
    assert.equal(m.windows.find(w => w.id === 'session').used_pp, 9.5)
    assert.ok(m.windows.every(w => w.step_pp === 1))
  } finally {
    await set.cleanup()
  }
})

test('readMeter: reads count, step and gap come from the account', async () => {
  const slept = []
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-test-'))
  try {
    const env = { ...process.env, FAKE_AGY_STATE: path.join(root, 'state'), FAKE_AGY_SCENARIO: '' }
    const adapter = createAdapter(
      { id: 'agy-b', adapter: 'antigravity', plan: 'google/test', command: ['node', FAKE], meter: { reads: 5, read_gap_seconds: 3, step_pp: 0.01 } },
      { env, scratchDir: root, homeDir: root, sleep: async ms => slept.push(ms) },
    )
    const m = await adapter.readMeter()
    assert.equal(m.ok, true)
    assert.deepEqual(slept, [3000, 3000, 3000, 3000])
    assert.ok(m.windows.every(w => w.step_pp === 0.01))
    assert.match(m.note, /median of 5 reads/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readMeter: unknown buckets are kept, count buckets are named, epoch resets dropped, flat shape works', async () => {
  let t = await setup({ scenario: 'unknown_bucket,count_bucket,epoch_reset' })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.ok, true)
    const ids = m.windows.map(w => w.id)
    assert.ok(ids.includes('weekly:gemini-argon-wtu'))
    assert.ok(ids.includes('other:mystery-pool'))
    assert.equal(m.windows.find(w => w.id === 'session:3p').resets_at, undefined)
    assert.match(m.note, /count buckets not converted: image-daily-count/)
    assert.deepEqual(validateEvents([{ kind: 'meter', m }]), [])
  } finally {
    await t.cleanup()
  }
  t = await setup({ scenario: 'flat_quota' })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.ok, true)
    assert.deepEqual(m.windows.map(w => w.id), ['session', 'weekly', 'session:3p', 'weekly:3p'])
  } finally {
    await t.cleanup()
  }
})

test('readMeter: a window that rolls between reads is noted; failed reads are counted', async () => {
  let t = await setup({ scenario: 'reset_rolls' })
  try {
    const m = await t.adapter.readMeter()
    assert.match(m.note, /reset time changed between reads: session/)
  } finally {
    await t.cleanup()
  }
  t = await setup({ scenario: 'usage_flaky' })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.ok, true)
    assert.match(m.note, /median of 2 reads/)
    assert.match(m.note, /1 of 3 reads failed/)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: failures report not ok; exit code 2 reports api_key after one try', async () => {
  for (const scenario of ['usage_bad', 'usage_status_error']) {
    const t = await setup({ scenario })
    try {
      const m = await t.adapter.readMeter()
      assert.equal(m.ok, false, scenario)
      assert.ok(m.error, scenario)
      assert.equal(m.billing, undefined)
    } finally {
      await t.cleanup()
    }
  }
  const t = await setup({ scenario: 'api_key_usage' })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.ok, false)
    assert.equal(m.billing, 'api_key')
    assert.equal((await t.calls()).filter(c => c.argv[0] === 'usage').length, 1)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: output that lingers after the JSON is still read within the time limit', async () => {
  const t = await setup({ scenario: 'usage_linger', meter: { reads: 1, read_timeout_seconds: 1.5 } })
  try {
    const m = await t.adapter.readMeter()
    assert.equal(m.ok, true, m.error)
    assert.equal(m.windows.find(w => w.id === 'session').used_pp, 10)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: a falling AI credit figure is reported as overage; credits off gives false', async () => {
  const t = await setup({ scenario: 'credits_balance' })
  try {
    await t.adapter.probe()
    const a = await t.adapter.readMeter()
    assert.equal(a.overage, false)
    await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    const b = await t.adapter.readMeter()
    assert.equal(b.overage, true)
    assert.match(b.note, /AI credit figure fell/)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: overage_enabled is the AI credit setting the login check read', async () => {
  for (const [scenario, expect] of [
    ['', false],
    ['credits_rows', false],
    ['credits_on', true],
    ['credits_missing', null],
  ]) {
    const t = await setup({ scenario })
    try {
      const before = await t.adapter.readMeter()
      assert.equal(before.overage_enabled, null, `${scenario}: not known before the login check`)
      const p = await t.adapter.probe()
      // The probe rule stays: a run does not start while the setting is on.
      assert.equal(p.ok, scenario !== 'credits_on', scenario)
      const m = await t.adapter.readMeter()
      assert.equal(m.ok, true, m.error)
      assert.equal(m.overage_enabled, expect, scenario)
      assert.deepEqual(validateEvents([{ kind: 'meter', m }]), [], scenario)
    } finally {
      await t.cleanup()
    }
  }
  // A reading that failed still says what the setting was.
  const t = await setup({ scenario: 'credits_on,usage_bad' })
  try {
    await t.adapter.probe()
    const m = await t.adapter.readMeter()
    assert.equal(m.ok, false)
    assert.equal(m.overage_enabled, true)
  } finally {
    await t.cleanup()
  }
})

// ---------------------------------------------------------------------------------------
// runUnit

test('runUnit: prompt on stdin, pinned flags, read-only rights, usage mapped, valid unit', async () => {
  const t = await setup()
  try {
    await t.adapter.probe()
    const prompt = 'Explain the pricing module. Use "quotes" & %PATH% safely.'
    const r = await t.adapter.runUnit({ prompt, profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, true, r.error)
    assert.equal(r.billing, 'subscription')
    assert.equal(r.overage, false)
    assert.equal(r.turns, 4)
    assert.equal(r.token_check, 'fits')
    assert.deepEqual(r.usage_by_model, { 'gemini-4-carbon': { input: 10415, cache_read: 8113, cache_write_5m: 0, cache_write_1h: 0, output: 657, reasoning: 616, requests: null, max_prompt_tokens: null } })
    const call = (await t.calls()).find(c => c.stdin != null)
    assert.equal(call.stdin, prompt)
    assert.ok(!call.argv.some(a => a.includes('Explain')), 'the prompt is not an argument')
    assert.deepEqual(call.argv.slice(-2), ['--print', '-'], 'stdin prompt requires --print - in agy 1.6.0')
    const flagVal = f => call.argv[call.argv.indexOf(f) + 1]
    assert.equal(flagVal('--model'), 'gemini-4-carbon')
    assert.equal(flagVal('--effort'), 'high')
    // Read tasks run in the default mode, set in the settings file: --mode has no
    // documented value for it.
    assert.ok(!call.argv.includes('--mode'))
    assert.equal(call.settings.agentMode, '')
    assert.equal(flagVal('--output-format'), 'json')
    assert.ok(call.argv.includes('--disable-slash-commands'))
    assert.ok(!call.argv.includes('--print-timeout'))
    assert.ok(!call.argv.includes('--agent'))
    assert.deepEqual(call.settings.permissions, { allow: [], deny: [] })
    assert.equal(call.settings.useG1Credits, false)
    assert.equal(call.settings.toolPermission, 'request-review')
    assert.ok(call.argv.includes('--sandbox'))
    assert.deepEqual(Object.keys(call.settings).sort(), ['agentMode', 'permissions', 'toolPermission', 'useG1Credits'])
    assert.equal(path.resolve(call.cwd), path.resolve(t.work))
    assert.deepEqual(validateEvents([{ kind: 'unit', r }]), [])
  } finally {
    await t.cleanup()
  }
})

test('runUnit: edit tasks get accept-edits and only the test command; print_timeout is passed when set', async () => {
  const t = await setup({ account: { print_timeout: '14m' } })
  try {
    const r = await t.adapter.runUnit({ prompt: 'fix it', profile: 'edit', cell: { model: 'gemini-4-neon', effort: null }, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, true, r.error)
    assert.equal(r.billing, 'unknown', 'no probe yet: billing is not assumed')
    assert.equal(r.overage, null)
    const call = (await t.calls()).find(c => c.stdin != null)
    assert.equal(call.argv[call.argv.indexOf('--mode') + 1], 'accept-edits')
    assert.ok(!call.argv.includes('--effort'))
    assert.equal(call.argv[call.argv.indexOf('--print-timeout') + 1], '14m')
    assert.deepEqual(call.settings.permissions, { allow: ['command(node --test)'], deny: [] })
    assert.equal(call.settings.agentMode, undefined)
    assert.equal(call.settings.toolPermission, 'request-review')
    assert.ok(call.argv.includes('--sandbox'))
  } finally {
    await t.cleanup()
  }
})

test('runUnit: without print_timeout the turn ends one minute before the unit time limit', async () => {
  assert.equal(defaultPrintTimeout(900_000), '14m')
  assert.equal(defaultPrintTimeout(150_000), '1m')
  assert.equal(defaultPrintTimeout(119_000), null)
  assert.equal(defaultPrintTimeout(undefined), null)
  const t = await setup()
  try {
    const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 900_000 })
    assert.equal(r.ok, true, r.error)
    const call = (await t.calls()).find(c => c.stdin != null)
    assert.equal(call.argv[call.argv.indexOf('--print-timeout') + 1], '14m')
  } finally {
    await t.cleanup()
  }
})

test('runUnit: both token conventions give the same normalized usage; odd arithmetic flags the run', async () => {
  const results = {}
  for (const scenario of ['tokens_outside', 'tokens_cache_outside', 'tokens_mismatch', 'tokens_ambiguous', 'tokens_no_total']) {
    const t = await setup({ scenario })
    try {
      const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
      assert.equal(r.ok, true, `${scenario}: ${r.error}`)
      assert.deepEqual(validateEvents([{ kind: 'unit', r }]), [], scenario)
      results[scenario] = { r, flags: [...t.adapter.flags] }
    } finally {
      await t.cleanup()
    }
  }
  const u = s => results[s].r.usage_by_model['gemini-4-carbon']
  assert.deepEqual(u('tokens_outside'), u('tokens_cache_outside'))
  assert.deepEqual(u('tokens_cache_outside'), { input: 10415, cache_read: 8113, cache_write_5m: 0, cache_write_1h: 0, output: 657, reasoning: 616, requests: null, max_prompt_tokens: null })
  assert.equal(results.tokens_cache_outside.r.token_check, 'fits')
  assert.deepEqual(results.tokens_cache_outside.flags, [])
  // Thinking apart from output fits two readings with different input counts.
  assert.equal(results.tokens_outside.r.token_check, 'ambiguous')
  assert.deepEqual(results.tokens_outside.flags, ['token_arithmetic_ambiguous'])
  assert.equal(results.tokens_mismatch.r.token_check, 'mismatch')
  assert.deepEqual(results.tokens_mismatch.flags, ['token_arithmetic_mismatch'])
  assert.deepEqual(results.tokens_ambiguous.flags, ['token_arithmetic_ambiguous'])
  assert.deepEqual(results.tokens_no_total.flags, ['token_arithmetic_unchecked'])
})

test('runUnit: failures are reported with scrubbed text; limits are recognised', async () => {
  const cases = {
    exit3: /exit 3: UNAVAILABLE 503/,
    status_error: /harness reported status ERROR: model request failed/,
    finished_timeout: /turn ended early: print_timeout/,
    zero_usage: /zero tokens/,
    no_usage: /no usage object/,
    crash: /exit 1/,
    limit: /RESOURCE_EXHAUSTED/,
  }
  for (const [scenario, re] of Object.entries(cases)) {
    const t = await setup({ scenario })
    try {
      const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
      assert.equal(r.ok, false, scenario)
      assert.match(r.error, re, scenario)
      assert.equal(r.limited, scenario === 'limit', scenario)
      assert.deepEqual(findPrivateData(r), [], scenario)
      assert.deepEqual(validateEvents([{ kind: 'unit', r }]), [], scenario)
    } finally {
      await t.cleanup()
    }
  }
})

test('runUnit: a unit with no token usage fails, with the words every adapter uses', async () => {
  for (const scenario of ['no_usage', 'zero_usage']) {
    const t = await setup({ scenario })
    try {
      const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
      assert.equal(r.ok, false, scenario)
      assert.match(r.error, /^the harness reported no token usage/, scenario)
    } finally {
      await t.cleanup()
    }
  }
})

test('runUnit: a result that names another model fails the unit, with the rule every adapter uses', async () => {
  for (const [scenario, other] of [
    ['other_model', 'gemini-4-neon'],
    // No alias list exists: the effort in the name is another id.
    ['model_with_effort', 'gemini-4-carbon-high'],
  ]) {
    const t = await setup({ scenario })
    try {
      const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
      assert.equal(r.ok, false, scenario)
      assert.equal(r.error, `the unit ran on ${other}, not on gemini-4-carbon`, scenario)
      assert.deepEqual(Object.keys(r.usage_by_model), [other], 'the tokens are booked on the model that did the work')
      assert.deepEqual(validateEvents([{ kind: 'unit', r }]), [], scenario)
    } finally {
      await t.cleanup()
    }
  }
  // A name that is not a plain id cannot be compared. The run says so with a flag.
  const t = await setup({ scenario: 'model_display_name' })
  try {
    const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, true, r.error)
    assert.deepEqual(Object.keys(r.usage_by_model), ['gemini-4-carbon'])
    assert.deepEqual(t.adapter.flags, ['reported_model_unreadable'])
  } finally {
    await t.cleanup()
  }
  // No model in the result: nothing to compare, no flag.
  const plain = await setup()
  try {
    const r = await plain.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: plain.work, timeoutMs: 30_000 })
    assert.equal(r.ok, true, r.error)
    assert.deepEqual(plain.adapter.flags, [])
  } finally {
    await plain.cleanup()
  }
})

test('runUnit: the same model under a dated name is used; unsafe names are refused without running', async () => {
  const t = await setup({ scenario: 'reported_model' })
  try {
    const r = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(r.ok, true, r.error)
    assert.deepEqual(Object.keys(r.usage_by_model), ['gemini-4-carbon-20261201'])
    const before = (await t.calls()).length
    const bad = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'a b', effort: null }, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(bad.ok, false)
    const bad2 = await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'm', effort: '%x%' }, cwd: t.work, timeoutMs: 30_000 })
    assert.equal(bad2.ok, false)
    assert.equal((await t.calls()).length, before)
    assert.deepEqual(validateEvents([{ kind: 'unit', r: bad }]), [])
  } finally {
    await t.cleanup()
  }
})

// ---------------------------------------------------------------------------------------
// localActivity

test('localActivity sees both CLI and Desktop conversations and ignores the adapter own', async () => {
  const t = await setup()
  try {
    const cliDir = path.join(t.home, '.gemini', 'antigravity-cli', 'conversations')
    const desktopDir = path.join(t.home, '.gemini', 'antigravity', 'conversations')
    await mkdir(cliDir, { recursive: true })
    assert.deepEqual(await t.adapter.localActivity(10), { active: false, minutes_since_last: null })
    const old = path.join(cliDir, 'conv-old.pb')
    await writeFile(old, 'x')
    const past = new Date(Date.now() - 60 * 60_000)
    await utimes(old, past, past)
    let a = await t.adapter.localActivity(10)
    assert.equal(a.active, false)
    assert.equal(a.minutes_since_last, 60)
    // A conversation this adapter started (conversation_id conv-1 from the fake) is skipped.
    await t.adapter.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd: t.work, timeoutMs: 30_000 })
    await writeFile(path.join(cliDir, 'conv-1.pb'), 'x')
    a = await t.adapter.localActivity(10)
    assert.equal(a.active, false)
    // Desktop App conversation activity (sharing the same quota) is detected too.
    await mkdir(desktopDir, { recursive: true })
    await writeFile(path.join(desktopDir, 'desktop-conv.pb'), 'x')
    a = await t.adapter.localActivity(10)
    assert.equal(a.active, true)
    // CLI conversation activity is also detected.
    await rm(desktopDir, { recursive: true, force: true })
    await writeFile(path.join(cliDir, 'someone-else.pb'), 'x')
    a = await t.adapter.localActivity(10)
    assert.equal(a.active, true)
  } finally {
    await t.cleanup()
  }
})

test('readMeter: limited checks the scoped 3p bucket when running a 3p model and unscoped for Gemini', async () => {
  // 3p-5h and 3p-weekly are at 100% used (remaining 0), while gemini buckets have quota left.
  const gem = await setup({ scenario: '3p_limited', account: { cells: [CELL] } })
  try {
    const m = await gem.adapter.readMeter()
    assert.equal(m.limited, false, 'a Gemini-only account is not limited by the 3p bucket')
  } finally {
    await gem.cleanup()
  }
  const tp = await setup({ scenario: '3p_limited', account: { cells: [{ model: 'claude-opus-5-5-high', effort: null }] } })
  try {
    const m = await tp.adapter.readMeter()
    assert.equal(m.limited, true, 'a 3p cell is limited when the 3p bucket hits 100%')
  } finally {
    await tp.cleanup()
  }
})

// ---------------------------------------------------------------------------------------
// Whole run

test('a full run with the fake harness produces a valid, private-data-free result', async () => {
  const t = await setup({ scenario: 'bounce,tokens_outside' })
  try {
    const { config, problems } = normalizeConfig({
      submitter: 'tester',
      accounts: [
        {
          id: 'agy-a',
          adapter: 'antigravity',
          plan: 'google/test',
          cells: [CELL],
          filler: 'none',
          budget: { max_pp: { session: 100, weekly: 100, other: 100 } },
          meter: { read_gap_seconds: 0 },
        },
      ],
    })
    assert.deepEqual(problems, [])
    const clock = fakeClock()
    const workload = {
      SUITE: ['explain', 'bugfix', 'feature'],
      getTask: id => ({ id, prompt: `do ${id}`, profile: id === 'explain' ? 'read' : 'edit' }),
      prepareFixture: async (id, dir) => {
        await mkdir(dir, { recursive: true })
        return { dir, before: {} }
      },
      checkTask: async () => ({ task_ok: true, reason: null }),
    }
    const result = await runAccount(config.accounts[0], {
      adapter: t.adapter,
      pricing: { schema_version: 1, currency: 'USD', unit: 'per_million_tokens', models: [] },
      submitter: 'tester',
      benchVersion: '0.0.0+test',
      kind: 'manual',
      workRoot: path.join(t.root, 'runs'),
      sleep: clock.sleep,
      now: clock.now,
      workload,
      processNames: () => [],
    })
    assert.deepEqual(validateResult(result), [])
    assert.equal(result.status, 'ok', result.status_detail)
    assert.equal(result.harness.version, '1.5.30')
    assert.equal(result.harness.adapter, 'antigravity')
    assert.equal(result.account.vendor, 'google')
    const units = result.events.filter(e => e.type === 'unit')
    assert.equal(units.length, 3)
    assert.ok(units.every(u => u.billing === 'subscription' && u.overage === false))
    assert.ok(!result.flags.includes('overage_enabled'))
    const meters = result.events.filter(e => e.type === 'meter')
    assert.ok(meters.every(m => m.free === true))
    // Every window of a reading carries the step of the source, and it never gets coarser.
    const steps = meters.map(m => m.windows.map(w => w.step_pp))
    assert.ok(steps.every(ws => ws.every(x => x === ws[0])), JSON.stringify(steps))
    for (let i = 1; i < steps.length; i++) assert.ok(steps[i][0] <= steps[i - 1][0], JSON.stringify(steps))
    // The bounce scenario passes the idle check: the median does not move without work.
    assert.equal(result.idle_check.moved, false)
    const first = meters[0].windows.find(w => w.id === 'session').used_pp
    const last = meters[meters.length - 1].windows.find(w => w.id === 'session').used_pp
    assert.equal(Math.round((last - first) * 1000) / 1000, 9)
    const text = JSON.stringify(result)
    for (const secret of ['person@example.com', '/home/someone', t.home]) assert.ok(!text.includes(secret), secret)
  } finally {
    await t.cleanup()
  }
})

test('probe: an MCP config that names no server and hidden files in a rule folder are not user rules', async () => {
  assert.equal(noMcpServers({}), true)
  assert.equal(noMcpServers({ mcpServers: {} }), true)
  assert.equal(noMcpServers({ mcpServers: { tool: { command: 'x' } } }), false)
  assert.equal(noMcpServers({ other: 1 }), false, 'a shape the code does not know counts')
  assert.equal(noMcpServers([]), false)
  const t = await setup()
  try {
    await mkdir(path.join(t.home, '.gemini', 'antigravity'), { recursive: true })
    await mkdir(path.join(t.home, '.gemini', 'antigravity-cli', 'mcp'), { recursive: true })
    await writeFile(path.join(t.home, '.gemini', 'antigravity', 'mcp_config.json'), '{"mcpServers":{}}')
    await writeFile(path.join(t.home, '.gemini', 'antigravity-cli', 'mcp', '.keep'), '')
    const p = await t.adapter.probe()
    assert.equal(p.ok, true)
    assert.equal(p.info.user_rule_files, 0)
    assert.ok(!t.adapter.flags.includes('user_rules_present'), t.adapter.flags.join(','))
    // A server in the config, or a file that does not parse, counts.
    await writeFile(path.join(t.home, '.gemini', 'antigravity', 'mcp_config.json'), '{"mcpServers":{"tool":{"command":"x"}}}')
    assert.equal((await t.adapter.probe()).info.user_rule_files, 1)
    await writeFile(path.join(t.home, '.gemini', 'antigravity', 'mcp_config.json'), '{not json')
    assert.equal((await t.adapter.probe()).info.user_rule_files, 1)
    await writeFile(path.join(t.home, '.gemini', 'antigravity-cli', 'mcp', 'server.json'), '{}')
    assert.equal((await t.adapter.probe()).info.user_rule_files, 2)
    // An empty config saved with a byte order mark names no server either.
    await writeFile(path.join(t.home, '.gemini', 'antigravity', 'mcp_config.json'), '\uFEFF{"mcpServers":{}}')
    assert.equal((await t.adapter.probe()).info.user_rule_files, 1)
    // A hidden folder in a rule folder counts: nothing says the harness skips it.
    await mkdir(path.join(t.home, '.agents', 'skills', '.system', 'review'), { recursive: true })
    await writeFile(path.join(t.home, '.agents', 'skills', '.system', 'review', 'SKILL.md'), 'x')
    assert.equal((await t.adapter.probe()).info.user_rule_files, 2)
  } finally {
    await t.cleanup()
  }
})
