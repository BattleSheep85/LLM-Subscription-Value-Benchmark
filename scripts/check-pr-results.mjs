#!/usr/bin/env node
// Submitter check for pull requests that change result files.
//
// usage: node scripts/check-pr-results.mjs --author <login> [--maintainers a,b]
//          [--files-from <file> | --files-from -] [file ...]
//
// Every changed path under data/results/ must sit in the folder of the pull request's
// author: data/results/<author>/<account>/<run>.json. So one person cannot file runs under
// another name, or change or delete another person's runs. Login names compare without
// regard to case, as GitHub logins do. Authors listed in --maintainers may change any
// folder (for example to remove a broken file); the check then passes with a note.
//
// The folder and file names follow the same rules as the fields inside a result file: the
// submitter rule, the account id rule and the run id rule of shared/schema.mjs. A name
// outside those rules fails here, before any file is opened. A maintainer may still change
// such a path (to remove a broken file), and the check then prints a note.
//
// That the "submitter" field inside each file matches its folder is checked separately by
// `node bench/cli.mjs validate`.
//
// The file list is one path per line (the output of `git diff --name-only`). Paths use
// forward slashes, as git prints them. Exit code 0 when the check passes, 1 when it fails,
// 2 on a usage error.

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { accountIdProblem, submitterProblem } from '../shared/schema.mjs'

const PREFIX = 'data/results/'
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
// A run id (the same rule as in shared/schema.mjs), then ".json".
const RUN_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{5,119}\.json$/

// Why the three names of a result path are not allowed, or null.
function nameProblem(parts) {
  const s = submitterProblem(parts[0])
  if (s) return `the submitter folder "${parts[0].slice(0, 40)}" ${s}`
  const a = accountIdProblem(parts[1])
  if (a) return `the account folder "${parts[1].slice(0, 70)}" ${a} (allowed: letters, digits, "_", "." and "-", at most 64 characters)`
  if (!RUN_FILE_RE.test(parts[2])) return `the file name "${parts[2].slice(0, 130)}" is not a run id followed by ".json"`
  return null
}

/**
 * @param {string[]} files   changed paths, relative to the repository root
 * @param {string} author    pull request author's login
 * @param {{maintainers?: string[]}} [opts]
 * @returns {{ok: boolean, checked: string[], problems: string[], notes: string[]}}
 */
export function checkPrResults(files, author, opts = {}) {
  const problems = []
  const notes = []
  const checked = []
  const login = String(author ?? '').trim()
  if (!LOGIN_RE.test(login)) return { ok: false, checked, problems: [`the author login "${login.slice(0, 40)}" is not a valid GitHub login`], notes }
  const lower = login.toLowerCase()
  const maintainer = (opts.maintainers ?? []).some(m => m.toLowerCase() === lower)
  for (const raw of files) {
    const f = String(raw).trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!f || !f.startsWith(PREFIX)) continue
    checked.push(f)
    const parts = f.slice(PREFIX.length).split('/')
    if (parts.some(p => p === '..' || p === '.' || p === '')) {
      problems.push(`${f}: path is not in the form data/results/<submitter>/<account>/<run>.json`)
      continue
    }
    if (parts.length !== 3 || !parts[2].endsWith('.json')) {
      problems.push(`${f}: path is not in the form data/results/<submitter>/<account>/<run>.json`)
      continue
    }
    if (parts[0].toLowerCase() !== lower) {
      if (maintainer) notes.push(`${f}: in the folder of "${parts[0]}", changed by maintainer ${login}`)
      else problems.push(`${f}: is in the folder of "${parts[0]}", but the pull request author is "${login}". Put your results under data/results/${login}/ and set "submitter" to "${login}" in bench.config.json.`)
    }
    const bad = nameProblem(parts)
    if (bad) {
      if (maintainer) notes.push(`${f}: ${bad}, changed by maintainer ${login}`)
      else problems.push(`${f}: ${bad}`)
    }
  }
  return { ok: problems.length === 0, checked, problems, notes }
}

export function parseArgs(argv) {
  const o = { files: [], maintainers: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`)
      return argv[++i]
    }
    if (a === '--author') o.author = next()
    else if (a === '--maintainers') o.maintainers.push(...next().split(',').map(s => s.trim()).filter(Boolean))
    else if (a === '--files-from') o.filesFrom = next()
    else if (a === '--help' || a === '-h') o.help = true
    else if (a.startsWith('--')) throw new Error(`unknown option: ${a}`)
    else o.files.push(a)
  }
  return o
}

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

export async function main(argv) {
  let o
  try {
    o = parseArgs(argv)
    if (o.help) {
      console.log('usage: node scripts/check-pr-results.mjs --author <login> [--maintainers a,b] [--files-from <file>|-] [file ...]')
      return 0
    }
    if (!o.author) throw new Error('--author is required')
  } catch (e) {
    console.error(e.message)
    return 2
  }
  let files = [...o.files]
  if (o.filesFrom) {
    const text = o.filesFrom === '-' ? await readStdin() : await readFile(o.filesFrom, 'utf8')
    files.push(...text.split(/\r?\n/))
  }
  files = files.map(f => f.trim()).filter(Boolean)
  const r = checkPrResults(files, o.author, { maintainers: o.maintainers })
  for (const n of r.notes) console.log(`note: ${n}`)
  for (const p of r.problems) console.error(p)
  if (r.ok) console.log(`OK: ${r.checked.length} changed result file(s), all in the author's folder${r.notes.length ? ' or changed by a maintainer' : ''}`)
  else console.error(`${r.problems.length} problem(s) with result files in this pull request`)
  return r.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    code => process.exit(code),
    e => {
      console.error(e.message)
      process.exit(1)
    },
  )
}
