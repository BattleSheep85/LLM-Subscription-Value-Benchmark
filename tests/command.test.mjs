import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { createAdapter, checkCommandConfig, parsePath, selectPath, toNumber, convertReading, usageFromOutput, buildUnitArgs, inlineCodeProblem, CONFIG_KEYS } from '../bench/adapters/command.mjs'
import { ADAPTER_CONFIG_KEYS } from '../bench/adapters/index.mjs'
import { stepTracker } from '../bench/adapters/common.mjs'
import { runAccount } from '../bench/runner.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { validateResult } from '../shared/schema.mjs'
import { analyzeResult } from '../shared/analyze.mjs'
import { simWorkload, fakeClock } from './fakes/sim-adapter.mjs'

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fakes', 'fake-generic.mjs')
const NODE = process.execPath
const CELL = { model: 'm-small', effort: 'low' }

const USAGE = {
  input: 'usage.input_tokens',
  cache_read: 'usage.cached_tokens',
  output: 'usage.output_tokens',
  reasoning: 'usage.reasoning_tokens',
  input_includes_cache_read: true,
  output_includes_reasoning: false,
  model_id: 'model',
}

function account(over = {}) {
  return {
    id: 'gen-a',
    adapter: 'command',
    plan: 'examplevendor/base',
    vendor: 'examplevendor',
    cells: [CELL],
    version: { command: [NODE, FAKE, 'version'], regex: 'version (\\d+\\.\\d+\\.\\d+)' },
    meter: { command: [NODE, FAKE, 'print'], format: 'json', windows: [{ id: 'weekly', kind: 'weekly', value: 'w.used', scale: 'percent_used', primary: true }] },
    unit: {
      command: [NODE, FAKE, 'run', '--model', '{model}', '--dir', '{cwd}'],
      effort_args: ['--effort', '{effort}'],
      profile_args: { read: ['--read-only'], edit: ['--allow-edits'] },
      output: 'json',
      usage: USAGE,
      success: { path: 'is_error', equals: false },
      turns: 'num_turns',
      cost_usd: 'total_cost_usd',
    },
    env: { remove: ['EXAMPLE_API_KEY'] },
    ...over,
  }
}

let tmpRoot
test.before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'command-adapter-test-'))
})
test.after(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

async function freshDir(name) {
  const d = path.join(tmpRoot, `${name}-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(d, { recursive: true })
  return d
}

function make(over = {}, env = {}, ctx = {}) {
  return createAdapter(account(over), { env: { ...process.env, ...env }, scratchDir: tmpRoot, ...ctx })
}

async function records(file) {
  return (await readFile(file, 'utf8')).trim().split('\n').map(l => JSON.parse(l))
}

// ---------------------------------------------------------------------------------------
// JSON path and numbers

test('the JSON path reads keys, indexes, wildcards, filters and keys', () => {
  const doc = {
    a: { b: [1, 2, 3], 'x.y': 5 },
    rows: [{ type: 'turn', n: 2 }, { type: 'result', n: 7 }, { type: 'turn', n: 3 }],
    models: { 'model-a': { cost: 1 } },
  }
  assert.deepEqual(selectPath(doc, 'a.b[0]'), [1])
  assert.deepEqual(selectPath(doc, '$.a.b[-1]'), [3])
  assert.deepEqual(selectPath(doc, 'a.b[*]'), [1, 2, 3])
  assert.deepEqual(selectPath(doc, 'a["x.y"]'), [5])
  assert.deepEqual(selectPath(doc, 'rows[?type=turn].n'), [2, 3])
  assert.deepEqual(selectPath(doc, 'rows[?type!="turn"].n'), [7])
  assert.deepEqual(selectPath(doc, 'models.$keys'), ['model-a'])
  assert.deepEqual(selectPath(doc, 'models[*].cost'), [1])
  assert.deepEqual(selectPath(doc, '$'), [doc])
  assert.deepEqual(selectPath(doc, 'a.missing.b'), [])
  assert.deepEqual(selectPath(doc, 'a.b[9]'), [])
})

test('the JSON path never reaches inherited properties', () => {
  assert.deepEqual(selectPath({}, 'constructor'), [])
  assert.deepEqual(selectPath({}, '__proto__'), [])
  assert.deepEqual(selectPath({ a: 1 }, 'a.toString'), [])
})

test('the JSON path refuses what it cannot read', () => {
  for (const p of ['', 'a..b', 'a.', 'a[', 'a[x]', 'a[?]']) assert.throws(() => parsePath(p), undefined, p)
})

test('numbers are read from numbers and number-like text, and nothing else', () => {
  assert.equal(toNumber(42.5), 42.5)
  assert.equal(toNumber('42.5'), 42.5)
  assert.equal(toNumber(' 17 % '), 17)
  assert.equal(toNumber('1,889'), 1889)
  assert.equal(toNumber('1,234,567.5'), 1234567.5)
  assert.equal(toNumber('18,98'), null, 'a decimal comma is not guessed')
  assert.equal(toNumber('abc'), null)
  assert.equal(toNumber({}), null)
  assert.equal(toNumber(NaN), null)
})

// ---------------------------------------------------------------------------------------
// Meter: scales, formats, failures

test('every scale converts to percentage points', () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`)
  near(convertReading('percent_used', 42.5, null, null).used_pp, 42.5)
  near(convertReading('percent_remaining', 57.5, null, null).used_pp, 42.5)
  near(convertReading('fraction_used', 0.3, null, null).used_pp, 30)
  near(convertReading('fraction_remaining', 0.75, null, null).used_pp, 25)
  near(convertReading('count_used', 50, 200, null).used_pp, 25)
  near(convertReading('count_remaining', 150, 200, null).used_pp, 25)
  assert.equal(convertReading('percent_used', 1, null, null).step_pp, 1, 'a whole number shows a whole-percent step')
  assert.equal(convertReading('count_used', 1, 200, null).step_pp, 0.5, 'a whole count shows a step of one count over the limit')
  assert.equal(convertReading('count_used', 1, 200, null).unit, 'count')
  assert.equal(convertReading('percent_used', 1, null, 0.1).step_pp, 0.1)
  assert.match(convertReading('count_used', 1, 0, null).error, /limit/)
  assert.match(convertReading('count_used', 1, -1, null).error, /limit/, 'an "unlimited" marker is not a limit')
  assert.match(convertReading('fraction_used', 42, null, null).error, /outside/, 'a percent read as a fraction is caught')
})

