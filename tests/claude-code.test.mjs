import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import {
  createAdapter,
  windowsFromRateLimitInfo,
  windowsFromUsageResponse,
  windowsFromUsageReport,
  overageEnabledFromUsage,
  usageFromEvents,
  sessionAliases,
  CONFIG_KEYS,
  READ_TASK_SETTINGS,
  TEST_COMMAND_RULES,
  ID,
  VENDOR,
} from '../bench/adapters/claude-code.mjs'
import { stepTracker } from '../bench/adapters/common.mjs'
import { normalizeConfig, DEFAULTS } from '../bench/config.mjs'
import { validateUsage, findPrice } from '../shared/cost.mjs'
import { usageFromTranscript } from '../bench/adapters/claude-transcripts.mjs'
import { findPrivateData } from '../shared/schema.mjs'

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fakes', 'fake-claude.mjs')
const PROBE_PROMPT = 'Reply with the single word OK.'
const RESET_S = 1798027200 // epoch seconds
const RESET_ISO = new Date(RESET_S * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
const OPAQUE = '9f8e7d6c5b4a' // a made-up scope id

const rateLimit = (over = {}) => ({
  status: 'allowed',
  resetsAt: RESET_S,
  rateLimitType: 'seven_day',
  overageStatus: 'rejected',
  overageDisabledReason: 'org_level_disabled',
  isUsingOverage: false,
  unifiedWindows: {
    five_hour: { utilization: 0.31, resetsAt: RESET_S - 86400, status: 'allowed' },
    seven_day: { utilization: 0.1, resetsAt: RESET_S, status: 'allowed' },
  },
  usageScopes: { others: { [OPAQUE]: { utilization: 0.19, resets_at: RESET_S, at_limit: false } } },
  ...over,
})

const usageReport = (weekly = 10.4) => ({
  session: { total_cost_usd: 0 },
  rate_limits: {
    limits: [
      { kind: 'session', group: 'session', percent: 31.4, resets_at: '2026-12-22T05:00:00Z', severity: 'normal', is_active: true },
      { kind: 'weekly_all', group: 'weekly', percent: weekly, resets_at: RESET_ISO, severity: 'normal', is_active: true },
      { kind: 'weekly_scoped', group: 'weekly', percent: 5, resets_at: RESET_ISO, scope: { model: { display_name: 'Opus' } }, severity: 'normal', is_active: true },
    ],
    extra_usage: null,
  },
})

const usageResponse = () => ({
  session: { total_cost_usd: 0, model_usage: {} },
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 31, utilization_precise: 31.2, resets_at: '2026-12-22T05:00:00Z' },
    seven_day: { utilization: 10, utilization_precise: 10.3, resets_at: RESET_ISO },
    seven_day_opus: null,
    model_scoped: [{ display_name: 'Opus', utilization: 5, utilization_precise: null, resets_at: RESET_ISO }],
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
  },
  behaviors: null,
})

let root
test.before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'claude-code-test-'))
})
test.after(async () => {
  await rm(root, { recursive: true, force: true })
})

let n = 0
async function setup(scenario, account = {}, extraEnv = {}) {
  const dir = path.join(root, `case-${++n}`)
  const state = path.join(root, `state-${n}.json`)
  const logFile = path.join(root, `log-${n}.jsonl`)
  await writeFile(state, JSON.stringify(scenario))
  await writeFile(logFile, '')
  await mkdir(dir, { recursive: true })
  const env = { PATH: process.env.PATH, Path: process.env.Path, SystemRoot: process.env.SystemRoot, FAKE_CLAUDE_STATE: state, FAKE_CLAUDE_LOG: logFile, ...extraEnv }
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
  const adapter = createAdapter({ command: ['node', FAKE], ...account }, { env, scratchDir: dir })
  const calls = async () =>
    (await readFile(logFile, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l))
  // Change what the fake answers from now on (for two meter readings in one run).
  const setScenario = next => writeFile(state, JSON.stringify(next))
  // A work folder of a unit. It is not the scratch folder of the adapter.
  const work = path.join(root, `work-${n}`)
  await mkdir(work, { recursive: true })
  return { adapter, calls, dir, work, setScenario }
}

// A usage report with the given percent per row kind.
const reportOf = rows => ({ rate_limits: { limits: Object.entries(rows).map(([kind, percent]) => ({ kind, group: kind === 'session' ? 'session' : 'weekly', percent, resets_at: RESET_ISO })) } })
const argAfter = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
const UNIT = { prompt: 'x', profile: 'read', timeoutMs: 30_000 }

// ---- Pure mapping functions ----

