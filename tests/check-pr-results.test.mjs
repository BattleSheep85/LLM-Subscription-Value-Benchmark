import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkPrResults, parseArgs } from '../scripts/check-pr-results.mjs'

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'check-pr-results.mjs')

test('files in the author folder pass, other paths are ignored', () => {
  const r = checkPrResults(['data/results/alice/acct-a/run1.json', 'README.md', 'data/pricing.json'], 'alice')
  assert.equal(r.ok, true)
  assert.deepEqual(r.checked, ['data/results/alice/acct-a/run1.json'])
})

test('login comparison ignores case', () => {
  assert.equal(checkPrResults(['data/results/Alice/acct-a/run1.json'], 'aLiCe').ok, true)
})

test('a file in another person folder fails', () => {
  const r = checkPrResults(['data/results/alice/acct-a/run1.json', 'data/results/bob/acct-b/run2.json'], 'alice')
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
  assert.equal(checkPrResults(['./data/results/alice/acct/r.json'], 'alice').ok, true)
  assert.equal(checkPrResults(['data\\results\\bob\\acct\\r.json'], 'alice').ok, false)
})

test('maintainers may change any folder, with a note', () => {
  const r = checkPrResults(['data/results/bob/acct-b/run2.json'], 'Owner', { maintainers: ['owner'] })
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
  const ok = spawnSync(process.execPath, [SCRIPT, '--author', 'alice', '--files-from', '-'], { input: 'data/results/alice/a/r.json\r\nsite/x.css\n', encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /OK: 1 changed result file/)
  const bad = spawnSync(process.execPath, [SCRIPT, '--author', 'alice', 'data/results/bob/a/r.json'], { encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /bob/)
  const usage = spawnSync(process.execPath, [SCRIPT, 'data/results/bob/a/r.json'], { encoding: 'utf8' })
  assert.equal(usage.status, 2)
})
