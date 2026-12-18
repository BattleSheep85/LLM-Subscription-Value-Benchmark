import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { checkStale, loadResults, renderMarkdown, parseArgs, md } from '../scripts/check-stale.mjs'

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'check-stale.mjs')
const NOW = '2027-01-20T12:00:00Z'

function run({ account = 'acct-a', submitter = 'tester', adapter = 'sim', surface = 'cli', kind = 'scheduled', status = 'ok', at, detail } = {}) {
  const r = {
    run_id: `${at.replace(/[-:]/g, '')}-${account}`,
    kind,
    status,
    submitter,
    account: { id: account, plan: 'simvendor/base', vendor: 'simvendor' },
    harness: { adapter, surface, version: '1.0.0', os: 'win32', bench_version: '0.1.0+x' },
    started_at: at,
    finished_at: at,
    events: [],
    flags: [],
  }
  if (detail) r.status_detail = detail
  return r
}

const daysAgo = d => new Date(Date.parse(NOW) - d * 86_400_000).toISOString()

test('a series with a recent ok run is fresh', () => {
  const rep = checkStale([run({ at: daysAgo(3) }), run({ at: daysAgo(10) })], { now: NOW })
  assert.equal(rep.n_series, 1)
  assert.equal(rep.stale, false)
  assert.equal(rep.series[0].age_days, 3)
  assert.equal(rep.series[0].runs, 2)
})

test('a series whose newest run is older than the allowed age is stale', () => {
  const rep = checkStale([run({ at: daysAgo(10) }), run({ account: 'acct-b', at: daysAgo(1) })], { now: NOW })
  assert.equal(rep.stale, true)
  assert.equal(rep.n_stale, 1)
  const s = rep.series.find(x => x.account_id === 'acct-a')
  assert.deepEqual(s.problems.map(p => p.code), ['too_old'])
  assert.equal(rep.series.find(x => x.account_id === 'acct-b').stale, false)
})

test('--max-age-days changes the limit', () => {
  const results = [run({ at: daysAgo(10) })]
  assert.equal(checkStale(results, { now: NOW, maxAgeDays: 11 }).stale, false)
  assert.equal(checkStale(results, { now: NOW, maxAgeDays: 9 }).stale, true)
})

test('only skipped runs for more than two weeks is reported, even when runs are recent', () => {
  const results = [
    run({ at: daysAgo(20) }),
    run({ at: daysAgo(14.5), status: 'skipped_not_idle' }),
    run({ at: daysAgo(7), status: 'skipped_auth' }),
    run({ at: daysAgo(1), status: 'skipped_auth', detail: 'not signed in' }),
  ]
  const rep = checkStale(results, { now: NOW })
  assert.equal(rep.stale, true)
  const s = rep.series[0]
  assert.deepEqual(s.problems.map(p => p.code), ['no_usable'])
  assert.equal(s.unusable_streak, 3)
  assert.match(s.problems[0].message, /skipped_auth, skipped_not_idle/)
  assert.equal(s.latest_detail, 'not signed in')
})

test('skipped runs for less than two weeks are not reported', () => {
  const results = [run({ at: daysAgo(12) }), run({ at: daysAgo(5), status: 'skipped_near_limit' }), run({ at: daysAgo(1), status: 'skipped_near_limit' })]
  assert.equal(checkStale(results, { now: NOW }).stale, false)
})

test('a usable run after skipped runs ends the streak', () => {
  const results = [run({ at: daysAgo(30), status: 'skipped_auth' }), run({ at: daysAgo(20), status: 'skipped_auth' }), run({ at: daysAgo(2), status: 'partial' })]
  const rep = checkStale(results, { now: NOW })
  assert.equal(rep.stale, false)
  assert.equal(rep.series[0].unusable_streak, 0)
})

test('a series that never had a usable run counts from its first run', () => {
  const results = [run({ at: daysAgo(16), status: 'error' }), run({ at: daysAgo(2), status: 'error' })]
  const rep = checkStale(results, { now: NOW })
  assert.deepEqual(rep.series[0].problems.map(p => p.code), ['no_usable'])
  assert.equal(rep.series[0].last_usable_at, null)
})

test('series are split by submitter, account, adapter and surface', () => {
  const results = [
    run({ at: daysAgo(1) }),
    run({ at: daysAgo(1), submitter: 'other' }),
    run({ at: daysAgo(1), adapter: 'sim2' }),
    run({ at: daysAgo(1), surface: 'desktop' }),
  ]
  const rep = checkStale(results, { now: NOW })
  assert.equal(rep.n_series, 4)
  assert.ok(rep.series.some(s => s.key === 'tester/acct-a/sim/cli'))
})

test('only watched kinds count; manual and desktop runs are ignored by default', () => {
  const results = [run({ at: daysAgo(30) }), run({ at: daysAgo(1), kind: 'manual' }), run({ at: daysAgo(40), kind: 'desktop_bracket', surface: 'desktop' })]
  const rep = checkStale(results, { now: NOW })
  assert.equal(rep.n_series, 1)
  assert.equal(rep.stale, true, 'a manual run does not hide a missing scheduled run')
  const both = checkStale(results, { now: NOW, kinds: ['scheduled', 'desktop_bracket'] })
  assert.equal(both.n_series, 2)
})

