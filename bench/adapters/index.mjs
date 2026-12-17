// Adapter registry. Adding a vendor means adding one file here and rows in data/.

const LOADERS = {
  'claude-code': () => import('./claude-code.mjs'),
  antigravity: () => import('./antigravity.mjs'),
  codex: () => import('./codex.mjs'),
  command: () => import('./command.mjs'),
}

export const ADAPTER_IDS = Object.keys(LOADERS)

export async function loadAdapter(account, ctx) {
  const load = LOADERS[account.adapter]
  if (!load) throw new Error(`unknown adapter "${account.adapter}" (known: ${ADAPTER_IDS.join(', ')})`)
  const mod = await load()
  return mod.createAdapter(account, ctx)
}

// Process names of coding harnesses. The idle check counts how many of them are running on
// the machine and records the count. The count is information only: the meter decides.
export const HARNESS_PROCESS_NAMES = ['claude', 'codex', 'agy', 'antigravity', 'gemini', 'cursor', 'cursor-agent', 'windsurf', 'copilot', 'opencode', 'aider', 'chatgpt', 'kiro', 'amp', 'goose', 'qwen']
