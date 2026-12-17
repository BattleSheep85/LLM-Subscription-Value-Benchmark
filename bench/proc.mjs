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
function quoteForCmd(arg) {
  if (/[\r\n%!]/.test(arg)) throw new Error(`argument cannot be passed safely through cmd.exe: ${JSON.stringify(arg.slice(0, 40))}`)
  if (arg === '') return '""'
  if (!/[\s"&|<>^(),;=]/.test(arg)) return arg
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

/**
 * Build the spawn arguments for a command. On Windows, .cmd and .bat shims (npm-installed
 * CLIs) cannot be spawned directly, so they run through cmd.exe with explicit quoting.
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
 * @returns {Promise<{code: number|null, signal: string|null, stdout: string, stderr: string, timedOut: boolean, durationMs: number, spawnError: string|null}>}
 */
export function runCommand(cmd, args, opts = {}) {
  const { cwd, env = process.env, input, timeoutMs = 600_000, onStdoutLine, onSpawn, maxBytes = 64 * 1024 * 1024 } = opts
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
    let stdout = ''
    let stderr = ''
    let lineBuf = ''
    let timedOut = false
    let settled = false
    const finish = (code, signal, spawnError = null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (onStdoutLine && lineBuf) onStdoutLine(lineBuf)
      resolve({ code, signal, stdout, stderr, timedOut, durationMs: Date.now() - started, spawnError })
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)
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