test('windowsFromRateLimitInfo: fractions become percent windows with neutral ids', () => {
  const ws = windowsFromRateLimitInfo(rateLimit())
  const byId = Object.fromEntries(ws.map(w => [w.id, w]))
  assert.deepEqual(byId.session, { id: 'session', kind: 'session', used_pp: 31, step_pp: 1, resets_at: new Date((RESET_S - 86400) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') })
  assert.deepEqual(byId.weekly, { id: 'weekly', kind: 'weekly', used_pp: 10, step_pp: 1, resets_at: RESET_ISO, primary: true })
  assert.equal(byId['scope:others:0'].used_pp, 19)
  assert.equal(byId['scope:others:0'].kind, 'other')
  assert.equal(byId['scope:others:0'].scope, 'others')
})

test('windowsFromRateLimitInfo: opaque scope ids are replaced by position numbers', () => {
  const info = rateLimit({ usageScopes: { others: { zz9999aaaa00: { utilization: 0.5 }, [OPAQUE]: { utilization: 0.2 } }, team: { b0b0b0b0b0b0: { utilization: 0.01 } } } })
  const ws = windowsFromRateLimitInfo(info)
  const text = JSON.stringify(ws)
  assert.ok(!text.includes(OPAQUE) && !text.includes('zz9999aaaa00') && !text.includes('b0b0b0b0b0b0'))
  const scoped = ws.filter(w => w.id.startsWith('scope:')).map(w => [w.id, w.used_pp])
  // Sorted by key, so the numbering is stable inside a run.
  assert.deepEqual(scoped, [['scope:others:0', 20], ['scope:others:1', 50], ['scope:team:0', 1]])
})

test('windowsFromRateLimitInfo: unknown window names are kept, missing utilization is skipped', () => {
  const ws = windowsFromRateLimitInfo({ unifiedWindows: { seven_day_opus: { utilization: 0.4 }, monthly_thing: { utilization: 0.02 }, five_hour: { status: 'allowed' } } })
  assert.deepEqual(ws.map(w => [w.id, w.kind, w.used_pp]), [['weekly:opus', 'weekly', 40], ['other:monthly-thing', 'other', 2]])
  assert.deepEqual(windowsFromRateLimitInfo(null), [])
  assert.deepEqual(windowsFromRateLimitInfo({ status: 'allowed' }), [])
})

test('windowsFromUsageResponse: one-decimal fields give a 0.1 step, whole fields a 1 step', () => {
  const ws = windowsFromUsageResponse(usageResponse())
  const byId = Object.fromEntries(ws.map(w => [w.id, w]))
  assert.deepEqual(byId.session, { id: 'session', kind: 'session', used_pp: 31.2, step_pp: 0.1, resets_at: '2026-12-22T05:00:00Z' })
  assert.deepEqual(byId.weekly, { id: 'weekly', kind: 'weekly', used_pp: 10.3, step_pp: 0.1, resets_at: RESET_ISO, primary: true })
  assert.deepEqual(byId['weekly:model:opus'], { id: 'weekly:model:opus', kind: 'weekly', used_pp: 5, step_pp: 1, resets_at: RESET_ISO, scope: 'opus' })
  assert.ok(!ws.some(w => w.id.includes('extra')), 'extra usage is not a plan window')
  assert.equal(ws.length, 3, 'null windows are skipped')
  assert.deepEqual(windowsFromUsageResponse({ rate_limits_available: false, rate_limits: null }), [])
  assert.deepEqual(windowsFromUsageResponse(null), [])
})

test('windowsFromUsageReport: rows map by kind, never by label', () => {
  const ws = windowsFromUsageReport(usageReport())
  assert.deepEqual(
    ws.map(w => [w.id, w.kind, w.used_pp, w.step_pp]),
    [
      ['session', 'session', 31.4, 0.1],
      ['weekly', 'weekly', 10.4, 0.1],
      // The report showed one decimal, so its whole-number row has the same step.
      ['weekly:model:opus', 'weekly', 5, 0.1],
    ],
  )
  assert.equal(ws[1].primary, true)
  // A surface-scoped row and a duplicate row.
  const more = windowsFromUsageReport({ rate_limits: { limits: [{ kind: 'weekly_scoped', group: 'weekly', percent: 2.5, scope: { surface: { display_name: 'Claude Design' } } }, { kind: 'session', group: 'session', percent: 1 }, { kind: 'session', group: 'session', percent: 9 }, { kind: 'x', percent: 'n/a' }] } })
  assert.deepEqual(more.map(w => [w.id, w.used_pp]), [['weekly:surface:claude-design', 2.5], ['session', 1]])
  assert.deepEqual(windowsFromUsageReport({ rate_limits: null }), [])
})

test('usageFromEvents: token classes, thinking inside output, two cache-write classes', () => {
  const events = [
    { type: 'system', subtype: 'init', apiKeySource: 'none' },
    { type: 'assistant', message: { id: 'm1', model: 'claude-x', usage: { input_tokens: 10, cache_read_input_tokens: 5000, cache_creation_input_tokens: 2000 } } },
    { type: 'assistant', message: { id: 'm1', model: 'claude-x', usage: { input_tokens: 10, cache_read_input_tokens: 5000, cache_creation_input_tokens: 2000 } } },
    { type: 'assistant', message: { id: 'm2', model: 'claude-x', usage: { input_tokens: 20, cache_read_input_tokens: 12000, cache_creation_input_tokens: 500 } } },
    {
      type: 'result',
      modelUsage: {
        'claude-x': { inputTokens: 30, outputTokens: 1000, cacheReadInputTokens: 17000, cacheCreationInputTokens: 2500, cacheCreationEphemeral5mInputTokens: 100, cacheCreationEphemeral1hInputTokens: 2400, thinkingTokens: 600 },
        'claude-y': { inputTokens: 5, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 300, thinkingTokens: 80 },
        'claude-z': { inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 1000, cacheCreationEphemeral5mInputTokens: 100, cacheCreationEphemeral1hInputTokens: 800 },
      },
    },
  ]
  const { byModel, result } = usageFromEvents(events)
  assert.equal(result.type, 'result')
  assert.deepEqual(byModel['claude-x'], { input: 30, cache_read: 17000, cache_write_5m: 100, cache_write_1h: 2400, output: 1000, reasoning: 600, requests: 2, max_prompt_tokens: 12520 })
  // No split reported: all writes go to the short class.
  assert.deepEqual(byModel['claude-y'], { input: 5, cache_read: 0, cache_write_5m: 300, cache_write_1h: 0, output: 50, reasoning: 50, requests: null, max_prompt_tokens: null })
  // Parts that do not add up to the total: the rest goes to the short class.
  assert.equal(byModel['claude-z'].cache_write_5m, 200)
  assert.equal(byModel['claude-z'].cache_write_1h, 800)
  for (const u of Object.values(byModel)) assert.deepEqual(validateUsage(u), [])
})

test('usageFromEvents: no result event gives no usage', () => {
  const { byModel, result } = usageFromEvents([{ type: 'assistant', message: { id: 'm', model: 'x', usage: { input_tokens: 1 } } }])
  assert.deepEqual(byModel, {})
  assert.equal(result, undefined)
})

// ---- The adapter, driving the fake program ----

test('probe: a subscription login is reported as subscription billing', async () => {
  const { adapter, calls } = await setup({ auth: { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' } })
  assert.equal(adapter.id, ID)
  assert.equal(adapter.vendor, VENDOR)
  assert.equal(adapter.surface, 'cli')
  const p = await adapter.probe()
  assert.equal(p.ok, true)
  assert.equal(p.version, '2.1.351')
  assert.equal(p.billing, 'subscription')
  assert.equal(p.info.subscription_type, 'max')
  assert.deepEqual(p.problems, [])
  const c = await calls()
  assert.deepEqual(c.map(x => x.args.slice(0, 2)), [['--version'], ['auth', 'status']])
})

test('probe: an API key login is api_key billing and not ok', async () => {
  const { adapter } = await setup({ auth: { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' } })
  const p = await adapter.probe()
  assert.equal(p.ok, false)
  assert.equal(p.billing, 'api_key')
  assert.match(p.problems[0], /not a claude.ai subscription login/)
})

test('probe: other logins, third-party providers, logged out and old versions fail closed', async () => {
  let p = await (await setup({ auth: { loggedIn: true, authMethod: 'third_party', apiProvider: 'bedrock' } })).adapter.probe()
  assert.equal(p.billing, 'unknown')
  assert.equal(p.ok, false)
  assert.ok(p.problems.some(x => /API provider is "bedrock"/.test(x)))
  p = await (await setup({ auth: { loggedIn: false, authMethod: 'none' } })).adapter.probe()
  assert.equal(p.ok, false)
  assert.equal(p.billing, 'unknown')
  assert.match(p.problems[0], /not logged in/)
  p = await (await setup({ auth: 'not-json' })).adapter.probe()
  assert.equal(p.ok, false)
  assert.equal(p.billing, 'unknown')
  p = await (await setup({ versionFails: true })).adapter.probe()
  assert.equal(p.ok, false)
  assert.equal(p.version, null)
  p = await (await setup({ auth: { loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' } })).adapter.probe()
  assert.equal(p.billing, 'subscription')
  assert.match(p.info.note, /token login/)
})

test('probe: a missing harness is reported, not thrown', async () => {
  const adapter = createAdapter({ command: [path.join(root, 'no-such-program')] }, { env: { PATH: process.env.PATH } })
  const p = await adapter.probe()
  assert.equal(p.ok, false)
  assert.match(p.problems[0], /cannot run the claude command/)
  assert.deepEqual(findPrivateData(p.problems), [], 'no home path or other private text in the message')
})

test('environment: API keys and overrides are removed, keep_env and unrelated variables stay', async () => {
  const extra = { ANTHROPIC_API_KEY: 'k1', ANTHROPIC_BASE_URL: 'https://example.invalid', CLAUDE_CODE_OAUTH_TOKEN: 't1', ANTHROPIC_DEFAULT_OPUS_MODEL: 'x', MAX_THINKING_TOKENS: '5', CLAUDE_CODE_USE_BEDROCK: '1', KEEP_ME: 'yes' }
  const { adapter, calls } = await setup({}, { keep_env: ['claude_code_oauth_token'], config_dir: '/cfg/dir' }, extra)
  await adapter.probe()
  const env = (await calls())[0].env
  assert.deepEqual(env, { CLAUDE_CODE_OAUTH_TOKEN: 't1', KEEP_ME: 'yes', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CONFIG_DIR: '/cfg/dir' })
  assert.equal(adapter.envScrubbed, true)
})

test('environment: scrub_env false passes everything through and says so', async () => {
  const { adapter, calls } = await setup({}, { scrub_env: false }, { ANTHROPIC_API_KEY: 'k1' })
  const p = await adapter.probe()
  assert.equal((await calls())[0].env.ANTHROPIC_API_KEY, 'k1')
  assert.equal(adapter.envScrubbed, false)
  assert.ok(p.problems.some(x => x.startsWith('scrub_env is false')))
  assert.equal(p.ok, true, 'the run continues, flagged by the runner')
})

test('runUnit: usage, turns, effort, cache class and billing from the stream', async () => {
  const { adapter, calls, dir } = await setup({ rateLimit: rateLimit() })
  await adapter.probe()
  const prompt = 'Explain how reorderQuantity works. Do not change any files.'
  const r = await adapter.runUnit({ prompt, profile: 'read', cell: { model: 'claude-sonnet-5-5', effort: 'high' }, cwd: dir, timeoutMs: 30_000 })
  assert.equal(r.ok, true)
  assert.equal(r.error, null)
  assert.equal(r.turns, 3)
  assert.equal(r.billing, 'subscription')
  assert.equal(r.overage, false)
  assert.equal(r.limited, false)
  assert.equal(r.effort_effective, 'high')
  assert.equal(r.cache_ttl, 'mixed')
  assert.equal(r.reported_cost_usd, 0.00057)
  assert.ok(!('rateLimit' in r) && !('denials' in r), 'internal fields are not returned')
  const u = r.usage_by_model['claude-sonnet-5-5']
  assert.deepEqual(u, { input: 30, cache_read: 17000, cache_write_5m: 100, cache_write_1h: 2400, output: 1000, reasoning: 600, requests: 2, max_prompt_tokens: 12520 })
  const call = (await calls()).at(-1)
  assert.equal(call.stdin, prompt, 'the prompt goes on stdin')
  assert.ok(!call.args.some(a => a.includes('reorderQuantity')), 'the prompt is never an argument')
  for (const f of ['--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(call.args.includes(f), f)
  assert.ok(!call.args.includes('acceptEdits'))
  assert.equal(path.resolve(call.cwd), path.resolve(dir))
})

// Rights of a task unit. The tool set is the default one of the harness for every task.
// Only the permission mechanism limits what a tool call may do.

test('runUnit: a read task keeps the default tool set, and ask rules stop every command and edit', async () => {
  const { adapter, calls, work } = await setup({ rateLimit: rateLimit() })
  const r = await adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5', effort: 'high' }, cwd: work })
  assert.equal(r.ok, true, r.error)
  const a = (await calls()).at(-1).args
  assert.ok(!a.includes('--tools'), 'no reduced tool list')
  assert.ok(!a.includes('--allowedTools') && !a.includes('--disallowedTools'), 'a deny rule for a whole tool would remove the tool again')
  assert.equal(argAfter(a, '--permission-prompts'), 'none', 'a call that would prompt is denied')
  assert.equal(argAfter(a, '--permission-mode'), 'default', 'edits and commands prompt in this mode')
  const file = argAfter(a, '--settings')
  assert.ok(path.isAbsolute(file))
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { permissions: { ask: ['Bash', 'PowerShell', 'Edit'] } })
  assert.deepEqual(READ_TASK_SETTINGS, { permissions: { ask: ['Bash', 'PowerShell', 'Edit'] } })
  assert.ok(path.relative(work, file).startsWith('..'), 'the settings file is not a project file of the task')
  assert.ok(!file.trim().startsWith('{'), 'a file path, not inline JSON (quoting on Windows)')
})

test('runUnit: the edit profile keeps the default tool set, allows edits and only the test command', async () => {
  const { adapter, calls, work } = await setup({ rateLimit: rateLimit() })
  const r = await adapter.runUnit({ prompt: 'fix it', profile: 'edit', cell: { model: 'claude-sonnet-5-5', effort: null }, cwd: work, timeoutMs: 30_000 })
  assert.equal(r.ok, true, r.error)
  const a = (await calls()).at(-1).args
  assert.ok(!a.includes('--tools'), 'no reduced tool list')
  assert.ok(!a.includes('--disallowedTools') && !a.includes('--settings'))
  assert.equal(argAfter(a, '--permission-prompts'), 'none')
  assert.equal(argAfter(a, '--permission-mode'), 'acceptEdits')
  const allowed = a.slice(a.indexOf('--allowedTools') + 1)
  assert.deepEqual(allowed, ['Bash(node --test)', 'Bash(node --test *)', 'PowerShell(node --test)', 'PowerShell(node --test *)'])
  assert.deepEqual(allowed, TEST_COMMAND_RULES)
  assert.ok(!a.includes('--effort'), 'no effort flag when the cell has none')
})

test('runUnit: read and edit tasks send the same flags apart from the rights', async () => {
  const { adapter, calls, work } = await setup({ rateLimit: rateLimit() })
  const cell = { model: 'claude-sonnet-5-5', effort: 'high' }
  await adapter.runUnit({ ...UNIT, cell, cwd: work })
  await adapter.runUnit({ ...UNIT, profile: 'edit', cell, cwd: work })
  const [read, edit] = (await calls()).map(c => c.args)
  const shared = ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-5-5', '--effort', 'high', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--permission-prompts', 'none']
  assert.deepEqual(read.slice(0, shared.length), shared)
  assert.deepEqual(edit.slice(0, shared.length), shared)
  assert.deepEqual(read.slice(shared.length, -1), ['--permission-mode', 'default', '--settings'])
  assert.deepEqual(edit.slice(shared.length), ['--permission-mode', 'acceptEdits', '--allowedTools', ...TEST_COMMAND_RULES])
})

test('runUnit: a profile that is not "edit" gets the read rights', async () => {
  const { adapter, calls, work } = await setup({ rateLimit: rateLimit() })
  await adapter.runUnit({ ...UNIT, profile: 'something-new', cell: { model: 'claude-sonnet-5-5' }, cwd: work })
  const a = (await calls()).at(-1).args
  assert.equal(argAfter(a, '--permission-mode'), 'default')
  assert.ok(a.includes('--settings') && !a.includes('--allowedTools'))
})

test('runUnit: the settings file of a read task is written again before each read task', async () => {
  const { adapter, calls, work } = await setup({ rateLimit: rateLimit() })
  await adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: work })
  const file = argAfter((await calls()).at(-1).args, '--settings')
  // An edit task runs code. If that code changed the file, the next read task must not use it.
  await writeFile(file, '{"permissions":{"allow":["Bash"]}}')
  await adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: work })
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), READ_TASK_SETTINGS)
})

test('runUnit: a read task does not start when its settings file cannot be written', async () => {
  const blocker = path.join(root, 'not-a-folder')
  await writeFile(blocker, 'x')
  const state = path.join(root, 'state-blocked.json')
  const logFile = path.join(root, 'log-blocked.jsonl')
  await writeFile(state, JSON.stringify({ rateLimit: rateLimit() }))
  await writeFile(logFile, '')
  const env = { PATH: process.env.PATH, FAKE_CLAUDE_STATE: state, FAKE_CLAUDE_LOG: logFile }
  // The scratch folder is below a regular file, so no file can be made in it.
  const adapter = createAdapter({ command: ['node', FAKE] }, { env, scratchDir: path.join(blocker, 'scratch') })
  const r = await adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: root })
  assert.equal(r.ok, false)
  assert.match(r.error, /could not write the settings file for a read task/)
  assert.deepEqual(findPrivateData(r.error), [])
  assert.ok(!r.error.includes(root), 'no local path in the error')
  assert.deepEqual(r.usage_by_model, {})
  assert.equal(await readFile(logFile, 'utf8'), '', 'no request went out with wider rights')
})

test('readMeter: the meter probe and the usage reads keep the tools switched off', async () => {
  const { adapter, calls } = await setup({ rateLimit: rateLimit(), usageReport: null, usageResponse: usageResponse() })
  await adapter.readMeter()
  const c = await calls()
  assert.equal(c.length, 3)
  for (const call of c) {
    assert.ok(call.args.includes('--tools'), call.stdin)
    assert.equal(argAfter(call.args, '--tools'), '')
    assert.ok(!call.args.includes('--settings') && !call.args.includes('--allowedTools'))
  }
})

test('runUnit: billing is api_key when the stream shows an API key source', async () => {
  const { adapter, dir } = await setup({ rateLimit: rateLimit(), apiKeySource: 'ANTHROPIC_API_KEY' })
  await adapter.probe()
  const r = await adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'claude-sonnet-5-5' }, cwd: dir, timeoutMs: 30_000 })
  assert.equal(r.billing, 'api_key')
})

test('runUnit: billing is unknown with no rate limit event and no subscription login seen', async () => {
  const { adapter, dir } = await setup({ rateLimit: null })
  const r = await adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'claude-sonnet-5-5' }, cwd: dir, timeoutMs: 30_000 })
  assert.equal(r.billing, 'unknown')
  assert.equal(r.overage, null, 'no event: overage is not known')
})