test('a meter value is kept as given, and the step is what the display shows unless the owner states it', () => {
  // Not rounded to whole percent, and float noise is removed.
  assert.equal(convertReading('percent_used', 42.5, null, null).used_pp, 42.5)
  assert.equal(convertReading('fraction_remaining', 0.89, null, null).used_pp, 11, '(1 - 0.89) * 100 is 10.999999999999996')
  assert.equal(convertReading('fraction_used', 0.123456, null, null).used_pp, 12.3456)
  // One value alone: the finest decimal place it shows.
  assert.equal(convertReading('percent_used', 42.5, null, null).step_pp, 0.1)
  assert.equal(convertReading('percent_used', 42.25, null, null).step_pp, 0.01)
  assert.equal(convertReading('fraction_remaining', 0.905, null, null).step_pp, 0.1)
  // A count window: the decimal place of the count, over the limit.
  assert.ok(Math.abs(convertReading('count_used', 18.98, 1889, null).step_pp - (0.01 / 1889) * 100) < 1e-12)
  assert.equal(convertReading('count_remaining', 150.5, 200, null).step_pp, 0.05)
  // With the rule of a run, the step of a window stays at the finest value it has shown.
  const rule = stepTracker()
  const track = v => rule('weekly', v)
  assert.equal(convertReading('percent_used', 12, null, null, null, track).step_pp, 1)
  assert.equal(convertReading('percent_used', 12.5, null, null, null, track).step_pp, 0.1)
  assert.equal(convertReading('percent_used', 13, null, null, null, track).step_pp, 0.1, 'a later whole value does not bring the step back to 1')
  // What the owner states replaces the rule.
  assert.equal(convertReading('percent_used', 12.5, null, 1, null, track).step_pp, 1)
  assert.equal(convertReading('count_used', 18.98, 1000, null, 5, track).step_pp, 0.5)
  // A step is never smaller than the 6 decimals a window keeps.
  assert.equal(convertReading('count_used', 1, 1e12, null).step_pp, 1e-6)
})

test('the step of each window is tracked over the readings of one run', async () => {
  const state = path.join(tmpRoot, `series-${Math.random().toString(36).slice(2, 8)}.json`)
  const windows = [
    { id: 'weekly', kind: 'weekly', value: 'w', scale: 'percent_used' },
    { id: 'session', kind: 'session', value: 's', scale: 'percent_used' },
    { id: 'monthly', kind: 'monthly', value: 'c', limit: 1000, scale: 'count_used' },
    { id: 'fixed', kind: 'daily', value: 'w', scale: 'percent_used', step_pp: 1 },
  ]
  const series = ['{"w":12,"s":3,"c":40}', '{"w":12.5,"s":4,"c":40.25}', '{"w":13,"s":5,"c":41}'].join('|')
  const ad = make({ meter: { command: [NODE, FAKE, 'series'], windows } }, { FAKE_SERIES: series, FAKE_STATE: state })
  const steps = async () => Object.fromEntries((await ad.readMeter()).windows.map(w => [w.id, w.step_pp]))
  assert.deepEqual(await steps(), { weekly: 1, session: 1, monthly: 0.1, fixed: 1 })
  // The weekly window shows one decimal, the count shows two. The session window does not.
  assert.deepEqual(await steps(), { weekly: 0.1, session: 1, monthly: 0.001, fixed: 1 })
  assert.deepEqual(await steps(), { weekly: 0.1, session: 1, monthly: 0.001, fixed: 1 }, 'the step stays when a later value is whole')
})

test('a JSON meter is read with every scale, limits from paths and reset times', async () => {
  const out = { a: { pu: 42.5, pr: 57.5, fu: 0.3, fr: 0.75, cu: 18.98, lim: 1889, cr: 250, reset: 1_900_000_000, resetIso: '2026-12-21T00:00:00Z' } }
  const windows = [
    { id: 'pu', kind: 'weekly', value: 'a.pu', scale: 'percent_used', resets_at: 'a.resetIso' },
    { id: 'pr', kind: 'weekly', value: 'a.pr', scale: 'percent_remaining', step_pp: 0.1 },
    { id: 'fu', kind: 'session', value: 'a.fu', scale: 'fraction_used' },
    { id: 'fr', kind: 'daily', value: 'a.fr', scale: 'fraction_remaining' },
    { id: 'cu', kind: 'monthly', value: 'a.cu', scale: 'count_used', limit: 'a.lim', scope: 'credits' },
    { id: 'cr', kind: 'monthly', value: 'a.cr', scale: 'count_remaining', limit: 1000, step_pp: 0.1, resets_at: 'a.reset' },
  ]
  const ad = make({ meter: { command: [NODE, FAKE, 'print'], format: 'json', windows } }, { FAKE_OUT: JSON.stringify(out) })
  const m = await ad.readMeter()
  assert.equal(m.ok, true, m.error)
  assert.equal(m.source, 'command')
  assert.equal(m.free, false, 'a meter command is not assumed to be free')
  const w = Object.fromEntries(m.windows.map(x => [x.id, x]))
  // 42.5 shows one decimal, so the step is 0.1 and not an assumed whole percent.
  assert.deepEqual(w.pu, { id: 'pu', kind: 'weekly', used_pp: 42.5, step_pp: 0.1, resets_at: '2026-12-21T00:00:00Z', unit: 'percent' })
  assert.equal(w.pr.used_pp, 42.5)
  assert.equal(w.pr.step_pp, 0.1)
  assert.equal(w.fu.used_pp, 30)
  assert.equal(w.fu.step_pp, 1)
  assert.equal(w.fr.used_pp, 25)
  assert.ok(Math.abs(w.cu.used_pp - (18.98 / 1889) * 100) < 1e-5)
  // 18.98 credits shows two decimals: the step is 0.01 credits over the limit.
  assert.ok(Math.abs(w.cu.step_pp - (0.01 / 1889) * 100) < 1e-6)
  assert.equal(w.cu.unit, 'count')
  assert.equal(w.cu.scope, 'credits')
  assert.equal(w.cr.used_pp, 75)
  assert.equal(w.cr.resets_at, '2030-03-17T17:46:40Z')
})

test('a text meter is read with regular expressions', async () => {
  const text = 'Plan: Pro\nCredits (18.98 of 1,889 covered in plan)\nWeekly: 12% used\n'
  const windows = [
    { id: 'monthly', kind: 'monthly', value: 'Credits \\(([\\d.,]+) of', limit: 'of ([\\d.,]+) covered', scale: 'count_used', step_pp: 0.01 },
    { id: 'weekly', kind: 'weekly', value: 'Weekly: (\\d+)% used', scale: 'percent_used' },
  ]
  const ad = make({ meter: { command: [NODE, FAKE, 'print'], format: 'text', windows, source: 'usage-text' } }, { FAKE_OUT: text })
  const m = await ad.readMeter()
  assert.equal(m.ok, true, m.error)
  assert.equal(m.source, 'usage-text')
  assert.ok(Math.abs(m.windows[0].used_pp - (18.98 / 1889) * 100) < 1e-5)
  assert.equal(m.windows[0].step_pp, 0.01)
  assert.equal(m.windows[1].used_pp, 12)
})

