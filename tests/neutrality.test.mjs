import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The shared code must treat every vendor the same way. The simplest proof a reader can
// check is that this code never names a vendor, a product or a model. Vendor facts belong
// in bench/adapters/<one file per harness>, in the adapter registry and in data/*.json.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const NEUTRAL_FILES = [
  'shared',
  'bench/runner.mjs',
  'bench/bracket.mjs',
  'bench/config.mjs',
  'bench/publish.mjs',
  'bench/proc.mjs',
  'bench/cli.mjs',
  'bench/workload',
  'bench/adapters/common.mjs',
  'bench/adapters/command.mjs',
  'scripts/build-site.mjs',
  'site',
]

// Company, product and model-family names. Word boundaries keep ordinary words out
// ("cursor" is skipped on purpose: it is also a common programming word).
const NAMES = [
  'anthropic', 'claude', 'opus', 'sonnet', 'haiku', 'fable', 'mythos',
  'openai', 'chatgpt', 'codex', 'gpt',
  'google', 'gemini', 'antigravity', 'agy', 'jules',
  'copilot', 'grok', 'xai', 'windsurf', 'mistral', 'deepseek', 'qwen', 'kiro',
]
const RE = new RegExp(`(?<![a-z0-9])(${NAMES.join('|')})(?![a-z])`, 'i')

async function listFiles(rel) {
  const abs = path.join(ROOT, rel)
  let entries
  try {
    entries = await readdir(abs, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOTDIR') return [rel]
    if (e.code === 'ENOENT') return []
    throw e
  }
  const out = []
  for (const e of entries) {
    const child = path.join(rel, e.name)
    if (e.isDirectory()) out.push(...(await listFiles(child)))
    else if (/\.(mjs|js|html|css|json|md)$/.test(e.name)) out.push(child)
  }
  return out
}

test('shared code, the workload and the site name no vendor, product or model', async () => {
  const hits = []
  let scanned = 0
  for (const rel of NEUTRAL_FILES) {
    for (const file of await listFiles(rel)) {
      scanned++
      const lines = (await readFile(path.join(ROOT, file), 'utf8')).split('\n')
      lines.forEach((line, i) => {
        const m = RE.exec(line)
        if (m) hits.push(`${file}:${i + 1}: "${m[1]}"`)
      })
    }
  }
  assert.ok(scanned >= 10, `expected to scan the shared code, scanned ${scanned} files`)
  assert.deepEqual(hits, [], `vendor names in vendor-neutral files:\n${hits.join('\n')}`)
})

test('the name check itself catches a vendor name and ignores ordinary words', () => {
  assert.ok(RE.test('if (vendor === "openai") {'))
  assert.ok(RE.test('claude-code'))
  assert.ok(RE.test('GPT-6'))
  assert.ok(!RE.test('const magpie = legacy(storage)'))
  assert.ok(!RE.test('opusculum and unfabled text'))
})