test('runUnit: overage and a reached limit are detected', async () => {
  let s = await setup({ rateLimit: rateLimit({ isUsingOverage: true }) })
  let r = await s.adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'claude-sonnet-5-5' }, cwd: s.dir, timeoutMs: 30_000 })
  assert.equal(r.overage, true)
  s = await setup({ rateLimit: rateLimit({ rateLimitType: 'overage' }) })
  r = await s.adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'claude-sonnet-5-5' }, cwd: s.dir, timeoutMs: 30_000 })
  assert.equal(r.overage, true)
  s = await setup({ rateLimit: rateLimit({ status: 'rejected' }) })
  r = await s.adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'claude-sonnet-5-5' }, cwd: s.dir, timeoutMs: 30_000 })
  assert.equal(r.limited, true)
})

test('runUnit: errors are reported without private data', async () => {
  let s = await setup({ rateLimit: rateLimit(), unit: { isError: true } })
  let r = await s.adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'claude-sonnet-5-5' }, cwd: s.dir, timeoutMs: 30_000 })
  assert.equal(r.ok, false)
  assert.match(r.error, /harness reported an error: error_during_execution/)
  s = await setup({ rateLimit: rateLimit(), unit: { exitCode: 1, stderr: 'failed for someone@example.com in /home/someone/x and C:\\Users\\someone\\y\n' } })
  r = await s.adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'claude-sonnet-5-5' }, cwd: s.dir, timeoutMs: 30_000 })
  assert.equal(r.ok, false)
  assert.match(r.error, /^exit 1/)
  assert.deepEqual(findPrivateData(r.error), [])
})

