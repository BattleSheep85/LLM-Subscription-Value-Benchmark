import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { validateResult, validatePricing, validatePlans, findPrivateData, SCHEMA_VERSION, PROTOCOL_VERSION } from '../shared/schema.mjs'

const readJson = rel => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'))

function usage(over = {}) {
  return { input: 100, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, output: 50, reasoning: null, requests: 1, max_prompt_tokens: 100, ...over }
}

function validResult() {
  return {
    schema_version: SCHEMA_VERSION,
    protocol_version: PROTOCOL_VERSION,
    run_id: '20261220T030000Z-acct-a',
    kind: 'scheduled',
    status: 'ok',
    status_detail: 'all planned units ran',
    submitter: 'tester',
    account: { id: 'acct-a', plan: 'simvendor/base', vendor: 'simvendor' },
    harness: { adapter: 'sim', surface: 'cli', version: '1.2.3', os: 'win32', bench_version: '0.1.0' },
    started_at: '2026-12-20T03:00:00Z',
    finished_at: '2026-12-20T03:10:00Z',
    idle_check: { wait_seconds: 300, moved: false, other_processes: 0, attempts: 1 },
    budget: { max_pp: { weekly: 2, session: 25 }, target_rel_half_width: 0.1, stop_at_used_pp: 85, max_units: 150 },
    events: [
      { seq: 0, type: 'meter', at: '2026-12-20T03:00:00Z', source: 'sim', windows: [{ id: 'weekly', kind: 'weekly', used_pp: 10, step_pp: 1, resets_at: '2026-12-27T00:00:00Z', primary: true }] },
      {
        seq: 1,
        type: 'unit',
        at: '2026-12-20T03:05:00Z',
        role: 'suite',
        cell: { model: 'sim-small', effort: 'low' },
        task: 'explain',
        duration_ms: 1000,
        ok: true,
        task_ok: true,
        usage_by_model: { 'sim-small': usage() },
        turns: 3,
        billing: 'subscription',
        overage: false,
      },
      { seq: 2, type: 'meter', at: '2026-12-20T03:06:00Z', source: 'sim', windows: [{ id: 'weekly', kind: 'weekly', used_pp: 11, step_pp: 1, resets_at: '2026-12-27T00:00:00Z' }] },
    ],
    flags: [],
  }
}

const has = (errs, re) => assert.ok(errs.some(e => re.test(e)), `expected an error matching ${re}, got:\n${errs.join('\n')}`)
const mutate = fn => {
  const r = validResult()
  fn(r)
  return validateResult(r)
}

test('a valid result passes', () => {
  assert.deepEqual(validateResult(validResult()), [])
})

test('optional sections may be left out', () => {
  const r = validResult()
  delete r.idle_check
  delete r.budget
  delete r.status_detail
  assert.deepEqual(validateResult(r), [])
})

test('a desktop unit may have null usage, other roles may not', () => {
  assert.deepEqual(mutate(r => { r.events[1].role = 'desktop'; r.events[1].usage_by_model = null }), [])
  has(mutate(r => { r.events[1].usage_by_model = null }), /may be null only for desktop units/)
})

test('unknown keys are rejected at every level', () => {
  has(mutate(r => { r.email_hint = 'x' }), /\$: unknown key "email_hint"/)
  has(mutate(r => { r.account.org = 'x' }), /\$\.account: unknown key "org"/)
  has(mutate(r => { r.harness.home = 'x' }), /\$\.harness: unknown key "home"/)
  has(mutate(r => { r.events[0].raw = {} }), /events\[0\]: unknown key "raw"/)
  has(mutate(r => { r.events[0].windows[0].org_id = 'x' }), /windows\[0\]: unknown key "org_id"/)
  has(mutate(r => { r.events[1].session_id = 'x' }), /events\[1\]: unknown key "session_id"/)
  has(mutate(r => { r.events[1].cell.extra = 1 }), /cell: unknown key "extra"/)
  has(mutate(r => { r.events[1].usage_by_model['sim-small'].cost_usd = 1 }), /unknown keys cost_usd/)
  has(mutate(r => { r.idle_check.user = 'x' }), /idle_check: unknown key "user"/)
  has(mutate(r => { r.budget.extra = 1 }), /budget: unknown key "extra"/)
})

