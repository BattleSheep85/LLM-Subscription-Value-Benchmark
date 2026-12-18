// Write result files and push them to the repository that hosts the site.

import os from 'node:os'
import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { runCommand, sleep } from './proc.mjs'
import { validateResult, accountIdProblem, submitterProblem } from '../shared/schema.mjs'

// The same rule as for run_id in shared/schema.mjs.
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{5,119}$/

/**
 * Where a result file goes: <results_dir>/<submitter>/<account id>/<run id>.json.
 * Throws when one of the three names is not a safe folder or file name, so a result can
 * never be written outside results_dir.
 */
export function resultPath(resultsDir, result) {
  const submitter = result?.submitter
  const account = result?.account?.id
  const runId = result?.run_id
  const refuse = why => new Error(`cannot build the path of the result file: ${why}`)
  const s = submitterProblem(submitter)
  if (s) throw refuse(`the submitter ${s}`)
  const a = accountIdProblem(account)
  if (a) throw refuse(`the account id ${a}`)
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) throw refuse('the run id has an invalid format')
  const file = path.join(resultsDir, submitter, account, `${runId}.json`)
  // A second check that does not depend on the name rules above.
  const rel = path.relative(path.resolve(resultsDir), path.resolve(file))
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep).length !== 3) throw refuse('it would leave the results folder')
  return file
}