test('runUnit: a subagent on another model is counted under its own model', async () => {
  const { adapter, dir } = await setup({ rateLimit: rateLimit(), unit: { subagentModel: 'claude-haiku-5-5' } })
  const r = await adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'claude-sonnet-5-5' }, cwd: dir, timeoutMs: 30_000 })
  assert.equal(r.usage_by_model['claude-haiku-5-5'].output, 50)
  assert.equal(r.usage_by_model['claude-haiku-5-5'].requests, 1)
})

test('readMeter: the finer usage report replaces whole-percent values where it agrees', async () => {
  const { adapter, calls } = await setup({ rateLimit: rateLimit(), usageReport: usageReport(10.4) })
  await adapter.probe()
  const m = await adapter.readMeter()
  assert.equal(m.ok, true)
  assert.equal(m.source, 'usage_report+rate_limit_event')
  assert.equal(m.free, false)
  assert.equal(m.note, null)
  const byId = Object.fromEntries(m.windows.map(w => [w.id, w]))
  assert.equal(byId.weekly.used_pp, 10.4)
  assert.equal(byId.weekly.step_pp, 0.1)
  assert.equal(byId.weekly.resets_at, RESET_ISO)
  assert.equal(byId.session.used_pp, 31.4)
  assert.equal(byId['scope:others:0'].used_pp, 19)
  assert.equal(byId['weekly:model:opus'].used_pp, 5)
  assert.ok(!JSON.stringify(m.windows).includes(OPAQUE))
  // The probe request is own usage, reported as a meter_probe unit.
  assert.equal(m.probeUnit.role, 'meter_probe')
  assert.equal(m.probeUnit.task, 'meter_probe')
  assert.deepEqual(m.probeUnit.cell, { model: 'haiku', effort: null })
  assert.equal(m.probeUnit.billing, 'subscription')
  assert.deepEqual(Object.keys(m.probeUnit.usage_by_model), ['haiku'])
  assert.equal(m.probeUnit.usage_by_model.haiku.cache_write_1h, 2830)
  assert.equal(m.probeUnit.cache_ttl, '1h')
  const c = await calls()
  const usageCall = c.find(x => x.stdin === '/usage')
  assert.ok(usageCall, 'the /usage prompt went on stdin')
  assert.ok(c.some(x => x.stdin === PROBE_PROMPT))
  assert.ok(!c.some(x => x.args.includes('--input-format')), 'the get_usage request was not needed')
})

test('readMeter: the usage report is also read from the message object', async () => {
  const { adapter } = await setup({ rateLimit: rateLimit(), usageReport: usageReport(10.4), usageReportOnMessage: true })
  const m = await adapter.readMeter()
  assert.equal(m.source, 'usage_report+rate_limit_event')
})

test('readMeter: a stale finer report is not used', async () => {
  const { adapter } = await setup({ rateLimit: rateLimit(), usageReport: usageReport(40.3) })
  const m = await adapter.readMeter()
  assert.equal(m.ok, true)
  assert.equal(m.source, 'rate_limit_event')
  assert.match(m.note, /disagreed with the live reading/)
  const byId = Object.fromEntries(m.windows.map(w => [w.id, w]))
  assert.equal(byId.weekly.used_pp, 10)
  assert.equal(byId.weekly.step_pp, 1)
  assert.equal(byId.session.used_pp, 31)
  assert.equal(byId['weekly:model:opus'], undefined, 'nothing from the stale report is kept')
})

test('readMeter: without usage_report the get_usage control request is used, and a failed source is not retried', async () => {
  const { adapter, calls } = await setup({ rateLimit: rateLimit(), usageReport: null, usageResponse: usageResponse() })
  const m = await adapter.readMeter()
  assert.equal(m.ok, true)
  assert.equal(m.source, 'usage_request+rate_limit_event')
  const byId = Object.fromEntries(m.windows.map(w => [w.id, w]))
  assert.equal(byId.weekly.used_pp, 10.3)
  assert.equal(byId.session.used_pp, 31.2)
  const ctl = (await calls()).find(x => x.args.includes('--input-format'))
  const req = JSON.parse(ctl.stdin)
  assert.equal(req.type, 'control_request')
  assert.deepEqual(req.request, { subtype: 'get_usage', skip_behaviors: true })
  await adapter.readMeter()
  const usageCalls = (await calls()).filter(x => x.stdin === '/usage')
  assert.equal(usageCalls.length, 1, 'usage_report is not tried again in the same run')
})

test('readMeter: whole-percent only when no finer source answers', async () => {
  const { adapter } = await setup({ rateLimit: rateLimit(), usageReport: null, usageResponse: { rate_limits_available: false, rate_limits: null, subscription_type: null } })
  const m = await adapter.readMeter()
  assert.equal(m.ok, true)
  assert.equal(m.source, 'rate_limit_event')
  assert.ok(m.windows.every(w => w.step_pp === 1))
})

