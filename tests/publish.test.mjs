// Result files: where they go, what happens when a write fails, and how they are published.
//
// The git tests use a local bare repository as the remote. Nothing leaves this machine, and
// the git settings of the user are not read.

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { resultPath, writeResult, saveResult, writeUnsaved, unsavedDir, untrackedResults, publish } from '../bench/publish.mjs'
import { runBracket } from '../bench/bracket.mjs'
import { normalizeConfig } from '../bench/config.mjs'
import { validateResult } from '../shared/schema.mjs'
import { createSimAdapter, simWorkload, fakeClock } from './fakes/sim-adapter.mjs'

// Git must not read the settings of the person who runs the tests (a signing program, for
// example), and it must have an identity for its commits.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test Runner',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test Runner',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_TERMINAL_PROMPT: '0',
})

const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0
const gitOnly = { skip: hasGit ? false : 'git is not installed' }

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

// A small valid result: a run that stopped at the login check. No allowance, no network.
async function makeResult(id = 'acct-a', startIso = '2026-12-20T03:00:00Z', submitter = 'tester') {
  const { config, problems } = normalizeConfig({ submitter, accounts: [{ id, adapter: 'sim', plan: 'simvendor/base', cells: [{ model: 'sim-small' }] }] })
  assert.deepEqual(problems, [])
  const clock = fakeClock(startIso)
  const r = await runBracket(config.accounts[0], {
    adapter: createSimAdapter({ probeOk: false }),
    submitter,
    benchVersion: '0.0.0+test',
    task: 'explain',
    surfaceAdapter: 'sim-desktop',
    model: 'sim-small',
    effort: null,
    workload: simWorkload,
    sleep: clock.sleep,
    now: clock.now,
  })
  assert.deepEqual(validateResult(r), [])
  return r
}

// A work checkout on branch main with a bare remote that holds one commit.
async function repoWithRemote() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'publish-test-'))
  const remote = path.join(root, 'remote.git')
  const work = path.join(root, 'work')
  await mkdir(remote)
  await mkdir(work)
  git(remote, 'init', '--bare', '-b', 'main')
  git(work, 'init', '-b', 'main')
  git(work, 'remote', 'add', 'origin', remote)
  await writeFile(path.join(work, 'README.md'), 'test\n')
  await writeFile(path.join(work, '.gitignore'), 'logs/\n')
  git(work, 'add', '.')
  git(work, 'commit', '-m', 'first')
  git(work, 'push', '-u', 'origin', 'main')
  return { root, remote, work, results: path.join(work, 'data', 'results') }
}

const remoteFiles = remote => git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean)

test('resultPath: results_dir, submitter, account id, run id', async () => {
  const r = await makeResult()
  const file = resultPath(path.join('x', 'results'), r)
  assert.equal(file, path.join('x', 'results', 'tester', 'acct-a', `${r.run_id}.json`))
})

test('resultPath refuses every name that would leave the results folder or nest inside it', async () => {
  const base = await makeResult()
  const withAccount = id => ({ ...base, account: { ...base.account, id } })
  for (const id of ['a/../../etc', '../x', '..', 'a..b', 'a/b', 'a\\b', 'a:b', '.hidden', '', 'a b', 'nul', 'x'.repeat(65), 'trailing.', null, 7]) {
    assert.throws(() => resultPath('/tmp/results', withAccount(id)), /cannot build the path of the result file: the account id/, String(id))
  }
  for (const s of ['../x', 'a/b', '..', 'a.b', '', 'con']) {
    assert.throws(() => resultPath('/tmp/results', { ...base, submitter: s }), /cannot build the path of the result file: the submitter/, s)
  }
  for (const id of ['../../x', 'a/b', 'short', '', '.hidden-run-id']) {
    assert.throws(() => resultPath('/tmp/results', { ...base, run_id: id }), /cannot build the path of the result file: the run id/, id)
  }
  assert.throws(() => resultPath('/tmp/results', null), /cannot build the path/)
})

