// The standard workload: three small coding tasks on one fixture project.
//
// Every vendor gets the same files and the same prompt text, byte for byte. The prompts
// read like ordinary requests and do not mention a benchmark. Each task runs in a fresh
// copy of the fixture and a fresh agent session, so no task sees another task's context.
//
// The tasks are deliberately small. The benchmark measures how much plan allowance a
// fixed piece of work costs, so the work has to be the same every week and cheap enough
// to repeat. It is not a test of model quality: `task_ok` is recorded so that a run where
// the agent gave up early (and so used few tokens) is visible, and for no other reason.

import { cp, mkdir, readFile, writeFile, readdir, rm, copyFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const FIXTURE_BASE = path.join(HERE, 'fixture', 'base')
const ACCEPTANCE_DIR = path.join(HERE, 'fixture', 'acceptance')

/**
 * @typedef {Object} Task
 * @property {string} id
 * @property {string} prompt
 * @property {'read'|'edit'} profile       rights the agent needs: read files, or read and edit files and run the test command
 * @property {{file: string, find: string, replace: string}[]} mutations  changes applied to the fixture before the run
 * @property {string[]} protectedFiles     files the agent must not change for the task to count as done
 * @property {string|null} acceptance      hidden test file copied in after the run
 * @property {boolean} mustLeaveUnchanged  the task is read-only: a changed or deleted file fails the check, a new file does not
 */

/** @type {Task[]} */
export const TASKS = [
  {
    id: 'explain',
    profile: 'read',
    prompt:
      'In this project, explain how `reorderQuantity` in src/inventory.mjs decides how many units to order. ' +
      'Answer in at most 150 words. Do not change any files.',
    mutations: [],
    protectedFiles: [],
    acceptance: null,
    mustLeaveUnchanged: true,
  },
  {
    id: 'bugfix',
    profile: 'edit',
    prompt:
      'A test in this project fails. Find the cause and fix the code, not the test. ' +
      'Run `node --test` to confirm that all tests pass. Reply with one sentence when you are done.',
    mutations: [
      {
        file: 'src/pricing.mjs',
        find: 'if (quantity >= tier.minQuantity && tier.minQuantity > best) {',
        replace: 'if (quantity > tier.minQuantity && tier.minQuantity > best) {',
      },
    ],
    protectedFiles: ['test/inventory.test.mjs', 'test/pricing.test.mjs', 'test/report.test.mjs'],
    acceptance: null,
    mustLeaveUnchanged: false,
  },
  {
    id: 'feature',
    profile: 'edit',
    prompt:
      'Add a function `summarizeByCategory(items)` to src/report.mjs. It returns an array of ' +
      '`{ category, count, totalValue }` objects, one per category, sorted by category name. `count` is the number of ' +
      'items in the category and `totalValue` is the sum of price times quantity, rounded to cents. ' +
      'Add tests for it in test/report.test.mjs, then run `node --test` and make sure everything passes. ' +
      'Reply with one sentence when you are done.',
    mutations: [],
    protectedFiles: ['test/inventory.test.mjs', 'test/pricing.test.mjs'],
    acceptance: 'feature.acceptance.test.mjs',
    mustLeaveUnchanged: false,
  },
]

export const SUITE = TASKS.map(t => t.id)

export function getTask(id) {
  const t = TASKS.find(x => x.id === id)
  if (!t) throw new Error(`unknown task: ${id}`)
  return t
}

async function listFiles(dir, rel = '') {
  const out = []
  for (const ent of await readdir(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name
    if (ent.isDirectory()) out.push(...(await listFiles(dir, r)))
    else if (ent.isFile()) out.push(r)
  }
  return out.sort()
}

async function hashTree(dir) {
  const hashes = {}
  for (const f of await listFiles(dir)) {
    hashes[f] = createHash('sha256').update(await readFile(path.join(dir, f))).digest('hex')
  }
  return hashes
}

/**
 * Identity of the workload: a hash over the fixture files, the mutations and the prompts.
 * Published with the protocol version so that any change to the workload is visible.
 */
export async function workloadFingerprint() {
  const h = createHash('sha256')
  const tree = await hashTree(FIXTURE_BASE)
  h.update(JSON.stringify(tree))
  h.update(JSON.stringify(TASKS.map(t => ({ id: t.id, prompt: t.prompt, mutations: t.mutations, profile: t.profile }))))
  for (const f of (await listFiles(ACCEPTANCE_DIR))) h.update(await readFile(path.join(ACCEPTANCE_DIR, f)))
  return h.digest('hex').slice(0, 16)
}

/**
 * Create a fresh copy of the fixture for one task.
 * @returns {Promise<{dir: string, before: Record<string, string>}>}
 */
export async function prepareFixture(taskId, destDir) {
  const task = getTask(taskId)
  await rm(destDir, { recursive: true, force: true })
  await mkdir(path.dirname(destDir), { recursive: true })
  await cp(FIXTURE_BASE, destDir, { recursive: true })
  for (const m of task.mutations) {
    const p = path.join(destDir, m.file)
    const text = await readFile(p, 'utf8')
    if (!text.includes(m.find)) throw new Error(`fixture mutation did not match in ${m.file}`)
    await writeFile(p, text.replace(m.find, m.replace))
  }
  return { dir: destDir, before: await hashTree(destDir) }
}

function runTests(dir, timeoutMs = 120_000) {
  // NODE_TEST_CONTEXT is set when this process itself runs under `node --test`. A child
  // that inherits it reports to a parent runner and exits 0 even when tests fail.
  const env = { ...process.env, NODE_OPTIONS: '' }
  delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--test'], { cwd: dir, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env })
  return r.status === 0
}

/**
 * Check whether the agent did the task. Runs the fixture's tests, which executes code the
 * agent wrote, inside the work folder.
 *
 * The read-only task compares only the files that were in the folder before the run. Each
 * of them must still be there with the same bytes. A file that is new does not fail the
 * task: some harnesses keep a history, a cache or a log inside the project folder, and
 * where a harness stores its own state says nothing about the work. The rule is the same
 * for every harness.
 *
 * `files_created` counts the regular files that are in the folder after the run and were
 * not there before, in any task. The check cannot tell whether the harness or the model
 * made them. It is a note for the record. It never changes `task_ok`. It is null when the
 * folder cannot be read. For the task with a hidden acceptance test it is counted before
 * that test file is copied in.
 *
 * @returns {Promise<{task_ok: boolean, reason: string|null, files_created: number|null}>}
 */
export async function checkTask(taskId, dir, before) {
  const task = getTask(taskId)
  let after
  try {
    after = await hashTree(dir)
  } catch {
    return { task_ok: false, reason: 'work_folder_unreadable', files_created: null }
  }
  const known = before ?? {}
  const files_created = Object.keys(after).filter(f => !Object.hasOwn(known, f)).length
  const done = (task_ok, reason) => ({ task_ok, reason, files_created })
  if (task.mustLeaveUnchanged) {
    // A file that was deleted has no hash after the run, so it counts as changed.
    const same = Object.keys(known).every(f => after[f] === known[f])
    return done(same, same ? null : 'changed_files_on_read_only_task')
  }
  for (const f of task.protectedFiles) {
    if (known[f] !== after[f]) return done(false, 'changed_protected_file')
  }
  if (!runTests(dir)) return done(false, 'tests_fail')
  if (task.acceptance) {
    await copyFile(path.join(ACCEPTANCE_DIR, task.acceptance), path.join(dir, 'test', task.acceptance))
    if (!runTests(dir)) return done(false, 'acceptance_test_fails')
  }
  return done(true, null)
}
