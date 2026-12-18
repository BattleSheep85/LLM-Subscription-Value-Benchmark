// Process helpers: find an executable, run it with a time limit, kill its whole tree.
// Written for Windows first (the reference runner is a Windows VM) and POSIX second.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'

export const isWindows = process.platform === 'win32'

/** Resolve a command name on PATH. Returns the full path, or null. */
export function which(cmd, env = process.env) {
  if (cmd.includes('/') || cmd.includes('\\')) return existsSync(cmd) ? cmd : null
  const pathVar = env.PATH ?? env.Path ?? ''
  const exts = isWindows ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : ['']
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      for (const e of isWindows ? [ext.toLowerCase(), ext.toUpperCase()] : ['']) {
        const full = path.join(dir, cmd + e)
        try {
          if (statSync(full).isFile()) return full
        } catch {
          /* not here */
        }
      }
    }
  }
  return null
}

// Quote one argument for cmd.exe. Prompts never travel as arguments (they go on stdin),
// so arguments are flags, model names and paths. Anything cmd could expand is refused.
//
// An inner quote is written as \" for the program that reads the argument. cmd.exe does not
// know that escape: it switches between "inside quotes" and "outside quotes" at every quote
// character. Text that cmd sees as outside quotes must hold none of & | < > ^ ( ), because
// there they are operators and could start a second command. Such an argument is refused,
// and so is an argument with an odd number of quotes, which would turn the quoting of all
// later arguments around. An argument such as key="value" passes.
// In an argument with inner quotes, a space can land outside the quotes as cmd.exe counts
// them. That is no operator and starts nothing. cmd.exe hands the line on as it is, and a
// launch script that passes all arguments on with %* keeps the argument whole. A launch
// script that reads %1, %2 one by one would split it there.
// Nobody ran this on Windows. The rule follows the documented parsing of cmd.exe.
export function quoteForCmd(arg) {
  const refuse = why => new Error(`argument cannot be passed safely through cmd.exe (${why}): ${JSON.stringify(arg.slice(0, 40))}`)
  if (/[\r\n%!]/.test(arg)) throw refuse('line break, % or !')
  if (arg === '') return '""'
  if (!/[\s"&|<>^(),;=]/.test(arg)) return arg
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
  let inQuotes = false
  for (const ch of quoted) {
    if (ch === '"') inQuotes = !inQuotes
    else if (!inQuotes && /[&|<>^()]/.test(ch)) throw refuse(`"${ch}" after an inner quote`)
  }
  if (inQuotes) throw refuse('odd number of quotes')
  return quoted
}

/**
 * Build the spawn arguments for a command. On Windows, .cmd and .bat shims (npm-installed
 * CLIs) cannot be spawned directly, so they run through cmd.exe with explicit quoting.
 * So on Windows such a program does go through a shell, and quoteForCmd guards it.
 */
export function spawnSpec(cmd, args, env = process.env) {
  const resolved = which(cmd, env) ?? cmd
  if (isWindows && /\.(cmd|bat)$/i.test(resolved)) {
    const line = [quoteForCmd(resolved), ...args.map(quoteForCmd)].join(' ')
    return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } }
  }
  return { file: resolved, args, options: {} }
}

export function killTree(child) {
  if (!child || child.pid == null) return
  try {
    if (isWindows) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    else process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }
}

// Children that run now. On POSIX each child is the leader of its own process group, so
// a signal to the benchmark does not reach it. Without the handlers below, a stopped
// benchmark would leave the harness at work: it would go on using plan allowance while
// nobody reads the meter.
const live = new Set()
let stopHooked = false

/** Stop every running child and its process tree. Synchronous, so it can run at exit. */
export function stopAllChildren() {
  for (const child of live) killTree(child)
  live.clear()
}

// Installed at the first spawn, not at import, so a program that only imports this file
// keeps the default signal behavior.
//
// What this does not cover: a kill that cannot be caught (SIGKILL, or the Windows Task
// Scheduler ending the process). On Windows only Ctrl-C (SIGINT) and a closed console
// window (SIGHUP) arrive as signals, and SIGTERM never does. Nobody ran this on Windows.
function hookStop() {
  if (stopHooked) return
  stopHooked = true
  process.on('exit', stopAllChildren)
  for (const [name, number] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) {
    try {
      process.on(name, () => {
        stopAllChildren()
        // The usual exit code for "ended by signal N". 'exit' handlers still run.
        process.exit(128 + number)
      })
    } catch {
      /* this platform does not have the signal */
    }
  }
}

/**
 * Run a command to completion.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {object} [opts.env]        full environment for the child
 * @param {string} [opts.input]      text written to stdin, then stdin is closed
 * @param {number} [opts.timeoutMs]  kill the process tree after this long
 * @param {(line: string) => void} [opts.onStdoutLine]
 * @param {(child: import('node:child_process').ChildProcess) => void} [opts.onSpawn]  for interactive protocols; when given, stdin is left open
 * @param {number} [opts.maxBytes]   cap on captured stdout and stderr, each
 * @param {number} [opts.killGraceMs]  after the kill at the time limit, wait this long for the output pipes to close
 * @param {number} [opts.exitDrainMs]  after the program itself ended, wait this long for the output pipes to close
 * @returns {Promise<{code: number|null, signal: string|null, stdout: string, stderr: string, timedOut: boolean, durationMs: number, spawnError: string|null}>}
 */