test('missing required keys are reported', () => {
  for (const k of ['schema_version', 'protocol_version', 'run_id', 'kind', 'status', 'submitter', 'account', 'harness', 'started_at', 'finished_at', 'events', 'flags']) {
    has(mutate(r => { delete r[k] }), new RegExp(`missing "${k}"`))
  }
  has(mutate(r => { delete r.events[1].usage_by_model }), /missing "usage_by_model"/)
  has(mutate(r => { delete r.events[0].windows[0].step_pp }), /missing "step_pp"/)
})

test('each class of invalid value fails', () => {
  has(mutate(r => { r.schema_version = 2 }), /schema_version: must be 1/)
  has(mutate(r => { r.protocol_version = '1.0' }), /protocol_version: has an invalid format/)
  has(mutate(r => { r.run_id = 'a b' }), /run_id: has an invalid format/)
  has(mutate(r => { r.kind = 'nightly' }), /kind: must be one of/)
  has(mutate(r => { r.status = 'done' }), /status: must be one of/)
  has(mutate(r => { r.submitter = 'has space' }), /submitter: has an invalid format/)
  has(mutate(r => { r.harness.surface = 'phone' }), /surface: must be one of/)
  has(mutate(r => { r.started_at = '2026-12-20 03:00:00' }), /started_at: must be a UTC ISO/)
  has(mutate(r => { r.finished_at = '2026-12-20T02:00:00Z' }), /finished_at: is before started_at/)
  has(mutate(r => { r.flags = 'x' }), /flags: must be an array/)
  has(mutate(r => { r.flags = ['bad flag'] }), /flags\[0\]: has an invalid format/)
  has(mutate(r => { r.events[0].windows[0].kind = 'hourly' }), /kind: must be one of/)
  has(mutate(r => { r.events[0].windows[0].step_pp = 0 }), /step_pp: must be between/)
  has(mutate(r => { r.events[0].windows[0].used_pp = Number.NaN }), /used_pp: must be a finite number/)
  has(mutate(r => { r.events[0].windows[0].unit = 'tokens' }), /unit: must be one of percent, count/)
  has(mutate(r => { r.events[0].windows.push({ ...r.events[0].windows[0] }) }), /duplicate window id/)
  has(mutate(r => { r.events[1].role = 'warmup' }), /role: must be one of/)
  has(mutate(r => { r.events[1].billing = 'free' }), /billing: must be one of/)
  has(mutate(r => { r.events[1].ok = 'yes' }), /ok: must be true or false/)
  has(mutate(r => { r.events[1].turns = 1.5 }), /turns: must be an integer/)
  has(mutate(r => { r.events[1].duration_ms = -1 }), /duration_ms: must be between/)
  has(mutate(r => { r.events[1].usage_by_model = { 'bad model id!': usage() } }), /invalid model id/)
  has(mutate(r => { r.events[1].usage_by_model['sim-small'].output = -5 }), /output must be a non-negative integer/)
  has(mutate(r => { r.events[1].usage_by_model['sim-small'].reasoning = 60 }), /reasoning exceeds output/)
  has(mutate(r => { r.events[1].usage_by_model = [] }), /must be an object or null/)
  has(mutate(r => { r.events[1].type = 'note' }), /type: must be "meter" or "unit"/)
  has(mutate(r => { r.events[1].error = 'x'.repeat(301) }), /error: longer than 300/)
  has(mutate(r => { r.budget.max_pp = null }), /max_pp: must be an object/)
})

test('the timeline must be ordered', () => {
  has(mutate(r => { r.events[2].seq = 1 }), /seq: must be an increasing integer/)
  has(mutate(r => { r.events[2].at = '2026-12-20T02:59:00Z' }), /goes back in time/)
})