test('readMeter: a finer report alone is used when the probe has no rate limit event', async () => {
  const { adapter } = await setup({ rateLimit: null, usageReport: usageReport(10.4) })
  const m = await adapter.readMeter()
  assert.equal(m.ok, true)
  assert.equal(m.source, 'usage_report')
  assert.match(m.note, /no rate limit event/)
})

test('readMeter: no meter at all is not ok and still reports the probe usage', async () => {
  const { adapter } = await setup({ rateLimit: null, usageReport: null, usageResponse: { rate_limits_available: false, rate_limits: null } }, { meter: { fine_sources: ['usage_report', 'usage_request'] } })
  const m = await adapter.readMeter()
  assert.equal(m.ok, false)
  assert.deepEqual(m.windows, [])
  assert.match(m.error, /no plan meter/)
  assert.equal(m.probeUnit.role, 'meter_probe')
})

test('readMeter: fine_sources and probe_model come from the account', async () => {
  const { adapter, calls } = await setup({ rateLimit: rateLimit(), usageReport: usageReport(10.4) }, { meter: { fine_sources: [], probe_model: 'claude-haiku-5-5' } })
  const m = await adapter.readMeter()
  assert.equal(m.source, 'rate_limit_event')
  const c = await calls()
  assert.equal(c.length, 1)
  assert.equal(c[0].args[c[0].args.indexOf('--model') + 1], 'claude-haiku-5-5')
})

// Fail-closed billing and the full set of overage fields.

test('runUnit: an init event without apiKeySource does not show subscription billing', async () => {
  const { adapter, dir } = await setup({ rateLimit: rateLimit(), omitApiKeySource: true })
  const r = await adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'claude-sonnet-5-5' }, cwd: dir, timeoutMs: 30_000 })
  assert.equal(r.billing, 'unknown')
})

test('runUnit: overageInUse is detected as overage', async () => {
  const { adapter, dir } = await setup({ rateLimit: rateLimit({ overageInUse: true }) })
  const r = await adapter.runUnit({ prompt: 'x', profile: 'read', cell: { model: 'claude-sonnet-5-5' }, cwd: dir, timeoutMs: 30_000 })
  assert.equal(r.overage, true)
})

test('readMeter: overage that is switched on is reported before any of it is in use', async () => {
  let s = await setup({ rateLimit: rateLimit({ overageStatus: 'allowed', overageDisabledReason: undefined }), usageReport: usageReport(10.4) })
  let m = await s.adapter.readMeter()
  assert.equal(m.ok, true, m.error)
  assert.equal(m.overage, false)
  assert.equal(m.overage_enabled, true)
  s = await setup({ rateLimit: rateLimit({ overageStatus: undefined, overageEnabled: true }), usageReport: usageReport(10.4) })
  m = await s.adapter.readMeter()
  assert.equal(m.overage_enabled, true)
  // "rejected" is the live reading on an account with overage turned off.
  s = await setup({ rateLimit: rateLimit(), usageReport: usageReport(10.4) })
  m = await s.adapter.readMeter()
  assert.equal(m.overage_enabled, false)
  // No statement at all stays unknown.
  s = await setup({ rateLimit: rateLimit({ overageStatus: undefined, overageDisabledReason: undefined }), usageReport: usageReport(10.4) })
  m = await s.adapter.readMeter()
  assert.equal(m.overage_enabled, null)
})

test('overageEnabledFromUsage: extra_usage.is_enabled of a finer report, a boolean only', () => {
  assert.equal(overageEnabledFromUsage(usageResponse()), false)
  const on = usageResponse()
  on.rate_limits.extra_usage.is_enabled = true
  assert.equal(overageEnabledFromUsage(on), true)
  on.rate_limits.extra_usage.is_enabled = 'true'
  assert.equal(overageEnabledFromUsage(on), null, 'not a boolean')
  assert.equal(overageEnabledFromUsage(usageReport()), null, 'extra_usage is null')
  assert.equal(overageEnabledFromUsage({ rate_limits: { limits: [], extra_usage: { is_enabled: true } } }), true)
  assert.equal(overageEnabledFromUsage(null), null)
})

test('readMeter: with no overage statement in the event, extra_usage of the finer report decides', async () => {
  const silent = rateLimit({ overageStatus: undefined, overageDisabledReason: undefined })
  const enabled = () => {
    const r = usageResponse()
    r.rate_limits.extra_usage.is_enabled = true
    return r
  }
  // The get_usage response says overage is on.
  let s = await setup({ rateLimit: silent, usageReport: null, usageResponse: enabled() })
  let m = await s.adapter.readMeter()
  assert.equal(m.ok, true, m.error)
  assert.equal(m.source, 'usage_request+rate_limit_event')
  assert.equal(m.overage_enabled, true)
  // The usage report says so.
  s = await setup({ rateLimit: silent, usageReport: { ...usageReport(10.4), rate_limits: { ...usageReport(10.4).rate_limits, extra_usage: { is_enabled: true } } } })
  m = await s.adapter.readMeter()
  assert.equal(m.source, 'usage_report+rate_limit_event')
  assert.equal(m.overage_enabled, true)
  // The report says off.
  s = await setup({ rateLimit: silent, usageReport: null, usageResponse: usageResponse() })
  m = await s.adapter.readMeter()
  assert.equal(m.overage_enabled, false)
  // With no rate limit event at all the report still decides.
  s = await setup({ rateLimit: null, usageReport: null, usageResponse: enabled() })
  m = await s.adapter.readMeter()
  assert.equal(m.overage_enabled, true)
  // A boolean in the event is kept.
  s = await setup({ rateLimit: rateLimit(), usageReport: null, usageResponse: enabled() })
  m = await s.adapter.readMeter()
  assert.equal(m.overage_enabled, false, 'the event said "rejected"')
})

test('readMeter: when the first finer report does not say whether overage is on, the second one is asked', async () => {
  const silent = rateLimit({ overageStatus: undefined, overageDisabledReason: undefined })
  const enabled = usageResponse()
  enabled.rate_limits.extra_usage.is_enabled = true
  // usage_report answers with its windows and extra_usage null. get_usage says overage is on.
  let s = await setup({ rateLimit: silent, usageReport: usageReport(10.4), usageResponse: enabled })
  let m = await s.adapter.readMeter()
  assert.equal(m.ok, true, m.error)
  assert.equal(m.source, 'usage_report+rate_limit_event', 'the windows still come from the first report')
  assert.equal(m.overage_enabled, true)
  assert.ok((await s.calls()).some(x => x.args.includes('--input-format')), 'get_usage was asked')
  // A boolean in the event makes the second request unnecessary.
  s = await setup({ rateLimit: rateLimit(), usageReport: usageReport(10.4), usageResponse: enabled })
  m = await s.adapter.readMeter()
  assert.equal(m.overage_enabled, false)
  assert.ok(!(await s.calls()).some(x => x.args.includes('--input-format')), 'get_usage was not asked')
})

test('a window name or display name that looks like private data never reaches a window id', () => {
  const mail = 'someone@example.com'
  const resp = usageResponse()
  resp.rate_limits.model_scoped = [{ display_name: mail, utilization: 5, utilization_precise: 5.5, resets_at: RESET_ISO }, { display_name: 'Opus', utilization: 2, utilization_precise: 2.5, resets_at: RESET_ISO }]
  resp.rate_limits[`seven_day_${mail}`] = { utilization: 3, utilization_precise: 3.5, resets_at: RESET_ISO }
  const fromResp = windowsFromUsageResponse(resp)
  const report = usageReport(10.4)
  report.rate_limits.limits.push({ kind: 'weekly_scoped', group: 'weekly', percent: 7, resets_at: RESET_ISO, scope: { surface: { display_name: mail } } })
  const fromReport = windowsFromUsageReport(report)
  const fromEvent = windowsFromRateLimitInfo({ unifiedWindows: { five_hour: { utilization: 0.3 }, [`seven_day_${mail}`]: { utilization: 0.1 } } })
  for (const w of [...fromResp, ...fromReport, ...fromEvent]) {
    const text = JSON.stringify(w)
    assert.ok(!/someone|example/.test(text), text)
  }
  assert.ok(fromResp.some(w => w.id === 'weekly:model:opus'), 'a plain name is kept')
  assert.ok(fromResp.some(w => w.id === 'weekly:model:n0'), 'the private name is replaced by its position')
  assert.ok(fromReport.some(w => w.id === 'weekly:model:opus'))
  assert.ok(fromReport.some(w => /^weekly:surface:n\d+$/.test(w.id)))
  assert.ok(fromEvent.some(w => /^weekly:n\d+$/.test(w.id)))
})

