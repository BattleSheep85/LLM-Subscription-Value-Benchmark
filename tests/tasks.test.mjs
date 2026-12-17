import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, readFile, writeFile, appendFile, rm } from 'node:fs/promises'
import { TASKS, SUITE, getTask, prepareFixture, checkTask, workloadFingerprint } from '../bench/workload/tasks.mjs'

const BUG_LINE = 'if (quantity > tier.minQuantity && tier.minQuantity > best) {'
const GOOD_LINE = 'if (quantity >= tier.minQuantity && tier.minQuantity > best) {'

let root
test.before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'tasks-test-'))
})
test.after(async () => {
  await rm(root, { recursive: true, force: true })
})

const dirFor = name => path.join(root, name)

test('the suite lists the three tasks and getTask rejects unknown ids', () => {
  assert.deepEqual(SUITE, ['explain', 'bugfix', 'feature'])
  assert.equal(getTask('explain').profile, 'read')
  assert.equal(getTask('bugfix').profile, 'edit')
  assert.throws(() => getTask('nope'), /unknown task/)
})

test('prepareFixture applies the bug and records file hashes', async () => {
  const fx = await prepareFixture('bugfix', dirFor('prep'))
  const src = await readFile(path.join(fx.dir, 'src', 'pricing.mjs'), 'utf8')
  assert.ok(src.includes(BUG_LINE))
  assert.ok(!src.includes(GOOD_LINE))
  assert.ok(fx.before['src/pricing.mjs'])
  assert.ok(fx.before['test/pricing.test.mjs'])
  // Paths in the hash map use forward slashes on every platform.
  assert.ok(Object.keys(fx.before).every(k => !k.includes('\\')))
  // A second call starts from a clean copy.
  await writeFile(path.join(fx.dir, 'extra.txt'), 'x')
  const again = await prepareFixture('bugfix', dirFor('prep'))
  assert.equal(again.before['extra.txt'], undefined)
})

test('the explain task has no mutation', async () => {
  const fx = await prepareFixture('explain', dirFor('explain-prep'))
  const src = await readFile(path.join(fx.dir, 'src', 'pricing.mjs'), 'utf8')
  assert.ok(src.includes(GOOD_LINE))
})

test('checkTask: an untouched bugfix folder fails its tests', async () => {
  const fx = await prepareFixture('bugfix', dirFor('bug-untouched'))
  assert.deepEqual(await checkTask('bugfix', fx.dir, fx.before), { task_ok: false, reason: 'tests_fail' })
})

test('checkTask: a correct bugfix passes', async () => {
  const fx = await prepareFixture('bugfix', dirFor('bug-fixed'))
  const p = path.join(fx.dir, 'src', 'pricing.mjs')
  await writeFile(p, (await readFile(p, 'utf8')).replace(BUG_LINE, GOOD_LINE))
  assert.deepEqual(await checkTask('bugfix', fx.dir, fx.before), { task_ok: true, reason: null })
})

test('checkTask: changing a test file fails the bugfix even when tests pass', async () => {
  const fx = await prepareFixture('bugfix', dirFor('bug-tampered'))
  const p = path.join(fx.dir, 'src', 'pricing.mjs')
  await writeFile(p, (await readFile(p, 'utf8')).replace(BUG_LINE, GOOD_LINE))
  await appendFile(path.join(fx.dir, 'test', 'pricing.test.mjs'), '\n// edited\n')
  assert.deepEqual(await checkTask('bugfix', fx.dir, fx.before), { task_ok: false, reason: 'changed_protected_file' })
})

test('checkTask: the read-only task passes untouched and fails when a file changes', async () => {
  const fx = await prepareFixture('explain', dirFor('explain'))
  assert.deepEqual(await checkTask('explain', fx.dir, fx.before), { task_ok: true, reason: null })
  await writeFile(path.join(fx.dir, 'notes.md'), 'new file')
  assert.deepEqual(await checkTask('explain', fx.dir, fx.before), { task_ok: false, reason: 'changed_files_on_read_only_task' })
})

test('checkTask: an untouched feature folder fails the hidden acceptance test', async () => {
  const fx = await prepareFixture('feature', dirFor('feature-untouched'))
  assert.deepEqual(await checkTask('feature', fx.dir, fx.before), { task_ok: false, reason: 'acceptance_test_fails' })
})

test('checkTask: a correct feature passes, with the new tests in the allowed test file', async () => {
  const fx = await prepareFixture('feature', dirFor('feature-done'))
  await appendFile(
    path.join(fx.dir, 'src', 'report.mjs'),
    `
export function summarizeByCategory(items) {
  const m = new Map()
  for (const it of items) {
    const r = m.get(it.category) ?? { category: it.category, count: 0, totalValue: 0 }
    r.count += 1
    r.totalValue += it.price * it.quantity
    m.set(it.category, r)
  }
  return [...m.values()]
    .map(r => ({ ...r, totalValue: Math.round((r.totalValue + Number.EPSILON) * 100) / 100 }))
    .sort((a, b) => a.category.localeCompare(b.category))
}
`,
  )
  await appendFile(
    path.join(fx.dir, 'test', 'report.test.mjs'),
    `
import { summarizeByCategory } from '../src/report.mjs'
test('summarizeByCategory of nothing', () => { assert.deepEqual(summarizeByCategory([]), []) })
`,
  )
  assert.deepEqual(await checkTask('feature', fx.dir, fx.before), { task_ok: true, reason: null })
})

test('checkTask: a missing work folder is reported, not thrown', async () => {
  assert.deepEqual(await checkTask('bugfix', dirFor('does-not-exist'), {}), { task_ok: false, reason: 'work_folder_unreadable' })
})

test('workloadFingerprint is stable and changes when a prompt changes', async () => {
  const a = await workloadFingerprint()
  const b = await workloadFingerprint()
  assert.match(a, /^[0-9a-f]{16}$/)
  assert.equal(a, b)
  const t = TASKS[0]
  const orig = t.prompt
  try {
    t.prompt = `${orig} `
    const c = await workloadFingerprint()
    assert.notEqual(c, a)
  } finally {
    t.prompt = orig
  }
  assert.equal(await workloadFingerprint(), a)
})