test('a missing required window fails the reading, a missing optional one is skipped', async () => {
  const windows = [
    { id: 'weekly', kind: 'weekly', value: 'w.used', scale: 'percent_used' },
    { id: 'session', kind: 'session', value: 's.used', scale: 'percent_used', optional: true },
  ]
  const ok = make({ meter: { command: [NODE, FAKE, 'print'], windows } }, { FAKE_OUT: '{"w":{"used":3}}' })
  const m = await ok.readMeter()
  assert.equal(m.ok, true)
  assert.deepEqual(m.windows.map(w => w.id), ['weekly'])

  const bad = make({ meter: { command: [NODE, FAKE, 'print'], windows } }, { FAKE_OUT: '{"s":{"used":3}}' })
  const m2 = await bad.readMeter()
  assert.equal(m2.ok, false)
  assert.match(m2.error, /window weekly: no value found/)

  const noLimit = make({ meter: { command: [NODE, FAKE, 'print'], windows: [{ id: 'm', kind: 'monthly', value: 'u', limit: 'l', scale: 'count_used' }] } }, { FAKE_OUT: '{"u":3}' })
  assert.match((await noLimit.readMeter()).error, /no limit found/)
})

test('a meter command that fails, or prints something that is not JSON, gives an error', async () => {
  const failing = make({}, { FAKE_OUT: '{"w":{"used":3}}', FAKE_EXIT: '3', FAKE_STDERR: 'not logged in as someone@example.com in /home/someone/x' })
  const m = await failing.readMeter()
  assert.equal(m.ok, false)
  assert.match(m.error, /exit 3/)
  assert.doesNotMatch(m.error, /someone/, 'private data is scrubbed from the error')

  const garbage = make({}, { FAKE_OUT: 'Welcome!\nno json here' })
  const g = await garbage.readMeter()
  assert.equal(g.ok, false)
  assert.match(g.error, /not JSON/)

  const banner = make({}, { FAKE_OUT: 'Checking for updates...\n{"w":{"used":4}}\n' })
  assert.equal((await banner.readMeter()).windows[0].used_pp, 4, 'a banner line before the JSON is skipped')

  const missing = make({ meter: { command: [path.join(tmpRoot, 'no-such-program')], windows: [{ id: 'w', kind: 'weekly', value: 'x', scale: 'percent_used' }] } })
  const ms = await missing.readMeter()
  assert.equal(ms.ok, false)
  assert.match(ms.error, /could not start|exit/)
})

// ---------------------------------------------------------------------------------------
// Manual meter

test('a manual meter asks for each window and converts the answers', async () => {
  const answers = ['abc', '42.5', '', '1,200']
  const asked = []
  const ask = async q => {
    asked.push(q)
    return answers.shift()
  }
  const windows = [
    { id: 'weekly', kind: 'weekly', scale: 'percent_used', step_pp: 0.1, label: 'Usage page, weekly bar', primary: true },
    { id: 'session', kind: 'session', scale: 'percent_remaining', optional: true },
    { id: 'monthly', kind: 'monthly', scale: 'count_used', limit: 2000 },
  ]
  const ad = make({ meter: { manual: true, windows } }, {}, { ask, isTTY: true })
  assert.equal(ad.manual, true)
  const m = await ad.readMeter()
  assert.equal(m.ok, true, m.error)
  assert.equal(m.source, 'manual')
  assert.equal(m.free, true)
  assert.deepEqual(m.windows, [
    { id: 'weekly', kind: 'weekly', used_pp: 42.5, step_pp: 0.1, primary: true, unit: 'percent' },
    { id: 'monthly', kind: 'monthly', used_pp: 60, step_pp: 0.05, unit: 'count' },
  ])
  assert.equal(asked.length, 4, 'an answer that is not a number is asked again')
  assert.match(asked[0], /Usage page, weekly bar/)
  assert.match(asked[3], /amount used of 2000/)
  assert.ok(ad.flags.includes('meter_manual'))
})

test('a manual meter refuses to run without a terminal', async () => {
  let called = false
  const ad = make({ meter: { manual: true, windows: [{ id: 'weekly', kind: 'weekly', scale: 'percent_used' }] } }, {}, { isTTY: false, ask: async () => ((called = true), '1') })
  const m = await ad.readMeter()
  assert.equal(m.ok, false)
  assert.match(m.error, /no terminal/)
  assert.equal(called, false)
  const p = await ad.probe()
  assert.equal(p.ok, false)
  assert.match(p.problems.join(' '), /no terminal/)
})

test('a manual meter gives up after three answers that are not valid, or on "q"', async () => {
  const bad = make({ meter: { manual: true, windows: [{ id: 'weekly', kind: 'weekly', scale: 'fraction_used' }] } }, {}, { isTTY: true, ask: async () => '42' })
  const m = await bad.readMeter()
  assert.equal(m.ok, false)
  assert.match(m.error, /no valid value/)
  const quit = make({ meter: { manual: true, windows: [{ id: 'weekly', kind: 'weekly', scale: 'percent_used' }] } }, {}, { isTTY: true, ask: async () => 'q' })
  assert.match((await quit.readMeter()).error, /cancelled/)
})

// ---------------------------------------------------------------------------------------
// Units

const NASTY = 'Fix the bug. 100% sure! Use "quotes" & pipes | here.\nSecond line %PATH% !VAR! $(whoami) `id` ^& > out.txt\r\nLast line\n'

test('a prompt with shell characters reaches the program intact through stdin', async () => {
  const rec = path.join(tmpRoot, 'rec-stdin.jsonl')
  const cwd = await freshDir('unit')
  const ad = make({}, { FAKE_RECORD: rec })
  const r = await ad.runUnit({ prompt: NASTY, profile: 'edit', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, true, r.error)
  const [call] = await records(rec)
  assert.equal(call.prompt, NASTY)
  assert.equal(call.cwd, cwd)
  assert.deepEqual(call.argv, ['--model', 'm-small', '--dir', cwd, '--allow-edits', '--effort', 'low'])
  assert.ok(!call.argv.some(a => a.includes('Fix the bug')), 'the prompt is never an argument')
})

test('a prompt with shell characters reaches the program intact through a file outside the work folder', async () => {
  const rec = path.join(tmpRoot, 'rec-file.jsonl')
  const cwd = await freshDir('unit')
  const ad = make(
    {
      unit: {
        ...account().unit,
        command: [NODE, FAKE, 'run', '{profile_args}', '--prompt-file', '{prompt_file}', '--model', '{model}'],
        prompt_via: 'file',
      },
    },
    { FAKE_RECORD: rec },
  )
  const r = await ad.runUnit({ prompt: NASTY, profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, true, r.error)
  const [call] = await records(rec)
  assert.equal(call.prompt, NASTY)
  assert.equal(call.argv[0], '--read-only', '{profile_args} places the profile arguments')
  assert.deepEqual(call.argv.slice(-4), ['--model', 'm-small', '--effort', 'low'])
  assert.ok(!call.prompt_file.startsWith(cwd), 'the prompt file is not in the work folder')
  assert.deepEqual(await readdir(cwd), [], 'nothing was written to the work folder')
  await assert.rejects(readFile(call.prompt_file), 'the prompt file is removed afterwards')
})

test('effort arguments are left out when the cell has no effort, and {effort} without one is an error', async () => {
  const rec = path.join(tmpRoot, 'rec-effort.jsonl')
  const cwd = await freshDir('unit')
  const ad = make({}, { FAKE_RECORD: rec })
  const r = await ad.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'm-small', effort: null }, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, true, r.error)
  const [call] = await records(rec)
  assert.deepEqual(call.argv, ['--model', 'm-small', '--dir', cwd, '--read-only'])

  const inline = make({ unit: { ...account().unit, command: [NODE, FAKE, 'run', '--effort', '{effort}'] } })
  const r2 = await inline.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'm-small', effort: null }, cwd, timeoutMs: 30_000 })
  assert.equal(r2.ok, false)
  assert.match(r2.error, /effort_args/)
})

