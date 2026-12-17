import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { createAdapter, windowsFromRateLimitInfo, windowsFromUsageResponse, windowsFromUsageReport, usageFromEvents, ID, VENDOR } from '../bench/adapters/claude-code.mjs'
import { validateUsage } from '../shared/cost.mjs'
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
  return { adapter, calls, dir }
}

// ---- Pure mapping functions ----

test('windowsFromRateLimitInfo: fractions become whole-percent windows with neutral ids', () => {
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
      ['weekly:model:opus', 'weekly', 5, 1],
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
  assert.equal(call.args[call.args.indexOf('--tools') + 1], 'Read,Glob,Grep')
  assert.ok(!call.args.includes('--allowedTools'))
  assert.ok(!call.args.includes('acceptEdits'))
  assert.equal(path.resolve(call.cwd), path.resolve(dir))
})

test('runUnit: the edit profile allows edits and only the test command', async () => {
  const { adapter, calls, dir } = await setup({ rateLimit: rateLimit() })
  await adapter.runUnit({ prompt: 'fix it', profile: 'edit', cell: { model: 'claude-sonnet-5-5', effort: null }, cwd: dir, timeoutMs: 30_000 })
  const a = (await calls()).at(-1).args
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'acceptEdits')
  assert.ok(a[a.indexOf('--tools') + 1].includes('Edit'))
  const allowed = a.slice(a.indexOf('--allowedTools') + 1)
  assert.deepEqual(allowed, ['Bash(node --test)', 'Bash(node --test *)', 'PowerShell(node --test)', 'PowerShell(node --test *)'])
  assert.ok(!a.includes('--effort'), 'no effort flag when the cell has none')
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
