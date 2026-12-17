import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/simulate.mjs', import.meta.url))

test('the simulation script runs a short campaign and prints one row per model', async () => {
  const { stdout } = await run(process.execPath, [script, '--reps', '1', '--weeks', '3', '--seed', '11'], { timeout: 120_000 })
  const lines = stdout.trim().split('\n')
  assert.match(lines[0], /^1 campaigns of 3 weekly runs, display step 1, no change of allowance$/)
  assert.match(lines[1], /^run statuses: /)
  const rows = lines.slice(3).map(l => l.trim().split(/\s+/))
  assert.deepEqual(rows.map(r => r[0]).sort(), ['sim-large', 'sim-small'])
  for (const r of rows) {
    assert.equal(r.length, 11)
    assert.ok(Number(r[1]) > 0, 'the true figure is printed')
  }
})

test('the simulation script gives the same output for the same seed', async () => {
  const args = [script, '--reps', '1', '--weeks', '2', '--seed', '5', '--change-at', '1', '--factor', '2']
  const a = await run(process.execPath, args, { timeout: 120_000 })
  const b = await run(process.execPath, args, { timeout: 120_000 })
  assert.equal(a.stdout, b.stdout)
  assert.match(a.stdout, /rates times 2 from run 1 on/)
})

test('the simulation script analyses saved campaigns again with --from', async () => {
  const os = await import('node:os')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-dump-'))
  try {
    const args = ['--reps', '1', '--weeks', '2', '--seed', '3']
    const a = await run(process.execPath, [script, ...args, '--dump', dir], { timeout: 120_000 })
    assert.ok(fs.existsSync(path.join(dir, 'campaign-0.json')))
    const b = await run(process.execPath, [script, ...args, '--from', dir], { timeout: 120_000 })
    // The same runs give the same figures. Only the run statuses line can differ in order.
    assert.deepEqual(a.stdout.split('\n').slice(2), b.stdout.split('\n').slice(2))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the simulation script refuses a bad option', async () => {
  await assert.rejects(run(process.execPath, [script, '--rates', 'x,1']), e => e.code === 2 && /--rates/.test(e.stderr))
  await assert.rejects(run(process.execPath, [script, '--reps', '0']), e => e.code === 2 && /--reps/.test(e.stderr))
})
