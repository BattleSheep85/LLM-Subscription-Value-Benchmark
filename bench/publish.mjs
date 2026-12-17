// Write result files and push them to the repository that hosts the site.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { runCommand, sleep } from './proc.mjs'

export function resultPath(resultsDir, result) {
  return path.join(resultsDir, result.submitter, result.account.id, `${result.run_id}.json`)
}

export async function writeResult(resultsDir, result) {
  const file = resultPath(resultsDir, result)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(result, null, 1)}\n`)
  return file
}

async function git(repoDir, args, timeoutMs = 120_000) {
  const r = await runCommand('git', args, { cwd: repoDir, timeoutMs })
  return { ok: r.code === 0 && !r.spawnError, out: `${r.stdout}${r.stderr}`.trim() }
}

/**
 * Commit the given files and push. Uses the machine's own git login. Retries the push
 * after a rebase when the remote moved, and after a pause on a network error.
 * @returns {Promise<{ok: boolean, detail: string}>}
 */
export async function publish(repoDir, files, { remote = 'origin', branch = 'main', message }) {
  const rel = files.map(f => path.relative(repoDir, f))
  if (rel.some(f => f.startsWith('..'))) return { ok: false, detail: 'result files are outside the repository' }
  const cur = await git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!cur.ok) return { ok: false, detail: 'not a git repository' }
  if (cur.out !== branch) return { ok: false, detail: `the checkout is on branch "${cur.out}", not "${branch}": results were written but not pushed` }
  let r = await git(repoDir, ['add', '--', ...rel])
  if (!r.ok) return { ok: false, detail: `git add failed: ${r.out.slice(0, 200)}` }
  r = await git(repoDir, ['diff', '--cached', '--quiet'])
  if (r.ok) return { ok: true, detail: 'nothing new to publish' }
  r = await git(repoDir, ['commit', '-m', message, '--', ...rel])
  if (!r.ok) return { ok: false, detail: `git commit failed: ${r.out.slice(0, 200)}` }
  let wait = 2000
  for (let attempt = 1; attempt <= 5; attempt++) {
    const pull = await git(repoDir, ['pull', '--rebase', '--autostash', remote, branch])
    const push = pull.ok ? await git(repoDir, ['push', remote, `HEAD:${branch}`]) : pull
    if (push.ok) return { ok: true, detail: `pushed to ${remote}/${branch}` }
    if (!pull.ok) await git(repoDir, ['rebase', '--abort'])
    if (attempt === 5) return { ok: false, detail: `push failed after 5 attempts: ${push.out.slice(-200)}` }
    await sleep(wait)
    wait *= 2
  }
  return { ok: false, detail: 'push failed' }
}
