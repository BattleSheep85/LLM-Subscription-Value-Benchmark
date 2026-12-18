// Adapter: any vendor's command-line program, described entirely by configuration.
//
// This adapter holds no vendor facts. Every vendor-specific choice is in the account's
// configuration block, which the owner writes and which docs/ADDING_A_VENDOR.md explains.
// The adapter only runs the configured programs, reads numbers out of their output with
// the rules given, and converts them to the shared shapes.
//
// Choices made here that apply to every vendor measured this way:
//
//   Programs          Each command is an array: the program, then its arguments. Nothing
//                     goes through a shell. The prompt goes on stdin or in a temporary file
//                     outside the work folder, never as an argument. Placeholders {model},
//                     {effort}, {cwd} and {prompt_file} are replaced inside single arguments.
//                     Two kinds of program are refused in every command (version, billing,
//                     meter and unit), because the meter and the work must come from the
//                     vendor's own program:
//                     - generic HTTP clients (curl, wget and similar),
//                     - a shell or an interpreter that gets its program text on the command
//                       line or on standard input: `cmd` in every form, PowerShell without
//                       `-File <script>`, a POSIX shell with `-c` or `-s`, a JavaScript
//                       runtime with `-e`, `--eval`, `-p` or `--print` (or its `eval`
//                       subcommand), Python with `-c`, Perl with `-e` or `-E`, Ruby with
//                       `-e`, and each of them with no script file at all.
//                     An interpreter that runs a script FILE is allowed. This check is a
//                     guard against mistakes. It is not a sandbox: it reads the name of the
//                     program and its arguments only. It does not see a program under
//                     another name, a wrapper program that starts a shell, or what a script
//                     file does. The adapter cannot check that a configured program is the
//                     vendor's own: the configuration states it and the owner is responsible.
//                     The Windows forms of this check did not run on Windows.
//   Billing           Fail closed. "subscription" is reported only when a configured check
//                     command prints a value listed under billing.subscription. With no check
//                     the billing is "unknown" and the run carries the flag
//                     "billing_unchecked". With "assume_subscription" the billing is still
//                     reported as "unknown" (the owner's statement is not evidence) and the
//                     run carries the flag "billing_assumed".
//   Meter             Values are read with a small JSON path or a regular expression and
//                     converted to percentage points. A percent or fraction value is passed
//                     on as the program gave it, with float noise removed (at most 4
//                     decimals). It is never rounded to whole percent. Counts (requests,
//                     credits, dollars) become pp of the stated limit, and the window gets
//                     unit "count".
//   Meter step        The owner states the display step with step_pp, or for counts with
//                     step_count (the step in counts, for example 0.01 credits). Without
//                     either, the step is not assumed. It belongs to the window for the whole
//                     run (stepTracker in common.mjs, the same rule as in every adapter):
//                     the finest decimal place the window has shown so far, which gives 1,
//                     0.1 or 0.01. For a percent or fraction window that is in percentage
//                     points. For a count window it is in counts, and is then divided by the
//                     limit. The rule cannot see a display that moves in larger steps than
//                     its last decimal place (5 % steps, thousands of tokens). State step_pp
//                     or step_count for such a meter, or the published range is too narrow.
//   Manual meter      For plans whose meter exists only in a web page or a desktop app. The
//                     person at the terminal types each window's value. Refused without a
//                     terminal, so a scheduled run cannot record made-up readings.
//   Tokens            Each field is mapped by the configuration. Where both an inclusive
//                     total and a part are mapped (input and cache reads, input and cache
//                     writes, output and reasoning), the configuration must say whether the
//                     total includes the part. There is no default, so double counting
//                     cannot happen silently. All tokens of a unit are attributed to one
//                     model id. A unit whose output names more than one model fails.
//                     A unit with a token mapping and no tokens at all fails.
//   Model check       When usage.model_id is a selector, the output names the model. The
//                     unit fails when that model is not the model of the cell
//                     (substitutedModel in common.mjs, the same code as in every adapter). A
//                     date stamp or a tag after the id counts as the same model. No alias
//                     list exists: the cell must hold the id the program reports. A selector
//                     that finds no model id in a successful unit cannot be checked: the
//                     tokens go to the cell's model and the run carries the flag
//                     "reported_model_unreadable". A `literal` model id is the statement of
//                     the owner, not a report of the program, and is not checked. With no
//                     model_id at all, a substitution cannot be seen.
//   No token report   A unit command with usage: null is allowed. Such units carry an
//                     empty usage map and the run carries the flag "usage_not_reported".
//                     The result schema allows a null usage map only for desktop units, so
//                     the empty map is used, and the flag tells the analysis that the cost
//                     of these units is not known (it is not zero).
//   Environment       Only the variables named in env.remove and env.remove_prefixes are
//                     removed. With neither list the run carries "env_not_scrubbed".
//   Privacy           Values read from the programs' output are numbers, model ids (checked
//                     against the id pattern) and billing values (compared, never stored).
//                     Error text is passed through scrub() and clip().

import os from 'node:os'
import path from 'node:path'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { runCommand, buildEnv, parseJsonLines } from '../proc.mjs'
import { emptyUsage } from '../../shared/cost.mjs'
import { WINDOW_KINDS, SURFACES } from '../../shared/schema.mjs'
import { toIso, makeWindow, describeFailure, clip, scrub, stepTracker, meterValue, substitutedModel } from './common.mjs'

export const ID = 'command'

// Account keys and meter keys that only this adapter reads. The configuration loader
// refuses a key it does not know. The loader reads its copy of this list from
// ADAPTER_CONFIG_KEYS in index.mjs. The two lists must be the same (a test compares them).
// The inside of each block is checked here, in checkCommandConfig.
export const CONFIG_KEYS = {
  account: ['vendor', 'surface', 'version', 'billing', 'unit', 'env'],
  meter: ['manual', 'command', 'format', 'timeout_seconds', 'free', 'source', 'windows'],
}

export const SCALES = ['percent_used', 'percent_remaining', 'fraction_used', 'fraction_remaining', 'count_used', 'count_remaining']
const FORMATS = ['json', 'jsonl', 'text']
const PLACEHOLDERS = ['model', 'effort', 'cwd', 'prompt_file']
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,95}$/
const USAGE_FIELDS = ['input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output', 'reasoning', 'requests']
// Programs that would read a meter by calling an HTTP endpoint directly. Only names that
// can be the name of a program are listed.
const HTTP_CLIENTS = ['curl', 'wget', 'http', 'https', 'httpie', 'xh']
// Shells and interpreters that can take their program text on the command line. See
// "Programs" in the header and inlineCodeProblem below.
const POSIX_SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']
const POWERSHELLS = ['powershell', 'pwsh']
// Options of each one that take the next argument as their value. An option that is not
// listed is read as a plain flag.
const SHELL_VALUE_OPTIONS = ['--rcfile', '--init-file']
const JS_VALUE_OPTIONS = {
  node: ['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--title'],
  bun: ['-r', '--require', '--preload', '--cwd', '-c', '--config', '--conditions', '--env-file'],
  deno: ['-c', '--config', '--import-map', '--lock', '-L', '--log-level', '--cert', '--seed', '--location'],
}
const JS_INLINE = ['-e', '--eval', '-p', '--print', '-pe', '-ep']
// PowerShell switches that may stand before -File. Lower case, without the leading "-".
const PS_FLAGS = ['noprofile', 'nop', 'nologo', 'nol', 'noninteractive', 'noni', 'sta', 'mta', 'noprofileloadtime']
const PS_VALUE_OPTIONS = ['executionpolicy', 'ex', 'ep', 'windowstyle', 'w', 'workingdirectory', 'wd', 'inputformat', 'outputformat']
const PS_FILE = ['file', 'f']