test('buildUnitArgs replaces placeholders inside arguments only', () => {
  const unit = { command: ['prog', '--model={model}', '-C', '{cwd}', '{effort_args}', 'literal{not_a_placeholder}'], effort_args: ['--effort', '{effort}'], profile_args: { read: [], edit: ['-w'] } }
  const args = buildUnitArgs(unit, { model: 'a/b', effort: 'high', cwd: 'C:\\work dir', promptFile: null, profile: 'edit' })
  assert.deepEqual(args, ['--model=a/b', '-C', 'C:\\work dir', '--effort', 'high', 'literal{not_a_placeholder}', '-w'])
})

test('token fields are mapped with explicit inclusion switches', async () => {
  const cwd = await freshDir('unit')
  const ad = make()
  const r = await ad.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, true, r.error)
  // 1200 input includes 200 cached. 300 output excludes 100 reasoning.
  assert.deepEqual(r.usage_by_model, { 'm-small': { input: 1000, cache_read: 200, cache_write_5m: 0, cache_write_1h: 0, output: 400, reasoning: 100, requests: null, max_prompt_tokens: null } })
  assert.equal(r.turns, 3)
  assert.equal(r.reported_cost_usd, 0.0123)
  assert.equal(r.billing, 'unknown')

  const other = make({ unit: { ...account().unit, usage: { ...USAGE, input_includes_cache_read: false, output_includes_reasoning: true } } })
  const r2 = await other.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r2.usage_by_model['m-small'].input, 1200)
  assert.equal(r2.usage_by_model['m-small'].output, 300)
  assert.equal(r2.usage_by_model['m-small'].reasoning, 100)
})

test('a missing inclusion switch is a configuration error, not a silent default', () => {
  const { input_includes_cache_read, ...noSwitch } = USAGE
  assert.throws(() => make({ unit: { ...account().unit, usage: noSwitch } }), /input_includes_cache_read/)
  const { output_includes_reasoning, ...noSwitch2 } = USAGE
  assert.throws(() => make({ unit: { ...account().unit, usage: noSwitch2 } }), /output_includes_reasoning/)
  const writes = { ...USAGE, cache_write_5m: 'usage.cache_creation' }
  assert.throws(() => make({ unit: { ...account().unit, usage: writes } }), /input_includes_cache_write/)
})

test('token counts that contradict the switches, or are missing, fail the unit', async () => {
  const cwd = await freshDir('unit')
  const ad = make({}, { FAKE_USAGE: JSON.stringify({ input_tokens: 100, cached_tokens: 200, output_tokens: 5 }) })
  const r = await ad.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, false)
  assert.match(r.error, /fewer than the cache tokens/)

  const none = make({}, { FAKE_USAGE: '{}' })
  const r2 = await none.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r2.ok, false)
  assert.match(r2.error, /^the harness reported no token usage \(no token counts/)

  // Token fields that are there and all zero are no token report either.
  const zero = make({}, { FAKE_USAGE: JSON.stringify({ input_tokens: 0, cached_tokens: 0, output_tokens: 0, reasoning_tokens: 0 }) })
  const r4 = await zero.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r4.ok, false)
  assert.match(r4.error, /^the harness reported no token usage \(the token counts in the output are zero\)/)

  const partial = make({}, { FAKE_USAGE: JSON.stringify({ input_tokens: 50, output_tokens: 5 }) })
  const r3 = await partial.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r3.ok, true, 'fields that are absent count as zero (some programs omit zero values)')
  assert.equal(r3.usage_by_model['m-small'].reasoning, null)
})

test('JSON lines output is summed with wildcards and filters', async () => {
  const cwd = await freshDir('unit')
  const ad = make(
    {
      unit: {
        ...account().unit,
        output: 'jsonl',
        usage: { input: '[*].usage.input_tokens', output: '[*].usage.output_tokens', requests: '[?type=turn].usage.output_tokens', model_id: '[?type=turn].model' },
        success: { path: '[?type=result].is_error', equals: false },
        turns: '[?type=result].num_turns',
        cost_usd: undefined,
      },
    },
    { FAKE_FORMAT: 'jsonl', FAKE_MODEL: 'm-small-20261201' },
  )
  const r = await ad.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, true, r.error)
  // The model of the cell under a dated name: the same model, booked under the reported id.
  const u = r.usage_by_model['m-small-20261201']
  assert.equal(u.input, 1000)
  assert.equal(u.output, 150)
  assert.equal(r.turns, 2)
})

test('a unit whose output names another model fails, with the rule every adapter uses', async () => {
  const cwd = await freshDir('unit')
  const ad = make({}, { FAKE_MODEL: 'm-large' })
  const r = await ad.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'the unit ran on m-large, not on m-small')
  assert.deepEqual(Object.keys(r.usage_by_model), ['m-large'], 'the tokens are booked on the model that did the work')
  assert.deepEqual(ad.flags, ['billing_unchecked'])

  // "m-small-mini" is another model. A date stamp or a tag is not.
  const mini = make({}, { FAKE_MODEL: 'm-small-mini' })
  assert.equal((await mini.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })).ok, false)
  const tagged = make({}, { FAKE_MODEL: 'm-small@3' })
  assert.equal((await tagged.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })).ok, true)

  // Another failure of the unit is reported first.
  const failed = make({}, { FAKE_MODEL: 'm-large', FAKE_IS_ERROR: '1' })
  assert.match((await failed.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })).error, /reported that the run failed/)

  // A literal model id is the statement of the owner. It is not compared with the cell.
  const literal = make({ unit: { ...account().unit, usage: { ...USAGE, model_id: { literal: 'priced-model' } } } }, { FAKE_MODEL: 'm-large' })
  const rl = await literal.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(rl.ok, true, rl.error)
  assert.deepEqual(Object.keys(rl.usage_by_model), ['priced-model'])

  // No model_id at all: the model of the cell, nothing to compare.
  const { model_id, ...noModel } = USAGE
  const silent = make({ unit: { ...account().unit, usage: noModel } }, { FAKE_MODEL: 'm-large' })
  const rs = await silent.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(rs.ok, true, rs.error)
  assert.deepEqual(Object.keys(rs.usage_by_model), ['m-small'])
  assert.deepEqual(silent.flags, ['billing_unchecked'])
})