// ---- Model check: a unit must run on the model its cell asks for ----

test('sessionAliases: only a short family name that the session model holds gives another name', () => {
  assert.deepEqual(sessionAliases('opus', 'claude-opus-5-5'), ['claude-opus-5-5'])
  assert.deepEqual(sessionAliases('Opus', 'claude-opus-5-5[1m]'), ['claude-opus-5-5[1m]'])
  assert.deepEqual(sessionAliases('opus[1m]', 'claude-opus-5-5[1m]'), ['claude-opus-5-5[1m]'])
  assert.deepEqual(sessionAliases('opus', 'opus'), [], 'a repeated short name says nothing about the model')
  // The session started on another model: not another name of the requested one.
  assert.deepEqual(sessionAliases('opus', 'claude-sonnet-5-5'), [])
  // A full id needs no other name. The shared check handles a date stamp or a suffix.
  assert.deepEqual(sessionAliases('claude-opus-5-5', 'claude-sonnet-5-5'), [])
  assert.deepEqual(sessionAliases('claude-opus-5-5', 'claude-opus-5-5-20261101'), [])
  // The first part of an id is the vendor prefix, never a family name.
  assert.deepEqual(sessionAliases('claude', 'claude-sonnet-5-5'), [])
  assert.deepEqual(sessionAliases('opus', null), [])
  assert.deepEqual(sessionAliases('opus', ''), [])
  assert.deepEqual(sessionAliases(null, 'claude-opus-5-5'), [])
})

test('runUnit: a unit whose work ran on another model fails', async () => {
  const { adapter, work } = await setup({ rateLimit: rateLimit(), unit: { usageModel: 'claude-haiku-5-5' } })
  const r = await adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: work })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'the unit ran on claude-haiku-5-5, not on claude-sonnet-5-5')
  // The usage is real, so it is still reported, under the model that did the work.
  assert.equal(r.usage_by_model['claude-haiku-5-5'].output, 1000)
})

test('runUnit: a session that the harness started on another model fails, also for a short name', async () => {
  let s = await setup({ rateLimit: rateLimit(), unit: { sessionModel: 'claude-sonnet-5-5' } })
  let r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'claude-opus-5-5' }, cwd: s.work })
  assert.equal(r.ok, false)
  assert.match(r.error, /ran on claude-sonnet-5-5, not on claude-opus-5-5/)
  s = await setup({ rateLimit: rateLimit(), unit: { sessionModel: 'claude-sonnet-5-5' } })
  r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'opus' }, cwd: s.work })
  assert.equal(r.ok, false)
  assert.match(r.error, /ran on claude-sonnet-5-5, not on opus/)
})

test('runUnit: a short family name, a date stamp and a bracket suffix are the requested model', async () => {
  let s = await setup({ rateLimit: rateLimit(), resolve: { opus: 'claude-opus-5-5' } })
  let r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'opus' }, cwd: s.work })
  assert.equal(r.ok, true, r.error)
  assert.deepEqual(Object.keys(r.usage_by_model), ['claude-opus-5-5'])
  s = await setup({ rateLimit: rateLimit(), resolve: { opus: 'claude-opus-5-5' }, unit: { usageSuffix: '[1m]' } })
  r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'opus' }, cwd: s.work })
  assert.equal(r.ok, true, r.error)
  s = await setup({ rateLimit: rateLimit(), resolve: { 'claude-sonnet-5-5': 'claude-sonnet-5-5-20261101' } })
  r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: s.work })
  assert.equal(r.ok, true, r.error)
  s = await setup({ rateLimit: rateLimit(), unit: { usageSuffix: '[1m]' } })
  r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: s.work })
  assert.equal(r.ok, true, r.error)
})

test('runUnit: when the init event only repeats a short name, the model that did the work is tested for it', async () => {
  // Which of the two the live harness shows for a short name is not verified. Both must work.
  let s = await setup({ rateLimit: rateLimit(), unit: { sessionModel: 'opus', usageModel: 'claude-opus-5-5' } })
  let r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'opus' }, cwd: s.work })
  assert.equal(r.ok, true, r.error)
  s = await setup({ rateLimit: rateLimit(), unit: { sessionModel: 'opus[1m]', usageModel: 'claude-opus-5-5', usageSuffix: '[1m]' } })
  r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'opus[1m]' }, cwd: s.work })
  assert.equal(r.ok, true, r.error)
  s = await setup({ rateLimit: rateLimit(), unit: { sessionModel: 'opus', usageModel: 'claude-sonnet-5-5' } })
  r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'opus' }, cwd: s.work })
  assert.equal(r.ok, false)
  assert.match(r.error, /ran on claude-sonnet-5-5, not on opus/)
  // A full id is never widened: the same repeated id with other work still fails.
  s = await setup({ rateLimit: rateLimit(), unit: { sessionModel: 'claude-opus-5-5', usageModel: 'claude-opus-5-5-mini' } })
  r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'claude-opus-5-5' }, cwd: s.work })
  assert.equal(r.ok, false)
})

test('runUnit: a helper model passes with a little output and fails with most of the output', async () => {
  let s = await setup({ rateLimit: rateLimit(), unit: { subagentModel: 'claude-haiku-5-5' } })
  let r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: s.work })
  assert.equal(r.ok, true, r.error)
  s = await setup({ rateLimit: rateLimit(), unit: { subagentModel: 'claude-haiku-5-5', subagentOutput: 5000 } })
  r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: s.work })
  assert.equal(r.ok, false)
  assert.match(r.error, /ran on claude-haiku-5-5/)
})

test('runUnit: a model id from the harness is cleaned before it goes into the error text', async () => {
  const { adapter, work } = await setup({ rateLimit: rateLimit(), unit: { usageModel: 'someone@example.com' } })
  const r = await adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: work })
  assert.equal(r.ok, false)
  assert.deepEqual(findPrivateData(r.error), [])
})

test('runUnit: a unit with no token usage at all fails', async () => {
  let s = await setup({ rateLimit: rateLimit(), unit: { noUsage: true } })
  let r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: s.work })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'the harness reported no token usage')
  s = await setup({ rateLimit: rateLimit(), unit: { zeroUsage: true } })
  r = await s.adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: s.work })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'the harness reported no token usage')
})

test('readMeter: the model check is for task units, the probe may use a short model name', async () => {
  const { adapter } = await setup({ rateLimit: rateLimit(), usageReport: usageReport(10.4) })
  const m = await adapter.readMeter()
  assert.equal(m.ok, true)
  assert.equal(m.probeUnit.ok, true)
})

// ---- Meter values and steps ----

test('windowsFromRateLimitInfo: a fractional value is kept, never rounded to whole percent', () => {
  const ws = windowsFromRateLimitInfo({ unifiedWindows: { five_hour: { utilization: 0.314 }, seven_day: { utilization: 0.1 } } })
  // 0.314 * 100 is 31.400000000000002 in floating point.
  assert.deepEqual(ws.map(w => [w.id, w.used_pp, w.step_pp]), [['session', 31.4, 0.1], ['weekly', 10, 0.1]])
  const fine = windowsFromRateLimitInfo({ unifiedWindows: { seven_day: { utilization: 0.123456789 } } })
  assert.deepEqual([fine[0].used_pp, fine[0].step_pp], [12.3457, 0.01], 'at most 4 decimals')
})