// ---------------------------------------------------------------------------------------
// A small JSON path. No eval, no access to inherited properties.
//
//   $                 the whole document (optional at the start)
//   a.b               key "b" of key "a"
//   ["a.b"]           a key that contains dots or brackets
//   [0], [-1]         array element (negative counts from the end)
//   [*]               every element of an array, or every value of an object
//   [?type=result]    array elements whose key "type" equals the value
//                     (also !=. The value may be quoted, a number, true, false or null)
//   $keys             the keys of an object (to read a model id that is a key)
//
// A path that selects several numbers yields their sum.

export function parsePath(p) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('a JSON path must be a non-empty string')
  const s = p.trim()
  const bad = why => new Error(`JSON path ${JSON.stringify(s.slice(0, 80))} ${why}`)
  const segs = []
  let i = 0
  if (s[0] === '$' && (s.length === 1 || s[1] === '.' || s[1] === '[')) i = 1
  let needName = false
  while (i < s.length) {
    const ch = s[i]
    if (ch === '.') {
      if (needName) throw bad('has an empty name')
      needName = true
      i++
      continue
    }
    if (ch === '[') {
      let j = i + 1
      let quote = null
      while (j < s.length) {
        const c = s[j]
        if (quote) {
          if (c === '\\') j++
          else if (c === quote) quote = null
        } else if (c === '"' || c === "'") quote = c
        else if (c === ']') break
        j++
      }
      if (j >= s.length) throw bad('has an unclosed "["')
      const inner = s.slice(i + 1, j).trim()
      i = j + 1
      needName = false
      if (inner === '*') segs.push({ t: 'all' })
      else if (/^-?\d+$/.test(inner)) segs.push({ t: 'index', n: Number(inner) })
      else if (/^(["']).*\1$/.test(inner)) segs.push({ t: 'key', k: unquote(inner) })
      else if (inner.startsWith('?')) {
        const m = inner.slice(1).match(/^\s*([^=!\s]+)\s*(!=|==?)\s*(.+?)\s*$/)
        if (!m) throw bad(`has a filter it cannot read: [${inner}]`)
        segs.push({ t: 'filter', k: m[1], neg: m[2] === '!=', v: literal(m[3]) })
      } else throw bad(`has a bracket it cannot read: [${inner}]`)
      continue
    }
    let j = i
    while (j < s.length && s[j] !== '.' && s[j] !== '[') j++
    const name = s.slice(i, j)
    segs.push(name === '$keys' ? { t: 'keys' } : { t: 'key', k: name })
    i = j
    needName = false
  }
  if (needName) throw bad('ends with a dot')
  return segs
}

function unquote(q) {
  const body = q.slice(1, -1)
  return body.replace(/\\(.)/g, '$1')
}

function literal(v) {
  if (/^(["']).*\1$/.test(v)) return unquote(v)
  if (v === 'true') return true
  if (v === 'false') return false
  if (v === 'null') return null
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v)
  return v
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)

/** All values a path selects in a document (an empty list when none). */
export function selectPath(doc, pathOrSegs) {
  const segs = typeof pathOrSegs === 'string' ? parsePath(pathOrSegs) : pathOrSegs
  let cur = [doc]
  for (const sg of segs) {
    const next = []
    for (const v of cur) {
      if (sg.t === 'key') {
        if (isObj(v) && Object.hasOwn(v, sg.k)) next.push(v[sg.k])
      } else if (sg.t === 'index') {
        if (Array.isArray(v)) {
          const n = sg.n < 0 ? v.length + sg.n : sg.n
          if (n >= 0 && n < v.length) next.push(v[n])
        }
      } else if (sg.t === 'all') {
        if (Array.isArray(v)) next.push(...v)
        else if (isObj(v)) next.push(...Object.values(v))
      } else if (sg.t === 'keys') {
        if (isObj(v)) next.push(...Object.keys(v))
      } else if (sg.t === 'filter') {
        if (Array.isArray(v)) {
          for (const el of v) {
            const has = isObj(el) && Object.hasOwn(el, sg.k)
            const eq = has && el[sg.k] === sg.v
            if (sg.neg ? !eq : eq) next.push(el)
          }
        }
      }
    }
    cur = next
  }
  return cur.filter(v => v !== undefined)
}

/** A number from a JSON value or a captured string, or null. */
export function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  let t = v.trim().replace(/\s*%$/, '')
  // Commas are accepted only as thousands separators ("1,889"), never as a decimal mark.
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replace(/,/g, '')
  if (!/^-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(t)) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

function captureGroups(src) {
  return new RegExp(`${src}|`).exec('').length - 1
}

function compileRegex(src, where) {
  let re
  try {
    re = new RegExp(src)
  } catch (e) {
    throw new Error(`${where}: not a valid regular expression (${e.message})`)
  }
  if (captureGroups(src) !== 1) throw new Error(`${where}: the regular expression must have exactly one capture group`)
  return re
}

/**
 * Read a value from a parsed output. For json and jsonl the selector is a JSON path, for
 * text a regular expression whose capture group is the value (first match).
 * Returns the list of raw values found.
 */
function readRaw(doc, selector, format) {
  if (doc == null) return []
  if (format === 'text') {
    const m = compileRegex(selector, 'regex').exec(doc)
    return m && m[1] != null ? [m[1]] : []
  }
  return selectPath(doc, selector)
}

function readNumber(doc, selector, format) {
  const nums = readRaw(doc, selector, format).map(toNumber).filter(n => n != null)
  if (!nums.length) return { found: false, value: 0 }
  return { found: true, value: nums.reduce((a, b) => a + b, 0) }
}

/** Parse program output in a configured format. null when it cannot be parsed. */
export function parseOutput(text, format) {
  const s = String(text ?? '')
  if (format === 'text') return s
  if (format === 'jsonl') return parseJsonLines(s)
  try {
    return JSON.parse(s.trim())
  } catch {
    // Some programs print a banner first. Use the last line that is a JSON document.
    const lines = s.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('{') || l.startsWith('['))
    for (let k = lines.length - 1; k >= 0; k--) {
      try {
        return JSON.parse(lines[k])
      } catch {
        /* not JSON */
      }
    }
    return null
  }
}

// ---------------------------------------------------------------------------------------
// Meter windows

/**
 * Convert one reading to percentage points used.
 *
 * The step is step_pp when the window states it, else step_count over the limit when the
 * window states that. With neither, `track` gives it: a function that takes the value as
 * the display shows it (percentage points, or counts for a count scale) and returns the
 * step of that display in the same unit. See "Meter step" in the header. Without `track`
 * the step comes from this one value.
 *
 * @returns {{ used_pp: number, step_pp: number, unit: 'percent'|'count' } | { error: string }}
 */
export function convertReading(scale, value, limit, stepPp, stepCount = null, track = null) {
  const count = scale.startsWith('count_')
  if (count && !(Number.isFinite(limit) && limit > 0)) return { error: `the limit must be a number above 0 (got ${limit})` }
  let used
  if (scale === 'percent_used') used = value
  else if (scale === 'percent_remaining') used = 100 - value
  else if (scale === 'fraction_used') used = value * 100
  else if (scale === 'fraction_remaining') used = (1 - value) * 100
  else if (scale === 'count_used') used = (value / limit) * 100
  else if (scale === 'count_remaining') used = ((limit - value) / limit) * 100
  else return { error: `unknown scale "${scale}"` }
  // The schema accepts -1 to 1000 (a meter may read a little over 100). Anything outside
  // is a wrong scale or path in the configuration, not a reading.
  if (!(used >= -1 && used <= 1000)) return { error: `the reading converts to ${used} pp, outside -1 to 1000: check the scale` }
  // A percent or fraction value is the value of the program, with float noise removed.
  if (!count) used = meterValue(used)
  let step
  if (stepPp != null) step = stepPp
  else if (count && stepCount != null) step = (stepCount / limit) * 100
  else {
    const seen = track ?? (v => stepTracker()('window', v))
    step = count ? (seen(value) / limit) * 100 : seen(used)
  }
  // The window keeps 6 decimals of a step, so a smaller step would become 0.
  step = Math.min(100, Math.max(1e-6, step))
  return { used_pp: used, step_pp: step, unit: count ? 'count' : 'percent' }
}

// `stepFor` is the step rule of the run (stepTracker), keyed here by the window id.
function windowFromSpec(spec, value, limit, resetsAt, stepFor = null) {
  const track = stepFor ? v => stepFor(spec.id, v) : null
  const c = convertReading(spec.scale, value, limit, spec.step_pp ?? null, spec.step_count ?? null, track)
  if (c.error) return { error: `window ${spec.id}: ${c.error}` }
  return {
    window: makeWindow({
      id: spec.id,
      kind: spec.kind,
      used_pp: c.used_pp,
      step_pp: c.step_pp,
      resets_at: resetsAt,
      scope: spec.scope ?? null,
      primary: spec.primary ?? null,
      unit: c.unit,
    }),
  }
}

/**
 * Windows from a parsed meter output. Returns { windows, errors }.
 * @param {Function} [stepFor]  the step rule of the run (stepTracker in common.mjs)
 */
export function windowsFromOutput(doc, meter, stepFor = null) {
  const windows = []
  const errors = []
  for (const spec of meter.windows) {
    const v = readNumber(doc, spec.value, meter.format)
    if (!v.found) {
      if (!spec.optional) errors.push(`window ${spec.id}: no value found in the meter output`)
      continue
    }
    let limit = null
    if (spec.scale.startsWith('count_')) {
      if (typeof spec.limit === 'number') limit = spec.limit
      else {
        const l = readNumber(doc, spec.limit, meter.format)
        if (!l.found) {
          errors.push(`window ${spec.id}: no limit found in the meter output`)
          continue
        }
        limit = l.value
      }
    }
    let resetsAt = null
    if (spec.resets_at) {
      const raw = readRaw(doc, spec.resets_at, meter.format)[0]
      const n = toNumber(raw)
      resetsAt = toIso(n ?? raw ?? null)
    }
    const w = windowFromSpec(spec, v.value, limit, resetsAt, stepFor)
    if (w.error) errors.push(w.error)
    else windows.push(w.window)
  }
  return { windows, errors }
}

// ---------------------------------------------------------------------------------------
// Configuration check

// The base name of a program in lower case, without a Windows program extension. Both
// path separators are split, so a Windows path reads the same on every system.
function programName(p) {
  return String(p).split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '')
}

const PLACEHOLDER_RE = new RegExp(`\\{(${PLACEHOLDERS.join('|')})\\}`)

function interpreterKind(name) {
  if (name === 'cmd') return 'cmd'
  if (POWERSHELLS.includes(name)) return 'powershell'
  if (POSIX_SHELLS.includes(name)) return 'shell'
  if (/^node(js)?\d*$/.test(name) || name === 'bun' || name === 'deno') return 'js'
  if (/^(python|pypy)\d*(\.\d+)*$/.test(name) || name === 'py') return 'python'
  if (/^perl\d*(\.\d+)*$/.test(name)) return 'perl'
  if (/^ruby\d*(\.\d+)*$/.test(name)) return 'ruby'
  return null
}

/**
 * Read the options of a shell or an interpreter up to its script file.
 * @returns {{problem: string}|{script: number}}  `script` is the index in `args` of the
 *   script file (or of the module or subcommand that ends the options), -1 when there is none
 */
function scanInterpreter(kind, name, args) {
  const text = flag => ({ problem: `gets its program text on the command line (${flag})` })
  const stdin = how => ({ problem: `reads its program from standard input (${how})` })
  if (kind === 'cmd') return { problem: 'runs command text. Name the program itself. A .cmd or .bat file can be named as the program' }
  const runtime = kind !== 'js' ? null : name === 'bun' || name === 'deno' ? name : 'node'
  let ranSeen = false
  let i = 0
  // Step over the value of an option. A next argument that is itself an option is not a
  // value, so an option cannot hide the one after it.
  const skipValue = () => {
    if (i + 1 < args.length && !args[i + 1].startsWith('-')) i++
  }
  for (; i < args.length; i++) {
    const a = args[i]
    if (kind === 'powershell') {
      const m = /^[-/]([A-Za-z]+)$/.exec(a)
      const opt = m ? m[1].toLowerCase() : null
      if (opt && PS_FILE.includes(opt)) return { script: i + 1 < args.length ? i + 1 : -1 }
      if (opt && PS_FLAGS.includes(opt)) continue
      if (opt && PS_VALUE_OPTIONS.includes(opt)) {
        skipValue()
        continue
      }
      const isText = opt && (opt === 'ec' || opt === 'cwa' || 'command'.startsWith(opt) || 'encodedcommand'.startsWith(opt) || (opt.length > 7 && 'commandwithargs'.startsWith(opt)))
      if (isText) return text(a)
      const what = opt ? `the option ${a}` : 'an argument that is not an option'
      return { problem: `must name its script with -File, and ${what} comes before it. Only -NoProfile, -NoLogo, -NonInteractive, -Sta, -Mta, -ExecutionPolicy, -WindowStyle, -WorkingDirectory, -InputFormat and -OutputFormat may stand before -File` }
    }
    if (a === '-') return stdin('"-"')
    if (a === '--') return { script: i + 1 < args.length ? i + 1 : -1 }
    const option = a.startsWith('-') || (kind === 'shell' && a.startsWith('+'))
    if (!option) {
      if ((runtime === 'bun' || runtime === 'deno') && !ranSeen) {
        // The first word can be a subcommand here. "run" is followed by the script.
        if (runtime === 'deno' && a === 'eval') return text('eval')
        if (a === 'repl') return stdin('repl')
        if (a === 'run') {
          ranSeen = true
          continue
        }
      }
      return { script: i }
    }
    if (kind === 'shell') {
      if (a.startsWith('--')) {
        if (/^--(init-)?command(=|$)/.test(a)) return text(a.split('=')[0])
        if (SHELL_VALUE_OPTIONS.includes(a)) skipValue()
        continue
      }
      const letters = a.slice(1)
      if (a.startsWith('-')) {
        if (letters.includes('c')) return text('-c')
        if (name === 'fish' && letters.includes('C')) return text('-C')
        if (letters.includes('s')) return stdin('-s')
      }
      if (/[oO]$/.test(letters)) skipValue()
    } else if (kind === 'js') {
      const flag = a.split('=')[0]
      if (runtime !== 'deno' && JS_INLINE.includes(flag)) return text(flag)
      if (JS_VALUE_OPTIONS[runtime].includes(a)) skipValue()
    } else if (kind === 'python') {
      if (a.startsWith('--')) {
        if (a === '--check-hash-based-pycs') skipValue()
        continue
      }
      const letters = a.slice(1)
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k]
        if (ch === 'c') return text('-c')
        // A module is a program file of the installation: it ends the options.
        if (ch === 'm') return { script: k + 1 < letters.length ? i : i + 1 < args.length ? i + 1 : -1 }
        if (ch === 'W' || ch === 'X') {
          // The rest of the argument, or the next argument, is the value.
          if (k + 1 === letters.length) skipValue()
          break
        }
      }
    } else if (kind === 'perl') {
      if (a.startsWith('--')) continue
      const letters = a.slice(1)
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k]
        if (ch === 'e' || ch === 'E') return text(`-${ch}`)
        // -l and -0 may be followed by digits. Other letters follow after them.
        if (ch === 'l' || ch === '0') {
          while (k + 1 < letters.length && /[0-9]/.test(letters[k + 1])) k++
          continue
        }
        if ('IMmxiFCdDV'.includes(ch)) {
          // The rest of the argument is the value. -I may have it in the next argument.
          if (ch === 'I' && k + 1 === letters.length) skipValue()
          break
        }
      }
    } else if (kind === 'ruby') {
      if (a.startsWith('--')) continue
      const letters = a.slice(1)
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k]
        if (ch === 'e') return text('-e')
        if ('IrCEFKTWx0i'.includes(ch)) {
          // The rest of the argument is the value. Four options may have it in the next one.
          if ('IrCE'.includes(ch) && k + 1 === letters.length) skipValue()
          break
        }
      }
    }
  }
  return { script: -1 }
}

