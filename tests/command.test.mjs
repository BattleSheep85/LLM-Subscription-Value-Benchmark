import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { createAdapter, checkCommandConfig, parsePath, selectPath, toNumber, convertReading, usageFromOutput, buildUnitArgs } from '../bench/adapters/command.mjs'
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
  assert.equal(convertReading('percent_used', 1, null, null).step_pp, 1, 'percent meters default to a whole-percent step')
  assert.equal(convertReading('count_used', 1, 200, null).step_pp, 0.5, 'count meters default to one count over the limit')
  assert.equal(convertReading('count_used', 1, 200, null).unit, 'count')
  assert.equal(convertReading('percent_used', 1, null, 0.1).step_pp, 0.1)
  assert.match(convertReading('count_used', 1, 0, null).error, /limit/)
  assert.match(convertReading('count_used', 1, -1, null).error, /limit/, 'an "unlimited" marker is not a limit')
  assert.match(convertReading('fraction_used', 42, null, null).error, /outside/, 'a percent read as a fraction is caught')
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
  assert.deepEqual(w.pu, { id: 'pu', kind: 'weekly', used_pp: 42.5, step_pp: 1, resets_at: '2026-12-21T00:00:00Z', unit: 'percent' })
  assert.equal(w.pr.used_pp, 42.5)
  assert.equal(w.pr.step_pp, 0.1)
  assert.equal(w.fu.used_pp, 30)
  assert.equal(w.fr.used_pp, 25)
  assert.ok(Math.abs(w.cu.used_pp - (18.98 / 1889) * 100) < 1e-5)
  assert.ok(Math.abs(w.cu.step_pp - 100 / 1889) < 1e-12)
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
  // 1200 input includes 200 cached; 300 output excludes 100 reasoning.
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
  assert.match(r2.error, /no token counts/)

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
    { FAKE_FORMAT: 'jsonl', FAKE_MODEL: 'reported-model-1' },
  )
  const r = await ad.runUnit({ prompt: 'x', profile: 'read', cell: CELL, cwd, timeoutMs: 30_000 })
  assert.equal(r.ok, true, r.error)
  const u = r.usage_by_model['reported-model-1']
  assert.equal(u.input, 1000)
  assert.equal(u.output, 150)
  assert.equal(r.turns, 2)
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
  const a = analyzeResult(result, pricing)
  assert.equal(a.windows.monthly.unit, 'count')
  assert.ok(a.windows.monthly.delta_pp > 0)
})
