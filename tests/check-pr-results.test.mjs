import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkPrResults, parseArgs } from '../scripts/check-pr-results.mjs'

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'check-pr-results.mjs')
// File names in the form of a run id, as the benchmark writes them.
const RUN1 = '20261220T030000Z-acct-a.json'
const RUN2 = '20261227T030000Z-acct-b.json'

test('files in the author folder pass, other paths are ignored', () => {
  const r = checkPrResults([`data/results/alice/acct-a/${RUN1}`, 'README.md', 'data/pricing.json'], 'alice')
  assert.equal(r.ok, true)
  assert.deepEqual(r.checked, [`data/results/alice/acct-a/${RUN1}`])
})

test('login comparison ignores case', () => {
  assert.equal(checkPrResults([`data/results/Alice/acct-a/${RUN1}`], 'aLiCe').ok, true)
})

test('a file in another person folder fails', () => {
  const r = checkPrResults([`data/results/alice/acct-a/${RUN1}`, `data/results/bob/acct-b/${RUN2}`], 'alice')
  assert.equal(r.ok, false)
  assert.equal(r.problems.length, 1)
  assert.match(r.problems[0], /folder of "bob"/)
})

test('bad shapes and path tricks fail', () => {
  for (const f of ['data/results/run.json', 'data/results/alice/run.json', 'data/results/alice/a/b/run.json', 'data/results/alice/../bob/run.json', 'data/results/alice/acct/run.txt']) {
    assert.equal(checkPrResults([f], 'alice').ok, false, f)
  }
})

test('backslashes and a leading ./ are normalized', () => {
  assert.equal(checkPrResults([`./data/results/alice/acct/${RUN1}`], 'alice').ok, true)
  assert.equal(checkPrResults([`data\\results\\bob\\acct\\${RUN1}`], 'alice').ok, false)
})

test('maintainers may change any folder, with a note', () => {
  const r = checkPrResults([`data/results/bob/acct-b/${RUN2}`], 'Owner', { maintainers: ['owner'] })
  assert.equal(r.ok, true)
  assert.equal(r.notes.length, 1)
})

test('an invalid author login fails', () => {
  assert.equal(checkPrResults([], '').ok, false)
  assert.equal(checkPrResults([], 'bad login').ok, false)
  assert.equal(checkPrResults([], 'a'.repeat(40)).ok, false)
})

test('parseArgs', () => {
  const o = parseArgs(['--author', 'x', '--maintainers', 'a, b', 'f1', '--files-from', '-'])
  assert.equal(o.author, 'x')
  assert.deepEqual(o.maintainers, ['a', 'b'])
  assert.deepEqual(o.files, ['f1'])
  assert.equal(o.filesFrom, '-')
  assert.throws(() => parseArgs(['--what']))
})

test('command line: file list on stdin, exit codes 0, 1 and 2', () => {
  const ok = spawnSync(process.execPath, [SCRIPT, '--author', 'alice', '--files-from', '-'], { input: `data/results/alice/a/${RUN1}\r\nsite/x.css\n`, encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /OK: 1 changed result file/)
  const bad = spawnSync(process.execPath, [SCRIPT, '--author', 'alice', `data/results/bob/a/${RUN1}`], { encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /bob/)
  const usage = spawnSync(process.execPath, [SCRIPT, `data/results/bob/a/${RUN1}`], { encoding: 'utf8' })
  assert.equal(usage.status, 2)
})

test('folder and file names follow the rules for submitter, account id and run id', () => {
  const ok = f => assert.equal(checkPrResults([f], 'alice').ok, true, f)
  const bad = (f, re) => {
    const r = checkPrResults([f], 'alice')
    assert.equal(r.ok, false, f)
    assert.ok(r.problems.some(p => re.test(p)), `${f}: ${r.problems.join(' | ')}`)
  }
  ok(`data/results/alice/acct-a/${RUN1}`)
  ok(`data/results/alice/Plan_A.2/${RUN1}`)
  // Account folders that are not a valid account id.
  for (const account of ['a:b', 'a@b', 'a+b', 'a b', 'a..b', '.hidden', 'nul', 'COM1', 'trailing.', 'x'.repeat(65), '-a']) {
    bad(`data/results/alice/${account}/${RUN1}`, /the account folder ".*" (has an invalid format|must not|is a device name)/)
  }
  // File names that are not a run id.
  for (const file of ['r.json', 'run1.json', '.hidden-run-id.json', 'a b c d e f.json', `${'x'.repeat(121)}.json`, 'bad:name-here.json']) {
    bad(`data/results/alice/acct-a/${file}`, /is not a run id followed by "\.json"/)
  }
  // A maintainer may still touch such a path, to remove it. The check says so.
  const m = checkPrResults(['data/results/bob/a:b/r.json'], 'owner', { maintainers: ['owner'] })
  assert.equal(m.ok, true)
  assert.ok(m.notes.some(n => /the account folder "a:b" has an invalid format.*changed by maintainer owner/.test(n)), m.notes.join(' | '))
})