/**
 * Why a command is refused because a shell or an interpreter would get its program text
 * on the command line or on standard input. Null when the command is allowed: the program
 * is no shell and no interpreter, or it runs a script file.
 *
 * This is a guard against mistakes, not a sandbox. See "Programs" in the header.
 * `argv` is the program and its arguments. Unit commands are checked before their
 * placeholders are replaced.
 */
export function inlineCodeProblem(argv) {
  const name = programName(argv[0])
  const kind = interpreterKind(name)
  if (!kind) return null
  const args = argv.slice(1)
  const r = scanInterpreter(kind, name, args)
  if (r.problem) return r.problem
  if (r.script < 0 || r.script >= args.length) return 'names no script file, so it would read its program from standard input'
  if (args[r.script] === '-') return 'reads its program from standard input ("-")'
  // A placeholder there could turn the prompt file, or a file of the task, into the program.
  if (args.slice(0, r.script + 1).some(a => PLACEHOLDER_RE.test(a))) return 'has a placeholder before or in the name of its script file'
  return null
}

const INLINE_ADVICE = 'The adapter refuses a shell or an interpreter that does not run a script file. Name the program of the vendor, or put the code in a script file and name that file'

function checkCommand(c, where, problems, { allowPlaceholders = false } = {}) {
  if (!Array.isArray(c) || !c.length || c.some(x => typeof x !== 'string')) {
    problems.push(`${where} must be an array of strings: the program, then its arguments`)
    return
  }
  if (!c[0]) problems.push(`${where}[0] must name a program`)
  if (/\{[a-z_]+\}/.test(c[0])) problems.push(`${where}[0] must not contain a placeholder`)
  if (HTTP_CLIENTS.includes(programName(c[0]))) {
    problems.push(`${where}: "${c[0]}" is a generic HTTP client. Read the meter and run work only through the vendor's own program`)
  }
  if (!allowPlaceholders) {
    for (const a of c.slice(1)) if (PLACEHOLDER_RE.test(a)) problems.push(`${where}: placeholders are allowed only in unit commands`)
    // A unit command is checked by its caller, with its profile and effort arguments put in.
    const why = inlineCodeProblem(c)
    if (why) problems.push(`${where}: "${c[0]}" ${why}. ${INLINE_ADVICE}`)
  }
}