export function runCommand(cmd, args, opts = {}) {
  const { cwd, env = process.env, input, timeoutMs = 600_000, onStdoutLine, onSpawn, maxBytes = 64 * 1024 * 1024, killGraceMs = 5000, exitDrainMs = 5000 } = opts
  const started = Date.now()
  return new Promise(resolve => {
    let spec
    try {
      spec = spawnSpec(cmd, args, env)
    } catch (e) {
      return resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, durationMs: 0, spawnError: String(e.message || e) })
    }
    let child
    try {
      child = spawn(spec.file, spec.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !isWindows, ...spec.options })
    } catch (e) {
      return resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, durationMs: 0, spawnError: String(e.message || e) })
    }
    live.add(child)
    hookStop()
    let stdout = ''
    let stderr = ''
    let lineBuf = ''
    let timedOut = false
    let settled = false
    let graceTimer = null
    let drainTimer = null
    const finish = (code, signal, spawnError = null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(graceTimer)
      clearTimeout(drainTimer)
      live.delete(child)
      if (onStdoutLine && lineBuf) onStdoutLine(lineBuf)
      resolve({ code, signal, stdout, stderr, timedOut, durationMs: Date.now() - started, spawnError })
    }
    // 'close' comes only when every holder of the output pipes is gone. A descendant in
    // another process group or session survives the kill of the tree and can hold the pipes
    // open without limit. So both waits below have an end: the pipes are destroyed and the
    // call resolves with what was read so far.
    const cutPipes = () => {
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        try {
          stream?.destroy()
        } catch {
          /* already closed */
        }
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
      graceTimer = setTimeout(() => {
        // The program can have left its process group. Then the kill of the group missed it.
        if (child.exitCode == null && child.signalCode == null) {
          try {
            child.kill('SIGKILL')
          } catch {
            /* already gone */
          }
        }
        cutPipes()
        finish(child.exitCode, child.signalCode ?? 'SIGKILL')
      }, killGraceMs)
    }, timeoutMs)
    // The program itself ended. Its own output is already in the pipes, so a short wait is
    // enough. A background process that it left behind is not stopped here.
    child.on('exit', (code, signal) => {
      drainTimer = setTimeout(() => {
        cutPipes()
        finish(code, signal)
      }, exitDrainMs)
    })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (stdout.length < maxBytes) stdout += chunk
      if (onStdoutLine) {
        lineBuf += chunk
        let i
        while ((i = lineBuf.indexOf('\n')) >= 0) {
          const line = lineBuf.slice(0, i).replace(/\r$/, '')
          lineBuf = lineBuf.slice(i + 1)
          onStdoutLine(line)
        }
      }
    })
    child.stderr.on('data', chunk => {
      if (stderr.length < maxBytes) stderr += chunk
    })
    child.on('error', e => finish(null, null, String(e.message || e)))
    child.on('close', (code, signal) => finish(code, signal))
    child.stdin.on('error', () => {})
    if (onSpawn) {
      onSpawn(child)
    } else {
      if (input != null) child.stdin.write(input)
      child.stdin.end()
    }
  })
}

/**
 * Environment for a harness process: a copy of the base environment with some variables
 * removed (API keys and overrides that would move a run off the subscription or change
 * its settings) and some set.
 */
export function buildEnv(base, { remove = [], removePrefixes = [], set = {} } = {}) {
  const env = {}
  const removeSet = new Set(remove.map(k => k.toUpperCase()))
  const removed = []
  for (const [k, v] of Object.entries(base)) {
    const up = k.toUpperCase()
    if (removeSet.has(up) || removePrefixes.some(p => up.startsWith(p.toUpperCase()))) {
      removed.push(k)
      continue
    }
    env[k] = v
  }
  for (const [k, v] of Object.entries(set)) {
    if (v == null) delete env[k]
    else env[k] = String(v)
  }
  return { env, removed }
}

/** Names of running processes (lower case, no extension). Used by the idle check. */
export function listProcessNames() {
  try {
    if (isWindows) {
      const r = spawnSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
      if (r.status !== 0) return null
      return r.stdout
        .split(/\r?\n/)
        .map(l => (l.match(/^"([^"]+)"/) || [])[1])
        .filter(Boolean)
        .map(n => n.toLowerCase().replace(/\.exe$/, ''))
    }
    const r = spawnSync('ps', ['-A', '-o', 'comm='], { encoding: 'utf8' })
    if (r.status !== 0) return null
    return r.stdout
      .split('\n')
      .map(l => path.basename(l.trim()).toLowerCase())
      .filter(Boolean)
  } catch {
    return null
  }
}

export const sleep = ms => new Promise(r => setTimeout(r, ms))

/** Parse newline-delimited JSON, skipping lines that are not JSON objects. */
export function parseJsonLines(text) {
  const out = []
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t[0] !== '{') continue
    try {
      out.push(JSON.parse(t))
    } catch {
      /* partial or non-JSON line */
    }
  }
  return out
}