test('writeResult writes below results_dir, and a refused name writes nothing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'publish-test-'))
  try {
    const r = await makeResult()
    const file = await writeResult(path.join(dir, 'results'), r)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), r)
    const bad = { ...r, account: { ...r.account, id: '../../escape' } }
    await assert.rejects(writeResult(path.join(dir, 'results'), bad), /cannot build the path/)
    assert.deepEqual((await readdir(dir)).sort(), ['results'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('saveResult: a failed write keeps the run in the fallback folder and says why', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'publish-test-'))
  try {
    const r = await makeResult()
    // results_dir is a file, so no folder can be made below it.
    const blocked = path.join(dir, 'results')
    await writeFile(blocked, 'not a folder')
    const fallback = unsavedDir(dir)
    assert.equal(fallback, path.join(dir, 'llm-sub-bench-unsaved'))
    const s = await saveResult(blocked, r, { fallbackDir: fallback })
    assert.equal(s.saved, false)
    assert.ok(s.error && s.error.length > 3)
    assert.ok(s.file && s.file.startsWith(fallback + path.sep), s.file)
    assert.deepEqual(JSON.parse(await readFile(s.file, 'utf8')), r)
    // A result with a name that cannot be a path is kept too.
    const odd = await saveResult(path.join(dir, 'ok-results'), { ...r, run_id: '../../x' }, { fallbackDir: fallback })
    assert.equal(odd.saved, false)
    assert.ok(odd.file && path.dirname(odd.file) === fallback)
    assert.ok(!path.basename(odd.file).includes('..'))
    // The good path still works.
    const ok = await saveResult(path.join(dir, 'ok-results'), r, { fallbackDir: fallback })
    assert.equal(ok.saved, true)
    assert.equal(ok.error, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeUnsaved never throws, and two saves of one run do not overwrite each other', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'publish-test-'))
  try {
    const r = await makeResult()
    const a = await writeUnsaved(path.join(dir, 'u'), r)
    await new Promise(res => setTimeout(res, 5))
    const b = await writeUnsaved(path.join(dir, 'u'), r)
    assert.ok(a && b && a !== b)
    // The fallback folder cannot be made: the answer is null, with no exception.
    await writeFile(path.join(dir, 'file'), 'x')
    assert.equal(await writeUnsaved(path.join(dir, 'file', 'u'), r), null)
    assert.equal(unsavedDir(null), path.join(os.tmpdir(), 'llm-sub-bench-unsaved'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('untrackedResults: only valid result files at their own path count', gitOnly, async () => {
  const t = await repoWithRemote()
  try {
    const good = await makeResult('acct-a', '2026-12-20T03:00:00Z')
    const goodFile = await writeResult(t.results, good)
    // Tracked already: not listed.
    const tracked = await makeResult('acct-a', '2026-12-13T03:00:00Z')
    const trackedFile = await writeResult(t.results, tracked)
    git(t.work, 'add', '--', path.relative(t.work, trackedFile))
    git(t.work, 'commit', '-m', 'tracked')
    // A valid result in the folder of another account.
    const moved = await makeResult('acct-b', '2026-12-21T03:00:00Z')
    const wrongPlace = path.join(t.results, 'tester', 'acct-a', `${moved.run_id}.json`)
    await writeFile(wrongPlace, JSON.stringify(moved))
    // Not JSON, and a result with private data in a text field.
    const broken = path.join(t.results, 'tester', 'acct-a', 'broken-file-name.json')
    await writeFile(broken, '{ not json')
    const leaky = { ...(await makeResult('acct-a', '2026-12-22T03:00:00Z')), status_detail: 'could not read /home/someone/.tool/auth.json' }
    const leakyFile = path.join(t.results, 'tester', 'acct-a', `${leaky.run_id}.json`)
    await writeFile(leakyFile, JSON.stringify(leaky))
    assert.notDeepEqual(validateResult(leaky), [])

    const u = await untrackedResults(t.work, t.results)
    assert.deepEqual(u.files, [goodFile])
    assert.deepEqual(u.skipped.sort(), [wrongPlace, broken, leakyFile].sort())
    // A results folder outside the repository gives nothing.
    assert.deepEqual(await untrackedResults(t.work, path.join(t.root, 'elsewhere')), { files: [], skipped: [] })
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('publish pushes the new file and the valid files that an earlier run left unpublished', gitOnly, async () => {
  const t = await repoWithRemote()
  try {
    // An earlier run wrote its file and was stopped before it could publish.
    const earlier = await makeResult('acct-a', '2026-12-13T03:00:00Z')
    const earlierFile = await writeResult(t.results, earlier)
    const leaky = { ...(await makeResult('acct-a', '2026-12-14T03:00:00Z')), status_detail: 'mail someone@example.com' }
    await mkdir(path.join(t.results, 'tester', 'acct-a'), { recursive: true })
    await writeFile(path.join(t.results, 'tester', 'acct-a', `${leaky.run_id}.json`), JSON.stringify(leaky))
    await writeFile(path.join(t.work, 'notes.txt'), 'a file of the owner that is not a result\n')

    const now = await makeResult('acct-a', '2026-12-20T03:00:00Z')
    const nowFile = await writeResult(t.results, now)
    const r = await publish(t.work, [nowFile], { remote: 'origin', branch: 'main', message: 'results: test', resultsDir: t.results, retryWaitMs: 1 })
    assert.equal(r.ok, true, r.detail)
    assert.match(r.detail, /pushed to origin\/main, with 1 result file of earlier runs/)
    const files = remoteFiles(t.remote)
    assert.ok(files.includes(path.relative(t.work, nowFile).split(path.sep).join('/')))
    assert.ok(files.includes(path.relative(t.work, earlierFile).split(path.sep).join('/')))
    // The file with private data and the other file of the owner stay out.
    assert.ok(!files.some(f => f.includes(leaky.run_id)))
    assert.ok(!files.includes('notes.txt'))

    // A second call has nothing new.
    const again = await publish(t.work, [nowFile], { message: 'results: test', resultsDir: t.results, retryWaitMs: 1 })
    assert.deepEqual(again, { ok: true, detail: 'nothing new to publish' })
    // With no file of this run, the earlier files alone are still published.
    const late = await makeResult('acct-a', '2026-12-27T03:00:00Z')
    const lateFile = await writeResult(t.results, late)
    const only = await publish(t.work, [], { message: 'results: test', resultsDir: t.results, retryWaitMs: 1 })
    assert.equal(only.ok, true, only.detail)
    assert.ok(remoteFiles(t.remote).includes(path.relative(t.work, lateFile).split(path.sep).join('/')))
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('publish without resultsDir adds only the files it is given', gitOnly, async () => {
  const t = await repoWithRemote()
  try {
    const earlierFile = await writeResult(t.results, await makeResult('acct-a', '2026-12-13T03:00:00Z'))
    const nowFile = await writeResult(t.results, await makeResult('acct-a', '2026-12-20T03:00:00Z'))
    const r = await publish(t.work, [nowFile], { message: 'results: test', retryWaitMs: 1 })
    assert.equal(r.ok, true, r.detail)
    assert.equal(r.detail, 'pushed to origin/main')
    assert.ok(!remoteFiles(t.remote).includes(path.relative(t.work, earlierFile).split(path.sep).join('/')))
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('publish: when the remote moved, it rebases after the failed push and pushes again', gitOnly, async () => {
  const t = await repoWithRemote()
  try {
    // Another machine pushes first.
    const other = path.join(t.root, 'other')
    git(t.root, 'clone', '-b', 'main', t.remote, other)
    await writeFile(path.join(other, 'other.txt'), 'x\n')
    git(other, 'add', '.')
    git(other, 'commit', '-m', 'other machine')
    git(other, 'push', 'origin', 'main')

    const before = git(t.work, 'rev-parse', 'HEAD')
    const file = await writeResult(t.results, await makeResult())
    const r = await publish(t.work, [file], { message: 'results: test', resultsDir: t.results, retryWaitMs: 1 })
    assert.equal(r.ok, true, r.detail)
    const files = remoteFiles(t.remote)
    assert.ok(files.includes('other.txt'))
    assert.ok(files.includes(path.relative(t.work, file).split(path.sep).join('/')))
    assert.notEqual(git(t.work, 'rev-parse', 'HEAD~1'), before, 'the commit sits on top of the commit of the other machine')
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('publish: a remote that is up to date gets a push with no pull before it', gitOnly, async () => {
  const t = await repoWithRemote()
  try {
    // A pull would fail here: the remote is given by a name that only "push" can use.
    git(t.work, 'remote', 'set-url', 'origin', path.join(t.root, 'missing.git'))
    git(t.work, 'remote', 'set-url', '--push', 'origin', t.remote)
    const file = await writeResult(t.results, await makeResult())
    const r = await publish(t.work, [file], { message: 'results: test', retryWaitMs: 1 })
    assert.equal(r.ok, true, r.detail)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('publish: a push that keeps failing ends with a clear answer, and the commit stays', gitOnly, async () => {
  const t = await repoWithRemote()
  try {
    git(t.work, 'remote', 'set-url', 'origin', path.join(t.root, 'missing.git'))
    const file = await writeResult(t.results, await makeResult())
    const r = await publish(t.work, [file], { message: 'results: test', retryWaitMs: 1 })
    assert.equal(r.ok, false)
    assert.match(r.detail, /push failed after 5 attempts/)
    assert.match(git(t.work, 'log', '--oneline', '-1'), /results: test/)
    assert.equal(git(t.work, 'status', '--porcelain', '--', 'data'), '')
    // The remote is back. The next publish has nothing new to commit, and it still pushes
    // the commit that waited.
    git(t.work, 'remote', 'set-url', 'origin', t.remote)
    const later = await publish(t.work, [file], { message: 'results: test', resultsDir: t.results, retryWaitMs: 1 })
    assert.deepEqual(later, { ok: true, detail: 'pushed to origin/main (commits of an earlier run)' })
    assert.ok(remoteFiles(t.remote).includes(path.relative(t.work, file).split(path.sep).join('/')))
    assert.deepEqual(await publish(t.work, [file], { message: 'results: test', resultsDir: t.results }), { ok: true, detail: 'nothing new to publish' })
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('publish refuses files outside the repository and a checkout on another branch', gitOnly, async () => {
  const t = await repoWithRemote()
  try {
    const outside = await writeResult(path.join(t.root, 'elsewhere'), await makeResult())
    assert.deepEqual(await publish(t.work, [outside], { message: 'm' }), { ok: false, detail: 'result files are outside the repository' })
    git(t.work, 'checkout', '-b', 'side')
    const file = await writeResult(t.results, await makeResult())
    const r = await publish(t.work, [file], { message: 'm', resultsDir: t.results })
    assert.equal(r.ok, false)
    assert.match(r.detail, /branch "side", not "main"/)
    assert.equal(git(t.work, 'status', '--porcelain', '--', 'data').startsWith('??'), true, 'nothing was added')
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})