function checkSelector(sel, format, where, problems) {
  if (typeof sel !== 'string' || !sel) {
    problems.push(`${where} must be a ${format === 'text' ? 'regular expression' : 'JSON path'}`)
    return
  }
  try {
    if (format === 'text') compileRegex(sel, where)
    else parsePath(sel)
  } catch (e) {
    problems.push(e.message.startsWith(where) ? e.message : `${where}: ${e.message}`)
  }
}

function checkWindowSpec(w, i, meter, problems, ids) {
  const where = `meter.windows[${i}]`
  if (!isObj(w)) return problems.push(`${where} must be an object`)
  if (typeof w.id !== 'string' || !ID_RE.test(w.id)) problems.push(`${where}.id must be a short neutral id such as "weekly" or "session"`)
  else if (ids.has(w.id)) problems.push(`${where}.id "${w.id}" is used twice`)
  else ids.add(w.id)
  if (!WINDOW_KINDS.includes(w.kind)) problems.push(`${where}.kind must be one of ${WINDOW_KINDS.join(', ')}`)
  if (!SCALES.includes(w.scale)) problems.push(`${where}.scale must be one of ${SCALES.join(', ')}`)
  const count = typeof w.scale === 'string' && w.scale.startsWith('count_')
  if (meter.manual) {
    if (count && !(typeof w.limit === 'number' && w.limit > 0)) problems.push(`${where}.limit must be a number above 0 for a count scale typed in by hand`)
    if (w.label != null && typeof w.label !== 'string') problems.push(`${where}.label must be text`)
  } else {
    checkSelector(w.value, meter.format, `${where}.value`, problems)
    if (count) {
      if (typeof w.limit === 'number') {
        if (!(w.limit > 0)) problems.push(`${where}.limit must be above 0`)
      } else if (w.limit == null) problems.push(`${where}.limit is required for a count scale (a number, or where to read it)`)
      else checkSelector(w.limit, meter.format, `${where}.limit`, problems)
    } else if (w.limit != null) problems.push(`${where}.limit applies only to count scales`)
    if (w.resets_at != null) checkSelector(w.resets_at, meter.format, `${where}.resets_at`, problems)
  }
  if (w.step_pp != null && !(typeof w.step_pp === 'number' && w.step_pp > 0 && w.step_pp <= 100)) problems.push(`${where}.step_pp must be a number above 0 and at most 100`)
  if (w.step_count != null) {
    if (!count) problems.push(`${where}.step_count applies only to count scales`)
    else if (!(typeof w.step_count === 'number' && w.step_count > 0)) problems.push(`${where}.step_count must be a number above 0`)
    if (w.step_pp != null) problems.push(`${where}: give step_pp or step_count, not both`)
  }
  if (w.scope != null && (typeof w.scope !== 'string' || w.scope.length > 80)) problems.push(`${where}.scope must be short text`)
  if (w.primary != null && typeof w.primary !== 'boolean') problems.push(`${where}.primary must be true or false`)
  if (w.optional != null && typeof w.optional !== 'boolean') problems.push(`${where}.optional must be true or false`)
}

