import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { FLAGS, FLAG_LEVELS, flagInfo, flagPrefix } from '../shared/flags.mjs'
import { usable } from '../shared/analyze.mjs'

// shared/flags.mjs is the one list of run flags. These tests read the code that sets
// flags and compare it with the list, in both directions.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCANNED = ['bench', 'shared']
const LIST_FILE = path.join('shared', 'flags.mjs')

// `flag: 'wx'` is an option of writeFile, not a run flag.
const NOT_RUN_FLAGS = new Set(['wx'])

// Places that set a flag from a variable. Each one passes on flags that another line set
// from a literal: the adapter's own list, a stop reason, or the flags of the cost function.
// A new variable here needs a look, so the test names the ones it knows.
const KNOWN_VARIABLES = new Set(['f', 'stop.flag'])

async function listFiles(rel) {
  const out = []
  for (const e of await readdir(path.join(ROOT, rel), { withFileTypes: true })) {
    const child = path.join(rel, e.name)
    if (e.isDirectory()) out.push(...(await listFiles(child)))
    else if (e.name.endsWith('.mjs')) out.push(child)
  }
  return out
}

/** Every flag literal in a source text, and every flag set from a variable. */
export function flagsInSource(text) {
  const literals = []
  const variables = []
  const take = s => {
    // A template such as `window_reset_midrun:${w.id}` is listed by its prefix.
    const id = flagPrefix(s.replace(/\$\{[^}]*\}/g, ''))
    if (id && !NOT_RUN_FLAGS.has(id)) literals.push(id)
  }
  // flags.add('x'), flags.push('x'), addFlag('x'), flags.includes('x'), flags.has('x')
  for (const m of text.matchAll(/\b(?:flags\.(?:add|push|includes|has)|addFlag)\(\s*(['"`])((?:(?!\1).)+)\1/g)) take(m[2])
  // The same calls with a variable.
  for (const m of text.matchAll(/\b(?:flags\.(?:add|push)|addFlag)\(\s*([A-Za-z_$][\w$.]*)\s*\)/g)) variables.push(m[1])
  // { flag: 'x' }
  for (const m of text.matchAll(/\bflag:\s*(['"`])((?:(?!\1).)+)\1/g)) take(m[2])
  // flags: ['x', 'y']
  for (const m of text.matchAll(/\bflags:\s*\[([^\]]*)\]/g)) for (const s of m[1].matchAll(/(['"`])((?:(?!\1).)+)\1/g)) take(s[2])
  return { literals, variables }
}

async function scan() {
  const where = new Map() // id -> files
  const variables = new Map()
  let files = 0
  for (const dir of SCANNED) {
    for (const file of await listFiles(dir)) {
      if (file === LIST_FILE) continue
      files++
      const found = flagsInSource(await readFile(path.join(ROOT, file), 'utf8'))
      for (const id of found.literals) where.set(id, [...(where.get(id) ?? []), file])
      for (const v of found.variables) variables.set(v, [...(variables.get(v) ?? []), file])
    }
  }
  return { where, variables, files }
}

test('the scanner finds every way the code writes a flag', () => {
  const src = [
    "flags.add('plain_one')",
    'flags.add(`with_suffix:${w.id}`)',
    "if (!flags.includes('pushed_one')) flags.push('pushed_one')",
    "addFlag('from_adapter')",
    "return { status: 'cap', flag: 'in_object', detail: 'x' }",
    "return { usd: null, flags: ['in_list', \"second_in_list\"] }",
    "await writeFile(file, body, { flag: 'wx' })",
    'flags.add(stop.flag)',
    'for (const f of c.flags) flags.add(f)',
  ].join('\n')
  const { literals, variables } = flagsInSource(src)
  assert.deepEqual([...new Set(literals)].sort(), ['from_adapter', 'in_list', 'in_object', 'plain_one', 'pushed_one', 'second_in_list', 'with_suffix'])
  assert.deepEqual(variables.sort(), ['f', 'stop.flag'])
})

test('every flag the code sets has an entry in the flag list', async () => {
  const { where, files } = await scan()
  assert.ok(files >= 15, `expected to scan bench/ and shared/, scanned ${files} files`)
  assert.ok(where.size >= 30, `expected to find the flags of the runner, the adapters and the analysis, found ${where.size}`)
  const listed = new Set(FLAGS.map(f => f.id))
  const missing = [...where].filter(([id]) => !listed.has(id)).map(([id, fs]) => `${id} (${[...new Set(fs)].join(', ')})`)
  assert.deepEqual(missing, [], `flags with no entry in shared/flags.mjs:\n${missing.join('\n')}`)
})

test('every entry in the flag list is set somewhere in the code', async () => {
  const { where } = await scan()
  const unused = FLAGS.filter(f => !where.has(f.id)).map(f => f.id)
  assert.deepEqual(unused, [], `entries in shared/flags.mjs that no code sets: ${unused.join(', ')}`)
})

test('a flag set from a variable is one the test knows about', async () => {
  const { variables } = await scan()
  const unknown = [...variables].filter(([v]) => !KNOWN_VARIABLES.has(v)).map(([v, fs]) => `${v} (${[...new Set(fs)].join(', ')})`)
  assert.deepEqual(unknown, [], `a flag is set from a variable this test does not know. Check that its values are in shared/flags.mjs, then add the variable here:\n${unknown.join('\n')}`)
})

test('each entry has an id, a label, one sentence and a level', () => {
  const ids = FLAGS.map(f => f.id)
  assert.deepEqual(ids, [...ids].sort(), 'the list is in alphabetical order')
  assert.equal(new Set(ids).size, ids.length, 'no id twice')
  const labels = FLAGS.map(f => f.label)
  assert.equal(new Set(labels).size, labels.length, 'no label twice')
  for (const f of FLAGS) {
    assert.deepEqual(Object.keys(f).sort(), ['id', 'label', 'level', 'text'], f.id)
    // The form the runner accepts for a flag, with no colon: the colon starts the suffix.
    assert.match(f.id, /^[a-z0-9][a-z0-9_]{0,95}$/, f.id)
    assert.ok(f.label.length >= 3 && f.label.length <= 40, `${f.id}: label length`)
    assert.ok(!/[.:]$/.test(f.label), `${f.id}: a label has no end mark`)
    assert.match(f.text, /^[A-Z][^.!?]*\.$/, `${f.id}: the text is one sentence that ends with a period`)
    assert.ok(f.text.length <= 220, `${f.id}: the text is short`)
    assert.ok(!/[;\u2014\u2013]/.test(f.text + f.label), `${f.id}: no semicolon and no dash as punctuation`)
    assert.ok(FLAG_LEVELS.includes(f.level), `${f.id}: level`)
  }
})

test('the level "excludes" is true to the code that leaves runs out', async () => {
  const run = flags => ({ status: 'ok', n_readings: 4, n_units: 3, flags })
  assert.equal(usable(run([])), true)
  // The runner stores a run with this flag as an error, and usable() refuses an error.
  const BY_STATUS = ['result_sanitized']
  const runner = await readFile(path.join(ROOT, 'bench', 'runner.mjs'), 'utf8')
  for (const id of BY_STATUS) {
    const at = runner.indexOf(`flags.add('${id}')`)
    assert.ok(at > 0, `${id} is set in the runner`)
    assert.match(runner.slice(at, at + 200), /build\('error'/, `${id}: the runner stores the run as an error`)
    assert.equal(usable({ ...run([id]), status: 'error' }), false)
  }
  for (const f of FLAGS) {
    const out = !usable(run([f.id])) || BY_STATUS.includes(f.id)
    assert.equal(f.level === 'excludes', out, `${f.id}: level "${f.level}", and usable() ${usable(run([f.id])) ? 'takes' : 'refuses'} a run with it`)
  }
})

test('flagInfo: a suffix after the colon, and a flag with no entry', () => {
  assert.equal(flagPrefix('window_reset_midrun:weekly'), 'window_reset_midrun')
  assert.equal(flagPrefix('unit_failed'), 'unit_failed')
  const w = flagInfo('window_reset_midrun:weekly:model-a')
  assert.equal(w.id, 'window_reset_midrun')
  assert.equal(w.suffix, 'weekly:model-a')
  assert.equal(w.known, true)
  assert.equal(w.label, FLAGS.find(f => f.id === 'window_reset_midrun').label)
  assert.equal(flagInfo('unit_failed').suffix, null)
  // A result file can carry a flag that this version of the list does not know. The page
  // shows its id and does not hide it.
  const u = flagInfo('made_up_flag:x')
  assert.equal(u.known, false)
  assert.equal(u.label, 'made_up_flag')
  assert.equal(u.suffix, 'x')
  assert.ok(FLAG_LEVELS.includes(u.level))
})