test('a model selector that finds no model id flags the run', async () => {
  const cwd = await freshDir('unit')
  const ad = make({ unit: { ...account().unit, usage: { ...USAGE, model_id: 'no.such.field' } } })
  const r = await ad.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, true, r.error)
  assert.deepEqual(Object.keys(r.usage_by_model), ['m-small'])
  assert.ok(ad.flags.includes('reported_model_unreadable'))
  assert.equal(usageFromOutput({ u: { i: 10, o: 5 } }, { input: 'u.i', output: 'u.o', model_id: 'm' }, 'json', 'cell-model').named, 'missing')
  assert.equal(usageFromOutput({ m: 'x-1', u: { i: 10, o: 5 } }, { input: 'u.i', output: 'u.o', model_id: 'm' }, 'json', 'cell-model').named, 'output')
  assert.equal(usageFromOutput({ u: { i: 10, o: 5 } }, { input: 'u.i', output: 'u.o' }, 'json', 'cell-model').named, 'config')
})

test('a unit that names two models fails instead of pricing all tokens as one', () => {
  const doc = { models: ['model-a', 'model-b'], u: { i: 10, o: 5 } }
  const r = usageFromOutput(doc, { input: 'u.i', output: 'u.o', model_id: 'models[*]' }, 'json', 'cell-model')
  assert.match(r.error, /2 models/)
  const lit = usageFromOutput(doc, { input: 'u.i', output: 'u.o', model_id: { literal: 'fixed-model' } }, 'json', 'cell-model')
  assert.deepEqual(Object.keys(lit.byModel), ['fixed-model'])
})

test('a failing unit command, and a run the harness marks as failed, are reported', async () => {
  const cwd = await freshDir('unit')
  const failing = make({}, { FAKE_EXIT: '2', FAKE_STDERR: 'fatal: quota for someone@example.com' })
  const r = await failing.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, false)
  assert.match(r.error, /exit 2/)
  assert.doesNotMatch(r.error, /someone@example\.com/)

  const marked = make({}, { FAKE_IS_ERROR: '1' })
  const r2 = await marked.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r2.ok, false)
  assert.match(r2.error, /reported that the run failed/)
  assert.equal(r2.usage_by_model['m-small'].output, 400, 'tokens of a failed run still count')

  const limited = make({ unit: { ...account().unit, limited_regex: 'quota for' } }, { FAKE_STDERR: 'quota for this window reached' })
  const r3 = await limited.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r3.limited, true)
  assert.equal(r3.ok, false)
})

test('a unit with no token report returns an empty usage map and flags the run', async () => {
  const cwd = await freshDir('unit')
  const ad = make({ unit: { ...account().unit, output: 'text', usage: null, success: undefined, turns: undefined, cost_usd: undefined } })
  assert.ok(ad.flags.includes('usage_not_reported'))
  const r = await ad.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, true, r.error)
  assert.deepEqual(r.usage_by_model, {})
})

// ---------------------------------------------------------------------------------------
// Probe and billing

const AUTH = { auth: { method: 'plan-login', email: 'someone@example.com' } }
const BILLING = { command: [NODE, FAKE, 'print'], format: 'json', value: 'auth.method', subscription: ['plan-login'], api_key: ['api-key'], api_key_env: ['EXAMPLE_API_KEY_BILLING'] }

test('the probe reads the version and shows subscription billing only from a listed value', async () => {
  const ad = make({ billing: BILLING }, { FAKE_OUT: JSON.stringify(AUTH) })
  const p = await ad.probe()
  assert.equal(p.ok, true, p.problems.join('; '))
  assert.equal(p.version, '2.4.1')
  assert.equal(p.billing, 'subscription')
  assert.doesNotMatch(JSON.stringify(p), /someone/, 'nothing from the check output is kept')
  assert.deepEqual(ad.flags, [])
  const cwd = await freshDir('unit')
  const r = await ad.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.billing, 'subscription', 'units inherit the checked billing')
})

test('API-key billing stops the probe; an unlisted value stays unknown', async () => {
  const api = make({ billing: BILLING }, { FAKE_OUT: JSON.stringify({ auth: { method: 'api-key' } }) })
  const p = await api.probe()
  assert.equal(p.billing, 'api_key')
  assert.equal(p.ok, false)

  const other = make({ billing: BILLING }, { FAKE_OUT: JSON.stringify({ auth: { method: 'something-new' } }) })
  const p2 = await other.probe()
  assert.equal(p2.billing, 'unknown')
  assert.equal(p2.ok, true)
  assert.match(p2.problems.join(' '), /no value listed/)

  const env = make({ billing: BILLING }, { FAKE_OUT: JSON.stringify(AUTH), EXAMPLE_API_KEY_BILLING: 'x' })
  const p3 = await env.probe()
  assert.equal(p3.billing, 'api_key')
  assert.equal(p3.ok, false)

  const broken = make({ billing: BILLING }, { FAKE_OUT: JSON.stringify(AUTH), FAKE_EXIT: '1' })
  // The version command fails first here, so the probe stops on it.
  assert.equal((await broken.probe()).ok, false)
})

test('the probe names the problem that stops a run first', async () => {
  // The runner gives the first problem as the reason when it does not start.
  const api = make({ billing: BILLING, env: {} }, { FAKE_OUT: JSON.stringify({ auth: { method: 'api-key' } }) })
  const p = await api.probe()
  assert.equal(p.ok, false)
  assert.match(p.problems[0], /the billing check reports API-key billing, not the plan/)
  assert.match(p.problems[1], /no variables are removed/)

  const manual = make({ billing: BILLING, meter: { manual: true, windows: [{ id: 'weekly', kind: 'weekly', scale: 'percent_used' }] } }, { FAKE_OUT: JSON.stringify({ auth: { method: 'something-new' } }) }, { isTTY: false })
  const pm = await manual.probe()
  assert.equal(pm.ok, false)
  assert.match(pm.problems[0], /there is no terminal/)
  assert.match(pm.problems[1], /no value listed/)
})

