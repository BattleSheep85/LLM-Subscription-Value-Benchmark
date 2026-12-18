// Process helpers: the time limit has an end, a stopped benchmark stops its children, and
// arguments for cmd.exe are quoted or refused.
//
// The small programs below are written to a temporary folder. No vendor program runs.
// The tests that need process groups and signals do not run on Windows. Nobody has run the
// Windows code paths of bench/proc.mjs for this project.

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { runCommand, quoteForCmd, spawnSpec, stopAllChildren, isWindows, sleep } from '../bench/proc.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROC_URL = pathToFileURL(path.join(HERE, '..', 'bench', 'proc.mjs')).href
const posixOnly = { skip: isWindows ? 'needs POSIX process groups and signals' : false }

const alive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await sleep(25)
  }
  return null
}

const readPid = async file => {
  try {
    const n = Number((await readFile(file, 'utf8')).trim())
    return Number.isInteger(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

// A program that starts a second program in its own session. The second one inherits the
// output pipes and stays for 60 seconds. The first one then waits (mode "hang") or ends at
// once (mode "exit").
const PARENT = `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const [pidFile, mode] = process.argv.slice(2)
const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })
g.unref()
writeFileSync(pidFile, String(g.pid))
process.stdout.write('started\\n')
if (mode === 'hang') setInterval(() => {}, 1000)
`

test('a time limit ends the call even when a detached descendant keeps the output pipes open', posixOnly, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'proc-test-'))
  const pidFile = path.join(dir, 'grandchild.pid')
  let grandchild = null
  try {
    await writeFile(path.join(dir, 'parent.mjs'), PARENT)
    const t0 = Date.now()
    const r = await runCommand(process.execPath, [path.join(dir, 'parent.mjs'), pidFile, 'hang'], { timeoutMs: 400, killGraceMs: 300, exitDrainMs: 300 })
    const took = Date.now() - t0
    grandchild = await readPid(pidFile)
    assert.equal(r.timedOut, true)
    assert.ok(took < 5000, `the call took ${took} ms`)
    assert.match(r.stdout, /started/)
    assert.equal(r.spawnError, null)
    // The descendant left the process group, so the kill of the group did not reach it.
    // That is the case the grace timer is for.
    assert.ok(grandchild && alive(grandchild), 'the detached descendant is still there, and the call returned anyway')
  } finally {
    if (grandchild) try { process.kill(grandchild, 'SIGKILL') } catch { /* gone */ }
    await rm(dir, { recursive: true, force: true })
  }
})

test('a program that ended is not waited for without limit when a descendant holds the pipes', posixOnly, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'proc-test-'))
  const pidFile = path.join(dir, 'grandchild.pid')
  let grandchild = null
  try {
    await writeFile(path.join(dir, 'parent.mjs'), PARENT)
    const t0 = Date.now()
    const r = await runCommand(process.execPath, [path.join(dir, 'parent.mjs'), pidFile, 'exit'], { timeoutMs: 30_000, exitDrainMs: 300 })
    const took = Date.now() - t0
    grandchild = await readPid(pidFile)
    assert.equal(r.timedOut, false)
    assert.equal(r.code, 0)
    assert.match(r.stdout, /started/)
    assert.ok(took < 5000, `the call took ${took} ms`)
  } finally {
    if (grandchild) try { process.kill(grandchild, 'SIGKILL') } catch { /* gone */ }
    await rm(dir, { recursive: true, force: true })
  }
})

test('an ordinary command still returns its output, exit code and input', async () => {
  const r = await runCommand(process.execPath, ['-e', 'process.stdin.on("data", d => process.stdout.write(String(d).toUpperCase())); process.stdin.on("end", () => { process.stderr.write("done"); process.exit(3) })'], { input: 'hello' })
  assert.equal(r.code, 3)
  assert.equal(r.stdout, 'HELLO')
  assert.equal(r.stderr, 'done')
  assert.equal(r.timedOut, false)
  const lines = []
  const r2 = await runCommand(process.execPath, ['-e', 'console.log("a"); console.log("b")'], { onStdoutLine: l => lines.push(l) })
  assert.equal(r2.code, 0)
  assert.deepEqual(lines, ['a', 'b'])
  const r3 = await runCommand(path.join(os.tmpdir(), 'no-such-program-here'), [])
  assert.ok(r3.spawnError)
})

// A stand-in for a harness: it records its process number, and after a wait it writes a
// marker file. The marker shows that it went on working.
const WORKER = `
import { writeFileSync } from 'node:fs'
const [pidFile, markerFile] = process.argv.slice(2)
writeFileSync(pidFile, String(process.pid))
setTimeout(() => { writeFileSync(markerFile, 'still ran') }, 1500)
setInterval(() => {}, 1000)
`

// A stand-in for the benchmark: it runs the worker through runCommand.
const DRIVER = `
import { runCommand } from ${JSON.stringify(PROC_URL)}
const [worker, pidFile, markerFile, mode] = process.argv.slice(2)
runCommand(process.execPath, [worker, pidFile, markerFile], { timeoutMs: 60000 })
if (mode === 'exit') setTimeout(() => process.exit(7), 600)
`