test('timestamps with fractional seconds are ordered by time, not by text', () => {
  // '.' sorts before 'Z', so a text comparison would call 03:06:00.500Z earlier than 03:06:00Z.
  assert.deepEqual(mutate(r => { r.events[1].at = '2026-12-20T03:06:00Z'; r.events[2].at = '2026-12-20T03:06:00.500Z'; r.finished_at = '2026-12-20T03:06:00.900Z' }), [])
  assert.deepEqual(mutate(r => { r.started_at = '2026-12-20T03:00:00Z'; r.finished_at = '2026-12-20T03:00:00.5Z'; r.events.forEach(e => { e.at = '2026-12-20T03:00:00Z' }) }), [])
  has(mutate(r => { r.events[2].at = '2026-12-20T03:04:59.999Z' }), /goes back in time/)
})

test('an "ok" run needs two readings and a unit, other statuses do not', () => {
  has(mutate(r => { r.events.pop() }), /at least two meter readings/)
  has(mutate(r => { r.events.splice(1, 1) }), /at least one unit/)
  assert.deepEqual(mutate(r => { r.status = 'skipped_not_idle'; r.events = [] }), [])
})

test('private data in any string or key is caught', () => {
  has(mutate(r => { r.notes = 'contact someone@example.com' }), /private data check, \$\.notes: looks like an e-mail address/)
  has(mutate(r => { r.status_detail = 'cannot open C:\\Users\\alice\\.claude' }), /looks like a Windows home path/)
  has(mutate(r => { r.status_detail = 'cannot open c:\\users\\Bob\\x' }), /looks like a Windows home path/)
  has(mutate(r => { r.events[1].error = 'ENOENT /home/alice/.config' }), /looks like a home directory path/)
  has(mutate(r => { r.events[1].error = 'ENOENT /Users/alice/Library' }), /looks like a home directory path/)
  has(mutate(r => { r.events[1].error = 'key sk-ant-api03-abcdef' }), /looks like a credential/)
  has(mutate(r => { r.events[1].error = 'key sk-proj-abcdef' }), /looks like a credential/)
  has(mutate(r => { r.events[1].error = 'token ghp_abcdefgh' }), /looks like a credential/)
  has(mutate(r => { r.events[1].error = 'token github_pat_11ABC' }), /looks like a credential/)
  has(mutate(r => { r.events[1].error = 'token ya29.a0AfH6' }), /looks like a credential/)
  has(mutate(r => { r.events[1].error = 'key AIzaSyA1234567890abcdefghij' }), /looks like a credential/)
  has(mutate(r => { r.events[1].error = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig' }), /looks like a JWT/)
  // Keys are checked as well as values.
  assert.ok(findPrivateData({ 'a@b.co': 1 }).some(h => h.includes('<key>')))
  // Ordinary text does not trip the check.
  assert.deepEqual(findPrivateData({ note: 'window weekly shows 12% used at /tmp/work and sk-short' }), [])
})

test('validatePricing accepts the real pricing table', () => {
  assert.deepEqual(validatePricing(readJson('../data/pricing.json')), [])
})

test('validatePlans accepts the real plans table', () => {
  assert.deepEqual(validatePlans(readJson('../data/plans.json')), [])
})

function pricing(over = {}) {
  return {
    schema_version: 1,
    currency: 'USD',
    unit: 'per_million_tokens',
    models: [{ vendor: 'v', model: 'm', prices: { input: 1, output: 2, cache_write_5m: 1.25 }, api_default_cache_write: 'cache_write_5m', source_url: 'https://example.invalid/p', retrieved: '2026-01-01', ...over }],
  }
}

test('validatePricing rejects each class of bad row', () => {
  assert.deepEqual(validatePricing(pricing()), [])
  has(validatePricing({ ...pricing(), currency: 'EUR' }), /currency: must be USD/)
  has(validatePricing({ ...pricing(), unit: 'per_token' }), /unit: must be per_million_tokens/)
  has(validatePricing({ ...pricing(), models: {} }), /models: must be an array/)
  has(validatePricing({ ...pricing(), extra: 1 }), /unknown key "extra"/)
  has(validatePricing(pricing({ source_url: 'http://example.invalid' })), /source_url: has an invalid format/)
  has(validatePricing(pricing({ retrieved: 'yesterday' })), /retrieved: has an invalid format/)
  has(validatePricing(pricing({ effective_from: '2026/01/01' })), /effective_from: has an invalid format/)
  has(validatePricing(pricing({ verified: 'trust me' })), /verified: must be one of/)
  has(validatePricing(pricing({ prices: { input: 1 } })), /missing "output"/)
  has(validatePricing(pricing({ prices: { input: 1, output: 2, batch: 1 } })), /unknown price key "batch"/)
  has(validatePricing(pricing({ prices: { input: -1, output: 2 } })), /input: must be between/)
  has(validatePricing(pricing({ api_default_cache_write: 'cache_write_1d' })), /api_default_cache_write: must be one of/)
  has(validatePricing(pricing({ tiers: {} })), /tiers: must be an array/)
  has(validatePricing(pricing({ tiers: [{ when: { max_prompt_tokens_over: 0 }, prices: {} }] })), /max_prompt_tokens_over: must be between/)
  has(validatePricing(pricing({ tiers: [{ prices: {} }] })), /missing "when"/)
  has(validatePricing(pricing({ sku: 'x' })), /unknown key "sku"/)
  // A tier may list only the prices it changes.
  assert.deepEqual(validatePricing(pricing({ tiers: [{ when: { max_prompt_tokens_over: 1000 }, prices: { input: 2 } }] })), [])
})

test('validatePricing rejects an api_default_cache_write that names a price the row does not have', () => {
  // Without this check, cost.mjs would price those writes at the plain input price.
  has(validatePricing(pricing({ prices: { input: 1, output: 2, cache_write_1h: 2 } })), /api_default_cache_write: names "cache_write_5m"/)
})

function plans() {
  return {
    schema_version: 1,
    plans: [
      { id: 'v/base', vendor: 'v', name: 'Base', price_usd_month: 20, claims: [], source_url: 'https://example.invalid/plans', retrieved: '2026-01-01' },
      {
        id: 'v/big',
        vendor: 'v',
        name: 'Big',
        price_usd_month: 100,
        claims: [{ relative_to: 'v/base', window_kind: 'weekly', multiple: 5, quote: '5x usage', source_url: 'https://example.invalid/plans' }],
        source_url: 'https://example.invalid/plans',
        retrieved: '2026-01-01',
      },
    ],
  }
}

test('validatePlans rejects each class of bad plan', () => {
  assert.deepEqual(validatePlans(plans()), [])
  const m = fn => {
    const p = plans()
    fn(p)
    return validatePlans(p)
  }
  has(m(p => { p.plans = {} }), /plans: must be an array/)
  has(m(p => { p.plans[1].id = 'v/base' }), /duplicate plan id/)
  has(m(p => { p.plans[0].price_usd_month = -1 }), /price_usd_month: must be between/)
  has(m(p => { p.plans[0].source_url = 'ftp://x' }), /source_url: has an invalid format/)
  has(m(p => { p.plans[0].verified = 'maybe' }), /verified: must be one of/)
  has(m(p => { p.plans[0].tagline = 'x' }), /unknown key "tagline"/)
  has(m(p => { p.plans[1].claims = 'x' }), /claims: must be an array/)
  has(m(p => { p.plans[1].claims[0].window_kind = 'hourly' }), /window_kind: must be one of/)
  has(m(p => { p.plans[1].claims[0].relative_to = 'v/none' }), /relative_to "v\/none" is not a known plan id/)
  has(m(p => { delete p.plans[1].claims[0].quote }), /missing "quote"/)
  has(m(p => { p.plans[1].claims[0].source_url = 'x' }), /claims\[0\]\.source_url: has an invalid format/)
  assert.deepEqual(m(p => { p.plans[1].claims[0].window_kind = 'unspecified' }), [])
})

// ---- private data: the forms an adversarial review found, and the id fields ----

test('private data: every form of the shared pattern list is caught in a result', () => {
  const detail = text => mutate(r => { r.status_detail = text })
  // Windows homes in the forms that the first list missed.
  has(detail('ENOENT C:\\\\Users\\\\alice\\\\AppData'), /looks like a Windows home path/)
  has(detail('open C:/Users/alice/AppData'), /looks like a Windows home path/)
  has(detail('open "C:\\Users\\Alice Example\\x"'), /looks like a Windows home path/)
  has(detail('open \\Users\\alice\\x'), /looks like a Windows home path/)
  // POSIX homes.
  has(detail('config at /root/.config/tool'), /looks like a home directory path/)
  has(detail('open /mnt/c/Users/alice/x'), /looks like a home directory path/)
  // Token shapes.
  for (const t of ['ghs_abcd1234efgh', 'ghu_abcd1234efgh', 'ghr_abcd1234efgh', 'AKIAIOSFODNN7EXAMPLE', 'xoxb-1234567890-abcdef', '1//0abcdefghIJKLMNOP', 'Bearer abcdefghijklmnop1234']) {
    has(detail(`token ${t} refused`), /looks like a credential/)
  }
  // Long ids.
  has(detail('session 123e4567-e89b-12d3-a456-426614174000 ended'), /looks like an account or session id/)
  has(detail('organization org-AbCdEfGhIjKlMnOpQrStUvWx'), /looks like an account or session id/)
  has(mutate(r => { r.events[1].error = 'thread 123e4567-e89b-12d3-a456-426614174000' }), /\$\.events\[1\]\.error: looks like an account or session id/)
  has(mutate(r => { r.notes = 'multi.part@mail.example.co.uk' }), /looks like an e-mail address/)
})

test('private data: an id-shaped value is allowed only in the labels that the owner chooses', () => {
  const uuid = '123e4567-e89b-12d3-a456-426614174000'
  // A run id, an account id and a submitter are labels. A label can have the shape of an id.
  assert.deepEqual(mutate(r => { r.run_id = `20261220T030000Z-${uuid}` }), [])
  assert.deepEqual(mutate(r => { r.account.id = uuid }), [])
  assert.deepEqual(findPrivateData({ run_id: uuid, account: { id: uuid }, submitter: 'org-AbCdEfGhIjKlMnOp' }), [])
  // The other patterns still apply to those fields.
  assert.notDeepEqual(findPrivateData({ run_id: 'someone@example.com' }), [])
  assert.notDeepEqual(findPrivateData({ account: { id: 'sk-abcdefgh12345678' } }), [])
  // The same value in any other field is reported, also in a field with a similar name.
  for (const [path, value] of [['$.notes', { notes: uuid }], ['$.account.plan', { account: { plan: uuid } }], ['$.harness.version', { harness: { version: uuid } }], ['$.events[0].run_id', { events: [{ run_id: uuid }] }]]) {
    const hits = findPrivateData(value)
    assert.ok(hits.some(h => h.startsWith(`${path}:`) && /account or session id/.test(h)), `${path}: ${hits.join(' | ')}`)
  }
  // A key is never a label.
  assert.ok(findPrivateData({ [uuid]: 1 }).some(h => h.includes('<key>')))
})

test('account.id and submitter must be safe folder names', () => {
  for (const id of ['acct-a', 'Plan_A.2', 'a', 'x'.repeat(64), '0']) {
    assert.deepEqual(mutate(r => { r.account.id = id }), [], id)
  }
  for (const id of ['a/b', 'a\\b', '../x', '..', 'a..b', 'a/../../etc', 'a:b', 'a@b', 'a+b', 'a b', '.hidden', '-a', '_a', '', 'x'.repeat(65), 'trailing.']) {
    has(mutate(r => { r.account.id = id }), /\$\.account\.id: /)
  }
  // Device names of Windows cannot be folders there, with or without an extension.
  for (const id of ['nul', 'CON', 'com1', 'lpt9.txt', 'Aux']) {
    has(mutate(r => { r.account.id = id }), /\$\.account\.id: is a device name on Windows/)
  }
  for (const s of ['tester', 'Some-Name', 'a', 'a_b']) assert.deepEqual(mutate(r => { r.submitter = s }), [], s)
  for (const s of ['a/b', '../x', 'a.b', 'a b', '', '-a', 'x'.repeat(40), 'nul']) {
    has(mutate(r => { r.submitter = s }), /\$\.submitter: /)
  }
})
