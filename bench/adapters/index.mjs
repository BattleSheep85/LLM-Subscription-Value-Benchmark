// Adapter registry. Adding a vendor means adding one file here and rows in data/.

const LOADERS = {
  'claude-code': () => import('./claude-code.mjs'),
  antigravity: () => import('./antigravity.mjs'),
  codex: () => import('./codex.mjs'),
  command: () => import('./command.mjs'),
}

export const ADAPTER_IDS = Object.keys(LOADERS)

// The configuration keys each adapter reads: `account` holds keys of the account block,
// `meter` holds keys of its "meter" object. The loader (bench/config.mjs) refuses every
// other key, so a misspelled setting cannot pass in silence. The keys every adapter has
// (id, plan, cells, budget, ...) are listed in the loader.
//
// This is a static table, so the loader can check a file without loading an adapter.
// When an adapter starts to read a new key, add it here. tests/config.test.mjs compares
// the table with the adapter sources. `meter.step_pp` is listed for the three adapters
// whose meter step the account may set.
export const ADAPTER_CONFIG_KEYS = {
  'claude-code': {
    account: ['command', 'config_dir', 'scrub_env', 'keep_env'],
    meter: ['probe_model', 'fine_sources', 'step_pp'],
  },
  antigravity: {
    // config_dir is listed because the adapter reads it, to say that it is not supported.
    account: ['command', 'config_dir', 'scrub_env', 'keep_env', 'print_timeout', 'conversations_dir'],
    meter: ['reads', 'reads_on_change', 'read_gap_seconds', 'read_timeout_seconds', 'step_pp'],
  },
  codex: {
    account: ['command', 'config_dir', 'scrub_env', 'keep_env', 'use_user_config', 'expect_plan_type'],
    meter: ['sources', 'probe_model', 'probe_effort', 'step_pp'],
  },
  // The command adapter checks the inside of these blocks itself (checkCommandConfig).
  command: {
    account: ['vendor', 'surface', 'version', 'billing', 'unit', 'env'],
    meter: ['manual', 'command', 'format', 'timeout_seconds', 'free', 'source', 'windows'],
  },
}

export async function loadAdapter(account, ctx) {
  const load = LOADERS[account.adapter]
  if (!load) throw new Error(`unknown adapter "${account.adapter}" (known: ${ADAPTER_IDS.join(', ')})`)
  const mod = await load()
  return mod.createAdapter(account, ctx)
}

// Process names of coding harnesses. The idle check counts how many of them are running on
// the machine and records the count. The count is information only: the meter decides.
export const HARNESS_PROCESS_NAMES = ['claude', 'codex', 'agy', 'antigravity', 'gemini', 'cursor', 'cursor-agent', 'windsurf', 'copilot', 'opencode', 'aider', 'chatgpt', 'kiro', 'amp', 'goose', 'qwen']