function checkMatcher(b, where, format, problems) {
  if (b.value == null) problems.push(`${where}.value is required (where to read the billing value)`)
  else checkSelector(b.value, format, `${where}.value`, problems)
  for (const k of ['subscription', 'api_key', 'credits']) {
    if (b[k] != null && (!Array.isArray(b[k]) || b[k].some(x => typeof x !== 'string' && typeof x !== 'number' && typeof x !== 'boolean'))) {
      problems.push(`${where}.${k} must be a list of values`)
    }
  }
  if (!['subscription', 'api_key', 'credits'].some(k => Array.isArray(b[k]) && b[k].length)) problems.push(`${where} must list at least one value under subscription, api_key or credits`)
}

/** Problems with a command-adapter account block (empty when it can be used). */
export function checkCommandConfig(a) {
  const problems = []
  if (!isObj(a)) return ['the account must be an object']
  if (typeof a.vendor !== 'string' || !ID_RE.test(a.vendor)) problems.push('vendor must be the vendor id used in data/pricing.json, for example "examplevendor"')
  if (a.surface != null && !SURFACES.includes(a.surface)) problems.push(`surface must be one of ${SURFACES.join(', ')}`)

  if (a.version != null) {
    if (!isObj(a.version)) problems.push('version must be an object with command and regex')
    else {
      checkCommand(a.version.command, 'version.command', problems)
      if (a.version.regex != null) {
        try {
          new RegExp(a.version.regex)
        } catch (e) {
          problems.push(`version.regex is not a valid regular expression (${e.message})`)
        }
      }
    }
  }

  const b = a.billing
  if (b != null && b !== 'unknown' && b !== 'assume_subscription') {
    if (!isObj(b)) problems.push('billing must be "unknown", "assume_subscription" or an object')
    else {
      if (b.api_key_env != null && (!Array.isArray(b.api_key_env) || b.api_key_env.some(x => typeof x !== 'string'))) problems.push('billing.api_key_env must be a list of variable names')
      if (b.command != null) {
        checkCommand(b.command, 'billing.command', problems)
        const fmt = b.format ?? 'json'
        if (!FORMATS.includes(fmt)) problems.push(`billing.format must be one of ${FORMATS.join(', ')}`)
        else checkMatcher(b, 'billing', fmt, problems)
      } else if (!Array.isArray(b.api_key_env) || !b.api_key_env.length) problems.push('billing needs a command, an api_key_env list, or both')
    }
  }

  const m = a.meter
  if (!isObj(m)) problems.push('meter is required')
  else {
    if (m.manual === true) {
      if (m.command != null) problems.push('meter: use either command or manual, not both')
    } else {
      if (m.command == null) problems.push('meter.command is required (or set meter.manual to true)')
      else checkCommand(m.command, 'meter.command', problems)
      if (m.format != null && !FORMATS.includes(m.format)) problems.push(`meter.format must be one of ${FORMATS.join(', ')}`)
      if (m.timeout_seconds != null && !(m.timeout_seconds > 0)) problems.push('meter.timeout_seconds must be above 0')
      if (m.free != null && typeof m.free !== 'boolean') problems.push('meter.free must be true or false')
    }
    if (m.source != null && (typeof m.source !== 'string' || !ID_RE.test(m.source))) problems.push('meter.source must be a short id')
    if (!Array.isArray(m.windows) || !m.windows.length) problems.push('meter.windows must list at least one window')
    else {
      const ids = new Set()
      const mm = { ...m, format: m.format ?? 'json' }
      m.windows.forEach((w, i) => checkWindowSpec(w, i, mm, problems, ids))
    }
  }

  const u = a.unit
  if (!isObj(u)) problems.push('unit is required')
  else {
    checkCommand(u.command, 'unit.command', problems, { allowPlaceholders: true })
    const via = u.prompt_via ?? 'stdin'
    if (!['stdin', 'file'].includes(via)) problems.push('unit.prompt_via must be "stdin" or "file"')
    const all = [...(Array.isArray(u.command) ? u.command : []), ...(Array.isArray(u.effort_args) ? u.effort_args : [])]
    for (const arr of Object.values(isObj(u.profile_args) ? u.profile_args : {})) if (Array.isArray(arr)) all.push(...arr)
    const usesFile = all.some(x => typeof x === 'string' && x.includes('{prompt_file}'))
    if (via === 'file' && !usesFile) problems.push('unit.prompt_via is "file" but no argument contains {prompt_file}')
    if (via === 'stdin' && usesFile) problems.push('unit: {prompt_file} is used but unit.prompt_via is not "file"')
    if (!isObj(u.profile_args) || !Array.isArray(u.profile_args.read) || !Array.isArray(u.profile_args.edit)) {
      problems.push('unit.profile_args must give both "read" and "edit" (lists of arguments; an empty list is allowed but must be written)')
    } else {
      for (const k of ['read', 'edit']) if (u.profile_args[k].some(x => typeof x !== 'string')) problems.push(`unit.profile_args.${k} must be a list of strings`)
    }
    if (u.effort_args != null && (!Array.isArray(u.effort_args) || u.effort_args.some(x => typeof x !== 'string'))) problems.push('unit.effort_args must be a list of strings')
    // The shell and interpreter check, on every argument list a unit can get.
    const strings = x => Array.isArray(x) && x.every(y => typeof y === 'string')
    if (strings(u.command) && u.command.length && isObj(u.profile_args) && strings(u.profile_args.read) && strings(u.profile_args.edit) && (u.effort_args == null || strings(u.effort_args))) {
      const reasons = new Set()
      for (const profile of ['read', 'edit']) {
        for (const withEffort of [false, true]) {
          const why = inlineCodeProblem([u.command[0], ...unitTemplate(u, profile, withEffort)])
          if (why) reasons.add(why)
        }
      }
      for (const why of reasons) problems.push(`unit.command: "${u.command[0]}" ${why}. ${INLINE_ADVICE}`)
    }
    const fmt = u.output ?? 'text'
    if (!FORMATS.includes(fmt)) problems.push(`unit.output must be one of ${FORMATS.join(', ')}`)
    if (u.success != null) {
      if (!isObj(u.success)) problems.push('unit.success must be an object')
      else {
        const codes = u.success.exit_codes ?? u.success.exit_code
        if (codes != null && !(Number.isInteger(codes) || (Array.isArray(codes) && codes.every(Number.isInteger)))) problems.push('unit.success.exit_codes must be a whole number or a list of them')
        if (u.success.path != null) {
          if (fmt === 'text') problems.push('unit.success.path needs unit.output json or jsonl (use unit.success.regex for text)')
          else checkSelector(u.success.path, fmt, 'unit.success.path', problems)
        }
        if (u.success.regex != null) {
          try {
            new RegExp(u.success.regex)
          } catch (e) {
            problems.push(`unit.success.regex is not a valid regular expression (${e.message})`)
          }
        }
      }
    }
    if (u.limited_regex != null) {
      try {
        new RegExp(u.limited_regex)
      } catch (e) {
        problems.push(`unit.limited_regex is not a valid regular expression (${e.message})`)
      }
    }
    for (const k of ['turns', 'cost_usd']) if (u[k] != null) checkSelector(u[k], fmt, `unit.${k}`, problems)
    if (u.billing != null) {
      if (!isObj(u.billing)) problems.push('unit.billing must be an object')
      else checkMatcher(u.billing, 'unit.billing', fmt, problems)
    }
    if (!('usage' in u)) problems.push('unit.usage is required: a mapping of token fields, or null when the program reports no tokens')
    else if (u.usage !== null) {
      const us = u.usage
      if (!isObj(us)) problems.push('unit.usage must be an object or null')
      else {
        for (const k of Object.keys(us)) {
          if (USAGE_FIELDS.includes(k)) checkSelector(us[k], fmt, `unit.usage.${k}`, problems)
          else if (!['input_includes_cache_read', 'input_includes_cache_write', 'output_includes_reasoning', 'model_id'].includes(k)) problems.push(`unit.usage.${k} is not a known key`)
        }
        if (us.input == null || us.output == null) problems.push('unit.usage must map at least input and output')
        const mustSay = (cond, key) => {
          if (cond && typeof us[key] !== 'boolean') problems.push(`unit.usage.${key} must be set to true or false, because both fields it relates are mapped`)
        }
        mustSay(us.input != null && us.cache_read != null, 'input_includes_cache_read')
        mustSay(us.input != null && (us.cache_write_5m != null || us.cache_write_1h != null), 'input_includes_cache_write')
        mustSay(us.output != null && us.reasoning != null, 'output_includes_reasoning')
        if (us.model_id != null) {
          if (isObj(us.model_id)) {
            if (typeof us.model_id.literal !== 'string' || !ID_RE.test(us.model_id.literal)) problems.push('unit.usage.model_id.literal must be a model id')
          } else checkSelector(us.model_id, fmt, 'unit.usage.model_id', problems)
        }
      }
    }
  }

  const e = a.env
  if (e != null) {
    if (!isObj(e)) problems.push('env must be an object')
    else {
      for (const k of ['remove', 'remove_prefixes']) if (e[k] != null && (!Array.isArray(e[k]) || e[k].some(x => typeof x !== 'string'))) problems.push(`env.${k} must be a list of names`)
      if (e.set != null && (!isObj(e.set) || Object.values(e.set).some(v => v != null && typeof v !== 'string'))) problems.push('env.set must map names to text values')
    }
  }
  return problems
}