export async function writeResult(resultsDir, result) {
  const file = resultPath(resultsDir, result)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(result, null, 1)}\n`)
  return file
}

/** Folder for results that could not go to results_dir. It is outside the results folder and is never published. */
export function unsavedDir(workDir) {
  return path.join(workDir || os.tmpdir(), 'llm-sub-bench-unsaved')
}

/**
 * Keep a result outside results_dir: for a run whose result file could not be written, or
 * whose result did not pass the checks. The run used plan allowance, so its record must
 * not be lost. Never throws.
 * @returns {Promise<string|null>}  the file, or null when this write failed too
 */
export async function writeUnsaved(dir, result) {
  try {
    const safe = String(result?.run_id ?? 'run').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 100) || 'run'
    const file = path.join(dir, `${safe}-${Date.now().toString(36)}-${process.pid}.json`)
    await mkdir(dir, { recursive: true })
    await writeFile(file, `${JSON.stringify(result, null, 1)}\n`, { flag: 'wx' })
    return file
  } catch {
    return null
  }
}

/**
 * Write a result file. A failed write does not throw and does not lose the run: the
 * result goes to `fallbackDir` instead.
 * @returns {Promise<{saved: boolean, file: string|null, error: string|null}>}  `file` is
 *          the result file when saved, else the fallback file (null when that failed too)
 */
export async function saveResult(resultsDir, result, { fallbackDir }) {
  try {
    return { saved: true, file: await writeResult(resultsDir, result), error: null }
  } catch (e) {
    return { saved: false, file: await writeUnsaved(fallbackDir, result), error: String(e.message || e) }
  }
}

async function runGit(repoDir, args, timeoutMs = 120_000) {
  const r = await runCommand('git', args, { cwd: repoDir, timeoutMs })
  return { ok: r.code === 0 && !r.spawnError, stdout: r.stdout, out: `${r.stdout}${r.stderr}`.trim() }
}

/**
 * Result files under resultsDir that git does not track and that are valid. A run that was
 * stopped before it could publish leaves such files, and no later run would add them.
 * A file counts only when it passes validateResult (which includes the private data check)
 * and sits at the path that its own content names. Files that git tracks are left alone.
 *
 * @returns {Promise<{files: string[], skipped: string[]}>}  absolute paths
 */
export async function untrackedResults(repoDir, resultsDir) {
  const out = { files: [], skipped: [] }
  const rel = path.relative(repoDir, resultsDir)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return out
  const r = await runGit(repoDir, ['ls-files', '--others', '--exclude-standard', '-z', '--', rel || '.'])
  if (!r.ok) return out
  for (const name of r.stdout.split('\0').filter(n => n.endsWith('.json'))) {
    const file = path.resolve(repoDir, name)
    try {
      const result = JSON.parse(await readFile(file, 'utf8'))
      if (validateResult(result).length === 0 && path.resolve(resultPath(resultsDir, result)) === file) out.files.push(file)
      else out.skipped.push(file)
    } catch {
      out.skipped.push(file)
    }
  }
  return out
}

/**
 * Commit the given files and push. Uses the machine's own git login.
 *
 * With `resultsDir`, valid result files there that git does not track yet are added too
 * (see untrackedResults). The push comes first, and a pull with rebase only after a push
 * that failed. The benchmark publishes after each account, and a pull can change the code
 * in the checkout: it must not happen more often than needed in the middle of a run.
 * A failed push is tried again after a pause (`retryWaitMs`, doubled each time). A commit
 * whose push failed stays in the checkout, and the next call pushes it.
 *
 * @returns {Promise<{ok: boolean, detail: string}>}
 */
export async function publish(repoDir, files, { remote = 'origin', branch = 'main', message, resultsDir = null, retryWaitMs = 2000 } = {}) {
  const outside = f => f.startsWith('..') || path.isAbsolute(f)
  if (files.map(f => path.relative(repoDir, f)).some(outside)) return { ok: false, detail: 'result files are outside the repository' }
  const cur = await runGit(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!cur.ok) return { ok: false, detail: 'not a git repository' }
  if (cur.out !== branch) return { ok: false, detail: `the checkout is on branch "${cur.out}", not "${branch}": results were written but not pushed` }
  const earlier = resultsDir ? (await untrackedResults(repoDir, resultsDir)).files.filter(f => !files.some(x => path.resolve(x) === f)) : []
  const rel = [...files, ...earlier].map(f => path.relative(repoDir, f))
  let committed = false
  if (rel.length) {
    let r = await runGit(repoDir, ['add', '--', ...rel])
    if (!r.ok) return { ok: false, detail: `git add failed: ${r.out.slice(0, 200)}` }
    r = await runGit(repoDir, ['diff', '--cached', '--quiet', '--', ...rel])
    if (!r.ok) {
      r = await runGit(repoDir, ['commit', '-m', message, '--', ...rel])
      if (!r.ok) return { ok: false, detail: `git commit failed: ${r.out.slice(0, 200)}` }
      committed = true
    }
  }
  if (!committed) {
    // Nothing new to commit. A commit of an earlier run can still wait for its push (the
    // push failed then). It goes out now. Without a known state of the remote branch there
    // is nothing to compare, and nothing is pushed.
    const ahead = await runGit(repoDir, ['rev-list', '--count', `refs/remotes/${remote}/${branch}..HEAD`])
    if (!ahead.ok || !(Number(ahead.stdout.trim()) > 0)) return { ok: true, detail: 'nothing new to publish' }
  }
  const also = !committed ? ' (commits of an earlier run)' : earlier.length ? `, with ${earlier.length} result file${earlier.length > 1 ? 's' : ''} of earlier runs that were not published` : ''
  let wait = retryWaitMs
  for (let attempt = 1; attempt <= 5; attempt++) {
    let push = await runGit(repoDir, ['push', remote, `HEAD:${branch}`])
    if (!push.ok) {
      const pull = await runGit(repoDir, ['pull', '--rebase', '--autostash', remote, branch])
      if (pull.ok) push = await runGit(repoDir, ['push', remote, `HEAD:${branch}`])
      else await runGit(repoDir, ['rebase', '--abort'])
    }
    if (push.ok) return { ok: true, detail: `pushed to ${remote}/${branch}${also}` }
    if (attempt === 5) return { ok: false, detail: `push failed after 5 attempts: ${push.out.slice(-200)}. The commit stays in the checkout and goes out with the next publish` }
    await sleep(wait)
    wait *= 2
  }
  return { ok: false, detail: 'push failed' }
}