test('per-unit billing is read from the unit output when configured', async () => {
  const cwd = await freshDir('unit')
  const ad = make({ unit: { ...account().unit, billing: { value: 'plan', subscription: ['pro'] } } })
  const r = await ad.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.billing, 'subscription')
  const ad2 = make({ unit: { ...account().unit, billing: { value: 'plan', subscription: ['max'] } } })
  const r2 = await ad2.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r2.billing, 'unknown')
})

test('assume_subscription is reported as unknown billing with a flag; no billing config is flagged too', async () => {
  const assumed = make({ billing: 'assume_subscription' })
  const p = await assumed.probe()
  assert.equal(p.billing, 'unknown')
  assert.equal(p.ok, true)
  assert.ok(assumed.flags.includes('billing_assumed'))
  const none = make({ billing: undefined })
  assert.equal((await none.probe()).billing, 'unknown')
  assert.ok(none.flags.includes('billing_unchecked'))
})

test('an empty environment removal list is reported', async () => {
  const ad = make({ env: { set: { EXAMPLE_HOME: path.join(tmpRoot, 'home') } } })
  assert.equal(ad.envScrubbed, false)
  const p = await ad.probe()
  assert.equal(p.ok, true)
  assert.match(p.problems.join(' '), /no variables are removed/)
})

test('the configuration check names each problem', () => {
  const problems = checkCommandConfig({
    vendor: 'Bad Vendor!',
    surface: 'phone',
    meter: {
      command: ['curl', 'https://example.invalid/usage'],
      windows: [
        { id: 'w', kind: 'weekly', value: 'a', scale: 'percent' },
        { id: 'w', kind: 'yearly', value: 'a', scale: 'count_used' },
      ],
    },
    unit: { command: ['prog'], prompt_via: 'file', profile_args: { read: [] } },
  })
  const all = problems.join('\n')
  for (const re of [/vendor/, /surface/, /generic HTTP client/, /scale must be/, /used twice/, /kind must be/, /limit is required/, /\{prompt_file\}/, /profile_args/, /unit.usage is required/]) {
    assert.match(all, re)
  }
  assert.deepEqual(checkCommandConfig(account()), [])
  assert.throws(() => createAdapter({ ...account(), meter: { settle_seconds: 1 } }), /meter.command is required/)
})

test('the key list of the adapter is the one the configuration loader uses', () => {
  assert.deepEqual(CONFIG_KEYS, ADAPTER_CONFIG_KEYS.command)
})

// A shell or an interpreter that gets its program on the command line or on stdin.
const REFUSED = [
  ['cmd', '/c', 'tool usage'],
  ['cmd.exe', '/d', '/s', '/c', 'tool'],
  ['C:\\Windows\\System32\\cmd.exe', '/c', 'tool'],
  ['cmd'],
  ['powershell', '-Command', 'Invoke-RestMethod https://example.invalid/usage'],
  ['powershell.exe', '-NoProfile', '-c', 'x'],
  ['pwsh', '-EncodedCommand', 'AAAA'],
  ['pwsh', '-enc', 'AAAA'],
  ['pwsh', '-e', 'AAAA'],
  ['pwsh', '-ec', 'AAAA'],
  ['powershell', '/Command', 'x'],
  ['pwsh', '-CommandWithArgs', 'x'],
  ['pwsh', '-cwa', 'x'],
  ['powershell', 'Get-Content usage.json'],
  ['pwsh', 'meter.ps1'],
  ['pwsh'],
  ['pwsh', '-File'],
  ['pwsh', '-File', '-'],
  ['pwsh', '-ExecutionPolicy', '-Command', 'x'],
  ['bash', '-c', 'curl https://example.invalid/usage'],
  ['sh', '-c', 'x'],
  ['zsh', '-c', 'x'],
  ['/bin/bash', '-lc', 'x'],
  ['bash', '-o', 'pipefail', '-c', 'x'],
  ['bash', '--norc', '-ec', 'x'],
  ['bash', '--rcfile', '-c', 'x'],
  ['dash', '-c', 'x'],
  ['fish', '--command', 'x'],
  ['fish', '--command=x'],
  ['fish', '-C', 'x', 'meter.fish'],
  ['bash'],
  ['bash', '-s'],
  ['sh', '-'],
  ['node', '-e', 'fetch("https://example.invalid/usage")'],
  ['node', '--eval', 'x'],
  ['node', '--eval=x'],
  ['node', '-p', '1'],
  ['node', '--print', '1'],
  ['node', '-pe', '1'],
  ['nodejs', '-e', 'x'],
  ['C:\\Program Files\\nodejs\\node.exe', '-e', 'x'],
  ['node', '-r', './setup.js', '-e', 'x'],
  ['node', '--title', '-e', 'x'],
  ['node'],
  ['node', '-'],
  ['bun', '-e', 'x'],
  ['bun', 'run', '-'],
  ['deno', 'eval', 'x'],
  ['deno'],
  ['deno', 'repl'],
  ['deno', 'run', '-'],
  ['python', '-c', 'x'],
  ['python3', '-c', 'x'],
  ['python3.12', '-uc', 'x'],
  ['python', '-Bc', 'x'],
  ['py', '-3', '-c', 'x'],
  ['pypy3', '-c', 'x'],
  ['python', '-W', 'ignore', '-c', 'x'],
  ['python', '-W', '-c', 'x'],
  ['python'],
  ['python', '-'],
  ['python', '-m'],
  ['perl', '-e', 'x'],
  ['perl', '-E', 'x'],
  ['perl', '-ne', 'x'],
  ['perl', '-lane', 'x'],
  ['perl', '-MData::Dumper', '-e', 'x'],
  ['perl', '-0777', '-pe', 'x'],
  ['perl', '-l012e', 'x'],
  ['perl'],
  ['ruby', '-e', 'x'],
  ['ruby', '-ne', 'x'],
  ['ruby', '-rjson', '-e', 'x'],
  ['ruby', '-r', '-e', 'x'],
  ['ruby'],
  // A placeholder could turn the prompt file, or a file of the task, into the program.
  ['node', '{prompt_file}'],
  ['bash', '{cwd}/run.sh'],
  ['python3', '-X', '{effort}', 'tool.py'],
]