// ---------------------------------------------------------------------------------------
// Unit helpers

function substitute(arg, values) {
  return arg.replace(/\{(model|effort|cwd|prompt_file)\}/g, (m, name) => {
    const v = values[name]
    if (v == null) throw new Error(`the argument "${arg}" needs {${name}}, which has no value for this unit${name === 'effort' ? ' (the cell sets no effort: put effort flags in unit.effort_args)' : ''}`)
    return String(v)
  })
}

// The arguments of one unit before the placeholders are replaced: the arguments of the
// command, with the profile arguments and (when the cell sets an effort) the effort
// arguments put in.
function unitTemplate(unit, profile, withEffort) {
  const profileArgs = unit.profile_args?.[profile]
  if (!Array.isArray(profileArgs)) throw new Error(`no profile_args for the task profile "${profile}"`)
  const effortArgs = withEffort ? unit.effort_args ?? [] : []
  const out = []
  let placedProfile = false
  let placedEffort = false
  for (const a of unit.command.slice(1)) {
    if (a === '{profile_args}') {
      out.push(...profileArgs)
      placedProfile = true
    } else if (a === '{effort_args}') {
      out.push(...effortArgs)
      placedEffort = true
    } else out.push(a)
  }
  if (!placedProfile) out.push(...profileArgs)
  if (!placedEffort) out.push(...effortArgs)
  return out
}

/** The argument list of one unit, with placeholders replaced. Exported for tests. */
export function buildUnitArgs(unit, { model, effort, cwd, promptFile, profile }) {
  const values = { model, effort, cwd, prompt_file: promptFile }
  return unitTemplate(unit, profile, effort != null).map(a => substitute(a, values))
}