test('submitter filter and ignore list', () => {
  const results = [run({ at: daysAgo(30) }), run({ at: daysAgo(30), submitter: 'Someone' }), run({ at: daysAgo(30), account: 'retired' })]
  assert.equal(checkStale(results, { now: NOW, submitters: ['someone'] }).n_series, 1)
  const rep = checkStale(results, { now: NOW, ignore: ['retired', 'Someone/acct-a/sim/cli'] })
  assert.equal(rep.n_series, 1)
  assert.equal(rep.series[0].key, 'tester/acct-a/sim/cli')
})

test('no results at all is fresh', () => {
  const rep = checkStale([], { now: NOW })
  assert.equal(rep.stale, false)
  assert.equal(rep.n_series, 0)
})

test('the issue body names the quiet account, escapes text from files and says what to check', () => {
  const rep = checkStale([run({ account: 'acct-q', at: daysAgo(20), status: 'skipped_auth', detail: 'line one\n| `x` <b>' })], { now: NOW })
  const body = renderMarkdown(rep)
  assert.match(body, /acct-q/)
  assert.match(body, /bench\/cli\.mjs doctor/)
  assert.match(body, /skipped_auth: The login/)
  assert.ok(!body.includes('<b>'))
  assert.ok(!body.includes('line one\n'))
  assert.match(renderMarkdown(checkStale([], { now: NOW })), /recent result/)
})

test('parseArgs reads options and rejects bad values', () => {
  const o = parseArgs(['--max-age-days', '5', '--now', NOW, '--submitter', 'a,b', '--ignore', '', '--kinds', 'scheduled,manual'])
  assert.equal(o.maxAgeDays, 5)
  assert.deepEqual(o.submitters, ['a', 'b'])
  assert.deepEqual(o.ignore, [])
  assert.deepEqual(o.kinds, ['scheduled', 'manual'])
  assert.throws(() => parseArgs(['--max-age-days', 'x']))
  assert.throws(() => parseArgs(['--now', 'yesterday']))
  assert.throws(() => parseArgs(['--bogus']))
})

test('command line: reads a folder, prints JSON, exit 3 when stale and 0 when fresh', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'check-stale-'))
  try {
    const r = run({ at: daysAgo(10) })
    const file = path.join(dir, r.submitter, r.account.id, `${r.run_id}.json`)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(r))
    await writeFile(path.join(dir, 'broken.json'), '{ not json')
    const md = path.join(dir, 'issue.md')
    const stale = spawnSync(process.execPath, [SCRIPT, '--results', dir, '--now', NOW, '--markdown', md], { encoding: 'utf8' })
    assert.equal(stale.status, 3, stale.stderr)
    const rep = JSON.parse(stale.stdout)
    assert.equal(rep.n_files, 1)
    assert.deepEqual(rep.unreadable, ['broken.json'])
    assert.match(await readFile(md, 'utf8'), /acct-a/)
    const fresh = spawnSync(process.execPath, [SCRIPT, '--results', dir, '--now', NOW, '--max-age-days', '30'], { encoding: 'utf8' })
    assert.equal(fresh.status, 0, fresh.stderr)
    const bad = spawnSync(process.execPath, [SCRIPT, '--nope'], { encoding: 'utf8' })
    assert.equal(bad.status, 2)
    const loaded = await loadResults(path.join(dir, 'missing'))
    assert.deepEqual(loaded, { results: [], unreadable: [] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('text from result files cannot mention a user or a team in the issue', () => {
  const detail = 'npm error 404 @some-org/some-team is not in the registry, ask @someone'
  const rep = checkStale([run({ account: 'acct-q', at: daysAgo(20), status: 'error', detail })], { now: NOW })
  const body = renderMarkdown(rep)
  assert.ok(body.includes('some-org/some-team'), 'the text is still there')
  assert.ok(!/@[A-Za-z0-9]/.test(body), 'no "@" is followed directly by a name')
  assert.ok(body.includes('@\u200bsome-org') && body.includes('@\u200bsomeone'))
  assert.equal(md('@a @b'), '@\u200ba @\u200bb')
})

test('the cut to 200 characters cannot leave a lone backslash in front of a table border', () => {
  // The 200th character needs an escape. A cut after the escape would keep the backslash
  // and drop the character, and the backslash would then escape the border that follows.
  for (const ch of ['|', '`', '*', '_', '<', '\\', '[']) {
    const out = md(`${'a'.repeat(199)}${ch}tail`)
    assert.equal(out, `${'a'.repeat(199)}\\${ch}`, ch)
  }
  // Every backslash in the output is the first half of an escape pair.
  const out = md(`${'\\|'.repeat(150)}`)
  assert.equal(out.replace(/\\[`|<>*_[\]\\]/g, ''), '')
  // In a table row: the cells stay six, whatever the account id is.
  const longId = `${'a'.repeat(199)}|`
  const rep = checkStale([run({ account: longId, at: daysAgo(20) })], { now: NOW })
  const row = renderMarkdown(rep).split('\n').find(l => l.startsWith('| aaa'))
  assert.equal(row.replace(/\\./g, '').split('|').length, 8, 'six cells have seven borders')
  // Line breaks are removed before the cut, as before.
  assert.equal(md('one\r\ntwo'), 'one two')
  assert.equal(md(null), '')
})