// A script file, a module, or a program that is no shell and no interpreter.
const ALLOWED = [
  [NODE, FAKE, 'print'],
  ['node', 'cli.js', '-p', 'x', '-e', 'y', '-c'],
  ['node', '--no-warnings', '-r', './setup.js', 'cli.js'],
  ['node', '--max-old-space-size=4096', 'cli.js'],
  ['node.cmd', 'cli.js'],
  ['bun', 'run', 'cli.ts'],
  ['bun', 'cli.ts', '-e'],
  ['deno', 'run', '--allow-read', 'cli.ts'],
  ['deno', 'run', '-c', 'deno.json', 'cli.ts', 'eval'],
  ['python3', 'tool.py', '-c', 'config.toml'],
  ['python3', '-u', 'tool.py'],
  ['python', '-m', 'vendortool', '-c', 'x'],
  ['python', '-mvendortool'],
  ['python3', '-Wignore::DeprecationWarning', 'tool.py'],
  ['python3', '-X', 'utf8', 'tool.py'],
  ['py', '-3', 'tool.py'],
  ['perl', 'tool.pl', '-e'],
  ['perl', '-Ilib', 'tool.pl'],
  ['perl', '-I', 'lib', 'tool.pl'],
  ['perl', '-MData::Dumper', 'tool.pl'],
  ['perl', '-w', 'tool.pl'],
  ['ruby', 'tool.rb', '-e'],
  ['ruby', '-Ilib', '-rjson', 'tool.rb'],
  ['ruby', '-W0', 'tool.rb'],
  ['bash', 'meter.sh'],
  ['bash', '-eu', 'meter.sh'],
  ['bash', '-euo', 'pipefail', 'meter.sh'],
  ['sh', './meter.sh', '-c'],
  ['bash', '--', 'meter.sh'],
  ['bash', '--norc', 'meter.sh'],
  ['zsh', '+x', 'meter.zsh'],
  ['pwsh', '-File', 'meter.ps1', '-Command', 'x'],
  ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\tools\\meter.ps1'],
  ['pwsh', '-nop', '-noni', '-f', 'meter.ps1'],
  ['vendortool', '-c', 'x', '-e', 'y'],
  ['vendortool', 'eval', '{model}'],
  ['bashful', '-c', 'x'],
  ['nodemon', '-e', 'x'],
  ['python-tool', '-c', 'x'],
  ['tool.cmd', '/c'],
]

test('a shell or an interpreter that gets its program on the command line or on stdin is refused', () => {
  for (const c of REFUSED) assert.equal(typeof inlineCodeProblem(c), 'string', `should be refused: ${JSON.stringify(c)}`)
  for (const c of ALLOWED) assert.equal(inlineCodeProblem(c), null, `should be allowed: ${JSON.stringify(c)}`)
  // The reason names the form.
  assert.match(inlineCodeProblem(['bash', '-lc', 'x']), /program text on the command line \(-c\)/)
  assert.match(inlineCodeProblem(['node', '--eval=x']), /program text on the command line \(--eval\)/)
  assert.match(inlineCodeProblem(['deno', 'eval', 'x']), /program text on the command line \(eval\)/)
  assert.match(inlineCodeProblem(['python3']), /names no script file/)
  assert.match(inlineCodeProblem(['pwsh', 'meter.ps1']), /must name its script with -File/)
  assert.match(inlineCodeProblem(['cmd', '/c', 'x']), /runs command text/)
  assert.match(inlineCodeProblem(['node', '{prompt_file}']), /placeholder/)
})

test('the refusal applies to every command of the adapter: version, billing, meter and unit', () => {
  const inline = ['bash', '-c', 'tool usage']
  const cases = {
    'version.command': account({ version: { command: inline } }),
    'billing.command': account({ billing: { ...BILLING, command: ['node', '-e', 'x'] } }),
    'meter.command': account({ meter: { ...account().meter, command: ['powershell', '-Command', 'Invoke-RestMethod https://example.invalid'] } }),
    'unit.command': account({ unit: { ...account().unit, command: ['python3', '-c', 'x', '{model}'] } }),
  }
  for (const [where, acct] of Object.entries(cases)) {
    const problems = checkCommandConfig(acct)
    assert.equal(problems.length, 1, `${where}: ${problems.join(' | ')}`)
    assert.ok(problems[0].startsWith(`${where}: `), problems[0])
    assert.match(problems[0], /refuses a shell or an interpreter that does not run a script file/)
    assert.throws(() => createAdapter(acct, { env: process.env }), /refuses a shell or an interpreter/, where)
  }
  // Program text that comes in through the profile or the effort arguments is seen too.
  const viaProfile = checkCommandConfig(account({ unit: { ...account().unit, command: ['bash'], profile_args: { read: ['tool.sh'], edit: ['-c', 'tool --write'] } } }))
  assert.match(viaProfile.join(' | '), /unit\.command: "bash" gets its program text on the command line \(-c\)/)
  const viaEffort = checkCommandConfig(account({ unit: { ...account().unit, command: ['node', '{effort_args}', 'cli.js'], effort_args: ['-e', 'x'] } }))
  assert.match(viaEffort.join(' | '), /unit\.command: "node" gets its program text on the command line \(-e\)/)
  const viaMarker = checkCommandConfig(account({ unit: { ...account().unit, command: ['bash', '{profile_args}'], profile_args: { read: ['-c', 'x'], edit: ['-c', 'y'] } } }))
  assert.equal(viaMarker.length, 1, 'one problem for the same reason in both profiles')
  // The script of a unit must not be the prompt file.
  const promptAsScript = checkCommandConfig(account({ unit: { ...account().unit, command: ['node', '{prompt_file}'], prompt_via: 'file' } }))
  assert.match(promptAsScript.join(' | '), /placeholder before or in the name of its script file/)
  // An interpreter that runs a script file stays allowed, in every place.
  assert.deepEqual(checkCommandConfig(account({ billing: BILLING })), [])
  assert.deepEqual(checkCommandConfig(account({ unit: { ...account().unit, command: ['python3', 'tool.py', '-c', 'cfg.toml', '--model', '{model}'] } })), [])
})

test('generic HTTP clients are refused by the name of the program, on every system', () => {
  for (const prog of ['curl', 'curl.exe', '/usr/bin/wget', 'C:\\tools\\curl.exe', 'C:\\tools\\CURL.EXE', 'xh', 'http', 'httpie']) {
    const problems = checkCommandConfig(account({ meter: { ...account().meter, command: [prog, 'https://example.invalid/usage'] } }))
    assert.match(problems.join(' | '), /generic HTTP client/, prog)
  }
  // A cmdlet is not a program. The shell that would run it is what the check refuses.
  const cmdlet = checkCommandConfig(account({ meter: { ...account().meter, command: ['pwsh', '-Command', 'Invoke-WebRequest https://example.invalid/usage'] } }))
  assert.match(cmdlet.join(' | '), /gets its program text on the command line \(-Command\)/)
  // A program whose name only contains such a name is not refused.
  assert.deepEqual(checkCommandConfig(account({ meter: { ...account().meter, command: ['curly-tool', 'usage'] } })), [])
})

test('a count window can state its display step in counts', () => {
  assert.ok(Math.abs(convertReading('count_used', 18.98, 1889, null, 0.01).step_pp - (0.01 / 1889) * 100) < 1e-15)
  const problems = checkCommandConfig(account({ meter: { command: [NODE, FAKE, 'print'], windows: [{ id: 'w', kind: 'weekly', value: 'a', scale: 'percent_used', step_count: 1 }] } }))
  assert.match(problems.join(' '), /step_count applies only to count scales/)
})