function cleanModelId(s) {
  const t = String(s).trim().replace(/[^A-Za-z0-9_.:/@+-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 96)
  return ID_RE.test(t) ? t : null
}

function cacheTtl(u) {
  if (u.cache_write_5m && u.cache_write_1h) return 'mixed'
  if (u.cache_write_1h) return '1h'
  if (u.cache_write_5m) return '5m'
  return null
}

/**
 * Normalized usage from a unit's parsed output.
 *
 * `named` says where the model id comes from: "output" when the output named it, "missing"
 * when usage.model_id is a selector and the output holds no model id there, "config" when
 * the configuration states it or names no model_id (the model of the cell is used).
 *
 * @returns {{ byModel: object, error: string|null, named?: 'output'|'missing'|'config' }}
 */
export function usageFromOutput(doc, usage, format, cellModel) {
  const get = k => (usage[k] == null ? { found: false, value: 0 } : readNumber(doc, usage[k], format))
  const f = {}
  for (const k of USAGE_FIELDS) f[k] = get(k)
  if (!f.input.found && !f.output.found) return { byModel: {}, error: 'the harness reported no token usage (no token counts found in the output)' }
  const int = x => Math.max(0, Math.round(x))
  const n = emptyUsage()
  const cacheRead = int(f.cache_read.value)
  const w5 = int(f.cache_write_5m.value)
  const w1 = int(f.cache_write_1h.value)
  let input = Math.round(f.input.value)
  if (usage.input_includes_cache_read) input -= cacheRead
  if (usage.input_includes_cache_write) input -= w5 + w1
  if (input < 0) return { byModel: {}, error: 'input tokens are fewer than the cache tokens the configuration says they include: check input_includes_cache_read and input_includes_cache_write' }
  let output = int(f.output.value)
  let reasoning = null
  if (f.reasoning.found) {
    reasoning = int(f.reasoning.value)
    if (!usage.output_includes_reasoning) output += reasoning
    if (reasoning > output) return { byModel: {}, error: 'reasoning tokens exceed output tokens: check output_includes_reasoning' }
  }
  n.input = input
  n.cache_read = cacheRead
  n.cache_write_5m = w5
  n.cache_write_1h = w1
  n.output = output
  n.reasoning = reasoning
  if (f.requests.found) n.requests = int(f.requests.value)

  let model = cellModel
  let named = 'config'
  if (usage.model_id != null) {
    if (isObj(usage.model_id)) model = usage.model_id.literal
    else {
      const ids = [...new Set(readRaw(doc, usage.model_id, format).filter(v => typeof v === 'string').map(cleanModelId).filter(Boolean))]
      if (ids.length > 1) return { byModel: {}, error: `the output names ${ids.length} models; this adapter attributes a unit's tokens to one model` }
      named = ids.length === 1 ? 'output' : 'missing'
      if (ids.length === 1) model = ids[0]
    }
  }
  // The same rule as in every adapter: a unit with no tokens at all is not a measurement.
  if (n.input + n.cache_read + n.cache_write_5m + n.cache_write_1h + n.output === 0) {
    return { byModel: { [model]: n }, error: 'the harness reported no token usage (the token counts in the output are zero)', named }
  }
  return { byModel: { [model]: n }, error: null, named }
}

function matchBilling(value, b) {
  if (value == null) return null
  for (const k of ['api_key', 'credits', 'subscription']) {
    if (Array.isArray(b[k]) && b[k].some(x => x === value || String(x) === String(value))) return k
  }
  return null
}

function readBillingValue(doc, b, format) {
  const raw = readRaw(doc, b.value, format)
  const v = raw.find(x => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean')
  return v === undefined ? null : v
}

// ---------------------------------------------------------------------------------------
// Manual meter input

function defaultAsk(question) {
  return new Promise(resolve => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    rl.question(question, answer => {
      rl.close()
      resolve(answer)
    })
  })
}

const SCALE_PROMPT = {
  percent_used: 'percent used (0 to 100)',
  percent_remaining: 'percent remaining (0 to 100)',
  fraction_used: 'fraction used (0 to 1)',
  fraction_remaining: 'fraction remaining (0 to 1)',
  count_used: 'amount used',
  count_remaining: 'amount remaining',
}

// ---------------------------------------------------------------------------------------
// Adapter

export function createAdapter(account, ctx = {}) {
  const problems = checkCommandConfig(account)
  if (problems.length) throw new Error(`account ${account?.id ?? '?'} (command adapter):\n  - ${problems.join('\n  - ')}`)

  const vendor = account.vendor
  const surface = account.surface ?? 'cli'
  const meter = { ...account.meter, format: account.meter.format ?? 'json' }
  const manual = meter.manual === true
  const unit = { ...account.unit, prompt_via: account.unit.prompt_via ?? 'stdin', output: account.unit.output ?? 'text' }
  const envCfg = account.env ?? {}
  const remove = envCfg.remove ?? []
  const removePrefixes = envCfg.remove_prefixes ?? []
  const built = buildEnv(ctx.env ?? process.env, { remove, removePrefixes, set: envCfg.set ?? {} })
  const env = built.env
  const envScrubbed = remove.length + removePrefixes.length > 0
  const ask = ctx.ask ?? defaultAsk
  const isTTY = () => (ctx.isTTY != null ? ctx.isTTY : !!(process.stdin.isTTY && process.stdout.isTTY))

  const billingCfg = account.billing ?? 'unknown'
  const flags = new Set()
  if (billingCfg === 'assume_subscription') flags.add('billing_assumed')
  else if (billingCfg === 'unknown') flags.add('billing_unchecked')
  if (unit.usage === null) flags.add('usage_not_reported')
  if (manual) flags.add('meter_manual')
  // One step rule for the whole run, keyed by window id. See "Meter step" in the header.
  const stepFor = stepTracker()

  let probeBilling = 'unknown'

  const run = (command, opts) => runCommand(command[0], command.slice(1), { env, ...opts })

  function envBilling() {
    const names = isObj(billingCfg) ? billingCfg.api_key_env ?? [] : []
    const present = Object.keys(env).filter(k => names.some(n => n.toUpperCase() === k.toUpperCase()) && env[k] !== '')
    return present
  }

  async function checkBilling() {
    if (!isObj(billingCfg)) return { billing: 'unknown', source: billingCfg === 'assume_subscription' ? 'assumed by the configuration' : 'not checked' }
    const present = envBilling()
    if (present.length) return { billing: 'api_key', source: 'environment', problem: `variables that select API-key billing are set: ${present.join(', ')}` }
    if (!billingCfg.command) return { billing: 'unknown', source: 'environment only' }
    const r = await run(billingCfg.command, { cwd: ctx.scratchDir, timeoutMs: 60_000 })
    if (r.spawnError || r.timedOut || r.code !== 0) return { billing: 'unknown', source: 'command', problem: `the billing check failed (${describeFailure(r)})` }
    const fmt = billingCfg.format ?? 'json'
    const doc = parseOutput(r.stdout, fmt)
    const kind = matchBilling(readBillingValue(doc, billingCfg, fmt), billingCfg)
    if (!kind) return { billing: 'unknown', source: 'command', problem: 'the billing check printed no value listed in the configuration' }
    return { billing: kind, source: 'command' }
  }

  async function probe() {
    const problems = []
    const info = { meter: manual ? 'manual' : 'command', env_scrubbed: envScrubbed, env_removed: built.removed.length }
    let version = null
    if (account.version) {
      const v = await run(account.version.command, { cwd: ctx.scratchDir, timeoutMs: 30_000 })
      if (v.spawnError || v.code !== 0) {
        return { ok: false, version: null, billing: 'unknown', problems: [`cannot run the version command (${describeFailure(v)})`], info }
      }
      const text = `${v.stdout}\n${v.stderr}`
      const re = new RegExp(account.version.regex ?? '\\d+\\.\\d+(?:\\.\\d+)?(?:[-+][0-9A-Za-z.-]+)?')
      const m = re.exec(text)
      if (m) version = clip(scrub(m[1] ?? m[0]), 60)
      else problems.push('the version command printed nothing that matches version.regex')
    }
    const b = await checkBilling()
    probeBilling = b.billing
    info.billing_source = b.source
    if (b.problem) problems.push(b.problem)
    if (billingCfg === 'assume_subscription') info.note = 'billing is assumed by the configuration and reported as unknown'
    if (manual && !isTTY()) problems.push('the meter is typed in by hand (meter.manual), and there is no terminal: run this account by hand, not from the scheduler')
    if (!envScrubbed) problems.push('env.remove and env.remove_prefixes are empty: no variables are removed (results are flagged)')
    if (probeBilling === 'api_key' && !b.problem) problems.push('the billing check reports API-key billing, not the plan')
    // Blocking problems: no terminal for a manual meter, or a billing mode that is not the plan.
    // They come first, because the runner gives the first problem as the reason when it
    // does not start.
    const stops = p => p.startsWith('the meter is typed') || p.startsWith('variables that select') || p.startsWith('the billing check reports API-key')
    const blocking = problems.filter(stops)
    return { ok: blocking.length === 0, version, billing: probeBilling, problems: [...blocking, ...problems.filter(p => !stops(p))], info }
  }

  async function readManual() {
    const source = meter.source ?? 'manual'
    if (!isTTY()) return { ok: false, windows: [], source, free: true, error: 'the meter is typed in by hand and there is no terminal' }
    const windows = []
    for (const spec of meter.windows) {
      const what = spec.label ? ` (${spec.label})` : ''
      const unitText = spec.scale.startsWith('count_') ? `${SCALE_PROMPT[spec.scale]} of ${spec.limit}` : SCALE_PROMPT[spec.scale]
      const question = `Meter window "${spec.id}"${what}: type the ${unitText} as shown${spec.optional ? ', or leave empty to skip' : ''}: `
      let value = null
      for (let attempt = 0; attempt < 3 && value == null; attempt++) {
        let answer
        try {
          answer = String((await ask(question)) ?? '').trim()
        } catch {
          return { ok: false, windows: [], source, free: true, error: 'the meter reading was cancelled' }
        }
        if (answer === '' && spec.optional) break
        if (/^(q|quit)$/i.test(answer)) return { ok: false, windows: [], source, free: true, error: 'the meter reading was cancelled' }
        const n = toNumber(answer)
        if (n == null) continue
        const c = convertReading(spec.scale, n, spec.limit ?? null, spec.step_pp ?? null, spec.step_count ?? null)
        if (c.error) continue
        value = n
      }
      if (value == null) {
        if (spec.optional) continue
        return { ok: false, windows: [], source, free: true, error: `no valid value was typed for window ${spec.id}` }
      }
      const w = windowFromSpec(spec, value, spec.limit ?? null, null, stepFor)
      windows.push(w.window)
    }
    return { ok: true, windows, source, free: true, note: 'typed in by the person at the terminal' }
  }

  async function readMeter() {
    if (manual) return readManual()
    const source = meter.source ?? 'command'
    const free = meter.free === true
    const r = await run(meter.command, { cwd: ctx.scratchDir, timeoutMs: (meter.timeout_seconds ?? 120) * 1000 })
    if (r.spawnError || r.timedOut || r.code !== 0) return { ok: false, windows: [], source, free, error: `the meter command failed (${describeFailure(r)})` }
    const doc = parseOutput(r.stdout, meter.format)
    if (doc == null) return { ok: false, windows: [], source, free, error: `the meter output is not ${meter.format === 'text' ? 'text' : 'JSON'}` }
    const { windows, errors } = windowsFromOutput(doc, meter, stepFor)
    if (errors.length) return { ok: false, windows: [], source, free, error: clip(errors.join('; ')) }
    if (!windows.length) return { ok: false, windows: [], source, free, error: 'no meter window could be read' }
    return { ok: true, windows, source, free, overage: null }
  }

  function unitBilling(doc) {
    if (isObj(unit.billing)) {
      const kind = matchBilling(readBillingValue(doc, unit.billing, unit.output), unit.billing)
      return kind ?? 'unknown'
    }
    return probeBilling
  }

  async function runUnit({ prompt, profile, cell, cwd, timeoutMs }) {
    const base = {
      ok: false,
      usage_by_model: {},
      turns: null,
      reported_cost_usd: null,
      billing: probeBilling,
      overage: null,
      effort_effective: null,
      cache_ttl: null,
      error: null,
      duration_ms: 0,
      limited: false,
    }
    let tmp = null
    try {
      let promptFile = null
      if (unit.prompt_via === 'file') {
        // Outside the work folder, so the task's files are not changed by the benchmark.
        tmp = await mkdtemp(path.join(ctx.promptDir ?? os.tmpdir(), 'llm-sub-bench-prompt-'))
        promptFile = path.join(tmp, 'prompt.txt')
        await writeFile(promptFile, prompt, 'utf8')
      }
      let args
      try {
        args = buildUnitArgs(unit, { model: cell.model, effort: cell.effort ?? null, cwd, promptFile, profile })
      } catch (e) {
        return { ...base, error: clip(scrub(e.message)) }
      }
      const r = await runCommand(unit.command[0], args, { cwd, env, input: unit.prompt_via === 'stdin' ? prompt : undefined, timeoutMs })
      const doc = parseOutput(r.stdout, unit.output)
      const out = { ...base, duration_ms: r.durationMs }

      let named = 'config'
      if (unit.usage) {
        const u = usageFromOutput(doc, unit.usage, unit.output, cell.model)
        out.usage_by_model = u.byModel
        if (u.error) out.error = clip(scrub(u.error))
        named = u.named ?? 'config'
        const only = Object.values(u.byModel)[0]
        if (only) out.cache_ttl = cacheTtl(only)
      }
      if (unit.turns) {
        const t = readNumber(doc, unit.turns, unit.output)
        if (t.found && Number.isInteger(t.value) && t.value >= 0) out.turns = t.value
      }
      if (unit.cost_usd) {
        const c = readNumber(doc, unit.cost_usd, unit.output)
        if (c.found && c.value >= 0) out.reported_cost_usd = c.value
      }
      out.billing = unitBilling(doc)
      if (unit.limited_regex && new RegExp(unit.limited_regex).test(`${r.stdout}\n${r.stderr}`)) out.limited = true

      const s = unit.success ?? {}
      const codesRaw = s.exit_codes ?? s.exit_code ?? 0
      const codes = Array.isArray(codesRaw) ? codesRaw : [codesRaw]
      let error = null
      if (r.spawnError || r.timedOut || !codes.includes(r.code)) error = describeFailure(r)
      else if (s.path) {
        const vals = selectPath(doc, s.path)
        const want = 'equals' in s ? s.equals : true
        if (!vals.length) error = 'the success field was not found in the output'
        else if (!vals.every(v => v === want)) error = 'the harness reported that the run failed'
      } else if (s.regex && !new RegExp(s.regex).test(r.stdout)) error = 'the output does not show a successful run'
      if (!error && unit.output !== 'text' && doc == null) error = `the output is not ${unit.output === 'jsonl' ? 'JSON lines' : 'JSON'}`
      if (!error && out.limited) error = 'the harness reported that a limit was reached'
      if (error) out.error = clip(scrub(error))
      // The same rule as in every adapter: the unit fails when the output names another
      // model than the cell asked for. See "Model check" in the header.
      if (!out.error && named === 'output') {
        const other = substitutedModel(cell.model, out.usage_by_model)
        if (other) out.error = clip(`the unit ran on ${scrub(other)}, not on ${cell.model}`)
      }
      if (!out.error && named === 'missing') flags.add('reported_model_unreadable')
      out.ok = !out.error
      return out
    } finally {
      if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {})
    }
  }

  return {
    id: ID,
    vendor,
    surface,
    probe,
    readMeter,
    runUnit,
    envScrubbed,
    manual,
    // Run-level flags for the result file. The runner copies them into the result after
    // the login check and again at the end of the run, so a flag set by a unit is kept.
    get flags() {
      return [...flags].sort()
    },
  }
}