test('step: a source keeps its finest decimal for the whole run, also for a later whole value', () => {
  const stepFor = stepTracker()
  assert.deepEqual(windowsFromUsageReport(reportOf({ session: 31, weekly_all: 13.2 }), stepFor).map(w => [w.used_pp, w.step_pp]), [[31, 0.1], [13.2, 0.1]])
  // The next report shows whole numbers only. Its display did not change.
  assert.deepEqual(windowsFromUsageReport(reportOf({ session: 32, weekly_all: 14 }), stepFor).map(w => [w.used_pp, w.step_pp]), [[32, 0.1], [14, 0.1]])
  // Another source in the same run has its own step.
  assert.ok(windowsFromRateLimitInfo(rateLimit(), stepFor).every(w => w.step_pp === 1))
  assert.deepEqual(windowsFromUsageReport(reportOf({ weekly_all: 14.25 }), stepFor).map(w => w.step_pp), [0.01])
})

test('step: a source that showed whole numbers only declares a step of 1', () => {
  const ws = windowsFromUsageReport(reportOf({ session: 31, weekly_all: 10 }))
  assert.deepEqual(ws.map(w => w.step_pp), [1, 1])
})

test('windowsFromUsageResponse: the plain field and the precise field are two displays', () => {
  const stepFor = stepTracker()
  windowsFromUsageResponse(usageResponse(), stepFor)
  const next = usageResponse()
  next.rate_limits.five_hour = { utilization: 32, utilization_precise: 32, resets_at: RESET_ISO }
  next.rate_limits.seven_day = { utilization: 11, utilization_precise: 11, resets_at: RESET_ISO }
  const byId = Object.fromEntries(windowsFromUsageResponse(next, stepFor).map(w => [w.id, w]))
  assert.equal(byId.session.step_pp, 0.1, 'the precise field showed a decimal before')
  assert.equal(byId.weekly.step_pp, 0.1)
  assert.equal(byId['weekly:model:opus'].step_pp, 1, 'this window only has the plain field')
})

test('readMeter: the step of a window does not change when a later value is a whole number', async () => {
  const { adapter, setScenario } = await setup({ rateLimit: rateLimit(), usageReport: reportOf({ session: 31, weekly_all: 10.4 }) })
  let m = await adapter.readMeter()
  let byId = Object.fromEntries(m.windows.map(w => [w.id, w]))
  assert.deepEqual([byId.weekly.used_pp, byId.weekly.step_pp], [10.4, 0.1])
  assert.equal(byId['scope:others:0'].step_pp, 1, 'the event is another source')
  const later = rateLimit()
  later.unifiedWindows.seven_day.utilization = 0.11
  await setScenario({ rateLimit: later, usageReport: reportOf({ session: 31, weekly_all: 11 }) })
  m = await adapter.readMeter()
  byId = Object.fromEntries(m.windows.map(w => [w.id, w]))
  assert.equal(m.source, 'usage_report+rate_limit_event')
  assert.deepEqual([byId.weekly.used_pp, byId.weekly.step_pp], [11, 0.1])
  assert.deepEqual([byId.session.used_pp, byId.session.step_pp], [31, 0.1])
})

test('readMeter: meter.step_pp of the account replaces the step rule', async () => {
  const { adapter } = await setup({ rateLimit: rateLimit(), usageReport: usageReport(10.4) }, { meter: { step_pp: 0.5 } })
  const m = await adapter.readMeter()
  assert.equal(m.ok, true)
  assert.ok(m.windows.length >= 4)
  assert.ok(m.windows.every(w => w.step_pp === 0.5))
  assert.equal(m.windows.find(w => w.id === 'weekly').used_pp, 10.4, 'the value is not changed')
})

test('readMeter: a window that the finer report showed before is not mixed with the event display', async () => {
  const { adapter, setScenario } = await setup({ rateLimit: rateLimit(), usageReport: reportOf({ session: 31.4, weekly_all: 10.4 }) })
  let m = await adapter.readMeter()
  assert.equal(m.source, 'usage_report+rate_limit_event')
  assert.equal(m.windows.find(w => w.id === 'weekly').step_pp, 0.1)
  // The finer report now lacks the weekly row. The reading falls back as a whole.
  await setScenario({ rateLimit: rateLimit(), usageReport: reportOf({ session: 31.4 }) })
  m = await adapter.readMeter()
  assert.equal(m.ok, true)
  assert.equal(m.source, 'rate_limit_event')
  assert.match(m.note, /lacked a window it showed before/)
  const byId = Object.fromEntries(m.windows.map(w => [w.id, w]))
  assert.deepEqual([byId.weekly.used_pp, byId.weekly.step_pp], [10, 1])
  assert.deepEqual([byId.session.used_pp, byId.session.step_pp], [31, 1])
  // The row is back: the merged reading is used again, with the same display as before.
  await setScenario({ rateLimit: rateLimit(), usageReport: reportOf({ session: 31.4, weekly_all: 10.4 }) })
  m = await adapter.readMeter()
  assert.equal(m.source, 'usage_report+rate_limit_event')
  assert.equal(m.note, null)
  assert.deepEqual([m.windows.find(w => w.id === 'weekly').used_pp, m.windows.find(w => w.id === 'weekly').step_pp], [10.4, 0.1])
})

test('readMeter: a window that started on the event display keeps it when the finer report gains the row', async () => {
  const { adapter, setScenario } = await setup({ rateLimit: rateLimit(), usageReport: reportOf({ session: 31.4 }) })
  let m = await adapter.readMeter()
  assert.equal(m.source, 'usage_report+rate_limit_event')
  assert.deepEqual([m.windows.find(w => w.id === 'weekly').used_pp, m.windows.find(w => w.id === 'weekly').step_pp], [10, 1])
  await setScenario({ rateLimit: rateLimit(), usageReport: reportOf({ session: 31.4, weekly_all: 10.4 }) })
  m = await adapter.readMeter()
  assert.equal(m.source, 'usage_report+rate_limit_event')
  assert.deepEqual([m.windows.find(w => w.id === 'weekly').used_pp, m.windows.find(w => w.id === 'weekly').step_pp], [10, 1])
  assert.deepEqual([m.windows.find(w => w.id === 'session').used_pp, m.windows.find(w => w.id === 'session').step_pp], [31.4, 0.1])
})

// ---- Billing: "subscription" needs positive signals ----

test('probe: a subscription login that is routed to another provider is not subscription billing', async () => {
  const { adapter, work } = await setup({ rateLimit: null, auth: { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'bedrock' } })
  const p = await adapter.probe()
  assert.equal(p.ok, false)
  assert.equal(p.billing, 'unknown')
  assert.ok(p.problems.some(x => /API provider is "bedrock"/.test(x)))
  // The login check gives no signal to the units either.
  const r = await adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: work })
  assert.equal(r.billing, 'unknown')
})

test('probe: a login check that names no login method stays unknown and says why', async () => {
  const { adapter, work } = await setup({ rateLimit: null, auth: { loggedIn: true } })
  const p = await adapter.probe()
  assert.equal(p.billing, 'unknown')
  assert.match(p.info.note, /named no login method/)
  const r = await adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: work })
  assert.equal(r.billing, 'unknown')
})

