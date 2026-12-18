// The command line: the dry run must start no program and use no allowance.

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(HERE, '..', 'bench', 'cli.mjs')
const FAKE = path.join(HERE, 'fakes', 'fake-claude.mjs')

function runCli(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', d => (out += d))
    child.stderr.on('data', d => (err += d))
    child.on('close', code => resolve({ code, out, err }))
  })
}

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cli-test-'))
  const logFile = path.join(root, 'calls.jsonl')
  const config = path.join(root, 'bench.config.json')
  await writeFile(
    config,
    JSON.stringify({
      submitter: 'tester',
      results_dir: 'results',
      accounts: [
        { id: 'plan-a', adapter: 'claude-code', plan: 'anthropic/pro', command: ['node', FAKE], cells: [{ model: 'm-one', effort: 'high' }, { model: 'm-two' }] },
        { id: 'plan-b', adapter: 'claude-code', plan: 'anthropic/pro', command: ['node', FAKE], unattended: false, filler: 'none', cells: [{ model: 'm-one' }] },
      ],
    }),
  )
  const env = { ...process.env, FAKE_CLAUDE_LOG: logFile, FAKE_CLAUDE_STATE: path.join(root, 'state.json') }
  return { root, logFile, config, env }
}

test('run --dry-run prints the plan, starts no harness and writes nothing', async () => {
  const t = await setup()
  try {
    const r = await runCli(['run', '--all', '--dry-run', '--config', t.config], t.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /plan-a\s+\(adapter claude-code, plan anthropic\/pro\)/)
    assert.match(r.out, /suite tasks\s+6 \(2 cells x 3 tasks x 1\)/)
    assert.match(r.out, /budget \(points\).*weekly 2/)
    assert.match(r.out, /plan-b/)
    assert.match(r.out, /no program was started and no allowance was used/)
    // The fake harness logs every call. A dry run makes none.
    assert.equal(await readFile(t.logFile, 'utf8').catch(() => ''), '')
    assert.deepEqual((await readdir(t.root)).sort(), ['bench.config.json'])
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('run --scheduled --dry-run leaves out an account that is not unattended', async () => {
  const t = await setup()
  try {
    const r = await runCli(['run', '--all', '--scheduled', '--dry-run', '--config', t.config], t.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /account plan-b: not run by the scheduler/)
    assert.doesNotMatch(r.out, /plan-b\s+\(adapter/)
    assert.match(r.out, /plan-a\s+\(adapter/)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('bracket refuses --dry-run, and a run needs an account choice', async () => {
  const t = await setup()
  try {
    let r = await runCli(['bracket', '--account', 'plan-a', '--dry-run', '--config', t.config], t.env)
    assert.equal(r.code, 1)
    assert.match(r.err, /bracket has no dry run/)
    r = await runCli(['run', '--dry-run', '--config', t.config], t.env)
    assert.equal(r.code, 1)
    assert.match(r.err, /say which accounts to run/)
    assert.equal(await readFile(t.logFile, 'utf8').catch(() => ''), '')
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

// ---- real commands against the stand-in harness ----
//
// Each test has its own temporary folder for the lock file and the scratch folders
// (TMPDIR), its own results folder and its own work folder. Nothing is published: the
// results folder is outside the repository.

import { mkdir, utimes, stat, copyFile, chmod } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { acquireLock, infoText } from '../bench/cli.mjs'

const RESET_S = 1798027200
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
  ...over,
})

// One fast account: no waits, one task, no repeated tasks, the meter from the probe only.
const FAST = { idle: { wait_seconds: 0, attempts: 1 }, meter: { settle_seconds: 0, final_wait_seconds: 0 }, budget: { max_units: 1 }, filler: 'none' }
const fastAccount = (id, over = {}) => ({ id, adapter: 'claude-code', plan: 'anthropic/pro', command: ['node', FAKE], config_dir: `cfg-${id}`, cells: [{ model: 'm-one', effort: 'high' }], ...over, meter: { fine_sources: [], ...(over.meter ?? {}) } })

async function setupRun({ accounts = [fastAccount('plan-a')], scenario = { rateLimit: rateLimit() }, top = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cli-run-'))
  const tmp = path.join(root, 'tmp')
  await mkdir(tmp)
  const logFile = path.join(root, 'calls.jsonl')
  const config = path.join(root, 'bench.config.json')
  await writeFile(config, JSON.stringify({ submitter: 'tester', results_dir: 'results', work_dir: 'work', defaults: FAST, accounts, ...top }))
  const state = path.join(root, 'state.json')
  await writeFile(state, JSON.stringify(scenario))
  const env = { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp, FAKE_CLAUDE_LOG: logFile, FAKE_CLAUDE_STATE: state }
  const calls = async () => (await readFile(logFile, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(l => JSON.parse(l))
  const resultFiles = async () => {
    const out = []
    const walk = async d => {
      for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
        if (e.isDirectory()) await walk(path.join(d, e.name))
        else out.push(path.join(d, e.name))
      }
    }
    await walk(path.join(root, 'results'))
    return out.sort()
  }
  return { root, tmp, logFile, config, state, env, calls, resultFiles, lock: path.join(tmp, 'llm-sub-bench.lock') }
}

const posixOnly = { skip: process.platform === 'win32' ? 'the test needs a POSIX shell or POSIX process rules' : false }

test('doctor: paid overage that is switched on is a problem, or a warning when the account accepts it', async () => {
  const on = { rateLimit: rateLimit({ overageStatus: 'allowed', overageDisabledReason: undefined }) }
  let t = await setupRun({ scenario: on })
  try {
    const r = await runCli(['doctor', '--config', t.config], t.env)
    assert.doesNotMatch(r.err + r.out, /ReferenceError|is not defined/)
    assert.match(r.out, /PROBLEM {2}paid overage is switched on: runs will be skipped/)
    assert.match(r.out, /local sessions/, 'the lines after the overage check are printed')
    assert.equal(r.code, 1)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
  t = await setupRun({ scenario: on, accounts: [fastAccount('plan-a', { allow_overage_enabled: true })] })
  try {
    const r = await runCli(['doctor', '--config', t.config], t.env)
    assert.match(r.out, /WARNING {2}paid overage is switched on, and "allow_overage_enabled" accepts that/)
    assert.doesNotMatch(r.out, /PROBLEM/)
    assert.equal(r.code, 0, r.err + r.out)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
  // Overage off: neither line.
  t = await setupRun()
  try {
    const r = await runCli(['doctor', '--config', t.config], t.env)
    assert.equal(r.code, 0, r.err + r.out)
    assert.doesNotMatch(r.out, /overage/)
    assert.match(r.out, /quiet \(no session found on this machine\)/)
    assert.doesNotMatch(r.out, /never min ago/)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('doctor: an account that fails does not hide the accounts after it', async () => {
  const t = await setupRun({ accounts: [fastAccount('plan-a', { command: [path.join(os.tmpdir(), 'no-such-harness-program')] }), fastAccount('plan-b')] })
  try {
    const r = await runCli(['doctor', '--config', t.config], t.env)
    assert.equal(r.code, 1)
    assert.match(r.out, /Account plan-a[\s\S]*PROBLEM[\s\S]*Account plan-b[\s\S]*meter source/)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('doctor: billing that cannot be confirmed is a problem, or a warning when the account accepts it', async () => {
  // The login check of the stand-in names no login method here.
  const scenario = { rateLimit: rateLimit(), auth: { loggedIn: true } }
  let t = await setupRun({ scenario })
  try {
    const r = await runCli(['doctor', '--config', t.config], t.env)
    assert.match(r.out, /billing mode {6}unknown/)
    assert.match(r.out, /PROBLEM {2}the harness cannot confirm that this login bills to the subscription: runs will be skipped.*"allow_billing_unknown": true/)
    assert.equal(r.code, 1)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
  t = await setupRun({ scenario, accounts: [fastAccount('plan-a', { allow_billing_unknown: true })] })
  try {
    const r = await runCli(['doctor', '--config', t.config], t.env)
    assert.match(r.out, /WARNING {2}the harness cannot confirm that this login bills to the subscription, and "allow_billing_unknown" accepts that/)
    assert.equal(r.code, 0, r.err + r.out)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('doctor and the dry run point at example values and at a plan id with no row in data/plans.json', async () => {
  const t = await setupRun({
    top: { submitter: 'your-public-handle' },
    accounts: [fastAccount('plan-a', { plan: 'examplevendor/no-such-plan', cells: [{ model: 'replace-with-model-id' }] }), fastAccount('plan-b')],
  })
  try {
    let r = await runCli(['doctor', '--config', t.config], t.env)
    assert.equal(r.code, 1)
    assert.match(r.out, /PROBLEM {2}submitter is still the example value "your-public-handle"/)
    assert.match(r.out, /PROBLEM {2}cells\[0\]\.model is still the example value "replace-with-model-id": a run does not start this account/)
    assert.match(r.out, /WARNING {2}plan "examplevendor\/no-such-plan" has no row in data\/plans\.json/)
    const before = (await t.calls()).length
    r = await runCli(['run', '--all', '--dry-run', '--config', t.config], t.env)
    assert.equal(r.code, 1, 'a dry run says that a real run would not start')
    assert.match(r.out, /PROBLEM {2}submitter is still the example value/)
    assert.match(r.out, /PROBLEM {2}cells\[0\]\.model is still the example value "replace-with-model-id"/)
    assert.match(r.out, /WARNING {2}plan "examplevendor\/no-such-plan" has no row in data\/plans\.json/)
    assert.equal((await t.calls()).length, before, 'the dry run started no program')
    // A real run refuses before it starts anything.
    r = await runCli(['run', '--all', '--config', t.config], t.env)
    assert.equal(r.code, 1)
    assert.match(r.err, /submitter is still the example value "your-public-handle"\. Replace it in the configuration file before a run/)
    assert.equal((await t.calls()).length, before)
    assert.deepEqual(await t.resultFiles(), [])
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('run: an account with an example value is not started, and the other accounts run', async () => {
  const t = await setupRun({ accounts: [fastAccount('plan-a', { cells: [{ model: 'replace-with-model-id' }] }), fastAccount('plan-b')] })
  try {
    const r = await runCli(['run', '--all', '--config', t.config], t.env)
    assert.equal(r.code, 1)
    assert.match(r.err, /account plan-a: not started\. cells\[0\]\.model is still the example value/)
    const files = await t.resultFiles()
    assert.equal(files.length, 1)
    assert.ok(files[0].includes(`${path.sep}plan-b${path.sep}`))
    // No call of the stand-in used the configuration folder of the first account.
    assert.ok((await t.calls()).every(c => !String(c.env.CLAUDE_CONFIG_DIR ?? '').includes('cfg-plan-a')))
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('the dry run names the real stop rules', async () => {
  const t = await setup()
  try {
    const r = await runCli(['run', '--all', '--dry-run', '--config', t.config], t.env)
    assert.equal(r.code, 0, r.err)
    assert.doesNotMatch(r.out, /steps twice/)
    assert.match(r.out, /they stop at\s+the precision target \(range within 10% of the estimate\), a budget, a cap, readings that fit no single rate, or a meter that looks stale/)
    assert.match(r.out, /a budget is checked after each meter reading \(every 1 task\), so a run can pass it by the work between two readings/)
    assert.match(r.out, /caps\s+150 tasks, 120 minutes/)
    assert.match(r.out, /hard stop\s+any window at 85% used/)
    assert.match(r.out, /stale meter\s+stop when the work is 3 times what earlier runs needed.*no window moved after 30 tasks/)
    assert.match(r.out, /then commit and push after this account|\(not pushed\)/)
    // An account with no repeated tasks says so, with no stop rule for them.
    assert.match(r.out, /plan-b[\s\S]*repeated tasks\s+none/)
    assert.doesNotMatch(r.out, /WARNING|PROBLEM/)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('run: a result file that cannot be written is kept in the fallback folder, and the next account still runs', async () => {
  const t = await setupRun({ accounts: [fastAccount('plan-a'), fastAccount('plan-b')] })
  try {
    // The results folder is a file, so no result can be written there.
    await writeFile(path.join(t.root, 'results'), 'not a folder')
    const r = await runCli(['run', '--all', '--config', t.config], t.env)
    assert.equal(r.code, 1)
    assert.match(r.out, /plan-a: partial/)
    assert.match(r.out, /plan-b: partial/, 'the second account ran after the failed write of the first')
    assert.match(r.err, /account plan-a: the result file could not be written \(/)
    const unsaved = path.join(t.root, 'work', 'llm-sub-bench-unsaved')
    const kept = (await readdir(unsaved)).sort()
    assert.equal(kept.length, 2, 'one file per account, written once')
    for (const name of kept) {
      assert.ok(r.err.includes(path.join(unsaved, name)), 'the message names the file')
      const saved = JSON.parse(await readFile(path.join(unsaved, name), 'utf8'))
      assert.equal(saved.submitter, 'tester')
      assert.ok(saved.events.some(e => e.type === 'unit'), 'the record of the work is in the file')
    }
    assert.match(r.err, /It is outside the results folder and is not published/)
    // The lock is released at the end.
    assert.equal(await stat(t.lock).catch(() => null), null)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('run: writes one valid result per account, publishes after each account, and validate --config checks that folder', async () => {
  // git.publish is on. The results folder is outside the repository, so every publish is
  // refused at its first check and nothing is committed anywhere.
  const t = await setupRun({ accounts: [fastAccount('plan-a'), fastAccount('plan-b')], top: { git: { publish: true } } })
  try {
    const r = await runCli(['run', '--all', '--config', t.config], t.env)
    const notPublished = r.out.match(/NOT PUBLISHED: result files are outside the repository/g) ?? []
    assert.equal(notPublished.length, 2, `one publish per account:\n${r.out}`)
    assert.match(r.out, /wrote [\s\S]*plan-a[\s\S]*NOT PUBLISHED[\s\S]*account plan-b: start/, 'the publish of the first account comes before the second account starts')
    assert.equal(r.code, 1, 'a failed publish shows in the exit code')
    const files = await t.resultFiles()
    assert.equal(files.length, 2)

    // --no-publish: no publish is tried.
    const again = await runCli(['run', '--account', 'plan-a', '--no-publish', '--config', t.config], t.env)
    assert.doesNotMatch(again.out, /PUBLISHED/)

    // validate with --config reads the results folder of that configuration.
    let v = await runCli(['validate', '--config', t.config], t.env)
    assert.equal(v.code, 0, v.err + v.out)
    const n = Number(v.out.match(/and (\d+) result file/)[1])
    const plain = await runCli(['validate'], t.env)
    assert.equal(plain.code, 0, plain.err + plain.out)
    const base = Number(plain.out.match(/and (\d+) result file/)[1])
    assert.equal(n - base, (await t.resultFiles()).length, 'the files of the configured folder were checked on top of data/results')

    // A file under another account, a file with private data and a broken file are found there.
    const all = await t.resultFiles()
    const good = JSON.parse(await readFile(all[0], 'utf8'))
    await copyFile(all[0], path.join(t.root, 'results', 'tester', 'plan-b', path.basename(all[0])))
    await writeFile(path.join(t.root, 'results', 'tester', 'plan-a', 'broken-file.json'), '{ not json')
    const leaky = { ...good, run_id: `${good.run_id}-x`, status_detail: 'see /home/someone/.tool' }
    await writeFile(path.join(t.root, 'results', 'tester', 'plan-a', `${leaky.run_id}.json`), JSON.stringify(leaky))
    v = await runCli(['validate', '--config', t.config], t.env)
    assert.equal(v.code, 1)
    assert.match(v.err, /plan-b.*: expected at .*plan-a/)
    assert.match(v.err, /run_id is also used by/)
    assert.match(v.err, /broken-file\.json: not valid JSON/)
    assert.match(v.err, /looks like a home directory path/)
    // Without --config the same command does not look there.
    assert.equal((await runCli(['validate'], t.env)).code, 0)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('run: a second run is refused while the lock of a live run is there, and a lock left behind is removed', posixOnly, async () => {
  const t = await setupRun()
  try {
    // This test process is alive, so its number stands for a run that is active.
    await writeFile(t.lock, JSON.stringify({ pid: process.pid, started_at: '2026-12-20T03:00:00Z' }))
    let r = await runCli(['run', '--all', '--config', t.config], t.env)
    assert.equal(r.code, 1)
    assert.match(r.err, new RegExp(`another benchmark run is active \\(process ${process.pid}, started 2026-12-20T03:00:00Z\\)`))
    assert.deepEqual(await t.calls(), [], 'no harness was started')
    assert.ok(await stat(t.lock), 'the lock of the other run is left alone')

    // A lock whose process is gone does not block the run.
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    await writeFile(t.lock, JSON.stringify({ pid: gone, started_at: '2026-12-20T03:00:00Z' }))
    r = await runCli(['run', '--all', '--config', t.config], t.env)
    assert.equal(r.code, 0, r.err + r.out)
    assert.match(r.out, /removed a lock that an earlier run left behind \(process \d+ is gone\)/)
    assert.equal((await t.resultFiles()).length, 1)
    assert.equal(await stat(t.lock).catch(() => null), null, 'the lock is released after the run')
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('acquireLock: exactly one of several starts at the same moment gets the lock', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cli-lock-'))
  try {
    const file = path.join(dir, 'x.lock')
    const tries = await Promise.allSettled(Array.from({ length: 12 }, () => acquireLock(file)))
    assert.equal(tries.filter(x => x.status === 'fulfilled').length, 1)
    for (const x of tries.filter(y => y.status === 'rejected')) assert.match(x.reason.message, /another benchmark run is (active|starting)/)
    const body = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(body.pid, process.pid)
    assert.match(body.started_at, /^\d{4}-\d\d-\d\dT/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('acquireLock: a lock is stale only when its process is gone or the file is older than 36 hours', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cli-lock-'))
  const hoursAgo = h => new Date(Date.now() - h * 3600_000)
  const gone = spawnSync(process.execPath, ['-e', '']).pid
  try {
    const file = path.join(dir, 'x.lock')
    const said = []
    const log = m => said.push(m)

    // A live process, 13 hours old: still held. (A fixed expiry of 12 hours would free it.)
    await writeFile(file, JSON.stringify({ pid: process.pid, started_at: 'x' }))
    await utimes(file, hoursAgo(13), hoursAgo(13))
    await assert.rejects(acquireLock(file, { log }), /another benchmark run is active/)
    // The same lock after 37 hours: taken as left behind.
    await utimes(file, hoursAgo(37), hoursAgo(37))
    let lock = await acquireLock(file, { log })
    assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, process.pid)
    assert.match(said.join('\n'), /removed a lock that an earlier run left behind \(process \d+, older than 36 hours\)/)
    assert.equal(lock.file, file)

    // A process that is gone: free at once, whatever the age. Both file formats.
    for (const body of [JSON.stringify({ pid: gone, started_at: '2026-12-20T03:00:00Z' }), String(gone)]) {
      await writeFile(file, body)
      lock = await acquireLock(file, { log })
      assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, process.pid)
    }
    assert.match(said.join('\n'), /is gone/)

    // A file with no process number: a run may be writing it right now. After a minute it
    // is taken as left behind.
    await writeFile(file, '')
    await assert.rejects(acquireLock(file, { log }), /another benchmark run is starting/)
    await utimes(file, hoursAgo(1), hoursAgo(1))
    await acquireLock(file, { log })

    // A folder that does not exist gives a plain error, not a lock.
    await assert.rejects(acquireLock(path.join(dir, 'none', 'x.lock')), /cannot create the lock file/)
    // No leftover files from the removals.
    assert.deepEqual(await readdir(dir), ['x.lock'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sample and bracket check their options before anything starts', async () => {
  const t = await setupRun()
  try {
    const bad = async (args, re) => {
      const r = await runCli([...args, '--config', t.config], t.env)
      assert.equal(r.code, 1, args.join(' '))
      assert.match(r.err, re, args.join(' '))
    }
    await bad(['sample', '--account', 'plan-a', '--every', '1m'], /--every must be a number, 1 or more \(got "1m"\)/)
    await bad(['sample', '--account', 'plan-a', '--every', '0'], /--every must be a number, 1 or more/)
    await bad(['sample', '--account', 'plan-a', '--count', '0'], /--count must be a whole number, 1 or more/)
    await bad(['sample', '--account', 'plan-a', '--count', '2.5'], /--count must be a whole number/)
    await bad(['sample', '--account', 'plan-a', '--count=-3'], /--count must be a whole number/)
    await bad(['sample'], /sample needs --account/)
    await bad(['bracket', '--account', 'plan-a', '--wait-minutes', 'soon'], /--wait-minutes must be a number/)
    await bad(['bracket', '--account', 'plan-a', '--model', 'not a model'], /--model must be a short id/)
    await bad(['bracket', '--account', 'plan-a', '--task', 'no-such-task'], /--task must be one of/)
    await bad(['bracket'], /bracket needs --account/)
    assert.deepEqual(await t.calls(), [], 'no harness was started by any of these')
    // A good sample reads the meter the given number of times.
    const r = await runCli(['sample', '--account', 'plan-a', '--count', '1', '--every', '1', '--config', t.config], t.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /Reading the meter of plan-a 1 times/)
    assert.match(r.out, /weekly=10/)
  } finally {
    await rm(t.root, { recursive: true, force: true })
  }
})

test('infoText prints a nested value as JSON', () => {
  assert.equal(infoText('text'), 'text')
  assert.equal(infoText(3), '3')
  assert.equal(infoText(true), 'true')
  assert.equal(infoText(null), 'null')
  assert.equal(infoText({ a: 1, b: ['x'] }), '{"a":1,"b":["x"]}')
  assert.equal(infoText(['x', 'y']), '["x","y"]')
  assert.notEqual(infoText({ a: 1 }), '[object Object]')
})

// ---- the cron scripts ----

test('install-cron.sh writes the PATH of the installing user into the crontab line', posixOnly, async () => {
  const repo = path.resolve(HERE, '..')
  const install = path.join(repo, 'scripts', 'unix', 'install-cron.sh')
  const runner = path.join(repo, 'scripts', 'unix', 'run-bench.sh')
  for (const f of [install, runner]) {
    const syntax = spawnSync('sh', ['-n', f], { encoding: 'utf8' })
    assert.equal(syntax.status, 0, syntax.stderr)
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cli-cron-'))
  try {
    // A stand-in for crontab: the table is a file. It reads all of its input first, as the
    // real program does.
    const bin = path.join(dir, 'bin')
    const tools = path.join(dir, 'my tools')
    await mkdir(bin)
    await mkdir(tools)
    const table = path.join(dir, 'table')
    await writeFile(path.join(bin, 'crontab'), '#!/bin/sh\nif [ "$1" = "-l" ]; then [ -f "$FAKE_CRONTAB" ] && cat "$FAKE_CRONTAB"; exit 0; fi\nif [ "$1" = "-" ]; then new=$(cat); printf \'%s\\n\' "$new" > "$FAKE_CRONTAB"; exit 0; fi\nexit 2\n')
    await chmod(path.join(bin, 'crontab'), 0o755)
    await writeFile(table, '5 4 * * 1 echo other-job\n')
    const nodeDir = path.dirname(process.execPath)
    const env = { ...process.env, FAKE_CRONTAB: table, PATH: [bin, tools, 'relative/bin', '', nodeDir, '/opt/has%percent', '/usr/bin', '/bin'].join(':') }
    if (/[^A-Za-z0-9_./-]/.test(repo) || /[^A-Za-z0-9_./-]/.test(process.execPath)) return // the script refuses such paths by design

    let r = spawnSync('sh', [install, '2', '04:05', repo], { env, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const lines = (await readFile(table, 'utf8')).split('\n').filter(Boolean)
    assert.equal(lines.length, 2)
    assert.equal(lines[0], '5 4 * * 1 echo other-job', 'other jobs stay')
    const job = lines[1]
    const expectedPath = [...new Set([bin, nodeDir, '/usr/bin', '/bin'])].join(':')
    // On systems where `node` is a symlink (e.g. /usr/bin/node -> /usr/bin/node-24),
    // install-cron.sh records `command -v node` rather than the resolved binary path.
    const foundNode = spawnSync('sh', ['-c', 'command -v node'], { env, encoding: 'utf8' }).stdout.trim() || process.execPath
    assert.ok(job.startsWith(`5 4 * * 2 PATH=${expectedPath} NODE_BIN=${foundNode} /bin/sh ${runner} ${repo} `), job)
    assert.ok(!job.includes('my tools') && !job.includes('relative/bin') && !job.includes('%'), 'entries that cannot be written safely are left out')
    assert.match(r.stderr, /left out of the job's PATH \(space or unusual character\): .*my tools/)
    assert.match(r.stdout, /Run this script again after you install a harness program in a new folder/)

    // A second install replaces the line. It does not add one.
    r = spawnSync('sh', [install, '0', '03:17', repo], { env, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal((await readFile(table, 'utf8')).split('\n').filter(l => l.includes('run-bench.sh')).length, 1)

    r = spawnSync('sh', [install, '--remove'], { env, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual((await readFile(table, 'utf8')).split('\n').filter(Boolean), ['5 4 * * 1 echo other-job'])

    // A crontab program that fails is reported.
    await writeFile(path.join(bin, 'crontab'), '#!/bin/sh\nif [ "$1" = "-l" ]; then exit 0; fi\ncat > /dev/null\nexit 1\n')
    r = spawnSync('sh', [install, '0', '03:17', repo], { env, encoding: 'utf8' })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /crontab did not accept the new table/)
    // Bad arguments.
    assert.equal(spawnSync('sh', [install, '9', '03:17', repo], { env, encoding: 'utf8' }).status, 2)
    assert.equal(spawnSync('sh', [install, '0', '3:17pm', repo], { env, encoding: 'utf8' }).status, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---- a result that did not pass the checks ----

test('keepUnsaved: a result that failed the checks is kept outside the results folder, and the message says where', async () => {
  const { keepUnsaved } = await import('../bench/cli.mjs')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cli-keep-'))
  const said = []
  const realError = console.error
  console.error = (...a) => said.push(a.join(' '))
  try {
    const result = { run_id: '20261220T030000Z-plan-a', status: 'partial', account: { id: 'plan-a' }, events: [{ type: 'unit' }] }
    const file = await keepUnsaved({ work_dir: dir }, result, 'account plan-a: the result did not pass the checks.')
    assert.ok(file.startsWith(path.join(dir, 'llm-sub-bench-unsaved') + path.sep))
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), result)
    assert.ok(said.some(l => l.includes('the result did not pass the checks')))
    assert.ok(said.some(l => l.includes(file) && /not published/.test(l)))
    // No folder can be made (work_dir is a file): the record goes to the output instead.
    said.length = 0
    await writeFile(path.join(dir, 'file'), 'x')
    const none = await keepUnsaved({ work_dir: path.join(dir, 'file') }, result, 'why')
    assert.equal(none, null)
    assert.ok(said.some(l => l.includes('No file could be written')))
    assert.ok(said.some(l => l === JSON.stringify(result)), 'the record is printed as one line of JSON')
  } finally {
    console.error = realError
    await rm(dir, { recursive: true, force: true })
  }
})

// ---- the Windows scripts ----
//
// These are checks of the text of the scripts. Nobody has run the scripts on Windows for
// this project, and this machine has no PowerShell.

test('the Windows scripts use the account id rule of the schema, a time limit above one account, and a console program', async () => {
  const { ACCOUNT_ID_RE } = await import('../shared/schema.mjs')
  const dir = path.resolve(HERE, '..', 'scripts', 'windows')
  const install = await readFile(path.join(dir, 'Install-BenchTask.ps1'), 'utf8')
  const run = await readFile(path.join(dir, 'Run-Bench.ps1'), 'utf8')
  // The same character rule as ACCOUNT_ID_RE, with the empty value allowed ("no bracket").
  const rule = `[ValidatePattern('^$|${ACCOUNT_ID_RE.source}')]`
  assert.ok(install.includes(rule), 'Install-BenchTask.ps1 -BracketAccount')
  assert.ok(run.includes(rule), 'Run-Bench.ps1 -BracketAccount')
  assert.doesNotMatch(install, /New-TimeSpan -Hours 6\b/)
  assert.match(install, /\[int\]\$TimeLimitHours = 24/)
  assert.match(install, /-ExecutionTimeLimit \(New-TimeSpan -Hours \$TimeLimitHours\)/)
  // A host that is not a console (the ISE) is not registered as the program of the task.
  assert.match(install, /-notcontains \$shellName/)
  assert.match(install, /Get-Command \$wanted -CommandType Application/)
  // A repository path that ends in a backslash does not sit right before the closing quote.
  assert.match(install, /\$repoArg = if \(\$repo\.EndsWith\('\\'\)\) \{ "\$repo\." \} else \{ \$repo \}/)
  assert.match(install, /-RepoPath "\{1\}"' -f \$runner, \$repoArg/)
  assert.match(install, /Not tested on Windows/)
})