test('the worked examples in the documentation and config.example.json pass the configuration check', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const doc = await readFile(path.join(root, 'docs', 'ADDING_A_VENDOR.md'), 'utf8')
  const blocks = [...doc.matchAll(/```json\n(\{[\s\S]*?\})\n```/g)].map(m => JSON.parse(m[1])).filter(b => b.adapter === 'command')
  assert.equal(blocks.length, 2, 'two complete worked examples')
  const example = JSON.parse(await readFile(path.join(root, 'config.example.json'), 'utf8'))
  const fromDoc = blocks.map((b, i) => ({ ...b, id: `doc-example-${i}` }))
  const { config, problems } = normalizeConfig({ ...example, accounts: [...example.accounts, ...fromDoc] }, root)
  assert.deepEqual(problems, [])
  const commandAccounts = config.accounts.filter(a => a.adapter === 'command')
  assert.equal(commandAccounts.length, 3)
  for (const a of commandAccounts) assert.deepEqual(checkCommandConfig(a), [], a.id)
})

// ---------------------------------------------------------------------------------------
// With the runner

test('a run through the runner with a count meter produces a valid result', async () => {
  const state = path.join(tmpRoot, 'runner-state.json')
  const { config, problems } = normalizeConfig({
    submitter: 'tester',
    accounts: [
      account({
        cells: [{ model: 'ex-model', effort: 'low' }],
        billing: 'assume_subscription',
        // The statement of the owner is no proof, so the owner must accept that in the open.
        allow_billing_unknown: true,
        meter: { command: [NODE, FAKE, 'counter'], windows: [{ id: 'monthly', kind: 'monthly', value: 'used', limit: 'limit', scale: 'count_used', resets_at: 'reset', primary: true }] },
        budget: { max_pp: { monthly: 2 } },
        filler: 'none',
      }),
    ],
  })
  assert.deepEqual(problems, [])
  const acct = config.accounts[0]
  const adapter = createAdapter(acct, { env: { ...process.env, FAKE_STATE: state }, scratchDir: tmpRoot })
  const pricing = {
    schema_version: 1,
    currency: 'USD',
    unit: 'per_million_tokens',
    models: [{ vendor: 'examplevendor', model: 'ex-model', prices: { input: 1, output: 5, cache_read: 0.1 }, source_url: 'https://example.invalid/pricing', retrieved: '2026-01-01' }],
  }
  const workRoot = await freshDir('runner')
  const workload = { ...simWorkload, prepareFixture: async (id, dir) => (await mkdir(dir, { recursive: true }), { dir, before: {} }) }
  const clock = fakeClock()
  const result = await runAccount(acct, { adapter, pricing, submitter: 'tester', benchVersion: '0.0.0+test', kind: 'manual', workRoot, sleep: clock.sleep, now: clock.now, workload, processNames: () => [], skipIdleCheck: true })
  assert.deepEqual(validateResult(result), [])
  assert.equal(result.account.vendor, 'examplevendor')
  assert.equal(result.harness.adapter, 'command')
  assert.equal(result.status, 'ok', result.status_detail)
  const meters = result.events.filter(e => e.type === 'meter')
  assert.ok(meters.length >= 2)
  assert.equal(meters[0].windows[0].unit, 'count')
  assert.equal(meters[meters.length - 1].windows[0].used_pp, 2.1, 'three units at 7 counts of 1000 each')
  assert.ok(meters.every(m => m.windows[0].step_pp === 0.1), 'whole counts of 1000: a step of one count')
  assert.ok(result.flags.includes('billing_assumed'), result.flags.join(','))
  assert.ok(result.flags.includes('billing_unconfirmed'), result.flags.join(','))
  const a = analyzeResult(result, pricing)
  assert.equal(a.windows.monthly.unit, 'count')
  assert.ok(a.windows.monthly.delta_pp > 0)
})

/** One run of the fake program through the runner. Returns the result. */
async function runThroughRunner(over, env = {}) {
  const state = path.join(tmpRoot, `runner-state-${Math.random().toString(36).slice(2, 8)}.json`)
  const { config, problems } = normalizeConfig({
    submitter: 'tester',
    accounts: [
      account({
        cells: [{ model: 'ex-model', effort: 'low' }],
        billing: 'assume_subscription',
        allow_billing_unknown: true,
        meter: { command: [NODE, FAKE, 'counter'], windows: [{ id: 'monthly', kind: 'monthly', value: 'used', limit: 'limit', scale: 'count_used', primary: true }] },
        budget: { max_pp: { monthly: 2 } },
        filler: 'none',
        ...over,
      }),
    ],
  })
  assert.deepEqual(problems, [])
  const acct = config.accounts[0]
  const adapter = createAdapter(acct, { env: { ...process.env, FAKE_STATE: state, ...env }, scratchDir: tmpRoot })
  const pricing = { schema_version: 1, currency: 'USD', unit: 'per_million_tokens', models: [] }
  const workRoot = await freshDir('runner')
  const workload = { ...simWorkload, prepareFixture: async (id, dir) => (await mkdir(dir, { recursive: true }), { dir, before: {} }) }
  const clock = fakeClock()
  const result = await runAccount(acct, { adapter, pricing, submitter: 'tester', benchVersion: '0.0.0+test', kind: 'manual', workRoot, sleep: clock.sleep, now: clock.now, workload, processNames: () => [], skipIdleCheck: true })
  assert.deepEqual(validateResult(result), [])
  return result
}

test('through the runner: a program with no token report flags the result', async () => {
  const result = await runThroughRunner({ unit: { ...account().unit, output: 'text', usage: null, success: undefined, turns: undefined, cost_usd: undefined } })
  assert.ok(result.flags.includes('usage_not_reported'), result.flags.join(','))
  const units = result.events.filter(e => e.type === 'unit')
  assert.ok(units.length >= 1)
  assert.ok(units.every(u => u.ok === true && Object.keys(u.usage_by_model).length === 0))
})

test('through the runner: a unit on another model is a failed unit, and a flag set by a unit reaches the result', async () => {
  const other = await runThroughRunner({}, { FAKE_MODEL: 'ex-model-large' })
  const units = other.events.filter(e => e.type === 'unit')
  assert.ok(units.length >= 1)
  assert.ok(units.every(u => u.ok === false && u.error === 'the unit ran on ex-model-large, not on ex-model'), JSON.stringify(units.map(u => u.error)))
  const unreadable = await runThroughRunner({ unit: { ...account().unit, usage: { ...USAGE, model_id: 'no.such.field' } } })
  assert.ok(unreadable.flags.includes('reported_model_unreadable'), unreadable.flags.join(','))
})
