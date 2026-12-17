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