test('runUnit: a subscription login seen by the login check is the second signal when no meter came back', async () => {
  const { adapter, work } = await setup({ rateLimit: null })
  await adapter.probe()
  const r = await adapter.runUnit({ ...UNIT, cell: { model: 'claude-sonnet-5-5' }, cwd: work })
  assert.equal(r.billing, 'subscription')
})

test('probe: permission rules in the settings file of the login are counted and flagged, never copied', async () => {
  // The harness keeps such rules active in its safe mode, so a run with them is marked.
  const cfg = path.join(root, 'cfg-with-rules')
  await mkdir(cfg, { recursive: true })
  await writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(npm run secret-task *)', 'Read(~/private/**)'], deny: ['WebFetch'], additionalDirectories: ['/home/someone/other'] }, env: { X: '1' } }))
  let s = await setup({}, { config_dir: cfg })
  let p = await s.adapter.probe()
  assert.equal(p.ok, true, 'the rules do not stop a run')
  assert.equal(p.info.user_permission_rules, 4)
  assert.deepEqual(s.adapter.flags, ['user_permission_rules_present'])
  assert.ok(!JSON.stringify(p).includes('secret-task') && !JSON.stringify(p).includes('someone'), 'no rule text leaves the adapter')
  await s.adapter.probe()
  assert.deepEqual(s.adapter.flags, ['user_permission_rules_present'], 'the flag is set once')
  // A login folder with no settings file, or with no rules, sets no flag.
  const empty = path.join(root, 'cfg-empty')
  await mkdir(empty, { recursive: true })
  s = await setup({}, { config_dir: empty })
  p = await s.adapter.probe()
  assert.equal(p.info.user_permission_rules, 0)
  assert.deepEqual(s.adapter.flags, [])
  await writeFile(path.join(empty, 'settings.json'), JSON.stringify({ env: { X: '1' }, permissions: { defaultMode: 'acceptEdits' } }))
  p = await s.adapter.probe()
  assert.equal(p.info.user_permission_rules, 0)
  assert.deepEqual(s.adapter.flags, [])
  // A settings file that is not JSON: the count is not known, and nothing is thrown.
  await writeFile(path.join(empty, 'settings.json'), '{ not json')
  p = await s.adapter.probe()
  assert.equal(p.info.user_permission_rules, null)
  assert.equal(p.ok, true)
})

test('CONFIG_KEYS: the adapter lists the account keys and meter keys it reads', async () => {
  assert.deepEqual(CONFIG_KEYS, { account: ['command', 'config_dir', 'scrub_env', 'keep_env'], meter: ['probe_model', 'fine_sources', 'step_pp'] })
  // The loader has its own copy of the list. The two must not drift apart.
  const registry = await import('../bench/adapters/index.mjs')
  if (registry.ADAPTER_CONFIG_KEYS) assert.deepEqual(registry.ADAPTER_CONFIG_KEYS[ID], CONFIG_KEYS)
  // Every key in the list is read by the adapter source, and the source reads no other key.
  const src = await readFile(fileURLToPath(new URL('../bench/adapters/claude-code.mjs', import.meta.url)), 'utf8')
  const read = re => [...new Set([...src.matchAll(re)].map(m => m[1]))].sort()
  assert.deepEqual(read(/\baccount\.meter\?\.([a-z_]+)/g), [...CONFIG_KEYS.meter].sort())
  assert.deepEqual(read(/\baccount\.(?!meter\b)([a-z_]+)/g), [...CONFIG_KEYS.account].sort())
})

// ---- config.example.json: the same starting state for every vendor ----

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readJson = async rel => JSON.parse(await readFile(path.join(REPO, rel), 'utf8'))
const withoutComments = v => {
  if (Array.isArray(v)) return v.map(withoutComments)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('_comment')).map(([k, x]) => [k, withoutComments(x)]))
  return v
}

test('config.example.json: no vendor is scheduled by default, and the dedicated adapters have one state', async () => {
  const example = await readJson('config.example.json')
  const dedicated = example.accounts.filter(a => a.adapter !== 'command')
  assert.deepEqual(dedicated.map(a => a.adapter).sort(), ['antigravity', 'claude-code', 'codex'])
  for (const a of dedicated) {
    assert.equal(a.enabled, true, a.id)
    assert.equal(a.unattended, false, a.id)
  }
  // The loader reads a missing "unattended" as true. So every account must say false.
  for (const a of example.accounts) assert.equal(a.unattended, false, a.id)
  // One comment gives the reason, for all vendors.
  assert.match(example._comment_unattended, /scheduler starts no account/)
  assert.match(example._comment_unattended, /terms of each vendor/)
  const { config, problems } = normalizeConfig(example, REPO, { requireKnownAdapter: true })
  assert.deepEqual(problems, [])
  assert.deepEqual(config.accounts.filter(a => a.enabled && a.unattended).map(a => a.id), [], 'accounts the weekly scheduler would start')
})

test('config.example.json: no account switches a safety stop off', async () => {
  const example = await readJson('config.example.json')
  for (const a of example.accounts) {
    assert.ok(!('allow_overage_enabled' in a), a.id)
    assert.ok(!('allow_billing_unknown' in a), a.id)
  }
})

test('config.example.json: every default it writes out is the built-in default', async () => {
  const example = await readJson('config.example.json')
  // The example need not list every key. A value it does list must not differ.
  const sameWhereWritten = (written, builtIn, where) => {
    for (const [k, v] of Object.entries(written)) {
      assert.ok(Object.hasOwn(builtIn, k), `${where}.${k} is not a built-in default`)
      if (v && typeof v === 'object' && !Array.isArray(v)) sameWhereWritten(v, builtIn[k], `${where}.${k}`)
      else assert.deepEqual(v, builtIn[k], `${where}.${k}`)
    }
  }
  sameWhereWritten(withoutComments(example.defaults), DEFAULTS, 'defaults')
  assert.deepEqual(example.defaults.budget.max_pp, { session: 25, daily: 10, weekly: 2, monthly: 2, other: 2 })
  assert.equal(example.defaults.budget.stale_meter_factor, 3)
})

test('config.example.json: a plan id with no row in data/plans.json says so, and placeholders are plainly not real', async () => {
  const example = await readJson('config.example.json')
  const plans = await readJson('data/plans.json')
  const known = new Set((Array.isArray(plans) ? plans : plans.plans).map(p => p.id))
  assert.ok(known.size > 0)
  for (const a of example.accounts) {
    if (!known.has(a.plan)) assert.match(a._comment, /data\/plans\.json/, `${a.id}: the comment must say that the plan row is missing`)
  }
  assert.equal(example.submitter, 'your-public-handle')
  // A model id in the example is a placeholder or matches a price row for that vendor.
  const pricing = await readJson('data/pricing.json')
  const vendorOf = a => a.vendor ?? (a.adapter === 'claude-code' ? 'anthropic' : a.adapter === 'antigravity' ? 'google' : a.adapter === 'codex' ? 'openai' : null)
  for (const a of example.accounts) {
    for (const c of a.cells) {
      assert.ok(/^replace-with-/.test(c.model) || findPrice(pricing, vendorOf(a), c.model, '2026-12-18'), `${a.id}: ${c.model}`)
    }
  }
})

test('usageFromTranscript extracts thinking_tokens into reasoning without double-counting output', () => {
  const { byModel, requests } = usageFromTranscript([
    { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 500, thinking_tokens: 300, cache_read_input_tokens: 1000 } } },
    { type: 'assistant', message: { id: 'm2', model: 'claude-opus-5-5', usage: { input_tokens: 50, output_tokens: 200, reasoning_tokens: 400 } } },
  ])
  assert.equal(requests, 2)
  assert.equal(byModel['claude-opus-5-5'].output, 700, 'thinking tokens are already inside output_tokens')
  assert.equal(byModel['claude-opus-5-5'].reasoning, 500, '300 + min(400, 200)')
})