async function stoppedDriver(how) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'proc-test-'))
  const pidFile = path.join(dir, 'worker.pid')
  const marker = path.join(dir, 'marker')
  let worker = null
  try {
    await writeFile(path.join(dir, 'worker.mjs'), WORKER)
    await writeFile(path.join(dir, 'driver.mjs'), DRIVER)
    const driver = spawn(process.execPath, [path.join(dir, 'driver.mjs'), path.join(dir, 'worker.mjs'), pidFile, marker, how === 'exit' ? 'exit' : 'wait'], { stdio: 'ignore' })
    const ended = new Promise(resolve => driver.on('exit', (code, signal) => resolve({ code, signal })))
    worker = await waitFor(() => readPid(pidFile))
    assert.ok(worker, 'the worker started')
    if (how !== 'exit') driver.kill(how)
    const end = await ended
    const gone = await waitFor(() => !alive(worker), 3000)
    // Wait past the moment at which a surviving worker would write its marker.
    await sleep(1800)
    return { end, gone: !!gone, marker: existsSync(marker) }
  } finally {
    if (worker) try { process.kill(worker, 'SIGKILL') } catch { /* gone */ }
    await rm(dir, { recursive: true, force: true })
  }
}

for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) {
  test(`${signal} to the benchmark stops the running harness and its work`, posixOnly, async () => {
    const r = await stoppedDriver(signal)
    assert.equal(r.gone, true, 'the worker process is gone')
    assert.equal(r.marker, false, 'the worker did not go on working')
    assert.equal(r.end.code, code)
  })
}

test('an exit of the benchmark stops the running harness too', posixOnly, async () => {
  const r = await stoppedDriver('exit')
  assert.equal(r.end.code, 7)
  assert.equal(r.gone, true)
  assert.equal(r.marker, false)
})

test('importing the helpers alone installs no signal handler', async () => {
  const r = await runCommand(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(PROC_URL)}); console.log(process.listenerCount('SIGTERM') + process.listenerCount('SIGINT') + process.listenerCount('SIGHUP'))`])
  assert.equal(r.stdout.trim(), '0', r.stderr)
  assert.equal(typeof stopAllChildren, 'function')
  stopAllChildren() // nothing runs: no effect
})

test('quoteForCmd: plain arguments pass, arguments with spaces are quoted', () => {
  assert.equal(quoteForCmd('--model'), '--model')
  assert.equal(quoteForCmd('C:\\tools\\x.cmd'), 'C:\\tools\\x.cmd')
  assert.equal(quoteForCmd(''), '""')
  assert.equal(quoteForCmd('C:\\Program Files\\tool\\x.cmd'), '"C:\\Program Files\\tool\\x.cmd"')
  assert.equal(quoteForCmd('a b&c'), '"a b&c"')
  assert.equal(quoteForCmd('a&b'), '"a&b"')
  assert.equal(quoteForCmd('dir with space\\'), '"dir with space\\\\"')
  // An option of the form key="value" is in real use and must pass.
  assert.equal(quoteForCmd('reasoning_effort="high"'), '"reasoning_effort=\\"high\\""')
})

test('quoteForCmd: an inner quote cannot move an operator outside the quotes of cmd.exe', () => {
  // Each of these would run a second command, or change the quoting of later arguments.
  for (const arg of ['key="a&b"', 'a"&calc&"b', 'x"|more"', 'a"<in"', 'a">out"', 'a"^b"', 'a"(b)"', 'a"b', '"', 'a\\"&b']) {
    assert.throws(() => quoteForCmd(arg), /cannot be passed safely through cmd\.exe/, arg)
  }
  // Text that cmd.exe would expand is refused in every position.
  for (const arg of ['100%', '%PATH%', 'a!b', 'a\nb', 'a\rb']) {
    assert.throws(() => quoteForCmd(arg), /cannot be passed safely/, arg)
  }
})

test('quoteForCmd: what cmd.exe sees outside quotes never holds an operator', () => {
  // The same walk that cmd.exe does: every quote character switches the state.
  const outside = quoted => {
    let inQ = false
    let out = ''
    for (const ch of quoted) {
      if (ch === '"') inQ = !inQ
      else if (!inQ) out += ch
    }
    return { out, balanced: !inQ }
  }
  const parts = ['a', ' ', '"', '&', '|', '<', '>', '^', '(', ')', '=', '\\', ',', ';']
  let passed = 0
  for (const a of parts) for (const b of parts) for (const c of parts) for (const d of parts) {
    const arg = a + b + c + d
    let q
    try {
      q = quoteForCmd(arg)
    } catch {
      continue
    }
    passed++
    const seen = outside(q)
    assert.ok(seen.balanced, `${JSON.stringify(arg)} -> ${q}`)
    assert.ok(!/[&|<>^()]/.test(seen.out), `${JSON.stringify(arg)} -> ${q}`)
    // An argument without an inner quote is inside quotes as a whole.
    if (!arg.includes('"') && /[\s,;=&|<>^()]/.test(arg)) assert.equal(seen.out, '', `${JSON.stringify(arg)} -> ${q}`)
  }
  assert.ok(passed > 1000)
})

test('spawnSpec: a program that is not a .cmd or .bat file never goes through a shell', () => {
  const spec = spawnSpec(process.execPath, ['a b', 'c&d'])
  assert.equal(spec.file, process.execPath)
  assert.deepEqual(spec.args, ['a b', 'c&d'])
})
